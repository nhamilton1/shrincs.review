import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../src/context.ts";
import { READ_WORKER_TIMEOUT_MS, ReadWorker, ReadWorkerBusy } from "../src/read-workers.ts";

const dir = mkdtempSync(join(tmpdir(), "read-workers-deadline-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
const ctx = { config: {}, policy: {}, governance: {}, repoRoot: dir, now: () => new Date(0) } as unknown as Ctx;

/** A worker whose jobs let the test observe when each one is actually sent and when replies arrive. */
function fakeWorker() {
  const id = files++;
  const log = join(dir, `log-${id}.txt`);
  const file = join(dir, `worker-${id}.mjs`);
  writeFileSync(file, `import { appendFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";
const LOG = ${JSON.stringify(log)};
parentPort.on("message", (m) => {
  if (m.type === "state") return;
  if (m.type !== "job") return;
  const { id, job } = m;
  appendFileSync(LOG, \`\${id}:\${job.name}\\n\`);
  if (job.name === "slow") {
    const reply = { id, ok: true, value: \`late-\${id}\`, ms: 40, throughput: [] };
    parentPort.postMessage(reply);
    parentPort.postMessage({ ...reply, value: \`duplicate-\${id}\` });
  } else {
    parentPort.postMessage({ id, ok: true, value: \`ok-\${id}\`, ms: 1, throughput: [] });
  }
});`);
  return {
    url: pathToFileURL(file),
    jobs: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [],
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("read worker deadlines", () => {
  it("keeps the default deadline below the gateway timeout", () => {
    expect(READ_WORKER_TIMEOUT_MS).toBeGreaterThan(0);
    expect(READ_WORKER_TIMEOUT_MS).toBeLessThan(60_000);
  });

  it("expires queued work at its total deadline and never sends it to a busy worker", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const fake = fakeWorker();
    const worker = new ReadWorker(ctx, { dbPath: ":memory:", spoolDir: dir, url: fake.url, timeoutMs: 100 }, () => undefined);
    try {
      const hold = worker.tool("hold", {});
      const queued = worker.tool("fast", {});
      // Expire both calls synchronously, before the main thread can process any worker replies.
      vi.advanceTimersByTime(100);
      await Promise.all([
        expect(hold).rejects.toBeInstanceOf(ReadWorkerBusy),
        expect(queued).rejects.toBeInstanceOf(ReadWorkerBusy),
      ]);
      // The late reply frees the worker slot, but the expired queued job was never sent.
      await expect(worker.tool("fast", {})).resolves.toBe("ok-3");
      expect(fake.jobs()).toEqual(["1:hold", "3:fast"]);
    } finally {
      await worker.dispose();
    }
  });

  it("ignores a late in-flight reply and its duplicate before answering the next job", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const fake = fakeWorker();
    const worker = new ReadWorker(ctx, { dbPath: ":memory:", spoolDir: dir, url: fake.url, timeoutMs: 120 }, () => undefined);
    const worked: number[] = [];
    try {
      const slow = worker.tool("slow", {}, undefined, (ms) => worked.push(ms));
      vi.advanceTimersByTime(120);
      await expect(slow).rejects.toBeInstanceOf(ReadWorkerBusy);

      const fast = worker.tool("fast", {}, undefined, (ms) => worked.push(ms));
      await expect(fast).resolves.toBe("ok-2");
      expect(worked).toEqual([1]);
      expect(fake.jobs()).toEqual(["1:slow", "2:fast"]);
    } finally {
      await worker.dispose();
    }
  });
});
