import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type UntarLimits } from "../../infra/lambdas/site-deployer/untar.ts";
import { formatCheckLines, measureSiteOutput, WARN_RATIO } from "../ops/check-site-archive-limits.ts";

function makeFixture(files: Record<string, number>, archiveBytes: number): { dir: string; dist: string; archive: string } {
  const dir = mkdtempSync(join(tmpdir(), "site-limits-"));
  const dist = join(dir, "dist");
  const archive = join(dir, "site.tgz");
  mkdirSync(dist, { recursive: true });
  for (const [name, size] of Object.entries(files)) {
    writeFileSync(join(dist, name), Buffer.alloc(size, 0x61));
  }
  writeFileSync(archive, Buffer.alloc(archiveBytes, 0x62));
  return { dir, dist, archive };
}

describe("check-site-archive-limits", () => {
  it("has an 80% early-warning ratio and emits no warnings below 80%", () => {
    expect(WARN_RATIO).toBe(0.8);
    const fx = makeFixture({ "a.html": 79, "b.html": 79 }, 79);
    try {
      const limits: UntarLimits = {
        ...DEFAULT_LIMITS,
        maxCompressedBytes: 100,
        maxTotalBytes: 200,
        maxFiles: 10,
        maxFileBytes: 100,
      };
      const res = measureSiteOutput(fx.dist, fx.archive, limits);
      expect(res.violations).toEqual([]);
      expect(res.warnings).toEqual([]);
      const lines = formatCheckLines(res.stats, res.violations, res.warnings, limits);
      expect(lines.some((l) => l.startsWith("::warning"))).toBe(false);
      expect(lines.some((l) => l.startsWith("::error"))).toBe(false);
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("emits ::warning lines (and zero violations) at >= 80% of compressed, uncompressed, files, and maxFile caps", () => {
    const fx = makeFixture({ "a.html": 80, "b.html": 40, "c.html": 40, "d.html": 0 }, 80);
    try {
      const limits: UntarLimits = {
        ...DEFAULT_LIMITS,
        maxCompressedBytes: 100, // 80/100 = 80.0%
        maxTotalBytes: 200, // 160/200 = 80.0%
        maxFiles: 5, // 4/5 = 80.0%
        maxFileBytes: 100, // 80/100 = 80.0%
      };
      const res = measureSiteOutput(fx.dist, fx.archive, limits);
      expect(res.violations).toEqual([]);
      expect(res.warnings).toHaveLength(4);
      expect(res.warnings.some((w) => w.includes("compressed size"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("uncompressed bytes"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("file count"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("largest file a.html"))).toBe(true);

      const lines = formatCheckLines(res.stats, res.violations, res.warnings, limits);
      const warningLines = lines.filter((l) => l.startsWith("::warning title=site.tgz approaching site-deployer limits::"));
      expect(warningLines).toHaveLength(4);
      expect(lines.some((l) => l.startsWith("::error"))).toBe(false);
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("emits violations (::error) and no duplicate warning when caps exceed 100%", () => {
    const fx = makeFixture({ "a.html": 101, "b.html": 100 }, 101);
    try {
      const limits: UntarLimits = {
        ...DEFAULT_LIMITS,
        maxCompressedBytes: 100, // 101 > 100
        maxTotalBytes: 200, // 201 > 200
        maxFiles: 1, // 2 > 1
        maxFileBytes: 100, // 101 > 100
      };
      const res = measureSiteOutput(fx.dist, fx.archive, limits);
      expect(res.warnings).toEqual([]);
      expect(res.violations).toHaveLength(4);
      const lines = formatCheckLines(res.stats, res.violations, res.warnings, limits);
      const errorLines = lines.filter((l) => l.startsWith("::error title=site.tgz exceeds site-deployer limits::"));
      expect(errorLines).toHaveLength(4);
      expect(lines.some((l) => l.startsWith("::warning"))).toBe(false);
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });

  it("CLI exits 0 when under caps and exits 1 when exceeding hard caps", () => {
    const fx = makeFixture({ "index.html": 16 }, 32);
    try {
      const ok = spawnSync("bun", ["scripts/ops/check-site-archive-limits.ts", "--dist", fx.dist, "--archive", fx.archive], {
        cwd: join(import.meta.dirname, "../.."),
        encoding: "utf8",
      });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("site.tgz limits check:");
      expect(ok.stdout).not.toContain("::error");

      const emptyDir = mkdtempSync(join(tmpdir(), "site-limits-empty-"));
      try {
        const bad = spawnSync("bun", ["scripts/ops/check-site-archive-limits.ts", "--dist", emptyDir, "--archive", fx.archive], {
          cwd: join(import.meta.dirname, "../.."),
          encoding: "utf8",
        });
        expect(bad.status).toBe(1);
        expect(bad.stdout).toContain("::error title=site.tgz exceeds site-deployer limits::site/dist contains no regular files");
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(fx.dir, { recursive: true, force: true });
    }
  });
});
