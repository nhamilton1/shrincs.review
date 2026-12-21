// Content-addressed data export (REQ-1303, 03 §2.3 A): dist/data/content/<sha256>.json + dist/data/content-manifest.json.
import {
  activity, findings, graveyard, nodeIndex, outcomes, policy, protocol, repo, sha256, snapshot, snapshotTime, tasks, allPeopleIds, personInfo,
} from "./data.ts";
import { STRATA, digestShards, knowledgeAtlas, topicFingerprint } from "./atlas.ts";
import { isPrimaryShard, isSampledBuild, sampleNodeEntries } from "./route-partition.ts";
import { snapshotLedgerEntryCount, snapshotLedgerMaxSeq } from "./snapshot-freshness.ts";

export interface ExportFile {
  name: string;
  description: string;
  sha256: string;
  path: string;
  bytes: number;
  records: number;
  body: string;
}

export const EXPORT_SHARD_MAX_RECORDS = 10_000;
export const EXPORT_SHARD_MAX_BYTES = 48 * 1024 * 1024;

function file(name: string, description: string, data: unknown[]): ExportFile {
  // Keep volatile snapshot metadata in content-manifest.json only so unchanged shards retain stable SHA-256 filenames.
  const payload = {
    name,
    records: data,
  };
  const body = `${JSON.stringify(payload)}\n`;
  const h = sha256(body);
  return { name, description, sha256: h, path: `/data/content/${h}.json`, bytes: Buffer.byteLength(body), records: data.length, body };
}

export function shardedFiles(
  name: string,
  description: string,
  data: unknown[],
  maxRecords = EXPORT_SHARD_MAX_RECORDS,
  maxBytes = EXPORT_SHARD_MAX_BYTES,
): ExportFile[] {
  const chunks: unknown[][] = [];
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ name: `${name}-part-999`, records: [] })) + 1;
  let current: unknown[] = [];
  let currentBytes = envelopeBytes;

  for (const row of data) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row));
    const added = rowBytes + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && (current.length >= maxRecords || currentBytes + added > maxBytes)) {
      chunks.push(current);
      current = [row];
      currentBytes = envelopeBytes + rowBytes;
    } else {
      current.push(row);
      currentBytes += added;
    }
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);

  if (chunks.length === 1) return [file(name, description, chunks[0]!)];
  const total = chunks.length;
  return chunks.map((slice, i) => {
    const partName = i === 0 ? name : `${name}-part-${i + 1}`;
    return file(partName, `${description} (part ${i + 1} of ${total}).`, slice);
  });
}

const strip = <T extends { body?: string }>(x: T): Omit<T, "body"> => {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(x)) {
    if (k !== "body") out[k] = (x as Record<string, unknown>)[k];
  }
  return out as Omit<T, "body">;
};

const nodeExportRows = !isPrimaryShard()
  ? []
  : (isSampledBuild ? sampleNodeEntries([...nodeIndex.values()]) : [...nodeIndex.values()]).map((n) => ({
      id: n.id, type: n.type, path: n.path, data: n.data, body_bytes: n.bodyBytes ?? Buffer.byteLength(n.body),
    }));

export const exportFiles: ExportFile[] = !isPrimaryShard() ? [] : [
  ...shardedFiles(
    "findings",
    "Every finding record (front matter and metadata; full Markdown bodies live on the record pages and in git) with its reviews, decisions, withdrawal and evidence list, plus the derived outcome.",
    repo.findings.map((b) => ({
      finding: strip(b.finding),
      reviews: b.reviews.map(strip),
      decisions: b.decisions.map(strip),
      withdrawal: b.withdrawal ? strip(b.withdrawal) : null,
      evidence: b.evidence,
      outcome: outcomes.get(b.finding.data.id) ?? null,
    })),
  ),
  file("findings-index", "Index rows shown on /findings, including intake records without a merged finding.",
    findings.map((f) => ({ id: f.id, title: f.title, finding_type: f.finding_type, state: f.state, claimed: f.claimed, verified: f.verified, targets: f.targets, authors: f.authors, source: f.source, ...(f.misalignment_origin ? { misalignment_origin: f.misalignment_origin } : {}) }))),
  ...shardedFiles("nodes", "All indexed records, including graph nodes, tasks, pins, findings, reviews, coverage notes, decisions, leads and graveyard files (front matter and metadata; full Markdown bodies live on the record pages and in git).", nodeExportRows),
  ...shardedFiles("tasks", "Task board rows: definitions joined with live slot state.", tasks.map(({ data: _d, ...t }) => t)),
  file("pins", "Baseline pin files.", repo.pins),
  ...shardedFiles("graveyard", "Derived and submitted graveyard entries.", graveyard),
  file("people", "People with their public facts.", allPeopleIds().map((id) => personInfo(id))),
  file("governance", "Maintainer roster, badges, tier overrides and conflicts register.", [repo.governance]),
  ...shardedFiles("activity", "Activity feed items.", activity),
  file("policy-versions", "Versions of every policy file used for this build.", Object.entries(policy).map(([k, v]) => ({ policy: k, version: (v as { version?: string }).version ?? null }))),
  file("protocol", "Protocol versions mirrored on this site.", protocol.versions.map((v) => ({ version: v.version, sha256: v.sha256 }))),
  file("web-atlas", "4-stratum Distributed Knowledge Web overview with segregated counts and content-addressed topic pointers.",
    STRATA.map((s) => {
      const st = knowledgeAtlas.strata[s];
      return {
        ...st,
        topics: st.topic_ids.map((id) => {
          const t = knowledgeAtlas.topics.get(id)!;
          return { id: t.id, slug: t.slug, title: t.title, risk_score: t.risk_score, invariant_score: t.invariant_score, freshness: t.freshness, sha256: topicFingerprint(t) };
        }),
      };
    })),
  file("web-topics", "Synthesized Knowledge Web topics across all 4 strata: Breaks, Holds, Amnesty-Upgraded graveyard items, and Open Frontier.",
    [...knowledgeAtlas.topics.values()].map((t) => ({ ...t, sha256: topicFingerprint(t) }))),
  file("web-shards", "Deterministic conflict-free Map digest shards and their live Merkle input roots.", digestShards),
];

export const manifestBody = `${JSON.stringify({
  schema: "shrincs-content-manifest/1",
  generated_from_snapshot: snapshotTime,
  ledger_entry_count: snapshotLedgerEntryCount(snapshot),
  ledger_max_seq: snapshotLedgerMaxSeq(snapshot),
  baseline: repo.baselineCurrent,
  files: exportFiles.map(({ body: _b, ...f }) => f),
}, null, 1)}\n`;
