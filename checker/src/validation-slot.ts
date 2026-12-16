// Machine-local limit on concurrent full repository loads (`validate`, `derive`) across every worktree of a clone.
//
// Each run loads every record (22,700 on 2026-12-13). Seven agents validating at once in separate worktrees exhausted
// a 16 GB machine, and agents restarting interrupted runs made it worse. A run now takes one of N slots before it
// loads the Effect runtime, the schemas or any record; the others wait in a small process.
//
// Slots are kernel `flock` locks on `slot-<n>.lock` files under `<git common dir>/shrincs-validate/`, the directory
// every worktree of a clone shares. The kernel drops the lock when its holder exits for any reason (crash, SIGKILL,
// closed terminal), so a lock is never stale and no file has to be cleaned up. A slot file holds a JSON line saying
// who holds it, only so a waiting run can say what it waits for.
//
// SHRINCS_VALIDATE_CONCURRENCY  number of slots, 1 to 64 (default 1; no limit when CI is set); 0 or "off": no limit
// SHRINCS_VALIDATE_WAIT         seconds to wait for a slot before giving up with exit code 75 (default: 60)
// SHRINCS_VALIDATE_LOCK_DIR     directory of the slot files (default: <git common dir>/shrincs-validate)
import { closeSync, constants, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Exit code when no slot frees up within SHRINCS_VALIDATE_WAIT (sysexits EX_TEMPFAIL: try again later). */
export const SLOT_TIMEOUT_EXIT = 75;
/** Default bound on waiting for another full load on this machine; override with SHRINCS_VALIDATE_WAIT (seconds). */
export const DEFAULT_VALIDATE_WAIT_MS = 60_000;
/** Minimum Bun version declared by package.json engines; older versions can stall or misparse records. */
export const MIN_BUN_VERSION = "1.4.0";

/**
 * Write one diagnostic line directly to stderr, bypassing console buffering so a redirected log shows progress
 * while a long command is still running. Never touches stdout (machine output).
 */
export function writeStderrLine(line: string): void {
  try {
    writeSync(2, `${line}\n`);
  } catch {
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      // stderr is closed; nothing useful to do
    }
  }
}

/** Warning for an unsupported runtime version, or undefined for Bun >= MIN_BUN_VERSION. */
export function bunVersionWarning(version: string | undefined): string | undefined {
  const match = version ? /^(\d+)\.(\d+)/.exec(version.trim()) : null;
  const supported = match !== null && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 4));
  if (supported) return undefined;
  const found = version ? `Bun ${version}` : "no Bun runtime";
  return `checker: warning: ${found} detected; this checker requires Bun >= ${MIN_BUN_VERSION} (package.json engines). ` +
    `Install Bun >= ${MIN_BUN_VERSION} or run with "npx --yes bun@${MIN_BUN_VERSION} ..." so local checks match CI.`;
}
const MAX_SLOTS = 64;
const LOCK_EX = 2;
const LOCK_NB = 4;
const POLL_MS = 200;
const REPORT_EVERY_MS = 30_000;
const HOLDER_MAX_BYTES = 2048;

export class ValidationSlotError extends Error {
  constructor(message: string, readonly code: 2 | typeof SLOT_TIMEOUT_EXIT) {
    super(message);
  }
}

export interface SlotSettings {
  slots: number;
  waitMs?: number;
  dir: string;
}

type Env = Record<string, string | undefined>;

const truthy = (v: string | undefined) => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

/** True when `dir` is an existing directory containing git repository metadata (guards against untrusted `.git` files). */
function isGitDir(dir: string): boolean {
  const st = statSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return false;
  return existsSync(join(dir, "HEAD")) || existsSync(join(dir, "config")) || existsSync(join(dir, "objects"));
}

/**
 * The common git directory of the checkout that contains `start`, found without running git: `.git` is either that
 * directory or a file `gitdir: <path>` (a worktree), whose directory names the common one in `commondir`.
 * Validates targets are existing git directories so an untrusted `.git` file cannot redirect lock writes elsewhere.
 */
export function gitCommonDir(start: string): string | undefined {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    const st = statSync(dotGit, { throwIfNoEntry: false });
    if (st?.isDirectory()) return isGitDir(dotGit) ? dotGit : undefined;
    if (st?.isFile()) {
      try {
        const m = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readFileSync(dotGit, "utf8"));
        if (!m) return undefined;
        const gitDir = resolve(dir, m[1]!);
        if (!statSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
        const commonFile = join(gitDir, "commondir");
        const common = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
        return isGitDir(common) ? common : undefined;
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** Slot settings for a run over `root`, or undefined when no limit applies. Throws ValidationSlotError on bad values. */
export function slotSettings(root: string, env: Env = process.env): SlotSettings | undefined {
  const raw = env.SHRINCS_VALIDATE_CONCURRENCY?.trim();
  let slots: number;
  if (raw === undefined || raw === "") {
    if (truthy(env.CI)) return undefined; // CI runners are single-purpose; keep their behaviour unchanged
    slots = 1;
  } else if (raw === "0" || raw.toLowerCase() === "off") {
    return undefined;
  } else if (/^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= MAX_SLOTS) {
    slots = Number(raw);
  } else {
    throw new ValidationSlotError(`SHRINCS_VALIDATE_CONCURRENCY must be 0, off or 1 to ${MAX_SLOTS}, not ${JSON.stringify(raw)}`, 2);
  }
  const waitRaw = env.SHRINCS_VALIDATE_WAIT?.trim();
  let waitMs = DEFAULT_VALIDATE_WAIT_MS;
  if (waitRaw !== undefined && waitRaw !== "") {
    if (!/^\d+(\.\d+)?$/.test(waitRaw)) throw new ValidationSlotError(`SHRINCS_VALIDATE_WAIT must be a number of seconds, not ${JSON.stringify(waitRaw)}`, 2);
    waitMs = Number(waitRaw) * 1000;
  }
  const override = env.SHRINCS_VALIDATE_LOCK_DIR?.trim();
  const common = override ? undefined : gitCommonDir(root);
  // Outside a git checkout (scratch copies, test fixtures) there is no shared directory to coordinate through.
  if (!override && !common) return undefined;
  return { slots, waitMs, dir: override ? resolve(override) : join(common!, "shrincs-validate") };
}

interface FlockHandle {
  lock(fd: number, operation: number): number;
  /** Returns the current thread errno, or undefined if unavailable. */
  errno(): number | undefined;
}

/** The part of bun:ffi used here (the checker builds without Bun's type definitions). */
interface BunFfi {
  FFIType: { i32: number; ptr: number };
  dlopen(lib: string, symbols: Record<string, { args: number[]; returns: number }>): { symbols: Record<string, (...a: number[]) => unknown> };
  read: { i32(ptr: unknown, offset: number): number };
}

/** EWOULDBLOCK / EAGAIN errno values for non-blocking flock contention. */
function isBusyErrno(code: number | undefined): boolean {
  if (code === undefined) return true; // if errno could not be read, assume busy
  return process.platform === "darwin" ? code === 35 : code === 11;
}

/** flock(2) from the C library through bun:ffi; undefined where it is unavailable (Windows, Node). */
async function loadFlock(): Promise<FlockHandle | undefined> {
  if (process.platform === "win32") return undefined;
  let ffi: BunFfi;
  try {
    const specifier = "bun:ffi";
    ffi = (await import(specifier)) as BunFfi;
  } catch {
    return undefined;
  }
  const libs = process.platform === "darwin" ? ["/usr/lib/libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
  const errnoSym = process.platform === "darwin" ? "__error" : "__errno_location";
  for (const lib of libs) {
    try {
      const { symbols } = ffi.dlopen(lib, {
        flock: { args: [ffi.FFIType.i32, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
        [errnoSym]: { args: [], returns: ffi.FFIType.ptr },
      });
      const callFlock = symbols.flock!;
      const callErrno = symbols[errnoSym];
      return {
        lock: (fd, op) => callFlock(fd, op) as number,
        errno: () => {
          if (!callErrno) return undefined;
          const ptr = callErrno();
          return ptr ? ffi.read.i32(ptr, 0) : undefined;
        },
      };
    } catch {
      // try the next name
    }
  }
  return undefined;
}

/** Who holds a slot, from its file (bounded read). Only a hint for the waiting message; never trusted beyond that. */
function describeHolder(path: string): string {
  let fd: number | undefined;
  let text = "";
  try {
    fd = openSync(path, constants.O_RDONLY);
    const buf = Buffer.allocUnsafe(HOLDER_MAX_BYTES);
    const n = readSync(fd, buf, 0, HOLDER_MAX_BYTES, 0);
    text = buf.toString("utf8", 0, n);
  } catch {
    return "unknown";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  try {
    const h = JSON.parse(text) as { pid?: unknown; command?: unknown; root?: unknown; started?: unknown };
    const clean = (v: unknown) => String(v).replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
    if (typeof h.pid === "number") return `pid ${h.pid} (${clean(h.command)} ${clean(h.root)}, since ${clean(h.started)})`;
  } catch {
    // a holder that has not written its line yet
  }
  return "unknown";
}

function closeAll(fds: number[]): void {
  for (const fd of fds) {
    try {
      closeSync(fd);
    } catch {
      // best effort
    }
  }
}

export interface ValidationSlot {
  /** Slot index, or -1 when no limit applies. */
  index: number;
  release(): void;
}

const NO_SLOT: ValidationSlot = { index: -1, release() {} };

/**
 * Wait for and take a validation slot for a full load of `root`. Returns at once when no limit applies. The slot is
 * held until `release()` or until the process exits, whichever comes first.
 */
export async function acquireValidationSlot(
  root: string,
  command: string,
  { env = process.env, log = writeStderrLine }: { env?: Env; log?: (line: string) => void } = {},
): Promise<ValidationSlot> {
  const settings = slotSettings(root, env);
  if (!settings) return NO_SLOT;
  const flock = await loadFlock();
  if (!flock) return NO_SLOT;
  const paths = Array.from({ length: settings.slots }, (_, i) => join(settings.dir, `slot-${i}.lock`));
  const fds: number[] = [];
  try {
    mkdirSync(settings.dir, { recursive: true });
    for (const p of paths) fds.push(openSync(p, constants.O_RDWR | constants.O_CREAT, 0o644));
  } catch (e) {
    closeAll(fds);
    // A read-only or missing git directory must not stop validation; say so once and run without the limit.
    log(`validation slot: cannot use ${settings.dir} (${(e as Error).message}); running without the concurrency limit`);
    return NO_SLOT;
  }
  const started = Date.now();
  let reported = 0;
  for (;;) {
    for (const [i, fd] of fds.entries()) {
      if (flock.lock(fd, LOCK_EX | LOCK_NB) !== 0) {
        const err = flock.errno();
        if (!isBusyErrno(err)) {
          closeAll(fds);
          log(`validation slot: flock failed on ${settings.dir} (errno ${err}); running without the concurrency limit`);
          return NO_SLOT;
        }
        continue;
      }
      for (const other of fds) if (other !== fd) closeSync(other);
      const line = JSON.stringify({ pid: process.pid, command, root, started: new Date().toISOString() });
      try {
        ftruncateSync(fd, 0);
        writeSync(fd, `${line}\n`, 0);
      } catch {
        // the line is only a hint for waiting runs
      }
      if (reported) log(`validation slot: got slot ${i} after ${Math.round((Date.now() - started) / 1000)} s`);
      let held = true;
      return {
        index: i,
        release() {
          if (!held) return;
          held = false;
          try {
            ftruncateSync(fd, 0);
          } catch {
            // best effort
          }
          closeSync(fd); // closing the descriptor drops the lock
        },
      };
    }
    const waited = Date.now() - started;
    if (settings.waitMs !== undefined && waited >= settings.waitMs) {
      closeAll(fds);
      throw new ValidationSlotError(
        `validation slot: no slot free after ${Math.round(waited / 1000)} s (SHRINCS_VALIDATE_WAIT=${Math.round((settings.waitMs ?? DEFAULT_VALIDATE_WAIT_MS) / 1000)}); ` +
          `held by ${paths.map(describeHolder).join("; ")}. Retry, set SHRINCS_VALIDATE_WAIT=<seconds> to wait longer, ` +
          "or SHRINCS_VALIDATE_CONCURRENCY=off to run without the limit.",
        SLOT_TIMEOUT_EXIT,
      );
    }
    if (reported === 0 || waited - reported >= REPORT_EVERY_MS) {
      const waitLimit = `, timeout in ${Math.max(0, Math.ceil(((settings.waitMs ?? DEFAULT_VALIDATE_WAIT_MS) - waited) / 1000))} s`;
      log(
        reported === 0
          ? `validation slot: waiting, ${settings.slots} full load(s) at a time on this machine (SHRINCS_VALIDATE_CONCURRENCY${waitLimit}); held by ${paths.map(describeHolder).join("; ")}`
          : `validation slot: still waiting after ${Math.round(waited / 1000)} s${waitLimit}; held by ${paths.map(describeHolder).join("; ")}`,
      );
      reported = Math.max(waited, 1);
    }
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}
