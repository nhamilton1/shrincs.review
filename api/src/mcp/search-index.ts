// Word index over the MCP corpus, kept in a private SQLite FTS5 file. `score()` reads every entry's whole text for every
// query (0.8 s of one core over 64,000 entries, for an unauthenticated tool); this answers the same question from
// posting lists. Results are the same by construction: `hasWord` matches whole runs of ASCII letters and digits in the
// lowercased text, so the text is indexed as exactly those runs. A query word with any other character is not indexable
// and the caller falls back to `score()`.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { MAX_QUERY_TOKENS, textSource, type Entry } from "./corpus.ts";

const runs = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ");

interface Indexed {
  row: number;
  text: Entry["text"];
}

/** Whether `a` and `b` hold the same text, without reading record bodies from disk. */
function sameText(a: Entry["text"], b: Entry["text"]): boolean {
  if (a === b) return true;
  const source = textSource(a);
  if (source !== undefined || textSource(b) !== undefined) return source === textSource(b);
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

export class SearchIndex {
  private readonly db: DatabaseSync;
  private readonly indexed = new Map<string, Indexed>();
  private readonly idOf = new Map<number, string>();
  private readonly find: StatementSync;
  private nextRow = 1;
  private current: ReadonlyMap<string, Entry> | null = null;

  constructor(dir: string) {
    const tmp = mkdtempSync(join(dir, ".search-"));
    this.db = new DatabaseSync(join(tmp, "index.sqlite"));
    this.db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA locking_mode = EXCLUSIVE;");
    this.db.exec("CREATE VIRTUAL TABLE words USING fts5(title, rest, content = '', contentless_delete = 1, detail = column, tokenize = 'ascii')");
    // The open handle keeps the file; without a name nothing is left behind when the process dies.
    rmSync(tmp, { recursive: true, force: true });
    this.find = this.db.prepare("SELECT rowid AS row FROM words WHERE words MATCH ?");
  }

  /** Bring the index to `entries`, touching only entries whose text changed. Returns how many were written. */
  sync(entries: ReadonlyMap<string, Entry>): number {
    if (entries === this.current) return 0;
    this.current = null;
    const add = this.db.prepare("INSERT INTO words (rowid, title, rest) VALUES (?, ?, ?)");
    const del = this.db.prepare("DELETE FROM words WHERE rowid = ?");
    // FTS5 can leave a 64-bit internal lastInsertRowid. Node converts it even for DELETE.run().
    del.setReadBigInts(true);
    let written = 0;
    const drop = (id: string, known: Indexed) => {
      del.run(known.row);
      this.idOf.delete(known.row);
      this.indexed.delete(id);
    };
    this.db.exec("BEGIN");
    try {
      for (const [id, known] of this.indexed) if (!entries.has(id)) drop(id, known);
      for (const [id, e] of entries) {
        const known = this.indexed.get(id);
        if (known && sameText(known.text, e.text)) continue;
        if (known) drop(id, known);
        const row = this.nextRow++;
        const rest = Object.keys(e.text).filter((k) => k !== "title").map((k) => e.text[k]);
        add.run(row, runs(e.text.title ?? ""), runs(`${e.id} ${rest.join(" ")}`));
        this.indexed.set(id, { row, text: e.text });
        this.idOf.set(row, id);
        written++;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      // journal_mode OFF cannot roll back: start over on the next call rather than answer from a partial index.
      try { this.db.exec("COMMIT"); } catch { /* no transaction left */ }
      this.db.exec("INSERT INTO words (words) VALUES ('delete-all')");
      this.indexed.clear();
      this.idOf.clear();
      throw error;
    }
    this.current = entries;
    return written;
  }

  /** `score(entry, q, raw)` for every entry that scores above zero, or null when `q` has a word that is not indexable. */
  scores(entries: ReadonlyMap<string, Entry>, q: ReadonlySet<string>, raw: string): Map<string, number> | null {
    const words = [...q].slice(0, MAX_QUERY_TOKENS);
    if (!words.every((w) => /^[a-z0-9]+$/.test(w))) return null;
    this.sync(entries);
    const byRow = new Map<number, number>();
    for (const word of words) {
      for (const { row } of this.find.all(`"${word}"`) as { row: number }[]) byRow.set(row, (byRow.get(row) ?? 0) + 1);
      for (const { row } of this.find.all(`title : "${word}"`) as { row: number }[]) byRow.set(row, (byRow.get(row) ?? 0) + 2);
    }
    const out = new Map<string, number>();
    for (const [row, s] of byRow) out.set(this.idOf.get(row)!, s);
    if (raw) {
      const id = raw.toLowerCase();
      for (const known of entries.keys()) if (known.toLowerCase() === id) out.set(known, 1000);
    }
    return out;
  }

  close(): void {
    this.db.close();
  }
}
