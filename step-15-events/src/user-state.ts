// src/user-state.ts
//
// UserState: one Durable Object per signed-in user (see src/user-state-helper.ts
// for its name). It holds three things that must survive between requests and
// must not be shared between users:
//   - the user's draft order (lines waiting to be submitted)
//   - the user's write-rate counter (timestamps of recent write calls)
//   - an alarm that clears a draft nobody has touched for 24 hours
//
// A Durable Object runs one event at a time. Its storage calls wait for each
// other (the input gate), so two write calls that arrive together are handled
// one after the other. The counter cannot be double-counted or lost.

import { DurableObject } from "cloudflare:workers";

export const RATE_LIMIT = { writes: 20, windowMs: 60_000 } as const;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const DRAFT_MAX_LINES = 20;
export const DRAFT_MAX_QUANTITY = 1000;

export type DraftLine = { productName: string; quantity: number };
export type Draft = { lines: DraftLine[]; updatedAt: number };

export type LimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";

export class UserState extends DurableObject<Cloudflare.Env> {
  /**
   * Counts one write call. Allowed if fewer than RATE_LIMIT.writes calls fall
   * inside the last windowMs. The caller passes `now` (its clock) so tests can
   * move time forward; the timestamps stored here are what the limit uses.
   */
  async checkWriteLimit(now: number): Promise<LimitResult> {
    const stamps = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    const recent = stamps.filter((t) => now - t < RATE_LIMIT.windowMs);
    if (recent.length >= RATE_LIMIT.writes) {
      await this.ctx.storage.put(WRITES_KEY, recent);
      // The oldest call in the window is the first to expire, so that is when a slot frees up.
      const freesAt = recent[0] + RATE_LIMIT.windowMs;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put(WRITES_KEY, recent);
    return { allowed: true };
  }

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  /** Adds a line, or adds to the quantity if the product is already in the draft. */
  async addLine(line: DraftLine, now: number): Promise<{ ok: true; draft: Draft } | { ok: false; message: string }> {
    const current = (await this.getDraft()) ?? { lines: [], updatedAt: now };
    const lines = current.lines.map((l) => ({ ...l }));
    const existing = lines.find((l) => l.productName.toLowerCase() === line.productName.toLowerCase());
    if (existing) {
      if (existing.quantity + line.quantity > DRAFT_MAX_QUANTITY) {
        return { ok: false, message: `That would be more than ${DRAFT_MAX_QUANTITY} of ${existing.productName} in this draft. Nothing was added.` };
      }
      existing.quantity += line.quantity;
    } else {
      if (lines.length >= DRAFT_MAX_LINES) {
        return { ok: false, message: `A draft can hold at most ${DRAFT_MAX_LINES} products. Remove one with clear_draft, or submit this draft first. Nothing was added.` };
      }
      lines.push({ productName: line.productName, quantity: line.quantity });
    }
    const draft: Draft = { lines, updatedAt: now };
    await this.ctx.storage.put(DRAFT_KEY, draft);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Runs when the alarm fires: 24 hours after the last change. If the draft is
   * still stale, it is removed; if it was touched since the alarm was set, the
   * alarm is set again for the new time. Only the object's own storage is used.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const expiresAt = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= expiresAt) {
      await this.ctx.storage.delete(DRAFT_KEY);
    } else {
      await this.ctx.storage.setAlarm(expiresAt);
    }
  }
}
