/** Supported prebuilt decks, shared by the server and preparation room. */
export type BotMode = "strategy" | "deepseek";
export const MODEL_BOT_DECKS = ["deck_aggro_001", "deck_defense_001"] as const;
export const STRATEGY_BOT_DECKS = [
  "deck_aggro_001", "deck_mizai_001", "deck_combo_001", "deck_trans_001",
  "deck_dispatch_001", "deck_blood_001", "deck_ambush_001", "deck_defense_001",
] as const;
export const botDecksFor = (mode: BotMode) => mode === "strategy" ? STRATEGY_BOT_DECKS : MODEL_BOT_DECKS;
