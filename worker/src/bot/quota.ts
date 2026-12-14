import { DurableObject } from "cloudflare:workers";
export type QuotaState = { day: string; count: number; leases: Record<string, number>; creations: Record<string, number[]> };
export function beijingDay(now: number) { return new Date(now + 8 * 3600000).toISOString().slice(0, 10); }
export function reserveQuota(state: QuotaState, id: string, now: number) {
  if (state.day !== beijingDay(now)) { state.day = beijingDay(now); state.count = 0; }
  for (const [key, expires] of Object.entries(state.leases)) if (expires <= now) delete state.leases[key];
  if (state.leases[id]) return false;
  if (state.count >= 5000 || Object.keys(state.leases).length >= 10) return false;
  state.count++; state.leases[id] = now + 15000;
  return true;
}
export class BotQuota extends DurableObject<Env> {
  private data!: QuotaState;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.data = await ctx.storage.get<QuotaState>("quota") || { day: "", count: 0, leases: {}, creations: {} }; });
  }
  async reserve(id: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const allowed = reserveQuota(this.data, id, Date.now());
      await this.ctx.storage.put("quota", this.data);
      return allowed;
    });
  }
  async release(id: string) {
    return this.ctx.blockConcurrencyWhile(async () => { delete this.data.leases[id]; await this.ctx.storage.put("quota", this.data); });
  }
  async allowCreation(addressHash: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      for (const [key, timestamps] of Object.entries(this.data.creations)) {
        const remaining = timestamps.filter(at => at > now - 3600000);
        if (remaining.length) this.data.creations[key] = remaining; else delete this.data.creations[key];
      }
      const timestamps = this.data.creations[addressHash] || [];
      if (timestamps.length >= 10) return false;
      this.data.creations[addressHash] = [...timestamps, now];
      await this.ctx.storage.put("quota", this.data);
      return true;
    });
  }
}
