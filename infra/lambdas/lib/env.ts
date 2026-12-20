// Environment validation and a structured JSON logger that never prints secrets (ADR 5020).

export class EnvError extends Error {
  constructor(readonly missing: string[], readonly invalid: string[] = []) {
    super(`environment: missing [${missing.join(", ")}]${invalid.length ? ` invalid [${invalid.join(", ")}]` : ""}`);
    this.name = "EnvError";
  }
}

export type EnvSource = Record<string, string | undefined>;

/**
 * Read every name in `required` (non-empty after trim) plus any present `optional` names.
 * Throws EnvError listing all missing names at once. Repository slugs and https origins are shape-checked.
 */
export function readEnv<R extends string, O extends string = never>(
  required: readonly R[],
  optional: readonly O[] = [],
  env: EnvSource = process.env,
): Record<R, string> & Partial<Record<O, string>> {
  const out: Record<string, string> = {};
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const name of [...required, ...optional]) {
    const v = env[name]?.trim();
    if (!v) {
      if ((required as readonly string[]).includes(name)) missing.push(name);
      continue;
    }
    if (/_REPO$/.test(name) && !REPO_RE.test(v)) invalid.push(name);
    else if (name === "TASK_API_BASE" && !isHttpsOrigin(v)) invalid.push(name);
    else out[name] = v;
  }
  if (missing.length || invalid.length) throw new EnvError(missing, invalid);
  return out as Record<R, string> & Partial<Record<O, string>>;
}

export const REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** Default for CONTENT_REPO / PLATFORM_REPO (owner decision; still configuration, ADR 0001). */
export const DEFAULT_REPO = "shrincsnet/shrincs.review";

/** `https://host[:port]` without path, or plain http only for loopback (local tests). */
export function isHttpsOrigin(v: string): boolean {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.pathname !== "/" && u.pathname !== "") return false;
  if (u.search || u.hash || u.username || u.password) return false;
  return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"));
}

/** Parse a positive integer env value with a default. */
export function intEnv(v: string | undefined, dflt: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (v === undefined || v.trim() === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new EnvError([], [`value ${JSON.stringify(v)}`]);
  return n;
}

// ---------------------------------------------------------------- logger

const NON_TOKEN_SECRET_KEY = /secret|jwt|authorization|signature|password|passwd|private|credential|cookie|^key$|_key(?:_|$)|apikey/i;
const SECRET_KEY = /token|secret|jwt|authorization|signature|password|passwd|private|credential|cookie|^key$|_key$|apikey/i;
// Token-count telemetry keys are not credentials when their value is a number (or null for an absent usage field).
// Explicit provider keys plus non-secret `*_tokens` numeric counts are safe; any non-token secret keyword,
// credential-looking token names (`token`, `access_token`, `api_tokens`, ...), and any string/object under a
// token-named key stay redacted.
const TELEMETRY_TOKEN_KEYS = new Set([
  "input_tokens", "output_tokens",
  "cache_read_input_tokens", "cache_write_input_tokens",
  "cache_read_tokens", "cache_write_tokens", "cache_creation_input_tokens",
  "total_tokens", "max_tokens", "reasoning_tokens", "thinking_tokens",
  "prompt_tokens", "completion_tokens", "cached_tokens",
]);
const SECRET_TOKEN_KEY = /(?:^|_)(?:access|auth|bearer|refresh|id|session|api|csrf|oauth|github|gitlab|secret|private|signing|encryption|delivery|hmac|poll|device|reset|invite|recovery|verify|verification|webhook|install|installation|pat|bot)_?tokens?$/i;
function isTelemetryTokenCount(key: string, value: unknown): boolean {
  if (value !== null && typeof value !== "number") return false;
  if (NON_TOKEN_SECRET_KEY.test(key) || SECRET_TOKEN_KEY.test(key)) return false;
  return TELEMETRY_TOKEN_KEYS.has(key.toLowerCase()) || /^[A-Za-z][A-Za-z0-9_]*_tokens$/i.test(key);
}
// GitHub tokens (ghs_/ghp_/gho_/ghu_/ghr_/github_pat_), JWTs, PEM blocks, sha256= HMACs.
const SECRET_VALUE = /\b(?:gh[psoure]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)|sha256=[0-9a-f]{64}/g;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]");
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message, depth + 1) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isTelemetryTokenCount(k, v)) out[k] = v;
      else out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export type Level = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/** One JSON object per line on stdout/stderr. Keys that look secret and values that look like tokens are redacted. */
export function makeLogger(base: Record<string, unknown> = {}, sink: (line: string, level: Level) => void = defaultSink): Logger {
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    const rec = redact({ ...base, ...fields }) as Record<string, unknown>;
    sink(JSON.stringify({ level, msg: redact(msg), at: new Date().toISOString(), ...rec }), level);
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (f) => makeLogger({ ...base, ...f }, sink),
  };
}

function defaultSink(line: string, level: Level): void {
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

export const silentLogger: Logger = makeLogger({}, () => {});
