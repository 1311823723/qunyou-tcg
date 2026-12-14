// Real local workerd / Durable Object / alarm lifecycle, with outbound API mocked.
// This never calls DeepSeek or requires a real key.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const dir=await mkdtemp(path.join(tmpdir(),'tcg-bot-live-'));
const file=path.join(dir,'worker.mjs');
await build({entryPoints:['worker/src/index.ts'],outfile:file,bundle:true,format:'esm',platform:'node',external:['cloudflare:workers'],logLevel:'silent'});
const strategy=process.argv.includes('--strategy');
let apiCalls=0,botMoves=0,wasThinking=false;
const mf=new Miniflare({modules:true,modulesRoot:dir,scriptPath:file,compatibilityDate:'2026-06-11',compatibilityFlags:['nodejs_compat'],
  bindings:{BOT_ENABLED:'true',...(strategy?{}:{DEEPSEEK_API_KEY:'local-mock-only'}),DEEPSEEK_MODEL:'deepseek-flash',ALLOWED_ORIGINS:''},
  durableObjects:Object.fromEntries(['BattleRoom','BattleLobby','AutoBattleRoom','BotQuota'].map((className,index)=>[['BATTLE_ROOMS','BATTLE_LOBBY','AUTO_BATTLE_ROOMS','BOT_QUOTA'][index],{className,useSQLite:true}])),
  ratelimits:{CREATE_RATE_LIMITER:{simple:{limit:100,period:60}},JOIN_RATE_LIMITER:{simple:{limit:100,period:60}}},
  outboundService:async request=>{
    assert.equal(strategy,false,'strategy must never call a model');
    assert.equal(new URL(request.url).hostname,'api.deepseek.com');
    const body=await request.json();const d=JSON.parse(body.messages[1].content);apiCalls++;
    assert.equal(d.you,'p2');assert.equal(d.players[0].hand.length,0);assert.ok(!JSON.stringify(d).includes('local-human-token'));
    const action=d.legalActions.find(a=>a.type==='hand:play')||d.legalActions.find(a=>a.type==='phase:advance')||d.legalActions[0];
    const choice={decisionId:d.decisionId,actionId:action.id,...(action.selection?{selectedIds:action.selection.cardInstanceIds.slice(0,action.selection.min)}:{})};
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(choice)}}],usage:{total_tokens:1}});
  },
});
let ws;
const post=async(url,body)=>{const response=await mf.dispatchFetch(`http://localhost${url}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
let latest, error, wake;
async function waitFor(predicate,timeout=15000){const end=Date.now()+timeout;while(!predicate()){if(error)throw new Error(error);if(Date.now()>end)throw new Error(`local bot lifecycle timed out: ${JSON.stringify({apiCalls,phase:latest?.game.phase,bot:latest?.bot,prompt:latest?.game.prompt?.kind})}`);await new Promise(resolve=>{wake=resolve;setTimeout(resolve,100);});}}
const connect=async code=>{
  const response=await mf.dispatchFetch(`http://localhost/auto/rooms/${code}/connect?token=local-human-token`,{headers:{Upgrade:'websocket'}});
  assert.equal(response.status,101);ws=response.webSocket;ws.accept();
  ws.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.type==='snapshot'){latest=message.snapshot;if(wasThinking&&latest.bot?.status==='idle')botMoves++;wasThinking=latest.bot?.status==='thinking';}if(message.type==='error')error=message.error;wake?.();});
};
const send=(type,payload={})=>ws.send(JSON.stringify({type,payload,actionId:crypto.randomUUID(),baseRevision:latest.revision,protocolVersion:2}));
try {
  const created=await post('/auto/rooms',{nickname:'本地真人',token:'local-human-token',deckId:'deck_aggro_001',...(strategy?{}:{opponentType:'bot',botMode:'deepseek',botDeckId:'deck_defense_001'})});
  assert.equal(created.status,200);const code=created.body.roomCode;
  if(strategy){const added=await post(`/auto/rooms/${code}/bot`,{token:'local-human-token',botMode:'strategy',deckId:'deck_aggro_001',botDeckId:'deck_combo_001',baseRevision:0});assert.equal(added.status,200);}
  const lobby=await (await mf.dispatchFetch('http://localhost/lobby')).json();assert.ok(!lobby.rooms.some(room=>room.roomCode===code));
  assert.equal((await post(`/auto/rooms/${code}/join`,{nickname:'外来玩家',token:'other',deckId:'deck_aggro_001'})).status,409);
  await connect(code);await waitFor(()=>latest);assert.equal(latest.players[1].controller,'bot');assert.equal(latest.players[1].connected,true);
  send('player:ready',{ready:true});await waitFor(()=>latest.game.started);
  // Advance the human's legal choices until alarms have autonomously driven the bot.
  for(let step=0;step<80 && (strategy?botMoves:apiCalls)<2;step++){
    const actions=latest.game.legalActions;
    if(actions.length){
      const action=actions.find(a=>a.type==='phase:advance')||actions.find(a=>a.type==='response:pass')||actions[0];
      const payload={...action.payload};
      if(action.selection)payload[action.selection.kind==='skill-cost'?'costCharacterIds':'cardInstanceIds']=action.selection.cardInstanceIds.slice(0,action.selection.min);
      if(action.type==='choice:submit')payload.promptId=latest.game.prompt.id;
      const revision=latest.revision;send(action.type,payload);await waitFor(()=>latest.revision>revision);
    }else {const revision=latest.revision;await waitFor(()=>latest.revision>revision);}
  }
  assert.ok((strategy?botMoves:apiCalls)>=2,'alarm must autonomously advance the bot');
  if(strategy)assert.equal(apiCalls,0);
  assert.notEqual(latest.bot.status,'paused');
  ws.close();await new Promise(resolve=>setTimeout(resolve,500));const callsBefore=apiCalls;
  await new Promise(resolve=>setTimeout(resolve,800));assert.equal(apiCalls,callsBefore);
  latest=undefined;await connect(code);await waitFor(()=>latest);assert.equal(latest.players[0].connected,true);
  const meta=await (await mf.dispatchFetch(`http://localhost/rooms/${code}/meta`)).json();assert.equal(meta.mode,'auto');
  console.log(`PASS: real local Worker create/privacy/alarm/model dispatch/disconnect/reconnect (${apiCalls} mocked API calls, ${botMoves} completed decisions, strategy=${strategy})`);
} finally {ws?.close();await mf.dispose();await rm(dir,{recursive:true,force:true});}
