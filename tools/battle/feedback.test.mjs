import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const dir=await mkdtemp(path.join(tmpdir(),'tcg-feedback-'));
const file=path.join(dir,'feedback.mjs');
await build({entryPoints:['src/scripts/auto-battle-feedback.ts'],outfile:file,bundle:true,format:'esm',platform:'node'});
const {attentionFor,BattleSound}=await import(pathToFileURL(file));
test.after(()=>rm(dir,{recursive:true,force:true}));
const snapshot=()=>({you:'p1',game:{started:true,turnNumber:1,phase:'play',currentPlayerId:'p1',legalActions:[{type:'hand:play'}]}});
test('attention follows actual decisions, including off-turn responses, not just active player',()=>{
 const s=snapshot();assert.equal(attentionFor(s).state,'ready');const key=attentionFor(s).key;s.revision=5;assert.equal(attentionFor(s).key,key);
 s.game.currentPlayerId='p2';assert.equal(attentionFor(s).state,'waiting');
 s.game.prompt={id:'r1',kind:'response',playerId:'p1'};assert.equal(attentionFor(s).state,'response');
 s.game.prompt.playerId='p2';assert.equal(attentionFor(s).key,'');
 s.you='spectator';assert.equal(attentionFor(s).key,'');
});
test('finished games and resolving nodes never claim player can act',()=>{
 const s=snapshot();s.game.legalActions=[];assert.equal(attentionFor(s).key,'');s.game.legalActions=[{type:'hand:play'}];s.game.winnerId='p1';assert.equal(attentionFor(s).key,'');
});
test('sound requires an unlocked context and respects mute and background tabs',()=>{
 const saved={AudioContext:globalThis.AudioContext,document:globalThis.document,localStorage:globalThis.localStorage};let tones=0;const preferences=new Map();
 try {
 globalThis.document={hidden:false};globalThis.localStorage={getItem:k=>preferences.get(k),setItem:(k,v)=>preferences.set(k,v)};
 globalThis.AudioContext=class {state='running';currentTime=0;resume(){return Promise.resolve();} createOscillator(){return {frequency:{},connect(){},disconnect(){},start(){tones++;},stop(){}};}createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}};}};
 const sound=new BattleSound();sound.play('turn');assert.equal(tones,0);sound.unlock();sound.play('turn');assert.equal(tones,2);
 sound.toggle();sound.play('response');assert.equal(tones,2);assert.equal(new BattleSound().enabled,false);
 sound.toggle();globalThis.document.hidden=true;sound.play('win');assert.equal(tones,2);
 }finally{for(const [k,v]of Object.entries(saved)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
});
