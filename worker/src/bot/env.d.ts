interface Env {
  BOT_ENABLED?: string;
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
  BOT_QUOTA: DurableObjectNamespace<import("./quota").BotQuota>;
}
