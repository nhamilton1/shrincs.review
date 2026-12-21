import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../..");
const FIXTURE_CONTENT = join(REPO_ROOT, "tests/fixtures/content");
const FIXTURE_SNAPSHOT = join(REPO_ROOT, "tests/fixtures/api-snapshot.json");
const EXPORT_MODULE = join(REPO_ROOT, "site/src/lib/export.ts");

interface ExportRun {
  files: { name: string; sha256: string; path: string; body: string }[];
  manifest: {
    schema: string;
    generated_from_snapshot: string;
    ledger_entry_count: number;
    ledger_max_seq: number | null;
    files: { name: string; sha256: string; path: string; bytes: number; records: number }[];
  };
}

function runExportWithSnapshot(snapshotPath: string): ExportRun {
  const script = `
    import { exportFiles, manifestBody } from ${JSON.stringify(EXPORT_MODULE)};
    process.stdout.write(JSON.stringify({
      files: exportFiles.map((f) => ({ name: f.name, sha256: f.sha256, path: f.path, body: f.body })),
      manifest: JSON.parse(manifestBody),
    }));
  `;
  const stdout = execFileSync("bun", ["-e", script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CONTENT_ROOT: FIXTURE_CONTENT,
      API_SNAPSHOT: snapshotPath,
      SITE_SHARD_COUNT: "1",
      SITE_SHARD_INDEX: "0",
      SITE_SAMPLE_ROUTES: "0",
    },
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
  return JSON.parse(stdout) as ExportRun;
}

describe("content-addressed data exports", () => {
  it("keeps shard SHA-256 hashes stable across snapshot metadata ticks while updating content-manifest.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "site-export-test-"));
    try {
      const base = JSON.parse(readFileSync(FIXTURE_SNAPSHOT, "utf8")) as Record<string, unknown>;
      const snapA = join(dir, "snap-a.json");
      const snapB = join(dir, "snap-b.json");

      writeFileSync(
        snapA,
        JSON.stringify({
          ...base,
          generated_at: "2026-12-16T10:03:00Z",
          ledger_entry_count: 100,
          ledger_max_seq: 100,
        }),
      );
      writeFileSync(
        snapB,
        JSON.stringify({
          ...base,
          generated_at: "2026-12-16T10:13:00Z",
          ledger_entry_count: 250,
          ledger_max_seq: 250,
        }),
      );

      const runA = runExportWithSnapshot(snapA);
      const runB = runExportWithSnapshot(snapB);

      expect(runA.files.length).toBeGreaterThan(5);
      expect(runA.files.map((f) => ({ name: f.name, sha256: f.sha256, path: f.path }))).toEqual(
        runB.files.map((f) => ({ name: f.name, sha256: f.sha256, path: f.path })),
      );

      for (const f of runA.files) {
        const digest = createHash("sha256").update(f.body).digest("hex");
        expect(f.sha256).toBe(digest);
        expect(f.path).toBe(`/data/content/${digest}.json`);
        const parsed = JSON.parse(f.body) as Record<string, unknown>;
        expect(parsed.name).toBe(f.name);
        expect(Array.isArray(parsed.records)).toBe(true);
        expect(parsed).not.toHaveProperty("generated_from_snapshot");
        expect(parsed).not.toHaveProperty("ledger_entry_count");
        expect(parsed).not.toHaveProperty("ledger_max_seq");
      }

      expect(runA.manifest.schema).toBe("shrincs-content-manifest/1");
      expect(runA.manifest.generated_from_snapshot).toBe("2026-12-16T10:03:00Z");
      expect(runA.manifest.ledger_entry_count).toBe(100);
      expect(runA.manifest.ledger_max_seq).toBe(100);

      expect(runB.manifest.schema).toBe("shrincs-content-manifest/1");
      expect(runB.manifest.generated_from_snapshot).toBe("2026-12-16T10:13:00Z");
      expect(runB.manifest.ledger_entry_count).toBe(250);
      expect(runB.manifest.ledger_max_seq).toBe(250);
      expect(runB.manifest.files).toEqual(runA.manifest.files);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits duplicate Markdown body fields from nodes and findings exports and writes compact JSON", () => {
    const run = runExportWithSnapshot(FIXTURE_SNAPSHOT);
    for (const f of run.files) {
      expect(f.body.endsWith("\n")).toBe(true);
      expect(f.body.slice(0, -1)).not.toContain("\n");
    }

    const nodes = run.files.find((f) => f.name === "nodes");
    expect(nodes).toBeDefined();
    const nodeRecords = (JSON.parse(nodes!.body) as { records: Record<string, unknown>[] }).records;
    expect(nodeRecords.length).toBeGreaterThan(0);
    for (const row of nodeRecords) {
      expect(row).toHaveProperty("id");
      expect(row).toHaveProperty("type");
      expect(row).toHaveProperty("path");
      expect(row).toHaveProperty("data");
      expect(typeof row.body_bytes).toBe("number");
      expect(row).not.toHaveProperty("body");
    }

    const findings = run.files.find((f) => f.name === "findings");
    expect(findings).toBeDefined();
    const findingRecords = (
      JSON.parse(findings!.body) as {
        records: {
          finding: Record<string, unknown>;
          reviews: Record<string, unknown>[];
          decisions: Record<string, unknown>[];
          withdrawal: Record<string, unknown> | null;
        }[];
      }
    ).records;
    expect(findingRecords.length).toBeGreaterThan(0);
    for (const row of findingRecords) {
      expect(row.finding).not.toHaveProperty("body");
      for (const rv of row.reviews) expect(rv).not.toHaveProperty("body");
      for (const dec of row.decisions) expect(dec).not.toHaveProperty("body");
      if (row.withdrawal) expect(row.withdrawal).not.toHaveProperty("body");
    }

    // web-topics stays unsharded under its canonical name.
    expect(run.files.filter((f) => f.name.startsWith("web-topics")).map((f) => f.name)).toEqual(["web-topics"]);
  });

  it("splits shardedFiles by byte cap and record cap, emitting oversized single rows alone", () => {
    const script = `
      import { shardedFiles } from ${JSON.stringify(EXPORT_MODULE)};
      const rows = [
        { id: "r1", text: "a".repeat(60) },
        { id: "r2", text: "b".repeat(60) },
        { id: "r3", text: "c".repeat(400) },
        { id: "r4", text: "d".repeat(60) },
        { id: "r5", text: "e".repeat(60) },
      ];
      const byBytes = shardedFiles("sample", "Sample rows", rows, 100, 260);
      const byCount = shardedFiles("counted", "Counted rows", rows, 2, 100_000);
      const empty = shardedFiles("empty", "Empty rows", [], 10, 260);
      process.stdout.write(JSON.stringify({
        byBytes: byBytes.map((f) => ({ name: f.name, bytes: f.bytes, records: f.records, ids: JSON.parse(f.body).records.map((r) => r.id) })),
        byCount: byCount.map((f) => ({ name: f.name, records: f.records, ids: JSON.parse(f.body).records.map((r) => r.id) })),
        empty: empty.map((f) => ({ name: f.name, records: f.records })),
      }));
    `;
    const stdout = execFileSync("bun", ["-e", script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTENT_ROOT: FIXTURE_CONTENT,
        API_SNAPSHOT: FIXTURE_SNAPSHOT,
        SITE_SHARD_COUNT: "1",
        SITE_SHARD_INDEX: "0",
        SITE_SAMPLE_ROUTES: "0",
      },
      encoding: "utf8",
    });
    const res = JSON.parse(stdout) as {
      byBytes: { name: string; bytes: number; records: number; ids: string[] }[];
      byCount: { name: string; records: number; ids: string[] }[];
      empty: { name: string; records: number }[];
    };
    expect(res.byBytes.map((s) => s.name)).toEqual(["sample", "sample-part-2", "sample-part-3"]);
    expect(res.byBytes.map((s) => s.ids)).toEqual([["r1", "r2"], ["r3"], ["r4", "r5"]]);
    expect(res.byBytes[0]!.bytes).toBeLessThanOrEqual(260);
    expect(res.byBytes[1]!.records).toBe(1);
    expect(res.byBytes[2]!.bytes).toBeLessThanOrEqual(260);

    expect(res.byCount.map((s) => s.name)).toEqual(["counted", "counted-part-2", "counted-part-3"]);
    expect(res.byCount.map((s) => s.ids)).toEqual([["r1", "r2"], ["r3", "r4"], ["r5"]]);
    expect(res.empty).toEqual([{ name: "empty", records: 0 }]);
  });
});
