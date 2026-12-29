import type { AutoPublicEvent } from "../lib/auto-action-types";
import { practiceCards } from "../lib/battle-practice";
import type { BattleSound } from "./auto-battle-feedback";

export type Impact = "strike" | "dodge" | "damage" | "heal";

export function combatCue(event: AutoPublicEvent) {
  let kind: Impact;
  let player = event.targetPlayerId;
  if (event.type === "card_used" && event.cardDefinitionId === practiceCards.strike) {
    kind = "strike";
  } else if (event.type === "strike_dodged") {
    // The dodge targets the attacker. The player who cancelled the strike moves.
    kind = "dodge";
    player = event.sourcePlayerId;
  } else if (event.type === "damage_after" && Number(event.amount) > 0) {
    kind = "damage";
  } else if (event.type === "health_recovered" && Number(event.amount) > 0) {
    kind = "heal";
  } else return;
  return { kind, player, amount: Number(event.amount) };
}

export function showImpact(root: HTMLElement, event: AutoPublicEvent, sound: BattleSound) {
  const cue = combatCue(event);
  if (!cue || document.hidden) return;
  const {kind, player, amount} = cue;
  const side = player ? root.querySelector(`[data-player-id="${CSS.escape(player)}"]`)
    : root.querySelector(`.auto-player:not([data-player-id="${CSS.escape(event.sourcePlayerId || "")}"])`);
  const body = side?.querySelector<HTMLElement>(".auto-body-card") || side?.querySelector<HTMLElement>(".auto-health-counter");
  if (!body) return;
  const rect = body.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  sound.impact(kind);
  const overlay = document.createElement("div");
  overlay.className = "combat-impact";
  overlay.dataset.impact = kind;
  overlay.dataset.owner = side!.getAttribute("data-player-id") || "";
  overlay.setAttribute("aria-hidden", "true");
  const x = rect.left + rect.width/2;
  const y = rect.top + rect.height/2;
  const dir = x < innerWidth/2 ? 1 : -1;
  const size = Math.max(86, Math.min(180, rect.height * 1.2));
  overlay.style.cssText = `left:${x}px;top:${y}px;width:${size}px;height:${size}px;--dir:${dir};`;
  const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = kind === "strike" ? 490 : kind === "dodge" ? 640 : 740;
  if (kind === "strike" || kind === "dodge") {
    overlay.innerHTML = kind === "strike" ?
      '<svg viewBox="0 0 160 160"><path fill="currentColor" d="M-15 150 Q92 107 166 -6 Q111 115 -15 150"/><path fill="#fffde8" d="M-15 150 Q92 107 166 -6 Q99 112 -15 150"/><path fill="#ffda85" d="M15 151 Q107 108 145 56 Q105 115 15 151"/></svg>' :
      '<svg viewBox="0 0 160 160"><path fill="currentColor" d="M8 71 Q68 48 158 57 Q77 58 8 71 M-8 92 Q51 72 139 75 Q70 78 -8 92 M28 106 Q68 92 161 89 Q96 99 28 106"/></svg>';
  } else {
    overlay.innerHTML = '<i class="impact-ring"></i>';
  }
  if (kind !== "strike") {
    const label = document.createElement("strong");
    label.textContent = kind === "dodge" ? "闪避" : (kind === "heal" ? "+" : "−") + amount;
    overlay.append(label);
  }
  if (motion) {
    if (kind === "dodge") {
      body.animate([{translate:"0"},{translate:`${dir*28}px -5px`,offset:.3},{translate:"0"}],{duration:480,easing:"ease-out"});
      const art = body.querySelector("img");
      if (art) {
        const shadow = art.cloneNode(false) as HTMLImageElement;
        shadow.removeAttribute("id");
        shadow.style.cssText = `width:${rect.width}px;height:${rect.height}px`;
        overlay.prepend(shadow);
      }
    }
    if (kind === "damage") body.animate([0,-6,5,-3,2,0].map(dx=>({translate:dx+"px 0"})),{duration:310});
    if (kind === "damage" || kind === "heal") {
      for(let i=0;i<12;i++) {
        const mote = document.createElement("i");
        mote.className = "impact-spark";
        const angle = i * Math.PI / 6;
        const rise = kind === "heal";
        const dx = rise ? (i%6-2.5)*size*.13 : Math.cos(angle)*size*.56;
        const dy = rise ? -size*.52 : Math.sin(angle)*size*.56;
        mote.animate([
          {transform:`translate(${rise?dx:0}px,${rise?size*.36:0}px) scale(.3)`,opacity:0},
          {opacity:1,offset:.22},
          {transform:`translate(${dx}px,${dy}px) rotate(45deg)`,opacity:0}
        ],{duration:rise?560:390,delay:i*(rise?14:5),fill:"both",easing:"ease-out"});
        overlay.append(mote);
      }
    }
  }
  document.body.append(overlay);
  const fade = overlay.animate([{opacity:0},{opacity:1,offset:.12},{opacity:1,offset:.65},{opacity:0}],{duration});
  fade.finished.then(()=>overlay.remove(),()=>overlay.remove());
}
