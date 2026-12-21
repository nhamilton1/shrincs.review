// Site build API snapshot choice (ADR 5097): fresh, else the last good published snapshot, else fail.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { makeTar } from "../../infra/lambdas/site-deployer/untar.ts";
import { resolveSnapshotEffect } from "../ops/site-snapshot-effect.ts";
import {
  ATTEMPTS, EMBEDDED_SNAPSHOT, contentHasTasks, readLastGood, resolveSnapshot, snapshotPlan, snapshotProblems, snapshotUrlProblem,
  type LastGood, type ResolveDeps, type ResolveInput,
} from "../ops/site-snapshot-source.ts";

const URL_OK = "https://shrincs.review/api/v1/snapshot";
const fixture = JSON.parse(readFileSync(new URL("../../tests/fixtures/api-snapshot.json", import.meta.url), "utf8")) as Record<string, unknown>;
const fresh: Record<string, unknown> = { ...fixture, generated_at: "2026-12-12T21:40:00Z" };
const older: Record<string, unknown> = { ...fixture, generated_at: "2026-12-12T21:30:00Z" };
const now = Date.parse("2026-12-12T21:40:00Z");
const responseAt = (offset: number) => JSON.stringify({ ...fixture, generated_at: new Date(now + offset).toISOString() });
const SHA = "a".repeat(40);
const lastGood: LastGood = { ok: true, text: JSON.stringify(older), value: older, sha: SHA };
const noLastGood: LastGood = { ok: false, reason: "no site-current release assets were downloaded" };

function deps(responses: (string | Error)[]): ResolveDeps & { calls: string[]; sleeps: number[] } {
  const calls: string[] = [];
  const sleeps: number[] = [];
  return {
    now: () => now,
    calls,
    sleeps,
    fetchText: async (url) => {
      calls.push(url);
      const r = responses[Math.min(calls.length - 1, responses.length - 1)]!;
      if (r instanceof Error) throw r;
      return r;
    },
    sleep: async (ms) => void sleeps.push(ms),
  };
}
const input = (over: Partial<ResolveInput> = {}): ResolveInput => ({ url: URL_OK, allowEmpty: false, contentHasTasks: true, lastGood, ...over });

describe("API_SNAPSHOT_URL shape", () => {
  it("accepts the production URL and /api/v1/snapshot/site and fails the 2026-12-12 typo", () => {
    expect(snapshotUrlProblem(URL_OK)).toBeUndefined();
    expect(snapshotUrlProblem("https://staging.shrincs.review/api/v1/snapshot")).toBeUndefined();
    expect(snapshotUrlProblem("https://shrincs.review/api/v1/snapshot/site")).toBeUndefined();
    expect(snapshotUrlProblem("https://staging.shrincs.review/api/v1/snapshot/site")).toBeUndefined();
    expect(snapshotUrlProblem("https://shrincs.review/api/v1/snapshotClick")).toMatch(/must end in \/api\/v1\/snapshot/);
    for (const bad of [
      "http://shrincs.review/api/v1/snapshot",
      "http://shrincs.review/api/v1/snapshot/site",
      "https://shrincs.review/api/v1/snapshot/",
      "https://shrincs.review/api/v1/snapshot/site/",
      "https://shrincs.review/api/v1/snapshot?x=1",
      "https://shrincs.review/api/v1/snapshot/site?x=1",
      "https://shrincs.review/api/v1/snapshot/other",
      "https://shrincs.review/api/v1/status",
      "shrincs.review/api/v1/snapshot",
    ]) {
      expect(snapshotUrlProblem(bad), bad).toBeDefined();
    }
  });
  it("fails fast without fetching or falling back", async () => {
    const d = deps([JSON.stringify(fresh)]);
    const r = await resolveSnapshot(input({ url: "https://shrincs.review/api/v1/snapshotClick", allowEmpty: true }), d);
    expect(r.source).toBe("fail");
    expect(r.annotations[0]).toMatch(/^::error .*end in \/api\/v1\/snapshot/);
    expect(d.calls).toEqual([]);
  });
});

describe("snapshot shape check", () => {
  const ctx = { contentHasTasks: true };
  it("accepts the fixture and reports missing keys", () => {
    expect(snapshotProblems(fresh, ctx, now)).toEqual([]);
    expect(snapshotProblems([], ctx, now)).toEqual(["not a JSON object"]);
    const { people: _p, status: _s, ...rest } = fresh;
    expect(snapshotProblems({ ...rest, schema: "x" }, ctx, now)).toEqual([expect.stringMatching(/schema/), "status is missing", "people is missing"]);
    expect(snapshotProblems({ ...fresh, generated_at: "yesterday" }, ctx, now)).toEqual(["generated_at is missing or not a time"]);
  });
  it("accepts legacy absence, empty and valid review_recorded_at maps and rejects malformed ones", () => {
    expect(snapshotProblems(fresh, ctx, now)).toEqual([]);
    expect(snapshotProblems({ ...fresh, review_recorded_at: {} }, ctx, now)).toEqual([]);
    expect(snapshotProblems({ ...fresh, review_recorded_at: { "REV-000912": "2026-12-15T14:00:00Z" } }, ctx, now)).toEqual([]);
    for (const bad of [[], null, "REV-000912", 1]) {
      expect(snapshotProblems({ ...fresh, review_recorded_at: bad }, ctx, now)).toEqual(["review_recorded_at is not an object"]);
    }
    for (const bad of ["2026-12-15", "2026-12-15T14:00:00", "yesterday", 14, null]) {
      expect(snapshotProblems({ ...fresh, review_recorded_at: { "REV-000912": bad } }, ctx, now)).toEqual([
        expect.stringContaining("REV-000912"),
      ]);
    }
  });
  it("requires tasks and people once the project has any", () => {
    expect(snapshotProblems({ ...fresh, tasks: [] }, ctx, now)).toEqual(["tasks is empty but the project has tasks"]);
    expect(snapshotProblems({ ...fresh, tasks: [] }, { contentHasTasks: false, previous: { tasks: 3, people: 0 } }, now)).toHaveLength(1);
    const blank = { ...fresh, tasks: [], people: [], ledger: [], leases: [], ledger_entry_count: 0, ledger_max_seq: null };
    expect(snapshotProblems(blank, { contentHasTasks: false }, now)).toEqual([]);
    expect(snapshotProblems({ ...blank, ledger_entry_count: 2 }, { contentHasTasks: false }, now)).toEqual(["ledger_entry_count does not match ledger"]);
    expect(snapshotProblems({ ...blank, ledger_max_seq: 9 }, { contentHasTasks: false }, now)).toEqual(["ledger_max_seq does not match ledger"]);
    expect(snapshotProblems({ ...blank, ledger_entry_count: "many" }, { contentHasTasks: false }, now)).toEqual(["ledger_entry_count is not a count"]);
    expect(snapshotProblems({ ...blank, ledger: [{}] }, { contentHasTasks: false }, now)).toEqual(["people is empty but the project has people"]);
    expect(snapshotProblems(blank, { contentHasTasks: false, previous: { tasks: 0, people: 2 } }, now)).toEqual(["people is empty but the project has people"]);
  });
  it("validates mirrors.publications[].github_url strictly when mirrors is present", () => {
    const validPub = { github_url: "https://github.com/shrincsnet/review-libshrincs/issues/12" };
    const validPull = { github_url: "https://github.com/shrincsnet/review-bitcoin-dev/pull/7" };
    expect(snapshotProblems({ ...fresh, mirrors: { publications: [validPub, validPull], feedback: [] } }, ctx, now)).toEqual([]);
    expect(snapshotProblems({ ...fresh, mirrors: "bad" }, ctx, now)).toEqual(["mirrors is not an object"]);
    expect(snapshotProblems({ ...fresh, mirrors: { publications: "bad" } }, ctx, now)).toEqual(["mirrors.publications is not an array"]);
    for (const badUrl of [
      "javascript:alert(1)",
      "https://evil.example/shrincsnet/review-libshrincs/issues/12",
      "https://github.com/SHRINCS/libshrincs/issues/12",
      "https://github.com/shrincsnet/shrincs.review/issues/12",
      "https://github.com/shrincsnet/review-libshrincs/issues/12#evil",
      "",
    ]) {
      expect(snapshotProblems({ ...fresh, mirrors: { publications: [{ github_url: badUrl }], feedback: [] } }, ctx, now), badUrl).toEqual([
        "invalid mirror publication github_url",
      ]);
    }
  });
  it("handles 160,000 ledger entries without stack overflow when validating ledger_max_seq", () => {
    const count = 160_000;
    const ledger = Array.from({ length: count }, (_, i) => ({
      seq: i + 1,
      person: 9000001,
      centipoints: 100,
      event: "finding-accepted",
      subject: `FND-${String(i + 1).padStart(6, "0")}`,
      policy_version: "0.1.0",
      at: "2026-12-10T12:00:00Z",
    }));
    const large = { ...fresh, ledger, ledger_entry_count: count, ledger_max_seq: count };
    expect(snapshotProblems(large, ctx, now)).toEqual([]);
    expect(snapshotProblems({ ...large, ledger_max_seq: count - 1 }, ctx, now)).toEqual(["ledger_max_seq does not match ledger"]);
  });
  it("finds task records in a content checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "content-"));
    expect(contentHasTasks(dir)).toBe(false);
    expect(contentHasTasks(join(import.meta.dirname, "../.."))).toBe(true);
  });
});

describe("resolveSnapshot", () => {
  it("uses the Effect clock for backoff and rechecks freshness after each delay", async () => {
    const d = deps([new Error("HTTP 503"), responseAt(-300_000), responseAt(15_000)]);
    await Effect.runPromise(Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const fiber = yield* Effect.forkChild(resolveSnapshotEffect(snapshotPlan, input(), { fetchText: d.fetchText }));
      yield* TestClock.adjust(4999);
      expect(d.calls).toHaveLength(1);
      yield* TestClock.adjust(10_000);
      expect(d.calls).toHaveLength(2);
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(fiber)).toMatchObject({ source: "fresh", text: responseAt(15_000) });
    }).pipe(Effect.provide(TestClock.layer())));
  });

  it.each(["fetch", "sleep"])("interrupts a pending %s without retrying or choosing a fallback", async (phase) => {
    const controller = new AbortController();
    let attempts = 0;
    let pending: AbortSignal | undefined;
    const block = (signal?: AbortSignal) => {
      pending = signal;
      controller.abort();
      return new Promise<never>(() => {});
    };
    const result = resolveSnapshot(input(), {
      fetchText: async (_, signal) => {
        attempts++;
        if (phase === "fetch") return block(signal);
        throw new Error("HTTP 503");
      },
      sleep: (_, signal) => block(signal),
    }, controller.signal);
    await expect(result).rejects.toThrow();
    expect(pending?.aborted).toBe(true);
    expect(attempts).toBe(1);
  });

  it("runs before install with the same retry delays and failure annotation, without resolving packages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "snapshot-bootstrap-"));
    try {
      for (const path of [
        "scripts/ops/site-snapshot-source.ts", "checker/src/model.ts", "checker/src/snapshot.ts",
        ...["handler", "attestation", "der", "untar"].map((name) => `infra/lambdas/site-deployer/${name}.ts`),
      ]) cpSync(join(import.meta.dirname, "../..", path), join(dir, path));
      const args = input({ lastGood: noLastGood });
      const installed = deps([new Error("HTTP 503")]);
      const decision = await resolveSnapshot(args, installed);
      const bootstrap = spawnSync("bun", ["--no-install", "-e", `
        import { resolveSnapshot } from "./scripts/ops/site-snapshot-source.ts";
        const sleeps = [];
        const decision = await resolveSnapshot(${JSON.stringify(args)}, {
          now: () => ${now}, sleep: async ms => sleeps.push(ms),
          fetchText: async () => { throw new Error("HTTP 503") },
        });
        for (const phase of ["fetch", "sleep"]) {
          const controller = new AbortController();
          let calls = 0;
          const stall = () => {
            queueMicrotask(() => controller.abort());
            return new Promise(() => {});
          };
          await resolveSnapshot(${JSON.stringify(args)}, {
            sleep: stall,
            fetchText: async () => {
              calls++;
              if (phase === "fetch") return stall();
              throw new Error("HTTP 503");
            },
          }, controller.signal).then(
            () => { throw new Error("unexpected fallback"); },
            (error) => { if (error !== controller.signal.reason || calls !== 1) throw error; },
          );
        }
        console.log(JSON.stringify({ decision, sleeps }));
      `], { cwd: dir, encoding: "utf8", timeout: 10_000 });
      expect(bootstrap.status, bootstrap.stderr).toBe(0);
      expect(JSON.parse(bootstrap.stdout)).toEqual({ decision, sleeps: [5000, 10000] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fresh ok: builds with the fetched snapshot, no annotation", async () => {
    const d = deps([JSON.stringify(fresh)]);
    const r = await resolveSnapshot(input(), d);
    expect(r).toMatchObject({ source: "fresh", generatedAt: fresh.generated_at, annotations: [] });
    expect(JSON.parse(r.text!)).toEqual(fresh);
  });
  it("retries a transient failure before falling back", async () => {
    const d = deps([new Error("HTTP 502"), JSON.stringify(fresh)]);
    expect((await resolveSnapshot(input(), d)).source).toBe("fresh");
    expect(d.sleeps).toEqual([5000]);
  });
  it("accepts the five-minute and one-minute clock-skew boundaries, retrying stale data first", async () => {
    for (const offset of [-300_000, 60_000]) {
      const d = deps([responseAt(-300_001), responseAt(offset)]);
      expect(await resolveSnapshot(input(), d)).toMatchObject({ source: "fresh", text: responseAt(offset), annotations: [] });
      expect(d.sleeps).toEqual([5000]);
    }
  });
  it("warns and keeps the latest valid snapshot across stale responses, retries and the published release", async () => {
    const d = deps([responseAt(-900_000)]);
    const published = await resolveSnapshot(input(), d);
    expect(d.calls).toHaveLength(ATTEMPTS);
    expect(published).toMatchObject({ source: "last-good", text: JSON.stringify(older), generatedAt: older.generated_at });
    expect(published.annotations[0]).toMatch(/^::warning title=Stale API snapshot::.*five minutes/);
    for (const previous of [lastGood, noLastGood]) {
      const best = responseAt(-300_001);
      const r = await resolveSnapshot(input({ lastGood: previous }), deps([best, responseAt(-400_000), new Error("timeout")]));
      expect(r).toMatchObject({ source: "stale-api", text: best });
      expect(r.annotations[0]).toMatch(/^::warning title=Stale API snapshot::.*from the API/);
    }
  });
  it("checks both sources for future times and broken board or leaderboard data", async () => {
    for (const broken of [
      { generated_at: new Date(now + 60_001).toISOString() }, { generated_at: [fresh.generated_at] },
      { tasks: [{}] }, { tasks: [{ id: "t", state: "full", slots: 1, active: 1, fulfilled: 0, holders: [] }] },
      { ledger: [{}] }, { people: [{}] }, { status: {} },
    ]) {
      const value = { ...fresh, ...broken };
      const text = JSON.stringify(value);
      expect((await resolveSnapshot(input(), deps([text]))).source, text).toBe("last-good");
      const unusable = { ok: true as const, value, text, sha: SHA };
      expect((await resolveSnapshot(input({ lastGood: unusable }), deps([text]))).source, text).toBe("fail");
    }
  });
  it("accepts an actual API snapshot before the first points have posted", async () => {
    const { NOW, recordedSnapshot } = await import("../../infra/lambdas/test/recorded-task-api.ts");
    const snapshot = recordedSnapshot();
    expect(snapshot.ledger).toEqual([]);
    expect(snapshotProblems(snapshot, { contentHasTasks: true }, NOW.getTime())).toEqual([]);
  });
  it("fetch fails with a last good snapshot: stale build with a warning and the older time", async () => {
    const d = deps([new Error("HTTP 404")]);
    const r = await resolveSnapshot(input(), d);
    expect(d.calls).toHaveLength(ATTEMPTS);
    expect(r.source).toBe("last-good");
    expect(r.text).toBe(lastGood.ok && lastGood.text);
    expect(r.generatedAt).toBe(older.generated_at);
    expect(r.annotations).toHaveLength(1);
    expect(r.annotations[0]).toMatch(/^::warning title=Stale API snapshot::.*HTTP 404.*generated 2026-12-12T21:30:00Z.*aaaaaaa/);
  });
  it("an invalid fresh snapshot (empty people and tasks, or not JSON) also falls back", async () => {
    for (const body of [JSON.stringify({ ...fresh, tasks: [], people: [] }), "<html>Not Found</html>"]) {
      const r = await resolveSnapshot(input(), deps([body]));
      expect(r.source, body).toBe("last-good");
      expect(r.annotations[0]).toMatch(/invalid snapshot|not JSON/);
    }
  });
  it("a fresh snapshot that lost every person the last good one had is invalid", async () => {
    const r = await resolveSnapshot(input(), deps([JSON.stringify({ ...fresh, people: [], ledger: [], leases: [] })]));
    expect(r.source).toBe("last-good");
    expect(r.annotations[0]).toMatch(/people is empty/);
  });
  it("fetch fails without a last good snapshot: fails rather than publish an empty site", async () => {
    const r = await resolveSnapshot(input({ lastGood: noLastGood }), deps([new Error("HTTP 503")]));
    expect(r.source).toBe("fail");
    expect(r.text).toBeUndefined();
    expect(r.annotations[0]).toMatch(/^::error .*HTTP 503.*no last good snapshot.*Not publishing/);
  });
  it("an invalid last good snapshot is not used", async () => {
    const bad = { ...older, tasks: [] };
    const r = await resolveSnapshot(input({ lastGood: { ok: true, text: JSON.stringify(bad), value: bad, sha: SHA } }), deps([new Error("timeout")]));
    expect(r.source).toBe("fail");
    expect(r.annotations[0]).toMatch(/published snapshot is invalid too/);
  });
  it("the empty snapshot only where explicitly allowed", async () => {
    expect((await resolveSnapshot(input({ url: "" }), deps([]))).source).toBe("fail");
    expect((await resolveSnapshot(input({ url: "" }), deps([]))).annotations[0]).toMatch(/API_SNAPSHOT_URL is not set.*SITE_ALLOW_EMPTY_SNAPSHOT=true is only/);
    const first = await resolveSnapshot(input({ url: "", allowEmpty: true, lastGood: noLastGood }), deps([]));
    expect(first).toMatchObject({ source: "empty", annotations: [expect.stringMatching(/^::notice /)] });
    const down = await resolveSnapshot(input({ allowEmpty: true, lastGood: noLastGood }), deps([new Error("HTTP 503")]));
    expect(down).toMatchObject({ source: "empty", annotations: [expect.stringMatching(/^::warning /)] });
  });
  it("annotations stay one line", async () => {
    const r = await resolveSnapshot(input({ lastGood: noLastGood }), deps([new Error("a\nb%c")]));
    expect(r.annotations[0]).not.toContain("\n");
    expect(r.annotations[0]).toContain("a%0Ab%25c");
  });
});

describe("readLastGood (site-current assets)", () => {
  function release(files: { name: string; body: string | Uint8Array }[], digestOverride?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "last-good-"));
    const tgz = gzipSync(makeTar([{ name: "./", type: "5" }, ...files.map((f) => ({ name: `./${f.name}`, body: f.body }))]));
    writeFileSync(join(dir, "site.tgz"), tgz);
    const digest = digestOverride ?? createHash("sha256").update(tgz).digest("hex");
    writeFileSync(join(dir, "site-current.json"), JSON.stringify({ sha: SHA, run_id: 7, digest: `sha256:${digest}` }));
    return dir;
  }
  it("reads the gzipped embedded snapshot of a digest-matching release", async () => {
    const r = await readLastGood(release([{ name: "index.html", body: "<p>" }, { name: EMBEDDED_SNAPSHOT, body: gzipSync(JSON.stringify(older)) }]));
    expect(r).toMatchObject({ ok: true, sha: SHA, value: { generated_at: older.generated_at } });
  });
  it("falls back to legacy plain-JSON _build/api-snapshot.json for zero-downtime transition", async () => {
    const r = await readLastGood(release([{ name: "index.html", body: "<p>" }, { name: "_build/api-snapshot.json", body: JSON.stringify(older) }]));
    expect(r).toMatchObject({ ok: true, sha: SHA, value: { generated_at: older.generated_at } });
  });
  it("refuses a mismatched digest, a site built before this change, corrupt gzip/JSON, and nothing downloaded", async () => {
    expect(await readLastGood(release([{ name: EMBEDDED_SNAPSHOT, body: gzipSync("{}") }], "0".repeat(64)))).toMatchObject({ ok: false, reason: expect.stringMatching(/digest/) });
    expect(await readLastGood(release([{ name: "index.html", body: "<p>" }]))).toMatchObject({ ok: false, reason: expect.stringMatching(/has no _build\/api-snapshot\.json\.gz/) });
    expect(await readLastGood(release([{ name: EMBEDDED_SNAPSHOT, body: "not gzip" }]))).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot read/) });
    expect(await readLastGood(release([{ name: EMBEDDED_SNAPSHOT, body: gzipSync("not json") }]))).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot read/) });
    expect(await readLastGood(mkdtempSync(join(tmpdir(), "none-")))).toMatchObject({ ok: false, reason: expect.stringMatching(/no site-current/) });
  });
  it("streams past the legacy 3 GiB gunzipSync cap before install", async () => {
    const { createWriteStream } = await import("node:fs");
    const { createGzip } = await import("node:zlib");
    const dir = mkdtempSync(join(tmpdir(), "last-good-large-"));
    try {
      for (const path of [
        "scripts/ops/site-snapshot-source.ts", "checker/src/model.ts", "checker/src/snapshot.ts",
        ...["handler", "attestation", "der", "untar"].map((name) => `infra/lambdas/site-deployer/${name}.ts`),
      ]) cpSync(join(import.meta.dirname, "../..", path), join(dir, path));

      // Build a tar.gz whose uncompressed size exceeds SYNC_GUNZIP_MAX_OUTPUT (3,222,274,048 B)
      // with the snapshot placed *after* >3.25 GiB of zero-filled padding entries, proving
      // readLastGood streams through the entire >3 GiB prefix rather than buffering in gunzipSync.
      const tgzPath = join(dir, "site.tgz");
      const hash = createHash("sha256");
      const gz = createGzip({ level: 1 });
      const out = createWriteStream(tgzPath);
      const done = new Promise<void>((res, rej) => {
        out.on("finish", res);
        out.on("error", rej);
        gz.on("error", rej);
      });
      gz.on("data", (chunk: Buffer) => {
        hash.update(chunk);
        if (!out.write(chunk)) gz.pause();
      });
      out.on("drain", () => gz.resume());
      gz.on("end", () => out.end());

      const writeChunk = (buf: Uint8Array) => new Promise<void>((res) => {
        if (gz.write(buf)) res();
        else gz.once("drain", res);
      });
      const tarHeader = (name: string, size: number) => {
        const h = new Uint8Array(512);
        const put = (off: number, len: number, s: string) => h.set(new TextEncoder().encode(s).subarray(0, len), off);
        put(0, 100, name);
        put(100, 8, "0000644\0");
        put(108, 8, "0000000\0");
        put(116, 8, "0000000\0");
        put(124, 12, `${size.toString(8).padStart(11, "0")}\0`);
        put(136, 12, "00000000000\0");
        h[156] = "0".charCodeAt(0);
        put(257, 6, "ustar\0");
        put(263, 2, "00");
        for (let i = 148; i < 156; i++) h[i] = 0x20;
        let sum = 0;
        for (const b of h) sum += b;
        put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
        return h;
      };

      // 7 files × 480 MiB = 3,360 MiB (~3.52 GB) > 3,222,274,048 B
      const zero1M = new Uint8Array(1024 * 1024);
      const padBytes = 480 * 1024 * 1024;
      for (let i = 0; i < 7; i++) {
        await writeChunk(tarHeader(`./pad-${i}.bin`, padBytes));
        for (let m = 0; m < 480; m++) await writeChunk(zero1M);
      }
      const snapBytes = gzipSync(JSON.stringify(older));
      await writeChunk(tarHeader(`./${EMBEDDED_SNAPSHOT}`, snapBytes.length));
      await writeChunk(snapBytes);
      const pad = (512 - (snapBytes.length % 512)) % 512;
      if (pad) await writeChunk(new Uint8Array(pad));
      await writeChunk(new Uint8Array(1024));
      gz.end();
      await done;

      writeFileSync(join(dir, "site-current.json"), JSON.stringify({ sha: SHA, run_id: 7, digest: `sha256:${hash.digest("hex")}` }));

      const run = spawnSync("bun", ["--no-install", "-e", `
        import { readLastGood } from "./scripts/ops/site-snapshot-source.ts";
        const r = await readLastGood(${JSON.stringify(dir)});
        console.log(JSON.stringify({ ok: r.ok, sha: r.ok ? r.sha : undefined, generated_at: r.ok ? r.value.generated_at : undefined, reason: r.ok ? undefined : r.reason }));
      `], { cwd: dir, encoding: "utf8", timeout: 60_000 });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({ ok: true, sha: SHA, generated_at: older.generated_at });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
