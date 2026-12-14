// Pass admission (01 REQ-801, §17 row 12; 03 §2.3 C; threat A-10 "orchestrator event storm").
// Hourly scheduled passes plus debounced event passes: at most 1 event pass per 30 minutes, at most 24 event passes
// and 48 passes in total per UTC day. Admission is one conditional ledger transaction, so concurrent triggers and
// Lambda retries can't exceed the limits, and a retried trigger with the same run ID is recognised as a duplicate.
import type { UnknownError } from "effect/Cause";
import * as Effect from "effect/Effect";
import type { LedgerKey, LedgerOp, LedgerStore } from "./budget.ts";
import type { OrchestratorPolicy } from "./policy.ts";

export type Trigger = { kind: "scheduled"; at: Date } | { kind: "event"; at: Date };

export type AdmitResult =
  | { ok: true; runId: string }
  | { ok: false; runId: string; reason: "duplicate-pass" | "debounced" | "daily-event-cap" | "daily-total-cap" | "ledger-unavailable" };

const compact = (d: Date) => d.toISOString().replace(/[-:]/g, "").slice(0, 13); // YYYYMMDDTHHMM → "20261210T1330"

/** Scheduled runs are named by hour (a retried invocation of the same hour is a duplicate); event runs by minute. */
export function runIdFor(t: Trigger): string {
  return t.kind === "scheduled" ? `sched-${compact(t.at).slice(0, 11)}` : `event-${compact(t.at)}`;
}

export const passKeys = {
  pass: (runId: string): LedgerKey => ({ pk: `pass#${runId}`, sk: "run" }),
  total: (day: string): LedgerKey => ({ pk: `passes#day#${day}`, sk: "total" }),
  events: (day: string): LedgerKey => ({ pk: `passes#day#${day}`, sk: "event" }),
  lastEvent: (): LedgerKey => ({ pk: "passes#event", sk: "last" }),
};

/** Resolve an ambiguous pass admission by nonce without repeating the transaction. */
export async function admitPass(store: LedgerStore, policy: OrchestratorPolicy, t: Trigger, nonce: string): Promise<AdmitResult> {
  const runId = runIdFor(t);
  const day = t.at.toISOString().slice(0, 10);
  const nowMs = t.at.getTime();
  const c = policy.cadence;
  const ops: LedgerOp[] = [
    { op: "create", key: passKeys.pass(runId), item: { kind: t.kind, at: t.at.toISOString(), nonce } },
    { op: "add", key: passKeys.total(day), field: "count", delta: 1, limit: c.max_total_passes_per_day },
  ];
  if (t.kind === "event") {
    ops.push({ op: "add", key: passKeys.events(day), field: "count", delta: 1, limit: c.max_event_passes_per_day });
    ops.push({ op: "advance", key: passKeys.lastEvent(), field: "at_ms", value: nowMs, notAfter: nowMs - c.event_debounce_minutes * 60_000 });
  }
  const admitted: AdmitResult = { ok: true, runId };
  const unavailable: AdmitResult = { ok: false, runId, reason: "ledger-unavailable" };
  const read = (key: LedgerKey) => Effect.tryPromise(() => store.get(key));
  const recover = Effect.gen(function* (): Effect.gen.Return<AdmitResult, UnknownError> {
    const existing = yield* read(passKeys.pass(runId));
    if (existing) return existing.nonce === nonce ? admitted : { ok: false, runId, reason: "duplicate-pass" };
    const total = Number((yield* read(passKeys.total(day)))?.count ?? 0);
    if (total + 1 > c.max_total_passes_per_day) return { ok: false, runId, reason: "daily-total-cap" };
    if (t.kind === "event") {
      const events = Number((yield* read(passKeys.events(day)))?.count ?? 0);
      if (events + 1 > c.max_event_passes_per_day) return { ok: false, runId, reason: "daily-event-cap" };
      return { ok: false, runId, reason: "debounced" };
    }
    return unavailable;
  }).pipe(
    // The original read boundary also covers exceptions interpreting ledger values.
    Effect.catchCause(() => Effect.succeed(unavailable)),
  );
  return Effect.runPromise(Effect.tryPromise(() => store.transact(ops)).pipe(
    Effect.orElseSucceed(() => false),
    Effect.flatMap((ok) => ok ? Effect.succeed(admitted) : recover),
  ));
}
