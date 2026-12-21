import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { deserialize, serialize } from "node:v8";
import { parseFrontMatter } from "./frontmatter.ts";
import type { PinFrontMatter, RecordFile } from "./model.ts";
import type { Policy } from "./policy.ts";
import type { RecordKind } from "./schema.ts";
import { type PrecheckedRecord, streamChecksWhileLoading } from "./validate.ts";

/** Only compact records and their per-record checks cross the worker boundary. */
export type CheckedRecord = { rec: RecordFile<unknown>; pre?: PrecheckedRecord } | { error: Error };

interface RecordBatch {
  offset: number;
  items: { abs: string; rel: string; kind?: RecordKind }[];
  path?: string;
}

const { pins, policy, cache } = workerData as { pins: PinFrontMatter[]; policy: Policy; cache?: string };
const streamed = streamChecksWhileLoading(pins, policy);
function validCachedRows(rows: CheckedRecord[], items: RecordBatch["items"]): boolean {
  return (
    rows.length === items.length &&
    rows.every((row, i) => "rec" in row && row.rec.path === items[i]!.rel && (items[i]!.kind === undefined || row.pre !== undefined))
  );
}
parentPort!.on("message", ({ offset, items, path }: RecordBatch) => {
  if (path) {
    try {
      // Preserve undefined, non-finite YAML numbers and lone surrogates exactly.
      const rows = deserialize(readFileSync(path)) as CheckedRecord[];
      if (validCachedRows(rows, items)) {
        parentPort!.postMessage({ offset, rows, hit: true });
        return;
      }
    } catch { /* Missing or unreadable cache: check the original files below. */ }
  }
  const files = items.map(({ abs }) => {
    try { return readFileSync(abs); } catch (e) { return e as Error; }
  });
  if (!path && cache && files.every(file => Buffer.isBuffer(file))) {
    const hash = createHash("sha256");
    for (const [i, file] of files.entries()) {
      const { rel, kind } = items[i]!;
      hash.update(JSON.stringify([rel, kind, file.length])).update(file);
    }
    path = join(cache, hash.digest("hex"));
    try {
      // Preserve undefined, non-finite YAML numbers and lone surrogates exactly.
      const rows = deserialize(readFileSync(path)) as CheckedRecord[];
      if (validCachedRows(rows, items)) {
        parentPort!.postMessage({ offset, rows, hit: true });
        return;
      }
    } catch { /* Missing or unreadable cache: check the original bytes below. */ }
  }
  const rows = items.map(({ rel, kind }, i): CheckedRecord => {
    try {
      const file = files[i]!;
      if (file instanceof Error) throw file;
      const { data, body } = parseFrontMatter(file.toString("utf8"), rel);
      const rec = { path: rel, data, body };
      streamed.onRecord(rec, kind);
      return { rec, pre: streamed.results.get(rec) };
    } catch (e) {
      return { error: e as Error };
    }
  });
  streamed.pinIssuesByPath.clear();
  if (path && rows.every(row => "rec" in row)) {
    try { writeFileSync(path, serialize(rows)); } catch { /* Cache writes are optional. */ }
  }
  parentPort!.postMessage({ offset, rows, hit: false });
});
