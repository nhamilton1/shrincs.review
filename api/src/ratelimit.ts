// In-memory token buckets (01 §6.4, policy/rates.yaml). Keys are numeric IDs or keyed hashes of addresses (REQ-1318).
import { ApiError } from "./util.ts";

interface Bucket {
  tokens: number;
  at: number;
  /** When the bucket is back to its fresh state; past this it is indistinguishable from a missing bucket. */
  idleAt: number;
}

/** Sweep idle buckets every this many writes, so the map tracks recent traffic instead of growing to a threshold. */
const SWEEP_EVERY = 1_000;
/** Hard upper bound on resident buckets to prevent memory exhaustion under distributed/IPv6 floods. */
const MAX_BUCKETS = 50_000;

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private writes = 0;

  get size(): number {
    return this.buckets.size;
  }

  /** Take one token from a bucket of `capacity` refilled at `perMs` tokens per millisecond. Throws rate-limited. */
  take(key: string, capacity: number, perMs: number, nowMs: number, reason: string): void {
    const b = this.buckets.get(key);
    const tokens = b ? Math.min(capacity, b.tokens + (nowMs - b.at) * perMs) : capacity;
    const left = tokens < 1 ? tokens : tokens - 1;
    this.put(key, { tokens: left, at: nowMs, idleAt: nowMs + (capacity - left) / perMs }, nowMs);
    if (tokens < 1) throw new ApiError("rate-limited", reason, Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)));
  }

  /** Whether `take` would succeed right now, without spending a token or creating the bucket. */
  peek(key: string, capacity: number, perMs: number, nowMs: number): boolean {
    const b = this.buckets.get(key);
    return (b ? Math.min(capacity, b.tokens + (nowMs - b.at) * perMs) : capacity) >= 1;
  }

  /** Minimum interval between calls (next-task 1 per 10 s). */
  interval(key: string, ms: number, nowMs: number, reason: string): void {
    const b = this.buckets.get(key);
    if (b && nowMs - b.at < ms) throw new ApiError("rate-limited", reason, Math.max(1, Math.ceil((ms - (nowMs - b.at)) / 1000)));
    this.put(key, { tokens: 0, at: nowMs, idleAt: nowMs + ms }, nowMs);
  }

  private put(key: string, b: Bucket, nowMs: number): void {
    if (this.buckets.has(key)) this.buckets.delete(key); // refresh LRU recency
    this.buckets.set(key, b);
    if (++this.writes % SWEEP_EVERY === 0) this.gc(nowMs);
    if (this.buckets.size > MAX_BUCKETS) {
      this.gc(nowMs);
      while (this.buckets.size > MAX_BUCKETS) {
        const oldest = this.buckets.keys().next().value;
        if (oldest === undefined) break;
        this.buckets.delete(oldest);
      }
    }
  }

  private gc(nowMs: number): void {
    for (const [k, b] of this.buckets) if (nowMs >= b.idleAt) this.buckets.delete(k);
  }
}

/**
 * A shared allowance of working time, for callers that cannot be told apart and whose calls cost very different
 * amounts (anonymous MCP searches scan the whole corpus). Each call is charged the time it took, and the allowance
 * refills at `share` milliseconds per millisecond: however many addresses the calls come from, together they can
 * keep the single request thread busy for at most that share of the time, after a burst of `capacityMs`.
 */
export class WorkBudget {
  private left: number | undefined;
  private at = 0;

  private available(capacityMs: number, share: number, nowMs: number): number {
    return this.left === undefined ? capacityMs : Math.min(capacityMs, this.left + Math.max(0, nowMs - this.at) * share);
  }

  /** Seconds until a call is allowed again; 0 when one is allowed now. */
  retryAfter(capacityMs: number, share: number, nowMs: number): number {
    const left = this.available(capacityMs, share, nowMs);
    return left > 0 ? 0 : Math.max(1, Math.ceil((1 - left) / share / 1000));
  }

  /** Charge `ms` of work that has just finished. The allowance may go below zero: the next calls wait it out. */
  charge(ms: number, capacityMs: number, share: number, nowMs: number): void {
    this.left = this.available(capacityMs, share, nowMs) - Math.max(0, ms);
    this.at = nowMs;
  }
}
