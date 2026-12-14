import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import type { VersionedObjectStore } from "../lib/ports.ts";

/** Only conditional writes to the queue-ci/ prefix, never audit records. */
export interface QueueCheckpoint {
  bucket: string;
  store: Pick<VersionedObjectStore, "putIfAbsent" | "putIfMatch" | "getVersioned">;
}

/** A queue attempt is ordered by workflow run number, then rerun attempt, never by ID. */
export type QueueAttempt = { id: number; run_number: number; run_attempt: number };
type Reservation = QueueAttempt & { owner: string | null; until: number };
type Revocation = { revoked: true; published?: true; corrections?: number[] };
type QueueState = Reservation | { empty: true } | Revocation;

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

async function readQueueState({ bucket, store }: QueueCheckpoint, key: string) {
  const object = await store.getVersioned(bucket, key);
  if (!object) throw new Error("hygiene: missing queue reservation");
  const state: QueueState = JSON.parse(object.body.toString());
  if (typeof object.etag !== "string" || !object.etag.trim() || object.etag.trim() === "*" ||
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
    return { state, etag: object.etag };
  }
  if ("empty" in state) {
    if (state.empty !== true || Object.keys(state).length !== 1) throw new Error("hygiene: invalid empty queue checkpoint");
    return { state, etag: object.etag };
  }
  // Older releases retained the owner's UUID with until: 0.
  if ("published" in state || "corrections" in state || !validAttempt(state) || !Number.isSafeInteger(state.until) || state.until < 0 ||
    (state.owner === null ? state.until !== 0 : typeof state.owner !== "string" || !ownerUuid.test(state.owner))) {
    throw new Error("hygiene: invalid queue reservation");
  }
  return { state, etag: object.etag };
}

function queueCheckpointKey(sha: string) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error("hygiene: invalid queue attempt");
  }
  return `queue-ci/${sha}.json`;
}

async function writeQueueState(checkpoint: QueueCheckpoint, sha: string, update: Reservation | { revoked: true }) {
  const { bucket, store } = checkpoint;
  const key = queueCheckpointKey(sha);
  const body = JSON.stringify(update);
  if (await store.putIfAbsent(bucket, key, body)) return key;
  // A release or another observation can win the CAS. Re-evaluate its identity before retrying.
  for (let tries = 0; tries < 4; tries++) {
    const { state, etag } = await readQueueState(checkpoint, key);
    if ("revoked" in state) return undefined;
    if (!("revoked" in update) && !("empty" in state)) {
      const order = compareAttempts(update, state);
      if (order < 0 || (order === 0 && update.owner === null)) return undefined;
      if (order === 0 && state.until > Date.now()) throw new Error("hygiene: queue attempt already being verified");
    }
    if (await store.putIfMatch(bucket, key, body, etag)) return key;
  }
  throw new Error("hygiene: queue reservation changed");
}

async function advanceQueueAttempt(checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt, owner: string | null) {
  if (!validAttempt(attempt)) throw new Error("hygiene: invalid queue attempt");
  const { id, run_number, run_attempt } = attempt;
  // Longer than hygiene's 180 s invocation timeout (infra/modules/github-app-broker, fn_settings); a crashed writer
  // cannot block a retry for longer than this.
  const reservation: Reservation = { id, run_number, run_attempt, owner, until: owner ? Date.now() + 240_000 : 0 };
  const key = await writeQueueState(checkpoint, sha, reservation);
  return key ? { key, reservation } : undefined;
}

/** Fence this synthetic SHA and its reruns until checkpoint expiration (seven days). */
export async function revokeQueueEntry(checkpoint: QueueCheckpoint, sha: string): Promise<void> {
  await writeQueueState(checkpoint, sha, { revoked: true });
}

/** Read queue revocation status without requiring permission to list missing keys. */
export async function queueRevocationStatus(checkpoint: QueueCheckpoint, sha: string): Promise<"active" | "pending" | "published"> {
  const key = queueCheckpointKey(sha);
  await checkpoint.store.putIfAbsent(checkpoint.bucket, key, JSON.stringify({ empty: true }));
  const { state } = await readQueueState(checkpoint, key);
  if (!("revoked" in state)) return "active";
  return state.published ? "published" : "pending";
}

async function updateRevocation(checkpoint: QueueCheckpoint, sha: string, update: (state: Revocation) => Revocation) {
  const key = queueCheckpointKey(sha);
  for (let tries = 0; tries < 4; tries++) {
    const { state, etag } = await readQueueState(checkpoint, key);
    if (!("revoked" in state)) throw new Error("hygiene: queue entry is not revoked");
    const next = update(state);
    if (next === state || await checkpoint.store.putIfMatch(checkpoint.bucket, key, JSON.stringify(next), etag)) return;
  }
  throw new Error("hygiene: queue revocation changed");
}

/** Mark a pending queue revocation published only after the failure POST succeeds. */
export async function markRevocationPublished(checkpoint: QueueCheckpoint, sha: string): Promise<void> {
  await updateRevocation(checkpoint, sha, state => state.published ? state : { ...state, published: true });
}

/** Track corrections separately from the failure POST so a stale Checks listing cannot settle them. */
export async function setQueueCorrection(checkpoint: QueueCheckpoint, sha: string, id: number, pending: boolean) {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("hygiene: invalid queue correction ID");
  await updateRevocation(checkpoint, sha, state => {
    const ids = state.corrections ?? [];
    if (ids.includes(id) === pending) return state;
    return { ...state, corrections: pending ? [...ids, id] : ids.filter(item => item !== id) };
  });
}

/** Never use stored IDs alone as authorization to PATCH a check. */
export async function pendingQueueCorrections(checkpoint: QueueCheckpoint, sha: string) {
  const { state } = await readQueueState(checkpoint, queueCheckpointKey(sha));
  if (!("revoked" in state)) throw new Error("hygiene: queue entry is not revoked");
  return state.corrections ?? [];
}
/** Record a newer queue attempt without taking a lease or disturbing an equal or newer writer. */
export async function recordQueueAttempt(checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt): Promise<void> {
  await advanceQueueAttempt(checkpoint, sha, attempt, null);
}

/** Hold the queue lease until publication and any superseded-success correction have settled. */
export function withQueueAttempt<A>(
  checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt,
  publish: (currentOwner: () => Promise<boolean>) => Promise<A>,
): Effect.Effect<A | undefined, unknown> {
  const acquire = Effect.tryPromise({ try: () => reserveQueueAttempt(checkpoint, sha, attempt), catch: error => error });
  return Effect.acquireUseRelease(
    acquire,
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

/** Serialize queue attempt verification; stale attempts cannot claim even a released lease. */
export async function reserveQueueAttempt(checkpoint: QueueCheckpoint, sha: string, attempt: QueueAttempt) {
  const acquired = await advanceQueueAttempt(checkpoint, sha, attempt, randomUUID());
  if (!acquired) return undefined;
  const { key, reservation } = acquired;
  function owns(state: QueueState): state is Reservation {
    if ("revoked" in state || "empty" in state) return false;
    return compareAttempts(reservation, state) === 0 && state.owner === reservation.owner && state.until === reservation.until;
  }
  return {
    async current() {
      const { state } = await readQueueState(checkpoint, key);
      return owns(state) && state.until > Date.now();
    },
    async release() {
      const { state, etag } = await readQueueState(checkpoint, key);
      if (owns(state)) {
        const body = JSON.stringify({ ...reservation, owner: null, until: 0 });
        await checkpoint.store.putIfMatch(checkpoint.bucket, key, body, etag);
      }
    },
  };
}
