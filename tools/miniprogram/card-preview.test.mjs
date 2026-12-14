import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {catalog}=require('../../miniprogram/build/services/catalog.js');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function harness(){
 const exports={},files=new Set(),loads=[],copies=[],removed=[];
 const wx={env:{USER_DATA_PATH:'/usr'},getFileSystemManager:()=>({readdirSync:()=>['baolvtuan-preview-000000000000','favorites.json'],rmdirSync:path=>removed.push(path),mkdirSync:()=>{},accessSync:path=>{if(!files.has(path))throw Error('missing');},copyFile:opt=>{copies.push(opt.srcPath);files.add(opt.destPath);opt.success();},unlinkSync:path=>files.delete(path)})};
 vm.runInNewContext(fs.readFileSync(new URL('../../miniprogram/build/services/card-preview.js',import.meta.url),'utf8'),{exports,wx,Map,Promise,setTimeout,clearTimeout,require:(name,success,fail)=>{if(name==='./catalog')return require('../../miniprogram/build/services/catalog.js');loads.push({name,success,fail});}});
 return{service:exports,files,loads,copies,removed,wx};
}
test('HD previews deduplicate card and package requests, reuse disk cache and clean only owned old versions',async()=>{
 const h=harness(),card=catalog.cards.find(c=>c.faces.length>1);
 const first=h.service.cardPreview(card.id),duplicate=h.service.cardPreview(card.id),back=h.service.cardPreview(card.id,1);
 assert.equal(first,duplicate);assert.equal(h.loads.length,1);h.loads[0].success();
 const [front,reverse]=await Promise.all([first,back]);assert.ok(front.endsWith(card.id+'-0.jpg'));assert.notEqual(front,reverse);
 assert.equal(h.copies.length,2);assert.equal(await h.service.cardPreview(card.id),front);assert.equal(h.copies.length,2);
 assert.deepEqual(h.removed,['/usr/baolvtuan-preview-000000000000']);h.service.discardPreview(card.id);assert.equal(h.files.has(front),false);
 assert.equal(await h.service.cardPreview('unknown'),'');assert.equal(await h.service.cardPreview(card.id,999),'');
});
test('package downloads have two slots; failures retain a retry path',async()=>{
 const h=harness(),cards=[...new Map(catalog.cards.map(c=>[c.pack,c])).values()].slice(0,3);
 const jobs=cards.map(c=>h.service.cardPreview(c.id));assert.equal(h.loads.length,2);
 h.loads[0].fail(Error('offline'));await flush();assert.equal(h.loads.length,3);
 h.loads[1].success();h.loads[2].success();assert.equal((await Promise.all(jobs))[0],'');
 const retry=h.service.cardPreview(cards[0].id);assert.equal(h.loads.length,4);h.loads[3].success();assert.ok(await retry);
});
test('offscreen, detached and reused card tiles ignore outdated HD callbacks',async()=>{
 let definition;const requests=[];
 vm.runInNewContext(fs.readFileSync(new URL('../../miniprogram/build/components/card-tile/index.js',import.meta.url),'utf8'),{exports:{},Component:d=>definition=d,require:()=>({cardPreview:id=>new Promise(resolve=>requests.push({id,resolve})),discardPreview:()=>{}}),setTimeout,clearTimeout});
 const instance={...definition.methods,data:{...definition.data,card:{id:'first',image:'/low.jpg'}},visible:true,setData(patch){Object.assign(this.data,patch);}};
 instance.upgrade();instance.data.card={id:'next',image:'/next.jpg'};definition.observers['card.id,card.image'].call(instance);
 requests[0].resolve('/usr/first.jpg');await flush();assert.equal(instance.data.previewImage,'');requests[1].resolve('/usr/next.jpg');await flush();assert.equal(instance.data.previewImage,'/usr/next.jpg');
 instance.data.previewImage='';instance.upgrade();instance.visible=false;requests[2].resolve('/usr/offscreen.jpg');await flush();assert.equal(instance.data.previewImage,'');
 instance.visible=true;instance.data.previewLoading=false;instance.upgrade();definition.lifetimes.detached.call(instance);requests[3].resolve('/usr/detached.jpg');await flush();assert.equal(instance.data.previewImage,'');
});
test('home face and slide changes ignore late previews without restarting flip keys',async()=>{
 let definition;const requests=[];
 vm.runInNewContext(fs.readFileSync(new URL('../../miniprogram/build/pages/home/index.js',import.meta.url),'utf8'),{exports:{},Page:d=>definition=d,require:name=>name.includes('card-preview')?{cardPreview:(id,face)=>new Promise(resolve=>requests.push({id,face,resolve})),discardPreview:()=>{}}:require('../../miniprogram/build/'+name.replace('../../','')+'.js')});
 const p={...definition,data:structuredClone(definition.data),setData(patch){Object.assign(this.data,patch);}};
 p.refreshExhibit();p.nextExhibit();p.flipExhibit();const key=p.data.exhibits[1].views[0].key;
 requests[0].resolve('/usr/old.jpg');requests[1].resolve('/usr/front.jpg');await flush();assert.notEqual(p.data.exhibitImage,'/usr/front.jpg');
 requests[2].resolve('/usr/back.jpg');await flush();assert.equal(p.data.exhibitImage,'/usr/back.jpg');assert.equal(p.data.exhibits[1].views[0].key,key);assert.equal(p.data.exhibitFace,1);
});
test('filesystem or copying failures leave thumbnails usable and can be retried',async()=>{
 const h=harness(),card=catalog.cards[0],manager=h.wx.getFileSystemManager();
 h.wx.getFileSystemManager=()=>({...manager,copyFile:opt=>opt.fail(Error('disk full'))});
 const job=h.service.cardPreview(card.id);h.loads[0].success();assert.equal(await job,'');
 h.wx.getFileSystemManager=()=>manager;assert.ok(await h.service.cardPreview(card.id));
 const unavailable=harness();unavailable.wx.getFileSystemManager=()=>{throw Error('unsupported');};assert.equal(await unavailable.service.cardPreview(card.id),'');assert.equal(unavailable.loads.length,0);
});
