import { catalog, findCard } from './catalog';

// 微信分包异步 require；显式路径让编译器识别依赖，不能用小游戏的 loadSubpackage。
declare const require: (path:string, success:(value:unknown)=>void, fail:(error:unknown)=>void)=>void;
const packs = new Map<string, Promise<void>>();
const pending = new Map<string, Promise<string>>();
let directory = '';
let active=0;
const queue:Array<()=>void>=[];
function schedule(start:()=>void){queue.push(start);pump();}
function pump(){while(active<2&&queue.length){active++;queue.shift()!();}}
function loadPack(pack:string):Promise<void> {
 const existing=packs.get(pack);if(existing)return existing;
 const task=new Promise<void>((resolve,reject)=>schedule(()=>{
  let settled=false;
  const finish=(error?:unknown)=>{if(settled)return;settled=true;clearTimeout(timeout);active--;pump();if(error)reject(error);else resolve();};
  const timeout=setTimeout(()=>finish(new Error('Card package timeout')),20000);
  const success=()=>finish(),failure=(error:unknown)=>finish(error||new Error('Card package failed'));
  try{
  switch(pack){
   case 'cardpack-01':require('../cardpack-01/preview',success,failure);break;
   case 'cardpack-02':require('../cardpack-02/preview',success,failure);break;
   case 'cardpack-03':require('../cardpack-03/preview',success,failure);break;
   case 'cardpack-04':require('../cardpack-04/preview',success,failure);break;
   case 'cardpack-05':require('../cardpack-05/preview',success,failure);break;
   case 'cardpack-06':require('../cardpack-06/preview',success,failure);break;
   case 'cardpack-07':require('../cardpack-07/preview',success,failure);break;
   case 'cardpack-08':require('../cardpack-08/preview',success,failure);break;
   case 'cardpack-09':require('../cardpack-09/preview',success,failure);break;
   case 'cardpack-10':require('../cardpack-10/preview',success,failure);break;
   default:failure(new Error('Unknown card package'));
  }
  }catch(error){failure(error);}
 }));
 packs.set(pack,task);task.catch(()=>packs.delete(pack));return task;
}
export function discardPreview(id:string,face=0){
 if(!findCard(id)?.faces[face])return;
 try{wx.getFileSystemManager().unlinkSync(cacheDirectory()+'/'+id+'-'+face+'.jpg');}catch{}
}
function cacheDirectory():string {
 if(directory)return directory;
 const fs=wx.getFileSystemManager();
 const root=wx.env.USER_DATA_PATH;
 const current='baolvtuan-preview-'+catalog.contentVersion;
 const dir=root+'/'+current;
 // 只清理由此功能创建的旧版本缓存，收藏和其他用户文件不受影响。
 try {for(const name of fs.readdirSync(root))if(/^baolvtuan-preview-[a-f0-9]{12}$/.test(name)&&name!==current)try{fs.rmdirSync(root+'/'+name,true);}catch{}}catch{}
 try{fs.mkdirSync(dir,true);}catch{fs.accessSync(dir);}
 directory=dir;return dir;
}
export function cardPreview(id:string,face=0):Promise<string> {
 const card=findCard(id),image=card?.faces[face]?.hdImage;
 if(!card||!image||!image.startsWith('/'+card.pack+'/hd/'))return Promise.resolve('');
 const key=id+'-'+face;const existing=pending.get(key);if(existing)return existing;
 const task=(async()=>{
  try{
   const fs=wx.getFileSystemManager(),dest=cacheDirectory()+'/'+key+'.jpg';
   try{fs.accessSync(dest);return dest;}catch{}
   await loadPack(card.pack);
   await new Promise<void>((resolve,reject)=>fs.copyFile({srcPath:image.slice(1),destPath:dest,success:()=>resolve(),fail:reject}));
   return dest;
  }catch{return '';}
 })();
 pending.set(key,task);void task.then(()=>pending.delete(key));return task;
}
