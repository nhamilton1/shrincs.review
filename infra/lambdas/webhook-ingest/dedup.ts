// S3-backed DedupStore for webhook-ingest (ADR 5026). Keys, all under `dedup/<sha256(body)>/`:
//   done            — written last, after every route completed (create-only, If-None-Match: *)
//   route/<route>   — one per completed route (create-only, If-None-Match: *)
//   lock            — `{at, owner}` processing lock; created with `If-None-Match: *`, taken over atomically on
//                     TTL expiry with ETag CAS (`If-Match`), and released conditionally only by its owner.
// Raw payloads live separately under `audit/` and are write-once (never deleted by webhook-ingest).
// IAM: s3:GetObject, s3:PutObject, s3:DeleteObject on dedup/*, and s3:ListBucket (prefix dedup/) so a missing key reads
// as 404 rather than 403.
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import type { ObjectStore, VersionedObjectStore } from "../lib/ports.ts";
import type { DedupStore, Route } from "./core.ts";

export const DEDUP_PREFIX = "dedup/";

// Only a resolved false or missing object signals contention or absence. Preserve port failures verbatim.
function lockRequest<A>(request: () => Promise<A>) {
  return Effect.tryPromise({ try: request, catch: (cause) => cause });
}

function isVersioned(store: ObjectStore): store is VersionedObjectStore {
  return typeof (store as Partial<VersionedObjectStore>).getVersioned === "function"
    && typeof (store as Partial<VersionedObjectStore>).putIfMatch === "function";
}

function parseLock(raw: Buffer | undefined): { at: number; owner?: string } {
  try {
    const j = JSON.parse(raw?.toString("utf8") ?? "{}") as { at?: unknown; owner?: unknown };
    return {
      at: Number(j.at) || 0,
      owner: typeof j.owner === "string" && j.owner.length > 0 ? j.owner : undefined,
    };
  } catch {
    return { at: 0 };
  }
}

export class S3Dedup implements DedupStore {
  /** Body hash → owner token held by this S3Dedup instance, so release() never clobbers another worker's lock. */
  private readonly owners = new Map<string, string>();

  constructor(
    private readonly store: ObjectStore,
    private readonly bucket: string,
    /** Must exceed the function timeout. */
    private readonly lockTtlMs = 120_000,
    private readonly now: () => number = Date.now,
  ) {}

  private key(h: string, rest: string): string {
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("dedup: bad body hash");
    return `${DEDUP_PREFIX}${h}/${rest}`;
  }

  async isDone(h: string): Promise<boolean> {
    return (await this.store.get(this.bucket, this.key(h, "done"))) !== undefined;
  }

  acquire(h: string): Promise<boolean> {
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      const key = this.key(h, "lock");
      const owner = randomUUID();
      const body = JSON.stringify({ at: this.now(), owner });
      const { store, bucket } = this;
      const create = lockRequest(() => store.putIfAbsent(bucket, key, body, { contentType: "application/json" }));
      let acquired = yield* create;
      if (!acquired && isVersioned(store)) {
        const cur = yield* lockRequest(() => store.getVersioned(bucket, key));
        if (!cur) {
          // The lock vanished: try the same conditional create once, with the original timestamp and owner.
          acquired = yield* create;
        } else {
          const { at } = parseLock(cur.body);
          if (this.now() - at < this.lockTtlMs) return false;
          // Only the observed expired version may be replaced. A competing takeover resolves false.
          acquired = yield* lockRequest(() => store.putIfMatch(bucket, key, body, cur.etag, { contentType: "application/json" }));
        }
      }
      if (acquired) this.owners.set(h, owner);
      return acquired;
    }));
  }

  release(h: string): Promise<void> {
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      const owner = this.owners.get(h);
      this.owners.delete(h);
      if (!owner) return;
      const key = this.key(h, "lock");
      const { store, bucket } = this;
      if (isVersioned(store)) {
        const cur = yield* lockRequest(() => store.getVersioned(bucket, key));
        if (!cur || parseLock(cur.body).owner !== owner) return;
        const deleteIfMatch = store.deleteIfMatch;
        if (deleteIfMatch) {
          yield* lockRequest(() => deleteIfMatch.call(store, bucket, key, cur.etag));
          return;
        }
      }
      yield* lockRequest(() => store.delete(bucket, key));
    }));
  }

  async routeDone(h: string, route: Route): Promise<boolean> {
    return (await this.store.get(this.bucket, this.key(h, `route/${route}`))) !== undefined;
  }

  async markRoute(h: string, route: Route): Promise<void> {
    await this.store.putIfAbsent(this.bucket, this.key(h, `route/${route}`), JSON.stringify({ at: this.now() }), { contentType: "application/json" });
  }

  async finish(h: string): Promise<void> {
    await this.store.putIfAbsent(this.bucket, this.key(h, "done"), JSON.stringify({ at: this.now() }), { contentType: "application/json" });
  }
}
