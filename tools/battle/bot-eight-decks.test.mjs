import test from 'node:test';
import assert from 'node:assert/strict';
import {bot} from './fixtures/bot-runtime.mjs';
import {roomRuntime} from './fixtures/auto-room-runtime.mjs';
const decks=['aggro','mizai','combo','trans','dispatch','blood','ambush','defense'].map(x=>`deck_${x}_001`);
for(const deck of decks) test(`strategy eight-deck match: ${deck}, both seats and initiative`,async()=>{
 for(const other of decks)for(const first of ['p1','p2']){
  const seat='p2';
  const r=await roomRuntime();r.room.env.BATTLE_LOBBY={getByName:()=>({async upsertRoom(){},async removeRoom(){}})};
  r.owner.deckId=other;r.opponent.deckId=deck;
  let seed=42;r.room.randomIndex=n=>{seed=(seed*1664525+1013904223)>>>0;return seed%n;};
  r.room.startGame();r.state.currentPlayerId=first;r.state.firstPlayerId=first;
  let step=0;
  while(!r.state.winnerId&&step++<2500){
   const id=r.state.prompt?.playerId||r.state.currentPlayerId;
   const d=bot.buildBotDecision(r.room.snapshotFor(id),'test',String(step));
   const choices=bot.fallbackChoices(d);
   if(id!==seat&&r.state.prompt)choices.sort((a,b)=>Number(b.type==='response:pass'||b.payload.value==='pass')-Number(a.type==='response:pass'||a.payload.value==='pass'));
   let applied=false;const errors=[];
   for(const choice of choices)try{await r.room.commitAction(r.state.players.find(p=>p.id===id),{...choice,actionId:`s${step}`,baseRevision:r.state.revision});applied=true;break;}catch(e){errors.push(e.message);}
   assert.ok(applied,`${deck}/${other}/${first} ${JSON.stringify(d.game.prompt)} ${errors}`);
  }
  assert.ok(r.state.winnerId,`${deck}/${other}/${first} stalled: ${r.state.turnNumber} ${JSON.stringify(r.state.prompt)} logs ${JSON.stringify(r.state.logs.slice(-12))}`);
 }
});
test('strategy opens exactly the eight Mega/Z decks and keeps DeepSeek separate',()=>{
 for(const deck of decks)assert.equal(bot.validBotDeck(deck,'strategy'),true);
 for(const name of ['link','roaming','antimagic','crossfire'])assert.equal(bot.validBotDeck(`deck_${name}_001`,'strategy'),false);
 assert.equal(bot.validBotDeck('deck_mizai_001','deepseek'),false);
});

async function scene(body){
 const r=await roomRuntime();r.state.currentPlayerId='p2';
 const d=bot.buildBotDecision(r.room.snapshotFor('p2'),'test','choice');
 const me=d.players.find(p=>p.id==='p2');me.body={definitionId:body};
 d.legalActions=[];return {d,me};
}
test('blood Z recovers different names even with many duplicate high-value cards',async()=>{
 const {d,me}=await scene('body_blood_001');me.health=2;
 const cards=[...Array.from({length:10},(_,i)=>({instanceId:`aid${i}`,definitionId:'hand_basic_003'})),{instanceId:'dodge',definitionId:'hand_basic_002'},{instanceId:'strike',definitionId:'hand_basic_001'}];
 d.game.prompt={id:'p',message:'选择至多3张不同名称的牌加入手牌',selectableCards:cards};
 d.legalActions=[{id:'a',type:'choice:submit',selection:{kind:'cards',cardInstanceIds:cards.map(c=>c.instanceId),min:0,max:3}}];
 const ids=bot.fallbackChoices(d)[0].payload.cardInstanceIds;
 assert.equal(ids.length,3);assert.equal(new Set(ids.map(id=>cards.find(c=>c.instanceId===id).definitionId)).size,3);
});
test('Z timing saves full-health blood and empty-retired ambush, dispatch replaces rested roles',async()=>{
 for(const body of ['body_blood_001','body_ambush_001']){
  const {d,me}=await scene(body);me.health=7;me.maxHealth=7;me.retired=[];
  d.legalActions=[{id:'z',type:'body:activate'},{id:'end',type:'phase:advance'}];
  assert.equal(bot.fallbackChoices(d)[0].type,'phase:advance');
 }
 const {d,me}=await scene('body_dispatch_001');
 const cards=[{instanceId:'ready',definitionId:'char_001_keke_assassin',rested:false},{instanceId:'spent',definitionId:'char_002_weixiaokele_assassin',rested:true}];
 me.characterSlots=cards;d.game.prompt={id:'p',message:'选择要洗回角色牌堆的角色',selectableCards:cards};
 d.legalActions=[{id:'a',type:'choice:submit',selection:{kind:'cards',cardInstanceIds:['ready','spent'],min:0,max:2}}];
 assert.deepEqual(bot.fallbackChoices(d)[0].payload.cardInstanceIds,['spent']);
});
test('dispatch Z with empty battlefield still offers the legal empty selection',async()=>{
 const r=await roomRuntime();r.state.currentPlayerId='p2';
 r.state.prompt={id:'z',playerId:'p2',kind:'body-skill',title:'换阵',message:'选择',min:0,max:0,cardInstanceIds:[],selectableCards:[]};
 const d=bot.buildBotDecision(r.room.snapshotFor('p2'),'test','empty');
 assert.deepEqual(bot.fallbackChoices(d)[0].payload.cardInstanceIds,[]);
});
