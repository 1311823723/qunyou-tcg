import { lessonDrill, lessonById, nextLesson, type LessonId, practiceDecks, practiceCards } from "../../src/lib/battle-practice";
import { computerStepDelay } from "../../src/lib/battle-pacing";
import type { BotMode } from "../../src/lib/bot-config";
import { STRATEGY_VERSION } from "./bot/strategy";
import { botEnabled, strategyEnabled, validBotDeck, buildBotDecision, deepSeekBody, requestDeepSeek, parseBotChoice, fallbackChoices } from "./bot/decision";
import { BOT_PROMPT_VERSION } from "./bot/prompt";
import type { AutoBlocker, AutoEventCause } from "../../src/lib/auto-action-types";
import { DurableObject } from "cloudflare:workers";
import bodies from "../../data/cards/bodies.json";
import characters from "../../data/cards/characters.json";
import handCards from "../../data/cards/hand_cards.json";
import riderCards from "../../data/cards/rider_cards.json";
import characterAutomation from "../../data/cards/character_automation.json";
import characterImplementation from "../../data/cards/character_implementation.json";
import { allDecks } from "../../src/lib/decks";
import { getExtraFormProgressMax } from "../../src/lib/body-progress";
import {
  AUTO_STATE_VERSION,
  HAND_IDS,
  advancePhase,
  beginResponseWindow,
  canUseInPlay,
  createPrompt,
  damage,
  deployTopCharacter,
  drawCards,
  effectiveDefinition,
  handLimit,
  handIsLocked,
  handName,
  handCardLabel,
  heal,
  isHandResolutionItem,
  isActionCard,
  legalResponseCards,
  opponentOf,
  passResponseWindow,
  phaseCanFinishAutomatically,
  playerById,
  responseEventForItem,
  resolveVirtualDodge,
  validPlayDefinition,
} from "./auto-engine.mts";
import { bodySkillForId } from "./skills/body-registry.mts";
import { bodyId, bodyUsageKey } from "./skills/body-ids.mts";
import { bodyTraitLogText, takePendingBodyTrigger } from "./skills/body-skill.mts";
import type { BodySkillRuntimeContext } from "./skills/body-skill.mts";
import { characterSkillForId } from "./skills/character-registry.mts";
import type { CharacterSkillRuntimeContext } from "./skills/character-skill.mts";
import { AGGRO_CHARACTER_IDS } from "./skills/characters/aggro.mts";
import { COMBO_CHARACTER_IDS } from "./skills/characters/combo.mts";
import { MIZAI_CHARACTER_IDS } from "./skills/characters/mizai.mts";
import { EXTRA_CHARACTER_IDS } from "./skills/characters/extra.mts";
import type {
  AutoBattleEvent,
  AutoLegalAction,
  AutoClientMessage,
  AutoPlayerState,
  AutoRoomState,
  AutoSocketAttachment,
  BodyRuntimeState,
  AutoPrompt,
  CharacterSkillResolutionItem,
  HandResolutionItem,
  PendingBodyTrigger,
  PendingDamage,
  PendingJudgment,
  MainRole,
  ResolutionItem,
  SkillContinuation,
} from "./auto-types";
import type { BattleLogTarget, CardInstance, CustomDeckConfig, LobbyRoomSummary } from "./types";

// Whitelist presentation data for both live tables and lesson playback.
function battleFeedback(event: AutoBattleEvent) {
  if (event.type === "skill_used") return { characterDefinitionId: event.characterDefinitionId };
  if (event.type === "damage_prevented") return { amount: event.amount };
  if (event.type === "damage_after" && Number(event.metadata?.damageBonus) > 0)
    return { damageBonus: Number(event.metadata?.damageBonus) };
  if (event.type !== "character_rested" && event.type !== "character_retired") return {};
  if (event.cause?.kind === "skill" && typeof event.metadata?.slotIndex === "number")
    return { effectSlot: event.metadata.slotIndex };
  if (event.cause?.kind === "skill-cost" && typeof event.metadata?.slotIndex === "number")
    return { costSlot: event.metadata.slotIndex };
  return {};
}

const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const WAITING_DISCONNECT_GRACE_MS = 60 * 1000;
const CUSTOM_DECK_ID = "custom";
const deckById = new Map(allDecks.map((deck) => [deck.id, deck]));
const bodyById = new Map(bodies.map((body) => [body.id, body]));
const characterById = new Map(characters.map((card) => [card.id, card]));
const riderById = new Map(riderCards.map((card) => [card.id, card]));
const riderRoles = riderCards.map((card) => card.mainRole as MainRole);
type CharacterAutomationEntry = {
  level: "assisted" | "full";
  trigger: { event: string; relation: string; timingText: string; targetMainRole?: string };
  usageLimit?: { scope: "event" | "turn" | "game"; count: number };
  assistedActions: string[];
};
const automationById = new Map(Object.entries(characterAutomation) as Array<[string, CharacterAutomationEntry]>);
const unlockedAutoDeckIds = new Set(allDecks
  .filter((deck) => deck.characterIds.every((id) => {
    const status = characterImplementation[id as keyof typeof characterImplementation];
    return status?.automation === "implemented" && status.review !== "needs_confirmation";
  }) && Boolean(bodySkillForId(deck.bodyId)))
  .map((deck) => deck.id));

function json(data: unknown, init: ResponseInit = {}) {
  return Response.json(data, init);
}

function cleanText(value: unknown, max: number) {
  return String(value || "").trim().slice(0, max);
}

function parseCustomDeck(value: unknown): CustomDeckConfig | undefined {
  if (!value || typeof value !== "object") return undefined;
  const source = value as Record<string, unknown>;
  return {
    bodyId: cleanText(source.bodyId, 80),
    characterIds: Array.isArray(source.characterIds)
      ? source.characterIds.map((id) => cleanText(id, 80)).filter(Boolean)
      : [],
  };
}

function validCustomDeck(deck?: CustomDeckConfig): deck is CustomDeckConfig {
  return Boolean(deck
    && bodyById.has(deck.bodyId) && Boolean(bodySkillForId(deck.bodyId))
    && allDecks.some((prebuilt) => unlockedAutoDeckIds.has(prebuilt.id) && prebuilt.bodyId === deck.bodyId)
    && deck.characterIds.length === 16
    && new Set(deck.characterIds).size === 16
    && deck.characterIds.every((id) => characterById.has(id) && Boolean(characterSkillForId(id))
      && characterImplementation[id as keyof typeof characterImplementation]?.automation === "implemented"
      && characterImplementation[id as keyof typeof characterImplementation]?.review !== "needs_confirmation"));
}

export function validAutoLoadout(deckId: string, customDeck?: CustomDeckConfig) {
  return deckId === CUSTOM_DECK_ID ? validCustomDeck(customDeck) : unlockedAutoDeckIds.has(deckId);
}

export class AutoBattleRoom extends DurableObject<Env> {
  private state?: AutoRoomState;
  private botInFlight?: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.state = await ctx.storage.get<AutoRoomState>("room");
      if (this.state?.lesson && !lessonById(this.state.lesson)) {
        this.startLesson("turn");
        await ctx.storage.put("room", this.state);
      }
      if (this.state) {
        this.state.mode = "auto";
        this.state.stack ??= [];
        for (const item of this.state.stack) item.kind ??= "hand";
        this.state.usageCounters ??= {};
        this.state.turnModifiers ??= [];
        this.state.recentEvents ??= [];
        this.state.pendingBodyTriggers ??= [];
        this.state.pendingJudgments ??= [];
        this.state.pendingDamages ??= [];
        this.state.handBanished ??= [];
        this.state.processedActionIds ??= [];
        // Older rooms incorrectly required a card for this optional recovery.
        const prompt = this.state.prompt;
        const continuation = prompt?.context?.continuation as SkillContinuation | undefined;
        if (prompt?.kind === "character-skill" && continuation?.step === "bird-eater-own") {
          prompt.min = 0;
          prompt.message = "你可以选择己方退场区1张角色洗回角色牌堆，或不回收。";
          prompt.options = [{ value: "none", label: "不回收，结束技能" }];
        }
        for (const player of this.state.players) {
          player.bodyState ??= this.newBodyState(player.body?.definitionId);
          player.bodyState.dynamaxEnergy ??= 0;
          player.bodyState.dynamaxHealth ??= 0;
          player.bodyState.dynamaxEnding ??= false;
          player.bodyState.riderCards ??= this.emptyRiderCards();
          player.bodyState.riderAcquiredEventIds ??= {};
        }
        this.state.stateVersion = AUTO_STATE_VERSION;
        await this.syncLobby();
      }
    });
  }

  async createRoom(code: string, token: string, nickname: string, deckId: string, customDeck?: CustomDeckConfig, botDeckId?: string, botMode: BotMode = "deepseek", practice = false, lesson?: LessonId) {
    if (this.state) return { roomCode: this.state.roomCode, mode: "auto" as const };
    if (!validAutoLoadout(deckId, customDeck)) throw new Error("请选择已解锁预组，或使用已开放本体和16张不重复的自动角色组成自选卡组。");
    if (botDeckId && (!(botMode === "strategy" ? strategyEnabled(this.env) : botEnabled(this.env)) || !validBotDeck(deckId, botMode) || !validBotDeck(botDeckId, botMode) || customDeck)) throw new Error("电脑类型尚未启用，或不支持此预组。");
    const now = Date.now();
    this.state = {
      stateVersion: AUTO_STATE_VERSION,
      mode: "auto",
      roomCode: code,
      createdAt: now,
      lastActivityAt: now,
      started: false,
      players: [this.newPlayer("p1", token, nickname, deckId, customDeck)],
      spectators: [],
      handDeck: [],
      handDiscard: [],
      handBanished: [],
      resolving: [],
      turnNumber: 0,
      phase: "preparation",
      stack: [],
      consecutivePasses: 0,
      usageCounters: {},
      turnModifiers: [],
      deployedThisPhase: 0,
      recentEvents: [],
      pendingBodyTriggers: [],
      pendingJudgments: [],
      pendingDamages: [],
      revision: 0,
      logs: [],
      processedActionIds: [],
    };
    if (botDeckId) {
      const bot = this.newPlayer("p2", "", botMode === "strategy" ? "电脑 · 策略" : "电脑 · DeepSeek", botDeckId);
      bot.controller = "bot"; bot.ready = true;
      this.state.players.push(bot);
      this.state.bot = { mode: botMode, matchId: crypto.randomUUID(), requests: 0, status: "idle" };
    }
    if (lesson) this.startLesson(lesson);
    else if (practice) this.startPractice(false);
    this.addLog(`${nickname} 创建了自动对战房间`, "p1", { zone: "lobby", ownerId: "p1" });
    await this.persist();
    await this.syncLobby();
    return { roomCode: code, mode: "auto" as const };
  }

  async addBot(token: string, mode: BotMode, deckId: string, botDeckId: string, revision: number) {
    const owner = this.state?.players.find(p => p.id === "p1" && p.token === token && p.controller !== "bot");
    if (!token || !owner) return { status: 403, body: { error: "只有房主可以添加电脑。" } };
    try {
      await this.commitAction(owner, {type:"bot:add", actionId:crypto.randomUUID(), baseRevision:revision, payload:{botMode:mode,deckId,botDeckId}});
      await this.persist(); await this.syncLobby(); this.broadcast();
      return {status:200,body:{ok:true}};
    } catch(error) { return {status:409,body:{error:error instanceof Error ? error.message : "添加电脑失败。"}}; }
  }

  async joinRoom(token: string, nickname: string, deckId: string, customDeck?: CustomDeckConfig) {
    if (!this.state) return { status: 404, body: { error: "房间不存在或已经过期。" } };
    let player = this.state.players.find((item) => item.controller !== "bot" && Boolean(token) && item.token === token);
    if (!player) {
      if (this.state.bot) return { status: 409, body: { error: "电脑席位不可加入，请在开始后观战。" } };
      if (this.state.started) return { status: 409, body: { error: "牌局已经开始，请使用观战模式进入。" } };
      if (this.state.players[0]?.disconnectedAt) return { status: 409, body: { error: "房主暂时离线，请等待其重连。" } };
      if (this.state.players.length >= 2) return { status: 409, body: { error: "房间已满，无法加入。" } };
      if (!validAutoLoadout(deckId, customDeck)) return { status: 400, body: { error: "自选卡组需要已开放本体和16张不重复的自动角色，或选择已解锁预组。" } };
      player = this.newPlayer("p2", token, nickname, deckId, customDeck);
      this.state.players.push(player);
      this.addLog(`${nickname} 加入了自动对战房间`, player.id, { zone: "lobby", ownerId: player.id });
      this.state.revision += 1;
    }
    this.state.lastActivityAt = Date.now();
    await this.persist();
    await this.syncLobby();
    return { status: 200, body: { ok: true, playerId: player.id, mode: "auto" } };
  }

  async fetch(request: Request) {
    if (!this.state) return json({ error: "房间不存在或已经过期。" }, { status: 404 });
    const url = new URL(request.url);
    const token = cleanText(url.searchParams.get("token"), 80);
    const spectator = url.searchParams.get("spectator") === "true";
    const perfEnabled = url.searchParams.get("perf") === "1";
    const spectatorNickname = cleanText(url.searchParams.get("nickname"), 20);
    let playerId = "";
    let isSpectator = false;

    if (spectator) {
      if (!this.state.started) return json({ error: "牌局开始后才能观战。" }, { status: 409 });
      if (!token || !spectatorNickname) return json({ error: "观战身份无效。" }, { status: 400 });
      playerId = `spectator-${crypto.randomUUID()}`;
      isSpectator = true;
      this.state.spectators.push(playerId);
      this.addLog(`${spectatorNickname} 加入观战`, playerId, { zone: "spectator" });
    } else {
      const player = this.state.players.find((item) => item.controller !== "bot" && Boolean(token) && item.token === token);
      if (!player) return json({ error: "请先通过大厅进入房间。" }, { status: 401 });
      player.disconnectedAt = undefined;
      playerId = player.id;
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      playerId,
      isSpectator,
      perfEnabled,
      ...(isSpectator ? { spectatorNickname } : {}),
    } satisfies AutoSocketAttachment);
    this.state.lastActivityAt = Date.now();
    await this.persist();
    await this.syncLobby();
    this.broadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (!this.state || typeof raw !== "string") return;
    const attachment = ws.deserializeAttachment() as AutoSocketAttachment | null;
    if (attachment?.isSpectator) return this.sendError(ws, "观战者不能进行操作。");
    const player = this.state.players.find((item) => item.id === attachment?.playerId);
    if (!player || player.controller === "bot") return this.sendError(ws, "座位身份无效。");

    let message: AutoClientMessage;
    try {
      message = JSON.parse(raw) as AutoClientMessage;
    } catch {
      return this.sendError(ws, "消息格式无效。");
    }
    if (message.type === "bot:add") return this.sendError(ws, "请通过准备室添加电脑。");
    if (!message.actionId) return this.sendError(ws, "操作标识无效。");
    if (this.state.processedActionIds.includes(message.actionId)) return this.sendAck(ws, message.actionId, true);

    try {
      if (message.type === "room:end") return await this.destroyRoom("这场自动对战已经结束。");
      if (message.type === "room:leave") return await this.leaveWaitingRoom(player);
      if (!Number.isInteger(message.baseRevision) || message.baseRevision !== this.state.revision) {
        throw new Error("牌桌状态已更新，请等待同步后重试。");
      }
      const actionStartedAt = performance.now();
      const lobbyBefore = this.lobbyFingerprint();
      const applyStartedAt = performance.now();
      await this.commitAction(player, message);
      const applyMs = performance.now() - applyStartedAt;
      const persistStartedAt = performance.now();
      await this.persist(false);
      const persistMs = performance.now() - persistStartedAt;
      if (lobbyBefore !== this.lobbyFingerprint()) await this.syncLobby();
      this.sendAck(ws, message.actionId, false, attachment?.perfEnabled ? {
        applyMs,
        persistMs,
        totalMs: performance.now() - actionStartedAt,
      } : undefined);
      this.broadcast();
    } catch (error) {
      this.sendError(ws, error instanceof Error ? error.message : "操作失败。", message.actionId);
    }
  }

  async webSocketClose(ws: WebSocket) {
    if (!this.state) return;
    const attachment = ws.deserializeAttachment() as AutoSocketAttachment | null;
    if (attachment?.isSpectator) {
      this.state.spectators = this.state.spectators.filter((id) => id !== attachment.playerId);
      this.addLog(`${attachment.spectatorNickname || "观战者"} 离开观战`, attachment.playerId, { zone: "spectator" });
    } else if (attachment?.playerId) {
      const hasOther = this.ctx.getWebSockets().some((socket) => {
        if (socket === ws) return false;
        return (socket.deserializeAttachment() as AutoSocketAttachment | null)?.playerId === attachment.playerId;
      });
      if (!hasOther) {
        const player = this.state.players.find((item) => item.id === attachment.playerId);
        if (player) { player.disconnectedAt = Date.now(); this.state.rematch = undefined; }
      }
    }
    this.state.lastActivityAt = Date.now();
    await this.persist();
    await this.syncLobby();
    this.broadcast(attachment?.playerId);
  }

  async alarm() {
    if (!this.state) return;
    const now = Date.now();
    if (!this.state.started) {
      const host = this.state.players[0];
      if (host?.disconnectedAt && now - host.disconnectedAt >= WAITING_DISCONNECT_GRACE_MS) {
        await this.destroyRoom("房主离线超时，等待房间已关闭。");
        return;
      }
      const guest = this.state.players[1];
      if (guest?.disconnectedAt && now - guest.disconnectedAt >= WAITING_DISCONNECT_GRACE_MS) {
        this.state.players.splice(1, 1);
        if (host) host.ready = false;
        this.addLog(`${guest.nickname} 离线超时，座位已释放`, guest.id, { zone: "lobby" });
        this.state.revision += 1;
      }
    }
    if (now - this.state.lastActivityAt >= ROOM_TTL_MS && this.ctx.getWebSockets().length === 0) {
      await this.destroyRoom("房间已过期。");
      return;
    }
    await this.runBotDecision();
    await this.persist();
    await this.syncLobby();
    this.broadcast();
  }

  private async commitAction(player: AutoPlayerState, message: AutoClientMessage) {
    if (!this.state || message.baseRevision !== this.state.revision) throw new Error("局面已经改变。");
    if (this.state.processedActionIds.includes(message.actionId)) return;
    const before = structuredClone(this.state);
    try {
      if (this.state.lesson || this.state.practice) this.state.tutorialEvents = [];
      await this.applyAction(player, message);
      this.guardHiddenInspection();
      this.openNextSkillTrigger();
      this.autoDeployCharacters();
    } catch (error) { this.state = before; throw error; }
    this.state.processedActionIds.push(message.actionId);
    this.state.processedActionIds = this.state.processedActionIds.slice(-100);
    this.state.revision++;
    this.state.lastActivityAt = Date.now();
  }

  private autoDeployCharacters() {
    const state = this.state;
    if (!state?.started || state.winnerId || state.phase !== "deployment" || !state.currentPlayerId) return;
    const player = playerById(state, state.currentPlayerId);
    if (!player) return;
    while (!state.prompt && !state.stack.length && state.deployedThisPhase < 2) {
      const deployed = deployTopCharacter(player);
      if (!deployed) break;
      state.recentEvents = [];
      state.deployedThisPhase++;
      this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
      this.addLog(`${player.nickname} 自动暗置上阵了1张角色`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex: deployed.slotIndex });
      this.openNextSkillTrigger();
    }
  }

  private async applyAction(player: AutoPlayerState, message: AutoClientMessage) {
    if (!this.state) throw new Error("房间状态不存在。");
    const payload = message.payload || {};
    if (this.state.lesson && message.type === "lesson:continue") {
      if (player.id !== "p1") throw new Error("请由教程玩家操作。");
      const outcome = this.lessonOutcome();
      if (outcome === "failed" && payload.retry === true) return this.startLesson(this.state.lesson);
      const next = nextLesson(this.state.lesson);
      if (outcome === "cleared" && next && !payload.retry) return this.startLesson(next.id);
      throw new Error("尚未满足本关通关条件。");
    }
    if (this.state.lesson && (message.type === "practice:choose" || message.type.startsWith("room:rematch"))) throw new Error("请在关卡结算中继续。");
    if (this.state.lesson && this.state.lessonIndex !== undefined && this.state.practice) {
      return this.performDrill(player, message);
    }
    if (this.state.practice) {
      if (player.id !== "p1") throw new Error("请由练习玩家操作。");
      return this.practiceAction(player, message.type, payload);
    }
    return this.applyBattleAction(player, message);
  }

  private applyBattleAction(player: AutoPlayerState, message: AutoClientMessage) {
    if (!this.state) throw new Error("房间状态不存在。");
    const payload = message.payload || {};
    if (message.type.startsWith("room:rematch")) return this.handleRematch(player, message.type, payload);
    if (this.state.winnerId) throw new Error("本局已结束，请选择再战或返回大厅。");
    switch (message.type) {
      case "bot:add": {
        const mode = payload.botMode;
        if (mode !== "strategy" && mode !== "deepseek") throw new Error("电脑类型无效。");
        if (player.id !== "p1" || this.state.started || player.ready || this.state.players.length !== 1 || this.state.bot) throw new Error("只能在未准备且对手座位为空时添加电脑。");
        if (!(mode === "strategy" ? strategyEnabled(this.env) : botEnabled(this.env))) throw new Error("该电脑类型暂未开放。");
        if (!validBotDeck(payload.deckId, mode) || !validBotDeck(payload.botDeckId, mode)) throw new Error("请选择此电脑类型支持的预组。");
        player.deckId = String(payload.deckId); player.customDeck = undefined;
        const computer = this.newPlayer("p2", "", mode === "strategy" ? "电脑 · 策略" : "电脑 · DeepSeek", String(payload.botDeckId));
        computer.controller = "bot"; computer.ready = true;
        this.state.players.push(computer);
        this.state.bot = {mode,matchId:crypto.randomUUID(),requests:0,status:"idle"};
        return;
      }
      case "bot:selectDeck": {
        if (!this.state.bot || player.id !== "p1" || this.state.started || player.ready || !validBotDeck(payload.deckId, this.state.bot.mode || "deepseek")) throw new Error("当前不能更换电脑预组。");
        this.state.players.find(item => item.controller === "bot")!.deckId = String(payload.deckId);
        return;
      }
      case "player:selectDeck": {
        if (this.state.started || player.ready) throw new Error("当前不能更换预组。");
        const deckId = cleanText(payload.deckId, 80);
        const customDeck = parseCustomDeck(payload.customDeck);
        if (this.state.bot && (!validBotDeck(deckId, this.state.bot.mode || "deepseek") || customDeck)) throw new Error("当前电脑类型不支持此预组或自选卡组。");
        if (!validAutoLoadout(deckId, customDeck)) throw new Error("牌组无效：请选择已开放本体及16张不重复角色，或使用已解锁预组。");
        player.deckId = deckId;
        player.customDeck = deckId === CUSTOM_DECK_ID ? customDeck : undefined;
        return;
      }
      case "player:ready": {
        if (this.state.started) throw new Error("牌局已经开始。");
        if (payload.ready && !validAutoLoadout(player.deckId || "", player.customDeck)) throw new Error("请选择已支持的本体和16张已实现的角色。");
        player.ready = Boolean(payload.ready);
        this.addLog(`${player.nickname}${player.ready ? "已准备" : "取消准备"}`, player.id, { zone: "player", ownerId: player.id });
        if (this.state.players.length === 2 && this.state.players.every((item) => item.ready && this.loadout(item))) this.startGame();
        return;
      }
      case "phase:advance": {
        this.requireStarted();
        const previous = this.state.phase;
        const handBefore = player.hand.length;
        const next = advancePhase(this.state, player, (items) => this.shuffle(items));
        if (this.state.tutorialEvents && next === "draw" && next !== previous) {
          this.state.tutorialEvents.push({ id: crypto.randomUUID(), type: "cards_drawn", targetPlayerId: player.id, amount: player.hand.length - handBefore });
        }
        this.state.recentEvents = [];
        this.addLog(`${player.nickname} 将阶段从${this.phaseLabel(previous)}推进至${this.phaseLabel(next)}`, player.id, { zone: "turn" });
        this.onPhaseEntered(next, player);
        this.openNextSkillTrigger();
        return;
      }
      case "character:deploy": {
        this.requireTurn(player, "deployment");
        if (this.state.prompt || this.state.stack.length) throw new Error("请先完成当前结算。");
        if (this.state.deployedThisPhase >= 2) throw new Error("本布阵阶段已经上阵2张角色。");
        const deployed = deployTopCharacter(player);
        if (!deployed) throw new Error("角色区已满或角色牌堆为空。");
        this.state.recentEvents = [];
        this.state.deployedThisPhase += 1;
        this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
        this.addLog(`${player.nickname} 暗置上阵了1张角色`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex: deployed.slotIndex });
        return;
      }
      case "character:reveal": {
        this.requireTurn(player, "deployment");
        const slot = Number(payload.slotIndex);
        const card = player.characterSlots[slot];
        if (!card || !("instanceId" in card) || !card.faceDown) throw new Error("只能明置自己的暗置角色。");
        if (this.isCharacterRevealLocked(player, card.instanceId)) throw new Error("该角色本回合不能明置。");
        this.state.recentEvents = [];
        card.faceDown = false;
        this.emitEvent("character_revealed", { sourcePlayerId: player.id, targetPlayerId: player.id, characterDefinitionId: card.definitionId });
        this.addLog(`${player.nickname} 明置了角色【${characterById.get(card.definitionId)?.name || card.definitionId}】`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex: slot });
        this.openNextSkillTrigger();
        return;
      }
      case "bomb:remove": {
        this.requireTurn(player, "play");
        if (this.state.prompt || this.state.stack.length) throw new Error("请先完成当前结算。");
        const markerId = cleanText(payload.markerId, 80);
        const modifierIndex = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "aggro-bomb"
          && modifier.targetPlayerId === player.id && modifier.markerId === markerId);
        const modifier = this.state.turnModifiers[modifierIndex];
        const marker = modifier ? player.characterSlots[Number(modifier.targetSlotIndex)] : undefined;
        if (!modifier || !marker || "instanceId" in marker || marker.id !== markerId) throw new Error("炸弹标记已经不在角色区。");
        const ids = Array.isArray(payload.costCharacterIds) ? payload.costCharacterIds.map((id) => cleanText(id, 80)) : [];
        if (ids.length !== 1) throw new Error("请选择1张角色支付休整费用。");
        const cost = player.characterSlots.find((slot) => slot && "instanceId" in slot && slot.instanceId === ids[0]);
        if (!cost || !("instanceId" in cost)) throw new Error("休整费用中的角色无效。");
        this.restCard(player, cost, false, player.id, true);
        const slotIndex = Number(modifier.targetSlotIndex);
        player.characterSlots[slotIndex] = null;
        this.state.turnModifiers.splice(modifierIndex, 1);
        this.addLog(`${player.nickname}休整1张角色，拆除了「炸弹」`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex });
        return;
      }
      case "hand:play":
        return this.playHand(player, payload, false);
      case "response:play":
        return this.playHand(player, payload, true);
      case "response:pass":
        return this.passResponse(player);
      case "choice:submit":
        return this.submitChoice(player, payload);
      case "body:activate":
        return this.activateBodyExtra(player, payload);
      case "rider:activate":
        return this.activateRider(player, payload);
      case "skill:activate":
        return this.activateAssistedSkill(player, payload);
      case "assisted:action":
        return this.applyAssistedAction(player, payload);
      case "assisted:finish": {
        if (this.state.prompt?.kind !== "assisted-skill" || this.state.prompt.playerId !== player.id) throw new Error("当前没有由你处理的辅助技能。");
        this.addLog(`${player.nickname} 完成了辅助技能结算`, player.id, { zone: "resolving" });
        const resumeResponse = Boolean(this.state.prompt.context?.resumeResponse);
        const retiredAmbushInstanceId = cleanText(this.state.prompt.context?.retiredAmbushInstanceId, 80);
        this.state.prompt = undefined;
        if (retiredAmbushInstanceId) this.finishRetiredAmbushSkill(player, retiredAmbushInstanceId);
        if (resumeResponse && this.state.stack.length) {
          const top = this.state.stack[this.state.stack.length - 1];
          if (isHandResolutionItem(top) && top.cancelled) this.continueStack();
          else this.restoreResponseAfterSkill(player.id);
        }
        this.openNextSkillTrigger();
        return;
      }
      default:
        throw new Error("自动对战暂不支持这个操作。");
    }
  }

  private playHand(player: AutoPlayerState, payload: Record<string, unknown>, response: boolean) {
    if (!this.state) return;
    const instanceId = cleanText(payload.instanceId, 80);
    const index = player.hand.findIndex((card) => card.instanceId === instanceId);
    if (index < 0) throw new Error("这张牌不在你的手牌中。");
    const card = player.hand[index];
    const resolvedAs = cleanText(payload.resolvedAs, 80) || undefined;
    if (!validPlayDefinition(card.definitionId, resolvedAs)) throw new Error("基础牌转化选择无效。");

    if (response) {
      if (this.state.prompt?.context?.skillOnly === true) throw new Error("当前窗口只能发动对应角色技能或放弃。");
      if (!legalResponseCards(this.state, player).some((item) => item.instanceId === card.instanceId)) throw new Error("这张牌不能在当前窗口响应。");
      if (card.definitionId === HAND_IDS.impersonate && resolvedAs !== HAND_IDS.dodge) throw new Error("【冒名顶替】响应【出刀】时必须视为【闪避】。");
    } else if (!canUseInPlay(this.state, player, card.definitionId, resolvedAs)) {
      throw new Error("这张牌当前不能使用。");
    }
    const effective = card.definitionId === HAND_IDS.impersonate ? resolvedAs || "" : card.definitionId;
    const opponent = opponentOf(this.state, player.id);
    const targetsOpponent = [HAND_IDS.strike, HAND_IDS.sabotage, HAND_IDS.steal, HAND_IDS.crisis, HAND_IDS.inspect].includes(effective as never);
    const targetPlayerId = effective === HAND_IDS.aid ? player.id : targetsOpponent ? opponent?.id : undefined;
    const targetSlotIndex = Number.isInteger(payload.targetSlotIndex) ? Number(payload.targetSlotIndex) : undefined;
    if ([HAND_IDS.crisis, HAND_IDS.inspect].includes(effective as never)) {
      const target = opponent?.characterSlots[targetSlotIndex ?? -1];
      if (!target || !("instanceId" in target)) throw new Error("请选择合法的对手角色。");
      if (effective === HAND_IDS.crisis && target.faceDown) throw new Error("危机破坏只能选择明置角色。");
      if (effective === HAND_IDS.inspect && !target.faceDown) throw new Error("看破只能选择暗置角色。");
    }
    if (!response) this.state.recentEvents = [];

    player.hand.splice(index, 1);
    this.state.resolving.push(card);
    const target = response ? this.state.stack[this.state.stack.length - 1] : undefined;
    if (isHandResolutionItem(target)) {
      target.wasRespondedTo = true;
      target.responseWindowClosed = true;
    }
    const item: ResolutionItem = {
      kind: "hand",
      id: crypto.randomUUID(),
      sourcePlayerId: player.id,
      card,
      definitionId: card.definitionId,
      resolvedAs,
      targetPlayerId,
      targetSlotIndex,
      ...(target ? { countersItemId: target.id } : {}),
    };
    if (response && effective === HAND_IDS.dodge && isHandResolutionItem(target) && isHandResolutionItem(item)) {
      if (this.counterDodgeWithFalcon(target)) {
        item.cancelled = true;
        item.cancelledByPlayerId = target.sourcePlayerId;
        item.cancellationReason = "skill";
      }
    }
    if (isHandResolutionItem(item) && effective === HAND_IDS.strike) this.attachStrikeModifiers(player, item);
    this.state.stack.push(item);
    this.emitEvent(response ? "card_responded" : "card_used", {
      sourcePlayerId: player.id,
      targetPlayerId: response && isHandResolutionItem(target) ? target.sourcePlayerId : targetPlayerId,
      cardDefinitionId: effective,
      metadata: {
        virtual: effective !== card.definitionId,
        actionCard: isActionCard(card.definitionId),
        resolutionItemId: item.id,
        ...(response && isHandResolutionItem(target) ? { targetCardDefinitionId: effectiveDefinition(target) } : {}),
      },
    });
    if (effective === HAND_IDS.strike && !response) {
      const key = `turn:${this.state.turnNumber}:${player.id}:strike`;
      this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + 1;
    }
    this.addLog(`${player.nickname}${response ? "响应使用" : "使用"}了${handCardLabel(card, effective)}`, player.id, { zone: "resolving" });
    if (effective === HAND_IDS.strike || isActionCard(card.definitionId)) {
      if (!response && effective === HAND_IDS.strike && this.openKgyAttackWindow(player, item)) return;
      if (!response) this.openInitialResponseFlow(item);
      else beginResponseWindow(this.state, item);
    }
    else {
      this.state.prompt = undefined;
      this.state.responsePlayerId = undefined;
      this.resolveTop();
    }
  }

  private passResponse(player: AutoPlayerState) {
    if (!this.state || this.state.prompt?.kind !== "response" || this.state.responsePlayerId !== player.id) throw new Error("现在不由你响应。");
    const skillOnly = this.state.prompt.context?.skillOnly === true;
    this.addLog(`${player.nickname} 放弃${skillOnly ? "发动响应技能" : "响应"}`, player.id, { zone: "resolving" });
    if (skillOnly) {
      const top = this.state.stack[this.state.stack.length - 1];
      if (!isHandResolutionItem(top)) throw new Error("当前没有可响应的牌。");
      const stage = this.state.prompt.context?.responseStage === "source" ? "source" : "target";
      const currentId = cleanText(this.state.prompt.context?.currentSkillInstanceId, 80);
      const currentRole = this.findCharacterInstance(player, currentId);
      const registered = currentRole ? this.registeredCharacterSkill(player, currentRole) : undefined;
      if (currentRole && registered) {
        this.state.usageCounters[this.characterEventUsageKey(top.id, player.id, `${currentRole.instanceId}:${registered.handlerId}`)] = 1;
      }
      const remaining = Array.isArray(this.state.prompt.context?.remainingSkillInstanceIds)
        ? this.state.prompt.context.remainingSkillInstanceIds.map(String)
        : [];
      this.state.prompt = undefined;
      this.state.responsePlayerId = undefined;
      this.continueResponseFlow(top, stage, remaining);
      return;
    }
    if (passResponseWindow(this.state, player.id) === "response") return;
    this.resolveTop();
  }

  private openResponseSkillStage(item: HandResolutionItem, stage: "source" | "target", queuedIds?: string[]) {
    if (!this.state) return false;
    const player = stage === "source" ? playerById(this.state, item.sourcePlayerId) : opponentOf(this.state, item.sourcePlayerId);
    if (!player) return false;
    this.state.responsePlayerId = player.id;
    this.state.prompt = createPrompt({
      kind: "response", playerId: player.id, title: "角色技能响应", message: "检查可发动的角色技能。",
      cardInstanceIds: [], options: [{ value: "pass", label: "不发动" }],
      context: { itemId: item.id, skillOnly: true, responseStage: stage },
    });
    const liveCandidates = this.payableLegalSkillInstanceIds(player);
    const candidates = queuedIds ? queuedIds.filter((instanceId) => liveCandidates.includes(instanceId)) : liveCandidates;
    const current = candidates[0];
    if (!current) {
      this.state.prompt = undefined;
      this.state.responsePlayerId = undefined;
      return false;
    }
    const role = this.findCharacterInstance(player, current);
    const registered = role ? this.registeredCharacterSkill(player, role) : undefined;
    if (!role || !registered) return false;
    const skillName = registered.definition.skillName;
    this.state.prompt.message = `是否发动角色【${registered.definition.name}】的技能【${skillName}】？`;
    this.state.prompt.options = [{ value: "pass", label: `不发动【${skillName}】` }];
    this.state.prompt.context = {
      ...this.state.prompt.context,
      currentSkillInstanceId: current,
      remainingSkillInstanceIds: candidates.slice(1),
    };
    return true;
  }

  private continueResponseFlow(item: HandResolutionItem, stage: "source" | "target", remaining: string[] = []) {
    if (!this.state) return;
    if (remaining.length && this.openResponseSkillStage(item, stage, remaining)) return;
    if (stage === "source" && this.openResponseSkillStage(item, "target")) return;
    beginResponseWindow(this.state, item);
  }

  private openInitialResponseFlow(item: HandResolutionItem) {
    if (!this.state) return;
    if (this.openResponseSkillStage(item, "source")) return;
    if (this.openResponseSkillStage(item, "target")) return;
    beginResponseWindow(this.state, item);
  }

  private counterDodgeWithFalcon(strike: HandResolutionItem) {
    if (!this.state) return false;
    const striker = playerById(this.state, strike.sourcePlayerId);
    const falcon = striker?.characterSlots.find((slot) => slot && "instanceId" in slot
      && slot.definitionId === "char_104_player_falcon");
    if (!striker || !falcon || !("instanceId" in falcon)) return false;
    if (falcon.faceDown) falcon.faceDown = false;
    this.restCard(striker, falcon, true, striker.id, true);
    const activation = this.emitEvent("skill_used", {
      sourcePlayerId: striker.id,
      characterDefinitionId: falcon.definitionId,
      metadata: { costType: "休整自身", mainRole: "伏击" },
    });
    this.emitEvent("skill_resolved", { sourcePlayerId: striker.id, characterDefinitionId: falcon.definitionId, metadata: { activationId: activation.id } });
    this.addLog(`${striker.nickname}发动【凌空绝杀】，令此次【闪避】无效`, striker.id, { zone: "resolving" });
    return true;
  }

  private resolveTop(): void {
    if (!this.state || !this.state.stack.length || this.state.prompt) return;
    const item = this.state.stack.pop();
    if (!item) return;
    if (!isHandResolutionItem(item)) return this.resolveCharacterSkillItem(item);
    const effective = effectiveDefinition(item);

    if (item.countersItemId) {
      const target = this.state.stack.find((entry): entry is HandResolutionItem => entry.id === item.countersItemId && isHandResolutionItem(entry));
      if (target && !item.cancelled && effective === HAND_IDS.dodge) {
        resolveVirtualDodge(target, item.sourcePlayerId, false);
      } else if (target && !item.cancelled) {
        target.cancelled = true;
        target.cancelledByPlayerId = item.sourcePlayerId;
        target.cancellationReason = effective === HAND_IDS.dodge
          ? "dodge"
          : effective === HAND_IDS.meeting
            ? "meeting"
            : "counter";
      }
      if (effective === HAND_IDS.meeting && !item.cancelled) {
        this.state.phase = "deployment";
        this.state.deployedThisPhase = 2;
        for (const player of this.state.players) {
          let deployed;
          while ((deployed = deployTopCharacter(player))) {
            this.recordCharacterDeployment(item.sourcePlayerId, player.id, deployed.card.definitionId, deployed.card.instanceId);
          }
        }
        this.addLog("【紧急会议】抵消了牌并结束出牌阶段，双方角色区已补满", item.sourcePlayerId, { zone: "resolving" });
      }
      if (isActionCard(item.definitionId)) this.emitEvent("card_resolved", {
        sourcePlayerId: item.sourcePlayerId,
        targetPlayerId: target?.sourcePlayerId,
        cardDefinitionId: item.definitionId,
        metadata: {
          actionCard: true,
          causedDamage: Number(item.damageDealt || 0) > 0,
          cardInstanceId: item.card.instanceId,
          targetSlotIndex: item.targetSlotIndex,
          cancelled: Boolean(item.cancelled),
        },
      });
      this.finishHandCard(item);
      this.continueStack();
      return;
    }

    if (!item.cancelled) this.resolveHandEffect(item, effective);
    else if (effective === HAND_IDS.strike && item.cancelledByPlayerId && item.cancellationReason === "dodge") {
      this.emitEvent("strike_dodged", { sourcePlayerId: item.cancelledByPlayerId, targetPlayerId: item.sourcePlayerId, cardDefinitionId: effective });
      if (item.drawSourceOnDodge) {
        const source = playerById(this.state, item.sourcePlayerId);
        if (source) {
          const amount = drawCards(this.state, source, 1, (items) => this.shuffle(items));
          if (amount) this.emitEvent("cards_drawn", { sourcePlayerId: source.id, targetPlayerId: source.id, amount, metadata: { outsideDrawPhase: true } });
        }
      }
    }
    if (effective === HAND_IDS.strike && !item.damagePending && !item.bloodAfterResolved) {
      this.resolveBloodStrikeAfterDamage(item.sourcePlayerId, Number(item.damageDealt || 0), item);
      if (Number(item.damageDealt || 0) > 0 && Number.isInteger(item.restTargetSlotOnDamage)) {
        const target = item.targetPlayerId ? playerById(this.state, item.targetPlayerId) : undefined;
        const role = target?.characterSlots[Number(item.restTargetSlotOnDamage)];
        if (target && role && "instanceId" in role) this.restCharacter(target, Number(item.restTargetSlotOnDamage), item.sourcePlayerId);
      }
      item.bloodAfterResolved = true;
    }
    if (!item.damagePending && item.returnCharacterOnDamageInstanceId && Number(item.damageDealt || 0) > 0) {
      const source = playerById(this.state, item.sourcePlayerId);
      if (source) this.shuffleRetiredCharacter(source, item.returnCharacterOnDamageInstanceId);
    }
    if (!item.damagePending && item.bodyEffect === "aggro-mega-strike" && Number(item.damageDealt || 0) === 0) {
      const source = playerById(this.state, item.sourcePlayerId);
      if (source) this.loseHealth(source, 1, "【爱至癫狂】未造成伤害");
    }
    this.finishHandCard(item);
    if (this.state.prompt) return;
    if (isActionCard(item.definitionId)) this.emitEvent("card_resolved", {
      sourcePlayerId: item.sourcePlayerId,
      targetPlayerId: item.targetPlayerId,
      cardDefinitionId: item.definitionId,
      metadata: {
        actionCard: true,
        causedDamage: Number(item.damageDealt || 0) > 0,
        cardInstanceId: item.card.instanceId,
        targetSlotIndex: item.targetSlotIndex,
        cancelled: Boolean(item.cancelled),
      },
    });
    if ([HAND_IDS.strike, HAND_IDS.crisis].includes(effective as never)) {
      this.resolveMizaiPrediction(
        item.sourcePlayerId,
        item.card.instanceId,
        Number(item.damageDealt || 0) > 0,
        effective,
        Boolean(item.wasRespondedTo),
      );
      if (this.state.prompt) return;
    }
    if (item.wasRespondedTo && this.openRecallForResolved(item.sourcePlayerId, item.card.instanceId, effective)) return;
    this.continueStack();
  }

  private continueStack(): void {
    if (!this.state || this.state.prompt) return;
    const top = this.state.stack[this.state.stack.length - 1];
    if (!top) return;
    if (!isHandResolutionItem(top)) return this.resolveTop();
    if (top.cancelled || top.responseWindowClosed) this.resolveTop();
    else this.openInitialResponseFlow(top);
  }

  private finishHandCard(item: HandResolutionItem) {
    if (!this.state) return;
    if (item.skillCompletion && !item.damagePending && this.state.prompt?.kind !== "dying") {
      this.completeHandSkill(item.skillCompletion);
      item.skillCompletion = undefined;
    }
    if (item.riderCompletionPlayerId) {
      const riderOwner = playerById(this.state, item.riderCompletionPlayerId);
      if (riderOwner) this.finishKgyDynamax(riderOwner);
    }
    const index = this.state.resolving.findIndex((card) => card.instanceId === item.card.instanceId);
    if (index >= 0) this.state.resolving.splice(index, 1);
    if (item.virtual) return;
    item.card.ownerId = undefined;
    if (item.banishOnResolve) {
      this.state.handBanished.push(item.card);
      this.addLog(`【${handName(effectiveDefinition(item))}】被移出了游戏`, item.cancelledByPlayerId, { zone: "resolving" });
    } else this.state.handDiscard.push(item.card);
  }

  private resolveHandEffect(item: HandResolutionItem, effective: string) {
    if (!this.state) return;
    const source = playerById(this.state, item.sourcePlayerId);
    const target = item.targetPlayerId ? playerById(this.state, item.targetPlayerId) : undefined;
    if (!source) return;
    switch (effective) {
      case HAND_IDS.strike:
        if (target) {
          const applied = this.applyDamage(target, 1 + Number(item.damageBonus || 0), source.id, effective, {
            continuation: {
              kind: "hand-strike",
              sourcePlayerId: source.id,
              cardInstanceId: item.card.instanceId,
              wasRespondedTo: Boolean(item.wasRespondedTo),
              bodyEffect: item.bodyEffect,
              returnCharacterOnDamageInstanceId: item.returnCharacterOnDamageInstanceId,
              healSourceOnDamageAtLeast: item.healSourceOnDamageAtLeast,
              healSourceIfHealthNotHigher: item.healSourceIfHealthNotHigher,
              healSourceOnAnyDamage: item.healSourceOnAnyDamage,
              desertButcherEnhanced: item.desertButcherEnhanced,
              huntRestOnDamage: item.huntRestOnDamage,
              skillCompletion: item.skillCompletion,
            },
          });
          if (applied === undefined) item.damagePending = true;
          else item.damageDealt = (item.damageDealt || 0) + applied;
        }
        break;
      case HAND_IDS.aid:
        {
          const recovered = heal(source, 1);
          this.addLog(`${source.nickname} 回复了 ${recovered} 点体力`, source.id, { zone: "player", ownerId: source.id });
          if (recovered > 0) this.emitEvent("health_recovered", { sourcePlayerId: source.id, targetPlayerId: source.id, amount: recovered });
        }
        break;
      case HAND_IDS.draw:
        {
          const drawn = drawCards(this.state, source, 2, (items) => this.shuffle(items));
          this.addLog(`${source.nickname} 摸了 ${drawn} 张手牌`, source.id, { zone: "hand", ownerId: source.id });
          if (drawn > 0) this.emitEvent("cards_drawn", { sourcePlayerId: source.id, targetPlayerId: source.id, amount: drawn, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
        }
        break;
      case HAND_IDS.sabotage:
        if (target?.hand.length && !this.openDirectDisruptPrompt(source, target, item, "sabotage")) this.discardRandom(target, source.id);
        break;
      case HAND_IDS.steal:
        if (target?.hand.length && !this.openDirectDisruptPrompt(source, target, item, "steal")) {
          const available = target.hand.filter((card) => !this.state!.turnModifiers.some((modifier) => modifier.kind === "defense-protected-hand"
            && modifier.ownerId === target.id && modifier.targetCardInstanceId === card.instanceId));
          if (!available.length) break;
          const selected = available[this.randomIndex(available.length)];
          const [card] = target.hand.splice(target.hand.findIndex((candidate) => candidate.instanceId === selected.instanceId), 1);
          card.ownerId = source.id;
          source.hand.push(card);
          this.emitEvent("hand_lost", { sourcePlayerId: source.id, targetPlayerId: target.id, amount: 1 });
          this.addLog(`${source.nickname} 随机获得了${target.nickname}的1张手牌`, source.id, { zone: "hand", ownerId: target.id });
        }
        break;
      case HAND_IDS.crisis:
        if (target) this.state.prompt = createPrompt({
          kind: "crisis-choice",
          playerId: target.id,
          title: "危机破坏",
          message: "选择休整该角色，或令本体受到1点伤害。",
          options: [{ value: "rest", label: "休整角色" }, { value: "damage", label: "受到1点伤害" }],
          context: {
            sourcePlayerId: source.id,
            targetSlotIndex: item.targetSlotIndex,
            cardDefinitionId: HAND_IDS.crisis,
            cardInstanceId: item.card.instanceId,
            wasRespondedTo: Boolean(item.wasRespondedTo),
          },
        });
        break;
      case HAND_IDS.inspire:
        this.state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: source.id, kind: "next-skill-cost-rest-one", count: 1 });
        break;
      case HAND_IDS.deploy:
        {
          const deployed = deployTopCharacter(source);
          if (deployed) this.recordCharacterDeployment(source.id, source.id, deployed.card.definitionId, deployed.card.instanceId);
        }
        break;
      case HAND_IDS.inspect:
        {
          const inspectedCard = target?.characterSlots[item.targetSlotIndex ?? -1];
        this.state.prompt = createPrompt({
          kind: "reveal-choice",
          playerId: source.id,
          title: "看破",
          message: "你已查看该暗置角色，是否令其明置？",
          options: [{ value: "reveal", label: "令其明置" }, { value: "keep", label: "保持暗置" }],
          context: {
            targetPlayerId: target?.id,
            targetSlotIndex: item.targetSlotIndex,
            sourcePlayerId: source.id,
            cardDefinitionId: HAND_IDS.inspect,
            cardInstanceId: item.card.instanceId,
            inspectedCard: inspectedCard && "instanceId" in inspectedCard ? inspectedCard : undefined,
          },
        });
        this.emitEvent("inspection", { sourcePlayerId: source.id, targetPlayerId: target?.id, characterDefinitionId: inspectedCard && "instanceId" in inspectedCard ? inspectedCard.definitionId : undefined });
        }
        break;
      default:
        break;
    }
  }

  private submitChoice(player: AutoPlayerState, payload: Record<string, unknown>) {
    if (!this.state?.prompt || this.state.prompt.playerId !== player.id) throw new Error("当前没有需要你完成的选择。");
    const prompt = this.state.prompt;
    const requestedPromptId = cleanText(payload.promptId, 80);
    // A rapid double click can arrive after the first choice has already opened
    // the next prompt. Ignore that stale choice instead of applying it there.
    if (requestedPromptId && requestedPromptId !== prompt.id) return;
    const value = cleanText(payload.value, 160);
    if (prompt.kind === "response") {
      if (value.startsWith("decoy:")) return this.useStoredDodge(player, value.slice(6));
      if (value !== "pass") throw new Error("响应选择无效。");
      return this.passResponse(player);
    }
    if (prompt.kind === "marker-effect") return this.resolveMarkerEffect(player, prompt, payload);
    if (prompt.kind === "discard") {
      const ids = Array.isArray(payload.cardInstanceIds) ? payload.cardInstanceIds.map((id) => cleanText(id, 80)) : [];
      if (ids.length !== prompt.min || new Set(ids).size !== ids.length) throw new Error("弃牌数量不正确。");
      for (const id of ids) {
        const index = player.hand.findIndex((card) => card.instanceId === id);
        if (index < 0) throw new Error("弃牌选择中包含无效手牌。");
        const [card] = player.hand.splice(index, 1);
        card.ownerId = undefined;
        this.state.handDiscard.push(card);
      }
      if (ids.length) this.emitEvent("hand_discarded", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: ids.length, metadata: { phaseDiscard: true } });
      this.state.prompt = undefined;
      this.addLog(`${player.nickname} 在弃牌阶段弃置了 ${ids.length} 张手牌`, player.id, { zone: "handDiscard" });
      return;
    }
    if (prompt.kind === "damage-before") {
      const pending = prompt.context?.pendingDamage as {
        cause?: AutoEventCause;
        targetPlayerId?: string;
        sourcePlayerId?: string;
        amount?: number;
        cardDefinitionId?: string;
        continuation?: Record<string, unknown>;
      } | undefined;
      const source = pending?.sourcePlayerId ? playerById(this.state, pending.sourcePlayerId) : undefined;
      const target = pending?.targetPlayerId ? playerById(this.state, pending.targetPlayerId) : undefined;
      if (!pending || !source || !target || source.id !== player.id) throw new Error("待处理伤害已经失效。");
      this.state.prompt = undefined;
      let applied = 0;
      if (value === "pass") {
        applied = this.applyDamage(target, Number(pending.amount || 0), source.id, pending.cardDefinitionId, {
          skipReplacement: true,
          cause: pending.cause,
          deferred: true,
          continuation: pending.continuation,
        }) || 0;
        if ((this.state.prompt as AutoRoomState["prompt"])?.kind === "dying") return;
      } else {
        const match = value.match(/^replace:([^:]+):(\d+)$/);
        const hitman = match ? this.findCharacterInstance(source, match[1]) : undefined;
        const slotIndex = match ? Number(match[2]) : -1;
        const targetRole = target.characterSlots[slotIndex];
        if (!hitman || (hitman.definitionId !== AGGRO_CHARACTER_IDS.weixiaokeleHitman
          && this.copiedCharacterDefinitionId(source, hitman) !== AGGRO_CHARACTER_IDS.weixiaokeleHitman)
          || !source.characterSlots.some((slot) => slot && "instanceId" in slot && slot.instanceId === hitman.instanceId)
          || !targetRole || !("instanceId" in targetRole)) throw new Error("伤害替换目标已经失效。");
        const definition = characterById.get(AGGRO_CHARACTER_IDS.weixiaokeleHitman);
        if (!definition) throw new Error("专业杀手数据不存在。");
        if (hitman.faceDown) hitman.faceDown = false;
        this.paySkillCost(source, hitman, definition.cost, { costCharacterIds: [hitman.instanceId] });
        const activation = this.emitEvent("skill_used", {
          sourcePlayerId: source.id,
          characterDefinitionId: hitman.definitionId,
          metadata: { costType: definition.cost.type, costAmount: definition.cost.amount || 0, mainRole: definition.mainRole },
        });
        this.restCharacter(target, slotIndex, source.id);
        this.emitEvent("skill_resolved", { sourcePlayerId: source.id, characterDefinitionId: hitman.definitionId, metadata: { activationId: activation.id } });
        this.addLog(`${source.nickname}发动【专业处理】，将伤害改为休整对手1张角色`, source.id, { zone: "resolving" });
      }
      this.resumeDamageContinuation(pending.continuation, applied);
      return;
    }
    if (prompt.kind === "dying") {
      if (value === "pass") {
        const winner = opponentOf(this.state, player.id);
        this.state.winnerId = winner?.id;
        this.state.prompt = undefined;
        this.state.stack = [];
        this.state.resolving = [];
        this.addLog(`${player.nickname} 未能脱离濒死，${winner?.nickname || "对手"} 获胜`, winner?.id, { zone: "room" });
        return;
      }
      const cardId = cleanText(payload.instanceId, 80);
      if (handIsLocked(this.state, player.id, HAND_IDS.aid)) throw new Error("【急救】本回合已被封锁。");
      const index = player.hand.findIndex((card) => card.instanceId === cardId && (card.definitionId === HAND_IDS.aid || card.definitionId === HAND_IDS.impersonate));
      if (index < 0) throw new Error("请选择可作为【急救】使用的牌。");
      const [card] = player.hand.splice(index, 1);
      card.ownerId = undefined;
      this.state.handDiscard.push(card);
      heal(player, 1);
      this.emitEvent("health_recovered", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: 1 });
      if (player.health >= 1) {
        const continuation = prompt.context?.damageContinuation as Record<string, unknown> | undefined;
        const applied = Number(prompt.context?.appliedDamage || 0);
        this.state.prompt = undefined;
        if (continuation) this.resumeDamageContinuation(continuation, applied);
        else this.continueStack();
      } else {
        prompt.cardInstanceIds = player.hand.filter((item) => item.definitionId === HAND_IDS.aid || item.definitionId === HAND_IDS.impersonate).map((item) => item.instanceId);
      }
      return;
    }
    if (prompt.kind === "crisis-choice") {
      if (!prompt.options?.some((option) => option.value === value)) throw new Error("危机破坏选择无效。");
      const slotIndex = Number(prompt.context?.targetSlotIndex);
      let causedDamage = false;
      if (value === "rest") this.restCharacter(player, slotIndex, cleanText(prompt.context?.sourcePlayerId, 20));
      else {
        // Release this choice before opening a damage-before skill prompt.
        this.state.prompt = undefined;
        const applied = this.applyDamage(player, 1, cleanText(prompt.context?.sourcePlayerId, 20), HAND_IDS.crisis, {
          continuation: {
            kind: "crisis",
            sourcePlayerId: cleanText(prompt.context?.sourcePlayerId, 20),
            targetPlayerId: player.id,
            cardInstanceId: cleanText(prompt.context?.cardInstanceId, 80),
            targetSlotIndex: Number(prompt.context?.targetSlotIndex),
          },
        });
        if (applied === undefined) return;
        causedDamage = applied > 0;
      }
      this.emitEvent("card_resolved", {
        sourcePlayerId: cleanText(prompt.context?.sourcePlayerId, 20),
        targetPlayerId: player.id,
        cardDefinitionId: HAND_IDS.crisis,
        metadata: {
          actionCard: true,
          causedDamage,
          cardInstanceId: cleanText(prompt.context?.cardInstanceId, 80),
          targetSlotIndex: Number(prompt.context?.targetSlotIndex),
        },
      });
      if (this.state.prompt?.id === prompt.id) this.state.prompt = undefined;
      this.resolveMizaiPrediction(
        cleanText(prompt.context?.sourcePlayerId, 20),
        cleanText(prompt.context?.cardInstanceId, 80),
        causedDamage,
        HAND_IDS.crisis,
        prompt.context?.wasRespondedTo === true,
      );
      if (!this.state.prompt && prompt.context?.wasRespondedTo === true) {
        this.openRecallForResolved(
          cleanText(prompt.context?.sourcePlayerId, 20),
          cleanText(prompt.context?.cardInstanceId, 80),
          HAND_IDS.crisis,
        );
      }
      this.continueStack();
      return;
    }
    if (prompt.kind === "reveal-choice") {
      if (prompt.context?.inspectionPrevented && value !== "keep") throw new Error("此次观看已被防止。");
      if (!["reveal", "keep"].includes(value)) throw new Error("看破选择无效。");
      if (value === "reveal") {
        const owner = playerById(this.state, cleanText(prompt.context?.targetPlayerId, 20));
        const card = owner?.characterSlots[Number(prompt.context?.targetSlotIndex)];
        if (card && "instanceId" in card) card.faceDown = false;
      }
      this.emitEvent("card_resolved", {
        sourcePlayerId: cleanText(prompt.context?.sourcePlayerId, 20),
        targetPlayerId: cleanText(prompt.context?.targetPlayerId, 20),
        cardDefinitionId: HAND_IDS.inspect,
        metadata: {
          actionCard: true,
          causedDamage: false,
          cardInstanceId: cleanText(prompt.context?.cardInstanceId, 80),
          targetSlotIndex: Number(prompt.context?.targetSlotIndex),
        },
      });
      this.state.prompt = undefined;
      this.continueStack();
      return;
    }
    if (prompt.kind === "character-skill") return this.submitCharacterChoice(player, prompt, payload);
    if (prompt.kind === "character-trigger") {
      if (value.startsWith("body:")) {
        const triggerId = value.slice(5);
        const trigger = takePendingBodyTrigger(this.state.pendingBodyTriggers, prompt.context, triggerId, player.id);
        if (!trigger) throw new Error("本体特性触发选择无效。");
        this.state.prompt = undefined;
        if (!this.openBodyPrompt(player, trigger)) this.openNextSkillTrigger();
        return;
      }
      if (value !== "pass") throw new Error("同时触发选择无效。");
      const eventId = cleanText(prompt.context?.eventId, 80);
      const eligibleIds = Array.isArray(prompt.context?.eligibleInstanceIds)
        ? prompt.context.eligibleInstanceIds.map((id) => cleanText(id, 80))
        : [];
      for (const instanceId of eligibleIds) {
        const role = this.findCharacterInstance(player, instanceId);
        const registered = role ? this.registeredCharacterSkill(player, role) : undefined;
        if (role && registered) this.state.usageCounters[this.characterEventUsageKey(eventId, player.id, `${role.instanceId}:${registered.handlerId}`)] = 1;
      }
      const bodyTriggerIds = Array.isArray(prompt.context?.bodyTriggerIds) ? prompt.context.bodyTriggerIds.map(String) : [];
      this.state.pendingBodyTriggers = this.state.pendingBodyTriggers.filter((trigger) => !bodyTriggerIds.includes(trigger.id));
      this.state.prompt = undefined;
      this.openNextSkillTrigger();
      return;
    }
    if ((prompt.kind as string) === "recall") {
      if (value !== "pass") {
        const recallId = cleanText(payload.instanceId, 80);
        const recallIndex = player.hand.findIndex((card) => card.instanceId === recallId && card.definitionId === HAND_IDS.recall);
        const targetIndex = this.state.handDiscard.findIndex((card) => card.instanceId === prompt.context?.targetCardId);
        if (recallIndex < 0 || targetIndex < 0 || handIsLocked(this.state, player.id, HAND_IDS.recall)) throw new Error("撤回目标无效或牌名已被封锁。");
        const [recall] = player.hand.splice(recallIndex, 1);
        recall.ownerId = undefined;
        this.state.handDiscard.push(recall);
        const [target] = this.state.handDiscard.splice(targetIndex, 1);
        target.ownerId = player.id;
        player.hand.push(target);
        if (cleanText(prompt.context?.targetDefinitionId, 80) === HAND_IDS.strike) {
          const usageKey = `turn:${this.state.turnNumber}:${player.id}:strike`;
          this.state.usageCounters[usageKey] = Math.max(0, (this.state.usageCounters[usageKey] || 0) - 1);
        }
      }
      this.state.prompt = undefined;
      this.continueStack();
      return;
    }
    if (prompt.kind === "body-skill") return this.submitBodyChoice(player, prompt, payload);
    throw new Error("选择类型无效。");
  }

  private resumeDamageContinuation(continuation: Record<string, unknown> | undefined, applied: number) {
    if (!this.state || !continuation) {
      this.openNextSkillTrigger();
      return;
    }
    const kind = cleanText(continuation.kind, 40);
    if (kind === "character-skill") {
      const item = continuation.item as CharacterSkillResolutionItem | undefined;
      if (!item) return this.openNextSkillTrigger();
      const source = playerById(this.state, item.sourcePlayerId);
      if (applied > 0 && continuation.after === "return-self-if-target-health-at-most-3") {
        const target = opponentOf(this.state, item.sourcePlayerId);
        if (target && target.health <= 3 && source) this.shuffleRetiredCharacter(source, item.sourceInstanceId);
      }
      if (source && continuation.after === "draw-one" && !this.state.winnerId) this.drawForEffect(source, 1, { kind: "skill", sourcePlayerId: source.id });
      if (source) this.finishCharacterSkill(item, source);
      return;
    }
    if (kind === "hand-strike") {
      const sourceId = cleanText(continuation.sourcePlayerId, 20);
      const source = playerById(this.state, sourceId);
      const returnId = cleanText(continuation.returnCharacterOnDamageInstanceId, 80);
      if (applied > 0 && source && returnId) this.shuffleRetiredCharacter(source, returnId);
      if (applied === 0 && continuation.bodyEffect === "aggro-mega-strike" && source) this.loseHealth(source, 1, "【爱至癫狂】未造成伤害");
      this.resolveBloodStrikeAfterDamage(sourceId, applied, {
        healSourceOnDamageAtLeast: Number(continuation.healSourceOnDamageAtLeast || 0) || undefined,
        healSourceIfHealthNotHigher: continuation.healSourceIfHealthNotHigher === true,
        healSourceOnAnyDamage: continuation.healSourceOnAnyDamage === true,
      });
      if (continuation.skillCompletion) this.completeHandSkill(continuation.skillCompletion as NonNullable<HandResolutionItem["skillCompletion"]>);
      this.resolveMizaiPrediction(
        sourceId,
        cleanText(continuation.cardInstanceId, 80),
        applied > 0,
        HAND_IDS.strike,
        continuation.wasRespondedTo === true,
      );
      if (!this.state.prompt && continuation.wasRespondedTo === true) {
        this.openRecallForResolved(sourceId, cleanText(continuation.cardInstanceId, 80), HAND_IDS.strike);
      }
      this.continueStack();
      this.openNextSkillTrigger();
      return;
    }
    if (kind === "crisis") {
      this.emitEvent("card_resolved", {
        sourcePlayerId: cleanText(continuation.sourcePlayerId, 20),
        targetPlayerId: cleanText(continuation.targetPlayerId, 20),
        cardDefinitionId: HAND_IDS.crisis,
        metadata: {
          actionCard: true,
          causedDamage: applied > 0,
          cardInstanceId: cleanText(continuation.cardInstanceId, 80),
          targetSlotIndex: Number(continuation.targetSlotIndex),
        },
      });
      this.resolveMizaiPrediction(
        cleanText(continuation.sourcePlayerId, 20),
        cleanText(continuation.cardInstanceId, 80),
        applied > 0,
        HAND_IDS.crisis,
        continuation.wasRespondedTo === true,
      );
      if (!this.state.prompt && continuation.wasRespondedTo === true) {
        this.openRecallForResolved(
          cleanText(continuation.sourcePlayerId, 20),
          cleanText(continuation.cardInstanceId, 80),
          HAND_IDS.crisis,
        );
      }
      this.continueStack();
      this.openNextSkillTrigger();
      return;
    }
    if (kind === "bomb") {
      const target = playerById(this.state, cleanText(continuation.targetPlayerId, 20));
      if (target) this.discardRandom(target, cleanText(continuation.sourcePlayerId, 20));
      this.openNextSkillTrigger();
      return;
    }
    this.openNextSkillTrigger();
  }

  private newBodyState(definitionId?: string): BodyRuntimeState {
    const definition = bodyById.get(definitionId || "");
    return {
      progress: 0,
      progressMax: definition ? getExtraFormProgressMax(definition) || 0 : 0,
      flipped: false,
      extraFormUsed: false,
      trackedCharacterInstanceIds: [],
      dynamaxEnergy: 0,
      dynamaxHealth: 0,
      dynamaxEnding: false,
      riderCards: this.emptyRiderCards(),
      riderAcquiredEventIds: {},
      antiMagicMark: false,
    };
  }

  private emptyRiderCards() {
    return Object.fromEntries(riderRoles.map((role) => [role, "absent"])) as Record<MainRole, "absent" | "normal" | "final">;
  }

  private riderCostCharacters(player: AutoPlayerState, role: MainRole) {
    return player.characterSlots.flatMap((slot) => slot && "instanceId" in slot
      && characterById.get(slot.definitionId)?.mainRole === role ? [slot] : []);
  }

  private riderVersion(player: AutoPlayerState, riderId: string) {
    const rider = riderById.get(riderId);
    if (!rider || bodyId(player) !== "body_roaming_001") return undefined;
    const role = rider.mainRole as MainRole;
    const version = player.bodyState.riderCards?.[role];
    return version === "normal" || version === "final" ? { rider, role, version } : undefined;
  }

  private payRiderCost(player: AutoPlayerState, riderId: string, payload: Record<string, unknown>, eventId?: string) {
    if (!this.state) throw new Error("房间状态不存在。");
    const current = this.riderVersion(player, riderId);
    if (!current) throw new Error("你没有这张骑士卡。");
    if (player.bodyState.flipped !== (current.version === "final")) throw new Error("骑士卡形态与本体形态不一致。");
    if (this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) throw new Error("本回合已经使用过骑士卡。");
    if (eventId && player.bodyState.riderAcquiredEventIds?.[current.role] === eventId) throw new Error("刚获得的骑士卡不能用于本次事件。");
    const form = current.version === "final" ? current.rider.final : current.rider.normal;
    const energyCost = Number(form.cost.dynamaxEnergy || 0);
    if (current.version === "final" && (player.bodyState.dynamaxEnergy || 0) < energyCost) throw new Error("极巨能量不足。");
    const rawIds = Array.isArray(payload.costCharacterIds) ? payload.costCharacterIds : Array.isArray(payload.cardInstanceIds) ? payload.cardInstanceIds : [];
    const ids = rawIds.map((id) => cleanText(id, 80));
    const cost = ids.length === 1 ? this.riderCostCharacters(player, current.role).find((card) => card.instanceId === ids[0]) : undefined;
    if (!cost) throw new Error(`请选择1张己方${current.role}角色退场。`);
    const slotIndex = player.characterSlots.findIndex((slot) => slot && "instanceId" in slot && slot.instanceId === cost.instanceId);
    if (slotIndex < 0) throw new Error("用于支付费用的角色已经不在角色区。");
    player.characterSlots[slotIndex] = null;
    this.state.turnModifiers = this.state.turnModifiers.filter((modifier) => modifier.characterInstanceId !== cost.instanceId);
    cost.faceDown = false;
    player.retired.push(cost);
    player.bodyState.riderCards![current.role] = "absent";
    this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")] = 1;
    if (current.version === "final") {
      player.bodyState.dynamaxEnergy = Math.max(0, (player.bodyState.dynamaxEnergy || 0) - energyCost);
      if (player.bodyState.dynamaxEnergy === 0) player.bodyState.dynamaxEnding = true;
    }
    this.emitEvent("rider_used", { sourcePlayerId: player.id, metadata: { role: current.role, version: current.version } });
    this.addLog(`${player.nickname}使用了${current.version === "final" ? "FINAL" : ""}【${current.rider.name}】并令1张${current.role}角色退场`, player.id, { zone: "body", ownerId: player.id });
    return current;
  }

  private finishKgyDynamax(player: AutoPlayerState) {
    if (!player.bodyState.dynamaxEnding || this.state?.prompt) return;
    bodySkillForId(bodyId(player))?.onDynamaxExit?.(this.bodySkillContext(player));
    player.bodyState.flipped = false;
    player.bodyState.dynamaxHealth = 0;
    player.bodyState.dynamaxEnding = false;
    this.addLog(`${player.nickname}的极巨化结束，恢复正面特性`, player.id, { zone: "body", ownerId: player.id });
  }

  private activateRider(player: AutoPlayerState, payload: Record<string, unknown>) {
    if (!this.state || this.state.prompt || this.state.stack.length) throw new Error("请先完成当前结算。");
    this.requireTurn(player, "play");
    const riderId = cleanText(payload.riderId, 80);
    const preview = this.riderVersion(player, riderId);
    if (!preview || !["资源", "控制", "支援"].includes(preview.role) && !(preview.role === "强攻" && preview.version === "final")) {
      throw new Error("该骑士卡不能在当前阶段主动使用。");
    }
    const opponent = opponentOf(this.state, player.id);
    const targetSlotIndex = Number(payload.targetSlotIndex);
    if (preview.role === "控制") {
      if (!Number.isInteger(payload.targetSlotIndex)) {
        const rawIds = Array.isArray(payload.costCharacterIds) ? payload.costCharacterIds.map((id) => cleanText(id, 80)) : [];
        if (rawIds.length !== 1 || !this.riderCostCharacters(player, "控制").some((card) => card.instanceId === rawIds[0])) throw new Error("请选择1张己方控制角色退场。");
        const options = opponent?.characterSlots.flatMap((slot, slotIndex) => slot && "instanceId" in slot && !slot.faceDown
          ? [{ value: String(slotIndex), label: `选择对手角色位 ${slotIndex + 1}：${characterById.get(slot.definitionId)?.name || "明置角色"}` }] : []) || [];
        if (!options.length) throw new Error("对手没有可以选择的明置角色。");
        this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: `${preview.version === "final" ? "FINAL " : ""}${preview.rider.name}`,
          message: "选择1张对手明置角色。", options, context: { action: "kgy-control-target", riderId, costCharacterIds: rawIds } });
        return;
      }
      const target = opponent?.characterSlots[targetSlotIndex];
      if (!target || !("instanceId" in target) || target.faceDown) throw new Error("请选择对手1张明置角色。");
    }
    if (preview.role === "支援" && preview.version === "normal" && !player.characterDeck.length) throw new Error("角色牌堆为空，不能使用支援骑士卡。");
    const used = this.payRiderCost(player, riderId, payload);
    if (used.role === "资源") {
      this.bodySkillContext(player).draw(used.version === "final" ? 4 : 2);
      if (used.version === "final") {
        this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: `FINAL ${used.rider.name}`,
          message: "选择1张手牌弃置。", min: 1, max: 1, cardInstanceIds: player.hand.map((card) => card.instanceId), selectableCards: player.hand,
          context: { action: "kgy-resource-discard" } });
        return;
      }
    } else if (used.role === "控制") {
      const target = opponent!.characterSlots[targetSlotIndex] as CardInstance;
      if (used.version === "final") this.retireCard(opponent!, target, player.id);
      else {
        opponent!.characterSlots[targetSlotIndex] = null;
        target.faceDown = true;
        opponent!.characterDeck.unshift(target);
      }
      this.addLog(`${player.nickname}${used.version === "final" ? "令" : "将"}对手角色位${targetSlotIndex + 1}的明置角色${used.version === "final" ? "退场" : "置于角色牌堆底"}`, player.id, { zone: used.version === "final" ? "retired" : "characterDeck", ownerId: opponent!.id });
    } else if (used.role === "支援") {
      if (used.version === "normal") {
        let count = 0;
        while (count < 2) {
          const deployed = deployTopCharacter(player);
          if (!deployed) break;
          count += 1;
          this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
          this.addLog(`${player.nickname}通过【支援骑士卡】暗置上阵1张角色`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex: deployed.slotIndex });
        }
      } else {
        this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: `FINAL ${used.rider.name}`,
          message: "选择退场区内1至2张角色洗回角色牌堆。", min: 1, max: Math.min(2, player.retired.length),
          cardInstanceIds: player.retired.map((card) => card.instanceId), selectableCards: player.retired,
          context: { action: "kgy-support-return" } });
        return;
      }
    } else if (used.role === "强攻" && used.version === "final") {
      if (!opponent) throw new Error("对手不存在。");
      const card: CardInstance = { instanceId: crypto.randomUUID(), definitionId: HAND_IDS.strike, kind: "hand", ownerId: player.id };
      const item: HandResolutionItem = { kind: "hand", id: crypto.randomUUID(), sourcePlayerId: player.id, targetPlayerId: opponent.id,
        card, definitionId: HAND_IDS.strike, damageBonus: 1, virtual: true, riderCompletionPlayerId: player.id };
      this.state.stack.push(item);
      this.emitEvent("card_used", { sourcePlayerId: player.id, targetPlayerId: opponent.id, cardDefinitionId: HAND_IDS.strike, metadata: { actionCard: false, bodySkill: true } });
      this.addLog(`${player.nickname}通过FINAL【强攻骑士卡】视为使用伤害+1的【出刀】`, player.id, { zone: "resolving" });
      this.openInitialResponseFlow(item);
      return;
    }
    this.finishKgyDynamax(player);
    this.openNextSkillTrigger();
  }

  private openKgyAttackWindow(player: AutoPlayerState, item: HandResolutionItem) {
    if (!this.state || bodyId(player) !== "body_roaming_001" || player.bodyState.flipped
      || player.bodyState.riderCards?.["强攻"] !== "normal"
      || this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) return false;
    const costs = this.riderCostCharacters(player, "强攻");
    if (!costs.length) return false;
    this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: "强攻骑士卡",
      message: "是否退场1张强攻角色，令此次【出刀】伤害+1？", min: 1, max: 1,
      cardInstanceIds: costs.map((card) => card.instanceId), selectableCards: costs,
      options: [{ value: "pass", label: "不使用骑士卡" }], context: { action: "kgy-attack", itemId: item.id } });
    return true;
  }

  private openKgyDefenseWindow(
    player: AutoPlayerState,
    amount: number,
    sourceId?: string,
    cardDefinitionId?: string,
    options: Record<string, unknown> = {},
  ) {
    if (!this.state || bodyId(player) !== "body_roaming_001" || !["normal", "final"].includes(player.bodyState.riderCards?.["防御"] || "")
      || this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) return false;
    const costs = this.riderCostCharacters(player, "防御");
    if (!costs.length) return false;
    const version = player.bodyState.riderCards!["防御"];
    this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: `${version === "final" ? "FINAL " : ""}防御骑士卡`,
      message: version === "final" ? `是否防止此次${amount}点伤害？` : `是否令此次${amount}点伤害-1？`, min: 1, max: 1,
      cardInstanceIds: costs.map((card) => card.instanceId), selectableCards: costs,
      options: [{ value: "pass", label: "不使用骑士卡" }],
      context: { action: "kgy-defense", pendingDamage: { targetPlayerId: player.id, sourceId, amount, cardDefinitionId, options } } });
    return true;
  }

  private openKgyAmbushWindow(player: AutoPlayerState, trigger: PendingBodyTrigger) {
    if (!this.state || player.bodyState.flipped || player.bodyState.riderCards?.["伏击"] !== "normal"
      || player.bodyState.riderAcquiredEventIds?.["伏击"] === trigger.eventId
      || this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) return false;
    const costs = this.riderCostCharacters(player, "伏击");
    const opponent = opponentOf(this.state, player.id);
    const sourceInstanceId = String(trigger.context?.sourceInstanceId || "");
    const sourceDefinitionId = String(trigger.context?.characterDefinitionId || "");
    const source = opponent?.characterSlots.find((slot) => slot && "instanceId" in slot
      && (sourceInstanceId ? slot.instanceId === sourceInstanceId : slot.definitionId === sourceDefinitionId));
    if (!costs.length || !source || !("instanceId" in source)) return false;
    this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: "伏击骑士卡",
      message: "是否退场1张伏击角色，将刚结算技能的对手角色洗回角色牌堆？", min: 1, max: 1,
      cardInstanceIds: costs.map((card) => card.instanceId), selectableCards: costs,
      options: [{ value: "pass", label: "不使用骑士卡" }],
      context: { action: "kgy-ambush", eventId: trigger.eventId, sourcePlayerId: opponent?.id, sourceInstanceId: source.instanceId,
        ...(trigger.context?.acquireRole ? { acquireRole: trigger.context.acquireRole } : {}) } });
    return true;
  }

  private openKgyFinalAmbushWindow(item: CharacterSkillResolutionItem) {
    if (!this.state) return false;
    const player = opponentOf(this.state, item.sourcePlayerId);
    if (!player || bodyId(player) !== "body_roaming_001" || !player.bodyState.flipped
      || player.bodyState.riderCards?.["伏击"] !== "final"
      || this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) return false;
    const costs = this.riderCostCharacters(player, "伏击");
    if (!costs.length || (player.bodyState.dynamaxEnergy || 0) < 1) return false;
    this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: "FINAL 伏击骑士卡",
      message: "对手已支付角色技能费用。是否退场1张伏击角色，令该技能失效？", min: 1, max: 1,
      cardInstanceIds: costs.map((card) => card.instanceId), selectableCards: costs,
      options: [{ value: "pass", label: "不使用骑士卡" }], context: { action: "kgy-final-ambush", itemId: item.id } });
    return true;
  }

  private resolveKgyRiderChoice(player: AutoPlayerState, prompt: NonNullable<AutoRoomState["prompt"]>, payload: Record<string, unknown>) {
    if (!this.state || prompt.playerId !== player.id) throw new Error("当前骑士卡选择不属于你。");
    const action = String(prompt.context?.action || "");
    const pass = payload.value === "pass";
    const ids = Array.isArray(payload.cardInstanceIds) ? payload.cardInstanceIds.map((id) => cleanText(id, 80)) : [];
    if (action === "kgy-resource-discard") {
      if (ids.length !== 1 || !prompt.cardInstanceIds?.includes(ids[0])) throw new Error("请选择1张手牌弃置。");
      const card = this.bodySkillContext(player).discardHandCard(player, ids[0]);
      if (!card) throw new Error("所选手牌已经不在手牌区。");
      this.addLog(`${player.nickname}因FINAL【资源骑士卡】弃置了${handCardLabel(card)}`, player.id, { zone: "handDiscard" });
      this.state.prompt = undefined;
      this.finishKgyDynamax(player);
      this.openNextSkillTrigger();
      return;
    }
    if (action === "kgy-control-target") {
      const targetSlotIndex = Number(payload.value);
      if (!prompt.options?.some((option) => option.value === String(payload.value))) throw new Error("请选择仍然有效的明置角色。");
      const costCharacterIds = Array.isArray(prompt.context?.costCharacterIds) ? prompt.context.costCharacterIds.map(String) : [];
      const riderId = String(prompt.context?.riderId || "");
      this.state.prompt = undefined;
      this.activateRider(player, { riderId, costCharacterIds, targetSlotIndex });
      return;
    }
    if (action === "kgy-support-return") {
      if (ids.length < 1 || ids.length > 2 || new Set(ids).size !== ids.length || ids.some((id) => !prompt.cardInstanceIds?.includes(id))) throw new Error("请选择退场区内1至2张角色。");
      const returned: CardInstance[] = [];
      for (const id of ids) {
        const index = player.retired.findIndex((card) => card.instanceId === id);
        if (index < 0) throw new Error("所选角色已经不在退场区。");
        const [card] = player.retired.splice(index, 1);
        card.faceDown = undefined;
        returned.push(card);
      }
      player.characterDeck = this.shuffle([...player.characterDeck, ...returned]);
      this.addLog(`${player.nickname}将${returned.length}张退场角色洗回角色牌堆`, player.id, { zone: "characterDeck", ownerId: player.id });
      this.state.prompt = undefined;
      this.finishKgyDynamax(player);
      this.openNextSkillTrigger();
      return;
    }
    if (action === "kgy-attack") {
      const item = this.state.stack.find((entry): entry is HandResolutionItem => isHandResolutionItem(entry) && entry.id === prompt.context?.itemId);
      if (!item) throw new Error("待强化的【出刀】已经不存在。");
      this.state.prompt = undefined;
      if (!pass) {
        this.payRiderCost(player, "rider_attack", { cardInstanceIds: ids });
        item.damageBonus = (item.damageBonus || 0) + 1;
      }
      this.openInitialResponseFlow(item);
      return;
    }
    if (action === "kgy-defense") {
      const pending = prompt.context?.pendingDamage as { targetPlayerId: string; sourceId?: string; amount: number; cardDefinitionId?: string; options?: Record<string, unknown> } | undefined;
      if (!pending || pending.targetPlayerId !== player.id) throw new Error("待处理伤害已经不存在。");
      let amount = Number(pending.amount || 0);
      this.state.prompt = undefined;
      if (!pass) {
        const used = this.payRiderCost(player, "rider_defense", { cardInstanceIds: ids });
        amount = used.version === "final" ? 0 : Math.max(0, amount - 1);
        this.addLog(`${player.nickname}的${used.version === "final" ? "FINAL" : ""}【防御骑士卡】${used.version === "final" ? "防止了此次伤害" : "令此次伤害-1"}`, player.id, { zone: "player", ownerId: player.id });
      }
      if (amount === 0) {
        this.finishKgyDynamax(player);
        this.resumeDamageContinuation(pending.options?.continuation as Record<string, unknown> | undefined, 0);
      } else {
        const applied = this.applyDamage(player, amount, pending.sourceId, pending.cardDefinitionId, { ...(pending.options || {}), skipRider: true, deferred: true });
        const currentPrompt = this.state.prompt as AutoPrompt | undefined;
        if (applied !== undefined && currentPrompt?.kind !== "dying") this.resumeDamageContinuation(pending.options?.continuation as Record<string, unknown> | undefined, applied);
      }
      return;
    }
    if (action === "kgy-ambush") {
      this.state.prompt = undefined;
      if (!pass) {
        this.payRiderCost(player, "rider_ambush", { cardInstanceIds: ids }, String(prompt.context?.eventId || ""));
        const opponent = playerById(this.state, String(prompt.context?.sourcePlayerId || ""));
        const index = opponent?.characterSlots.findIndex((slot) => slot && "instanceId" in slot && slot.instanceId === prompt.context?.sourceInstanceId) ?? -1;
        if (opponent && index >= 0) {
          const card = opponent.characterSlots[index] as CardInstance;
          opponent.characterSlots[index] = null;
          card.faceDown = undefined;
          opponent.characterDeck = this.shuffle([...opponent.characterDeck, card]);
          this.addLog(`${player.nickname}将刚结算技能的角色洗回了对手角色牌堆`, player.id, { zone: "characterDeck", ownerId: opponent.id });
        }
      }
      const acquireRole = String(prompt.context?.acquireRole || "") as MainRole;
      if (riderRoles.includes(acquireRole) && player.bodyState.riderCards?.[acquireRole] === "absent"
        && !this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-acquired")]) {
        this.state.prompt = createPrompt({ kind: "body-skill", playerId: player.id, title: bodyById.get(bodyId(player))?.skillName || "世界的旅人",
          message: `对手的${acquireRole}角色技能已经结算，是否获得【${acquireRole}骑士卡】？`,
          options: [{ value: "acquire", label: `获得${acquireRole}骑士卡` }, { value: "pass", label: "暂不获得" }],
          context: { action: "kgy-acquire", role: acquireRole, eventId: prompt.context?.eventId } });
        return;
      }
      this.openNextSkillTrigger();
      return;
    }
    if (action === "kgy-final-ambush") {
      const item = this.state.stack.find((entry): entry is CharacterSkillResolutionItem => entry.kind === "character-skill" && entry.id === prompt.context?.itemId);
      if (!item) throw new Error("待反制的角色技能已经不存在。");
      this.state.prompt = undefined;
      if (!pass) {
        this.payRiderCost(player, "rider_ambush", { cardInstanceIds: ids });
        item.cancelledByRider = true;
        item.riderCompletionPlayerId = player.id;
        this.addLog(`${player.nickname}令对手已支付费用的角色技能失效`, player.id, { zone: "resolving" });
      }
      this.resolveTop();
      return;
    }
    throw new Error("骑士卡选择与当前结算不匹配。");
  }

  private bodySkillContext(player: AutoPlayerState): BodySkillRuntimeContext {
    if (!this.state) throw new Error("房间状态不存在。");
    const state = this.state;
    const usageKey = (scope: "turn" | "game", suffix: string) => bodyUsageKey(scope, state.turnNumber, player.id, suffix);
    return {
      state,
      player,
      opponent: () => opponentOf(state, player.id),
      skillName: (extraForm = false) => {
        const definition = bodyById.get(bodyId(player));
        return extraForm ? definition?.extraForm?.skillName || definition?.skillName || "本体特性" : definition?.skillName || "本体特性";
      },
      usage: (scope, suffix) => state.usageCounters[usageKey(scope, suffix)] || 0,
      incrementUsage: (scope, suffix, amount = 1) => {
        const key = usageKey(scope, suffix);
        state.usageCounters[key] = (state.usageCounters[key] || 0) + amount;
        return state.usageCounters[key];
      },
      enqueueTrigger: (kind, eventId, context) => {
        if (state.pendingBodyTriggers.some((trigger) => trigger.playerId === player.id && trigger.kind === kind && trigger.eventId === eventId)) return;
        state.pendingBodyTriggers.push({ id: crypto.randomUUID(), kind, playerId: player.id, eventId, context });
      },
      setPrompt: (prompt) => { state.prompt = createPrompt(prompt); },
      clearPrompt: (promptId) => { if (state.prompt?.id === promptId) state.prompt = undefined; },
      draw: (count) => {
        const amount = drawCards(state, player, count, (items) => this.shuffle(items));
        this.addLog(`${player.nickname}摸了 ${amount} 张手牌`, player.id, { zone: "hand", ownerId: player.id });
        if (amount) this.emitEvent("cards_drawn", { cause: { kind: "effect", sourcePlayerId: player.id }, sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: state.phase !== "draw" } });
        return amount;
      },
      takeTopHandCards: (count) => this.takeTopHandCards(count),
      discardHandCard: (owner, instanceId) => {
        const index = owner.hand.findIndex((card) => card.instanceId === instanceId);
        if (index < 0) return undefined;
        const [card] = owner.hand.splice(index, 1);
        card.ownerId = undefined;
        state.handDiscard.push(card);
        return card;
      },
      gainHandCard: (card) => {
        card.ownerId = player.id;
        player.hand.push(card);
      },
      discardLooseCard: (card) => {
        card.ownerId = undefined;
        state.handDiscard.push(card);
      },
      handName,
      handLabel: handCardLabel,
      characterName: (definitionId) => characterById.get(definitionId)?.name || definitionId,
      logTrait: () => {
        const definition = bodyById.get(bodyId(player));
        const mega = player.bodyState.flipped && definition?.extraForm?.type === "mega";
        const skillName = mega ? definition?.extraForm?.skillName || definition?.skillName : definition?.skillName;
        this.addLog(bodyTraitLogText(player.nickname, skillName || "本体特性", mega), player.id, { zone: "body", ownerId: player.id });
      },
      addLog: (message, actorId, target) => this.addLog(message, actorId, target),
      emitEvent: (type, details = {}) => this.emitEvent(type, details),
      shuffle: (items) => this.shuffle(items),
      deployTopCharacter: () => {
        const deployed = deployTopCharacter(player);
        if (deployed) this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
        return deployed;
      },
      deployCharacterAt: (card, slotIndex) => {
        if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= 4 || player.characterSlots[slotIndex] !== null) throw new Error("换手角色位已不可用。");
        card.ownerId = player.id;
        card.faceDown = true;
        player.characterSlots[slotIndex] = card;
        this.recordCharacterDeployment(player.id, player.id, card.definitionId, card.instanceId);
        this.addLog(`${player.nickname}在角色位${slotIndex + 1}暗置上阵1张角色`, player.id, { zone: "characterSlot", ownerId: player.id, slotIndex });
      },
      restOwnCharacter: (instanceId) => {
        const card = player.characterSlots.find((slot) => slot && "instanceId" in slot && slot.instanceId === instanceId);
        if (!card || !("instanceId" in card)) return false;
        this.restCard(player, card, false, player.id);
        return true;
      },
      startJudgment: (purpose) => this.startJudgment(player, purpose),
      discardRandom: (owner) => this.discardRandom(owner, player.id),
      heal: (count) => {
        const recovered = heal(player, count);
        if (recovered) this.emitEvent("health_recovered", { cause: { kind: "effect", sourcePlayerId: player.id }, sourcePlayerId: player.id, targetPlayerId: player.id, amount: recovered });
        return recovered;
      },
      legalStrikeCards: () => player.hand.filter((card) => card.definitionId === HAND_IDS.strike || card.definitionId === HAND_IDS.impersonate),
      startBodyStrike: (targetPlayerId, cardInstanceId) => {
        const target = playerById(state, targetPlayerId);
        const index = player.hand.findIndex((card) => card.instanceId === cardInstanceId);
        if (!target || index < 0) throw new Error("额外【出刀】目标或手牌无效。");
        const [card] = player.hand.splice(index, 1);
        if (![HAND_IDS.strike, HAND_IDS.impersonate].includes(card.definitionId as never)) throw new Error("该牌不能当【出刀】使用。");
        state.resolving.push(card);
        const item: ResolutionItem = {
          kind: "hand",
          id: crypto.randomUUID(), sourcePlayerId: player.id, targetPlayerId: target.id, card,
          definitionId: card.definitionId,
          resolvedAs: card.definitionId === HAND_IDS.impersonate ? HAND_IDS.strike : undefined,
          bodyEffect: "aggro-mega-strike",
        };
        if (isHandResolutionItem(item)) this.attachStrikeModifiers(player, item);
        state.stack.push(item);
        this.emitEvent("card_used", { sourcePlayerId: player.id, targetPlayerId: target.id, cardDefinitionId: HAND_IDS.strike, metadata: { actionCard: false, bodySkill: true } });
        if (isHandResolutionItem(item)) this.openInitialResponseFlow(item);
      },
    };
  }

  private handleBodyEvent(event: AutoBattleEvent) {
    if (!this.state?.started) return;
    const playersInResolutionOrder = [...this.state.players].sort((left, right) => {
      const leftIsCurrent = left.id === this.state?.currentPlayerId;
      const rightIsCurrent = right.id === this.state?.currentPlayerId;
      return Number(leftIsCurrent) - Number(rightIsCurrent);
    });
    for (const player of playersInResolutionOrder) {
      const skill = bodySkillForId(bodyId(player));
      const context = skill ? this.bodySkillContext(player) : undefined;
      const delta = skill ? skill.progressDelta(player, event) : 0;
      if (delta > 0 && !player.bodyState.flipped) {
        const previous = player.bodyState.progress;
        player.bodyState.progress = Math.min(player.bodyState.progressMax, previous + delta);
        if (player.bodyState.progress !== previous) {
          this.addLog(`${player.nickname}的额外形态进度 ${player.bodyState.progress}/${player.bodyState.progressMax}`, player.id, { zone: "body", ownerId: player.id });
        }
        if (player.bodyState.progressMax > 0 && previous < player.bodyState.progressMax && player.bodyState.progress >= player.bodyState.progressMax) {
          const type = bodyById.get(bodyId(player))?.extraForm?.type;
          if (type !== "dynamax") player.bodyState.flipped = true;
          const form = type === "dynamax" ? "极巨化就绪" : type === "mega" ? "Mega" : "Z招式就绪";
          this.addLog(`${player.nickname}已达成${form}条件`, player.id, { zone: "body", ownerId: player.id });
        }
      }

      const triggerSpec = skill && context ? skill.collectTrigger(context, event) : undefined;
      const kind = triggerSpec?.kind;
      if (!kind) continue;
      const trigger: PendingBodyTrigger = {
        id: crypto.randomUUID(),
        kind,
        playerId: player.id,
        eventId: event.id,
        context: {
          sourcePlayerId: event.sourcePlayerId,
          targetPlayerId: event.targetPlayerId,
          characterDefinitionId: event.characterDefinitionId,
          causedDamage: event.metadata?.causedDamage === true,
          ...triggerSpec?.context,
        },
      };
      if (!this.state.pendingBodyTriggers.some((queued) => queued.playerId === player.id && queued.kind === kind && queued.eventId === event.id)) {
        this.state.pendingBodyTriggers.push(trigger);
      }
    }
  }

  private openNextBodyTrigger() {
    if (!this.state?.started || this.state.prompt || this.state.stack.length || this.state.winnerId) return;
    while (this.state.pendingBodyTriggers.length) {
      const trigger = this.state.pendingBodyTriggers.shift();
      if (!trigger) return;
      const player = playerById(this.state, trigger.playerId);
      if (!player) continue;
      if (this.openBodyPrompt(player, trigger)) return;
    }
  }

  private openNextSkillTrigger(): void {
    if (!this.state?.started || this.state.prompt
      || (this.state.stack.length && !this.state.pendingJudgments.length) || this.state.winnerId) return;
    if (this.state.pendingDamages.at(-1)?.amount === 0) return this.resolvePendingDamage();
    const playersInResolutionOrder = [...this.state.players].sort((left, right) => {
      const leftIsCurrent = left.id === this.state?.currentPlayerId;
      const rightIsCurrent = right.id === this.state?.currentPlayerId;
      return Number(leftIsCurrent) - Number(rightIsCurrent);
    });
    for (const player of playersInResolutionOrder) {
      const pendingBody = this.state.pendingBodyTriggers.filter((trigger) => trigger.playerId === player.id);
      const firstBodyTrigger = pendingBody[0];
      if (firstBodyTrigger && this.resolveAutomaticBodyTrigger(player, firstBodyTrigger)) {
        this.state.pendingBodyTriggers = this.state.pendingBodyTriggers.filter((trigger) => trigger.id !== firstBodyTrigger.id);
        return this.openNextSkillTrigger();
      }
      const candidates = player.characterSlots.flatMap((slot) => {
        if (!slot || !("instanceId" in slot)) return [];
        if (slot.faceDown && this.isCharacterRevealLocked(player, slot.instanceId)) return [];
        if (this.isCharacterSkillLocked(player, slot.instanceId)) return [];
        const registered = this.registeredCharacterSkill(player, slot);
        const module = registered?.module;
        if (!module || [
          "play_phase",
          "basic_card_needed",
          "prediction_targeted",
          "strike_used",
          "strike_targeted",
          "body_targeted_by_hand",
          "action_used",
          "hand_lost_before",
          "damage_before_source",
        ].includes(module.trigger.event)) return [];
        const trigger = this.skillTriggerContext(module.trigger.event, module.trigger.relation, undefined, player, false);
        if (!trigger) return [];
        const event = "type" in trigger ? trigger as AutoBattleEvent : undefined;
        const eventId = event?.id || trigger.id;
        if ((this.state!.usageCounters[this.characterEventUsageKey(eventId, player.id, `${slot.instanceId}:${registered.handlerId}`)] || 0) > 0) return [];
        const context = this.characterSkillContext(player, slot, event);
        if (module.canActivate && !module.canActivate(context)) return [];
        return [{ slot, eventId }];
      });
      if (!candidates.length && !pendingBody.length) continue;
      const eventId = pendingBody[0]?.eventId || candidates[0]?.eventId;
      const sameEvent = candidates.filter((candidate) => candidate.eventId === eventId);
      const sameEventBody = pendingBody.filter((trigger) => trigger.eventId === eventId);
      if (!sameEvent.length && sameEventBody.length === 1) {
        const triggerIndex = this.state.pendingBodyTriggers.findIndex((trigger) => trigger.id === sameEventBody[0].id);
        const [trigger] = this.state.pendingBodyTriggers.splice(triggerIndex, 1);
        if (this.openBodyPrompt(player, trigger)) return;
        return this.openNextSkillTrigger();
      }
      const bodyName = bodyById.get(bodyId(player))?.skillName || "本体特性";
      this.state.prompt = createPrompt({
        kind: "character-trigger",
        playerId: player.id,
        title: "同时触发结算",
        message: "选择先发动的技能，或放弃该玩家在本次事件的其余可选触发。",
        options: [
          ...sameEventBody.map((trigger) => ({ value: `body:${trigger.id}`, label: `触发特性【${bodyName}】` })),
          { value: "pass", label: "放弃本次其余触发" },
        ],
        context: {
          eventId,
          eligibleInstanceIds: sameEvent.map((candidate) => candidate.slot.instanceId),
          bodyTriggerIds: sameEventBody.map((trigger) => trigger.id),
          bodyTriggers: sameEventBody,
        },
      });
      return;
    }
    if (this.state.pendingInspection) return this.resumeHiddenInspection();
    if (this.state.pendingDamages.length) return this.resolvePendingDamage();
    const hunt = this.state.turnModifiers.find((m) => m.kind === "extra-hunt-rest");
    if (hunt) {
      const target = playerById(this.state, hunt.ownerId);
      const options = target?.characterSlots.flatMap((s, i) => s && "instanceId" in s ? [{ value: String(i), label: `休整角色位 ${i + 1}` }] : []) || [];
      if (options.length) {
        this.state.prompt = createPrompt({ kind: "marker-effect", playerId: hunt.ownerId, title: "鲜血追猎", message: "选择1张己方上阵角色休整。", options, context: { action: "hunt", modifierId: hunt.id } });
        return;
      }
      this.state.turnModifiers = this.state.turnModifiers.filter((m) => m.id !== hunt.id);
    }
    this.advancePendingJudgment();
  }

  private resolvePendingDamage() {
    if (!this.state) return;
    const pending = this.state.pendingDamages.pop();
    if (!pending) return;
    this.state.recentEvents = this.state.recentEvents.filter((event) => event.id !== pending.eventId);
    const target = playerById(this.state, pending.targetPlayerId);
    if (!target) return this.resumeDamageContinuation(pending.continuation, 0);
    const applied = this.applyDamage(target, pending.amount, pending.sourcePlayerId, pending.cardDefinitionId, {
      skipReplacement: true,
      cause: pending.cause,
      skipTargetSkills: true,
      deferred: true,
      continuation: pending.continuation,
    }) || 0;
    if (this.state.prompt?.kind === "dying") return;
    this.resumeDamageContinuation(pending.continuation, applied);
  }

  private damageBeforeSkillCandidates(target: AutoPlayerState, event: AutoBattleEvent) {
    if (!this.state) return [];
    return target.characterSlots.flatMap((slot) => {
      if (!slot || !("instanceId" in slot) || this.isCharacterSkillLocked(target, slot.instanceId)) return [];
      if (slot.faceDown && this.isCharacterRevealLocked(target, slot.instanceId)) return [];
      const registered = this.registeredCharacterSkill(target, slot);
      if (!registered || registered.module.trigger.event !== "damage_before"
        || !this.relationMatches(registered.module.trigger.relation, event.sourcePlayerId, event.targetPlayerId, target.id)) return [];
      if (registered.module.canActivate?.(this.characterSkillContext(target, slot, event)) === false) return [];
      const selection = this.skillCostSelection(target, slot.instanceId);
      return selection && selection.cardInstanceIds.length < selection.min ? [] : [slot.instanceId];
    });
  }

  private openBodyPrompt(player: AutoPlayerState, trigger: PendingBodyTrigger) {
    if (!this.state) return false;
    if (trigger.kind === "kgy-ambush") return this.openKgyAmbushWindow(player, trigger);
    const registeredSkill = bodySkillForId(bodyId(player));
    if (registeredSkill?.resolveAutomatic?.(this.bodySkillContext(player), trigger)) return Boolean(this.state.prompt);
    return registeredSkill?.openPrompt(this.bodySkillContext(player), trigger) || false;
  }

  private resolveAutomaticBodyTrigger(player: AutoPlayerState, trigger: PendingBodyTrigger) {
    if (!this.state) return false;
    return bodySkillForId(bodyId(player))?.resolveAutomatic?.(this.bodySkillContext(player), trigger) || false;
  }

  private takeTopHandCards(count: number) {
    if (!this.state) return [];
    const cards: CardInstance[] = [];
    while (cards.length < count) {
      if (!this.state.handDeck.length) {
        if (!this.state.handDiscard.length) break;
        this.state.handDeck = this.shuffle(this.state.handDiscard.splice(0).map((card) => ({ ...card, ownerId: undefined })));
      }
      const card = this.state.handDeck.pop();
      if (!card) break;
      cards.push(card);
    }
    return cards;
  }

  private submitBodyChoice(player: AutoPlayerState, prompt: NonNullable<AutoRoomState["prompt"]>, payload: Record<string, unknown>) {
    if (!this.state) return;
    const kgyAction = String(prompt.context?.action || "");
    if (kgyAction.startsWith("kgy-") && kgyAction !== "kgy-acquire") return this.resolveKgyRiderChoice(player, prompt, payload);
    if (prompt.context?.action === "dynamax-enter") {
      if (this.state.phase !== "preparation" || this.state.currentPlayerId !== player.id || !this.dynamaxReady(player)) throw new Error("现在不能极巨化。");
      if (payload.value !== "activate" && payload.value !== "pass") throw new Error("极巨化选择无效。");
      this.state.prompt = undefined;
      if (payload.value === "activate") {
        player.bodyState.flipped = true;
        player.bodyState.extraFormUsed = true;
        player.bodyState.dynamaxEnergy = 3;
        player.bodyState.dynamaxHealth = 2;
        bodySkillForId(bodyId(player))?.onDynamaxEnter?.(this.bodySkillContext(player));
        this.addLog(`${player.nickname}进入极巨化，获得3点极巨能量和2点极巨体力`, player.id, { zone: "body", ownerId: player.id });
      }
      this.onPhaseEntered("preparation", player);
      this.openNextSkillTrigger();
      return;
    }
    const registeredSkill = bodySkillForId(bodyId(player));
    if (registeredSkill?.resolveChoice(this.bodySkillContext(player), prompt, payload)) {
      if (!this.state.prompt && player.bodyState.dynamaxEnding) this.finishKgyDynamax(player);
      if (!this.state.prompt && !this.state.stack.length && !this.state.pendingJudgments.length) this.openNextSkillTrigger();
      return;
    }
    throw new Error("本体特性选择无效。");
  }

  private judgmentColor(card: CardInstance) {
    return card.joker === "big" || ["红桃", "方块"].includes(card.suit || "") ? "红色" : "黑色";
  }

  private startJudgment(player: AutoPlayerState, purpose: PendingJudgment["purpose"] = "generic", resumeResponsePlayerId?: string) {
    if (!this.state) return;
    const [card] = this.takeTopHandCards(1);
    if (!card) return;
    card.ownerId = undefined;
    this.state.handDiscard.push(card);
    const judgment: PendingJudgment = {
      id: crypto.randomUUID(), playerId: player.id, purpose, stage: "revealed", cardInstanceId: card.instanceId,
      ...(resumeResponsePlayerId ? { resumeResponsePlayerId } : {}),
    };
    this.state.pendingJudgments.push(judgment);
    const color = this.judgmentColor(card);
    this.addLog(`${player.nickname}的判定牌为${color}${handCardLabel(card)}`, player.id, { zone: "handDiscard" });
    this.emitEvent("judgment_revealed", {
      sourcePlayerId: player.id, targetPlayerId: player.id, cardDefinitionId: card.definitionId,
      metadata: { color, bodySkill: purpose === "blood-body", judgmentId: judgment.id, cardInstanceId: card.instanceId },
    });
    this.openNextSkillTrigger();
  }

  private pendingJudgment(id?: string) {
    if (!this.state) return undefined;
    return id
      ? this.state.pendingJudgments.find((judgment) => judgment.id === id)
      : this.state.pendingJudgments.at(-1);
  }

  private pendingJudgmentCard(judgment?: PendingJudgment) {
    return judgment ? this.state?.handDiscard.find((card) => card.instanceId === judgment.cardInstanceId) : undefined;
  }

  private advancePendingJudgment() {
    if (!this.state || this.state.prompt || this.state.stack.some((item) => item.kind === "character-skill")) return;
    const judgment = this.pendingJudgment();
    if (!judgment) return this.openNextBodyTrigger();
    const player = playerById(this.state, judgment.playerId);
    const card = this.pendingJudgmentCard(judgment);
    if (!player || !card) {
      this.state.pendingJudgments = this.state.pendingJudgments.filter((candidate) => candidate.id !== judgment.id);
      return this.openNextSkillTrigger();
    }
    if (judgment.stage === "revealed") {
      judgment.stage = "resolved";
      const color = this.judgmentColor(card);
      this.emitEvent("judgment_resolved", {
        sourcePlayerId: player.id, targetPlayerId: player.id, cardDefinitionId: card.definitionId,
        metadata: { color, bodySkill: judgment.purpose === "blood-body", judgmentId: judgment.id, cardInstanceId: card.instanceId },
      });
      return this.openNextSkillTrigger();
    }
    this.state.pendingJudgments = this.state.pendingJudgments.filter((candidate) => candidate.id !== judgment.id);
    const red = this.judgmentColor(card) === "红色";
    if (judgment.purpose === "blood-prophet") {
      if (red) {
        const recovered = heal(player, 1);
        if (recovered) this.emitEvent("health_recovered", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: recovered });
      } else {
        this.loseHealth(player, 1, "【命运预视】黑色判定");
        const amount = drawCards(this.state, player, 2, (items) => this.shuffle(items));
        if (amount) this.emitEvent("cards_drawn", { sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: true } });
      }
      return this.openNextSkillTrigger();
    }
    if (judgment.purpose === "defense-birdwatcher") {
      if (red) this.state.turnModifiers.push({
        id: crypto.randomUUID(), ownerId: player.id, kind: "damage-shield", count: 1,
        sourceDefinitionId: "char_118_qindi_birdwatcher",
      });
      else {
        const amount = drawCards(this.state, player, 1, (items) => this.shuffle(items));
        if (amount) this.emitEvent("cards_drawn", { sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: true } });
      }
      if (judgment.resumeResponsePlayerId) this.restoreResponseAfterSkill(judgment.resumeResponsePlayerId);
      else this.openNextSkillTrigger();
      return;
    }
    if (judgment.purpose === "crossfire-body") {
      const skill = bodySkillForId(bodyId(player));
      const handled = skill?.resolveJudgment?.(this.bodySkillContext(player), card, red ? "红色" : "黑色") || false;
      this.state.pendingJudgments = this.state.pendingJudgments.filter((candidate) => candidate.id !== judgment.id);
      if (!handled || !this.state.prompt) this.openNextSkillTrigger();
      return;
    }
    if (judgment.purpose !== "blood-body") return this.openNextSkillTrigger();
    const skill = bodySkillForId(bodyId(player));
    const handled = skill?.resolveJudgment?.(this.bodySkillContext(player), card, red ? "红色" : "黑色") || false;
    if (!handled || !this.state.prompt) this.openNextSkillTrigger();
  }

  private activateBodyExtra(player: AutoPlayerState, _payload: Record<string, unknown>) {
    if (!this.state) return;
    this.requireTurn(player, "play");
    if (this.state.prompt || this.state.stack.length) throw new Error("请先完成当前结算。");
    const definition = bodyById.get(bodyId(player));
    if (!definition?.extraForm || definition.extraForm.type !== "z-move") throw new Error("该本体没有可主动发动的Z招式。");
    if (!player.bodyState.flipped) throw new Error("Z招式尚未就绪。");
    if (player.bodyState.extraFormUsed) throw new Error("Z招式本局已使用。");
    const skill = bodySkillForId(bodyId(player));
    if (!skill?.activateExtra || skill.canActivateExtra?.(this.bodySkillContext(player)) === false) throw new Error("该Z招式不能主动发动。");
    player.bodyState.extraFormUsed = true;
    this.addLog(`${player.nickname}发动了Z招式【${definition.extraForm.skillName}】`, player.id, { zone: "body", ownerId: player.id });
    skill.activateExtra(this.bodySkillContext(player));
  }

  private dynamaxReady(player: AutoPlayerState) {
    return bodyById.get(bodyId(player))?.extraForm?.type === "dynamax" && !player.bodyState.extraFormUsed
      && !player.bodyState.flipped && player.bodyState.progressMax > 0 && player.bodyState.progress >= player.bodyState.progressMax;
  }

  private onPhaseEntered(phase: AutoRoomState["phase"], _previousPlayer: AutoPlayerState) {
    if (!this.state) return;
    const current = this.state.currentPlayerId ? playerById(this.state, this.state.currentPlayerId) : undefined;
    if (phase === "preparation" && current) {
      for (const player of this.state.players) {
        if (player.bodyState.linkHistory?.turnNumber !== this.state.turnNumber) player.bodyState.linkHistory = undefined;
      }
      const key = bodyUsageKey("turn", this.state.turnNumber, current.id, "dynamax-offered");
      if (this.dynamaxReady(current) && !this.state.usageCounters[key]) {
        this.state.usageCounters[key] = 1;
        this.state.prompt = createPrompt({ kind: "body-skill", playerId: current.id, title: "极巨化就绪",
          message: "在处理其他准备阶段效果前，是否进入极巨化？获得3点极巨能量与2点极巨体力，每局限一次。",
          options: [{ value: "activate", label: "进入极巨化" }, { value: "pass", label: "暂不变身" }], context: { action: "dynamax-enter" } });
        return;
      }
      for (const modifier of [...this.state.turnModifiers]) {
        if (modifier.ownerId === current.id && ["extra-vine", "extra-decoy"].includes(modifier.kind)
          && Number(modifier.expiresAtTurnNumber) <= this.state.turnNumber) {
          this.removeStoredCard(current, modifier.id, modifier.kind === "extra-decoy");
        }
      }
      const returning = this.state.turnModifiers.filter((modifier) => modifier.kind === "aggro-return-character"
        && modifier.ownerId === current.id && Number(modifier.expiresAtTurnNumber || 0) <= this.state!.turnNumber);
      for (const modifier of returning) {
        const target = modifier.targetPlayerId ? playerById(this.state, modifier.targetPlayerId) : undefined;
        const banishedIndex = target?.banished.findIndex((card) => card.instanceId === modifier.targetCharacterInstanceId) ?? -1;
        const slotIndex = Number(modifier.targetSlotIndex);
        const marker = target?.characterSlots[slotIndex];
        if (target && banishedIndex >= 0 && marker && !("instanceId" in marker) && marker.id === modifier.markerId) {
          const [card] = target.banished.splice(banishedIndex, 1);
          card.faceDown = modifier.storedFaceDown;
          target.characterSlots[slotIndex] = card;
          this.addLog(`【${characterById.get(card.definitionId)?.name || card.definitionId}】从移出游戏区返回角色位`, current.id, { zone: "characterSlot", ownerId: target.id, slotIndex });
        }
        this.state.turnModifiers.splice(this.state.turnModifiers.findIndex((candidate) => candidate.id === modifier.id), 1);
      }
    }
    if (phase === "play" && current) {
      const bombs = this.state.turnModifiers.filter((modifier) => modifier.kind === "aggro-bomb"
        && modifier.ownerId === current.id && Number(modifier.expiresAtTurnNumber || 0) <= this.state!.turnNumber);
      for (const modifier of bombs) {
        const target = modifier.targetPlayerId ? playerById(this.state, modifier.targetPlayerId) : undefined;
        const slotIndex = Number(modifier.targetSlotIndex);
        const marker = target?.characterSlots[slotIndex];
        this.state.turnModifiers.splice(this.state.turnModifiers.findIndex((candidate) => candidate.id === modifier.id), 1);
        if (!target || !marker || "instanceId" in marker || marker.id !== modifier.markerId) continue;
        target.characterSlots[slotIndex] = null;
        this.addLog(`${current.nickname}的「炸弹」爆炸`, current.id, { zone: "characterSlot", ownerId: target.id, slotIndex });
        const applied = this.applyDamage(target, 1, current.id, undefined, {
          deferred: true,
          continuation: { kind: "bomb", sourcePlayerId: current.id, targetPlayerId: target.id },
        });
        if (applied === undefined || this.state.prompt?.kind === "dying") return;
        this.discardRandom(target, current.id);
      }
    }
    for (const player of this.state.players) {
      bodySkillForId(bodyId(player))?.onPhaseEntered?.(this.bodySkillContext(player), phase, _previousPlayer);
    }
    if (phase !== "end" || !current) return;
    const revivedCharacters = this.state.turnModifiers.filter((modifier) => modifier.kind === "trans-revived-character"
      && modifier.ownerId === current.id && modifier.characterInstanceId);
    for (const modifier of revivedCharacters) {
      const role = current.characterSlots.find((slot) => slot && "instanceId" in slot && slot.instanceId === modifier.characterInstanceId);
      if (role && "instanceId" in role) {
        this.retireCard(current, role, current.id);
        this.addLog(`${current.nickname}令【${characterById.get(role.definitionId)?.name || role.definitionId}】在结束阶段退场`, current.id, { zone: "retired", ownerId: current.id });
      }
    }
    const storedCards = this.state.turnModifiers.filter((modifier) => modifier.kind === "blood-stored-card"
      && Number(modifier.expiresAtTurnNumber || 0) <= this.state!.turnNumber);
    for (const modifier of storedCards) {
      const target = modifier.targetPlayerId ? playerById(this.state, modifier.targetPlayerId) : undefined;
      const marker = target?.markers.find((entry) => entry.kind === "cards" && entry.cards.some((card) => card.instanceId === modifier.targetCardInstanceId));
      if (target && marker?.kind === "cards") {
        const cardIndex = marker.cards.findIndex((card) => card.instanceId === modifier.targetCardInstanceId);
        const [card] = marker.cards.splice(cardIndex, 1);
        card.ownerId = target.id;
        target.hand.push(card);
        if (!marker.cards.length) target.markers.splice(target.markers.indexOf(marker), 1);
        this.addLog(`${target.nickname}收回了本回合被封存的1张手牌`, target.id, { zone: "hand", ownerId: target.id });
      }
      this.state.turnModifiers.splice(this.state.turnModifiers.findIndex((candidate) => candidate.id === modifier.id), 1);
    }
    const recoil = this.state.turnModifiers.filter((modifier) => modifier.kind === "aggro-sheriff-recoil" && modifier.targetPlayerId === current.id);
    for (const modifier of recoil) {
      const owner = playerById(this.state, modifier.ownerId);
      if (owner && (this.state.usageCounters[`damage-dealt:${this.state.turnNumber}:${current.id}`] || 0) === 0) {
        this.loseHealth(owner, 1, "【执法追责】反噬");
      }
      this.state.turnModifiers.splice(this.state.turnModifiers.findIndex((candidate) => candidate.id === modifier.id), 1);
    }
  }

  private finishRetiredAmbushSkill(player: AutoPlayerState, instanceId: string) {
    if (!this.state) return;
    const index = player.retired.findIndex((card) => card.instanceId === instanceId);
    if (index < 0) return;
    const [card] = player.retired.splice(index, 1); card.faceDown = undefined;
    player.characterDeck = this.shuffle([...player.characterDeck, card]);
    if (player.bodyState.ambushWindow) {
      player.bodyState.ambushWindow.remaining -= 1;
      if (player.bodyState.ambushWindow.remaining <= 0) player.bodyState.ambushWindow = undefined;
    }
    this.addLog(`${player.nickname}将已免费发动的伏击角色洗回角色牌堆`, player.id, { zone: "retired", ownerId: player.id });
  }

  private loseHealth(player: AutoPlayerState, amount: number, reason: string) {
    if (!this.state) return 0;
    const lost = damage(this.state, player, amount);
    if (lost > 0) {
      const key = `health-reduction-events:${this.state.turnNumber}:${player.id}`;
      this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + 1;
      this.emitEvent("health_lost_after", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: lost });
    }
    this.addLog(`${player.nickname}因${reason}失去 ${lost} 点体力，当前体力 ${player.health}`, player.id, { zone: "player", ownerId: player.id });
    return lost;
  }

  private findCharacterInstance(player: AutoPlayerState, instanceId: string) {
    return player.characterSlots.find((slot): slot is CardInstance => Boolean(slot && "instanceId" in slot && slot.instanceId === instanceId))
      || player.retired.find((card) => card.instanceId === instanceId)
      || player.characterDeck.find((card) => card.instanceId === instanceId)
      || player.banished.find((card) => card.instanceId === instanceId);
  }

  private characterEventUsageKey(eventId: string, playerId: string, definitionId: string) {
    return `skill:event:${eventId}:${playerId}:${definitionId}`;
  }

  private characterUsageKey(player: AutoPlayerState, definitionId: string, eventId: string, scope: "turn" | "game" | "event") {
    if (!this.state) return "";
    if (scope === "game") return `skill:game:${player.id}:${definitionId}`;
    if (scope === "event") return this.characterEventUsageKey(eventId, player.id, definitionId);
    return `skill:turn:${this.state.turnNumber}:${player.id}:${definitionId}`;
  }

  private copiedCharacterDefinitionId(player: AutoPlayerState, role: CardInstance) {
    return this.state?.turnModifiers.find((modifier) => modifier.kind === "aggro-copy-character-skill"
      && modifier.ownerId === player.id && modifier.characterInstanceId === role.instanceId)?.copiedDefinitionId;
  }

  private registeredCharacterSkill(player: AutoPlayerState, role: CardInstance) {
    const handlerId = this.copiedCharacterDefinitionId(player, role) || role.definitionId;
    const module = characterSkillForId(handlerId);
    const definition = characterById.get(handlerId);
    return module && definition ? { handlerId, module, definition } : undefined;
  }

  private isCharacterRevealLocked(player: AutoPlayerState, instanceId: string) {
    return Boolean(this.state?.turnModifiers.some((modifier) => modifier.kind === "aggro-reveal-lock"
      && modifier.targetPlayerId === player.id && modifier.targetCharacterInstanceId === instanceId));
  }

  private isCharacterSkillLocked(player: AutoPlayerState, instanceId: string) {
    return Boolean(this.state?.turnModifiers.some((modifier) => modifier.kind === "defense-skill-lock"
      && modifier.targetPlayerId === player.id && modifier.targetCharacterInstanceId === instanceId));
  }

  private characterSkillContext(
    player: AutoPlayerState,
    role: CardInstance,
    event?: AutoBattleEvent,
    continuation?: SkillContinuation,
    resolutionItem?: CharacterSkillResolutionItem,
  ): CharacterSkillRuntimeContext {
    if (!this.state) throw new Error("房间状态不存在。");
    const state = this.state;
    const cause: AutoEventCause = continuation?.cause || { kind: "skill", sourcePlayerId: player.id };
    const setContinuationPrompt: CharacterSkillRuntimeContext["setPrompt"] = (step, prompt, data = {}, decisionPlayerId = player.id) => {
      const handlerId = resolutionItem?.handlerId || continuation?.handlerId || role.definitionId;
      state.prompt = createPrompt({
        ...prompt,
        kind: "character-skill",
        playerId: decisionPlayerId,
        context: {
          continuation: {
            handlerId,
            cause,
            activationId: resolutionItem?.activationId || continuation?.activationId,
            sourceDefinitionId: role.definitionId,
            sourceInstanceId: role.instanceId,
            step,
            eventId: event?.id,
            triggerEvent: event,
            data: {
              ...data,
              ...(resolutionItem ? { resumeResponse: Boolean(resolutionItem.resumeResponse) } : {}),
              ...(resolutionItem?.responseStage ? { responseStage: resolutionItem.responseStage } : {}),
              ...(resolutionItem?.remainingResponseSkillInstanceIds
                ? { remainingResponseSkillInstanceIds: resolutionItem.remainingResponseSkillInstanceIds }
                : {}),
              ...(resolutionItem?.dyingPromptContext ? { dyingPromptContext: resolutionItem.dyingPromptContext } : {}),
            },
          } satisfies SkillContinuation,
        },
      });
    };
    return {
      state,
      player,
      role,
      event,
      continuation,
      opponent: () => opponentOf(state, player.id),
      setPrompt: setContinuationPrompt,
      clearPrompt: (promptId) => { if (state.prompt?.id === promptId) state.prompt = undefined; },
      draw: (count) => {
        const amount = drawCards(state, player, count, (items) => this.shuffle(items));
        if (amount) {
          this.addLog(`${player.nickname}摸了 ${amount} 张手牌`, player.id, { zone: "hand", ownerId: player.id });
          this.emitEvent("cards_drawn", { cause, sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: state.phase !== "draw" } });
        }
        return amount;
      },
      drawOpponent: (count) => {
        const target = opponentOf(state, player.id);
        if (!target) return 0;
        const amount = drawCards(state, target, count, (items) => this.shuffle(items));
        if (amount) {
          this.addLog(`${target.nickname}摸了 ${amount} 张手牌`, player.id, { zone: "hand", ownerId: target.id });
          this.emitEvent("cards_drawn", { cause, sourcePlayerId: player.id, targetPlayerId: target.id, amount, metadata: { outsideDrawPhase: state.phase !== "draw" } });
        }
        return amount;
      },
      discardOwnHand: (instanceIds) => this.discardSelectedHand(player, instanceIds, player.id),
      discardOpponentHand: (instanceIds) => {
        const target = opponentOf(state, player.id);
        return target ? this.discardSelectedHand(target, instanceIds, player.id) : [];
      },
      discardRandomOpponent: (count) => {
        const target = opponentOf(state, player.id);
        if (!target) return [];
        const discarded: CardInstance[] = [];
        while (discarded.length < count && target.hand.length) {
          const card = this.discardRandom(target, player.id);
          if (card) discarded.push(card);
        }
        return discarded;
      },
      gainRandomOpponentHand: () => {
        const target = opponentOf(state, player.id);
        const available = target?.hand.filter((card) => !state.turnModifiers.some((modifier) => modifier.kind === "defense-protected-hand"
          && modifier.ownerId === target.id && modifier.targetCardInstanceId === card.instanceId)) || [];
        if (!target || !available.length) return undefined;
        const selected = available[this.randomIndex(available.length)];
        const [card] = target.hand.splice(target.hand.findIndex((candidate) => candidate.instanceId === selected.instanceId), 1);
        card.ownerId = player.id;
        player.hand.push(card);
        this.emitEvent("hand_lost", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: 1 });
        this.addLog(`${player.nickname}随机获得了${target.nickname}的1张手牌`, player.id, { zone: "hand", ownerId: target.id });
        return card;
      },
      canUseBasic: (definitionId) => {
        if (handIsLocked(state, player.id, definitionId)) return false;
        if (definitionId === HAND_IDS.aid) return player.health < player.maxHealth;
        return canUseInPlay({ ...state, prompt: undefined } as AutoRoomState, player, definitionId);
      },
      randomOpponentHand: () => {
        const target = opponentOf(state, player.id);
        return target?.hand.length ? target.hand[this.randomIndex(target.hand.length)] : undefined;
      },
      takeTopHandCards: (count) => this.takeTopHandCards(count),
      putHandDeckTop: (cards) => {
        for (const card of [...cards].reverse()) { card.ownerId = undefined; state.handDeck.push(card); }
      },
      putHandDeckBottom: (cards) => {
        for (const card of [...cards].reverse()) { card.ownerId = undefined; state.handDeck.unshift(card); }
      },
      gainFromHandDiscard: (instanceIds) => {
        const gained: CardInstance[] = [];
        for (const id of instanceIds) {
          const index = state.handDiscard.findIndex((card) => card.instanceId === id);
          if (index < 0) throw new Error("弃牌区中已找不到选中的牌。");
          const [card] = state.handDiscard.splice(index, 1);
          card.ownerId = player.id;
          player.hand.push(card);
          gained.push(card);
        }
        return gained;
      },
      shuffleFromHandDiscard: (instanceIds) => {
        const returned: CardInstance[] = [];
        for (const id of instanceIds) {
          const index = state.handDiscard.findIndex((card) => card.instanceId === id);
          if (index < 0) throw new Error("弃牌区中已找不到选中的牌。");
          const [card] = state.handDiscard.splice(index, 1);
          card.ownerId = undefined;
          returned.push(card);
        }
        state.handDeck = this.shuffle([...state.handDeck, ...returned]);
        return returned;
      },
      addModifier: (modifier) => { state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: player.id, ...modifier }); },
      reducePendingDamage: (amount = Number.POSITIVE_INFINITY) => {
        const pending = state.pendingDamages.at(-1);
        if (!pending || pending.targetPlayerId !== player.id || pending.amount <= 0) return 0;
        const reduced = Math.min(pending.amount, Math.max(0, amount));
        pending.amount -= reduced;
        return reduced;
      },
      counterCurrentHand: () => {
        const target = [...state.stack].reverse().find(isHandResolutionItem);
        if (!target || target.cancelled) return false;
        target.cancelled = true;
        target.cancelledByPlayerId = player.id;
        target.cancellationReason = "skill";
        return true;
      },
      banishCurrentHand: () => {
        const target = [...state.stack].reverse().find(isHandResolutionItem);
        if (!target || target.cancelled) return false;
        target.cancelled = true;
        target.cancelledByPlayerId = player.id;
        target.cancellationReason = "skill";
        target.banishOnResolve = true;
        return true;
      },
      damageOpponent: (amount, options) => {
        const target = opponentOf(state, player.id);
        if (!target) return 0;
        const applied = this.applyDamage(target, amount, player.id, undefined, {
          cause,
          continuation: {
            kind: "character-skill",
            item: resolutionItem || {
              kind: "character-skill",
              id: crypto.randomUUID(),
              sourcePlayerId: player.id,
              sourceInstanceId: role.instanceId,
              definitionId: role.definitionId,
              handlerId: continuation?.handlerId || role.definitionId,
              eventId: continuation?.eventId,
              resumeResponse: continuation?.data?.resumeResponse === true,
            },
            after: options?.after,
          },
        });
        if (state.prompt?.kind === "dying") return undefined;
        if (applied !== undefined && applied > 0 && options?.after === "return-self-if-target-health-at-most-3" && target.health <= 3) {
          this.shuffleRetiredCharacter(player, role.instanceId);
        }
        if (applied !== undefined && options?.after === "draw-one" && !state.winnerId) this.drawForEffect(player, 1, cause);
        return applied;
      },
      loseHealth: (amount, reason = "角色技能") => this.loseHealth(player, amount, reason),
      loseOpponentHealth: (amount, reason = "角色技能") => {
        const target = opponentOf(state, player.id);
        return target ? this.loseHealth(target, amount, reason) : 0;
      },
      heal: (amount) => {
        const recovered = heal(player, amount);
        if (recovered) this.emitEvent("health_recovered", { cause, sourcePlayerId: player.id, targetPlayerId: player.id, amount: recovered });
        return recovered;
      },
      startJudgment: (purpose = "generic") => this.startJudgment(player, purpose, resolutionItem?.resumeResponse ? player.id : undefined),
      currentJudgmentCard: () => this.pendingJudgmentCard(this.pendingJudgment(String(event?.metadata?.judgmentId || ""))),
      replaceCurrentJudgment: (instanceId) => {
        const judgment = this.pendingJudgment(String(event?.metadata?.judgmentId || ""));
        const previous = this.pendingJudgmentCard(judgment);
        const index = player.hand.findIndex((card) => card.instanceId === instanceId);
        if (!judgment || judgment.stage !== "revealed" || !previous || index < 0) throw new Error("当前判定已无法替换。");
        const [replacement] = player.hand.splice(index, 1);
        replacement.ownerId = undefined;
        state.handDiscard.push(replacement);
        const previousIndex = state.handDiscard.findIndex((card) => card.instanceId === previous.instanceId);
        state.handDiscard.splice(previousIndex, 1);
        previous.ownerId = player.id;
        player.hand.push(previous);
        judgment.cardInstanceId = replacement.instanceId;
        this.addLog(`${player.nickname}用【${handName(replacement.definitionId)}】替换了判定牌`, player.id, { zone: "handDiscard" });
        return previous;
      },
      drawJudgmentCandidate: () => {
        const [candidate] = this.takeTopHandCards(1);
        if (!candidate) return undefined;
        candidate.ownerId = undefined;
        state.handDiscard.push(candidate);
        this.addLog(`${player.nickname}进行了第二次判定：${this.judgmentColor(candidate)}${handCardLabel(candidate)}`, player.id, { zone: "handDiscard" });
        return candidate;
      },
      chooseJudgmentCandidate: (instanceId) => {
        const judgment = this.pendingJudgment(String(event?.metadata?.judgmentId || ""));
        const card = state.handDiscard.find((candidate) => candidate.instanceId === instanceId);
        if (!judgment || judgment.stage !== "resolved" || !card) throw new Error("选择的判定牌已无效。");
        judgment.cardInstanceId = card.instanceId;
        const resolvedEvent = state.recentEvents.find((candidate) => candidate.id === event?.id);
        if (resolvedEvent) {
          resolvedEvent.cardDefinitionId = card.definitionId;
          resolvedEvent.metadata = { ...resolvedEvent.metadata, color: this.judgmentColor(card), cardInstanceId: card.instanceId };
        }
      },
      useVirtualStrike: (instanceId, options = {}) => this.useVirtualStrike(player, instanceId, options.damage, options.restTargetSlotOnDamage),
      useVirtualBasic: (definitionId, options = {}) => this.useVirtualBasic(player, definitionId, options.damage, options.restTargetSlotOnDamage, options.requiredDodges),
      storeOwnHandCards: (ids, kind) => this.storeOwnHandCards(player, ids, kind),
      preventInspection: (swap) => this.preventHiddenInspection(player, swap),
      deployTopCharacters: (count = 1) => {
        const cards: CardInstance[] = [];
        for (let index = 0; index < count; index += 1) {
          const deployed = deployTopCharacter(player);
          if (!deployed) break;
          cards.push(deployed.card);
          this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
        }
        return cards;
      },
      reviveOwnRetired: (instanceId) => {
        const retiredIndex = player.retired.findIndex((card) => card.instanceId === instanceId);
        const slotIndex = player.characterSlots.findIndex((slot) => slot === null);
        if (retiredIndex < 0 || slotIndex < 0) throw new Error("选中的退场角色已无法上阵。");
        const [card] = player.retired.splice(retiredIndex, 1);
        card.ownerId = player.id;
        card.faceDown = true;
        player.characterSlots[slotIndex] = card;
        this.recordCharacterDeployment(player.id, player.id, card.definitionId, card.instanceId);
        return card;
      },
      gainOpponentHand: (instanceId) => {
        const target = opponentOf(state, player.id);
        const index = target?.hand.findIndex((card) => card.instanceId === instanceId) ?? -1;
        if (!target || index < 0) throw new Error("对手交出的手牌已无效。");
        const [card] = target.hand.splice(index, 1);
        card.ownerId = player.id;
        player.hand.push(card);
        this.emitEvent("hand_lost", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: 1 });
        return card;
      },
      storeOpponentHandCard: (instanceId, label) => {
        const target = opponentOf(state, player.id);
        const index = target?.hand.findIndex((card) => card.instanceId === instanceId) ?? -1;
        if (!target || index < 0) throw new Error("要封存的手牌已不存在。");
        const [card] = target.hand.splice(index, 1);
        card.ownerId = target.id;
        const marker = target.markers.find((entry) => entry.kind === "cards" && entry.label === label);
        if (marker?.kind === "cards") marker.cards.push(card);
        else target.markers.push({ id: crypto.randomUUID(), kind: "cards", label, ownerId: target.id, cards: [card] });
        state.turnModifiers.push({
          id: crypto.randomUUID(), ownerId: player.id, kind: "blood-stored-card", count: 1,
          targetPlayerId: target.id, targetCardInstanceId: card.instanceId, expiresAtTurnNumber: state.turnNumber,
        });
        this.emitEvent("hand_lost", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: 1 });
      },
      restOwnCharacter: (slotIndex) => this.restCharacter(player, slotIndex, player.id, cause),
      protectOwnHandCard: (instanceId) => {
        if (!player.hand.some((card) => card.instanceId === instanceId)) throw new Error("要保护的手牌已不存在。");
        state.turnModifiers.push({
          id: crypto.randomUUID(), ownerId: player.id, kind: "defense-protected-hand", count: 1,
          targetCardInstanceId: instanceId, expiresAtTurnNumber: state.turnNumber,
        });
      },
      lockOpponentCharacterSkill: (slotIndex) => {
        const target = opponentOf(state, player.id);
        const card = target?.characterSlots[slotIndex];
        if (!target || !card || !("instanceId" in card) || card.faceDown !== false) throw new Error("只能警戒对手已明置角色。");
        state.turnModifiers.push({
          id: crypto.randomUUID(), ownerId: player.id, kind: "defense-skill-lock", count: 1,
          targetPlayerId: target.id, targetCharacterInstanceId: card.instanceId,
          expiresAtTurnNumber: state.turnNumber,
        });
      },
      restorePreventedCharacter: () => {
        const targetId = String(event?.targetPlayerId || "");
        const target = playerById(state, targetId);
        const instanceId = String(event?.metadata?.characterInstanceId || "");
        const slotIndex = Number(event?.metadata?.slotIndex);
        if (!target || !instanceId || !Number.isInteger(slotIndex) || target.characterSlots[slotIndex] !== null) return undefined;
        const zones = [target.characterDeck, target.retired, target.banished];
        for (const zone of zones) {
          const index = zone.findIndex((card) => card.instanceId === instanceId);
          if (index < 0) continue;
          const [card] = zone.splice(index, 1);
          card.ownerId = target.id;
          card.faceDown = event?.metadata?.wasFaceDown === true;
          target.characterSlots[slotIndex] = card;
          return card;
        }
        return undefined;
      },
      markerCount: (label) => {
        const marker = player.markers.find((entry) => entry.kind === "counter" && entry.label === label);
        return marker?.kind === "counter" ? marker.count : 0;
      },
      addCounterMarker: (label, amount = 1) => {
        const marker = player.markers.find((entry) => entry.kind === "counter" && entry.label === label);
        if (marker?.kind === "counter") marker.count = Math.min(99, marker.count + amount);
        else player.markers.push({ id: crypto.randomUUID(), kind: "counter", label, ownerId: player.id, count: Math.min(99, amount) });
        return marker?.kind === "counter" ? marker.count : Math.min(99, amount);
      },
      removeCounterMarker: (label, amount = 1) => {
        const index = player.markers.findIndex((entry) => entry.kind === "counter" && entry.label === label);
        const marker = player.markers[index];
        if (!marker || marker.kind !== "counter" || marker.count < amount) return 0;
        marker.count -= amount;
        const remaining = marker.count;
        if (marker.count <= 0) player.markers.splice(index, 1);
        return remaining + amount;
      },
      copyActionEffect: (definitionId, targetSlotIndex) => this.copyActionEffect(player, role, definitionId, targetSlotIndex, event),
      restOpponentCharacter: (slotIndex) => {
        const target = opponentOf(state, player.id);
        if (!target) throw new Error("对手不存在。");
        this.restCharacter(target, slotIndex, player.id, cause);
      },
      revealOpponentCharacter: (slotIndex) => {
        const target = opponentOf(state, player.id);
        const card = target?.characterSlots[slotIndex];
        if (!target || !card || !("instanceId" in card) || !card.faceDown) throw new Error("目标已不是暗置角色。");
        card.faceDown = false;
        this.emitEvent("character_revealed", { sourcePlayerId: player.id, targetPlayerId: target.id, characterDefinitionId: card.definitionId });
        this.addLog(`${player.nickname}明置了对手角色【${characterById.get(card.definitionId)?.name || card.definitionId}】`, player.id, { zone: "characterSlot", ownerId: target.id, slotIndex });
        return card;
      },
      banishOpponentCharacterUntilNextPreparation: (slotIndex) => this.banishOpponentCharacterUntilNextPreparation(player, slotIndex),
      lockOpponentCharacterReveal: (slotIndex) => this.lockOpponentCharacterReveal(player, slotIndex),
      placeOpponentBomb: (slotIndex) => this.placeOpponentBomb(player, slotIndex),
      shuffleSelfFromRetired: () => this.shuffleRetiredCharacter(player, role.instanceId),
      shuffleOwnRetired: (instanceId) => this.shuffleRetiredCharacter(player, instanceId),
      banishOpponentRetired: (instanceId) => {
        const target = opponentOf(state, player.id);
        if (!target) return false;
        const index = target.retired.findIndex((card) => card.instanceId === instanceId);
        if (index < 0) return false;
        const [card] = target.retired.splice(index, 1);
        card.faceDown = false;
        target.banished.push(card);
        this.addLog(`${player.nickname}将对手退场区的【${characterById.get(card.definitionId)?.name || card.definitionId}】移出游戏`, player.id, { zone: "banished", ownerId: target.id });
        return true;
      },
      makeCurrentStrikeUndodgeable: (returnSelfOnDamage = false) => {
        const target = [...state.stack].reverse().find((item) => isHandResolutionItem(item)
          && effectiveDefinition(item) === HAND_IDS.strike && item.sourcePlayerId === player.id);
        if (!target || !isHandResolutionItem(target)) return false;
        target.cannotDodge = true;
        if (returnSelfOnDamage) target.returnCharacterOnDamageInstanceId = role.instanceId;
        if (state.prompt?.kind === "response") state.prompt.cardInstanceIds = legalResponseCards(state, playerById(state, state.prompt.playerId)!).map((card) => card.instanceId);
        return true;
      },
      boostNextStrikeDamage: (amount = 1) => {
        state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: player.id, kind: "aggro-next-strike-damage", count: Math.max(1, amount), sourceDefinitionId: role.definitionId });
      },
      useOpponentBasic: (instanceId, definitionId) => this.useOpponentBasic(player, instanceId, definitionId),
      copyOpponentCharacterSkill: (slotIndex) => this.copyOpponentCharacterSkill(player, role, slotIndex),
      dodgeCurrentStrike: () => {
        const target = [...state.stack].reverse().find((item) => isHandResolutionItem(item)
          && effectiveDefinition(item) === HAND_IDS.strike && item.targetPlayerId === player.id);
        if (!target || !isHandResolutionItem(target) || target.cancelled || target.cannotDodge || handIsLocked(state, player.id, HAND_IDS.dodge)) return false;
        this.addLog(`${player.nickname}视为使用了【闪避】`, player.id, { zone: "resolving" });
        resolveVirtualDodge(target, player.id, this.counterDodgeWithFalcon(target));
        return true;
      },
      currentStrikeCanBeDodged: () => !handIsLocked(state, player.id, HAND_IDS.dodge) && Boolean([...state.stack].reverse().find((item) => isHandResolutionItem(item)
        && effectiveDefinition(item) === HAND_IDS.strike
        && item.targetPlayerId === player.id
        && !item.cancelled
        && !item.cannotDodge)),
      isActionCard,
      handName,
      handLabel: handCardLabel,
      addLog: (message, actorId, target) => this.addLog(message, actorId, target),
      emitEvent: (type, details = {}) => this.emitEvent(type, details),
    };
  }

  private activateFullCharacterSkill(player: AutoPlayerState, role: CardInstance, payload: Record<string, unknown>) {
    if (!this.state) return;
    const registered = this.registeredCharacterSkill(player, role);
    if (!registered) throw new Error("该角色技能尚未实现。");
    if (this.isCharacterSkillLocked(player, role.instanceId)) throw new Error("该角色本回合不能发动技能。");
    const { module, definition, handlerId } = registered;
    const responseActivation = this.state.prompt?.kind === "response" && this.state.responsePlayerId === player.id && this.state.stack.length > 0;
    const responseStage = responseActivation && this.state.prompt?.context?.skillOnly === true
      ? this.state.prompt.context.responseStage === "source" ? "source" : "target"
      : undefined;
    const remainingResponseSkillInstanceIds = responseStage && Array.isArray(this.state.prompt?.context?.remainingSkillInstanceIds)
      ? this.state.prompt.context.remainingSkillInstanceIds.map(String)
      : undefined;
    const dyingActivation = this.state.prompt?.kind === "dying" && this.state.prompt.playerId === player.id;
    const dyingPromptContext = dyingActivation ? { ...(this.state.prompt?.context || {}) } : undefined;
    const trigger = this.skillTriggerContext(module.trigger.event, module.trigger.relation, undefined, player, responseActivation);
    const promptedEventId = this.state.prompt?.kind === "character-trigger" ? cleanText(this.state.prompt.context?.eventId, 80) : "";
    const event = promptedEventId
      ? this.state.recentEvents.find((candidate) => candidate.id === promptedEventId)
      : trigger && "type" in trigger ? trigger as AutoBattleEvent : undefined;
    const eventId = event?.id || trigger?.id || `phase:${this.state.turnNumber}:${module.trigger.event}`;
    if (!trigger && !promptedEventId) throw new Error(`当前不满足技能时机：${definition.timing}`);
    const context = this.characterSkillContext(player, role, event);
    if (module.canActivate && !module.canActivate(context)) throw new Error("当前没有可结算的技能对象。");
    const limit = module.usageLimit;
    if (limit) {
      const key = this.characterUsageKey(player, `${role.instanceId}:${handlerId}`, eventId, limit.scope);
      if ((this.state.usageCounters[key] || 0) >= limit.count) throw new Error("该技能已达到当前次数上限。");
      this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + 1;
    }
    if (!["play_phase", "basic_card_needed"].includes(module.trigger.event)) {
      const key = this.characterEventUsageKey(eventId, player.id, `${role.instanceId}:${handlerId}`);
      if ((this.state.usageCounters[key] || 0) > 0) throw new Error("该角色已处理过本次触发。");
      this.state.usageCounters[key] = 1;
    }
    if (responseActivation && responseStage === "target") {
      const respondingTo = this.state.stack[this.state.stack.length - 1];
      if (isHandResolutionItem(respondingTo)) respondingTo.wasRespondedTo = true;
    } else if (responseActivation && !responseStage) {
      const respondingTo = this.state.stack[this.state.stack.length - 1];
      if (isHandResolutionItem(respondingTo)) {
        respondingTo.wasRespondedTo = true;
        respondingTo.responseWindowClosed = true;
      }
    }
    const revealedFromFaceDown = role.faceDown === true;
    if (role.faceDown) role.faceDown = false;
    let effectiveCost = definition.cost;
    const opponent = opponentOf(this.state, player.id);
    const professional = definition.cost.type === "休整" && Number(definition.cost.amount || 0) >= 2
      ? opponent?.characterSlots.find((slot) => slot && "instanceId" in slot && slot.definitionId === "char_105_tutu_professional")
      : undefined;
    if (professional && "instanceId" in professional) {
      if (professional.faceDown) professional.faceDown = false;
      this.retireCard(opponent!, professional, opponent!.id);
      effectiveCost = { type: "退场", text: "退场自身" };
      this.addLog(`${opponent!.nickname}发动【专业灭口】，将对手技能费用改为【退场自身】`, opponent!.id, { zone: "resolving" });
    }
    this.paySkillCost(player, role, effectiveCost, payload, { id: eventId, metadata: event?.metadata });
    const skillCountKey = `skill-actions:${this.state.turnNumber}:${player.id}`;
    this.state.usageCounters[skillCountKey] = (this.state.usageCounters[skillCountKey] || 0) + 1;
    const activation = this.emitEvent("skill_used", {
      sourcePlayerId: player.id,
      characterDefinitionId: role.definitionId,
      amount: this.state.usageCounters[skillCountKey],
      metadata: { costType: definition.cost.type, costAmount: definition.cost.amount || 0, mainRole: characterById.get(role.definitionId)?.mainRole },
    });
    const silencer = this.state.usageCounters[skillCountKey] === 2
      ? opponent?.characterSlots.find((slot) => slot && "instanceId" in slot && slot.definitionId === "char_098_qindi_silencer")
      : undefined;
    if (silencer && "instanceId" in silencer) {
      if (silencer.faceDown) silencer.faceDown = false;
      this.retireCard(opponent!, silencer, opponent!.id);
      const amount = drawCards(this.state, player, 1, (items) => this.shuffle(items));
      if (amount) this.emitEvent("cards_drawn", { sourcePlayerId: opponent!.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: true } });
      this.state.prompt = undefined;
      this.emitEvent("skill_resolved", { sourcePlayerId: player.id, characterDefinitionId: role.definitionId, metadata: { cancelledBySilencer: true, activationId: activation.id } });
      this.addLog(`${opponent!.nickname}发动【禁声令】，令${player.nickname}的第二个角色技能失效`, opponent!.id, { zone: "resolving" });
      return;
    }
    this.state.prompt = undefined;
    const item: CharacterSkillResolutionItem = {
      kind: "character-skill",
      id: crypto.randomUUID(),
      sourcePlayerId: player.id,
      activationId: activation.id,
      sourceInstanceId: role.instanceId,
      definitionId: role.definitionId,
      handlerId,
      eventId: event?.id,
      triggerEvent: event,
      resumeResponse: responseActivation,
      responseStage,
      remainingResponseSkillInstanceIds,
      dyingPromptContext,
      revealedFromFaceDown,
    };
    this.state.stack.push(item);
    const sourceName = characterById.get(role.definitionId)?.name || role.definitionId;
    const copied = handlerId !== role.definitionId ? `（复制自【${definition.name}】）` : "";
    this.addLog(`${player.nickname}发动了角色【${sourceName}】的技能【${definition.skillName}】${copied}`, player.id, { zone: "resolving" });
    if (this.openKgyFinalAmbushWindow(item)) return;
    this.resolveTop();
  }

  private resolveCharacterSkillItem(item: CharacterSkillResolutionItem): void {
    if (!this.state) return;
    const player = playerById(this.state, item.sourcePlayerId);
    if (item.cancelledByRider && player) return this.finishCharacterSkill(item, player);
    const role = player ? this.findCharacterInstance(player, item.sourceInstanceId) : undefined;
    const module = characterSkillForId(item.handlerId);
    if (!player || !role || !module) return this.continueStack();
    const event = (item.eventId ? this.state.recentEvents.find((candidate) => candidate.id === item.eventId) : undefined) || item.triggerEvent;
    const previousHands = new Set(this.state.stack.map((entry) => entry.id));
    module.activate(this.characterSkillContext(player, role, event, undefined, item));
    if (this.attachHandSkillCompletion(item, previousHands)) return;
    const damageContinuation = this.state.prompt?.context?.damageContinuation as { kind?: string; item?: CharacterSkillResolutionItem } | undefined;
    if (this.state.prompt?.kind === "dying" && damageContinuation?.kind === "character-skill" && damageContinuation.item?.id === item.id) return;
    if (!this.state.prompt || this.state.prompt.kind === "dying") this.finishCharacterSkill(item, player);
  }

  private attachHandSkillCompletion(item: CharacterSkillResolutionItem, previousHands: Set<string>) {
    const hand = this.state?.stack.find((entry): entry is HandResolutionItem => isHandResolutionItem(entry) && entry.sourcePlayerId === item.sourcePlayerId && !previousHands.has(entry.id));
    if (!hand || !item.activationId) return false;
    hand.skillCompletion = { activationId: item.activationId, sourcePlayerId: item.sourcePlayerId, definitionId: item.definitionId };
    return true;
  }

  private completeHandSkill(completion: NonNullable<HandResolutionItem["skillCompletion"]>) {
    this.emitEvent("skill_resolved", { sourcePlayerId: completion.sourcePlayerId, characterDefinitionId: completion.definitionId, metadata: { activationId: completion.activationId } });
  }

  private submitCharacterChoice(player: AutoPlayerState, prompt: NonNullable<AutoRoomState["prompt"]>, payload: Record<string, unknown>) {
    if (!this.state) return;
    const continuation = prompt.context?.continuation as SkillContinuation | undefined;
    if (!continuation) throw new Error("技能选择缺少可恢复状态。");
    const owner = this.state.players.find((candidate) => this.findCharacterInstance(candidate, continuation.sourceInstanceId));
    const role = owner && this.findCharacterInstance(owner, continuation.sourceInstanceId);
    const module = characterSkillForId(continuation.handlerId);
    if (!owner || !role || !module?.resolveChoice) throw new Error("技能结算器已不可用。");
    const event = (continuation.eventId ? this.state.recentEvents.find((candidate) => candidate.id === continuation.eventId) : undefined) || continuation.triggerEvent;
    const continuationItem: CharacterSkillResolutionItem = {
      kind: "character-skill",
      id: crypto.randomUUID(),
      sourcePlayerId: owner.id,
      sourceInstanceId: role.instanceId,
      definitionId: continuation.sourceDefinitionId,
      handlerId: continuation.handlerId,
      activationId: continuation.activationId,
      eventId: continuation.eventId,
      triggerEvent: event,
      resumeResponse: continuation.data?.resumeResponse === true,
      responseStage: continuation.data?.responseStage === "source" ? "source" : continuation.data?.responseStage === "target" ? "target" : undefined,
      remainingResponseSkillInstanceIds: Array.isArray(continuation.data?.remainingResponseSkillInstanceIds)
        ? continuation.data.remainingResponseSkillInstanceIds.map(String)
        : undefined,
      dyingPromptContext: continuation.data?.dyingPromptContext && typeof continuation.data.dyingPromptContext === "object"
        ? continuation.data.dyingPromptContext as Record<string, unknown>
        : undefined,
    };
    const inspectionPrevented = prompt.context?.inspectionPrevented === true;
    if (inspectionPrevented && payload.value !== "done") throw new Error("本次观看已被防止。");
    const context = this.characterSkillContext(owner, role, event, continuation, continuationItem);
    if (inspectionPrevented) {
      this.state.prompt = undefined;
      module.onInspectionPrevented?.(context, prompt);
    }
    const previousHands = new Set(this.state.stack.map((entry) => entry.id));
    const completed = inspectionPrevented || module.resolveChoice(context, prompt, payload);
    if (!completed) throw new Error("技能选择与当前结算步骤不匹配。");
    if (this.attachHandSkillCompletion(continuationItem, previousHands)) return;
    if (this.state.prompt) return;
    if (continuation.data?.finishMode === "action") {
      this.emitEvent("card_resolved", {
        sourcePlayerId: cleanText(continuation.data.sourcePlayerId, 20),
        targetPlayerId: cleanText(continuation.data.targetPlayerId, 20),
        cardDefinitionId: cleanText(continuation.data.cardDefinitionId, 80),
        metadata: {
          actionCard: true,
          causedDamage: false,
          cardInstanceId: cleanText(continuation.data.cardInstanceId, 80),
        },
      });
      this.continueStack();
      return;
    }
    if (continuationItem.dyingPromptContext) {
      this.emitEvent("skill_resolved", { sourcePlayerId: owner.id, characterDefinitionId: role.definitionId, metadata: { activationId: continuationItem.activationId } });
      this.resumeDyingAfterCharacterSkill(owner, continuationItem.dyingPromptContext);
      return;
    }
    const postPredictionRecall = continuation.data?.postPredictionRecall;
    if (postPredictionRecall && typeof postPredictionRecall === "object") {
      const recall = postPredictionRecall as Record<string, unknown>;
      this.emitEvent("skill_resolved", { sourcePlayerId: owner.id, characterDefinitionId: role.definitionId, metadata: { activationId: continuationItem.activationId } });
      if (!this.openRecallForResolved(
        cleanText(recall.sourcePlayerId, 20),
        cleanText(recall.cardInstanceId, 80),
        cleanText(recall.effectiveDefinitionId, 80),
      )) {
        this.continueStack();
        this.openNextSkillTrigger();
      }
      return;
    }
    this.finishCharacterSkill(continuationItem, owner);
  }

  private finishCharacterSkill(item: CharacterSkillResolutionItem, player: AutoPlayerState) {
    if (!this.state) return;
    this.emitEvent("skill_resolved", {
      sourcePlayerId: player.id, characterDefinitionId: item.definitionId,
      metadata: { revealedFromFaceDown: item.revealedFromFaceDown === true, characterInstanceId: item.sourceInstanceId, activationId: item.activationId },
    });
    if (item.riderCompletionPlayerId) {
      const riderOwner = playerById(this.state, item.riderCompletionPlayerId);
      if (riderOwner) this.finishKgyDynamax(riderOwner);
    }
    if (this.state.prompt?.kind === "dying") return;
    if (item.dyingPromptContext) {
      this.resumeDyingAfterCharacterSkill(player, item.dyingPromptContext);
      return;
    }
    if (item.responseStage && this.state.stack.length) {
      const top = this.state.stack[this.state.stack.length - 1];
      if (!isHandResolutionItem(top)) return this.continueStack();
      if (top.cancelled) {
        top.responseWindowClosed = true;
        this.state.responsePlayerId = undefined;
        this.state.prompt = undefined;
        this.resolveTop();
      } else {
        this.continueResponseFlow(top, item.responseStage, item.remainingResponseSkillInstanceIds || []);
      }
      return;
    }
    if (item.resumeResponse && this.state.stack.length) {
      if (this.state.pendingJudgments.some((judgment) => judgment.resumeResponsePlayerId === player.id)) {
        this.openNextSkillTrigger();
        return;
      }
      const top = this.state.stack[this.state.stack.length - 1];
      if (isHandResolutionItem(top) && top.cancelled) this.continueStack();
      else this.restoreResponseAfterSkill(player.id);
      return;
    }
    this.continueStack();
    this.openNextSkillTrigger();
  }

  private resumeDyingAfterCharacterSkill(player: AutoPlayerState, context: Record<string, unknown>) {
    if (!this.state) return;
    this.state.prompt = undefined;
    if (player.health >= 1) {
      const continuation = context.damageContinuation as Record<string, unknown> | undefined;
      const applied = Number(context.appliedDamage || 0);
      if (continuation) this.resumeDamageContinuation(continuation, applied);
      else this.continueStack();
      return;
    }
    const aidCards = handIsLocked(this.state, player.id, HAND_IDS.aid) ? [] : player.hand.filter((card) => card.definitionId === HAND_IDS.aid || card.definitionId === HAND_IDS.impersonate);
    this.state.prompt = createPrompt({
      kind: "dying",
      playerId: player.id,
      title: "濒死",
      message: "使用【急救】将体力回复至1点或以上，或放弃并结束对局。",
      cardInstanceIds: aidCards.map((card) => card.instanceId),
      options: [{ value: "pass", label: "放弃急救" }],
      context,
    });
  }

  private openDirectDisruptPrompt(source: AutoPlayerState, target: AutoPlayerState, item: HandResolutionItem, operation: "sabotage" | "steal") {
    if (!this.state) return false;
    const modifierIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === source.id && modifier.kind === "combo-direct-disrupt");
    if (modifierIndex < 0) return false;
    const [modifier] = this.state.turnModifiers.splice(modifierIndex, 1);
    const role = modifier.characterInstanceId ? this.findCharacterInstance(source, modifier.characterInstanceId) : undefined;
    if (!role) return false;
    const available = target.hand.filter((card) => !this.state!.turnModifiers.some((entry) => entry.kind === "defense-protected-hand"
      && entry.ownerId === target.id && entry.targetCardInstanceId === card.instanceId));
    if (!available.length) return false;
    this.state.prompt = createPrompt({
      kind: "character-skill",
      playerId: source.id,
      title: "定点处理",
      message: operation === "steal" ? "观看对手手牌，选择1张获得。" : "观看对手手牌，选择1张弃置。",
      min: 1,
      max: 1,
      cardInstanceIds: available.map((card) => card.instanceId),
      selectableCards: available,
      context: {
        continuation: {
          handlerId: modifier.sourceDefinitionId || role.definitionId,
          sourceDefinitionId: role.definitionId,
          sourceInstanceId: role.instanceId,
          step: "direct-disrupt",
          data: {
            operation,
            finishMode: "action",
            sourcePlayerId: source.id,
            targetPlayerId: target.id,
            cardDefinitionId: item.definitionId,
            cardInstanceId: item.card.instanceId,
          },
        } satisfies SkillContinuation,
      },
    });
    return true;
  }

  private copyActionEffect(player: AutoPlayerState, role: CardInstance, definitionId: string, targetSlotIndex?: number, event?: AutoBattleEvent) {
    if (!this.state || !isActionCard(definitionId)) return false;
    const target = opponentOf(this.state, player.id);
    if (!target) return false;
    if (definitionId === HAND_IDS.draw) return this.characterSkillContext(player, role, event).draw(2) >= 0;
    if (definitionId === HAND_IDS.sabotage) { if (!target.hand.length) return false; this.discardRandom(target, player.id); return true; }
    if (definitionId === HAND_IDS.steal) {
      const available = target.hand.filter((card) => !this.state!.turnModifiers.some((modifier) => modifier.kind === "defense-protected-hand"
        && modifier.ownerId === target.id && modifier.targetCardInstanceId === card.instanceId));
      if (!available.length) return false;
      const selected = available[this.randomIndex(available.length)];
      const [card] = target.hand.splice(target.hand.findIndex((candidate) => candidate.instanceId === selected.instanceId), 1);
      card.ownerId = player.id;
      player.hand.push(card);
      this.emitEvent("hand_lost", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: 1 });
      return true;
    }
    if (definitionId === HAND_IDS.inspire) {
      this.state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: player.id, kind: "next-skill-cost-rest-one", count: 1 });
      return true;
    }
    if (definitionId === HAND_IDS.deploy) {
      const deployed = deployTopCharacter(player);
      if (!deployed) return false;
      this.recordCharacterDeployment(player.id, player.id, deployed.card.definitionId, deployed.card.instanceId);
      return true;
    }
    if ([HAND_IDS.crisis, HAND_IDS.inspect].includes(definitionId as never)) {
      const legal = target.characterSlots.flatMap((slot, index) => slot && "instanceId" in slot
        && (definitionId === HAND_IDS.crisis ? !slot.faceDown : Boolean(slot.faceDown)) ? [index] : []);
      if (!legal.length) return false;
      if (targetSlotIndex === undefined) {
        this.characterSkillContext(player, role, event).setPrompt("copy-target", {
          title: "拟态复制目标",
          message: `为复制的【${handName(definitionId)}】重新选择合法目标。`,
          options: legal.map((index) => ({ value: String(index), label: `对手角色位 ${index + 1}` })),
        }, { copiedDefinitionId: definitionId });
        return true;
      }
      if (!legal.includes(targetSlotIndex)) return false;
      if (definitionId === HAND_IDS.crisis) {
        this.characterSkillContext(player, role, event).setPrompt("copy-crisis-choice", {
          title: "复制·危机破坏",
          message: "选择休整该角色，或令本体受到1点伤害。",
          options: [{ value: "rest", label: "休整角色" }, { value: "damage", label: "受到1点伤害" }],
        }, { copiedDefinitionId: definitionId, targetSlotIndex }, target.id);
      } else {
        const targetRole = target.characterSlots[targetSlotIndex];
        this.characterSkillContext(player, role, event).setPrompt("copy-inspect-choice", {
          title: "复制·看破",
          message: "你已查看该暗置角色，是否令其明置？",
          selectableCards: targetRole && "instanceId" in targetRole ? [targetRole] : undefined,
          options: [{ value: "reveal", label: "令其明置" }, { value: "keep", label: "保持暗置" }],
        }, { copiedDefinitionId: definitionId, targetSlotIndex });
      }
      return true;
    }
    return false;
  }

  private activateAssistedSkill(player: AutoPlayerState, payload: Record<string, unknown>) {
    if (!this.state) throw new Error("房间状态不存在。");
    const responseActivation = this.state.prompt?.kind === "response" && this.state.responsePlayerId === player.id && this.state.stack.length > 0;
    const triggerActivation = this.state.prompt?.kind === "character-trigger" && this.state.prompt.playerId === player.id;
    const dyingActivation = this.state.prompt?.kind === "dying" && this.state.prompt.playerId === player.id;
    if ((this.state.prompt || this.state.stack.length) && !responseActivation && !triggerActivation && !dyingActivation) throw new Error("请先完成当前结算。");
    const instanceId = cleanText(payload.instanceId, 80);
    const slotIndex = player.characterSlots.findIndex((slot) => slot && "instanceId" in slot && slot.instanceId === instanceId);
    const retiredIndex = player.retired.findIndex((card) => card.instanceId === instanceId);
    const fromRetired = slotIndex < 0 && retiredIndex >= 0;
    const role = fromRetired ? player.retired[retiredIndex] : player.characterSlots[slotIndex];
    if (!role || !("instanceId" in role)) throw new Error("角色不在你的角色区或可发动的退场区。");
    if (triggerActivation) {
      const eligible = Array.isArray(this.state.prompt?.context?.eligibleInstanceIds)
        ? this.state.prompt.context.eligibleInstanceIds.map(String)
        : [];
      if (!eligible.includes(role.instanceId)) throw new Error("该角色不在当前可发动的触发队列中。");
    }
    if (!fromRetired && characterSkillForId(role.definitionId)) return this.activateFullCharacterSkill(player, role, payload);
    const definition = characterById.get(role.definitionId);
    if (!definition) throw new Error("角色数据不存在。");
    if (fromRetired) {
      const window = player.bodyState.ambushWindow;
      const usedKey = bodyUsageKey("game", this.state.turnNumber, player.id, `ambush-z:${role.instanceId}`);
      if (!window || window.remaining <= 0 || definition.mainRole !== "伏击" || (this.state.usageCounters[usedKey] || 0) > 0) throw new Error("该退场伏击角色当前不能免费发动。");
      this.state.usageCounters[usedKey] = 1;
    }
    const automation = automationById.get(role.definitionId);
    if (!automation) throw new Error("该角色缺少自动化元数据。");
    const triggerContext = this.skillTriggerContext(automation.trigger.event, automation.trigger.relation, automation.trigger.targetMainRole, player, responseActivation);
    if (!triggerContext) throw new Error(`当前不满足技能时机：${definition.timing}`);
    const usageKey = automation.usageLimit
      ? automation.usageLimit.scope === "game"
        ? `skill:game:${player.id}:${role.definitionId}`
        : automation.usageLimit.scope === "event"
          ? `skill:event:${triggerContext.id}:${player.id}:${role.definitionId}`
          : `skill:turn:${this.state.turnNumber}:${player.id}:${role.definitionId}`
      : undefined;
    if (usageKey && (this.state.usageCounters[usageKey] || 0) >= automation.usageLimit!.count) throw new Error("该技能已达到当前次数上限。");
    if (responseActivation) {
      const respondingTo = this.state.stack[this.state.stack.length - 1];
      if (isHandResolutionItem(respondingTo)) {
        respondingTo.wasRespondedTo = true;
        respondingTo.responseWindowClosed = true;
      }
    }
    if (role.faceDown) role.faceDown = false;
    if (!fromRetired) this.paySkillCost(player, role, definition.cost, payload, triggerContext);
    const leftFieldForCost = !fromRetired && !player.characterSlots.some((slot) => slot && "instanceId" in slot && slot.instanceId === role.instanceId);
    if (usageKey) this.state.usageCounters[usageKey] = (this.state.usageCounters[usageKey] || 0) + 1;
    const skillCountKey = `skill-actions:${this.state.turnNumber}:${player.id}`;
    this.state.usageCounters[skillCountKey] = (this.state.usageCounters[skillCountKey] || 0) + 1;
    const usedThisTurn = this.state.usageCounters[skillCountKey];
    this.emitEvent("skill_used", {
      sourcePlayerId: player.id,
      characterDefinitionId: role.definitionId,
      amount: usedThisTurn,
      metadata: {
        costType: definition.cost.type,
        costAmount: definition.cost.amount || 0,
        mainRole: definition.mainRole,
        leftFieldForCost,
        virtualCard: /当作|视为|虚拟牌/.test(definition.effectText),
        freeFromRetired: fromRetired,
      },
    });
    this.state.prompt = createPrompt({
      kind: "assisted-skill",
      playerId: player.id,
      title: `${definition.skillName} · 辅助结算`,
      message: definition.effectText,
      options: automation.assistedActions.map((action) => ({ value: action, label: this.assistedActionLabel(action) })),
      context: { characterId: definition.id, characterInstanceId: role.instanceId, allowedActions: automation.assistedActions, resumeResponse: responseActivation, ...(fromRetired ? { retiredAmbushInstanceId: role.instanceId } : {}) },
    });
    this.addLog(`${player.nickname} ${fromRetired ? "从退场区免费" : ""}发动了角色【${definition.name}】的技能【${definition.skillName}】（辅助结算）`, player.id, fromRetired ? { zone: "retired", ownerId: player.id } : { zone: "characterSlot", ownerId: player.id, slotIndex });
  }

  private paySkillCost(
    player: AutoPlayerState,
    role: CardInstance,
    cost: { type?: string; amount?: number; text?: string },
    payload: Record<string, unknown>,
    triggerContext?: { id: string; metadata?: Record<string, string | number | boolean | undefined> },
  ) {
    if (!this.state) return;
    let type = cost.type || "无";
    let amount = Number(cost.amount || 0);
    const bodyModifierIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === player.id && modifier.kind === "body-next-skill-cost-rest-one" && modifier.characterInstanceId === role.instanceId);
    if (bodyModifierIndex >= 0) {
      const [modifier] = this.state.turnModifiers.splice(bodyModifierIndex, 1);
      if (type === "休整") amount = Math.max(modifier.sourceDefinitionId === "char_084_keke_watcher" ? 1 : 0, amount - 1);
      else if (type === "休整自身" && modifier.sourceDefinitionId === "char_084_keke_watcher") {
        type = "休整";
        amount = 1;
      }
    }
    const transModifierIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === player.id && modifier.kind === "trans-next-skill-cost-down");
    if (transModifierIndex >= 0) {
      this.state.turnModifiers.splice(transModifierIndex, 1);
      if (type === "休整") amount = Math.max(0, amount - 1);
      else if (type === "休整自身") {
        type = "休整";
        amount = 1;
      }
    }
    const modifierIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === player.id && modifier.kind === "next-skill-cost-rest-one");
    if (modifierIndex >= 0 && type !== "退场") {
      type = "休整";
      amount = 1;
      this.state.turnModifiers.splice(modifierIndex, 1);
    }
    if (type === "复合" && cost.text?.includes("休整自身/退场自身")) {
      const mode = cleanText(payload.costMode, 20);
      if (mode === "retire") return this.retireCard(player, role, player.id, { kind: "skill-cost", sourcePlayerId: player.id });
      if (mode === "rest") return this.restCard(player, role, true, player.id, true);
      throw new Error("请选择休整自身或退场自身支付费用。");
    }
    if (type === "复合" && cost.text === "同等费用") {
      const matchedType = cleanText(triggerContext?.metadata?.costType, 20);
      const matchedAmount = Math.max(0, Number(triggerContext?.metadata?.costAmount || 0));
      if (matchedType === "退场") return this.retireCard(player, role, player.id, { kind: "skill-cost", sourcePlayerId: player.id });
      if (matchedType === "休整自身") return this.restCard(player, role, true, player.id, true);
      if (matchedType === "休整" && matchedAmount > 0) {
        type = "休整";
        amount = matchedAmount;
      } else throw new Error("当前事件中没有可对应的技能费用。");
    }
    if (type === "休整自身") return this.restCard(player, role, true, player.id, true);
    if (type === "退场") return this.retireCard(player, role, player.id, { kind: "skill-cost", sourcePlayerId: player.id });
    if (type !== "休整" || amount <= 0) return;
    const ids = Array.isArray(payload.costCharacterIds) ? payload.costCharacterIds.map((id) => cleanText(id, 80)) : [];
    if (ids.length !== amount || new Set(ids).size !== ids.length) throw new Error(`请选择 ${amount} 张角色支付休整费用。`);
    const cards = ids.map((id) => {
      const card = player.characterSlots.find((slot) => slot && "instanceId" in slot && slot.instanceId === id);
      if (!card || !("instanceId" in card)) throw new Error("休整费用中包含无效角色。");
      return card;
    });
    const includesSelf = cards.some((card) => card.instanceId === role.instanceId);
    for (const card of cards) this.restCard(player, card, false, player.id, true);
    if (includesSelf) this.drawForRestingSkillSource(player);
  }

  private applyAssistedAction(player: AutoPlayerState, payload: Record<string, unknown>) {
    if (!this.state || this.state.prompt?.kind !== "assisted-skill" || this.state.prompt.playerId !== player.id) throw new Error("当前没有由你处理的辅助技能。");
    const action = cleanText(payload.action, 30);
    const allowed = Array.isArray(this.state.prompt.context?.allowedActions) ? this.state.prompt.context.allowedActions : [];
    if (!allowed.includes(action)) throw new Error("该技能不允许这项辅助操作。");
    const target = playerById(this.state, cleanText(payload.playerId, 20)) || player;
    const amount = Math.min(3, Math.max(1, Math.trunc(Number(payload.amount) || 1)));
    if (action === "draw") {
      const drawn = drawCards(this.state, target, amount, (items) => this.shuffle(items));
      if (drawn > 0) this.emitEvent("cards_drawn", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: drawn, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
    }
    else if (action === "damage") this.applyDamage(target, amount, player.id);
    else if (action === "prevent_damage") {
      const top = this.state.stack[this.state.stack.length - 1];
      if (isHandResolutionItem(top)) {
        top.cancelled = true;
        top.cancelledByPlayerId = player.id;
        top.cancellationReason = "skill";
        this.emitEvent("damage_prevented", { sourcePlayerId: player.id, targetPlayerId: target.id, amount });
      } else {
        const existing = this.state.turnModifiers.find((modifier) => modifier.ownerId === target.id && modifier.kind === "damage-shield");
        if (existing) {
          existing.count += amount;
          existing.expiresAtTurnNumber = Math.max(existing.expiresAtTurnNumber || 0, this.state.turnNumber + 2);
        } else {
          this.state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: target.id, kind: "damage-shield", count: amount, expiresAtTurnNumber: this.state.turnNumber + 2 });
        }
      }
    }
    else if (action === "heal") {
      const recovered = heal(target, amount);
      if (recovered > 0) this.emitEvent("health_recovered", { sourcePlayerId: player.id, targetPlayerId: target.id, amount: recovered });
    }
    else if (action === "deploy") {
      const deployed = deployTopCharacter(target);
      if (deployed) this.recordCharacterDeployment(player.id, target.id, deployed.card.definitionId, deployed.card.instanceId);
    }
    else if (action === "judge") {
      if (!this.state.handDeck.length && this.state.handDiscard.length) {
        this.state.handDeck = this.shuffle(this.state.handDiscard.splice(0).map((card) => ({ ...card, ownerId: undefined })));
      }
      const card = this.state.handDeck.pop();
      if (card) {
        card.ownerId = undefined;
        this.state.handDiscard.push(card);
        this.addLog(`${player.nickname} 的判定牌为${handCardLabel(card)}`, player.id, { zone: "handDiscard" });
        this.emitEvent("judgment_revealed", { sourcePlayerId: player.id, targetPlayerId: player.id, cardDefinitionId: card.definitionId });
        this.emitEvent("judgment_resolved", { sourcePlayerId: player.id, targetPlayerId: player.id, cardDefinitionId: card.definitionId });
      }
    } else if (action === "marker") {
      const label = cleanText(payload.label, 20) || "技能标记";
      const existing = target.markers.find((marker) => marker.kind === "counter" && marker.label === label);
      if (existing && existing.kind === "counter") existing.count = Math.min(99, existing.count + amount);
      else target.markers.push({ id: crypto.randomUUID(), kind: "counter", label, ownerId: target.id, count: amount });
    } else if (action === "move") {
      const slotIndex = Number(payload.slotIndex);
      const operation = cleanText(payload.operation, 20);
      const card = target.characterSlots[slotIndex];
      if (!card || !("instanceId" in card)) throw new Error("请选择有效角色位。");
      if (operation === "retire") this.retireCard(target, card, player.id);
      else this.restCard(target, card, false, player.id);
    } else if (action === "extra_strike") {
      const existing = this.state.turnModifiers.find((modifier) => modifier.ownerId === target.id && modifier.kind === "extra-strike");
      if (existing) existing.count += 1;
      else this.state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: target.id, kind: "extra-strike", count: 1 });
    } else if (action === "inspect") {
      const inspectionKind = cleanText(payload.inspectionKind, 30) || "characterRole";
      if (!["handDeckTop", "opponentHand", "characterRole"].includes(inspectionKind)) throw new Error("观看类型无效。");
      let inspected: CardInstance[] = [];
      if (inspectionKind === "handDeckTop") {
        const card = this.state.handDeck.at(-1);
        if (card) inspected = [card];
      } else if (inspectionKind === "opponentHand") {
        if (target.id === player.id) throw new Error("请选择对手的手牌。");
        inspected = [...target.hand];
      } else {
        const slotIndex = Number(payload.slotIndex);
        const role = target.characterSlots[slotIndex];
        if (role && "instanceId" in role) inspected = [role];
      }
      if (!inspected.length) throw new Error("当前没有可观看的牌。");
      this.state.prompt.selectableCards = inspected;
      this.emitEvent("inspection", { sourcePlayerId: player.id, targetPlayerId: target.id, metadata: { inspectionKind } });
    } else if (action === "manual") {
      // The public log preserves accountability for effects that still need table agreement.
    } else throw new Error("辅助结算操作无效。");
    this.addLog(`${player.nickname} 执行了辅助结算：${action} ${amount}`, player.id, { zone: "resolving" });
  }

  private rematchActions(player: AutoPlayerState): AutoLegalAction[] {
    if (!this.state?.winnerId) return [];
    const request = this.state.rematch;
    if (request) return request.requestedBy === player.id
      ? [{ type: "room:rematchCancel", payload: { requestId: request.id } }]
      : [true, false].map(accept => ({ type: "room:rematchRespond", payload: { requestId: request.id, accept } }));
    if (!this.bothPlayersConnected()) return [];
    return ["same-decks", "change-decks"].map(mode => ({ type: "room:rematchRequest", payload: { mode } }));
  }

  private bothPlayersConnected() {
    const connected = new Set(this.ctx.getWebSockets().flatMap(socket => {
      const attachment = socket.deserializeAttachment() as AutoSocketAttachment | null;
      return attachment && !attachment.isSpectator ? [attachment.playerId] : [];
    }));
    return this.state?.players.length === 2 && this.state.players.every(player => player.controller === "bot" || connected.has(player.id) && !player.disconnectedAt);
  }

  private handleRematch(player: AutoPlayerState, command: string, payload: Record<string, unknown>) {
    const state = this.state!;
    if (!state.started || !state.winnerId) throw new Error("只有本局结束后才能邀请再战。");
    const request = state.rematch;
    if (command === "room:rematchRequest") {
      if (request) throw new Error("已有再战邀请，请先回应或取消。");
      if (!this.bothPlayersConnected()) throw new Error("请等待双方在线后邀请再战。");
      if (payload.mode !== "same-decks" && payload.mode !== "change-decks") throw new Error("再战方式无效。");
      state.rematch = { id: crypto.randomUUID(), requestedBy: player.id, mode: payload.mode };
      this.addLog(`${player.nickname}邀请${payload.mode === "same-decks" ? "沿用预组再战" : "返回准备室换组"}`, player.id);
      const bot = state.players.find(item => item.controller === "bot");
      if (bot) this.handleRematch(bot, "room:rematchRespond", { requestId: state.rematch.id, accept: true });
      return;
    }
    if (!request || request.id !== payload.requestId) throw new Error("这份再战邀请已失效。");
    if (command === "room:rematchCancel") {
      if (request.requestedBy !== player.id) throw new Error("只能取消自己发出的邀请。");
      state.rematch = undefined; return;
    }
    if (command !== "room:rematchRespond" || request.requestedBy === player.id || typeof payload.accept !== "boolean") throw new Error("请由对手回应再战邀请。");
    if (!payload.accept) { state.rematch = undefined; this.addLog(`${player.nickname}暂不再战`, player.id); return; }
    if (!this.bothPlayersConnected()) throw new Error("对手暂离，请等待重连后再战。");
    const mode = request.mode;
    this.resetMatch(mode);
  }

  private resetMatch(mode: "same-decks" | "change-decks") {
    const state = this.state!;
    // Rebuild match state, retaining only room identity, seats, connectivity and command deduplication.
    this.state = {
      stateVersion: state.stateVersion, mode: "auto", roomCode: state.roomCode,
      createdAt: state.createdAt, lastActivityAt: state.lastActivityAt,
      started: false,
      ...(state.bot ? { bot: { mode: state.bot.mode, matchId: crypto.randomUUID(), requests: 0, status: "idle" as const } } : {}),
      players: state.players.map(previous => ({ ...this.newPlayer(previous.id, previous.token, previous.nickname, previous.deckId || "", previous.customDeck),
        ...(previous.disconnectedAt ? { disconnectedAt: previous.disconnectedAt } : {}), controller: previous.controller, ready: previous.controller === "bot" || mode === "same-decks" })),
      spectators: state.spectators, handDeck: [], handDiscard: [], handBanished: [], resolving: [],
      turnNumber: 0, phase: "preparation", stack: [], consecutivePasses: 0, usageCounters: {}, turnModifiers: [],
      deployedThisPhase: 0, recentEvents: [], pendingBodyTriggers: [], pendingJudgments: [], pendingDamages: [],
      revision: state.revision, logs: [], processedActionIds: state.processedActionIds,
    };
    if (mode === "same-decks") this.startGame();
    else this.addLog("双方同意返回准备室，可更换预组后重新准备。", undefined, { zone: "lobby" });
  }

  private lessonOutcome(): "cleared" | "failed" | undefined {
    const state = this.state!;
    if (state.lesson === "duel" && state.winnerId) return state.winnerId === "p1" ? "cleared" : "failed";
    if (state.practice === "defense-result") return state.players[0].health === state.players[0].maxHealth ? "cleared" : "failed";
    if (state.practice === "attack-result" || state.practice === "drill-result") return "cleared";
  }

  private startLesson(id: LessonId) {
    if (id === "duel") {
      const [human, bot] = this.state!.players;
      human.deckId = practiceDecks.attack;
      bot.deckId = practiceDecks.defense;
      this.resetMatch("same-decks");
    } else this.startPractice(false, id);
    this.state!.lesson = id;
  }

  private startPractice(defending: boolean, lesson?: LessonId) {
    const [human, computer] = this.state!.players;
    human.deckId = practiceDecks.attack;
    computer.deckId = practiceDecks.defense;
    this.resetMatch("same-decks");
    const state = this.state!;
    const [attacker, defender] = defending ? [state.players[1], state.players[0]] : state.players;
    state.firstPlayerId = state.currentPlayerId = attacker.id;
    state.phase = "play";
    state.logs = [];
    for (const player of state.players) {
      state.handDeck.push(...player.hand.splice(0));
      for (const slot of player.characterSlots) {
        if (slot && "instanceId" in slot) player.characterDeck.push(slot);
      }
      player.characterSlots = [null, null, null, null];
    }
    const deal = (player: AutoPlayerState, definitionId: string) => {
      const index = state.handDeck.findIndex(card => card.definitionId === definitionId);
      if (index < 0) throw new Error("找不到练习手牌。");
      const [card] = state.handDeck.splice(index, 1);
      card.ownerId = player.id;
      player.hand.push(card);
      return card;
    };
    if (lesson && lesson !== "duel") {
      state.lessonIndex = 0;
      state.practice = "card-drill";
      if (lesson === "turn") {
        attacker.health = 3;
        for (const id of [practiceCards.role, "char_008_baizi_hitman"]) {
          const index = attacker.characterDeck.findIndex(card => card.definitionId === id);
          attacker.characterDeck.push(...attacker.characterDeck.splice(index, 1));
        }
        deal(attacker, HAND_IDS.aid);
        deal(attacker, HAND_IDS.strike);
        for (let i = 0; i < 5; i++) deal(attacker, HAND_IDS.dodge);
        for (let i = 0; i < 3; i++) {
          const index = state.handDeck.findIndex(card => card.definitionId === HAND_IDS.strike);
          state.handDeck.push(...state.handDeck.splice(index, 1));
        }
        state.currentPlayerId = state.firstPlayerId = defender.id;
        this.playHand(defender, { instanceId: deal(defender, HAND_IDS.strike).instanceId }, false);
      } else if (lesson === "actions") {
        deal(attacker, HAND_IDS.draw);
        deal(attacker, HAND_IDS.deploy);
      } else if (lesson === "roles") {
        for (const [slot, id] of [practiceCards.role, "char_006_weixiaokele_ninja"].entries()) {
          const index = attacker.characterDeck.findIndex(card => card.definitionId === id);
          const [role] = attacker.characterDeck.splice(index, 1);
          role.faceDown = false;
          attacker.characterSlots[slot] = role;
        }
        deal(attacker, HAND_IDS.strike);
      } else {
        attacker.bodyState.progress = attacker.bodyState.progressMax - 1;
        for (let i = 0; i < 3; i++) deal(attacker, HAND_IDS.strike);
      }
      return;
    }
    const strike = deal(attacker, HAND_IDS.strike);
    if (defending) {
      // Only the initiative changes. The defensive deck has no lobbyist.
      state.practice = "defend";
      deal(defender, HAND_IDS.dodge);
      this.playHand(attacker, { instanceId: strike.instanceId }, false);
      return;
    }
    state.practice = "strengthen";
    for (const [slot, id] of [practiceCards.role, "char_001_keke_assassin"].entries()) {
      const index = attacker.characterDeck.findIndex(card => card.definitionId === id);
      if (index < 0) throw new Error("找不到练习角色。");
      const [role] = attacker.characterDeck.splice(index, 1);
      role.faceDown = false;
      attacker.characterSlots[slot] = role;
    }
  }

  private performDrill(player: AutoPlayerState, message: AutoClientMessage) {
    const state = this.state!;
    const drill = lessonDrill(state.lesson, state.lessonIndex);
    const payload = message.payload || {};
    if (!drill || player.id !== "p1" || message.type !== drill.type) throw new Error("请完成当前教学步骤。");
    if (drill.card) {
      const source = [...player.hand, ...player.characterSlots].find(card => card && "instanceId" in card && card.instanceId === payload.instanceId);
      if (!source || !("definitionId" in source) || source.definitionId !== drill.card) throw new Error("请选择本步提示的牌。");
    }
    if (state.lesson === "roles" && state.lessonIndex === 0 && (!Array.isArray(payload.costCharacterIds) || !payload.costCharacterIds.includes(payload.instanceId))) {
      throw new Error("这一步请休整说客自身，留住忍者响应出刀。");
    }
    this.applyBattleAction(player, message);
    if (["hand:play", "response:play", "skill:activate"].includes(message.type) && !(state.lesson === "roles" && message.type === "hand:play")) {
      this.finishPracticeResponse();
    }
    if (state.lesson === "turn" && state.lessonIndex === 0) {
      const opponent = state.players[1];
      while (state.currentPlayerId === opponent.id) {
        this.applyBattleAction(opponent, { ...message, type: "phase:advance", payload: {} });
      }
    }
    state.lessonIndex = (state.lessonIndex ?? 0) + 1;
    if (!lessonDrill(state.lesson, state.lessonIndex)) state.practice = "drill-result";
  }

  private practiceAction(human: AutoPlayerState, type: string, payload: Record<string, unknown>) {
    const state = this.state!;
    const card = human.hand.find(item => item.instanceId === payload.instanceId);
    const role = human.characterSlots[0];
    if (state.practice === "strengthen" && type === "skill:activate" && role && "instanceId" in role && role.instanceId === payload.instanceId) {
      this.activateAssistedSkill(human, payload);
      state.practice = "strike";
    } else if (state.practice === "strike" && type === "hand:play" && card?.definitionId === HAND_IDS.strike) {
      this.playHand(human, payload, false);
      this.finishPracticeResponse();
      state.practice = "attack-result";
    } else if (state.practice === "defend") {
      if (type === "response:play" && card?.definitionId === HAND_IDS.dodge) this.playHand(human, payload, true);
      else if (type === "response:pass") this.passResponse(human);
      else if (type === "choice:submit" && payload.value === "pass") this.submitChoice(human, payload);
      else throw new Error("请选择手中的【闪避】或放弃响应。");
      this.finishPracticeResponse();
      state.practice = "defense-result";
    } else if (type === "practice:choose" && state.practice === "attack-result" && payload.choice === "switch") {
      this.startPractice(true);
    } else if (type === "practice:choose" && state.practice === "defense-result" && payload.choice === "retry") {
      this.startPractice(true);
    } else if (type === "practice:choose" && state.practice === "defense-result" && payload.choice === "free") {
      this.resetMatch("same-decks");
    } else throw new Error("请按练习提示操作场上的牌。");
  }

  private finishPracticeResponse() {
    const state = this.state!;
    // The scripted opponent passes. Once the learner has decided, close the remaining response windows.
    for (let i = 0; i < 8 && state.prompt?.kind === "response"; i++) {
      this.passResponse(playerById(state, state.prompt.playerId)!);
    }
    if (state.stack.length || state.prompt) throw new Error("练习尚有待处理的结算。");
  }

  private startGame() {
    if (!this.state) return;
    this.state.handDeck = this.shuffle(handCards.flatMap((definition) => definition.cards.map((entry) => ({
      instanceId: crypto.randomUUID(),
      definitionId: definition.id,
      kind: "hand" as const,
      suit: "suit" in entry ? entry.suit : undefined,
      rank: "rank" in entry ? entry.rank : undefined,
      joker: "joker" in entry ? entry.joker as "small" | "big" : undefined,
    }))));
    this.state.handDiscard = [];
    this.state.handBanished = [];
    this.state.resolving = [];
    this.state.stack = [];
    this.state.prompt = undefined;
    this.state.recentEvents = [];
    this.state.pendingBodyTriggers = [];
    this.state.pendingJudgments = [];
    this.state.pendingDamages = [];
    this.state.usageCounters = {};
    this.state.turnModifiers = [];
    for (const player of this.state.players) {
      const loadout = this.loadout(player);
      if (!loadout) throw new Error("牌组数据不存在。");
      const body = bodyById.get(loadout.bodyId);
      player.maxHealth = body?.hp || 7;
      player.health = player.maxHealth;
      player.body = { instanceId: crypto.randomUUID(), definitionId: loadout.bodyId, kind: "body", ownerId: player.id };
      player.bodyState = this.newBodyState(loadout.bodyId);
      player.hand = [];
      player.characterDeck = this.shuffle(loadout.characterIds.map((definitionId) => ({ instanceId: crypto.randomUUID(), definitionId, kind: "character" as const, ownerId: player.id })));
      player.characterSlots = [null, null, null, null];
      player.markers = [];
      player.retired = [];
      player.banished = [];
      drawCards(this.state, player, 5, (items) => this.shuffle(items));
      deployTopCharacter(player);
      deployTopCharacter(player);
    }
    const first = this.state.players[this.randomIndex(2)];
    this.state.started = true;
    this.state.startedAt = Date.now();
    this.state.firstPlayerId = first.id;
    this.state.currentPlayerId = first.id;
    this.state.turnNumber = 1;
    this.state.phase = "preparation";
    this.addLog(`自动对战开始，${first.nickname} 为先手`, undefined, { zone: "turn" });
  }

  private discardSelectedHand(target: AutoPlayerState, instanceIds: string[], actorId?: string) {
    if (!this.state || new Set(instanceIds).size !== instanceIds.length) throw new Error("弃牌选择无效。");
    const cards = instanceIds.map((instanceId) => {
      const card = target.hand.find((candidate) => candidate.instanceId === instanceId);
      if (!card) throw new Error("弃牌选择中包含无效手牌。");
      if (actorId && actorId !== target.id && this.state?.turnModifiers.some((modifier) => modifier.kind === "defense-protected-hand"
        && modifier.ownerId === target.id && modifier.targetCardInstanceId === card.instanceId)) throw new Error("该手牌已被保护。");
      return card;
    });
    for (const card of cards) {
      target.hand.splice(target.hand.findIndex((candidate) => candidate.instanceId === card.instanceId), 1);
      card.ownerId = undefined;
      this.state.handDiscard.push(card);
    }
    if (cards.length) {
      this.emitEvent("hand_discarded", {
        sourcePlayerId: actorId, targetPlayerId: target.id, amount: cards.length,
        metadata: { cardInstanceIds: cards.map((card) => card.instanceId).join(",") },
      });
      this.addLog(`${target.nickname}弃置了 ${cards.length} 张手牌`, actorId, { zone: "handDiscard" });
    }
    return cards;
  }

  private shuffleRetiredCharacter(player: AutoPlayerState, instanceId: string) {
    const index = player.retired.findIndex((card) => card.instanceId === instanceId);
    if (index < 0) return false;
    const [card] = player.retired.splice(index, 1);
    card.faceDown = undefined;
    player.characterDeck = this.shuffle([...player.characterDeck, card]);
    this.addLog(`${player.nickname}将【${characterById.get(card.definitionId)?.name || card.definitionId}】洗回角色牌堆`, player.id, { zone: "retired", ownerId: player.id });
    return true;
  }

  private banishOpponentCharacterUntilNextPreparation(source: AutoPlayerState, slotIndex: number) {
    if (!this.state) throw new Error("房间状态不存在。");
    const target = opponentOf(this.state, source.id);
    const card = target?.characterSlots[slotIndex];
    if (!target || !card || !("instanceId" in card)) throw new Error("目标角色已不在角色区。");
    if (this.state.turnModifiers.some((modifier) => modifier.kind === "trans-revived-character"
      && modifier.ownerId === target.id && modifier.characterInstanceId === card.instanceId)) {
      this.retireCard(target, card, source.id);
      this.addLog(`【${characterById.get(card.definitionId)?.name || card.definitionId}】因【亡魂附身】改为退场`, source.id, { zone: "retired", ownerId: target.id });
      return card;
    }
    const markerId = crypto.randomUUID();
    target.characterSlots[slotIndex] = { id: markerId, label: "暂离", ownerId: target.id };
    target.banished.push(card);
    this.state.turnModifiers.push({
      id: crypto.randomUUID(),
      ownerId: source.id,
      kind: "aggro-return-character",
      count: 1,
      targetPlayerId: target.id,
      targetCharacterInstanceId: card.instanceId,
      targetSlotIndex: slotIndex,
      markerId,
      storedFaceDown: card.faceDown,
      expiresAtTurnNumber: this.state.turnNumber + 2,
      sourceDefinitionId: AGGRO_CHARACTER_IDS.pelican,
    });
    this.emitEvent("character_banished", { sourcePlayerId: source.id, targetPlayerId: target.id, characterDefinitionId: card.definitionId });
    this.addLog(`${source.nickname}将对手角色【${characterById.get(card.definitionId)?.name || card.definitionId}】暂时移出游戏`, source.id, { zone: "banished", ownerId: target.id });
    return card;
  }

  private lockOpponentCharacterReveal(source: AutoPlayerState, slotIndex: number) {
    if (!this.state) return;
    const target = opponentOf(this.state, source.id);
    const card = target?.characterSlots[slotIndex];
    if (!target || !card || !("instanceId" in card) || !card.faceDown) throw new Error("只能封锁暗置角色。");
    this.state.turnModifiers.push({
      id: crypto.randomUUID(), ownerId: source.id, kind: "aggro-reveal-lock", count: 1,
      targetPlayerId: target.id, targetCharacterInstanceId: card.instanceId,
      expiresAtTurnNumber: this.state.turnNumber + 1, sourceDefinitionId: AGGRO_CHARACTER_IDS.baiziNinja,
    });
    this.addLog(`${source.nickname}令对手角色位 ${slotIndex + 1} 本回合不能明置`, source.id, { zone: "characterSlot", ownerId: target.id, slotIndex });
  }

  private placeOpponentBomb(source: AutoPlayerState, slotIndex: number) {
    if (!this.state) return;
    const target = opponentOf(this.state, source.id);
    if (!target || target.characterSlots[slotIndex] !== null) throw new Error("只能在空角色位放置炸弹。");
    const markerId = crypto.randomUUID();
    target.characterSlots[slotIndex] = { id: markerId, label: "炸弹", ownerId: target.id };
    this.state.turnModifiers.push({
      id: crypto.randomUUID(), ownerId: source.id, kind: "aggro-bomb", count: 1,
      targetPlayerId: target.id, targetSlotIndex: slotIndex, markerId,
      expiresAtTurnNumber: this.state.turnNumber + 2, sourceDefinitionId: AGGRO_CHARACTER_IDS.weixiaokeleBomber,
    });
    this.addLog(`${source.nickname}在对手角色位 ${slotIndex + 1} 放置了「炸弹」`, source.id, { zone: "characterSlot", ownerId: target.id, slotIndex });
  }

  private copyOpponentCharacterSkill(source: AutoPlayerState, morphling: CardInstance, slotIndex: number) {
    if (!this.state) return;
    const target = opponentOf(this.state, source.id);
    const card = target?.characterSlots[slotIndex];
    if (!target || !card || !("instanceId" in card) || card.faceDown !== false) throw new Error("只能复制对手已明置角色的技能。");
    if (!characterSkillForId(card.definitionId)) throw new Error("该角色技能尚未实现，不能复制。");
    this.state.turnModifiers = this.state.turnModifiers.filter((modifier) => modifier.kind !== "aggro-copy-character-skill" || modifier.characterInstanceId !== morphling.instanceId);
    this.state.turnModifiers.push({
      id: crypto.randomUUID(), ownerId: source.id, kind: "aggro-copy-character-skill", count: 1,
      characterInstanceId: morphling.instanceId, copiedDefinitionId: card.definitionId,
      expiresAtTurnNumber: this.state.turnNumber + 1, sourceDefinitionId: morphling.definitionId,
    });
    this.addLog(`${source.nickname}令【变形鸭-微笑尅乐】获得【${characterById.get(card.definitionId)?.name || card.definitionId}】的技能`, source.id, { zone: "characterSlot", ownerId: source.id });
  }

  private attachStrikeModifiers(source: AutoPlayerState, item: HandResolutionItem) {
    if (!this.state) return;
    const damageModifiers = this.state.turnModifiers.filter((modifier) => modifier.ownerId === source.id && modifier.kind === "aggro-next-strike-damage");
    if (damageModifiers.length) {
      const modifierIds = new Set(damageModifiers.map((modifier) => modifier.id));
      const amount = damageModifiers.reduce((total, modifier) => total + modifier.count, 0);
      this.state.turnModifiers = this.state.turnModifiers.filter((modifier) => !modifierIds.has(modifier.id));
      item.damageBonus = Number(item.damageBonus || 0) + amount;
      this.addLog(`${source.nickname}强化了本次【出刀】，伤害+${amount}`, source.id, { zone: "resolving" });
    }
    if (bodyId(source) === "body_antimagic_001" && source.bodyState.antiMagicMark) {
      source.bodyState.antiMagicMark = false;
      item.damageBonus = Number(item.damageBonus || 0) + 1;
      this.emitEvent("antimagic_strike", { sourcePlayerId: source.id, targetPlayerId: item.targetPlayerId, cardDefinitionId: HAND_IDS.strike });
      this.addLog(`${source.nickname}消耗【反魔】强化了本次【出刀】，伤害+1`, source.id, { zone: "body", ownerId: source.id });
    }
    const antimagicModifier = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === source.id && modifier.kind === "antimagic-next-strike");
    if (antimagicModifier >= 0) {
      this.state.turnModifiers.splice(antimagicModifier, 1);
      item.damageBonus = Number(item.damageBonus || 0) + 1;
      item.antimagicSkillLock = true;
    }
    const undodgeableIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === source.id && modifier.kind === "mizai-next-strike-undodgeable");
    if (undodgeableIndex >= 0) {
      this.state.turnModifiers.splice(undodgeableIndex, 1);
      item.cannotDodge = true;
      this.addLog(`${source.nickname}的本次【出刀】不可被【闪避】响应`, source.id, { zone: "resolving" });
    }
    const dodgeDrawIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === source.id && modifier.kind === "blood-next-strike-dodge-draw");
    if (dodgeDrawIndex >= 0) {
      this.state.turnModifiers.splice(dodgeDrawIndex, 1);
      item.drawSourceOnDodge = true;
    }
    if (this.state.turnModifiers.some((modifier) => modifier.ownerId === source.id && modifier.kind === "blood-strike-heal-strong")) {
      item.healSourceOnDamageAtLeast = 2;
    }
    const conditionalIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === source.id && modifier.kind === "blood-next-strike-heal-conditional");
    if (conditionalIndex >= 0) {
      const [modifier] = this.state.turnModifiers.splice(conditionalIndex, 1);
      item.desertButcherEnhanced = modifier.sourceDefinitionId === "char_052_fengyaojing_desert-butcher";
      item.healSourceIfHealthNotHigher = modifier.count === 1;
      item.healSourceOnAnyDamage = modifier.count === 2;
    }
    const nextOrdinal = Number(this.state.usageCounters[`turn:${this.state.turnNumber}:${source.id}:strike`] || 0) + 1;
    const huntIndex = this.state.turnModifiers.findIndex((m) => m.kind === "extra-hunt-strike" && m.ownerId === source.id && nextOrdinal >= Number(m.targetSlotIndex));
    if (huntIndex >= 0) { this.state.turnModifiers.splice(huntIndex, 1); item.huntRestOnDamage = true; }
  }

  private resolveBloodStrikeAfterDamage(sourcePlayerId: string, applied: number, flags: Partial<HandResolutionItem>) {
    if (!this.state || applied <= 0) return;
    const source = playerById(this.state, sourcePlayerId);
    const target = source ? opponentOf(this.state, source.id) : undefined;
    if (!source) return;
    const shouldHeal = (Number(flags.healSourceOnDamageAtLeast || 0) > 0 && applied >= Number(flags.healSourceOnDamageAtLeast))
      || flags.healSourceOnAnyDamage === true
      || (flags.healSourceIfHealthNotHigher === true && Boolean(target && source.health <= target.health));
    if (!shouldHeal) return;
    const recovered = heal(source, 1);
    if (recovered) {
      this.emitEvent("health_recovered", { sourcePlayerId: source.id, targetPlayerId: source.id, amount: recovered });
      this.addLog(`${source.nickname}因角色技能回复1点体力`, source.id, { zone: "player", ownerId: source.id });
    }
  }

  private resolveMizaiPrediction(
    sourcePlayerId: string,
    cardInstanceId: string,
    causedDamage: boolean,
    effectiveDefinitionId: string,
    wasRespondedTo: boolean,
  ) {
    if (!this.state || !cardInstanceId) return false;
    const index = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "mizai-prediction"
      && modifier.ownerId === sourcePlayerId
      && modifier.targetCardInstanceId === cardInstanceId);
    if (index < 0) return false;
    const [modifier] = this.state.turnModifiers.splice(index, 1);
    const owner = playerById(this.state, sourcePlayerId);
    if (!owner) return false;
    if (modifier.predictedDamage !== causedDamage) {
      this.addLog(`${owner.nickname}的【预言成真】未命中`, owner.id, { zone: "player", ownerId: owner.id });
      return false;
    }
    const role = modifier.characterInstanceId ? this.findCharacterInstance(owner, modifier.characterInstanceId) : undefined;
    const opponent = opponentOf(this.state, owner.id);
    if (!role || !opponent) return false;
    this.addLog(`${owner.nickname}的【预言成真】命中`, owner.id, { zone: "player", ownerId: owner.id });
    this.state.prompt = createPrompt({
      kind: "character-skill",
      playerId: owner.id,
      title: "预言成真",
      message: "预言命中。观看对手所有手牌，然后摸1张牌。",
      selectableCards: opponent.hand,
      options: [{ value: "done", label: "完成观看并摸1张" }],
      context: {
        continuation: {
          handlerId: MIZAI_CHARACTER_IDS.seer,
          sourceDefinitionId: role.definitionId,
          sourceInstanceId: role.instanceId,
          step: "seer-inspect",
          data: {
            ...(wasRespondedTo ? {
              postPredictionRecall: {
                sourcePlayerId,
                cardInstanceId,
                effectiveDefinitionId,
              },
            } : {}),
          },
        } satisfies SkillContinuation,
      },
    });
    return true;
  }

  private openRecallForResolved(sourcePlayerId: string, targetCardId: string, effectiveDefinitionId: string) {
    if (!this.state) return false;
    const source = playerById(this.state, sourcePlayerId);
    const recall = source?.hand.find((card) => card.definitionId === HAND_IDS.recall);
    if (!source || !recall || handIsLocked(this.state, source.id, HAND_IDS.recall)) return false;
    this.state.prompt = createPrompt({
      kind: "recall",
      playerId: source.id,
      title: "撤回",
      message: `是否使用【撤回】取回【${handName(effectiveDefinitionId)}】？`,
      cardInstanceIds: [recall.instanceId],
      options: [{ value: "pass", label: "不撤回" }],
      context: { targetCardId, targetDefinitionId: effectiveDefinitionId },
    });
    return true;
  }

  private useOpponentBasic(source: AutoPlayerState, instanceId: string, definitionId: string) {
    if (!this.state || ![HAND_IDS.strike, HAND_IDS.dodge, HAND_IDS.aid].includes(definitionId as never)) {
      throw new Error("审判声明的基础牌无效。");
    }
    const opponent = opponentOf(this.state, source.id);
    if (handIsLocked(this.state, source.id, definitionId)) throw new Error("该牌名本回合已被封锁。");
    const cardIndex = opponent?.hand.findIndex((card) => card.instanceId === instanceId && card.definitionId === definitionId) ?? -1;
    if (!opponent || cardIndex < 0) throw new Error("对手已无法交出声明的基础牌。");

    if (definitionId === HAND_IDS.strike && !canUseInPlay({ ...this.state, prompt: undefined } as AutoRoomState, source, definitionId)) {
      throw new Error("当前不能再使用【出刀】。");
    }
    if (definitionId === HAND_IDS.dodge) {
      const target = [...this.state.stack].reverse().find((item) => isHandResolutionItem(item)
        && effectiveDefinition(item) === HAND_IDS.strike
        && item.targetPlayerId === source.id);
      if (!target || !isHandResolutionItem(target) || target.cancelled || target.cannotDodge) throw new Error("当前没有可用【闪避】响应的【出刀】。");
      const [card] = opponent.hand.splice(cardIndex, 1);
      this.emitEvent("hand_lost", { sourcePlayerId: source.id, targetPlayerId: opponent.id, amount: 1 });
      card.ownerId = undefined;
      this.state.handDiscard.push(card);
      resolveVirtualDodge(target, source.id, this.counterDodgeWithFalcon(target));
      this.emitEvent("card_responded", {
        sourcePlayerId: source.id,
        targetPlayerId: target.sourcePlayerId,
        cardDefinitionId: HAND_IDS.dodge,
        metadata: { targetCardDefinitionId: HAND_IDS.strike },
      });
      this.addLog(`${opponent.nickname}交出【闪避】，视为由${source.nickname}打出`, source.id, { zone: "handDiscard" });
      return;
    }

    const [card] = opponent.hand.splice(cardIndex, 1);
    this.emitEvent("hand_lost", { sourcePlayerId: source.id, targetPlayerId: opponent.id, amount: 1 });
    if (definitionId === HAND_IDS.aid) {
      card.ownerId = undefined;
      this.state.handDiscard.push(card);
      const recovered = heal(source, 1);
      if (recovered) this.emitEvent("health_recovered", { sourcePlayerId: source.id, targetPlayerId: source.id, amount: recovered });
      this.addLog(`${opponent.nickname}交出【急救】，视为由${source.nickname}使用并回复 ${recovered} 点体力`, source.id, { zone: "handDiscard" });
      return;
    }

    card.ownerId = source.id;
    this.state.resolving.push(card);
    const target = opponentOf(this.state, source.id);
    const item: HandResolutionItem = {
      kind: "hand",
      id: crypto.randomUUID(),
      sourcePlayerId: source.id,
      card,
      definitionId: HAND_IDS.strike,
      targetPlayerId: target?.id,
    };
    this.attachStrikeModifiers(source, item);
    this.state.stack.push(item);
    const key = `turn:${this.state.turnNumber}:${source.id}:strike`;
    this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + 1;
    this.emitEvent("card_used", {
      sourcePlayerId: source.id,
      targetPlayerId: target?.id,
      cardDefinitionId: HAND_IDS.strike,
      metadata: { actionCard: false },
    });
    this.addLog(`${opponent.nickname}交出【出刀】，视为由${source.nickname}使用`, source.id, { zone: "resolving" });
  }

  private useVirtualStrike(source: AutoPlayerState, instanceId: string, damageAmount?: number, restTargetSlotOnDamage?: number) {
    if (!this.state) return;
    if (handIsLocked(this.state, source.id, HAND_IDS.strike)) throw new Error("【出刀】本回合已被封锁。");
    const index = source.hand.findIndex((card) => card.instanceId === instanceId);
    const target = opponentOf(this.state, source.id);
    if (index < 0 || !target) throw new Error("用于视为【出刀】的手牌已无效。");
    const [card] = source.hand.splice(index, 1);
    this.state.resolving.push(card);
    const item: HandResolutionItem = {
      kind: "hand", id: crypto.randomUUID(), sourcePlayerId: source.id, card,
      definitionId: HAND_IDS.strike, targetPlayerId: target.id,
      ...(damageAmount && damageAmount > 1 ? { damageBonus: damageAmount - 1 } : {}),
      ...(Number.isInteger(restTargetSlotOnDamage) ? { restTargetSlotOnDamage } : {}),
    };
    this.attachStrikeModifiers(source, item);
    this.state.stack.push(item);
    this.emitEvent("card_used", {
      sourcePlayerId: source.id, targetPlayerId: target.id, cardDefinitionId: HAND_IDS.strike,
      metadata: { actionCard: false, virtual: true, cardInstanceId: card.instanceId },
    });
    this.addLog(`${source.nickname}视为使用了1张【出刀】`, source.id, { zone: "resolving" });
    this.openInitialResponseFlow(item);
  }

  private useVirtualBasic(source: AutoPlayerState, definitionId: string, damageAmount?: number, restTargetSlotOnDamage?: number, requiredDodges?: number) {
    if (!this.state || ![HAND_IDS.strike, HAND_IDS.aid].includes(definitionId as never)) throw new Error("当前无法视为使用该基础牌。");
    if (handIsLocked(this.state, source.id, definitionId)) throw new Error("该牌名本回合已被封锁。");
    if (definitionId === HAND_IDS.aid) {
      const recovered = heal(source, 1);
      if (recovered) this.emitEvent("health_recovered", { sourcePlayerId: source.id, targetPlayerId: source.id, amount: recovered });
      return;
    }
    const target = opponentOf(this.state, source.id);
    if (!target) return;
    const card: CardInstance = { instanceId: crypto.randomUUID(), definitionId, kind: "hand", ownerId: source.id };
    this.state.resolving.push(card);
    const item: HandResolutionItem = {
      kind: "hand", id: crypto.randomUUID(), sourcePlayerId: source.id, targetPlayerId: target.id,
      card, definitionId, virtual: true, requiredDodges,
      ...(damageAmount && damageAmount > 1 ? { damageBonus: damageAmount - 1 } : {}),
      ...(Number.isInteger(restTargetSlotOnDamage) ? { restTargetSlotOnDamage } : {}),
    };
    this.attachStrikeModifiers(source, item);
    this.state.stack.push(item);
    this.emitEvent("card_used", { sourcePlayerId: source.id, targetPlayerId: target.id, cardDefinitionId: definitionId, metadata: { virtual: true } });
    this.addLog(`${source.nickname}视为使用了1张【${handName(definitionId)}】`, source.id, { zone: "resolving" });
    this.openInitialResponseFlow(item);
  }

  private applyDamage(
    target: AutoPlayerState,
    amount: number,
    sourceId?: string,
    cardDefinitionId?: string,
    options: { cause?: AutoEventCause; skipReplacement?: boolean; skipTargetSkills?: boolean; skipMarkers?: boolean; skipRider?: boolean; deferred?: boolean; continuation?: Record<string, unknown> } = {},
  ): number | undefined {
    if (!this.state) return 0;
    const source = sourceId ? playerById(this.state, sourceId) : undefined;
    if (!options.skipReplacement && source && amount > 0) {
      const bonuses = this.state.turnModifiers.filter((m) => m.kind === "extra-next-damage" && m.ownerId === source.id);
      amount += bonuses.reduce((n, m) => n + m.count, 0);
      if (options.continuation?.kind === "hand-strike" && options.continuation.damageBonus === undefined)
        options.continuation.damageBonus = Math.max(0, amount - 1);
      this.state.turnModifiers = this.state.turnModifiers.filter((m) => !bonuses.includes(m));
    }
    if (!options.skipReplacement && source && source.id !== target.id) {
      const hitmen = source.characterSlots.flatMap((slot) => slot && "instanceId" in slot
        && (slot.definitionId === AGGRO_CHARACTER_IDS.weixiaokeleHitman
          || this.copiedCharacterDefinitionId(source, slot) === AGGRO_CHARACTER_IDS.weixiaokeleHitman) ? [slot] : []);
      const targets = target.characterSlots.flatMap((slot, slotIndex) => slot && "instanceId" in slot ? [{ slot, slotIndex }] : []);
      if (hitmen.length && targets.length) {
        this.state.prompt = createPrompt({
          kind: "damage-before",
          playerId: source.id,
          title: "伤害替换",
          message: "是否发动【专业处理】，将此次伤害改为休整对手1张角色？",
          options: [
            ...hitmen.flatMap((hitman) => targets.map(({ slot, slotIndex }) => ({
              value: `replace:${hitman.instanceId}:${slotIndex}`,
              label: slot.faceDown
                ? `发动专业杀手，休整对手角色位 ${slotIndex + 1}`
                : `发动专业杀手，休整【${characterById.get(slot.definitionId)?.name || `角色位 ${slotIndex + 1}`}】`,
            }))),
            { value: "pass", label: "不发动，正常造成伤害" },
          ],
          context: {
            pendingDamage: {
              targetPlayerId: target.id,
              sourcePlayerId: source.id,
              amount,
              cardDefinitionId,
              continuation: options.continuation,
              cause: options.cause,
            },
          },
        });
        return undefined;
      }
    }
    if (!options.skipRider && amount > 0 && this.openKgyDefenseWindow(target, amount, sourceId, cardDefinitionId, options)) return undefined;
    if (!options.skipMarkers && !options.skipTargetSkills && amount > 0) {
      const vines = this.state.turnModifiers.filter((m) => m.kind === "extra-vine" && m.ownerId === target.id);
      if (vines.length) {
        this.state.prompt = createPrompt({ kind: "marker-effect", playerId: target.id, title: "藤蔓护甲", message: `是否移去1枚藤蔓令此次${amount}点伤害-1？`,
          options: [{ value: "vine", label: "移去1枚藤蔓" }, { value: "pass", label: "不使用藤蔓" }],
          context: { action: "vine", markerModifierId: vines[0].id, damage: { targetId: target.id, amount, sourceId, cardDefinitionId, options } } });
        return undefined;
      }
    }
    if (!options.skipTargetSkills && amount > 0) {
      const event = this.emitEvent("damage_before", {
        sourcePlayerId: sourceId,
        targetPlayerId: target.id,
        cardDefinitionId,
        amount,
      });
      if (this.damageBeforeSkillCandidates(target, event).length) {
        this.state.pendingDamages.push({
          id: crypto.randomUUID(),
          eventId: event.id,
          targetPlayerId: target.id,
          sourcePlayerId: sourceId,
          amount,
          cardDefinitionId,
          continuation: options.continuation,
          cause: options.cause,
        });
        this.openNextSkillTrigger();
        return undefined;
      }
      this.state.recentEvents = this.state.recentEvents.filter((candidate) => candidate.id !== event.id);
    }
    let finalAmount = amount;
    const shieldIndex = this.state.turnModifiers.findIndex((modifier) => modifier.ownerId === target.id && modifier.kind === "damage-shield" && modifier.count > 0);
    if (shieldIndex >= 0 && finalAmount > 0) {
      const shield = this.state.turnModifiers[shieldIndex];
      finalAmount = Math.max(0, finalAmount - 1);
      shield.count -= 1;
      if (shield.count <= 0) this.state.turnModifiers.splice(shieldIndex, 1);
      this.emitEvent("damage_prevented", { sourcePlayerId: target.id, targetPlayerId: target.id, amount: 1 });
      this.addLog(`${target.nickname} 的防护令伤害-1`, target.id, { zone: "player", ownerId: target.id });
    }
    const bodySkill = bodySkillForId(bodyId(target));
    if (finalAmount > 0 && bodySkill?.preventDamage?.(this.bodySkillContext(target), finalAmount)) return 0;
    const previousHealth = target.health;
    const previousDynamaxHealth = target.bodyState.dynamaxHealth || 0;
    const applied = damage(this.state, target, finalAmount, sourceId);
    const healthLost = previousHealth - target.health;
    if (sourceId && applied > 0) {
      const key = `damage-dealt:${this.state.turnNumber}:${sourceId}`;
      this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + applied;
      const eventKey = `damage-events-dealt:${this.state.turnNumber}:${sourceId}`;
      this.state.usageCounters[eventKey] = (this.state.usageCounters[eventKey] || 0) + 1;
    }
    if (healthLost > 0) {
      const healthKey = `health-reduction-events:${this.state.turnNumber}:${target.id}`;
      this.state.usageCounters[healthKey] = (this.state.usageCounters[healthKey] || 0) + 1;
    }
    if (applied > 0) {
      const absorbed = previousDynamaxHealth - (target.bodyState.dynamaxHealth || 0);
      this.addLog(`${target.nickname} 受到 ${applied} 点伤害${absorbed ? `（极巨体力承受${absorbed}点）` : ""}，当前体力 ${target.health}`, sourceId, { zone: "player", ownerId: target.id });
      this.emitEvent("damage_after", { cause: options.cause || (cardDefinitionId ? { kind: "card", sourcePlayerId: sourceId } : undefined), sourcePlayerId: sourceId, targetPlayerId: target.id, cardDefinitionId, amount: applied,
        metadata: { desertButcherEnhanced: options.continuation?.desertButcherEnhanced === true, healthLost, damageBonus: Number(options.continuation?.damageBonus || 0) } });
      if (options.continuation?.huntRestOnDamage === true && target.characterSlots.some((s) => s && "instanceId" in s)) {
        this.state.turnModifiers.push({ id: crypto.randomUUID(), kind: "extra-hunt-rest", count: 1, ownerId: target.id, targetPlayerId: sourceId });
      }
    }
    if (this.state.prompt?.kind === "dying" && options.continuation && (options.deferred || options.continuation.kind === "character-skill" || options.continuation.skillCompletion)) {
      this.state.prompt.context = { ...this.state.prompt.context, damageContinuation: options.continuation, appliedDamage: applied };
    }
    return applied;
  }

  private drawForEffect(player: AutoPlayerState, count: number, cause?: AutoEventCause) {
    if (!this.state) return;
    const amount = drawCards(this.state, player, count, (cards) => this.shuffle(cards));
    if (amount) {
      this.addLog(`${player.nickname}摸了${amount}张手牌`, player.id, { zone: "hand", ownerId: player.id });
      this.emitEvent("cards_drawn", { cause, sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
    }
  }

  private storeOwnHandCards(player: AutoPlayerState, ids: string[], kind: "extra-vine" | "extra-decoy") {
    if (!this.state) return;
    const label = kind === "extra-vine" ? "藤蔓" : "舆论替身";
    let marker = player.markers.find((m) => m.kind === "cards" && m.label === label);
    if (kind === "extra-vine" && ids.length + (marker?.kind === "cards" ? marker.cards.length : 0) > 2) throw new Error("藤蔓至多2枚。");
    if (new Set(ids).size !== ids.length || ids.some((id) => !player.hand.some((c) => c.instanceId === id))) throw new Error("标记牌无效。");
    for (const id of ids) {
      const index = player.hand.findIndex((c) => c.instanceId === id);
      if (kind === "extra-decoy" && player.hand[index].definitionId === HAND_IDS.dodge) throw new Error("不能将【闪避】作为舆论替身。");
      const [card] = player.hand.splice(index, 1);
      card.faceDown = true;
      if (!marker) { marker = { id: crypto.randomUUID(), kind: "cards", label, ownerId: player.id, cards: [] }; player.markers.push(marker); }
      if (marker.kind !== "cards") throw new Error("标记类型无效。");
      marker.cards.push(card);
      this.state.turnModifiers.push({ id: crypto.randomUUID(), ownerId: player.id, kind, count: 1, targetCardInstanceId: id, expiresAtTurnNumber: this.state.turnNumber + (this.state.currentPlayerId === player.id ? 2 : 1) });
    }
    if (ids.length) { this.emitEvent("hand_lost", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: ids.length }); this.addLog(`${player.nickname}放置了${ids.length}枚「${label}」标记`, player.id); }
  }

  private removeStoredCard(player: AutoPlayerState, modifierId: string, returnToHand = false) {
    if (!this.state) return;
    const modifier = this.state.turnModifiers.find((m) => m.id === modifierId && m.ownerId === player.id);
    const marker = player.markers.find((m) => m.kind === "cards" && m.cards.some((c) => c.instanceId === modifier?.targetCardInstanceId));
    if (!modifier || marker?.kind !== "cards") throw new Error("标记牌已经不存在。");
    const [card] = marker.cards.splice(marker.cards.findIndex((c) => c.instanceId === modifier.targetCardInstanceId), 1);
    if (!marker.cards.length) player.markers.splice(player.markers.indexOf(marker), 1);
    this.state.turnModifiers = this.state.turnModifiers.filter((m) => m.id !== modifierId);
    card.faceDown = false;
    card.ownerId = returnToHand ? player.id : undefined;
    if (returnToHand) player.hand.push(card); else this.state.handDiscard.push(card);
    this.addLog(returnToHand ? `${player.nickname}收回了1张「${marker.label}」标记牌` : `${player.nickname}移去「${marker.label}」：${handCardLabel(card)}`, player.id);
    return card;
  }

  private useStoredDodge(player: AutoPlayerState, modifierId: string) {
    if (!this.state || this.state.prompt?.kind !== "response" || this.state.prompt.playerId !== player.id
      || !this.state.prompt.options?.some((o) => o.value === `decoy:${modifierId}`)) throw new Error("当前不能使用舆论替身。");
    const top = this.state.stack.at(-1);
    if (!isHandResolutionItem(top) || top.targetPlayerId !== player.id || effectiveDefinition(top) !== HAND_IDS.strike || top.cannotDodge
      || handIsLocked(this.state, player.id, HAND_IDS.dodge)) throw new Error("当前不能闪避。");
    const card = this.removeStoredCard(player, modifierId);
    this.addLog(`${player.nickname}将${handCardLabel(card!)}作为【闪避】使用`, player.id);
    resolveVirtualDodge(top, player.id, this.counterDodgeWithFalcon(top));
    this.emitEvent("card_responded", { sourcePlayerId: player.id, targetPlayerId: top.sourcePlayerId, cardDefinitionId: HAND_IDS.dodge, metadata: { targetCardDefinitionId: HAND_IDS.strike } });
    this.state.prompt = undefined;
    if (top.cancelled) { top.responseWindowClosed = true; this.continueStack(); }
    else beginResponseWindow(this.state, top);
  }

  private resolveMarkerEffect(player: AutoPlayerState, prompt: NonNullable<AutoRoomState["prompt"]>, payload: Record<string, unknown>) {
    if (!this.state) return;
    const value = String(payload.value || "");
    if (!prompt.options?.some((o) => o.value === value)) throw new Error("标记效果选择无效。");
    if (prompt.context?.action === "hunt") {
      const m = this.state.turnModifiers.find((m) => m.id === prompt.context?.modifierId && m.kind === "extra-hunt-rest");
      if (!m) throw new Error("追猎效果已失效。");
      this.restCharacter(player, Number(value), m.targetPlayerId);
      this.state.turnModifiers = this.state.turnModifiers.filter((entry) => entry.id !== m.id);
      this.state.prompt = undefined; return;
    }
    const pending = prompt.context?.damage as { targetId: string; amount: number; sourceId?: string; cardDefinitionId?: string; options: { continuation?: Record<string, unknown> } } | undefined;
    if (!pending || pending.targetId !== player.id) throw new Error("待结算伤害无效。");
    if (value === "vine") {
      this.removeStoredCard(player, String(prompt.context?.markerModifierId));
      pending.amount = Math.max(0, pending.amount - 1);
      this.emitEvent("damage_prevented", { sourcePlayerId: player.id, targetPlayerId: player.id, amount: 1 });
    }
    this.state.prompt = undefined;
    const applied = this.applyDamage(player, pending.amount, pending.sourceId, pending.cardDefinitionId, { ...pending.options, skipMarkers: true, skipReplacement: true, deferred: true });
    if (applied !== undefined && (this.state.prompt as AutoRoomState["prompt"])?.kind !== "dying") this.resumeDamageContinuation(pending.options.continuation, applied);
  }

  // Suspend private inspection before it is serialized, retaining the original
  // continuation so a reconnect can resume either the view or its cancellation.
  private guardHiddenInspection() {
    if (!this.state?.prompt || this.state.pendingInspection || this.state.prompt.context?.inspectionApproved) return;
    const prompt = this.state.prompt;
    const cards = [...(prompt.selectableCards || [])];
    const inspected = prompt.context?.inspectedCard as CardInstance | undefined;
    if (inspected) cards.push(inspected);
    const target = this.state.players.find((p) => p.id !== prompt.playerId && p.characterSlots.some((s) => s && "instanceId" in s && s.faceDown && cards.some((c) => c.instanceId === s.instanceId)));
    if (!target) return;
    const defender = target.characterSlots.find((s) => s && "instanceId" in s
      && this.registeredCharacterSkill(target, s)?.handlerId === EXTRA_CHARACTER_IDS.invisible
      && !this.isCharacterSkillLocked(target, s.instanceId) && !this.isCharacterRevealLocked(target, s.instanceId));
    if (!defender || !("instanceId" in defender)) return;
    const slotIndex = target.characterSlots.findIndex((s) => s && "instanceId" in s && s.faceDown && cards.some((c) => c.instanceId === s.instanceId));
    const role = target.characterSlots[slotIndex] as CardInstance;
    this.state.recentEvents = this.state.recentEvents.filter((event) => !(event.type === "inspection" && event.sourcePlayerId === prompt.playerId && event.characterDefinitionId === role.definitionId));
    const event = this.emitEvent("inspection_before", { sourcePlayerId: prompt.playerId, targetPlayerId: target.id, metadata: { slotIndex } });
    this.state.pendingInspection = { prompt: structuredClone(prompt), eventId: event.id, ownerId: target.id, slotIndex, instanceId: role.instanceId };
    this.state.prompt = undefined;
  }

  private preventHiddenInspection(player: AutoPlayerState, swap: boolean) {
    if (!this.state?.pendingInspection || this.state.pendingInspection.ownerId !== player.id) throw new Error("当前没有可防止的观看。");
    const pending = this.state.pendingInspection;
    pending.prevented = true;
    const role = player.characterSlots[pending.slotIndex];
    if (swap && role && "instanceId" in role && role.instanceId === pending.instanceId) {
      player.characterSlots[pending.slotIndex] = null;
      role.faceDown = true; player.characterDeck.unshift(role);
      const replacement = player.characterDeck.pop();
      if (replacement) { replacement.faceDown = true; player.characterSlots[pending.slotIndex] = replacement; this.recordCharacterDeployment(player.id, player.id, replacement.definitionId, replacement.instanceId); }
    }
    this.addLog(`${player.nickname}防止了对手观看暗置角色${swap ? "，并进行调包" : ""}`, player.id);
  }

  private resumeHiddenInspection() {
    if (!this.state?.pendingInspection) return;
    const pending = this.state.pendingInspection;
    this.state.pendingInspection = undefined;
    this.state.recentEvents = this.state.recentEvents.filter((e) => e.id !== pending.eventId);
    const prompt = pending.prompt;
    prompt.context = { ...prompt.context, inspectionApproved: true };
    if (pending.prevented) {
      prompt.selectableCards = []; prompt.cardInstanceIds = []; delete prompt.min; delete prompt.max;
      prompt.context.inspectedCard = undefined;
      prompt.context.inspectionPrevented = true;
      prompt.message = "此次观看已被防止。";
      prompt.options = [{ value: prompt.kind === "reveal-choice" ? "keep" : "done", label: "继续结算" }];
    }
    this.state.prompt = prompt;
  }

  private discardRandom(player: AutoPlayerState, actorId?: string) {
    if (!this.state || !player.hand.length) return undefined;
    const available = player.hand.filter((candidate) => !this.state?.turnModifiers.some((modifier) => modifier.kind === "defense-protected-hand"
      && modifier.ownerId === player.id && modifier.targetCardInstanceId === candidate.instanceId));
    if (!available.length) return undefined;
    const selected = available[this.randomIndex(available.length)];
    const [card] = player.hand.splice(player.hand.findIndex((candidate) => candidate.instanceId === selected.instanceId), 1);
    card.ownerId = undefined;
    this.state.handDiscard.push(card);
    this.emitEvent("hand_discarded", {
      sourcePlayerId: actorId, targetPlayerId: player.id, amount: 1,
      metadata: { cardInstanceIds: card.instanceId },
    });
    this.addLog(`${player.nickname} 随机弃置了${handCardLabel(card)}`, actorId, { zone: "handDiscard" });
    return card;
  }

  private restCharacter(player: AutoPlayerState, slotIndex: number, sourcePlayerId?: string, cause?: AutoEventCause) {
    const card = player.characterSlots[slotIndex];
    if (!card || !("instanceId" in card)) throw new Error("目标角色已不在角色区。");
    this.restCard(player, card, false, sourcePlayerId, false, cause);
  }

  private restCard(player: AutoPlayerState, card: CardInstance, drawForSelf = true, sourcePlayerId = player.id, skillCost = false, cause?: AutoEventCause) {
    if (!this.state) return;
    const index = player.characterSlots.findIndex((slot) => slot && "instanceId" in slot && slot.instanceId === card.instanceId);
    if (index < 0) throw new Error("要休整的角色不在角色区。");
    if (this.state.turnModifiers.some((modifier) => modifier.kind === "trans-revived-character"
      && modifier.ownerId === player.id && modifier.characterInstanceId === card.instanceId)) {
      this.retireCard(player, card, sourcePlayerId);
      this.addLog(`【${characterById.get(card.definitionId)?.name || card.definitionId}】因【亡魂附身】改为退场`, sourcePlayerId, { zone: "retired", ownerId: player.id });
      return;
    }
    const wasFaceDown = card.faceDown === true;
    player.characterSlots[index] = null;
    this.state.turnModifiers = this.state.turnModifiers.filter((modifier) => modifier.characterInstanceId !== card.instanceId);
    card.faceDown = undefined;
    player.characterDeck.unshift(card);
    if (sourcePlayerId !== player.id && !skillCost) this.emitEvent("character_leave_before", {
      sourcePlayerId, targetPlayerId: player.id, characterDefinitionId: card.definitionId,
      metadata: { characterInstanceId: card.instanceId, slotIndex: index, leaveKind: "rest", wasFaceDown },
    });
    this.emitEvent("character_rested", { cause: skillCost ? { kind: "skill-cost", sourcePlayerId } : cause, sourcePlayerId, targetPlayerId: player.id, characterDefinitionId: card.definitionId, metadata: { skillCost, slotIndex: index } });
    if (drawForSelf) this.drawForRestingSkillSource(player);
  }

  private drawForRestingSkillSource(player: AutoPlayerState) {
    if (!this.state) return 0;
    const amount = drawCards(this.state, player, 1, (items) => this.shuffle(items));
    if (amount > 0) {
      this.addLog(`${player.nickname}因休整发动技能的角色摸1张牌`, player.id, { zone: "hand", ownerId: player.id });
      this.emitEvent("cards_drawn", { cause: { kind: "rest-reward", sourcePlayerId: player.id }, sourcePlayerId: player.id, targetPlayerId: player.id, amount, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
    }
    return amount;
  }

  private retireCard(player: AutoPlayerState, card: CardInstance, sourcePlayerId = player.id, cause?: AutoEventCause) {
    if (!this.state) return;
    const index = player.characterSlots.findIndex((slot) => slot && "instanceId" in slot && slot.instanceId === card.instanceId);
    if (index < 0) throw new Error("要退场的角色不在角色区。");
    const wasFaceDown = card.faceDown === true;
    player.characterSlots[index] = null;
    this.state.turnModifiers = this.state.turnModifiers.filter((modifier) => modifier.characterInstanceId !== card.instanceId);
    card.faceDown = false;
    player.retired.push(card);
    if (sourcePlayerId !== player.id) this.emitEvent("character_leave_before", {
      sourcePlayerId, targetPlayerId: player.id, characterDefinitionId: card.definitionId,
      metadata: { characterInstanceId: card.instanceId, slotIndex: index, leaveKind: "retire", wasFaceDown },
    });
    this.emitEvent("character_retired", { cause, sourcePlayerId, targetPlayerId: player.id, characterDefinitionId: card.definitionId, metadata: { slotIndex: index } });
  }

  private newPlayer(id: string, token: string, nickname: string, deckId: string, customDeck?: CustomDeckConfig): AutoPlayerState {
    return {
      id, token, nickname, deckId,
      ...(deckId === CUSTOM_DECK_ID && customDeck ? { customDeck } : {}),
      ready: false,
      health: 7,
      maxHealth: 7,
      bodyState: this.newBodyState(),
      hand: [], characterDeck: [], characterSlots: [null, null, null, null], markers: [], retired: [], banished: [],
    };
  }

  private loadout(player: AutoPlayerState): CustomDeckConfig | undefined {
    if (player.deckId === CUSTOM_DECK_ID) return validCustomDeck(player.customDeck) ? player.customDeck : undefined;
    const deck = deckById.get(player.deckId || "");
    return deck ? { bodyId: deck.bodyId, characterIds: deck.characterIds } : undefined;
  }

  private requireStarted() {
    if (!this.state?.started) throw new Error("牌局尚未开始。");
  }

  private requireTurn(player: AutoPlayerState, phase: AutoRoomState["phase"]) {
    this.requireStarted();
    if (this.state?.currentPlayerId !== player.id || this.state.phase !== phase) throw new Error(`当前不是你的${this.phaseLabel(phase)}。`);
  }

  private phaseLabel(phase: AutoRoomState["phase"]) {
    return ({ preparation: "准备阶段", draw: "摸牌阶段", play: "出牌阶段", deployment: "布阵阶段", discard: "弃牌阶段", end: "结束阶段" })[phase];
  }

  private skillTriggerContext(event: string, relation: string, targetMainRole: string | undefined, player: AutoPlayerState, responseActivation: boolean) {
    if (!this.state) return undefined;
    if (event === "basic_card_needed" && this.state.prompt?.kind === "dying" && this.state.prompt.playerId === player.id) {
      return {
        id: this.state.prompt.id,
        type: "basic_card_needed",
        turnNumber: this.state.turnNumber,
        sourcePlayerId: player.id,
        targetPlayerId: player.id,
        metadata: { neededDefinitionId: HAND_IDS.aid },
      } satisfies AutoBattleEvent;
    }
    if (event === "basic_card_needed" && this.state.currentPlayerId === player.id && this.state.phase === "play" && !this.state.prompt && !this.state.stack.length) {
      return { id: `phase:${this.state.turnNumber}:basic-card`, type: "basic_card_needed", turnNumber: this.state.turnNumber, sourcePlayerId: player.id } satisfies AutoBattleEvent;
    }
    if (event === "play_phase" && this.state.currentPlayerId === player.id && this.state.phase === "play" && !responseActivation) return { id: `phase:${this.state.turnNumber}:play` };
    if (event === "preparation" && this.state.currentPlayerId === player.id && this.state.phase === "preparation" && !this.state.prompt) return { id: `phase:${this.state.turnNumber}:preparation` };
    if (event === "opponent_preparation" && this.state.currentPlayerId !== player.id && this.state.phase === "preparation" && !this.state.prompt) return { id: `phase:${this.state.turnNumber}:opponent-preparation` };
    if (event === "deployment" && this.state.currentPlayerId === player.id && this.state.phase === "deployment" && !this.state.prompt) return { id: `phase:${this.state.turnNumber}:deployment` };
    if (responseActivation) {
      const top = this.state.stack[this.state.stack.length - 1];
      if (!isHandResolutionItem(top)) return undefined;
      const effective = effectiveDefinition(top);
      const promptId = top.id;
      if (event === "prediction_targeted" && top.sourcePlayerId === player.id
        && [HAND_IDS.strike, HAND_IDS.crisis].includes(effective as never)) {
        return {
          id: promptId,
          type: "prediction_targeted",
          turnNumber: this.state.turnNumber,
          sourcePlayerId: player.id,
          targetPlayerId: top.targetPlayerId,
          cardDefinitionId: effective,
          metadata: { cardInstanceId: top.card.instanceId },
        } satisfies AutoBattleEvent;
      }
      if (effective === HAND_IDS.strike) {
        if (event === "basic_card_needed" && top.targetPlayerId === player.id) return {
          id: promptId,
          type: "basic_card_needed",
          turnNumber: this.state.turnNumber,
          sourcePlayerId: player.id,
          targetPlayerId: player.id,
          metadata: { neededDefinitionId: HAND_IDS.dodge },
        } satisfies AutoBattleEvent;
        if (["strike_targeted", "body_targeted_by_hand"].includes(event) && top.targetPlayerId === player.id) return { id: promptId };
        if (event === "strike_used" && this.relationMatches(relation, top.sourcePlayerId, top.targetPlayerId, player.id)) {
          return {
            id: promptId,
            type: "card_used",
            turnNumber: this.state.turnNumber,
            sourcePlayerId: top.sourcePlayerId,
            targetPlayerId: top.targetPlayerId,
            cardDefinitionId: HAND_IDS.strike,
            metadata: { cardInstanceId: top.card.instanceId },
          } satisfies AutoBattleEvent;
        }
        if (event === "damage_before_source" && top.sourcePlayerId === player.id) return { id: promptId };
      }
      if (isActionCard(top?.definitionId || "")) {
        if (event === "action_used" && this.relationMatches(relation, top?.sourcePlayerId, top?.targetPlayerId, player.id)) return { id: promptId };
        if (event === "hand_lost_before" && top?.targetPlayerId === player.id && [HAND_IDS.sabotage, HAND_IDS.steal].includes(effective as never)) return { id: promptId };
        if (event === "body_targeted_by_hand" && top?.targetPlayerId === player.id) return { id: promptId };
      }
      if (event === "card_responded") {
        const responseEvent = responseEventForItem(this.state, top);
        if (responseEvent && this.relationMatches(relation, responseEvent.sourcePlayerId, responseEvent.targetPlayerId, player.id)) return responseEvent;
      }
      return undefined;
    }
    return [...this.state.recentEvents].reverse().find((candidate) => this.eventMatches(event, candidate)
      && this.relationMatches(relation, candidate.sourcePlayerId, candidate.targetPlayerId, player.id)
      && (!targetMainRole || characterById.get(candidate.characterDefinitionId || "")?.mainRole === targetMainRole));
  }

  private eventMatches(trigger: string, event: AutoBattleEvent) {
    if (trigger === "action_used") return event.type === "card_used" && isActionCard(event.cardDefinitionId || "");
    if (trigger === "action_resolved") return event.type === "card_resolved" && isActionCard(event.cardDefinitionId || "");
    if (trigger === "strike_used") return event.type === "card_used" && event.cardDefinitionId === HAND_IDS.strike;
    if (trigger === "strike_dodged") return event.type === "strike_dodged";
    if (trigger === "strike_damage_after") return event.type === "damage_after" && event.cardDefinitionId === HAND_IDS.strike;
    if (trigger === "damage_after") return event.type === "damage_after";
    if (trigger === "health_lost_after") return event.type === "health_lost_after" || (event.type === "damage_after" && Number(event.metadata?.healthLost ?? event.amount) > 0);
    if (trigger === "health_recovered") return event.type === "health_recovered";
    if (trigger === "card_responded") return event.type === "card_responded";
    if (trigger === "character_deployed" || trigger === "opponent_deployment") return event.type === "character_deployed" && (trigger !== "opponent_deployment" || (event.amount || 0) >= 2);
    if (trigger === "character_revealed") return event.type === "character_revealed";
    if (trigger === "character_retired") return event.type === "character_retired";
    if (trigger === "hand_discarded") return event.type === "hand_discarded";
    if (trigger === "health_recovered") return event.type === "health_recovered";
    if (trigger === "inspection") return event.type === "inspection";
    if (trigger === "judgment_revealed" || trigger === "judgment_resolved") return event.type === trigger;
    if (trigger === "opponent_extra_draw") return event.type === "cards_drawn" && event.metadata?.outsideDrawPhase === true;
    if (trigger === "second_skill_used") return event.type === "skill_used" && (event.amount || 0) >= 2;
    if (trigger === "high_cost_skill_used") return event.type === "skill_used" && event.metadata?.costType === "休整" && Number(event.metadata?.costAmount || 0) >= 2;
    if (trigger === "skill_cost_rest_after") return event.type === "character_rested" && event.metadata?.skillCost === true;
    if (trigger === "body_targeted_by_hand") return event.type === "card_used" && Boolean(event.targetPlayerId);
    return event.type === trigger;
  }

  private relationMatches(relation: string, sourcePlayerId: string | undefined, targetPlayerId: string | undefined, playerId: string) {
    if (relation === "source_self") return sourcePlayerId === playerId;
    if (relation === "source_opponent") return Boolean(sourcePlayerId && sourcePlayerId !== playerId);
    if (relation === "target_self") return targetPlayerId === playerId;
    if (relation === "target_opponent") return Boolean(targetPlayerId && targetPlayerId !== playerId);
    return true;
  }

  private emitEvent(type: string, details: Omit<AutoBattleEvent, "id" | "type" | "turnNumber"> = {}) {
    if (!this.state) throw new Error("房间状态不存在。");
    const event = { id: crypto.randomUUID(), type, turnNumber: this.state.turnNumber, ...details } satisfies AutoBattleEvent;
    if (this.state.practice || this.state.lesson) {
      const stream = this.state.tutorialEvents ??= [];
      // This stream survives phase changes within one command. Only reveal names of played or revealed cards.
      stream.push({ id: event.id, type, sourcePlayerId: event.sourcePlayerId, targetPlayerId: event.targetPlayerId,
        cardDefinitionId: ["card_used", "card_responded"].includes(type) ? event.cardDefinitionId : undefined,
        characterDefinitionId: ["skill_used", "skill_resolved", "character_revealed"].includes(type) ? event.characterDefinitionId : undefined,
        amount: ["damage_after", "health_recovered", "cards_drawn", "hand_discarded"].includes(type) ? event.amount : undefined,
        ...battleFeedback(event) });
    }
    this.state.recentEvents.push(event);
    this.state.recentEvents = this.state.recentEvents.slice(-12);
    this.handleCharacterModifiers(event);
    this.handleBodyEvent(event);
    return event;
  }

  private handleCharacterModifiers(event: AutoBattleEvent) {
    if (!this.state) return;
    if (event.type === "card_resolved" && isActionCard(event.cardDefinitionId || "")) {
      const index = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "combo-next-action-draw" && modifier.ownerId === event.sourcePlayerId);
      if (index >= 0) {
        const [modifier] = this.state.turnModifiers.splice(index, 1);
        const owner = playerById(this.state, modifier.ownerId);
        if (owner) {
          const amount = drawCards(this.state, owner, 1, (items) => this.shuffle(items));
          if (amount) {
            this.addLog(`${owner.nickname}因政治家的效果摸1张牌`, owner.id, { zone: "hand", ownerId: owner.id });
            this.emitEvent("cards_drawn", { sourcePlayerId: owner.id, targetPlayerId: owner.id, amount, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
          }
        }
      }
      const counterIndex = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "combo-counter-action-draw"
        && modifier.targetCardInstanceId === event.metadata?.cardInstanceId);
      if (counterIndex >= 0) {
        const [modifier] = this.state.turnModifiers.splice(counterIndex, 1);
        const owner = playerById(this.state, modifier.ownerId);
        if (owner) {
          const amount = drawCards(this.state, owner, 1, (items) => this.shuffle(items));
          if (amount) {
            this.addLog(`${owner.nickname}因鹈鹕的效果摸1张牌`, owner.id, { zone: "hand", ownerId: owner.id });
            this.emitEvent("cards_drawn", { sourcePlayerId: owner.id, targetPlayerId: owner.id, amount, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
          }
        }
      }
    }
    if (event.type === "skill_resolved" && event.sourcePlayerId) {
      const index = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "combo-next-other-skill-damage"
        && modifier.ownerId === event.sourcePlayerId && modifier.sourceDefinitionId !== event.characterDefinitionId);
      if (index >= 0) {
        const [modifier] = this.state.turnModifiers.splice(index, 1);
        const owner = playerById(this.state, modifier.ownerId);
        const target = owner ? opponentOf(this.state, owner.id) : undefined;
        if (owner && target) this.applyDamage(target, 1, owner.id);
      }
    }
    if (event.type === "card_used" && event.sourcePlayerId) {
      const handType = isActionCard(event.cardDefinitionId || "") ? "action" : "basic";
      const index = this.state.turnModifiers.findIndex((modifier) => modifier.kind === "combo-declare-hand-type"
        && modifier.targetPlayerId === event.sourcePlayerId && modifier.declaredHandType === handType);
      if (index >= 0) {
        const [modifier] = this.state.turnModifiers.splice(index, 1);
        const owner = playerById(this.state, modifier.ownerId);
        if (owner) {
          const amount = drawCards(this.state, owner, 1, (items) => this.shuffle(items));
          if (amount) {
            this.addLog(`${owner.nickname}因宣言命中摸1张牌`, owner.id, { zone: "hand", ownerId: owner.id });
            this.emitEvent("cards_drawn", { sourcePlayerId: owner.id, targetPlayerId: owner.id, amount, metadata: { outsideDrawPhase: this.state.phase !== "draw" } });
          }
        }
      }
    }
  }

  private recordCharacterDeployment(sourcePlayerId: string, targetPlayerId: string, characterDefinitionId: string, characterInstanceId?: string) {
    if (!this.state) return;
    const key = `deploy-actions:${this.state.turnNumber}:${targetPlayerId}`;
    this.state.usageCounters[key] = (this.state.usageCounters[key] || 0) + 1;
    if (characterInstanceId) this.state.usageCounters[`deployed:${this.state.turnNumber}:${targetPlayerId}:${characterInstanceId}`] = 1;
    this.emitEvent("character_deployed", {
      sourcePlayerId, targetPlayerId, characterDefinitionId, amount: this.state.usageCounters[key],
      metadata: { characterInstanceId, deploymentPhaseOrdinal: this.state.phase === "deployment" && this.state.currentPlayerId === targetPlayerId ? this.state.deployedThisPhase : 0 },
    });
  }

  private legalSkillInstanceIds(player: AutoPlayerState, blockers?: Record<string, AutoBlocker>) {
    const blocked = (id: string, code: AutoBlocker["code"], message: string): string[] => { if (blockers) blockers[id] = { code, message }; return []; };
    const unavailable = (message: string) => {
      for (const role of [...player.characterSlots.flatMap(slot => slot && "instanceId" in slot ? [slot] : []), ...player.retired]) blocked(role.instanceId, "timing", message);
      return [];
    };
    if (!this.state) return [];
    if (this.state.winnerId) return unavailable("对局已结束");
    const responseActivation = this.state.prompt?.kind === "response" && this.state.responsePlayerId === player.id && this.state.stack.length > 0;
    const responseTop = responseActivation ? this.state.stack.at(-1) : undefined;
    if (responseActivation && isHandResolutionItem(responseTop) && responseTop.antimagicSkillLock && responseTop.sourcePlayerId !== player.id) {
      return unavailable("本次【出刀】结算期间对手角色技能被反魔法封锁");
    }
    if (responseActivation && this.state.prompt?.context?.responseSkillsComplete === true) return unavailable("此次响应的技能窗口已结束");
    const triggerPrompt = this.state.prompt?.kind === "character-trigger" && this.state.prompt.playerId === player.id;
    const dyingActivation = this.state.prompt?.kind === "dying" && this.state.prompt.playerId === player.id;
    if ((this.state.prompt || this.state.stack.length) && !responseActivation && !triggerPrompt && !dyingActivation) return unavailable("请先完成当前结算或等待对方选择");
    const responsePromptedId = responseActivation && this.state.prompt?.context?.skillOnly === true
      ? cleanText(this.state.prompt.context.currentSkillInstanceId, 80)
      : "";
    const promptedIds = triggerPrompt && Array.isArray(this.state.prompt?.context?.eligibleInstanceIds)
      ? new Set(this.state.prompt.context.eligibleInstanceIds.map(String))
      : undefined;
    const field = player.characterSlots.flatMap((slot) => {
      if (!slot || !("instanceId" in slot)) return [];
      if (slot.faceDown && this.isCharacterRevealLocked(player, slot.instanceId)) return blocked(slot.instanceId, "reveal", "当前角色受到明置限制");
      if (this.isCharacterSkillLocked(player, slot.instanceId)) return blocked(slot.instanceId, "locked", "当前技能被封锁");
      const skill = this.registeredCharacterSkill(player, slot);
      const registered = skill?.module;
      if (registered && skill) {
        if (responsePromptedId && slot.instanceId !== responsePromptedId) return [];
        if (promptedIds) return promptedIds.has(slot.instanceId) ? [slot.instanceId] : [];
        const trigger = this.skillTriggerContext(registered.trigger.event, registered.trigger.relation, undefined, player, responseActivation);
        if (!trigger) return blocked(slot.instanceId, "timing", "尚未到此技能的发动时机");
        const event = "type" in trigger ? trigger as AutoBattleEvent : undefined;
        const eventId = event?.id || trigger.id;
        if (!["play_phase", "basic_card_needed"].includes(registered.trigger.event)
          && (this.state!.usageCounters[this.characterEventUsageKey(eventId, player.id, `${slot.instanceId}:${skill.handlerId}`)] || 0) > 0) return blocked(slot.instanceId, "usage", "此次事件的发动次数已用尽");
        if (registered.usageLimit) {
          const key = this.characterUsageKey(player, `${slot.instanceId}:${skill.handlerId}`, eventId, registered.usageLimit.scope);
          if ((this.state!.usageCounters[key] || 0) >= registered.usageLimit.count) return blocked(slot.instanceId, "usage", registered.usageLimit.scope === "game" ? "本局发动次数已用尽" : "本回合发动次数已用尽");
        }
        const context = this.characterSkillContext(player, slot, event);
        return !registered.canActivate || registered.canActivate(context) ? [slot.instanceId] : blocked(slot.instanceId, registered.blockedCode || "condition", registered.blockedMessage || "技能专属条件未满足，请查看正式效果");
      }
      const automation = automationById.get(slot.definitionId);
      if (!automation) return [];
      const trigger = this.skillTriggerContext(automation.trigger.event, automation.trigger.relation, automation.trigger.targetMainRole, player, responseActivation);
      if (!trigger) return blocked(slot.instanceId, "timing", "尚未到此技能的发动时机");
      if (automation.usageLimit) {
        const key = automation.usageLimit.scope === "game"
          ? `skill:game:${player.id}:${slot.definitionId}`
          : automation.usageLimit.scope === "event"
            ? `skill:event:${trigger.id}:${player.id}:${slot.definitionId}`
            : `skill:turn:${this.state!.turnNumber}:${player.id}:${slot.definitionId}`;
        if ((this.state!.usageCounters[key] || 0) >= automation.usageLimit.count) return blocked(slot.instanceId, "usage", "当前计次范围的发动次数已用尽");
      }
      return [slot.instanceId];
    });
    const window = player.bodyState.ambushWindow;
    if (!window || window.remaining <= 0) return field;
    const retired = player.retired.flatMap((role) => {
      const definition = characterById.get(role.definitionId);
      const automation = automationById.get(role.definitionId);
      if (!definition || definition.mainRole !== "伏击" || !automation) return [];
      if ((this.state!.usageCounters[bodyUsageKey("game", this.state!.turnNumber, player.id, `ambush-z:${role.instanceId}`)] || 0) > 0) return [];
      return this.skillTriggerContext(automation.trigger.event, automation.trigger.relation, automation.trigger.targetMainRole, player, responseActivation) ? [role.instanceId] : [];
    });
    return [...field, ...retired];
  }

  private canActivateBodyExtra(player: AutoPlayerState) {
    if (!this.state || this.state.winnerId || this.state.prompt || this.state.stack.length) return false;
    if (this.state.currentPlayerId !== player.id || this.state.phase !== "play" || !player.bodyState.flipped || player.bodyState.extraFormUsed) return false;
    const skill = bodySkillForId(bodyId(player));
    return Boolean(skill?.activateExtra && skill.canActivateExtra?.(this.bodySkillContext(player)) !== false);
  }

  private legalActionsFor(player: AutoPlayerState, legalHandCardIds: string[], legalSkillInstanceIds: string[]): AutoLegalAction[] {
    if (!this.state) return [];
    if (this.state.winnerId) return this.rematchActions(player);
    const actions: AutoLegalAction[] = [];
    const prompt = this.state.prompt;
    if (prompt) {
      if (prompt.playerId !== player.id) return [];
      if (prompt.kind === "response") {
        actions.push({ type: "response:pass" });
        for (const option of prompt.options || []) if (option.value.startsWith("decoy:")) actions.push({ type: "choice:submit", payload: { value: option.value } });
        for (const instanceId of prompt.cardInstanceIds || []) {
          const card = player.hand.find((candidate) => candidate.instanceId === instanceId);
          if (card) actions.push({ type: "response:play", payload: { instanceId, ...(card.definitionId === HAND_IDS.impersonate ? { resolvedAs: HAND_IDS.dodge } : {}) } });
        }
        for (const instanceId of legalSkillInstanceIds) actions.push({ type: "skill:activate", payload: { instanceId }, selection: this.skillCostSelection(player, instanceId) });
      } else if (prompt.kind === "dying") {
        actions.push({ type: "choice:submit", payload: { value: "pass" } });
        for (const instanceId of prompt.cardInstanceIds || []) actions.push({ type: "choice:submit", payload: { value: "aid", instanceId } });
        for (const instanceId of legalSkillInstanceIds) actions.push({ type: "skill:activate", payload: { instanceId }, selection: this.skillCostSelection(player, instanceId) });
      } else if ((prompt.kind as string) === "recall") {
        actions.push({ type: "choice:submit", payload: { value: "pass" } });
        for (const instanceId of prompt.cardInstanceIds || []) actions.push({ type: "choice:submit", payload: { value: "recall", instanceId } });
      } else if (prompt.kind === "discard") {
        actions.push({
          type: "choice:submit",
          selection: { kind: "cards", cardInstanceIds: prompt.cardInstanceIds || [], min: Number(prompt.min || 0), max: Number(prompt.max || 0) },
        });
      } else {
        for (const option of prompt.options || []) actions.push({ type: prompt.kind === "assisted-skill" ? "assisted:action" : "choice:submit", payload: prompt.kind === "assisted-skill" ? { action: option.value } : { value: option.value } });
        if (prompt.cardInstanceIds !== undefined && prompt.max !== undefined) actions.push({
          type: "choice:submit",
          selection: { kind: "cards", cardInstanceIds: prompt.cardInstanceIds, min: Number(prompt.min || 0), max: Number(prompt.max || 0) },
        });
        const continuation = prompt.context?.continuation as SkillContinuation | undefined;
        if (continuation?.step === "prophet-order") actions.push({
          type: "choice:submit",
          selection: { kind: "order", cardInstanceIds: prompt.cardInstanceIds || [], min: prompt.cardInstanceIds?.length || 0, max: prompt.cardInstanceIds?.length || 0 },
        });
        if (prompt.kind === "character-trigger") {
          for (const instanceId of legalSkillInstanceIds) actions.push({ type: "skill:activate", payload: { instanceId }, selection: this.skillCostSelection(player, instanceId) });
        }
        if (prompt.kind === "assisted-skill") actions.push({ type: "assisted:finish" });
      }
      return actions;
    }
    if (this.state.stack.length || this.state.currentPlayerId !== player.id) return [];
    actions.push({ type: "phase:advance" });
    if (this.state.phase === "deployment") {
      if (this.state.deployedThisPhase < 2 && player.characterSlots.includes(null) && player.characterDeck.length) actions.push({ type: "character:deploy" });
      player.characterSlots.forEach((slot, slotIndex) => {
        if (slot && "instanceId" in slot && slot.faceDown && !this.isCharacterRevealLocked(player, slot.instanceId)) actions.push({ type: "character:reveal", payload: { slotIndex } });
      });
    }
    for (const instanceId of legalSkillInstanceIds) actions.push({ type: "skill:activate", payload: { instanceId }, selection: this.skillCostSelection(player, instanceId) });
    if (this.canActivateBodyExtra(player)) actions.push({ type: "body:activate" });
    if (this.state.phase === "play") {
      for (const rider of riderCards) {
        const current = this.riderVersion(player, rider.id);
        if (!current || this.state.usageCounters[bodyUsageKey("turn", this.state.turnNumber, player.id, "rider-used")]) continue;
        if (!["资源", "控制", "支援"].includes(current.role) && !(current.role === "强攻" && current.version === "final")) continue;
        if (current.version === "final" && (player.bodyState.dynamaxEnergy || 0) < 1) continue;
        if (current.role === "控制" && !opponentOf(this.state, player.id)?.characterSlots.some((slot) => slot && "instanceId" in slot && !slot.faceDown)) continue;
        if (current.role === "支援" && current.version === "normal" && !player.characterDeck.length) continue;
        const costs = this.riderCostCharacters(player, current.role).map((card) => card.instanceId);
        if (!costs.length) continue;
        actions.push({ type: "rider:activate", payload: { riderId: rider.id }, selection: { kind: "skill-cost", cardInstanceIds: costs, min: 1, max: 1 } });
      }
      const costIds = player.characterSlots.flatMap((slot) => slot && "instanceId" in slot ? [slot.instanceId] : []);
      for (const modifier of this.state.turnModifiers.filter((candidate) => candidate.kind === "aggro-bomb" && candidate.targetPlayerId === player.id)) {
        const marker = player.characterSlots[Number(modifier.targetSlotIndex)];
        if (marker && !("instanceId" in marker) && marker.id === modifier.markerId && costIds.length) {
          actions.push({
            type: "bomb:remove",
            payload: { markerId: modifier.markerId || "" },
            selection: { kind: "skill-cost", cardInstanceIds: costIds, min: 1, max: 1 },
          });
        }
      }
    }
    for (const instanceId of legalHandCardIds) {
      const card = player.hand.find((candidate) => candidate.instanceId === instanceId);
      if (!card) continue;
      if (card.definitionId === HAND_IDS.impersonate) {
        if (canUseInPlay(this.state, player, card.definitionId, HAND_IDS.strike)) actions.push({ type: "hand:play", payload: { instanceId, resolvedAs: HAND_IDS.strike } });
        if (canUseInPlay(this.state, player, card.definitionId, HAND_IDS.aid)) actions.push({ type: "hand:play", payload: { instanceId, resolvedAs: HAND_IDS.aid } });
        continue;
      }
      if ([HAND_IDS.crisis, HAND_IDS.inspect].includes(card.definitionId as never)) {
        const opponent = opponentOf(this.state, player.id);
        opponent?.characterSlots.forEach((slot, targetSlotIndex) => {
          if (!slot || !("instanceId" in slot)) return;
          if (card.definitionId === HAND_IDS.crisis ? !slot.faceDown : Boolean(slot.faceDown)) actions.push({ type: "hand:play", payload: { instanceId, targetSlotIndex } });
        });
      } else actions.push({ type: "hand:play", payload: { instanceId } });
    }
    return actions;
  }

  private describeActions(player: AutoPlayerState, actions: AutoLegalAction[]) {
    return actions.map((action): AutoLegalAction => {
      const instanceId = String(action.payload?.instanceId || "");
      const description: NonNullable<AutoLegalAction["interaction"]> = {};
      if (action.type === "hand:play") {
        const card = player.hand.find((card) => card.instanceId === instanceId);
        description.label = handName(String(action.payload?.resolvedAs || card?.definitionId || ""));
        description.quickPlay = Boolean(card && card.definitionId !== HAND_IDS.impersonate && !action.selection);
        if ((action.payload?.resolvedAs || card?.definitionId) === HAND_IDS.strike)
          description.target = { playerId: opponentOf(this.state!, player.id)!.id };
        if (Number.isInteger(action.payload?.targetSlotIndex)) description.target = {
          playerId: opponentOf(this.state!, player.id)!.id, slotIndex: Number(action.payload!.targetSlotIndex),
        };
      } else if (action.type === "skill:activate") {
        const role = this.findCharacterInstance(player, instanceId);
        const definition = role ? this.registeredCharacterSkill(player, role)?.definition || characterById.get(role.definitionId) : undefined;
        description.label = definition?.skillName || "发动技能";
        description.effectText = definition?.effectText;
        description.targetTiming = "resolution";
        const previewCost = role ? this.previewSkillCost(player, role) : undefined;
        if (definition && previewCost && (definition.cost.type !== previewCost.type || Number(definition.cost.amount || 0) !== Number(previewCost.amount || 0))) {
          description.costModifiers = ["已应用当前费用修正；以下显示实际支付费用"];
        }
        const free = player.retired.some((card) => card.instanceId === instanceId);
        if (free) description.cost = { kind: "none" };
        else if (action.selection) description.cost = action.selection.min === 0 ? { kind: "none" } : { kind: "rest", amount: action.selection.min };
        else if (previewCost?.type === "退场") description.cost = { kind: "retire", fixedIds: [instanceId], amount: 1 };
        else if (previewCost?.type === "复合" && previewCost.text === "休整自身/退场自身") description.cost = {
          kind: "choice", fixedIds: [instanceId], options: [
            { label: "休整自身", payload: { costMode: "rest" } },
            { label: "退场自身", payload: { costMode: "retire" } },
          ],
        };
        else description.cost = { kind: "none" };
      } else if (action.type === "rider:activate") {
        description.label = riderById.get(String(action.payload?.riderId))?.name || "使用骑士卡";
        description.cost = { kind: "retire", amount: action.selection?.min || 1 };
      } else if (action.type === "bomb:remove") {
        description.label = "拆除炸弹";
        description.cost = { kind: "rest", amount: action.selection?.min || 1 };
      } else if (action.type === "body:activate") {
        description.label = "发动本体技能";
        description.cost = { kind: "none" };
      }
      return { ...action, interaction: description };
    });
  }

  private unavailableReasons(player: AutoPlayerState, actions: AutoLegalAction[]) {
    const reasons: Record<string, string> = {};
    const allowed = new Set(actions.flatMap((action) => action.payload?.instanceId ? [String(action.payload.instanceId)] : []));
    const state = this.state!;
    for (const card of player.hand) {
      if (allowed.has(card.instanceId) || state.prompt?.playerId === player.id && state.prompt.cardInstanceIds?.includes(card.instanceId)) continue;
      reasons[card.instanceId] = state.winnerId ? "对局已结束" : state.prompt
        ? state.prompt.playerId !== player.id ? "正在等待对手选择" : "这张牌不能用于当前响应或选择"
        : state.currentPlayerId !== player.id ? "当前不是你的回合"
        : state.phase !== "play" ? "当前不是出牌阶段"
        : handIsLocked(state, player.id, card.definitionId) ? "这张牌受到禁用效果限制"
        : !canUseInPlay(state, player, card.definitionId) ? "不满足使用时机或本回合使用次数已用尽"
        : "当前没有合法目标或使用分支";
    }
    const blockers: Record<string, AutoBlocker> = {};
    const timedSkills = new Set(this.legalSkillInstanceIds(player, blockers));
    for (const card of [...player.characterSlots.flatMap((slot) => slot && "instanceId" in slot ? [slot] : []), ...player.retired]) {
      if (actions.some((action) => action.type === "skill:activate" && action.payload?.instanceId === card.instanceId)) continue;
      const cost = this.skillCostSelection(player, card.instanceId);
      reasons[card.instanceId] = blockers[card.instanceId]?.message || (timedSkills.has(card.instanceId) && cost && cost.cardInstanceIds.length < cost.min ? `需要 ${cost.min} 张角色支付休整费用，当前只有 ${cost.cardInstanceIds.length} 张`
        : "当前不在此技能的决策窗口");
    }
    if (player.body && !actions.some((action) => action.type === "body:activate")) reasons[player.body.instanceId] = player.bodyState.extraFormUsed ? "本局主动额外形态已使用" : !player.bodyState.flipped ? "尚未满足额外形态解锁条件" : "当前没有可主动发动的本体技能";
    return reasons;
  }

  private skillBlockers(player: AutoPlayerState, actions: AutoLegalAction[]) {
    const result: Record<string, AutoBlocker> = {};
    const timed = new Set(this.legalSkillInstanceIds(player, result));
    const reasons = this.unavailableReasons(player, actions);
    for (const role of [...player.characterSlots.flatMap(slot => slot && "instanceId" in slot ? [slot] : []), ...player.retired]) {
      if (!reasons[role.instanceId]) { delete result[role.instanceId]; continue; }
      const cost = this.skillCostSelection(player, role.instanceId);
      if (!result[role.instanceId]) result[role.instanceId] = {
        code: timed.has(role.instanceId) && cost && cost.cardInstanceIds.length < cost.min ? "cost" : "timing",
        message: reasons[role.instanceId],
      };
    }
    return result;
  }

  /** Mirrors payment transformations without consuming modifiers or revealing opponent cards. */
  private previewSkillCost(player: AutoPlayerState, role: CardInstance) {
    const registered = this.registeredCharacterSkill(player, role);
    const definition = registered?.definition || characterById.get(role.definitionId);
    if (!definition || player.retired.some((card) => card.instanceId === role.instanceId)) return { type: "无", amount: 0, text: "" };
    let type = definition.cost.type, amount = Number(definition.cost.amount || 0);
    const text = definition.cost.text || "";
    const body = this.state?.turnModifiers.find((modifier) => modifier.ownerId === player.id && modifier.kind === "body-next-skill-cost-rest-one" && modifier.characterInstanceId === role.instanceId);
    if (body && type === "休整") amount = Math.max(body.sourceDefinitionId === "char_084_keke_watcher" ? 1 : 0, amount - 1);
    else if (body?.sourceDefinitionId === "char_084_keke_watcher" && type === "休整自身") { type = "休整"; amount = 1; }
    if (this.state?.turnModifiers.some((modifier) => modifier.ownerId === player.id && modifier.kind === "trans-next-skill-cost-down")) {
      if (type === "休整") amount = Math.max(0, amount - 1);
      else if (type === "休整自身") { type = "休整"; amount = 1; }
    }
    if (type !== "退场" && this.state?.turnModifiers.some((modifier) => modifier.ownerId === player.id && modifier.kind === "next-skill-cost-rest-one")) { type = "休整"; amount = 1; }
    if (type === "复合" && text === "同等费用") {
      const promptedId = this.state?.prompt?.kind === "character-trigger" ? String(this.state.prompt.context?.eventId || "") : "";
      const module = registered?.module;
      const response = this.state?.prompt?.kind === "response" && this.state.responsePlayerId === player.id;
      const trigger = module ? this.skillTriggerContext(module.trigger.event, module.trigger.relation, undefined, player, response) : undefined;
      const event = promptedId ? this.state?.recentEvents.find((event) => event.id === promptedId) : trigger && "type" in trigger ? trigger as AutoBattleEvent : undefined;
      type = String(event?.metadata?.costType || "未满足");
      amount = Math.max(0, Number(event?.metadata?.costAmount || 0));
      if (!["休整", "休整自身", "退场"].includes(type) || type === "休整" && !amount) type = "未满足";
    }
    return { type, amount, text };
  }

  private skillCostSelection(player: AutoPlayerState, instanceId: string): AutoLegalAction["selection"] | undefined {
    const role = this.findCharacterInstance(player, instanceId);
    if (!role) return undefined;
    const cost = this.previewSkillCost(player, role);
    if (cost.type === "未满足") return { kind: "skill-cost", cardInstanceIds: [], min: 1, max: 1 };
    if (cost.type === "休整自身") return { kind: "skill-cost", cardInstanceIds: [instanceId], min: 1, max: 1 };
    if (cost.type !== "休整" || cost.amount <= 0) return undefined;
    const available = player.characterSlots.flatMap((slot) => slot && "instanceId" in slot ? [slot.instanceId] : []);
    return { kind: "skill-cost", cardInstanceIds: available, min: cost.amount, max: cost.amount };
  }

  private payableLegalSkillInstanceIds(player: AutoPlayerState) {
    return this.legalSkillInstanceIds(player).filter((instanceId) => {
      const selection = this.skillCostSelection(player, instanceId);
      return !selection || selection.cardInstanceIds.length >= selection.min;
    });
  }

  private restoreResponseAfterSkill(_skillOwnerId: string) {
    if (!this.state) return;
    const top = this.state.stack[this.state.stack.length - 1];
    if (!isHandResolutionItem(top)) return;
    top.responseWindowClosed = true;
    this.state.responsePlayerId = undefined;
    this.state.consecutivePasses = 0;
    this.resolveTop();
  }

  private assistedActionLabel(action: string) {
    return ({ draw: "摸牌", damage: "造成伤害", prevent_damage: "防止本次伤害", heal: "回复体力", deploy: "上阵角色", judge: "进行判定", inspect: "观看/查看", move: "移动角色", marker: "调整标记", extra_strike: "增加【出刀】次数", manual: "记录手动效果" } as Record<string, string>)[action] || action;
  }

  private snapshotFor(viewerId: string, spectator = false, disconnectedPlayerId?: string) {
    if (!this.state) throw new Error("房间不存在。");
    const connected = new Set(this.ctx.getWebSockets().map((socket) => (socket.deserializeAttachment() as AutoSocketAttachment | null)?.playerId));
    if (disconnectedPlayerId) connected.delete(disconnectedPlayerId);
    const visiblePrompt = this.state.prompt
      ? this.state.prompt.playerId === viewerId && !this.state.prompt.context?.inspectionPrevented
        ? this.state.prompt
        : { id: this.state.prompt.id, kind: this.state.prompt.kind, playerId: this.state.prompt.playerId, title: this.state.prompt.title,
          message: this.state.prompt.playerId === viewerId ? this.state.prompt.message : "等待该玩家完成选择。",
          ...(this.state.prompt.playerId === viewerId ? { options: this.state.prompt.options } : {}) }
      : undefined;
    const viewer = this.state.players.find((player) => player.id === viewerId);
    let legalHandCardIds = spectator || !viewer
      ? []
      : this.state.prompt?.playerId === viewerId
        ? this.state.prompt.cardInstanceIds || []
        : !this.state.prompt && !this.state.stack.length && this.state.phase === "play" && this.state.currentPlayerId === viewerId
          ? viewer.hand.filter((card) => card.definitionId === HAND_IDS.impersonate
            ? canUseInPlay(this.state!, viewer, card.definitionId, HAND_IDS.aid) || canUseInPlay(this.state!, viewer, card.definitionId, HAND_IDS.strike)
            : canUseInPlay(this.state!, viewer, card.definitionId)).map((card) => card.instanceId)
          : [];
    let legalSkillInstanceIds = spectator || !viewer ? [] : this.payableLegalSkillInstanceIds(viewer);
    if (this.state.practice) {
      const drill = lessonDrill(this.state.lesson, this.state.lessonIndex);
      const allowedHand = this.state.practice === "card-drill" ? drill?.card : this.state.practice === "strike" ? HAND_IDS.strike : this.state.practice === "defend" ? HAND_IDS.dodge : undefined;
      if (this.state.prompt?.kind !== "discard") legalHandCardIds = legalHandCardIds.filter(id => allowedHand && viewer?.hand.some(card => card.instanceId === id && card.definitionId === allowedHand));
      if (drill?.type === "skill:activate") legalSkillInstanceIds = legalSkillInstanceIds.filter(id => viewer?.characterSlots.some(slot => slot && "instanceId" in slot && slot.instanceId === id && slot.definitionId === drill.card));
      else if (this.state.practice !== "strengthen") legalSkillInstanceIds = [];
    }
    const canAutoAdvancePhase = !this.state.prompt && !this.state.stack.length
      && this.state.currentPlayerId === viewerId
      && Boolean(viewer && phaseCanFinishAutomatically(this.state, viewer))
      && this.state.players.every((player) => this.payableLegalSkillInstanceIds(player).length === 0);
    const legalActions = spectator || !viewer ? [] : this.describeActions(viewer, this.legalActionsFor(viewer, legalHandCardIds, legalSkillInstanceIds));
    return {
      mode: "auto",
      roomCode: this.state.roomCode,
      practice: this.state.practice,
      lesson: this.state.lesson,
      lessonIndex: this.state.lessonIndex,
      tutorialEvents: !spectator && viewerId === "p1" ? this.state.tutorialEvents : undefined,
      lessonOutcome: this.state.lesson ? this.lessonOutcome() : undefined,
      you: spectator ? "spectator" : viewerId,
      revision: this.state.revision,
      ...(this.state.bot ? { bot: { mode: this.state.bot.mode || "deepseek", status: this.state.bot.status } } : {}),
      players: this.state.players.map((player) => ({
        id: player.id,
        nickname: player.nickname,
        deckId: player.deckId,
        customDeck: player.id === viewerId ? player.customDeck : undefined,
        ready: player.ready,
        controller: player.controller || "human",
        connected: player.controller === "bot" || connected.has(player.id),
        health: player.health,
        maxHealth: player.maxHealth,
        body: player.body,
        bodyState: {
          progress: player.bodyState.progress,
          progressMax: player.bodyState.progressMax,
          flipped: player.bodyState.flipped,
          extraFormUsed: player.bodyState.extraFormUsed,
          dynamaxEnergy: player.bodyState.dynamaxEnergy || 0,
          dynamaxHealth: player.bodyState.dynamaxHealth || 0,
          riderCards: player.bodyState.riderCards || this.emptyRiderCards(),
          antiMagicMark: Boolean(player.bodyState.antiMagicMark),
          trackedCharacterInstanceIds: player.id === viewerId && !spectator ? player.bodyState.trackedCharacterInstanceIds : [],
          ...(player.bodyState.ambushWindow ? { ambushWindow: player.bodyState.ambushWindow } : {}),
        },
        hand: player.id === viewerId && !spectator ? player.hand : player.hand.map(() => ({ ownerId: player.id, faceDown: true })),
        handCount: player.hand.length,
        characterDeckCount: player.characterDeck.length,
        characterSlots: player.characterSlots.map((slot, slotIndex) => {
          if (!slot) return null;
          if ("label" in slot) return slot;
          if (slot.faceDown && player.id !== viewerId) return { ownerId: player.id, faceDown: true, slotIndex };
          return slot;
        }),
        markers: player.markers.map((marker) => marker.kind === "counter" ? marker : { ...marker, cards: player.id === viewerId && !spectator ? marker.cards : marker.cards.map(() => ({ ownerId: player.id, faceDown: true })), count: marker.cards.length }),
        retired: player.retired,
        banished: player.banished.map((card) => card.faceDown ? { ownerId: player.id, faceDown: true } : card),
      })),
      game: {
        started: this.state.started,
        currentPlayerId: this.state.currentPlayerId,
        firstPlayerId: this.state.firstPlayerId,
        turnNumber: this.state.turnNumber,
        phase: this.state.phase,
        handDeckCount: this.state.handDeck.length,
        handDiscard: this.state.handDiscard,
        handBanished: this.state.handBanished,
        resolving: this.state.resolving,
        stack: this.state.stack.map((item) => {
          if (isHandResolutionItem(item)) return { ...item, card: { ...item.card } };
          const { triggerEvent: _event, dyingPromptContext: _dying, ...publicItem } = item;
          return publicItem;
        }),
        prompt: visiblePrompt,
        responsePlayerId: this.state.responsePlayerId,
        winnerId: this.state.winnerId,
        rematch: this.state.rematch,
        deployedThisPhase: this.state.deployedThisPhase,
        recentEvents: this.state.recentEvents.slice(-12).map((event) => ({
          id: event.id,
          type: event.type,
          cardDefinitionId: ["card_used", "card_responded", "card_resolved"].includes(event.type) ? event.cardDefinitionId : undefined,
          virtual: ["card_used", "card_responded"].includes(event.type) ? Boolean(event.metadata?.virtual || event.metadata?.bodySkill) : undefined,
          sourcePlayerId: event.sourcePlayerId,
          targetPlayerId: event.targetPlayerId,
          amount: ["damage_after", "health_recovered", "cards_drawn"].includes(event.type) ? event.amount : undefined,
          ...battleFeedback(event),
          cause: event.cause ? { kind: event.cause.kind, sourcePlayerId: event.cause.sourcePlayerId } : undefined,
        })),
        legalHandCardIds,
        legalSkillInstanceIds,
        canAutoAdvancePhase,
        legalActions,
        unavailableReasons: spectator || !viewer ? {} : this.unavailableReasons(viewer, legalActions),
        skillBlockers: spectator || !viewer ? {} : this.skillBlockers(viewer, legalActions),
        legalBodyActionPlayerIds: !spectator && viewer && this.canActivateBodyExtra(viewer) ? [viewer.id] : [],
        skillCostRestReductionByCharacterId: spectator || !viewer ? {} : Object.fromEntries(this.state.turnModifiers
          .filter((modifier) => modifier.ownerId === viewer.id && modifier.kind === "body-next-skill-cost-rest-one" && modifier.characterInstanceId)
          .map((modifier) => [modifier.characterInstanceId!, 1])),
        logs: this.state.logs,
      },
      isSpectator: spectator,
    };
  }

  private broadcast(disconnectedPlayerId?: string) {
    if (!this.state) return;
    const serialized = new Map<string, string>();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as AutoSocketAttachment | null;
      if (!attachment?.playerId) continue;
      try {
        const cacheKey = attachment.isSpectator ? "spectator" : attachment.playerId;
        let payload = serialized.get(cacheKey);
        if (!payload) {
          payload = JSON.stringify({ type: "snapshot", snapshot: this.snapshotFor(attachment.playerId, Boolean(attachment.isSpectator), disconnectedPlayerId) });
          serialized.set(cacheKey, payload);
        }
        socket.send(payload);
      } catch { /* closing socket */ }
    }
  }

  private lobbyFingerprint() {
    if (!this.state) return "";
    return JSON.stringify({
      status: this.state.started ? "playing" : "waiting",
      players: this.state.players.map((player) => [player.nickname, !player.disconnectedAt]),
      playerCount: this.state.players.length,
      joinable: !this.state.started && this.state.players.length < 2 && !this.state.players[0]?.disconnectedAt,
      spectatorCount: this.state.spectators.length,
      startedAt: this.state.startedAt || 0,
    });
  }

  private lobbySummary(): LobbyRoomSummary {
    if (!this.state) throw new Error("房间不存在。");
    return {
      mode: "auto",
      ...(this.state.bot ? { private: true } : {}),
      roomCode: this.state.roomCode,
      status: this.state.started ? "playing" : "waiting",
      players: this.state.players.map((player) => ({ nickname: player.nickname, connected: !player.disconnectedAt })),
      playerCount: this.state.players.length,
      capacity: 2,
      joinable: !this.state.started && this.state.players.length < 2 && !this.state.players[0]?.disconnectedAt,
      spectatorCount: this.state.spectators.length,
      createdAt: this.state.createdAt,
      ...(this.state.startedAt ? { startedAt: this.state.startedAt } : {}),
      updatedAt: Date.now(),
    };
  }

  private async syncLobby() {
    if (this.state) await this.env.BATTLE_LOBBY.getByName("global").upsertRoom(this.lobbySummary());
  }

  private async leaveWaitingRoom(player: AutoPlayerState) {
    if (!this.state || this.state.started) throw new Error("牌局开始后不能退出等待房间。");
    if (player.id === "p1") return await this.destroyRoom("房主已退出，等待房间已关闭。");
    this.state.players = this.state.players.filter((item) => item.id !== player.id);
    if (this.state.players[0]) this.state.players[0].ready = false;
    this.state.revision += 1;
    await this.persist();
    await this.syncLobby();
    this.broadcast();
  }

  private async destroyRoom(reason: string) {
    if (!this.state) return;
    const code = this.state.roomCode;
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(JSON.stringify({ type: "roomEnded", reason })); } catch { /* noop */ }
      try { socket.close(1000, "Room ended"); } catch { /* noop */ }
    }
    await this.ctx.storage.deleteAll();
    await this.env.BATTLE_LOBBY.getByName("global").removeRoom(code);
    this.state = undefined;
  }

  private addLog(text: string, actorId?: string, target?: BattleLogTarget) {
    if (!this.state) return;
    this.state.logs.push({ id: crypto.randomUUID(), text, at: Date.now(), ...(actorId ? { actorId } : {}), kind: actorId ? "action" : "system", ...(target ? { target } : {}) });
    this.state.logs = this.state.logs.slice(-120);
  }

  private sendAck(ws: WebSocket, actionId: string, duplicate = false, timings?: { applyMs: number; persistMs: number; totalMs: number }) {
    ws.send(JSON.stringify({ type: "actionAck", actionId, revision: this.state?.revision || 0, ...(duplicate ? { duplicate: true } : {}), ...(timings ? { timings } : {}) }));
  }

  private sendError(ws: WebSocket, error: string, actionId?: string) {
    ws.send(JSON.stringify({ type: "error", error, actionId, revision: this.state?.revision || 0 }));
  }

  private randomIndex(length: number) {
    return crypto.getRandomValues(new Uint32Array(1))[0] % Math.max(1, length);
  }

  private shuffle<T>(items: T[]) {
    const result = [...items];
    for (let index = result.length - 1; index > 0; index -= 1) {
      const target = this.randomIndex(index + 1);
      [result[index], result[target]] = [result[target], result[index]];
    }
    return result;
  }

  private botShouldAct() {
    const state = this.state;
    if (!state?.bot || state.practice || !state.started || state.winnerId) return false;
    const human = state.players.find(player => player.controller !== "bot");
    if (!human || human.disconnectedAt || !this.ctx.getWebSockets().some(socket => {
      const attachment = socket.deserializeAttachment() as AutoSocketAttachment | null;
      return attachment?.playerId === human.id && !attachment.isSpectator;
    })) return false;
    const bot = state.players.find(player => player.controller === "bot");
    return Boolean(bot && (state.prompt ? state.prompt.playerId === bot.id : state.currentPlayerId === bot.id));
  }

  private async runBotDecision() {
    if (!this.botShouldAct() || this.botInFlight || this.state!.bot!.status === "paused") return;
    const botState = this.state!.bot!;
    const previousPending = botState.pending;
    if (previousPending && previousPending.deadline > Date.now()) return;
    const recovered = Boolean(previousPending);
    const player = this.state!.players.find(player => player.controller === "bot")!;
    const id = crypto.randomUUID();
    const matchId = botState.matchId;
    const revision = this.state!.revision;
    const decision = buildBotDecision(this.snapshotFor(player.id), matchId, id);
    if (!decision.legalActions.length) {
      botState.status = "paused"; botState.reason = "no-legal-actions"; botState.pending = undefined;
      console.warn(JSON.stringify({ event: "bot-paused", reason: botState.reason }));
      return;
    }
    botState.pending = { id, revision, deadline: Date.now() + 10000 };
    botState.status = "thinking";
    this.botInFlight = id;
    try { await this.persist(); this.broadcast(); }
    catch (error) { this.botInFlight = undefined; throw error; }
    let reason = recovered ? "recovered-request" : "";
    let selected: ReturnType<typeof parseBotChoice> | undefined;
    let lease = false;
    let usage: Record<string, unknown> | undefined;
    const started = Date.now();
    const current = () => this.state?.bot?.matchId === matchId && this.state.bot.pending?.id === id && this.state.revision === revision && this.botShouldAct();
    try {
      const only = decision.legalActions.length === 1 && !decision.legalActions[0].selection;
      if (only || botState.mode === "strategy") { selected = fallbackChoices(decision)[0]; if (botState.mode === "strategy") reason = ""; }
      else if (!reason) {
        if (!botEnabled(this.env)) reason = "service-unavailable";
        else if (botState.requests >= 200) reason = "match-quota";
        else {
          const body = deepSeekBody(decision, this.env.DEEPSEEK_MODEL || "deepseek-flash");
          lease = await this.env.BOT_QUOTA.getByName("global").reserve(id);
          if (!lease) reason = "global-quota";
          else if (current()) {
            botState.requests++;
            await this.persist();
            if (current()) {
              const response = await requestDeepSeek(body, this.env.DEEPSEEK_API_KEY!);
              usage = response.usage;
              selected = parseBotChoice(decision, response.content);
            }
          }
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : "provider-error";
      reason = ["timeout", "provider-error", "invalid-response", "unknown-action", "invalid-selection", "unexpected-selection", "request-too-large"].includes(code) ? code : "provider-error";
    } finally {
      if (lease) try { await this.env.BOT_QUOTA.getByName("global").release(id); } catch { /* lease expires */ }
    }
    try {
      if (!current()) return;
      const choices = [...(selected ? [selected] : []), ...fallbackChoices(decision)];
      let applied = false;
      for (let index = 0; index < choices.length; index++) {
        if (!current()) break;
        const choice = choices[index];
        try {
          await this.commitAction(this.state!.players.find(item => item.id === player.id)!, { ...choice, actionId: `bot-${id}`, baseRevision: revision });
          applied = true; break;
        } catch { reason = "illegal-choice"; }
      }
      if (this.state?.bot?.matchId === matchId) {
        this.state.bot.pending = undefined;
        this.state.bot.status = !applied ? "paused" : reason ? "fallback" : "idle";
        this.state.bot.reason = !applied ? "no-executable-action" : reason || undefined;
      }
      console.info(JSON.stringify({ event: "bot-decision", model: botState.mode === "strategy" ? STRATEGY_VERSION : this.env.DEEPSEEK_MODEL || "deepseek-flash", promptVersion: botState.mode === "strategy" ? undefined : BOT_PROMPT_VERSION, elapsedMs: Date.now() - started, reason: reason || "ok", applied, usage }));
    } finally {
      this.botInFlight = undefined;
      if (this.state?.bot?.pending?.id === id) {
        this.state.bot.pending = undefined;
        if (this.state.bot.status === "thinking") this.state.bot.status = "idle";
      }
      await this.persist(); this.broadcast();
    }
  }

  private async persist(scheduleAlarm = true) {
    if (!this.state) return;
    await this.ctx.storage.put("room", this.state);
    if (!scheduleAlarm && !this.state.bot) return;
    const alarms = [this.state.lastActivityAt + ROOM_TTL_MS];
    if (!this.state.started) for (const player of this.state.players) if (player.disconnectedAt) alarms.push(player.disconnectedAt + WAITING_DISCONNECT_GRACE_MS);
    if (this.botShouldAct() && this.state.bot?.status !== "paused") {
      const bot = this.state.players.find(player => player.controller === "bot")!;
      const actions = this.snapshotFor(bot.id).game.legalActions || [];
      alarms.push(this.state.bot?.pending?.deadline || Date.now() + computerStepDelay(actions, this.state.bot?.mode, this.state.recentEvents.at(-1)?.type));
    }
    await this.ctx.storage.setAlarm(Math.min(...alarms));
  }
}
