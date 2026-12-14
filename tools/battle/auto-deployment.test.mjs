import test from 'node:test';
import assert from 'node:assert/strict';
import {roomRuntime,role} from './fixtures/auto-room-runtime.mjs';
for(const count of [0,3,4])test(`deployment fills automatically with ${count} occupied slots`,async()=>{
 const r=await roomRuntime();
 r.owner.characterSlots=Array.from({length:4},(_,i)=>i<count?role(`old${i}`,'char_001_keke_assassin'):null);
 r.owner.characterDeck=[role('new1','char_001_keke_assassin'),role('new2','char_002_weixiaokele_assassin')];
 await r.command('p1','phase:advance');
 assert.equal(r.state.phase,'deployment');assert.equal(r.state.deployedThisPhase,Math.min(2,4-count));
 assert.equal(r.owner.characterSlots.filter(Boolean).length,Math.min(count+2,4));
 assert.equal(r.state.prompt,undefined);
});
test('empty deck allows deployment to finish',async()=>{
 const r=await roomRuntime();await r.command('p1','phase:advance');assert.equal(r.state.phase,'deployment');
 await r.command('p1','phase:advance');assert.notEqual(r.state.phase,'deployment');
});
