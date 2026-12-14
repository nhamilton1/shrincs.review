import { randomUUID } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { VersionedObjectStore } from "../lib/ports.ts";

/** Only conditional writes to the queue-ci/ prefix, never audit records. */
export interface QueueCheckpoint {
  bucket: string;
  store: Pick<VersionedObjectStore, "putIfAbsent" | "putIfMatch" | "getVersioned">;
}

/** A queue attempt is ordered by workflow run number, then rerun attempt, never by ID. */
export type QueueAttempt = { id: number; run_number: number; run_attempt: number };
export interface QueueAttemptLease {
  current(): Promise<boolean>;
  release(): Promise<void>;
}
type Reservation = QueueAttempt & { owner: string | null; until: number };
type Revocation = { revoked: true; published?: true; corrections?: number[] };
type QueueState = Reservation | { empty: true } | Revocation;

const QUEUE_LEASE_TTL_MS = 360_000;

function port<A>(call: () => Promise<A>): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: call, catch: error => error });
}

function validAttempt(attempt: QueueAttempt) {
  return typeof attempt === "object" && attempt !== null &&
    [attempt.id, attempt.run_number, attempt.run_attempt].every(n => Number.isSafeInteger(n) && n > 0);
}

function compareAttempts(attempt: QueueAttempt, state: QueueAttempt) {
  if ((attempt.run_number === state.run_number) !== (attempt.id === state.id)) {
    throw new Error("hygiene: conflicting queue run IDs");
  }
  return attempt.run_number - state.run_number || attempt.run_attempt - state.run_attempt;
}

const ownerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseQueueState(body: Buffer, etag: string): { state: QueueState; etag: string } {
  const state: QueueState = JSON.parse(body.toString());
  if (typeof etag !== "string" || !etag.trim() || etag.trim() === "*" ||
    typeof state !== "object" || state === null) {
    throw new Error("hygiene: invalid queue reservation");
  }
  if ("revoked" in state) {
    if (state.revoked !== true || ("published" in state && state.published !== true) ||
      ("corrections" in state && (!Array.isArray(state.corrections) ||
        !state.corrections.every(id => Number.isSafeInteger(id) && id > 0))) ||
      Object.keys(state).some(key => !["revoked", "published", "corrections"].includes(key))) {
      throw new Error("hygiene: invalid queue tombstone");
    }
    return { state, etag };
  }
  if ("empty" in state) {
    if (state.empty !== true || Object.keys(state).length !== 1) throw new Error("hygiene: invalid empty queue checkpoint");
    return { state, etag };
  }
  // Older releases retained the owner's UUID with until: 0.
  if ("published" in state || "corrections" in state || !validAttempt(state) || !Number.isSafeInteger(state.until) || state.until < 0 ||
    (state.owner === null ? state.until !== 0 : typeof state.owner !== "string" || !ownerUuid.test(state.owner))) {
    throw new Error("hygiene: invalid queue reservation");
  }
  return { state, etag };
}

const readQueueStateEffect = Effect.fnUntraced(function* ({ bucket, store }: QueueCheckpoint, key: string) {
  const object = yield* port(() => store.getVersioned(bucket, key));
  if (!object) return yield* Effect.fail(new Error("hygiene: missing queue reservation"));
  return yield* Effect.try({ try: () => parseQueueState(object.body, object.etag), catch: error => error });
});

function queueCheckpointKey(sha: string) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("hygiene: invalid queue attempt");
  }
  return `queue-ci/${sha}.json`;
}

const writeQueueStateEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, update: Reservation | { revoked: true },
) {
  const { bucket, store } = checkpoint;
  const key = yield* Effect.try({ try: () => queueCheckpointKey(sha), catch: error => error });
  const body = JSON.stringify(update);
  if (yield* port(() => store.putIfAbsent(bucket, key, body))) return key;
  // A release or another observation can win the CAS. Re-evaluate its identity before retrying.
  for (let tries = 0; tries < 4; tries++) {
    const { state, etag } = yield* readQueueStateEffect(checkpoint, key);
    if ("revoked" in state) return undefined;
    if (!("revoked" in update) && !("empty" in state)) {
      const order = yield* Effect.try({ try: () => compareAttempts(update, state), catch: error => error });
      if (order < 0 || (order === 0 && update.owner === null)) return undefined;
      if (order === 0 && state.until > (yield* Clock.currentTimeMillis)) {
        return yield* Effect.fail(new Error("hygiene: queue attempt already being verified"));
      }
    }
    if (yield* port(() => store.putIfMatch(bucket, key, body, etag))) return key;
  }
  return yield* Effect.fail(new Error("hygiene: queue reservation changed"));
});

const advanceQueueAttemptEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt, owner: string | null,
) {
  if (!validAttempt(attempt)) return yield* Effect.fail(new Error("hygiene: invalid queue attempt"));
  const { id, run_number, run_attempt } = attempt;
  // Longer than hygiene's 300 s invocation timeout (infra/modules/github-app-broker, fn_settings); a crashed writer
  // cannot block a retry for longer than this.
  const now = owner ? yield* Clock.currentTimeMillis : 0;
  const reservation: Reservation = { id, run_number, run_attempt, owner, until: owner ? now + QUEUE_LEASE_TTL_MS : 0 };
  const key = yield* writeQueueStateEffect(checkpoint, sha, reservation);
  return key ? { key, reservation } : undefined;
});

/** Effect workflow that fences this synthetic SHA and its reruns until checkpoint expiration (seven days). */
export const revokeQueueEntryEffect = Effect.fnUntraced(function* (checkpoint: QueueCheckpoint, sha: string): Effect.fn.Return<void, unknown> {
  yield* writeQueueStateEffect(checkpoint, sha, { revoked: true });
});

/** Fence this synthetic SHA and its reruns until checkpoint expiration (seven days). */
export async function revokeQueueEntry(checkpoint: QueueCheckpoint, sha: string): Promise<void> {
  await Effect.runPromise(revokeQueueEntryEffect(checkpoint, sha));
}

/** Effect workflow that reads queue revocation status without requiring permission to list missing keys. */
export const queueRevocationStatusEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string,
): Effect.fn.Return<"active" | "pending" | "published", unknown> {
  const key = yield* Effect.try({ try: () => queueCheckpointKey(sha), catch: error => error });
  yield* port(() => checkpoint.store.putIfAbsent(checkpoint.bucket, key, JSON.stringify({ empty: true })));
  const { state } = yield* readQueueStateEffect(checkpoint, key);
  if (!("revoked" in state)) return "active";
  return state.published ? "published" : "pending";
});

/** Read queue revocation status without requiring permission to list missing keys. */
export async function queueRevocationStatus(checkpoint: QueueCheckpoint, sha: string): Promise<"active" | "pending" | "published"> {
  return Effect.runPromise(queueRevocationStatusEffect(checkpoint, sha));
}

const updateRevocationEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, update: (state: Revocation) => Revocation,
) {
  const key = yield* Effect.try({ try: () => queueCheckpointKey(sha), catch: error => error });
  for (let tries = 0; tries < 4; tries++) {
    const { state, etag } = yield* readQueueStateEffect(checkpoint, key);
    if (!("revoked" in state)) return yield* Effect.fail(new Error("hygiene: queue entry is not revoked"));
    const next = update(state);
    if (next === state || (yield* port(() => checkpoint.store.putIfMatch(checkpoint.bucket, key, JSON.stringify(next), etag)))) return;
  }
  return yield* Effect.fail(new Error("hygiene: queue revocation changed"));
});

/** Effect workflow that marks a pending queue revocation published only after the failure POST succeeds. */
export const markRevocationPublishedEffect = Effect.fnUntraced(function* (checkpoint: QueueCheckpoint, sha: string): Effect.fn.Return<void, unknown> {
  yield* updateRevocationEffect(checkpoint, sha, state => state.published ? state : { ...state, published: true });
});

/** Mark a pending queue revocation published only after the failure POST succeeds. */
export async function markRevocationPublished(checkpoint: QueueCheckpoint, sha: string): Promise<void> {
  await Effect.runPromise(markRevocationPublishedEffect(checkpoint, sha));
}

/** Effect workflow that tracks queue check corrections separately from the failure POST. */
export const setQueueCorrectionEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, id: number, pending: boolean,
): Effect.fn.Return<void, unknown> {
  if (!Number.isSafeInteger(id) || id <= 0) return yield* Effect.fail(new Error("hygiene: invalid queue correction ID"));
  yield* updateRevocationEffect(checkpoint, sha, state => {
    const ids = state.corrections ?? [];
    if (ids.includes(id) === pending) return state;
    return { ...state, corrections: pending ? [...ids, id] : ids.filter(item => item !== id) };
  });
});

/** Track corrections separately from the failure POST so a stale Checks listing cannot settle them. */
export async function setQueueCorrection(checkpoint: QueueCheckpoint, sha: string, id: number, pending: boolean) {
  await Effect.runPromise(setQueueCorrectionEffect(checkpoint, sha, id, pending));
}

/** Effect workflow that reads pending queue correction IDs for a revoked entry. */
export const pendingQueueCorrectionsEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string,
): Effect.fn.Return<number[], unknown> {
  const key = yield* Effect.try({ try: () => queueCheckpointKey(sha), catch: error => error });
  const { state } = yield* readQueueStateEffect(checkpoint, key);
  if (!("revoked" in state)) return yield* Effect.fail(new Error("hygiene: queue entry is not revoked"));
  return state.corrections ?? [];
});

/** Never use stored IDs alone as authorization to PATCH a check. */
export async function pendingQueueCorrections(checkpoint: QueueCheckpoint, sha: string) {
  return Effect.runPromise(pendingQueueCorrectionsEffect(checkpoint, sha));
}

/** Effect workflow that records a newer queue attempt without taking a lease or disturbing an equal or newer writer. */
export const recordQueueAttemptEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt,
): Effect.fn.Return<void, unknown> {
  yield* advanceQueueAttemptEffect(checkpoint, sha, attempt, null);
});

/** Record a newer queue attempt without taking a lease or disturbing an equal or newer writer. */
export async function recordQueueAttempt(checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt): Promise<void> {
  await Effect.runPromise(recordQueueAttemptEffect(checkpoint, sha, attempt));
}

/** Hold the queue lease until publication and any superseded-success correction have settled. */
export function withQueueAttempt<A>(
  checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt,
  publish: (currentOwner: () => Promise<boolean>) => Promise<A>,
): Effect.Effect<A | undefined, unknown> {
  return Effect.acquireUseRelease(
    reserveQueueAttemptEffect(checkpoint, sha, attempt),
    // These Promise ports cannot be cancelled. Join them even on interruption, and
    // defer rethrowing until after release so a release error still wins as in finally.
    // Async adoption also orders release against revocation started by the publisher.
    lease => Effect.exit(Effect.uninterruptible(Effect.tryPromise({
      try: async () => lease ? publish(lease.current) : undefined,
      catch: error => error,
    }))),
    lease => lease ? Effect.tryPromise({ try: lease.release, catch: error => error }) : Effect.void,
  ).pipe(Effect.flatten);
}

/** Effect workflow that serializes queue attempt verification; stale attempts cannot claim even a released lease. */
export const reserveQueueAttemptEffect = Effect.fnUntraced(function* (
  checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt,
): Effect.fn.Return<QueueAttemptLease | undefined, unknown> {
  const clock = yield* Clock.Clock;
  const acquired = yield* advanceQueueAttemptEffect(checkpoint, sha, attempt, randomUUID());
  if (!acquired) return undefined;
  const { key, reservation } = acquired;
  function owns(state: QueueState): state is Reservation {
    if ("revoked" in state || "empty" in state) return false;
    return compareAttempts(reservation, state) === 0 && state.owner === reservation.owner && state.until === reservation.until;
  }
  const currentEffect = Effect.fnUntraced(function* () {
    const { state } = yield* readQueueStateEffect(checkpoint, key);
    return owns(state) && state.until > clock.currentTimeMillisUnsafe();
  });
  const releaseEffect = Effect.fnUntraced(function* () {
    const { state, etag } = yield* readQueueStateEffect(checkpoint, key);
    if (owns(state)) {
      const body = JSON.stringify({ ...reservation, owner: null, until: 0 });
      yield* port(() => checkpoint.store.putIfMatch(checkpoint.bucket, key, body, etag));
    }
  });
  return {
    current: () => Effect.runPromise(currentEffect()),
    release: () => Effect.runPromise(releaseEffect()),
  };
});

/** Serialize queue attempt verification; stale attempts cannot claim even a released lease. */
export async function reserveQueueAttempt(checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt) {
  return Effect.runPromise(reserveQueueAttemptEffect(checkpoint, sha, attempt));
}
