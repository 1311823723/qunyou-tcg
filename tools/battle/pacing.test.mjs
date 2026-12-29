import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const dir=await mkdtemp(tmpdir()+'/pacing-');
await build({entryPoints:['src/lib/battle-pacing.ts'],outfile:dir+'/pacing.mjs',bundle:true,format:'esm',platform:'node'});
const {automaticStep,computerStepDelay}=await import(pathToFileURL(dir+'/pacing.mjs'));
test.after(()=>rm(dir,{recursive:true,force:true}));
test('only inert phases advance, never play or reveal/skill decisions',()=>{
 const g={phase:'deployment',currentPlayerId:'p1',canAutoAdvancePhase:true,legalActions:[{type:'phase:advance'}],stack:[]};
 assert.equal(automaticStep(g,'p1').delay,250);
 assert.equal(automaticStep(g,'p2'),undefined);
 assert.equal(automaticStep({...g,phase:'play'},'p1'),undefined);
 assert.equal(automaticStep({...g,legalActions:[...g.legalActions,{type:'character:reveal'}]},'p1'),undefined);
 assert.equal(automaticStep({...g,canAutoAdvancePhase:false},'p1'),undefined);
 assert.equal(automaticStep({...g,stack:[{}]},'p1'),undefined);
});
test('response auto pass requires sole authoritative action, preserves body responses',()=>{
 const g={phase:'play',prompt:{kind:'response',id:'r',playerId:'p1'},legalActions:[{type:'response:pass'}]};
 assert.equal(automaticStep(g,'p1').delay,800);
 for(const type of ['body:activate','skill:activate','response:play'])assert.equal(automaticStep({...g,legalActions:[...g.legalActions,{type}]},'p1'),undefined);
 assert.equal(automaticStep({...g,prompt:{...g.prompt,kind:'dying'}},'p1'),undefined);
});
test('computer keeps visible actions readable and reduces housekeeping delay',()=>{
 assert.equal(computerStepDelay([{type:'phase:advance'}],'strategy','skill_resolved'),1450);
 assert.equal(computerStepDelay([{type:'response:pass'}],'deepseek','card_used'),1100);
 assert.equal(computerStepDelay([{type:'skill:activate'}],'strategy'),1400);
 assert.equal(computerStepDelay([{type:'hand:play'}],'strategy'),1150);
 assert.equal(computerStepDelay([{type:'phase:advance'}],'strategy'),350);
 assert.equal(computerStepDelay([{type:'response:pass'}],'strategy'),650);
 assert.equal(computerStepDelay([{type:'hand:play'}],'deepseek'),1150);
});
