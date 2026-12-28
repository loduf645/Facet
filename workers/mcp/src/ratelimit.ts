import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/** Fixed-window counter, one Durable Object per client IP. Used to limit session creation. */
export class RateLimiter extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const windowMs = Number(url.searchParams.get("windowMs") ?? 3_600_000);
    const now = Date.now();
    const state = (await this.ctx.storage.get<{ start: number; count: number }>("w")) ?? { start: now, count: 0 };
    if (now - state.start >= windowMs) {
      state.start = now;
      state.count = 0;
    }
    state.count++;
    // Once over the limit, stop writing: a flood must not burn the
    // owner's storage-write quota just by being rejected (1.3.0).
    if (state.count <= limit + 1) {
      await this.ctx.storage.put("w", state);
      await this.ctx.storage.setAlarm(state.start + windowMs + 1000);
    }
    const allowed = state.count <= limit;
    return Response.json({ allowed, retryAfterSeconds: allowed ? 0 : Math.ceil((state.start + windowMs - now) / 1000) });
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
