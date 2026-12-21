import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, sep } from "node:path";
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

  constructor(
    public readonly root: string,
    private readonly byteLimit = 512 * 1024 * 1024,
    private readonly entryLimit = 1_000_000,
  ) {}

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
    if (!this.spilled && (this.bytes > this.byteLimit || this.files.size + this.dirs.size >= this.entryLimit || path.length > 512)) {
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

  /** Whether `path` is a directory in this checkout (false for files and missing paths). */
  isDirectory(path: string): boolean {
    return this.dirs.has(path);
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

/**
 * Read-only view of an `ArchiveCheckout` with a small set of added/modified files and deletions applied on top.
 * Keys are normalized absolute paths under `base.root`; the base checkout is never mutated and unchanged files are
 * read directly from it, so constructing and walking the overlay costs O(changed), not O(base files).
 */
export class OverlayArchiveCheckout implements RecordCheckout {
  readonly root: string;
  private readonly added = new Map<string, Buffer>();
  private readonly deleted = new Set<string>();
  /** Directories that gain at least one added/modified child (file or subdirectory). */
  private readonly addedDirs = new Map<string, Set<string>>();
  /** All directories whose listing can differ from `base` because of an addition or deletion below them. */
  private readonly modifiedDirs = new Set<string>();

  constructor(
    private readonly base: ArchiveCheckout,
    addedOrModified: ReadonlyMap<string, Buffer>,
    deleted: ReadonlySet<string>,
  ) {
    this.root = base.root;
    const inside = (path: string) => path === this.root || path.startsWith(this.root + sep);
    for (const raw of deleted) {
      const path = normalize(raw);
      if (inside(path)) this.deleted.add(path);
    }
    for (const [raw, bytes] of addedOrModified) {
      const path = normalize(raw);
      if (!inside(path) || this.deleted.has(path)) continue;
      this.added.set(path, bytes);
    }
    const noteAncestors = (path: string, addedChild: boolean) => {
      for (let child = path; child !== this.root; ) {
        const parent = dirname(child);
        if (parent === child || !inside(parent)) break;
        this.modifiedDirs.add(parent);
        if (addedChild) {
          let children = this.addedDirs.get(parent);
          if (!children) this.addedDirs.set(parent, (children = new Set()));
          children.add(basename(child));
        }
        child = parent;
      }
    };
    for (const path of this.added.keys()) noteAncestors(path, true);
    for (const path of this.deleted) noteAncestors(path, false);
  }

  /** True when `p` or an ancestor in `base` was removed or replaced by an added file. */
  private isBaseHidden(p: string): boolean {
    if (this.deleted.has(p)) return true;
    for (let cur = p; cur !== this.root; ) {
      const parent = dirname(cur);
      if (parent === cur) break;
      if (this.deleted.has(parent) || this.added.has(parent)) return true;
      cur = parent;
    }
    return false;
  }

  /** True when `dir` still has at least one surviving file or subdirectory after overlay operations. */
  private hasContent(dir: string): boolean {
    if (this.added.has(dir)) return false;
    if (this.addedDirs.get(dir)?.size) return true;
    if (this.isBaseHidden(dir)) return false;
    if (!this.base.isDirectory(dir)) return false;
    for (const name of this.base.list(dir)) {
      const child = join(dir, name);
      if (this.added.has(child) || this.addedDirs.has(child)) return true;
      if (this.deleted.has(child)) continue;
      if (this.base.isDirectory(child)) {
        if (this.hasContent(child)) return true;
      } else if (this.base.exists(child)) {
        return true;
      }
    }
    return false;
  }

  private isDirectory(path: string): boolean {
    const p = normalize(path);
    if (this.added.has(p)) return false;
    if (this.addedDirs.has(p)) return true;
    if (this.isBaseHidden(p)) return false;
    if (!this.modifiedDirs.has(p)) return this.base.isDirectory(p);
    return this.base.isDirectory(p) && this.hasContent(p);
  }

  exists(path: string): boolean {
    const p = normalize(path);
    if (this.added.has(p) || this.addedDirs.has(p)) return true;
    if (this.isBaseHidden(p)) return false;
    if (this.base.isDirectory(p)) return this.hasContent(p);
    return this.base.exists(p);
  }

  read(path: string): string {
    const p = normalize(path);
    const added = this.added.get(p);
    if (added) return added.toString("utf8");
    if (this.addedDirs.has(p) || this.isBaseHidden(p)) throw new Error(`archive checkout: expected file at ${p}`);
    return this.base.read(p);
  }

  readBytes(path: string): Buffer {
    const p = normalize(path);
    const added = this.added.get(p);
    if (added) return added;
    if (this.addedDirs.has(p) || this.isBaseHidden(p)) throw new Error(`archive checkout: expected file at ${p}`);
    return this.base.readBytes(p);
  }

  list(dir: string): string[] {
    const d = normalize(dir);
    if (this.added.has(d)) throw new Error(`archive checkout: expected directory at ${d}`);
    const addedDir = this.addedDirs.has(d);
    const baseVisible = !this.isBaseHidden(d);
    const baseDir = baseVisible && this.base.isDirectory(d);
    if (!baseDir && !addedDir) {
      if (baseVisible && this.base.exists(d)) throw new Error(`archive checkout: expected directory at ${d}`);
      return [];
    }
    const names = new Set<string>();
    if (baseDir) {
      for (const name of this.base.list(d)) {
        const child = join(d, name);
        if (this.added.has(child) || this.addedDirs.has(child)) {
          names.add(name);
        } else if (this.deleted.has(child)) {
          continue;
        } else if (this.base.isDirectory(child)) {
          if (this.hasContent(child)) names.add(name);
        } else if (this.base.exists(child)) {
          names.add(name);
        }
      }
    }
    const addedChildren = this.addedDirs.get(d);
    if (addedChildren) {
      for (const name of addedChildren) {
        names.add(name);
      }
    }
    return [...names];
  }

  walk(dir: string, pred: (path: string) => boolean, out: string[] = []): string[] {
    const d = normalize(dir);
    for (const name of this.list(d).sort()) {
      const path = join(d, name);
      if (this.isDirectory(path)) this.walk(path, pred, out);
      else if (pred(path)) out.push(path);
    }
    return out;
  }
}
