// Tiny hand-written validator combinators for front-matter fields. Rule codes are stable (schema.*).
import { err, type Issue } from "./issues.ts";
import { FORBIDDEN_CHARS } from "./frontmatter.ts";

export interface VCtx {
  path: string;
  out: Issue[];
}

/** Validates one value; `field` is a dotted field path used in messages. */
export type V = (v: unknown, c: VCtx, field: string) => void;

export interface FieldSpec {
  required: boolean;
  v: V;
}

export const req = (v: V): FieldSpec => ({ required: true, v });
export const opt = (v: V): FieldSpec => ({ required: false, v });

function bad(c: VCtx, rule: string, field: string, message: string): void {
  c.out.push(err(c.path, rule, `${field}: ${message}`));
}

export const str: V = (v, c, f) => {
  if (typeof v !== "string" || v.trim() === "") bad(c, "schema.type", f, "must be a non-empty string");
};

export const maxLen = (n: number): V => (v, c, f) => {
  str(v, c, f);
  // UTF-16 length is always >= Unicode code-point count, so avoid allocating `[...v]` when v.length <= n.
  if (typeof v === "string" && v.length > n) {
    const len = [...v].length;
    if (len > n) bad(c, "schema.max-length", f, `must be at most ${n} characters (has ${len})`);
  }
};

/** One line of text (no newline). */
export const line: V = (v, c, f) => {
  str(v, c, f);
  if (typeof v === "string" && /[\r\n]/.test(v)) bad(c, "schema.single-line", f, "must be a single line");
};

export const pattern = (re: RegExp, what: string): V => (v, c, f) => {
  if (typeof v !== "string" || !re.test(v)) bad(c, "schema.format", f, `must be ${what}`);
};

export const oneOf = (values: readonly string[]): V => (v, c, f) => {
  if (typeof v !== "string" || !values.includes(v)) bad(c, "schema.enum", f, `must be one of ${values.join(", ")}`);
};

export const literal = (value: string | number | boolean): V => (v, c, f) => {
  if (v !== value) bad(c, "schema.literal", f, `must be ${JSON.stringify(value)}`);
};

export const bool: V = (v, c, f) => {
  if (typeof v !== "boolean") bad(c, "schema.type", f, "must be true or false");
};

export const int = (min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): V => (v, c, f) => {
  if (typeof v !== "number" || !Number.isInteger(v)) bad(c, "schema.type", f, "must be an integer");
  else if (v < min || v > max) bad(c, "schema.range", f, `must be between ${min} and ${max}`);
};

export const prob: V = (v, c, f) => {
  if (typeof v !== "number" || Number.isNaN(v)) bad(c, "schema.type", f, "must be a number");
  else if (v < 0 || v > 1) bad(c, "schema.range", f, "must be between 0 and 1");
};

/** ISO date (YYYY-MM-DD) or ISO date-time with zone. YAML core schema keeps these as strings. */
export const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const VALID_SHORT_DATES = new Set<string>();
export const date: V = (v, c, f) => {
  if (typeof v === "string") {
    if (v.length === 10 && VALID_SHORT_DATES.has(v)) return;
    if (DATE_RE.test(v) && !Number.isNaN(Date.parse(v))) {
      if (v.length === 10 && VALID_SHORT_DATES.size < 2000) VALID_SHORT_DATES.add(v);
      return;
    }
  }
  bad(c, "schema.date", f, "must be an ISO date or date-time");
};

export const array = (item: V, opts: { min?: number; max?: number } = {}): V => (v, c, f) => {
  if (!Array.isArray(v)) {
    bad(c, "schema.type", f, "must be a list");
    return;
  }
  if (opts.min !== undefined && v.length < opts.min) bad(c, "schema.min-items", f, `needs at least ${opts.min} item(s)`);
  if (opts.max !== undefined && v.length > opts.max) bad(c, "schema.max-items", f, `allows at most ${opts.max} item(s)`);
  v.forEach((x, i) => item(x, c, `${f}[${i}]`));
};

export const anyOf = (what: string, ...vs: V[]): V => (v, c, f) => {
  for (const one of vs) {
    const probe: VCtx = { path: c.path, out: [] };
    one(v, probe, f);
    if (probe.out.length === 0) return;
  }
  bad(c, "schema.type", f, `must be ${what}`);
};

export const object = (spec: Record<string, FieldSpec>, opts: { closed?: boolean } = {}): V => (v, c, f) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    bad(c, "schema.type", f, "must be a mapping");
    return;
  }
  checkFields(v as Record<string, unknown>, spec, c, `${f}.`, opts.closed ?? false);
};

export const record = (key: RegExp, val: V, what: string): V => (v, c, f) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    bad(c, "schema.type", f, "must be a mapping");
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!key.test(k)) bad(c, "schema.format", `${f}.${k}`, `key must be ${what}`);
    val(x, c, `${f}.${k}`);
  }
};

/**
 * Check fields of a mapping. Unknown fields are reported only when `closed` (nested objects);
 * top-level unknown fields are left to the caller.
 */
export function checkFields(data: Record<string, unknown>, spec: Record<string, FieldSpec>, c: VCtx, prefix = "", closed = false): void {
  for (const name in spec) {
    if (!Object.hasOwn(spec, name)) continue;
    const fs = spec[name]!;
    const v = Object.hasOwn(data, name) ? data[name] : undefined;
    if (v === undefined || v === null) {
      if (fs.required) bad(c, "schema.required", prefix + name, "is required");
      continue;
    }
    fs.v(v, c, prefix + name);
  }
  if (closed) {
    for (const k in data) if (Object.hasOwn(data, k) && !Object.hasOwn(spec, k)) bad(c, "schema.unknown-field", prefix + k, "is not a known field");
  }
}

/** Zero-allocation pre-scan for control/zero-width/bidi characters; avoids building field path strings on clean records. */
function hasControlChar(v: unknown): boolean {
  if (typeof v === "string") return FORBIDDEN_CHARS.test(v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) if (hasControlChar(v[i])) return true;
    return false;
  }
  if (v && typeof v === "object") {
    for (const k in v as Record<string, unknown>) {
      if (!Object.hasOwn(v, k)) continue;
      if (FORBIDDEN_CHARS.test(k) || hasControlChar((v as Record<string, unknown>)[k])) return true;
    }
  }
  return false;
}

/** Reject control, zero-width and bidi characters anywhere in decoded front-matter strings (REQ-576). */
export function checkControlChars(v: unknown, c: VCtx, f = ""): void {
  if (!f && !hasControlChar(v)) return;
  if (typeof v === "string") {
    if (FORBIDDEN_CHARS.test(v)) c.out.push(err(c.path, "schema.control-char", `${f || "front matter"}: contains control, invisible or bidirectional characters`));
  } else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) checkControlChars(v[i], c, `${f}[${i}]`);
  } else if (v && typeof v === "object") {
    for (const k in v as Record<string, unknown>) {
      if (!Object.hasOwn(v, k)) continue;
      checkControlChars(k, c, f ? `${f}.<key>` : "<key>");
      checkControlChars((v as Record<string, unknown>)[k], c, f ? `${f}.${k}` : k);
    }
  }
}
