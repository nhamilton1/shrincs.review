// Main-thread side of the read workers. Building the 130 MB snapshot and searching the corpus took whole seconds of the
// API's only event loop (2026-12-15); both only read, so they run on other cores over read-only connections.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { Ctx } from "./context.ts";
import { InvalidParams, TooLarge, type ToolCallerAuth } from "./mcp/tools.ts";
import type { ReadJob, ReadState, SnapshotBody, WorkerInit, WorkerReply, WorkerRequest } from "./read-worker-protocol.ts";

/** The worker could not answer (it died, or the job failed for a reason that is not the caller's). The caller may run the read itself. */
export class ReadWorkerUnavailable extends Error {
  override readonly name = "ReadWorkerUnavailable";
}
/** The worker is alive but too slow or too busy. Running the read on the main thread would make that worse. */
export class ReadWorkerBusy extends Error {}

/** CloudFront cuts origins off at 60 s; leave time to answer with a retryable error and for the main thread to run. */
export const READ_WORKER_TIMEOUT_MS = 25_000;

export interface ReadWorkerOptions extends WorkerInit {
  /** Worker entry (tests bundle their own). Default: next to this module, `.js` in a release and `.ts` from source. */
  url?: URL;
  /** Total wait from enqueue, including time behind earlier jobs. Default: `READ_WORKER_TIMEOUT_MS`. */
  timeoutMs?: number;
  maxPending?: number;
  /** Called when the worker dies or a job fails in it, which callers otherwise only notice as slowness. */
  onFailure?: (reason: string) => void;
}

interface Pending {
  resolve: (value: SnapshotBody | string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  job: ReadJob;
  deadline: number;
  onWorked?: (ms: number) => void;
}

const RESPAWN_AFTER_MS = 5_000;

export class ReadWorker {
  private worker: Worker | null = null;
  private sent: ReadState | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly queue: number[] = [];
  /** Job the worker is answering, kept until its reply even if the caller already timed out. */
  private inFlight: number | null = null;
  private nextId = 1;
  private diedAt = -Infinity;
  private disposed = false;
  private readonly ctx: Ctx;
  private readonly opts: ReadWorkerOptions;
  private readonly onThroughput: (people: number[]) => void;

  constructor(ctx: Ctx, opts: ReadWorkerOptions, onThroughput: (people: number[]) => void) {
    this.ctx = ctx;
    this.opts = opts;
    this.onThroughput = onThroughput;
  }

  private retire(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.sent = null;
    this.diedAt = performance.now();
    if (!this.disposed) this.opts.onFailure?.(error.message);
    this.inFlight = null;
    this.queue.length = 0;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    void worker.terminate();
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    if (this.disposed || performance.now() - this.diedAt < RESPAWN_AFTER_MS) throw new ReadWorkerUnavailable("read worker is down");
    const { dbPath, spoolDir } = this.opts;
    const worker = new Worker(this.opts.url ?? readWorkerUrl(), { workerData: { dbPath, spoolDir } satisfies WorkerInit });
    worker.on("message", (m: WorkerReply) => {
      if (this.worker === worker) this.settle(m);
    });
    worker.on("error", (e) => this.retire(worker, new ReadWorkerUnavailable(e instanceof Error ? e.name : "read worker error")));
    worker.on("exit", () => this.retire(worker, new ReadWorkerUnavailable("read worker exited")));
    // Requests and the server keep the process alive, not this thread.
    worker.unref();
    return (this.worker = worker);
  }

  private expire(id: number): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (this.inFlight !== id) {
      const at = this.queue.indexOf(id);
      if (at >= 0) this.queue.splice(at, 1);
    }
    p.reject(new ReadWorkerBusy("read timed out"));
  }

  private settle(m: WorkerReply): void {
    // Late or duplicate replies for a retired job must not settle another job or free its slot.
    if (this.inFlight !== m.id) return;
    this.inFlight = null;
    const p = this.pending.get(m.id);
    if (p) {
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (performance.now() >= p.deadline) {
        p.reject(new ReadWorkerBusy("read timed out"));
      } else {
        p.onWorked?.(m.ms);
        if (!m.ok) {
          if (m.kind === "failed") this.opts.onFailure?.(m.message);
          p.reject(m.kind === "invalid-params" ? new InvalidParams(m.message) : m.kind === "too-large" ? new TooLarge(m.message) : new ReadWorkerUnavailable(m.message));
        } else {
          if (m.throughput.length > 0) this.onThroughput(m.throughput);
          p.resolve(m.value);
        }
      }
    }
    this.dispatch();
  }

  private dispatch(): void {
    if (this.inFlight !== null || this.disposed) return;
    while (this.inFlight === null && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const p = this.pending.get(id);
      if (!p) continue;
      if (performance.now() >= p.deadline) {
        this.expire(id);
        continue;
      }
      let worker: Worker;
      try {
        this.refresh();
        worker = this.start();
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(e instanceof Error ? e : new ReadWorkerUnavailable("read worker is down"));
        continue;
      }
      this.inFlight = id;
      try {
        worker.postMessage({ type: "job", id, job: p.job } satisfies WorkerRequest);
      } catch (e) {
        this.inFlight = null;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(e instanceof Error ? e : new ReadWorkerUnavailable("read worker failed to accept the job"));
      }
    }
  }

  /** Send the current policy, governance and content root if they changed (a content sync replaces them). */
  refresh(): void {
    const { config, policy, governance, repoRoot } = this.ctx;
    const worker = this.start();
    const s = this.sent;
    if (s && s.config === config && s.policy === policy && s.governance === governance && s.repoRoot === repoRoot) return;
    this.sent = { config, policy, governance, repoRoot, autoReviewGate: Boolean(this.ctx.autoReview || this.ctx.autoReviewGate) };
    worker.postMessage({ type: "state", state: this.sent } satisfies WorkerRequest);
  }

  private request(job: ReadJob, onWorked?: (ms: number) => void): Promise<SnapshotBody | string> {
    return new Promise((resolve, reject) => {
      if (this.pending.size >= (this.opts.maxPending ?? 64)) throw new ReadWorkerBusy("too many reads waiting");
      this.refresh();
      const id = this.nextId++;
      const timeoutMs = Math.max(0, this.opts.timeoutMs ?? READ_WORKER_TIMEOUT_MS);
      const timer = setTimeout(() => this.expire(id), timeoutMs);
      this.pending.set(id, { resolve, reject, timer, job, deadline: performance.now() + timeoutMs, onWorked });
      this.queue.push(id);
      this.dispatch();
    });
  }

  snapshot(nowMs: number): Promise<SnapshotBody> {
    return this.request({ type: "snapshot", nowMs }) as Promise<SnapshotBody>;
  }

  /** `onWorked` gets the worker time the call took, if the worker answered. */
  tool(name: string, args: unknown, auth?: ToolCallerAuth, onWorked?: (ms: number) => void): Promise<string> {
    return this.request({
      type: "tool", nowMs: this.ctx.now().getTime(), name, args: args ?? {},
      ...(auth ? { auth: { person: auth.person, requestId: auth.requestId } } : {}),
    }, onWorked) as Promise<string>;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const worker = this.worker;
    if (!worker) return;
    this.retire(worker, new ReadWorkerUnavailable("read worker disposed"));
    await worker.terminate();
  }
}

export function readWorkerUrl(): URL {
  const ext = import.meta.url.endsWith(".js") ? ".js" : ".ts";
  return new URL(`./read-worker${ext}`, import.meta.url);
}

/** File of the main database, or null for an in-memory one, which another connection cannot read. */
export function databaseFile(db: Ctx["db"]): string | null {
  const main = (db.prepare("PRAGMA database_list").all() as { name: string; file: string | null }[]).find((r) => r.name === "main");
  return main?.file && existsSync(main.file) ? main.file : null;
}
