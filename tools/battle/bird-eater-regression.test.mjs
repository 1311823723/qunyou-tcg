import test from 'node:test';
import assert from 'node:assert/strict';
import {roomRuntime,role} from './fixtures/auto-room-runtime.mjs';
import {characterSkillForId} from '../../worker/src/skills/character-registry.mts';
const id='char_012_baizi_bird-eater';
test('empty retired area offers decline and does not unlock opponent banish',()=>{
 const module=characterSkillForId(id);let prompt;
 const ctx={player:{retired:[]},setPrompt(step,p){prompt=p;},clearPrompt(){prompt=undefined;},continuation:{step:'bird-eater-own'},opponent(){throw Error('must not banish without recovery');}};
 module.activate(ctx);assert.equal(prompt.min,0);assert.equal(prompt.options[0].value,'none');
 assert.equal(module.resolveChoice(ctx,prompt,{value:'none'}),true);assert.equal(prompt,undefined);
});
test('self retirement is a valid recovery target and recovery may be declined',async()=>{
 for(const recover of [true,false]){
  const r=await roomRuntime([id]);await r.activate();
  assert.equal(r.state.prompt.min,0);assert.equal(r.owner.retired.length,1);
  const self=r.owner.retired[0].instanceId;
  await r.choose(recover?{cardInstanceIds:[self]}:{value:'none'});
  assert.equal(r.state.prompt,undefined);assert.equal(r.owner.retired.length,recover?0:1);
  if(recover)assert.ok(r.owner.characterDeck.some(c=>c.instanceId===self));
 }
});
test('persisted empty recovery prompt resumes after reload',async()=>{
 const r=await roomRuntime([id]);await r.activate();
 r.owner.retired=[];r.owner.characterSlots[0]=role('source',id); // source may be a copied skill still in play
 r.state.prompt.context.continuation.sourceInstanceId='source';
 r.state.prompt.min=1;r.state.prompt.cardInstanceIds=[];r.state.prompt.selectableCards=[];r.state.prompt.options=[];
 const saved=structuredClone(r.state);let init;
 const ctx={storage:{async get(){return saved;},async put(){},async setAlarm(){}},getWebSockets:()=>r.sockets,blockConcurrencyWhile(f){init=f();}};
 const restored=new r.room.constructor(ctx,{BATTLE_LOBBY:{getByName:()=>({async upsertRoom(){},async removeRoom(){}})}});await init;
 const snap=restored.snapshotFor('p1');assert.equal(snap.game.prompt.min,0);
 assert.ok(snap.game.legalActions.some(a=>a.payload?.value==='none'));
 await restored.commitAction(restored.state.players[0],{type:'choice:submit',payload:{promptId:saved.prompt.id,value:'none'},actionId:'resume',baseRevision:saved.revision});
 assert.equal(restored.state.prompt,undefined);
});
