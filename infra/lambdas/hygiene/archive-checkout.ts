import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RecordCheckout } from "../../../checker/src/loader.ts";

const EMPTY = Buffer.alloc(0);

/** Paths `loadRepo` actually reads; evidence and platform files only need their paths for `walk`/`exists`. */
function needsBytes(path: string): boolean {
  const norm = path.replaceAll("\\", "/");
  if (norm.includes("/evidence/")) return false;
  return norm.endsWith(".md") || norm.endsWith(".yaml") || norm.endsWith("/baseline/CURRENT");
}

/** One complete validation archive. Spill to the ordinary disk loader before large trees crowd out the checker. */
export class ArchiveCheckout implements RecordCheckout {
  private readonly files = new Map<string, Buffer>();
  private readonly dirs = new Map<string, Set<string>>();
  private bytes = 0;
  private spilled = false;

  constructor(private readonly root: string, private readonly byteLimit = 512 * 1024 * 1024) {}

  get source(): RecordCheckout | undefined {
    return this.spilled ? undefined : this;
  }

  private writeDisk(path: string, data: Buffer) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }

  /** Called by the tar reader with normalized, contained absolute paths only. */
  add(path: string, data: Buffer): void {
    const keep = needsBytes(path);
    const stored = keep ? data : EMPTY;
    this.bytes += stored.length;
    if (!this.spilled && (this.bytes > this.byteLimit || this.files.size + this.dirs.size >= 150_000 || path.length > 512)) {
      for (const [p, bytes] of this.files) this.writeDisk(p, bytes);
      this.files.clear();
      this.dirs.clear();
      this.spilled = true;
    }
    if (this.spilled) return this.writeDisk(path, stored);
    if (this.dirs.has(path)) throw new Error("archive checkout: file replaces directory");
    this.files.set(path, stored);
    for (let child = path; child !== this.root; ) {
      const parent = dirname(child);
      if (parent === child || this.files.has(parent)) throw new Error("archive checkout: invalid parent");
      const siblings = this.dirs.get(parent);
      if (siblings) {
        siblings.add(basename(child));
        break;
      }
      this.dirs.set(parent, new Set([basename(child)]));
      child = parent;
    }
  }

  exists(path: string): boolean {
    return this.files.has(path) || this.dirs.has(path);
  }

  read(path: string): string {
    const data = this.files.get(path);
    if (!data) throw new Error(`archive checkout: expected file at ${path}`);
    return data.toString("utf8");
  }

  readBytes(path: string): Buffer {
    const data = this.files.get(path);
    if (!data) throw new Error(`archive checkout: expected file at ${path}`);
    return data;
  }

  list(dir: string): string[] {
    if (this.files.has(dir)) throw new Error(`archive checkout: expected directory at ${dir}`);
    return [...(this.dirs.get(dir) ?? [])];
  }

  walk(dir: string, pred: (path: string) => boolean, out: string[] = []): string[] {
    for (const name of this.list(dir).sort()) {
      const path = join(dir, name);
      if (this.dirs.has(path)) this.walk(path, pred, out);
      else if (pred(path)) out.push(path);
    }
    return out;
  }
}
