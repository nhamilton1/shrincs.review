// HARD budget guard for orchestrator model calls (01 REQ-803, §17 row 12; 03 §2.3 C; threat A-10).
//
// Before every model call the caller reserves the call's worst-case cost against three limits at once:
//   (a) the per-run ceiling, (b) the UTC-day allowance, (c) the monthly cap.
// The reservation is ONE all-or-nothing conditional transaction on the ledger, so concurrent or retried runs can
// never push any counter past its limit. After the call the reservation is settled with the actual cost (which may
// be smaller or larger than the reservation). A reservation that is never settled (crash) keeps its worst-case
// amount: the ledger errs on the side of having spent more, never less.
//
// Money is integer micro-USD (µUSD) everywhere so no float rounding can leak spend.

import * as Effect from "effect/Effect";

export type Micros = number;

export const usdToMicros = (usd: number): Micros => Math.round(usd * 1_000_000);
export const microsToUsd = (m: Micros): number => m / 1_000_000;

// ---------------------------------------------------------------- ledger port

export interface LedgerKey {
  pk: string;
  sk: string;
}

export type LedgerValue = string | number;
export type LedgerItem = Record<string, LedgerValue>;

/** Conditional operations. A transaction applies all of them or none. */
export type LedgerOp =
  /** Create an item; the condition fails if it already exists. */
  | { op: "create"; key: LedgerKey; item: LedgerItem }
  /** Add `delta` to a numeric field (missing = 0, missing item is created). Fails if `limit` is set and the new value would exceed it. */
  | { op: "add"; key: LedgerKey; field: string; delta: number; limit?: number }
  /** Set fields; fails unless the item exists and `item[field] === from`. */
  | { op: "transition"; key: LedgerKey; field: string; from: string; set: LedgerItem }
  /** Set a numeric field to `value`; fails unless the field is missing or currently `<= notAfter`. */
  | { op: "advance"; key: LedgerKey; field: string; value: number; notAfter: number };

export interface LedgerStore {
  /** All-or-nothing. Resolves `false` when any condition fails (nothing written). Rejects on transport errors. */
  transact(ops: LedgerOp[]): Promise<boolean>;
  get(key: LedgerKey): Promise<LedgerItem | undefined>;
}

/** A `limit` that the op cannot meet even from zero: both adapters refuse it without writing. */
export function impossible(op: LedgerOp): boolean {
  return op.op === "add" && op.limit !== undefined && op.delta > op.limit;
}

/** In-memory ledger with the same conditional semantics as the DynamoDB adapter. For tests and local dry runs. */
export class MemoryLedgerStore implements LedgerStore {
  readonly items = new Map<string, LedgerItem>();
  transactCalls = 0;
  /** Awaited before each transaction is evaluated, so tests can interleave concurrent callers. */
  beforeTransact?: () => Promise<void>;
  /** Make the next N transactions apply but then reject, as a lost response would. */
  loseResponses = 0;

  private k(key: LedgerKey): string {
    return `${key.pk}\u0000${key.sk}`;
  }

  async get(key: LedgerKey): Promise<LedgerItem | undefined> {
    const v = this.items.get(this.k(key));
    return v ? { ...v } : undefined;
  }

  async transact(ops: LedgerOp[]): Promise<boolean> {
    if (this.beforeTransact) await this.beforeTransact();
    this.transactCalls++;
    // Evaluate every condition against the current state, then apply: nothing awaits in between (atomic in JS).
    const keys = new Set<string>();
    for (const op of ops) {
      const k = this.k(op.key);
      if (keys.has(k)) throw new Error("ledger: two operations on one item in a transaction");
      keys.add(k);
      if (impossible(op)) return false;
      const cur = this.items.get(k);
      switch (op.op) {
        case "create":
          if (cur) return false;
          break;
        case "add": {
          const v = Number(cur?.[op.field] ?? 0);
          if (op.limit !== undefined && v + op.delta > op.limit) return false;
          break;
        }
        case "transition":
          if (!cur || cur[op.field] !== op.from) return false;
          break;
        case "advance": {
          const v = cur?.[op.field];
          if (v !== undefined && Number(v) > op.notAfter) return false;
          break;
        }
      }
    }
    for (const op of ops) {
      const k = this.k(op.key);
      const cur = { ...(this.items.get(k) ?? { pk: op.key.pk, sk: op.key.sk }) };
      switch (op.op) {
        case "create":
          this.items.set(k, { ...op.item, pk: op.key.pk, sk: op.key.sk });
          continue;
        case "add":
          cur[op.field] = Number(cur[op.field] ?? 0) + op.delta;
          break;
        case "transition":
          Object.assign(cur, op.set);
          break;
        case "advance":
          cur[op.field] = op.value;
          break;
      }
      this.items.set(k, cur);
    }
    if (this.loseResponses > 0) {
      this.loseResponses--;
      throw new Error("ledger: response lost (simulated)");
    }
    return true;
  }
}

// ---------------------------------------------------------------- guard

export interface BudgetLimits {
  monthlyCap: Micros;
  dailyAllowance: Micros;
  runCeiling: Micros;
}

export function budgetLimits(b: { monthly_cap_usd: number; per_run_divisor: number; daily_allowance_usd: number }): BudgetLimits {
  const monthlyCap = usdToMicros(b.monthly_cap_usd);
  return { monthlyCap, dailyAllowance: usdToMicros(b.daily_allowance_usd), runCeiling: Math.floor(monthlyCap / b.per_run_divisor) };
}

export type RefusalReason = "run-ceiling" | "daily-allowance" | "monthly-cap" | "duplicate-call" | "invalid-amount" | "ledger-unavailable" | "contention";

export interface Reservation {
  runId: string;
  callId: string;
  amount: Micros;
  month: string;
  day: string;
}

export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: RefusalReason };

/** How a settlement ended: written now, found already settled on the ledger, or not recorded at all. */
export type SettleOutcome = "settled" | "already-settled" | "failed";
export interface SettleResult { outcome: SettleOutcome; overrun: Micros }

export interface Usage {
  month: Micros;
  day: Micros;
  run: Micros;
}

const ID_RE = /^[A-Za-z0-9._-]{1,100}$/;

export const ledgerKeys = {
  month: (m: string): LedgerKey => ({ pk: `budget#month#${m}`, sk: "total" }),
  day: (d: string): LedgerKey => ({ pk: `budget#day#${d}`, sk: "total" }),
  run: (r: string): LedgerKey => ({ pk: `budget#run#${r}`, sk: "total" }),
  call: (r: string, c: string): LedgerKey => ({ pk: `budget#run#${r}`, sk: `call#${c}` }),
};

// Retry immediately after readback: even a zero-delay Effect.retry yields to other writers.
const LEDGER_ATTEMPTS = 4;

// A rejected write may have committed. Only a positive acknowledgement skips readback.
function writeAcknowledged(store: LedgerStore, ops: LedgerOp[]) {
  return Effect.tryPromise(() => store.transact(ops)).pipe(Effect.orElseSucceed(() => false));
}

function readItem(store: LedgerStore, key: LedgerKey) {
  return Effect.tryPromise({ try: () => store.get(key), catch: (cause) => cause });
}

const readUsage = Effect.fnUntraced(function* (store: LedgerStore, now: () => Date, runId: string, month?: string, day?: string) {
  const iso = yield* Effect.try({ try: () => now().toISOString(), catch: (cause) => cause });
  const committed = (key: LedgerKey) => readItem(store, key).pipe(
    Effect.flatMap((item) => Effect.try({ try: () => Number(item?.committed ?? 0), catch: (cause) => cause })),
  );
  return {
    run: yield* committed(ledgerKeys.run(runId)),
    day: yield* committed(ledgerKeys.day(day ?? iso.slice(0, 10))),
    month: yield* committed(ledgerKeys.month(month ?? iso.slice(0, 7))),
  };
});

export class BudgetGuard {
  constructor(
    private readonly store: LedgerStore,
    readonly limits: BudgetLimits,
    private readonly now: () => Date,
    /** Unique per invocation: tells "my lost-response retry" apart from "another invocation reusing the call ID". */
    private readonly nonce: string,
  ) {}

  /** Reserve `amount` µUSD for one model call. The call MUST NOT be made unless this returns ok. */
  async reserve(runId: string, callId: string, amount: Micros): Promise<ReserveResult> {
    if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, reason: "invalid-amount" };
    if (!ID_RE.test(runId) || !ID_RE.test(callId)) return { ok: false, reason: "invalid-amount" };
    if (amount > this.limits.runCeiling) return { ok: false, reason: "run-ceiling" };
    if (amount > this.limits.dailyAllowance) return { ok: false, reason: "daily-allowance" };
    if (amount > this.limits.monthlyCap) return { ok: false, reason: "monthly-cap" };
    const iso = this.now().toISOString();
    const month = iso.slice(0, 7);
    const day = iso.slice(0, 10);
    const reservation: Reservation = { runId, callId, amount, month, day };
    const ops: LedgerOp[] = [
      { op: "create", key: ledgerKeys.call(runId, callId), item: { state: "reserved", amount, month, day, nonce: this.nonce, at: iso } },
      { op: "add", key: ledgerKeys.run(runId), field: "committed", delta: amount, limit: this.limits.runCeiling },
      { op: "add", key: ledgerKeys.day(day), field: "committed", delta: amount, limit: this.limits.dailyAllowance },
      { op: "add", key: ledgerKeys.month(month), field: "committed", delta: amount, limit: this.limits.monthlyCap },
    ];
    const unavailable = Effect.mapError(() => "ledger-unavailable" as const);
    const reserve = Effect.gen({ self: this }, function* (): Effect.gen.Return<Reservation, RefusalReason> {
      for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt++) {
        if (yield* writeAcknowledged(this.store, ops)) return reservation;
        const existing = yield* readItem(this.store, ledgerKeys.call(runId, callId)).pipe(unavailable);
        const counters = yield* readUsage(this.store, () => this.now(), runId, month, day).pipe(unavailable);
        if (existing) {
          if (existing.nonce === this.nonce && existing.state === "reserved" && existing.amount === amount) return reservation;
          return yield* Effect.fail("duplicate-call" as const);
        }
        if (counters.run + amount > this.limits.runCeiling) return yield* Effect.fail("run-ceiling" as const);
        if (counters.day + amount > this.limits.dailyAllowance) return yield* Effect.fail("daily-allowance" as const);
        if (counters.month + amount > this.limits.monthlyCap) return yield* Effect.fail("monthly-cap" as const);
        // Only retry if nothing visible explains the failed condition.
      }
      return yield* Effect.fail("contention" as const);
    });
    return Effect.runPromise(reserve.pipe(
      Effect.match({
        onSuccess: (reservation): ReserveResult => ({ ok: true, reservation }),
        onFailure: (reason): ReserveResult => ({ ok: false, reason }),
      }),
    ));
  }

  /**
   * Replace the reservation with the actual cost. Idempotent: a second settle of the same reservation is a no-op.
   * Settlement is never refused — real spend must always be recorded, even above the limits.
   * `already-settled` means the ledger shows this reservation settled (by this call after a lost response, or by an
   * earlier one); `failed` means every attempt failed and the worst-case reservation stays booked.
   */
  async settle(r: Reservation, actual: Micros): Promise<SettleResult> {
    if (!Number.isSafeInteger(actual) || actual < 0) throw new Error("budget: actual cost must be a non-negative integer of µUSD");
    const delta = actual - r.amount;
    const ops: LedgerOp[] = [
      { op: "transition", key: ledgerKeys.call(r.runId, r.callId), field: "state", from: "reserved", set: { state: "settled", actual, settled_at: this.now().toISOString() } },
      { op: "add", key: ledgerKeys.run(r.runId), field: "committed", delta },
      { op: "add", key: ledgerKeys.day(r.day), field: "committed", delta },
      { op: "add", key: ledgerKeys.month(r.month), field: "committed", delta },
    ];
    const overrun = Math.max(0, delta);
    const outcome = await Effect.runPromise(Effect.gen({ self: this }, function* (): Effect.gen.Return<SettleOutcome> {
      for (let attempt = 0; attempt < LEDGER_ATTEMPTS; attempt++) {
        if (yield* writeAcknowledged(this.store, ops)) return "settled";
        // Only a rejected read is retryable; a synchronous port exception still escapes.
        const pending = this.store.get(ledgerKeys.call(r.runId, r.callId));
        const read = yield* Effect.result(Effect.tryPromise(() => pending));
        if (read._tag === "Success" && read.success?.state === "settled") return "already-settled";
      }
      // Could not settle: the worst-case reservation stays booked.
      return "failed";
    }));
    return { outcome, overrun };
  }

  async read(runId: string, month?: string, day?: string): Promise<Usage> {
    return Effect.runPromise(readUsage(this.store, () => this.now(), runId, month, day));
  }
}
