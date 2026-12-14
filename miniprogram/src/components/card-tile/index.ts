import { cardPreview,discardPreview } from '../../services/card-preview';
type Runtime = { timer?:ReturnType<typeof setTimeout>;observer?:WechatMiniprogram.IntersectionObserver;visible?:boolean;revision?:number;detached?:boolean };
Component({
 properties:{card:{type:Object,value:{id:'',image:'',name:'',kind:'',role:''}}},
 data:{failed:false,ready:false,previewImage:'',previewLoading:false,previewUnavailable:false},
 lifetimes:{
  attached(){
   const state=this as unknown as Runtime;state.detached=false;
   state.timer=setTimeout(()=>{if(!this.data.ready)this.setData({ready:true});},15000);
   state.observer=this.createIntersectionObserver({});
   state.observer.relativeToViewport({top:160,bottom:160}).observe('.cover-wrap',entry=>{
    state.visible=entry.intersectionRatio>0;
    if(state.visible)this.upgrade();else{state.revision=(state.revision||0)+1;this.setData({previewImage:'',previewLoading:false});}
   });
  },
  detached(){const state=this as unknown as Runtime;state.detached=true;state.revision=(state.revision||0)+1;clearTimeout(state.timer);state.observer?.disconnect();}
 },
 observers:{'card.id,card.image':function(){const state=this as unknown as Runtime;state.revision=(state.revision||0)+1;this.setData({failed:false,ready:false,previewImage:'',previewLoading:false,previewUnavailable:false});if(state.visible)this.upgrade();}},
 methods:{
  upgrade(){
   const state=this as unknown as Runtime;if(this.data.previewLoading||this.data.previewImage||!this.data.card.id)return;
   const revision=state.revision=(state.revision||0)+1,id=this.data.card.id;
   this.setData({previewLoading:true,previewUnavailable:false});
   void cardPreview(id).then(image=>{
    if(state.detached||!state.visible||state.revision!==revision||this.data.card.id!==id)return;
    this.setData({previewImage:image,previewLoading:false,previewUnavailable:!image,failed:image?false:this.data.failed});
   });
  },
  open(){this.triggerEvent('open',{id:this.data.card.id});},
  load(){if(!this.data.ready)this.setData({ready:true});},
  error(e:WechatMiniprogram.CustomEvent){if(e.currentTarget.dataset.source!==(this.data.previewImage||this.data.card.image))return;if(this.data.previewImage){discardPreview(this.data.card.id);this.setData({previewImage:'',previewUnavailable:true});return;}this.setData({failed:true,ready:true});},
  retry(){this.setData({failed:false,ready:false,previewImage:'',previewUnavailable:false});this.upgrade();}
 }
});
