import { parse as parseYaml } from "yaml";

export interface Parsed {
  data: Record<string, unknown>;
  body: string;
}

/** Control characters other than tab/newline/CR, plus bidi and zero-width characters (REQ-576). */
// eslint-disable-next-line no-control-regex
export const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;

export class FrontMatterError extends Error {
  constructor(public readonly path: string, message: string) {
    super(`${path}: ${message}`);
  }
}

const bunYamlParse: ((s: string) => unknown) | undefined =
  typeof (globalThis as { Bun?: { YAML?: { parse?: (s: string) => unknown } } }).Bun?.YAML?.parse === "function"
    ? (globalThis as unknown as { Bun: { YAML: { parse: (s: string) => unknown } } }).Bun.YAML.parse
    : undefined;

// Reusable flat buffer for zero-allocation duplicate-key checking: triples of (indent, keyStart, keyEnd).
let keySlots = new Int32Array(3 * 512);
function ensureKeySlots(need: number): void {
  if (need <= keySlots.length) return;
  const next = new Int32Array(Math.max(need, keySlots.length * 2));
  next.set(keySlots);
  keySlots = next;
}

function keysEqual(s: string, a0: number, a1: number, b0: number, b1: number): boolean {
  const len = a1 - a0;
  if (len !== b1 - b0) return false;
  for (let i = 0; i < len; i++) if (s.charCodeAt(a0 + i) !== s.charCodeAt(b0 + i)) return false;
  return true;
}

function isBlockScalarIndicator(s: string, start: number, end: number): boolean {
  const len = end - start;
  if (len !== 1 && len !== 2) return false;
  const c0 = s.charCodeAt(start);
  if (c0 !== 124 && c0 !== 62) return false; // | or >
  if (len === 1) return true;
  const c1 = s.charCodeAt(start + 1);
  return c1 === 45 || c1 === 43; // - or +
}

/**
 * Guard for Bun's native YAML 1.2 parser: Bun.YAML.parse is ~8x faster and builds flat strings with zero JS AST
 * garbage, but unlike `yaml` with `{ uniqueKeys: true, maxAliasCount: 0 }` it silently overwrites duplicate keys
 * and resolves aliases. Zero-allocation single-pass scanner: returns true only for straightforward block YAML with
 * verified-unique keys and no anchors, aliases, tags, or flow mappings; everything else falls back to `yaml`.
 */
function isSafeForBunYaml(yamlText: string): boolean {
  const len = yamlText.length;
  let slotCount = 0; // number of (indent, k0, k1) triples currently on the active mapping stack
  let blockScalarIndent = -1;
  let lineStart = 0;

  while (lineStart < len) {
    let lineEnd = yamlText.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = len;

    let p = lineStart;
    while (p < lineEnd && yamlText.charCodeAt(p) === 32) p++;
    const indent = p - lineStart;
    lineStart = lineEnd + 1;

    if (p === lineEnd) continue; // blank line
    const first = yamlText.charCodeAt(p);
    if (first === 35) continue; // '#' comment
    if (first === 9) return false; // tab indent

    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }

    // Sequence item: `-` or `- ...`
    if (first === 45 && (p + 1 === lineEnd || yamlText.charCodeAt(p + 1) === 32)) {
      // Pop all mappings at indent >= current indent
      while (slotCount > 0 && keySlots[(slotCount - 1) * 3]! >= indent) slotCount--;
      let q = p + 2;
      while (q < lineEnd && (yamlText.charCodeAt(q) === 32 || yamlText.charCodeAt(q) === 9)) q++;
      if (q < lineEnd) {
        const c0 = yamlText.charCodeAt(q);
        if (c0 === 123 || c0 === 38 || c0 === 42 || c0 === 33) return false; // { & * !
        const colon = yamlText.indexOf(":", q);
        if (colon > q && colon < lineEnd && (colon + 1 === lineEnd || yamlText.charCodeAt(colon + 1) === 32)) {
          for (let k = q; k < colon; k++) {
            const ch = yamlText.charCodeAt(k);
            if (ch === 34 || ch === 39) return false; // quoted key
          }
          let v0 = colon + 1;
          while (v0 < lineEnd && (yamlText.charCodeAt(v0) === 32 || yamlText.charCodeAt(v0) === 9)) v0++;
          let v1 = lineEnd;
          while (v1 > v0 && (yamlText.charCodeAt(v1 - 1) === 32 || yamlText.charCodeAt(v1 - 1) === 9)) v1--;
          if (v0 < v1) {
            const vc = yamlText.charCodeAt(v0);
            if (vc === 38 || vc === 42 || vc === 33 || vc === 123) return false;
            if (isBlockScalarIndicator(yamlText, v0, v1)) blockScalarIndent = indent + 2;
          }
          ensureKeySlots((slotCount + 1) * 3);
          keySlots[slotCount * 3] = indent + 2;
          keySlots[slotCount * 3 + 1] = q;
          keySlots[slotCount * 3 + 2] = colon;
          slotCount++;
        }
      }
      continue;
    }

    // Mapping key: `key: val`
    const colon = yamlText.indexOf(":", p);
    if (colon <= p || colon >= lineEnd) return false;
    if (colon + 1 < lineEnd && yamlText.charCodeAt(colon + 1) !== 32) return false;
    for (let k = p; k < colon; k++) {
      const ch = yamlText.charCodeAt(k);
      if (ch === 34 || ch === 39 || ch === 32) return false;
    }

    // Pop any deeper mappings
    while (slotCount > 0 && keySlots[(slotCount - 1) * 3]! > indent) slotCount--;
    // Check for duplicate key at this exact indent level (walk backwards while indent matches)
    for (let s = slotCount - 1; s >= 0 && keySlots[s * 3]! === indent; s--) {
      if (keysEqual(yamlText, keySlots[s * 3 + 1]!, keySlots[s * 3 + 2]!, p, colon)) return false;
    }
    ensureKeySlots((slotCount + 1) * 3);
    keySlots[slotCount * 3] = indent;
    keySlots[slotCount * 3 + 1] = p;
    keySlots[slotCount * 3 + 2] = colon;
    slotCount++;

    let v0 = colon + 1;
    while (v0 < lineEnd && (yamlText.charCodeAt(v0) === 32 || yamlText.charCodeAt(v0) === 9)) v0++;
    let v1 = lineEnd;
    while (v1 > v0 && (yamlText.charCodeAt(v1 - 1) === 32 || yamlText.charCodeAt(v1 - 1) === 9)) v1--;
    if (v0 < v1) {
      const vc = yamlText.charCodeAt(v0);
      if (vc === 38 || vc === 42 || vc === 33 || vc === 123) return false;
      if (isBlockScalarIndicator(yamlText, v0, v1)) blockScalarIndent = indent;
    }
  }
  return true;
}

/** Parse a Markdown file with a leading `---` YAML block. Throws FrontMatterError when malformed. */
export function parseFrontMatter(text: string, path = "<input>"): Parsed {
  const normalized = text.includes("\r") ? text.replace(/\r\n/g, "\n") : text;
  if (!normalized.startsWith("---\n")) throw new FrontMatterError(path, "missing front matter");
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) throw new FrontMatterError(path, "unterminated front matter");
  const yamlText = normalized.slice(4, end);
  if (FORBIDDEN_CHARS.test(yamlText)) throw new FrontMatterError(path, "control or bidirectional characters in front matter");
  let data: unknown;
  let usedNative = false;
  if (bunYamlParse && isSafeForBunYaml(yamlText)) {
    try {
      data = bunYamlParse(yamlText);
      usedNative = true;
    } catch {
      // Fall back to `yaml` for consistent error messages and full YAML 1.2 edge-case handling.
    }
  }
  if (!usedNative) {
    try {
      // YAML 1.2 core schema: no custom tags, dates stay strings.
      data = parseYaml(yamlText, { schema: "core", uniqueKeys: true, maxAliasCount: 0 });
    } catch (e) {
      throw new FrontMatterError(path, `invalid YAML: ${(e as Error).message}`);
    }
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new FrontMatterError(path, "front matter is not a mapping");
  if (!usedNative) flattenStrings(data);
  const afterFence = normalized.indexOf("\n", end + 1);
  const body = afterFence < 0 ? "" : normalized.slice(afterFence + 1);
  return { data: data as Record<string, unknown>, body };
}

const NEVER = /\uFFFF\uFFFF\uFFFF/;

/**
 * The YAML parser builds a quoted or folded value piece by piece, and the engine keeps such a string as a tree of its
 * pieces until something reads it as a whole. With every record loaded (21,290 on 2026-12-13, 47 million characters
 * of front matter) those trees held 1.1 GB of the 1.46 GB the loaded tree took; the same strings stored flat take
 * 0.34 GB. A regular-expression search makes the engine store the string flat. The value does not change.
 */
function flattenStrings(v: unknown): void {
  if (typeof v === "string") NEVER.test(v);
  else if (Array.isArray(v)) for (const x of v) flattenStrings(x);
  else if (v && typeof v === "object") for (const x of Object.values(v)) flattenStrings(x);
}
