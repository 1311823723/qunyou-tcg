import type { Impact } from "./combat-effects";
import { automaticStep } from "../lib/battle-pacing";
/** Attention derives from viewer-safe snapshots, not just whose turn it is. */
export interface AttentionSnapshot {
  you: string;
  game: { started: boolean; winnerId?: string; turnNumber: number; phase: string; currentPlayerId?: string; prompt?: { id: string; playerId: string; kind: string }; legalActions?: Array<{type:string}> };
}
export function attentionFor(snapshot?: AttentionSnapshot) {
  const g = snapshot?.game;
  if (!g?.started || g.winnerId || snapshot?.you === "spectator") return {state:"waiting",key:"",title:"",hint:""};
  const active = g.prompt ? g.prompt.playerId === snapshot!.you : g.currentPlayerId === snapshot!.you;
  if (!active || !g.legalActions?.length) return {state:"waiting",key:"",title:"等待对手",hint:"对手行动时，你仍可查看卡牌详情。"};
  if (automaticStep(g, snapshot!.you)) return {state:"waiting",key:"",title:"正在自动继续",hint:"当前没有需要你选择的操作。"};
  const response = g.prompt?.kind === "response" || g.prompt?.kind === "dying";
  return {state:response?"response":"ready",key:`${g.turnNumber}:${g.phase}:${g.prompt?.id || "turn"}`,title:response?"需要你响应":g.prompt?"请选择":"轮到你行动",hint:g.prompt?"按下方提示完成选择。":g.phase==="play"?"亮绿色卡牌可用；点击卡牌选择行动。":g.phase==="deployment"?"角色自动上阵；可选择主动明置，完成后推进阶段。":"查看操作区，完成当前阶段。"};
}

export class BattleSound {
  private context?: AudioContext;
  private samples = new Map<Impact, Promise<AudioBuffer>>();
  private active = new Set<AudioBufferSourceNode>();
  enabled = true;
  private sample(kind: Impact, ctx: AudioContext) {
    const cached = this.samples.get(kind);
    if (cached) return cached;
    const buffer = fetch("/audio/combat/" + kind + ".wav")
      .then(response => response.arrayBuffer()).then(bytes => ctx.decodeAudioData(bytes));
    this.samples.set(kind, buffer);
    buffer.catch(() => this.samples.delete(kind));
    return buffer;
  }
  impact(kind: Impact) {
    const ctx = this.context;
    if (!ctx || !this.enabled || document.hidden) return;
    const start = performance.now();
    void this.sample(kind, ctx).then(buffer => {
      if (!this.enabled || document.hidden || ctx.state !== "running" || performance.now()-start > 350) return;
      const source = ctx.createBufferSource(), volume = ctx.createGain();
      volume.gain.value = .45;
      source.buffer = buffer;
      source.connect(volume).connect(ctx.destination);
      this.active.add(source);
      source.onended = () => { this.active.delete(source); source.disconnect(); volume.disconnect(); };
      source.start();
    }).catch(() => {});
  }
  constructor() { try { this.enabled = localStorage.getItem("qunyou-battle-sound") !== "off"; } catch {} }
  unlock() {
    if (!this.enabled) return;
    try {
      if (!this.context) {
        this.context = new AudioContext();
        if (typeof this.context.decodeAudioData === "function") {
          for (const kind of ["strike","damage","dodge","heal"] as const) this.sample(kind, this.context);
        }
      }
      void this.context.resume().catch(()=>{});
    } catch {}
  }
  toggle() { this.enabled=!this.enabled; try {localStorage.setItem("qunyou-battle-sound",this.enabled?"on":"off");} catch {} if(this.enabled)this.unlock(); else for(const source of this.active) source.stop(); }
  play(kind:"turn"|"response"|"win") {
    if(!this.enabled || !this.context || this.context.state!=="running" || document.hidden)return;
    const notes={turn:[523,784],response:[660,880,660],win:[523,659,784]}[kind];
    notes.forEach((frequency,index)=>{
      const ctx=this.context!,start=ctx.currentTime+index*.11,osc=ctx.createOscillator(),gain=ctx.createGain();
      osc.type="sine";osc.frequency.value=frequency;gain.gain.setValueAtTime(0,start);gain.gain.linearRampToValueAtTime(.055,start+.012);gain.gain.exponentialRampToValueAtTime(.001,start+.16);
      osc.connect(gain);gain.connect(ctx.destination);osc.start(start);osc.stop(start+.18);osc.onended=()=>{osc.disconnect();gain.disconnect();};
    });
  }
}
