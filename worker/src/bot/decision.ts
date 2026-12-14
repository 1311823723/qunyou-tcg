import type { AutoLegalAction } from "../../../src/lib/auto-action-types";
import bodies from "../../../data/cards/bodies.json";
import characters from "../../../data/cards/characters.json";
import hands from "../../../data/cards/hand_cards.json";
import { BOT_PROMPT_VERSION, BOT_SYSTEM_PROMPT } from "./prompt";

import { MODEL_BOT_DECKS, botDecksFor, type BotMode } from "../../../src/lib/bot-config";
import { strategyCandidates } from "./strategy";
export const BOT_DECKS = MODEL_BOT_DECKS;
export const strategyEnabled = (env: { BOT_ENABLED?: string }) => env.BOT_ENABLED === "true";
export const validBotDeck = (id: unknown, mode: BotMode = "deepseek"): id is string => typeof id === "string" && (botDecksFor(mode) as readonly string[]).includes(id);
export const botEnabled = (env: { BOT_ENABLED?: string; DEEPSEEK_API_KEY?: string }) => env.BOT_ENABLED === "true" && Boolean(env.DEEPSEEK_API_KEY);
type Obj = Record<string, any>;
const object = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const pick = (value: unknown, keys: string[]) => Object.fromEntries(keys.filter(key => object(value)[key] !== undefined).map(key => [key, object(value)[key]]));
const card = (value: unknown) => pick(value, ["instanceId", "definitionId", "kind", "ownerId", "faceDown", "slotIndex", "suit", "rank", "joker", "rested", "id", "label", "markerType"]);
const cards = (value: unknown) => Array.isArray(value) ? value.map(card) : [];
const definitions = new Map<string, Obj>([...bodies, ...characters, ...hands].map(value => [value.id, value]));
export type BotAction = AutoLegalAction & { id: string };
export type BotDecision = { protocolVersion: 1; promptVersion: string; matchId: string; decisionId: string; revision: number; you: string; players: Obj[]; game: Obj; cardDefinitions: Obj[]; legalActions: BotAction[] };

// Explicit projection: even the viewer snapshot can contain internal continuation data.
export function buildBotDecision(snapshot: Obj, matchId: string, decisionId: string): BotDecision {
  const game = object(snapshot.game);
  const prompt = object(game.prompt);
  const visiblePrompt = prompt.playerId === snapshot.you ? {
    ...pick(prompt, ["id", "kind", "playerId", "title", "message", "min", "max"]),
    options: (prompt.options || []).map((option: unknown) => pick(option, ["value", "label"])),
    selectableCards: cards(prompt.selectableCards),
  } : pick(prompt, ["id", "kind", "playerId"]);
  const players = (snapshot.players || []).map((player: Obj) => ({
    ...pick(player, ["id", "health", "maxHealth", "handCount", "characterDeckCount"]),
    body: card(player.body),
    bodyState: pick(player.bodyState, ["progress", "progressMax", "flipped", "extraFormUsed", "dynamaxHealth", "dynamaxEnergy"]),
    hand: player.id === snapshot.you ? cards(player.hand) : [],
    characterSlots: (player.characterSlots || []).map((slot: Obj | null, slotIndex: number) => !slot ? null : slot.faceDown && player.id !== snapshot.you ? { faceDown: true, slotIndex } : card(slot)),
    retired: cards(player.retired), banished: cards(player.banished),
    markers: (player.markers || []).map((marker: Obj) => ({ ...pick(marker, ["id", "kind", "label", "count", "amount"]), cards: player.id === snapshot.you ? cards(marker.cards) : [] })),
  }));
  const legalActions: BotAction[] = (game.legalActions || []).map((action: AutoLegalAction, index: number) => ({
    id: `a${index + 1}`, type: action.type,
    ...(action.payload ? { payload: pick(action.payload, ["value", "instanceId", "resolvedAs", "slotIndex", "targetSlotIndex", "riderId", "markerId", "action"]) } : {}),
    ...(action.selection ? { selection: { kind: action.selection.kind, cardInstanceIds: [...action.selection.cardInstanceIds], min: action.selection.min, max: action.selection.max } } : {}),
    ...(action.interaction ? { interaction: {
      ...pick(action.interaction, ["label", "effectText", "costModifiers", "targetTiming"]),
      ...(action.interaction.target ? { target: { playerId: action.interaction.target.playerId, slotIndex: action.interaction.target.slotIndex } } : {}),
      ...(action.interaction.cost ? { cost: { kind: action.interaction.cost.kind, amount: action.interaction.cost.amount, fixedIds: action.interaction.cost.fixedIds } } : {}),
    } } : {}),
  }));
  const projectedGame = {
    ...pick(game, ["phase", "turnNumber", "currentPlayerId", "responsePlayerId", "handDeckCount", "deployedThisPhase"]),
    prompt: visiblePrompt, handDiscard: cards(game.handDiscard), resolving: cards(game.resolving),
    stack: (game.stack || []).map((item: unknown) => pick(item, ["kind", "definitionId", "resolvedAs", "sourcePlayerId", "targetPlayerId", "targetSlotIndex", "cancelled", "damage", "requiredDodges", "dodgesPlayed"])),
    recentEvents: (game.recentEvents || []).map((event: unknown) => pick(event, ["type", "sourcePlayerId", "targetPlayerId", "amount"])),
  };
  const ids = new Set<string>();
  function collect(value: unknown) {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") for (const [key, field] of Object.entries(value)) {
      if (["definitionId", "resolvedAs"].includes(key) && typeof field === "string") ids.add(field);
      else collect(field);
    }
  }
  collect([players, projectedGame, legalActions]);
  return { protocolVersion: 1, promptVersion: BOT_PROMPT_VERSION, matchId, decisionId, revision: snapshot.revision, you: snapshot.you, players, game: projectedGame,
    cardDefinitions: [...ids].flatMap(id => definitions.has(id) ? [pick(definitions.get(id), ["id", "name", "cardType", "handType", "mainRole", "tags", "cost", "timing", "skillName", "effectText", "hp", "extraForm"])] : []), legalActions };
}

export function parseBotChoice(decision: BotDecision, raw: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("invalid-response"); }
  const value = object(parsed);
  if (Object.keys(value).some(key => !["decisionId", "actionId", "selectedIds"].includes(key)) || value.decisionId !== decision.decisionId) throw new Error("invalid-response");
  const action = decision.legalActions.find(action => action.id === value.actionId);
  if (!action) throw new Error("unknown-action");
  const payload = { ...action.payload };
  if (action.selection) {
    const ids = value.selectedIds;
    const selection = action.selection;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !selection.cardInstanceIds.includes(id)) || new Set(ids).size !== ids.length || ids.length < selection.min || ids.length > selection.max || (selection.kind === "order" && ids.length !== selection.cardInstanceIds.length)) throw new Error("invalid-selection");
    if (selection.kind === "order") payload.value = `${ids.map(id => selection.cardInstanceIds.indexOf(id) + 1).join(",")} | `;
    else payload[selection.kind === "skill-cost" ? "costCharacterIds" : "cardInstanceIds"] = ids;
  } else if (value.selectedIds !== undefined) throw new Error("unexpected-selection");
  if (action.type === "choice:submit" && decision.game.prompt?.id) payload.promptId = decision.game.prompt.id;
  return { type: action.type, payload };
}

export function fallbackChoices(decision: BotDecision) {
  return strategyCandidates(decision).map(({action, selectedIds}) => parseBotChoice(decision, JSON.stringify({
    decisionId: decision.decisionId, actionId: action.id, ...(action.selection ? {selectedIds} : {}),
  })));
}

export function deepSeekBody(decision: BotDecision, model = "deepseek-flash") {
  const body = JSON.stringify({ model, thinking: { type: "disabled" }, stream: false, max_tokens: 1024, response_format: { type: "json_object" }, messages: [{ role: "system", content: BOT_SYSTEM_PROMPT }, { role: "user", content: JSON.stringify(decision) }] });
  if (new TextEncoder().encode(body).byteLength > 65536) throw new Error("request-too-large");
  return body;
}

export async function requestDeepSeek(body: string, key: string, fetcher: typeof fetch = fetch, timeoutMs = 8000) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher("https://api.deepseek.com/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body, signal: controller.signal });
        if (!response.ok) throw new Error("provider-error");
        const result = await response.json() as Obj;
        const choice = result.choices?.[0];
        if (choice?.finish_reason !== "stop" || typeof choice?.message?.content !== "string" || !choice.message.content.trim()) throw new Error("invalid-response");
        return { content: choice.message.content as string, usage: Object.fromEntries(["prompt_tokens", "completion_tokens", "total_tokens"].filter(key => typeof result.usage?.[key] === "number" && Number.isFinite(result.usage[key])).map(key => [key, result.usage[key]])) };
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
