export type ZoneName =
  | "hand"
  | "characterDeck"
  | "retired"
  | "banished"
  | "body"
  | "handDeck"
  | "handDiscard"
  | "resolving"
  | "characterSlot"
  | "bodyMarker";

export interface CardInstance {
  instanceId: string;
  definitionId: string;
  kind: "body" | "character" | "hand";
  ownerId?: string;
  faceDown?: boolean;
  suit?: string;
  rank?: string;
  joker?: "small" | "big";
}

export interface Marker {
  id: string;
  label: string;
  ownerId: string;
  card?: CardInstance;
}

export type BodyMarker =
  | {
      id: string;
      kind: "counter";
      label: string;
      ownerId: string;
      count: number;
    }
  | {
      id: string;
      kind: "cards";
      label: string;
      ownerId: string;
      cards: CardInstance[];
    };

export interface CustomDeckConfig {
  bodyId: string;
  characterIds: string[];
}

export type BattleLogKind = "action" | "inspection" | "system";

export interface BattleLogTarget {
  zone: string;
  ownerId?: string;
  slotIndex?: number;
}

export interface BattleLog {
  id: string;
  text: string;
  at: number;
  actorId?: string;
  kind?: BattleLogKind;
  target?: BattleLogTarget;
}

export interface PlayerState {
  id: string;
  token: string;
  nickname: string;
  deckId?: string;
  customDeck?: CustomDeckConfig;
  ready: boolean;
  disconnectedAt?: number;
  health: number;
  megaProgress: number;
  megaUsed?: boolean;
  zMoveUsed?: boolean;
  bodyFlipped: boolean;
  body?: CardInstance;
  hand: CardInstance[];
  characterDeck: CardInstance[];
  characterSlots: Array<CardInstance | Marker | null>;
  markers: BodyMarker[];
  retired: CardInstance[];
  banished: CardInstance[];
}

export interface RoomState {
  stateVersion: number;
  roomCode: string;
  createdAt: number;
  lastActivityAt: number;
  started: boolean;
  startedAt?: number;
  players: PlayerState[];
  spectators: string[];
  handDeck: CardInstance[];
  handDiscard: CardInstance[];
  resolving: CardInstance[];
  currentPlayerId?: string;
  firstPlayerId?: string;
  turnNumber: number;
  revision: number;
  logs: BattleLog[];
  processedActionIds: string[];
  inspections: InspectionGrant[];
  pendingRestart?: PendingRestart;
}

export interface SocketAttachment {
  playerId: string;
  isSpectator?: boolean;
  spectatorNickname?: string;
  perfEnabled?: boolean;
}

export interface LobbyPlayerSummary {
  nickname: string;
  connected: boolean;
}

export interface LobbyRoomSummary {
  private?: boolean;
  mode?: "classic" | "auto";
  roomCode: string;
  status: "waiting" | "playing";
  players: LobbyPlayerSummary[];
  playerCount: number;
  capacity: 2;
  joinable: boolean;
  spectatorCount: number;
  createdAt: number;
  startedAt?: number;
  updatedAt: number;
}

export interface ClientMessage {
  type: string;
  actionId: string;
  protocolVersion?: number;
  baseRevision?: number;
  payload?: Record<string, unknown>;
}

export type InspectionAction = "handDeckTop" | "handDeckBottom" | "handDiscard" | "hand";

export interface InspectionGrant {
  id: string;
  viewerId: string;
  cardInstanceIds: string[];
  allowedActions: InspectionAction[];
  expiresAt: number;
}

export interface PendingRestart {
  id: string;
  requestedBy: string;
  expiresAt: number;
}

export interface InspectionResult {
  inspectionId: string;
  viewerId: string;
  title: string;
  cards: Array<Record<string, unknown>>;
  allowedActions: InspectionAction[];
  audience?: "actor" | "all";
}

export type VisualEffectName = "turnStart" | "characterFlip" | "characterSkill" | "bodyMega";

export interface VisualEffectSpec {
  effect: VisualEffectName;
  actorId?: string;
  ownerId: string;
  definitionId?: string;
  slotIndex?: number;
  faceDown?: boolean;
}

export interface VisualEffectEvent extends VisualEffectSpec {
  type: "visualEffect";
  eventId: string;
  revision: number;
}
