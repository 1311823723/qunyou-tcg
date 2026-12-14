import test from 'node:test';
import assert from 'node:assert/strict';
import { bot, quota, worker } from './fixtures/bot-runtime.mjs';
import { roomRuntime, hand } from './fixtures/auto-room-runtime.mjs';

async function runtime() {
  const r = await roomRuntime();
  r.room.env.BATTLE_LOBBY = { getByName: () => ({ async upsertRoom() {}, async removeRoom() {} }) };
  r.owner.deckId = 'deck_aggro_001'; r.opponent.deckId = 'deck_defense_001';
  r.opponent.controller = 'bot'; r.opponent.token = ''; r.opponent.ready = true;
  r.state.bot = { matchId: 'match', requests: 0, status: 'idle' };
  return r;
}
const decision = r => bot.buildBotDecision(r.room.snapshotFor('p2'), r.state.bot.matchId, 'd1');

test('model projection excludes hidden cards, tokens, continuation and unknown deck order', async () => {
  const r = await runtime();
  r.owner.hand = [hand('secret-hand', 'hand_basic_002')];
  r.owner.characterSlots[0] = { instanceId: 'secret-role', definitionId: 'char_001_keke_assassin', kind: 'character', faceDown: true };
  r.state.currentPlayerId = 'p2';
  r.state.prompt = { id:'prompt', kind:'reveal-choice', playerId:'p2', title:'查看', message:'选择', options:[{value:'ok',label:'继续'}], selectableCards:[hand('allowed-card','hand_basic_001')], context:{secret:'SECRET_CONTEXT'} };
  const d = decision(r), text = JSON.stringify(d);
  assert.ok(!text.includes('secret-hand')); assert.ok(!text.includes('secret-role')); assert.ok(!text.includes('SECRET_CONTEXT')); assert.ok(!text.includes('deck-0'));
  assert.ok(text.includes('allowed-card')); assert.equal(d.players[0].handCount,1);
  assert.ok(!('token' in d.players[0])); assert.ok(!('context' in d.game.prompt));
});

test('response schema enforces current decision, action and exact selection constraints', async () => {
  const r = await runtime(); const d = decision(r);
  d.legalActions = [{ id:'a1',type:'skill:activate',payload:{instanceId:'role'},selection:{kind:'skill-cost',cardInstanceIds:['x','y'],min:1,max:1} }];
  const encode = changes => JSON.stringify({decisionId:'d1',actionId:'a1',selectedIds:['x'],...changes});
  assert.deepEqual(bot.parseBotChoice(d,encode({})).payload.costCharacterIds,['x']);
  for (const input of [{decisionId:'stale'},{actionId:'unknown'},{selectedIds:['z']},{selectedIds:['x','x']},{selectedIds:[]},{health:99}]) assert.throws(()=>bot.parseBotChoice(d,encode(input)));
  d.legalActions[0].selection = {kind:'order',cardInstanceIds:['x','y'],min:2,max:2};
  assert.equal(bot.parseBotChoice(d,encode({selectedIds:['y','x']})).payload.value,'2,1 | ');
});

test('provider request limits and malformed/empty/truncated/error/timeout responses', async () => {
  const r = await runtime(); const d = decision(r), body = bot.deepSeekBody(d);
  const request = JSON.parse(body); assert.equal(request.max_tokens,1024); assert.equal(request.thinking.type,'disabled'); assert.equal(request.response_format.type,'json_object');
  assert.throws(()=>bot.deepSeekBody({...d, huge:'x'.repeat(70000)}),/request-too-large/);
  const fetcher = data => async () => Response.json(data);
  assert.equal((await bot.requestDeepSeek(body,'test',fetcher({choices:[{finish_reason:'stop',message:{content:'{}'}}]}))).content,'{}');
  for (const value of [{}, {choices:[{finish_reason:'stop',message:{content:''}}]}, {choices:[{finish_reason:'length',message:{content:'{}'}}]}]) await assert.rejects(bot.requestDeepSeek(body,'test',fetcher(value)));
  await assert.rejects(bot.requestDeepSeek(body,'test',async()=>new Response('',{status:429})),/provider-error/);
  await assert.rejects(bot.requestDeepSeek(body,'test',()=>new Promise(()=>{}),10),/timeout/);
});

test('quota enforces global concurrency, daily count, expiry and Beijing midnight', () => {
  const state={day:'',count:0,leases:{},creations:{}}; const now=Date.parse('2026-10-17T15:59:59Z');
  for(let i=0;i<10;i++) assert.equal(quota.reserveQuota(state,String(i),now),true);
  assert.equal(quota.reserveQuota(state,'overflow',now),false);
  assert.equal(quota.reserveQuota(state,'expired',now+16000),true);
  assert.equal(state.day,'2026-10-18'); assert.equal(state.count,1);
  state.count=5000; assert.equal(quota.reserveQuota(state,'daily',now+17000),false);
});

test('bot seats reject login, foreign decks and human commands; rematch preserves controller', async () => {
  const r=await runtime();
  assert.equal((await r.room.joinRoom('', 'intruder','deck_aggro_001')).status,409);
  assert.equal((await r.room.fetch(new Request('https://test/connect?token='))).status,401);
  await assert.rejects(r.command('p2','phase:advance'),/座位身份/);
  r.state.started=false;
  await assert.rejects(r.command('p1','player:selectDeck',{deckId:'deck_combo_001'}),/不支持/);
  await r.command('p1','bot:selectDeck',{deckId:'deck_aggro_001'});
  r.room.startGame(); r.state.winnerId='p1';
  await r.command('p1','room:rematchRequest',{mode:'change-decks'});
  assert.equal(r.state.started,false); assert.equal(r.opponent.controller,'bot'); assert.equal(r.opponent.ready,true); assert.equal(r.state.bot.requests,0); assert.notEqual(r.state.bot.matchId,'match');
  assert.equal(r.room.lobbySummary().private,true);
});

test('fallback handles dying, pending recovery and offline pause without API',async()=>{
  const r=await runtime(); r.state.currentPlayerId='p2'; r.opponent.health=0;
  r.opponent.hand=[hand('aid','hand_basic_003','p2')];
  r.state.prompt={id:'dying',kind:'dying',playerId:'p2',title:'急救',message:'',cardInstanceIds:['aid'],options:[]};
  assert.equal(bot.fallbackChoices(decision(r))[0].payload.value,'aid');
  r.state.bot.pending={id:'old',revision:r.state.revision,deadline:Date.now()-1};
  await r.room.runBotDecision(); assert.equal(r.opponent.health,1); assert.equal(r.state.bot.pending,undefined);
  const rev=r.state.revision; r.owner.disconnectedAt=Date.now(); await r.room.runBotDecision(); assert.equal(r.state.revision,rev);
});

test('classic API rejects bots and disabled service rejects bot rooms',async()=>{
  const env={CREATE_RATE_LIMITER:{async limit(){return {success:true};}},BATTLE_LOBBY:{getByName:()=>({async getRoom(){}})},AUTO_BATTLE_ROOMS:{getByName:()=>({})}};
  const req=path=>new Request(`https://test${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({opponentType:'bot',nickname:'tester',token:'test',deckId:'deck_aggro_001'})});
  assert.equal((await worker.fetch(req('/rooms'),env)).status,400);
  assert.equal((await worker.fetch(req('/auto/rooms'),env)).status,503);
});

test('all four deck pairings, each first player: fallback completes games against a scripted human',async()=>{
  for(const a of bot.BOT_DECKS) for(const b of bot.BOT_DECKS) for(const first of ['p1','p2']) {
    const r=await runtime(); r.owner.deckId=a; r.opponent.deckId=b;
    let seed=42; r.room.randomIndex=length=>{ seed=(seed*1664525+1013904223)>>>0; return seed%length; };
    r.room.startGame(); r.state.currentPlayerId=first; r.state.firstPlayerId=first;
    let steps=0;
    while(!r.state.winnerId && steps++<2500) {
      const id=r.state.prompt?.playerId || r.state.currentPlayerId;
      const d=bot.buildBotDecision(r.room.snapshotFor(id),'match',String(steps));
      const choices=bot.fallbackChoices(d);
      // Script the human seat as an aggressive novice who declines optional responses.
      // Mirror-defense endurance is not a guaranteed win condition in the game rules.
      if(id==='p1' && r.state.prompt) choices.sort((a,b)=>Number(b.type==='response:pass'||b.payload.value==='pass')-Number(a.type==='response:pass'||a.payload.value==='pass'));
      let applied=false; const errors=[];
      for(const choice of choices) { try {await r.room.commitAction(r.state.players.find(p=>p.id===id),{...choice,actionId:`step-${steps}`,baseRevision:r.state.revision});applied=true;break;} catch(e){errors.push(e.message);} }
      assert.ok(applied,`${a}/${b}/${first} step ${steps} ${r.state.prompt?.kind} ${JSON.stringify(errors)}`);
    }
    assert.ok(r.state.winnerId,`${a}/${b}/${first} failed to finish in ${steps} steps; turn ${r.state.turnNumber} hp ${r.state.players.map(p=>p.health)} phase ${r.state.phase} prompt ${JSON.stringify(r.state.prompt)} logs ${JSON.stringify(r.state.logs.slice(-8))}`);
  }
});

test('real bot runner uses validated model choice once, discards stale responses, and respects per-match quota',async()=>{
  const original=globalThis.fetch;
  try {
    const r=await runtime(); r.state.currentPlayerId='p2'; r.opponent.hand=[hand('strike','hand_basic_001','p2')];
    r.room.env.BOT_ENABLED='true'; r.room.env.DEEPSEEK_API_KEY='test-only';
    let calls=0,reserved=0,released=0;
    r.room.env.BOT_QUOTA={getByName:()=>({async reserve(){reserved++;return true;},async release(){released++;}})};
    globalThis.fetch=async (_url,init)=>{
      calls++; const d=JSON.parse(JSON.parse(init.body).messages[1].content);
      const action=d.legalActions.find(a=>a.type==='phase:advance');
      return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({decisionId:d.decisionId,actionId:action.id})}}],usage:{total_tokens:100}});
    };
    await r.room.runBotDecision();
    assert.equal(r.state.phase,'deployment');assert.equal(r.state.revision,1);assert.equal(calls,1);assert.equal(reserved,released);
    // A late response after another valid mutation cannot act on the new revision.
    r.state.phase='play';r.state.currentPlayerId='p2';r.opponent.hand=[hand('strike2','hand_basic_001','p2')];
    globalThis.fetch=async (_url,init)=>{calls++;r.state.revision++;return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({decisionId:JSON.parse(JSON.parse(init.body).messages[1].content).decisionId,actionId:'a1'})}}]});};
    const revision=r.state.revision;await r.room.runBotDecision();assert.equal(r.state.revision,revision+1);assert.equal(r.state.phase,'play');assert.equal(r.state.bot.pending,undefined);
    r.state.bot.requests=200;const before=calls;await r.room.runBotDecision();assert.equal(calls,before);assert.equal(r.state.bot.status,'fallback');
  } finally {globalThis.fetch=original;}
});

test('model runner handles illegal JSON, disconnect in flight and duplicate execution',async()=>{
  const original=globalThis.fetch;
  try {
    const r=await runtime(); r.state.currentPlayerId='p2';r.opponent.hand=[hand('s','hand_basic_001','p2')];
    r.room.env.BOT_ENABLED='true';r.room.env.DEEPSEEK_API_KEY='test';r.room.env.BOT_QUOTA={getByName:()=>({async reserve(){return true;},async release(){}})};
    let resolve;
    globalThis.fetch=()=>new Promise(r=>{resolve=r;});
    const run=r.room.runBotDecision();
    for(let i=0;i<100 && !resolve;i++) await new Promise(r=>setImmediate(r));
    assert.ok(resolve,"runner must request the provider");
    await r.room.runBotDecision(); // The second runner does not create a second request.
    const rev=r.state.revision;r.owner.disconnectedAt=Date.now();
    resolve(Response.json({choices:[{finish_reason:'stop',message:{content:'not json'}}]}));await run;
    assert.equal(r.state.revision,rev);assert.equal(r.state.bot.pending,undefined);
    r.owner.disconnectedAt=undefined;
    globalThis.fetch=async()=>Response.json({choices:[{finish_reason:'stop',message:{content:'not json'}}]});
    await r.room.runBotDecision();assert.equal(r.state.bot.status,'fallback');assert.ok(r.state.revision>rev);
    const action={type:'response:pass',actionId:r.state.processedActionIds.at(-1),baseRevision:r.state.revision};
    const current=r.state.revision;await r.room.commitAction(r.opponent,action);assert.equal(r.state.revision,current);
  } finally {globalThis.fetch=original;}
});

test('politician does not offer an impossible discard when opponent cards are protected',async()=>{
  const r=await runtime();r.state.currentPlayerId='p2';r.state.phase='play';
  r.opponent.characterSlots[0]={instanceId:'politician',definitionId:'char_119_pangpanghali_politician',kind:'character',ownerId:'p2',faceDown:false};
  r.owner.hand=[hand('protected','hand_basic_001'),hand('free','hand_basic_002')];
  r.state.turnModifiers.push({id:'protect',ownerId:'p1',kind:'defense-protected-hand',count:1,targetCardInstanceId:'protected'});
  const choices=bot.fallbackChoices(decision(r)).filter(choice=>choice.type==='skill:activate');
  assert.ok(choices.length);
  await r.room.commitAction(r.opponent,{...choices[0],actionId:'activate-politician',baseRevision:r.state.revision});
  assert.ok(r.state.prompt); assert.ok(!r.state.prompt.options.some(option=>option.value==='discard'));
});

test('quota coordinator serializes reservations and limits hourly creations',async()=>{
  let init;let tail=Promise.resolve();const saved=new Map();
  const ctx={storage:{async get(key){return saved.get(key);},async put(key,v){saved.set(key,structuredClone(v));}},blockConcurrencyWhile(fn){const next=tail.then(fn);tail=next.catch(()=>{});init=next;return next;}};
  const q=new quota.BotQuota(ctx,{});await init;
  const reservations=await Promise.all(Array.from({length:25},(_,i)=>q.reserve(`req-${i}`)));
  assert.equal(reservations.filter(Boolean).length,10);
  await q.release('req-0');assert.equal(await q.reserve('new'),true);
  for(let i=0;i<10;i++) assert.equal(await q.allowCreation('iphash'),true);
  assert.equal(await q.allowCreation('iphash'),false);assert.equal(await q.allowCreation('another'),true);
});

test('simulated DeepSeek completes all pairings through scheduled bot runner and shared validator',async()=>{
  const original=globalThis.fetch, info=console.info; const metrics=[];
  try {
    console.info=value=>metrics.push(JSON.parse(value));
    globalThis.fetch=async(_url,init)=>{
      const d=JSON.parse(JSON.parse(init.body).messages[1].content);
      const choice=bot.fallbackChoices(d)[0];
      const action=d.legalActions.find(action=>action.type===choice.type && Object.entries(action.payload||{}).every(([key,value])=>JSON.stringify(choice.payload[key])===JSON.stringify(value)));
      const selectedIds=action.selection ? choice.payload.costCharacterIds || choice.payload.cardInstanceIds || action.selection.cardInstanceIds : undefined;
      return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({decisionId:d.decisionId,actionId:action.id,...(selectedIds?{selectedIds}:{})})}}],usage:{total_tokens:1}});
    };
    for(const a of bot.BOT_DECKS)for(const b of bot.BOT_DECKS)for(const first of ['p1','p2']){
      const r=await runtime();r.owner.deckId=a;r.opponent.deckId=b;
      r.room.env.BOT_ENABLED='true';r.room.env.DEEPSEEK_API_KEY='test-only';r.room.env.BOT_QUOTA={getByName:()=>({async reserve(){return true;},async release(){}})};
      let seed=42;r.room.randomIndex=length=>{seed=(seed*1664525+1013904223)>>>0;return seed%length;};
      r.room.startGame();r.state.currentPlayerId=first;r.state.firstPlayerId=first;
      let step=0;
      while(!r.state.winnerId && step++<2500){
        const id=r.state.prompt?.playerId||r.state.currentPlayerId;
        if(id==='p2') {await r.room.runBotDecision();assert.notEqual(r.state.bot.status,'paused');}
        else {
          const d=bot.buildBotDecision(r.room.snapshotFor('p1'),'human',String(step));
          const choices=bot.fallbackChoices(d);
          if(r.state.prompt)choices.sort((a,b)=>Number(b.type==='response:pass'||b.payload.value==='pass')-Number(a.type==='response:pass'||a.payload.value==='pass'));
          let applied=false;
          for(const choice of choices)try {await r.room.commitAction(r.owner,{...choice,actionId:`human-${step}`,baseRevision:r.state.revision});applied=true;break;}catch{}
          assert.ok(applied);
        }
      }
      assert.ok(r.state.winnerId,`${a}/${b}/${first}`);assert.ok(r.state.bot.requests>0);
    }
    assert.ok(metrics.some(m=>m.usage?.total_tokens===1));
  } finally {globalThis.fetch=original;console.info=info;}
});

test('persisted bot continuation restores and resumes without repeating an uncertain request',async()=>{
  const r=await runtime();r.state.currentPlayerId='p2';r.opponent.hand=[hand('restore-strike','hand_basic_001','p2')];
  r.state.bot.pending={id:'uncertain',revision:r.state.revision,deadline:Date.now()-1};r.state.bot.status='thinking';r.state.bot.requests=9;
  const saved=structuredClone(r.state);let initializing;let written;let alarm;
  const ctx={storage:{async get(){return structuredClone(saved);},async put(_key,state){written=structuredClone(state);},async setAlarm(at){alarm=at;}},getWebSockets:()=>r.sockets,blockConcurrencyWhile(fn){initializing=fn();}};
  const restored=new r.room.constructor(ctx,r.room.env);await initializing;
  await restored.runBotDecision();
  assert.equal(written.bot.requests,9);assert.equal(written.bot.pending,undefined);assert.equal(written.bot.status,'fallback');assert.equal(written.revision,saved.revision+1);assert.ok(alarm);
  const after=written.revision;await restored.runBotDecision();assert.equal(written.revision,after); // now awaiting the human response
});

test('initial persistence failure releases the in-memory decision guard for alarm retry',async()=>{
  const r=await runtime();r.state.currentPlayerId='p2';
  const put=r.room.ctx.storage.put;
  r.room.ctx.storage.put=async()=>{throw new Error('temporary storage failure');};
  await assert.rejects(r.room.runBotDecision(),/temporary storage failure/);
  assert.equal(r.room.botInFlight,undefined);
  r.room.ctx.storage.put=put;r.state.bot.pending.deadline=Date.now()-1;
  await r.room.runBotDecision();assert.equal(r.state.bot.pending,undefined);assert.ok(r.state.revision>0);
});

test('strategy prioritizes survival and lethal opportunities, saves unsupported buffs and flexible cards', async()=>{
  const r=await runtime();r.state.currentPlayerId='p2';r.opponent.health=2;r.owner.health=1;
  r.opponent.hand=[hand('strike','hand_basic_001','p2'),hand('aid','hand_basic_003','p2'),hand('draw','hand_trick_001','p2'),hand('buff','hand_trick_005','p2')];
  let choices=bot.fallbackChoices(decision(r));assert.equal(choices[0].payload.instanceId,'aid');
  r.opponent.health=7;choices=bot.fallbackChoices(decision(r));assert.equal(choices[0].payload.instanceId,'strike');
  r.opponent.hand=[hand('buff','hand_trick_005','p2')];choices=bot.fallbackChoices(decision(r));assert.equal(choices[0].type,'phase:advance');
});

test('strategy chooses valuable optional gains, preserves survival cards when discarding, and orders visible cards',async()=>{
  const r=await runtime();const d=decision(r);const me=d.players.find(p=>p.id===d.you);me.health=1;
  me.hand=[hand('aid','hand_basic_003','p2'),hand('strike','hand_basic_001','p2'),hand('dodge','hand_basic_002','p2')];
  d.game.prompt={id:'p',kind:'discard'};d.legalActions=[{id:'a1',type:'choice:submit',selection:{kind:'cards',cardInstanceIds:['aid','strike','dodge'],min:1,max:1}}];
  assert.deepEqual(bot.fallbackChoices(d)[0].payload.cardInstanceIds,['strike']);
  d.game.prompt={id:'p',kind:'gain',selectableCards:me.hand};d.legalActions[0].selection={kind:'cards',cardInstanceIds:['strike','aid'],min:0,max:1};
  assert.deepEqual(bot.fallbackChoices(d)[0].payload.cardInstanceIds,['aid']);
  d.legalActions[0].selection={kind:'order',cardInstanceIds:['strike','aid'],min:2,max:2};
  assert.equal(bot.fallbackChoices(d)[0].payload.value,'2,1 | ');
});

test('strategy fees preserve other available skills and never inspect an opponent hidden identity',async()=>{
  const r=await runtime();const d=decision(r);const me=d.players.find(p=>p.id===d.you);
  me.characterSlots=[{instanceId:'resource',definitionId:'resource'},{instanceId:'guard',definitionId:'guard'}];me.health=2;
  d.cardDefinitions=[{id:'resource',cardType:'角色',mainRole:'资源'},{id:'guard',cardType:'角色',mainRole:'防御'}];
  d.legalActions=[{id:'a1',type:'skill:activate',payload:{instanceId:'resource'},selection:{kind:'skill-cost',cardInstanceIds:['guard','resource'],min:1,max:1},interaction:{cost:{kind:'rest',amount:1}}}];
  assert.deepEqual(bot.fallbackChoices(d)[0].payload.costCharacterIds,['resource']);
  r.owner.hand=[hand('hidden-a','hand_basic_001')];const first=bot.fallbackChoices(decision(r));
  r.owner.hand=[hand('hidden-b','hand_basic_003')];assert.deepEqual(bot.fallbackChoices(decision(r)),first);
});

test('strategy mode works without key, model calls or quota reservations and survives rematch',async()=>{
  const r=await runtime();r.state.bot.mode='strategy';r.state.currentPlayerId='p2';
  r.room.env.BOT_ENABLED='true';r.room.env.DEEPSEEK_API_KEY=undefined;
  r.room.env.BOT_QUOTA={getByName(){throw new Error('strategy must not reserve model quota');}};
  r.opponent.hand=[hand('strike','hand_basic_001','p2')];const revision=r.state.revision;
  await r.room.runBotDecision();assert.ok(r.state.revision>revision);assert.equal(r.state.bot.status,'idle');assert.equal(r.state.bot.requests,0);
  r.state.winnerId='p1';await r.command('p1','room:rematchRequest',{mode:'change-decks'});
  assert.equal(r.state.bot.mode,'strategy');
  await r.command('p1','bot:selectDeck',{deckId:'deck_combo_001'});assert.equal(r.opponent.deckId,'deck_combo_001');
});

test('strategy API allows keyless creation, validates mode and isolates model deck support',async()=>{
  const args=[];const env={BOT_ENABLED:'true',CREATE_RATE_LIMITER:{async limit(){return {success:true};}},BATTLE_LOBBY:{getByName:()=>({async getRoom(){}})},BOT_QUOTA:{getByName:()=>({async allowCreation(){return true;}})},AUTO_BATTLE_ROOMS:{getByName:()=>({async createRoom(...a){args.push(a);return {roomCode:'ABC123'};}})}};
  const req=(mode,path='/auto/rooms')=>new Request(`https://test${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({opponentType:'bot',botMode:mode,botDeckId:'deck_combo_001',nickname:'test',token:'token',deckId:'deck_combo_001'})});
  assert.equal((await worker.fetch(req('strategy'),env)).status,200);assert.equal(args[0][6],'strategy');
  assert.equal((await worker.fetch(req('deepseek'),env)).status,503);
  assert.equal((await worker.fetch(req('unknown'),env)).status,400);
  assert.equal((await worker.fetch(req('strategy','/rooms'),env)).status,400);
  const caps=await (await worker.fetch(new Request('https://test/auto/capabilities'),env)).json();assert.equal(caps.strategyEnabled,true);assert.equal(caps.botEnabled,false);
});

test('operation deck completes games against both original decks, on both seats and both first turns',async()=>{
  for(const other of bot.BOT_DECKS)for(const comboSeat of ['p1','p2'])for(const first of ['p1','p2']){
    const r=await runtime();r.owner.deckId=comboSeat==='p1'?'deck_combo_001':other;r.opponent.deckId=comboSeat==='p2'?'deck_combo_001':other;
    let seed=47;r.room.randomIndex=length=>{seed=(seed*1664525+1013904223)>>>0;return seed%length;};
    r.room.startGame();r.state.currentPlayerId=first;r.state.firstPlayerId=first;
    let steps=0;
    while(!r.state.winnerId&&steps++<3000){
      const id=r.state.prompt?.playerId||r.state.currentPlayerId;const d=bot.buildBotDecision(r.room.snapshotFor(id),'match',String(steps));const choices=bot.fallbackChoices(d);
      // Scripted opponent declines optional responses; the operation seat always uses strategy.
      if(id!==comboSeat&&r.state.prompt)choices.sort((a,b)=>Number(b.type==='response:pass'||b.payload.value==='pass')-Number(a.type==='response:pass'||a.payload.value==='pass'));
      let applied=false;const errors=[];for(const choice of choices)try{await r.room.commitAction(r.state.players.find(p=>p.id===id),{...choice,actionId:`step-${steps}`,baseRevision:r.state.revision});applied=true;break;}catch(e){errors.push(e.message);}
      assert.ok(applied,`${other}/${comboSeat}/${first} ${d.game.prompt?.kind} ${JSON.stringify(errors)}`);
    }
    assert.ok(r.state.winnerId,`${other}/${comboSeat}/${first}: turn ${r.state.turnNumber}, prompt ${r.state.prompt?.kind}`);
  }
});

test('strategy sequences attack reinforcement and action draw engines before their payoff cards',async()=>{
  const r=await runtime();r.state.currentPlayerId='p2';
  r.opponent.hand=[hand('attack','hand_basic_001','p2')];
  r.opponent.characterSlots[0]={instanceId:'buff-role',definitionId:'char_015_weixiaokele_lobbyist',kind:'character',ownerId:'p2',faceDown:false};
  assert.equal(bot.fallbackChoices(decision(r))[0].payload.instanceId,'buff-role');
  r.opponent.body={instanceId:'combo-body',definitionId:'body_combo_001',kind:'body',ownerId:'p2'};
  r.opponent.hand=[hand('draw','hand_trick_001','p2')];
  r.opponent.characterSlots[0]={instanceId:'engine',definitionId:'char_058_xiangcai_politician',kind:'character',ownerId:'p2',faceDown:false};
  assert.equal(bot.fallbackChoices(decision(r))[0].payload.instanceId,'engine');
});

test('strategy does not trade lethal direct damage for a rested character',async()=>{
  const r=await runtime();const d=decision(r);const me=d.players.find(p=>p.id===d.you);
  me.characterSlots=[{instanceId:'replace',definitionId:'char_009_weixiaokele_hitman'}];
  d.players.find(p=>p.id!==d.you).health=1;
  d.legalActions=[{id:'a1',type:'skill:activate',payload:{instanceId:'replace'}},{id:'a2',type:'choice:submit',payload:{value:'pass'}}];
  assert.equal(bot.fallbackChoices(d)[0].payload.value,'pass');
});

test('waiting owner adds computer without exposing a token; occupied, stale and forged requests fail',async()=>{
  const r=await runtime();r.state.started=false;r.state.players=[r.owner];delete r.state.bot;
  r.room.env.BOT_ENABLED='true';const revision=r.state.revision;
  assert.equal((await r.room.addBot('wrong','strategy','deck_aggro_001','deck_combo_001',revision)).status,403);
  await assert.rejects(r.command('p1','bot:add',{botMode:'strategy',deckId:'deck_aggro_001',botDeckId:'deck_combo_001'}),/准备室/);
  assert.equal((await r.room.addBot(r.owner.token,'strategy','deck_aggro_001','deck_combo_001',revision+1)).status,409);
  assert.equal((await r.room.addBot(r.owner.token,'strategy','deck_aggro_001','deck_combo_001',revision)).status,200);
  assert.equal(r.state.players.length,2);assert.equal(r.opponent.token,'');assert.equal(r.state.bot.mode,'strategy');assert.equal(r.room.lobbySummary().private,true);
  assert.equal((await r.room.addBot(r.owner.token,'strategy','deck_aggro_001','deck_combo_001',r.state.revision)).status,409);
  assert.equal((await r.room.joinRoom('other','new','deck_aggro_001')).status,409);
});

test('adding a computer cannot replace a human guest or change a ready host loadout',async()=>{
  const r=await runtime();r.room.env.BOT_ENABLED='true';r.state.started=false;delete r.state.bot;r.opponent.controller='human';
  assert.equal((await r.room.addBot(r.owner.token,'strategy','deck_aggro_001','deck_combo_001',0)).status,409);
  r.state.players=[r.owner];r.owner.ready=true;
  assert.equal((await r.room.addBot(r.owner.token,'strategy','deck_aggro_001','deck_combo_001',0)).status,409);
  assert.equal(r.state.players.length,1);
});

test('prepare-room computer endpoint applies creation quota and forwards authenticated revision',async()=>{
  let allowed=false,called=0;const env={BOT_ENABLED:'true',CREATE_RATE_LIMITER:{async limit(){return {success:true};}},BOT_QUOTA:{getByName:()=>({async allowCreation(){return allowed;}})},AUTO_BATTLE_ROOMS:{getByName:()=>({async addBot(token,mode,deck,botDeck,revision){called++;assert.equal(token,'host');assert.equal(mode,'strategy');assert.equal(revision,4);return {status:200,body:{ok:true}};}})}};
  const request=()=>new Request('https://test/auto/rooms/ABC123/bot',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:'host',botMode:'strategy',deckId:'deck_aggro_001',botDeckId:'deck_combo_001',baseRevision:4})});
  assert.equal((await worker.fetch(request(),env)).status,429);assert.equal(called,0);
  allowed=true;assert.equal((await worker.fetch(request(),env)).status,200);assert.equal(called,1);
});

test("普通人机额度用尽时仍可进入正式教程，教程遵守通用开房限流", async () => {
  let canCreate = true;
  const env = {
    BOT_ENABLED: "true",
    CREATE_RATE_LIMITER: { limit: async () => ({ success: canCreate }) },
    BOT_QUOTA: { getByName: () => ({ allowCreation: async () => false }) },
    BATTLE_LOBBY: { getByName: () => ({ getRoom: async () => undefined }) },
    AUTO_BATTLE_ROOMS: { getByName: () => ({ createRoom: async () => ({ roomCode: "TEST01" }) }) },
  };
  const enter = (extra = {}) => worker.fetch(new Request("https://test/auto/rooms", {
    method: "POST",
    body: JSON.stringify({ nickname: "玩家", token: "seat", opponentType: "bot", botMode: "strategy",
      deckId: "deck_aggro_001", botDeckId: "deck_defense_001", ...extra }),
  }), env);
  assert.equal((await enter()).status, 429);
  assert.equal((await enter({ lesson: "turn" })).status, 200);
  assert.equal((await enter({ lesson: "unknown" })).status, 400);
  assert.equal((await enter({ lesson: "turn", botMode: "deepseek" })).status, 400);
  canCreate = false;
  assert.equal((await enter({ lesson: "turn" })).status, 429);
});
