// Transaction contract of the SQLite adapter (ADR 0002). Any replacement (e.g. an Effect SQL client) must keep
// these behaviours: BEGIN IMMEDIATE writer locking across connections, nested calls joining the outer transaction
// through savepoints, audit rows committing or rolling back with the state they describe, and busy_timeout waiting.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendAudit, verifyDbChain } from "../src/audit.ts";
import { get, getMeta, openDb, run, setMeta, tx, type Db } from "../src/db.ts";

let dir: string;
const open: Db[] = [];
const file = () => join(dir, "api.db");
/** A second connection to the same file, as another process (or Lambda) would hold. */
function connect(busyMs?: number): Db {
  const db = openDb(file());
  if (busyMs !== undefined) db.exec(`PRAGMA busy_timeout = ${busyMs};`);
  open.push(db);
  return db;
}
const count = (db: Db, sql: string): number => (get<{ n: number }>(db, sql) as { n: number }).n;
const auditCount = (db: Db) => count(db, "SELECT COUNT(*) AS n FROM audit");
const audit = (db: Db, object: string) =>
  appendAudit(db, { at: "2026-12-13T00:00:00.000Z", actor: "system", op: "test.op", object, request_id: `req-${object}` });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tx-parity-"));
});
afterEach(() => {
  for (const db of open.splice(0)) if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("connection settings", () => {
  it("file databases use WAL and a 5 s busy timeout", () => {
    const db = connect();
    expect(get<{ journal_mode: string }>(db, "PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(get<{ timeout: number }>(db, "PRAGMA busy_timeout")?.timeout).toBe(5000);
  });
});

describe("locking across connections", () => {
  it("a second writer is refused while the first holds BEGIN IMMEDIATE, and readers see only committed data", () => {
    const a = connect();
    const b = connect(0);
    setMeta(a, "k", "before");
    tx(a, () => {
      setMeta(a, "k", "during");
      expect(() => tx(b, () => setMeta(b, "k", "b"))).toThrow(/locked|busy/i);
      expect(getMeta(b, "k")).toBe("before"); // WAL snapshot: no dirty read
    });
    expect(getMeta(b, "k")).toBe("during");
    // The refused tx left b usable at depth 0: its next tx starts a real transaction and commits.
    tx(b, () => setMeta(b, "k", "b"));
    expect(getMeta(a, "k")).toBe("b");
  });

  it("the write lock is taken at BEGIN, not at the first write (no read-then-upgrade deadlock)", () => {
    const a = connect();
    const b = connect(0);
    tx(a, () => {
      // a has only read so far; b must still be refused before it reads anything.
      getMeta(a, "k");
      expect(() => tx(b, () => getMeta(b, "k"))).toThrow(/locked|busy/i);
    });
  });
});

describe("busy timeout", () => {
  it("a writer waits for busy_timeout before failing", () => {
    const a = connect();
    const b = connect(150);
    tx(a, () => {
      const t0 = performance.now();
      expect(() => tx(b, () => setMeta(b, "k", "b"))).toThrow(/locked|busy/i);
      expect(performance.now() - t0).toBeGreaterThanOrEqual(100);
    });
  });

  it("a writer blocked by another thread's transaction proceeds once it commits", async () => {
    const b = connect(); // finish setup before the worker takes the lock
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(
      `const { workerData } = require("node:worker_threads");
       const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(workerData.path);
       const s = new Int32Array(workerData.buf);
       db.exec("BEGIN IMMEDIATE");
       db.prepare("INSERT INTO meta (key, value) VALUES ('w', 'worker')").run();
       Atomics.store(s, 0, 1); Atomics.notify(s, 0);
       if (Atomics.wait(s, 0, 1, 5000) === "timed-out") throw new Error("waiting writer did not signal");
       Atomics.wait(s, 0, 2, 250); // hold the lock for 250 ms after the writer is ready
       db.exec("COMMIT"); db.close();`,
      { eval: true, workerData: { path: file(), buf: signal.buffer } },
    );
    const done = new Promise((res, rej) => { worker.once("exit", res); worker.once("error", rej); });
    try {
      expect(Atomics.wait(signal, 0, 0, 5000)).not.toBe("timed-out");
      const t0 = performance.now();
      Atomics.store(signal, 0, 2);
      Atomics.notify(signal, 0);
      tx(b, () => setMeta(b, "k", "after-worker"));
      expect(performance.now() - t0).toBeGreaterThanOrEqual(150);
      expect(getMeta(b, "w")).toBe("worker");
      expect(getMeta(b, "k")).toBe("after-worker");
    } finally {
      await done;
    }
  });
});

describe("nested transactions", () => {
  it("a caught inner failure rolls back only the inner work", () => {
    const db = connect();
    tx(db, () => {
      setMeta(db, "outer", "1");
      expect(() => tx(db, () => { setMeta(db, "inner", "1"); throw new Error("inner"); })).toThrow("inner");
      setMeta(db, "after", "1");
    });
    expect([getMeta(db, "outer"), getMeta(db, "inner"), getMeta(db, "after")]).toEqual(["1", undefined, "1"]);
  });

  it("inner success joins the outer transaction and rolls back with it", () => {
    const db = connect();
    const other = connect(0);
    expect(() =>
      tx(db, () => {
        tx(db, () => tx(db, () => setMeta(db, "deep", "1")));
        expect(getMeta(other, "deep")).toBeUndefined(); // released savepoint is not a commit
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(getMeta(db, "deep")).toBeUndefined();
    expect(db.isTransaction).toBe(false);
    tx(db, () => setMeta(db, "next", "1")); // depth was reset
    expect(getMeta(other, "next")).toBe("1");
  });

  it("returns the body's value at every depth", () => {
    const db = connect();
    expect(tx(db, () => tx(db, () => 42))).toBe(42);
  });

  it("depth is per connection", () => {
    const a = connect();
    const b = connect(0);
    tx(a, () => {
      // b is not nested inside a: it must try its own BEGIN IMMEDIATE (and be refused), not a savepoint on a.
      expect(() => tx(b, () => 1)).toThrow(/locked|busy/i);
    });
  });
});

describe("audit atomicity", () => {
  it("state and audit entry commit together or not at all", () => {
    const db = connect();
    tx(db, () => { setMeta(db, "s", "1"); audit(db, "ok"); });
    expect(() => tx(db, () => { setMeta(db, "s", "2"); audit(db, "bad"); throw new Error("abort"); })).toThrow("abort");
    expect(getMeta(db, "s")).toBe("1");
    expect(auditCount(db)).toBe(1);
    expect(verifyDbChain(db).ok).toBe(true);
  });

  it("a caught nested failure removes its audit entry and keeps the chain contiguous", () => {
    const db = connect();
    tx(db, () => {
      audit(db, "a");
      expect(() => tx(db, () => { audit(db, "b"); throw new Error("x"); })).toThrow("x");
      audit(db, "c");
    });
    expect(count(db, "SELECT MAX(seq) AS n FROM audit")).toBe(2);
    expect(verifyDbChain(db)).toMatchObject({ ok: true, bad_seq: null });
  });

  it("interleaved writers on two connections extend one valid chain", () => {
    const a = connect();
    const b = connect();
    for (let i = 0; i < 6; i++) {
      const db = i % 2 ? b : a;
      tx(db, () => audit(db, `o${i}`));
    }
    expect(auditCount(a)).toBe(6);
    expect(verifyDbChain(b).ok).toBe(true);
  });

  it("audit rows are append-only even inside a transaction", () => {
    const db = connect();
    tx(db, () => audit(db, "a"));
    expect(() => tx(db, () => run(db, "DELETE FROM audit"))).toThrow(/append-only/);
    expect(auditCount(db)).toBe(1);
  });
});

describe("synchronous bodies only", () => {
  it("rolls back instead of committing before a lazy Effect runs", () => {
    const db = connect();
    const body = () => {
      setMeta(db, "partial", "1");
      return Effect.sync(() => audit(db, "late"));
    };
    // @ts-expect-error returning an Effect would separate the audit entry from its write
    expect(() => tx(db, body)).toThrow(/lazy Effect/);
    expect(getMeta(db, "partial")).toBeUndefined();
    expect(auditCount(db)).toBe(0);
  });

  it("rejects async bodies before they can schedule a write outside the transaction", async () => {
    const db = connect();
    let started = false;
    const body = async () => {
      started = true;
      await Promise.resolve();
      setMeta(db, "late", "1");
    };
    // @ts-expect-error async bodies are also rejected at compile time
    expect(() => tx(db, body)).toThrow(/synchronous/);
    await Promise.resolve();
    expect(started).toBe(false);
    expect(getMeta(db, "late")).toBeUndefined();
  });

  it("observes a returned rejection and rolls back synchronous writes", async () => {
    const db = connect();
    const body = () => {
      setMeta(db, "sync", "1");
      return Promise.reject(new Error("escaped rejection"));
    };
    // @ts-expect-error ordinary functions cannot return promises either
    expect(() => tx(db, body)).toThrow(/synchronous/);
    await new Promise<void>((resolve) => setImmediate(resolve)); // Vitest reports unhandled rejections by now.
    expect(getMeta(db, "sync")).toBeUndefined();
    expect(db.isTransaction).toBe(false);
    tx(db, () => setMeta(db, "next", "1"));
    expect(getMeta(connect(), "next")).toBe("1");
  });

  it("rejects a promise from a nested body without aborting the outer transaction", () => {
    const db = connect();
    tx(db, () => {
      setMeta(db, "outer", "1");
      const body = (): unknown => {
        setMeta(db, "inner", "1");
        return Promise.resolve();
      };
      expect(() => tx(db, body)).toThrow(TypeError);
    });
    expect([getMeta(db, "outer"), getMeta(db, "inner")]).toEqual(["1", undefined]);
  });

  it("rejects a custom lazy thenable without invoking then and rolls back writes", () => {
    const db = connect();
    const then = vi.fn();
    const body = (): unknown => {
      setMeta(db, "lazy_thenable", "1");
      // oxlint-disable-next-line unicorn/no-thenable -- deliberately testing custom lazy-thenable rejection
      return { then };
    };
    expect(() => tx(db, body)).toThrow(TypeError);
    expect(then).not.toHaveBeenCalled();
    expect(getMeta(db, "lazy_thenable")).toBeUndefined();
    expect(db.isTransaction).toBe(false);
  });
});
