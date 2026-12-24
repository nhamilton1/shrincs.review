// One copy of a main commit's GitHub tarball in S3, shared by every hygiene instance (2026-12-24).
//
// Each instance keeps the base it validates against in memory and advances it with the compare API, which lists at
// most 300 files. A merge-train push of 300 PRs changes about 300 files, so after every push each warm instance
// downloaded the whole archive from GitHub again: 353 downloads of 442 MB in 20 minutes, about 36 s each. Now the
// first instance to need a commit uploads the bytes it downloaded, and the others read them from S3 in-region.
//
// The copy is addressed by commit SHA and is the GitHub tarball of that commit, byte for byte: an instance only
// uploads what it downloaded from GitHub for that SHA and unpacked without error. It is read with the same tar limits.
// A copy is never replaced: the upload is a single PUT with `If-None-Match: *`, and the bucket policy refuses any
// PutObject without it, so an instance that went wrong cannot overwrite the copy the others read.
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import * as Effect from "effect/Effect";
import type { S3ObjectStoreEffect } from "../lib/aws/s3.ts";

/** Base archives shared by all instances, keyed by commit SHA. */
export interface SharedArchives {
  /** The archive of `sha`, or undefined when there is none yet. */
  get(sha: string): Effect.Effect<ReadableStream<Uint8Array> | undefined, unknown>;
  /** Stores the archive of `sha` from a local file, unless there is one already (which is never replaced). */
  put(sha: string, file: string): Effect.Effect<"stored" | "present", unknown>;
}

const SHA = /^[a-f0-9]{40}$/;

export function sharedArchiveKey(sha: string): string {
  if (!SHA.test(sha)) throw new Error("shared archive: not a commit SHA");
  return `archives/${sha}.tar.gz`;
}

type Store = Pick<S3ObjectStoreEffect, "getStreamEffect" | "putIfAbsentEffect">;

/** `SharedArchives` in an S3 bucket (`BASE_ARCHIVE_BUCKET`), which expires objects after a few days. */
export function s3SharedArchives(store: Store, bucket: string): SharedArchives {
  return {
    get: (sha) =>
      Effect.suspend(() => store.getStreamEffect(bucket, sharedArchiveKey(sha))).pipe(Effect.map((o) => o?.body)),
    put: (sha, file) =>
      Effect.gen(function* () {
        const key = sharedArchiveKey(sha);
        // One PUT (the compressed limit is 1 GiB, under S3's 5 GB): instances that missed together all try, the first wins.
        const body = yield* Effect.try({ try: () => readFileSync(file), catch: (e) => e });
        const stored = yield* store.putIfAbsentEffect(bucket, key, body, { contentType: "application/gzip" });
        return stored ? ("stored" as const) : ("present" as const);
      }),
  };
}

/** Passes `src` through unchanged and writes every chunk to `file`; the file is complete once the source is. */
export async function* teeToFile(src: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>, file: string): AsyncGenerator<Uint8Array> {
  const fd = openSync(file, "w", 0o600);
  try {
    for await (const chunk of src as AsyncIterable<Uint8Array>) {
      for (let off = 0; off < chunk.length; ) off += writeSync(fd, chunk, off);
      yield chunk;
    }
  } finally {
    closeSync(fd);
  }
}
