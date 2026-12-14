import type { BotAction, BotDecision } from "./decision";

export const STRATEGY_VERSION = "strategy-v3";
type Card = Record<string, any>;
const STRIKE = "hand_basic_001", DODGE = "hand_basic_002", AID = "hand_basic_003", WILD = "hand_basic_004";

/** Pure evaluation of the same whitelist sent to the model. Never receives room state. */
export function strategyCandidates(d: BotDecision) {
  const me = d.players.find(p => p.id === d.you)!;
  const enemy = d.players.find(p => p.id !== d.you);
  const profile = me.body?.definitionId;
  const combo = profile === "body_combo_001", defensive = profile === "body_defense_001";
  const intelligence = profile === "body_mizai_001", mimic = profile === "body_trans_001";
  const dispatch = profile === "body_dispatch_001", ambush = profile === "body_ambush_001";
  const own = [...(me.hand || []), ...(me.characterSlots || []).filter(Boolean), ...(me.retired || [])];
  const visible = [...own, ...(d.game.prompt?.selectableCards || []), ...(d.game.handDiscard || []), ...(enemy?.characterSlots || []).filter(Boolean)];
  const cardById = new Map<string, Card>(visible.map(c => [c.instanceId, c]));
  const definitions = new Map<string, Card>(d.cardDefinitions.map(c => [c.id, c]));
  const def = (c?: Card) => definitions.get(c?.definitionId) || {};
  const held = (id: string) => (me.hand || []).filter((c: Card) => c.definitionId === id).length;
  const incoming = d.game.stack?.at(-1);
  const damage = Math.max(1, Number(incoming?.damage || 1));
  const threatened = incoming?.targetPlayerId === d.you;
  const lethal = threatened && damage >= me.health + (me.bodyState?.dynamaxHealth || 0);
  const playableActions = d.legalActions.filter(a => a.type === "hand:play" && definitions.get(String(a.payload?.resolvedAs || cardById.get(String(a.payload?.instanceId))?.definitionId))?.handType === "行动");
  const shortage = Math.max(0, (me.maxHealth || 7) - me.health);

  function worth(c?: Card): number {
    if (!c?.definitionId) return 10; // Unknown identities are never guessed.
    const definition = def(c);
    if (c.definitionId === AID) return me.health <= 2 ? 100 : 38 + shortage * 6;
    if (c.definitionId === DODGE) return (me.health <= 3 ? 65 : 35) + (defensive ? 18 : 0) - Math.max(0, held(DODGE) - 2) * 8;
    if (c.definitionId === WILD) return 95;
    if (c.definitionId === STRIKE) return enemy?.health <= 2 ? 65 : 24 + (profile === "body_aggro_001" ? 12 : 0);
    if (definition.cardType === "角色") {
      const role = definition.mainRole;
      return 25 + (role === "资源" ? 15 : 0) + (role === "防御" && me.health <= 3 ? 30 : 0)
        + (role === "强攻" && enemy?.health <= 2 ? 25 : 0) + (combo && (definition.tags || []).includes("行动牌") ? 15 : 0);
    }
    return 30 + (combo && definition.handType === "行动" ? 15 : 0) + (c.definitionId === "hand_trick_001" ? 15 : 0);
  }
  function costValue(action: BotAction, selected: string[]) {
    const cost = action.interaction?.cost;
    const ids = selected.length ? selected : cost?.fixedIds || [];
    if (cost?.kind === "none" || (!cost && action.selection?.kind !== "skill-cost")) return 0;
    return ids.reduce((total, id) => {
      const c = cardById.get(id);
      if (cost?.kind === "retire") return total + worth(c) * 0.65;
      // Preserve ready defensive roles for the other player's turn and skills still usable now.
      const usable = d.legalActions.some(a => a.type === "skill:activate" && a.payload?.instanceId === id && a.id !== action.id);
      return total + (c?.rested ? 0 : worth(c) * 0.15 + (usable ? 12 : 0));
    }, 0);
  }
  function score(action: BotAction) {
    const value = String(action.payload?.value || "");
    const c = cardById.get(String(action.payload?.instanceId || ""));
    const id = String(action.payload?.resolvedAs || c?.definitionId || "");
    const definition = def(c);
    if (value === "aid") return 2000 - (c?.definitionId === WILD ? 20 : 0);
    if (action.type === "response:pass" || value === "pass" || value === "none") return 0;
    if (action.type === "phase:advance") return 0;
    if (action.type === "response:play") {
      if (incoming?.sourcePlayerId === d.you) return -100; // Do not negate our own action card.
      const conservation = c?.definitionId === WILD ? 18 : 0;
      return (lethal ? 1500 : threatened ? 160 + damage * 40 : 85) - conservation;
    }
    if (value.startsWith("decoy:")) return lethal ? 1400 : 150;
    if (action.type === "character:deploy") return 70;
    if (action.type === "character:reveal") {
      // Preserve ambush identities; skills themselves reveal when required by the engine.
      const role = (me.characterSlots || [])[Number(action.payload?.slotIndex)];
      return def(role).mainRole === "伏击" ? -5 : 12;
    }
    if (action.type === "body:activate") {
      if (profile === "body_blood_001") return shortage >= 2 ? 350 : shortage ? 110 : -10;
      if (ambush) return me.retired.some((role: Card) => def(role).mainRole === "伏击") ? 180 : -10;
      if (dispatch) return me.characterSlots.some((role: Card) => !role || role.rested) ? 170 : 15;
      return lethal ? 1600 : 55;
    }
    if (action.type === "hand:play") {
      if (id === AID) return shortage ? (me.health <= 2 ? 1200 : 100 + shortage * 20) : -100;
      if (id === STRIKE) {
        // A one-hit opportunity is an estimate: hidden dodges/aid remain unknown.
        const finisher = enemy?.health <= 1 && !(enemy?.bodyState?.dynamaxHealth > 0);
        return (finisher ? 650 : 95) + (enemy?.handCount === 0 ? 35 : 0) - (c?.definitionId === WILD && me.health <= 2 ? 70 : 0);
      }
      const synergy = combo ? 22 : 0;
      if (id === "hand_trick_001") return 160 + synergy;
      if (id === "hand_trick_002" || id === "hand_trick_003") return enemy?.handCount > 0 ? 135 + synergy : -20;
      if (id === "hand_trick_004") {
        const target = enemy?.characterSlots?.[Number(action.payload?.targetSlotIndex)];
        return 100 + worth(target) * .25 + synergy;
      }
      if (id === "hand_trick_005") {
        const expensive = d.legalActions.some(a => a.type === "skill:activate" && a.interaction?.cost?.kind === "rest" && Number(a.interaction.cost.amount) > 1);
        return expensive ? 180 + synergy : -10; // Save cost reduction until it has a recipient.
      }
      if (id === "hand_trick_006") return 80 + synergy;
      return 60 + synergy;
    }
    if (action.type === "skill:activate") {
      const tags: string[] = definition.tags || [];
      const effect = String(action.interaction?.effectText || definition.effectText || "");
      // Deck-specific sequencing uses visible legal follow-ups, never a copied hidden state.
      if (id === "char_009_weixiaokele_hitman") return -5; // Preserve direct damage instead of trading it for rest.
      if (id === "char_015_weixiaokele_lobbyist") return held(STRIKE) ? 220 : -10;
      if (id === "char_058_xiangcai_politician") return playableActions.length ? 235 : -10;
      if (id === "char_070_huihuan_silent-hunter") return playableActions.some(a => ["hand_trick_002", "hand_trick_003"].includes(cardById.get(String(a.payload?.instanceId))?.definitionId)) ? 230 : -10;
      if (id === "char_002_weixiaokele_assassin") return -5; // A blind role guess usually gives the opponent a card.
      if (id === "char_008_baizi_hitman") return enemy?.health <= 1 ? 1000 : 110;
      if (id === "char_011_baizi_bomber") return enemy?.health <= Math.min(2, me.characterSlots.filter(Boolean).length) ? 1000 : 100;
      if (id === "char_065_dong_high-priest" && !shortage) return -5;
      if (id === "char_066_linglong_ninja" && !held(STRIKE)) return -5;
      if (["char_020_baizi_ironclad", "char_047_miaosila_ironclad", "char_052_fengyaojing_desert-butcher", "char_022_weixiaokele_goblin"].includes(id)) {
        if (!held(STRIKE) || (id === "char_020_baizi_ironclad" && me.health <= 2)) return -10;
        return 215;
      }
      if (id === "char_073_xiaoapan_bee-medic") return shortage ? 180 + shortage * 20 : -10;
      if (id === "char_095_pangpanghali_prophet" && me.health <= 1) return -20;
      if (id === "char_071_xiangcai_lover") return enemy?.health <= 2 ? 1000 : 130;
      let result = 55;
      if (intelligence && /观看.*手牌|查看.*牌堆|观看共用手牌/.test(effect)) result += 90;
      if (mimic && /视为|当作/.test(effect)) result += 45;
      if (ambush && definition.mainRole === "伏击") result += 35;
      if (tags.includes("资源") || /摸.*张|加入手牌/.test(effect)) result += 45;
      if (tags.includes("强化") && held(STRIKE)) result += 65; // Set up before attacking.
      if (definition.mainRole === "防御" && threatened) result += lethal ? 1300 : 150;
      if (definition.mainRole === "强攻" && enemy?.health <= 2) result += 80;
      if (combo && /行动牌/.test(effect)) result += 30;
      if (/失去.*体力|受到.*伤害/.test(effect) && /你失去|你受到/.test(effect) && me.health <= 2) result -= 100;
      return result;
    }
    if (value === "recall") return 80;
    if (value === AID) return shortage ? 200 + shortage * 20 : -10;
    if (value === STRIKE) return enemy?.health <= 1 ? 500 : 100;
    if (value === "rage") return held(STRIKE) ? 110 : -10;
    if (value === "calm") return playableActions.length ? 120 : -10;
    if (value.startsWith("discharge:")) {
      const amount = Number(value.split(":")[1]);
      return amount >= (enemy?.health || 7) ? 700 : 80 + amount * 25;
    }
    if (value === "discharge") return me.characterSlots.some((c: Card) => c && !c.rested && c.definitionId !== "char_060_linglong_defect-robot") ? 75 : -5;
    if (value === "charge") return 40;
    if (value === "basic" || value === "action") return value === (enemy?.body?.definitionId === "body_combo_001" ? "action" : "basic") ? 45 : 25;
    if (value.startsWith("body:")) return 100;
    // Public prompt encodings, not the engine's private continuation context.
    const order = value.match(/^b:(-?\d+)\|o:([\d,]*)$/);
    if (order) {
      const shown = d.game.prompt?.selectableCards || [];
      const sequence = order[2] ? order[2].split(",").map(Number) : [];
      return 40 + sequence.reduce((sum, index, position) => sum + worth(shown[index]) / (position + 1), 0)
        - (Number(order[1]) >= 0 ? worth(shown[Number(order[1])]) * .1 : 0);
    }
    const shown = d.game.prompt?.selectableCards || [];
    const takeAndOrder = value.match(/^(\d+)\|([\d,]*)$/);
    if (takeAndOrder) return 70 + worth(shown[Number(takeAndOrder[1])]);
    const topBottom = value.match(/^top:([\d,]*)\|bottom:([\d,]*)$/);
    if (topBottom) return 40 + (topBottom[1] ? topBottom[1].split(",").reduce((sum, index, position) => sum + worth(shown[Number(index)]) / (position + 1), 0) : 0);
    if (shown.length && /顺序/.test(d.game.prompt?.message || "")) {
      if (value === "keep") return 40 + worth(shown[0]);
      if (value === "swap") return 40 + worth(shown[1]);
      if (value.startsWith("bottom:")) return 35 + worth(shown[1 - Number(value.split(":")[1])]);
    }
    if (value === "hand" && intelligence) return 85;
    if (intelligence && value === "discard") return enemy?.handCount <= 2 ? 70 : 35;
    if (value === "draw" || value === "judge" || value === "deploy") return 60;
    // Known choice encodings refer only to cards exposed by the current prompt.
    const take = value.match(/^take:(\d+)\|/);
    if (take) return 40 + worth(d.game.prompt?.selectableCards?.[Number(take[1])]);
    const option = d.game.prompt?.options?.find((o: Card) => o.value === value);
    const label = String(option?.label || "");
    if (/受到.*伤害|失去.*体力/.test(label)) return me.health <= 2 ? -500 : -40;
    if (/休整角色位/.test(label) && /^\d+$/.test(value)) return 50 - worth(me.characterSlots?.[Number(value)]) * .2;
    if (action.selection) return 40;
    return 25;
  }

  const candidates: Array<{ action: BotAction; selectedIds: string[]; score: number }> = [];
  for (const action of d.legalActions) {
    const selection = action.selection;
    if (!selection) { candidates.push({action, selectedIds: [], score: score(action) - costValue(action, [])}); continue; }
    const message = String(d.game.prompt?.message || "");
    const ownHandIds = new Set((me.hand || []).map((c: Card) => c.instanceId));
    const discardOwn = /弃置|交给|交出/.test(message) && !/加入手牌|弃牌区|不.*弃置/.test(message) && selection.cardInstanceIds.every(id => ownHandIds.has(id));
    const replacing = dispatch && /洗回角色牌堆/.test(message);
    const paying = selection.kind === "skill-cost" || d.game.prompt?.kind === "discard" || discardOwn || replacing;
    const distinctNames = /不同名称/.test(message);
    const ids = [...selection.cardInstanceIds].sort((a, b) => {
      const rank = (id: string) => replacing ? (cardById.get(id)?.rested ? -100 : worth(cardById.get(id))) : paying ? costValue({...action, interaction:{...action.interaction, cost: action.interaction?.cost || {kind:"retire"}}}, [id]) : -worth(cardById.get(id));
      return rank(a) - rank(b);
    });
    if (selection.kind === "order") {
      candidates.push({action, selectedIds: ids, score: score(action)});
      continue;
    }
    // Optional gains select up to max; fees/discards pay the required minimum.
    // Keep bounded alternatives for effect-specific validation in the shared engine.
    const counts = replacing
      ? [Math.max(selection.min, selection.cardInstanceIds.filter(id => cardById.get(id)?.rested).length)]
      : paying ? [selection.min] : Array.from({length: selection.max - selection.min + 1}, (_, i) => selection.max - i);
    let count = 0;
    for (const size of counts) {
      const choose = (start: number, selected: string[]) => {
        if (count >= 64) return;
        if (selected.length === size) {
          count++;
          const utility = replacing ? selected.reduce((s,id)=>s+(cardById.get(id)?.rested ? 20 : -worth(cardById.get(id))),0) : paying ? -selected.reduce((s,id)=>s+worth(cardById.get(id))*.1,0) : selected.reduce((s,id)=>s+worth(cardById.get(id))*.1,0);
          candidates.push({action, selectedIds:selected, score:score(action) + utility - costValue(action, selected)});
          return;
        }
        for (let i=start;i<ids.length;i++) {
          if (distinctNames && selected.some(id => cardById.get(id)?.definitionId === cardById.get(ids[i])?.definitionId)) continue;
          choose(i+1,[...selected,ids[i]]);
        }
      };
      choose(0,[]);
    }
  }
  return candidates.sort((a,b)=>b.score-a.score);
}
