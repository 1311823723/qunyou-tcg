import type { AutoPublicEvent } from "../lib/auto-action-types";
import type { Catalog } from "./battle-types";

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Use table coordinates, including the clockwise phone stage.
function center(element: Element, rotated: boolean) {
  const r = element.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  return rotated ? {x:y, y:innerWidth-x} : {x,y};
}

export function drawAim(layer: Element, from: Element, targets: Element[], rotated: boolean, kind: "attack" | "skill" | "cost") {
  const marker = layer.id + "-direction";
  const a = center(from,rotated);
  const lines = targets.filter(el=>el !== from && el.getBoundingClientRect().width).map(el => {
    const b = center(el,rotated);
    const distance = Math.hypot(b.x-a.x,b.y-a.y);
    if (distance < 10) return "";
    const inset = Math.min(28,distance/4);
    const dx = inset*(b.x-a.x)/distance, dy = inset*(b.y-a.y)/distance;
    return `<line x1="${a.x+dx}" y1="${a.y+dy}" x2="${b.x-dx}" y2="${b.y-dy}" marker-end="url(#${marker})"/>
      <circle cx="${b.x}" cy="${b.y}" r="${inset*.72}"/><circle cx="${b.x}" cy="${b.y}" r="3" fill="currentColor"/>`;
  }).join("");
  if (lines) layer.innerHTML = `<svg class="auto-target-lines" data-aim="${kind}" width="100%" height="100%">
    <defs><marker id="${marker}" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7L2 3.5Z" fill="currentColor"/></marker></defs>
    ${lines}</svg>`;
}

export function damageText(event: AutoPublicEvent) {
  if (event.type === "strike_dodged") return "【闪避】抵消了【出刀】";
  if (event.type === "damage_prevented") return event.amount ? `防止 ${event.amount} 点伤害` : "伤害已防止";
  if (event.type === "damage_after" && event.damageBonus)
    return `伤害 +${event.damageBonus}　实际造成 ${event.amount} 点伤害`;
}

export function isBattleVisual(event: AutoPublicEvent) {
  return event.type === "skill_used" || event.costSlot !== undefined || event.effectSlot !== undefined ||
    (event.cause?.kind === "skill" && event.type === "damage_after") || !!damageText(event);
}

export function showBattleVisual(root: HTMLElement, event: AutoPublicEvent, catalog: Catalog, actor: string, rotated: boolean, sourceSlot?: number) {
  const layer = document.getElementById("auto-combat-layer");
  if (!layer || document.hidden) return;
  const source = root.querySelector(`[data-player-id="${CSS.escape(event.sourcePlayerId || "")}"]`);
  const origin = sourceSlot === undefined ? null : source?.querySelectorAll(".auto-slot")[sourceSlot];
  const skill = event.type === "skill_used" && catalog.cards[event.characterDefinitionId || ""];
  const cost = event.costSlot !== undefined;
  let title = damageText(event);
  let subtitle = actor;
  if (skill && skill.kind === "character") {
    if (origin && !reduced()) origin.animate([
      { filter:"brightness(1)" }, { filter:"brightness(1.45) drop-shadow(0 0 10px #ffd376)" }, { filter:"brightness(1)" }
    ],{duration:1100});
    title = skill.skillName || "发动技能";
    subtitle = `${actor} · ${skill.name}`;
  } else if (cost) {
    const retire = event.type === "character_retired";
    title = retire ? "支付退场费用" : "支付休整费用";
    subtitle = `${actor} · 第 ${event.costSlot! + 1} 位 → ${retire ? "退场区" : "角色牌堆"}`;
    const slot = source?.querySelectorAll(".auto-slot")[event.costSlot!];
    const dest = source?.querySelector(retire ? ".auto-retired-toggle" : ".auto-player__identity");
    if (slot && dest && !reduced()) {
      const a = center(slot,rotated), b = center(dest,rotated);
      const ghost = document.createElement("img");
      ghost.src = "/cards/backs/character.webp";
      ghost.className = "combat-payment";
      ghost.style.left = a.x+"px"; ghost.style.top = a.y+"px";
      layer.append(ghost);
      const flight = ghost.animate([
        { transform:"rotate(0) scale(1)",opacity:1 },
        { transform:`rotate(${retire ? -12 : 90}deg) scale(.9)`,offset:.4,opacity:1 },
        { transform:`translate(${b.x-a.x}px,${b.y-a.y}px) scale(.18)`,opacity:0 }
      ],{duration:810,easing:"ease-in-out"});
      flight.onfinish = () => ghost.remove();
    }
  }
  if (event.effectSlot !== undefined || (event.cause?.kind === "skill" && event.type === "damage_after")) {
    const target = root.querySelector(`[data-player-id="${CSS.escape(event.targetPlayerId || "")}"]`);
    const from = origin || source?.querySelector(".auto-body-card");
    const to = event.effectSlot === undefined ? target?.querySelector(".auto-body-card")
      : target?.querySelectorAll(".auto-slot")[event.effectSlot];
    if (from && to) {
      const aim = document.createElement("div");
      aim.id = "combat-resolution";
      drawAim(aim,from,[to],rotated,"skill");
      layer.append(aim);
      window.setTimeout(()=>aim.remove(),920);
    }
    title = event.effectSlot === undefined ? `技能造成 ${event.amount} 点伤害`
      : `第 ${event.effectSlot+1} 位角色${event.type === "character_retired" ? "退场" : "休整"}`;
  }
  if (!title) return;
  const cue = document.createElement("div");
  cue.className = "combat-caption";
  cue.dataset.cue = event.type;
  if (skill && skill.imagePath) {
    const face = document.createElement("img");
    face.alt = ""; face.src = skill.imagePath;
    cue.append(face);
  }
  const label = document.createElement("small"), name = document.createElement("strong");
  label.textContent = subtitle; name.textContent = title;
  cue.append(label,name);
  if (skill && skill.text && skill.text.length <= 48) {
    const effect = document.createElement("span");
    effect.textContent = skill.text;
    cue.append(effect);
  }
  layer.append(cue);
  const enter = reduced() ? "none" : "translateY(8px) scale(.95)";
  const fade = cue.animate([{opacity:0, transform:enter},{opacity:1,transform:"none",offset:.13},
    {opacity:1,offset:.82},{opacity:0}], {duration:skill ? 1280 : 970});
  fade.onfinish = () => cue.remove();
}
