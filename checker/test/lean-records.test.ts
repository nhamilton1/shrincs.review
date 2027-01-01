import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSharedRecord, LeanRecordCache, loadRepo, loadRepoAsync, TextSpool } from "../src/index.ts";

const task = (id: string, title: string, body: string) => `---\nid: ${id}\nkind: lead-research\ntitle: ${title}\n---\n${body}`;

describe("LeanRecordCache", () => {
  let dir: string;
  let cache: LeanRecordCache;
  const tree = (name: string) => join(dir, name);
  const write = (name: string, id: string, text: string) => writeFileSync(join(tree(name), "tasks", `${id}.md`), text);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lean-records-"));
    cpSync(join(import.meta.dirname, "fixtures-lean"), tree("a"), { recursive: true });
    cache = new LeanRecordCache(dir);
  });
  afterEach(() => {
    cache.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads the same content as an uncached load, through both loaders", async () => {
    write("a", "TASK-000003", task("TASK-000003", "Unicode", "ünïcode 🦀   body\n"));
    const plain = loadRepo(tree("a"));
    expect(JSON.stringify(await loadRepoAsync(tree("a"), undefined, undefined, cache))).toBe(JSON.stringify(plain));
    expect(JSON.stringify(loadRepo(tree("a"), undefined, cache))).toBe(JSON.stringify(plain));
    expect(structuredClone(loadRepo(tree("a"), undefined, cache).tasks)).toEqual(plain.tasks);
  });

  it("shares unchanged records between trees and parses only changed and new files", async () => {
    const first = loadRepo(tree("a"), undefined, cache);
    cpSync(tree("a"), tree("b"), { recursive: true });
    write("b", "TASK-000002", task("TASK-000002", "Changed", "new body\n"));
    write("b", "TASK-000004", task("TASK-000004", "Added", "added body\n"));
    const misses = cache.stats.misses;
    const second = await loadRepoAsync(tree("b"), undefined, undefined, cache);
    expect(cache.stats.misses - misses).toBe(2);
    expect(second.tasks[0]).toBe(first.tasks[0]);
    expect(second.tasks[1]).not.toBe(first.tasks[1]);
    expect(second.tasks.map((t) => t.body)).toEqual(["first body\n", "new body\n", "added body\n"]);
    // The older tree still reads its own text, also once its checkout is pruned.
    rmSync(tree("a"), { recursive: true });
    expect(first.tasks.map((t) => t.body)).toEqual(["first body\n", "second body\n"]);
  });

  it("keeps the records in use when a later load fails, and forgets removed files after a complete one", async () => {
    const first = loadRepo(tree("a"), undefined, cache);
    cpSync(tree("a"), tree("bad"), { recursive: true });
    write("bad", "TASK-000001", "no front matter");
    await expect(loadRepoAsync(tree("bad"), undefined, undefined, cache)).rejects.toThrow();
    const again = await loadRepoAsync(tree("a"), undefined, undefined, cache);
    expect(again.tasks[1]).toBe(first.tasks[1]);
    cpSync(tree("a"), tree("c"), { recursive: true });
    rmSync(join(tree("c"), "tasks", "TASK-000001.md"));
    await loadRepoAsync(tree("c"), undefined, undefined, cache);
    expect(cache.stats.files).toBe(1);
  });

  it("hands out deeply frozen records and leaves no named file behind", () => {
    const [rec] = loadRepo(tree("a"), undefined, cache).tasks;
    expect(isSharedRecord(rec!)).toBe(true);
    expect(() => { (rec!.data as { title: string }).title = "x"; }).toThrow(TypeError);
    expect(isSharedRecord(loadRepo(tree("a")).tasks[0]!)).toBe(false);
    expect(readdirSync(dir)).toEqual(["a"]);
  });

  it("starts a fresh spool on clear(), so a rebuild after a failed snapshot restore does not grow the old one", () => {
    const c = new LeanRecordCache(dir);
    const spoolOf = (x: LeanRecordCache) => (x as unknown as { spool: TextSpool }).spool;
    const parse = () => ({ data: { a: 1 }, body: Buffer.from("body one", "utf8") });
    const first = c.recordBytes("tasks/a.md", Buffer.from("x"), parse);
    const old = spoolOf(c);
    const oldBytes = old.bytes;
    expect(oldBytes).toBeGreaterThan(0);
    c.clear();
    expect(spoolOf(c)).not.toBe(old);
    expect(spoolOf(c).bytes).toBe(0);
    // The rebuild parses again (the cache is empty) and spools into the new file only.
    const again = c.recordBytes("tasks/a.md", Buffer.from("x"), parse);
    expect(again.body).toBe("body one");
    expect(old.bytes).toBe(oldBytes);
    // A record taken before clear() still reads its body from the old spool.
    expect(first.body).toBe("body one");
    c.close();
  });

  it("reads back spooled text before and after a flush", () => {
    const spool = new TextSpool(dir);
    const texts = ["", "a", "é🦀", "x".repeat(3 << 20), "tail"];
    const readers = texts.map((t) => spool.append(t));
    expect(readers.map((r) => r())).toEqual(texts);
    const late = spool.append("late");
    expect(late()).toBe("late");
    expect(readers.map((r) => r())).toEqual(texts);
    spool.close();
  });

  it("reads back spooled bytes before and after a flush", () => {
    const spool = new TextSpool(dir);
    const texts = ["", "a", "é🦀", "y".repeat(3 << 20), "tail"];
    const readers = texts.map((t) => spool.appendBytes(Buffer.from(t, "utf8")));
    expect(readers.map((r) => r())).toEqual(texts);
    const late = spool.appendBytes(Buffer.from("late", "utf8"));
    expect(late()).toBe("late");
    expect(readers.map((r) => r())).toEqual(texts);
    spool.close();
  });

  it("loads CRLF and unicode bodies through the byte path and hits on unchanged files", () => {
    write("a", "TASK-000003", task("TASK-000003", "Unicode", "ünïcode 🦀\n"));
    writeFileSync(join(tree("a"), "tasks", "TASK-000005.md"), "---\r\nid: TASK-000005\r\nkind: lead-research\r\ntitle: CRLF\r\n---\r\nline1\r\nline2\r\n");
    const plain = loadRepo(tree("a"));
    const first = loadRepo(tree("a"), undefined, cache);
    expect(JSON.stringify(first)).toBe(JSON.stringify(plain));
    expect(first.tasks.map((t) => t.body)).toEqual(plain.tasks.map((t) => t.body));
    expect(first.tasks.find((t) => t.path.endsWith("TASK-000005.md"))?.body).toBe("line1\nline2\n");
    const before = { ...cache.stats };
    const second = loadRepo(tree("a"), undefined, cache);
    expect(cache.stats.misses).toBe(before.misses);
    expect(cache.stats.hits).toBeGreaterThan(before.hits);
    expect(second.tasks.find((t) => t.path.endsWith("TASK-000005.md"))).toBe(first.tasks.find((t) => t.path.endsWith("TASK-000005.md")));
  });
});
