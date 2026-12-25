import { parse as parseYaml } from "yaml";

export interface Parsed {
  data: Record<string, unknown>;
  body: string;
}

/** Control characters other than tab/newline/CR, plus bidi and zero-width characters (REQ-576). */
// eslint-disable-next-line no-control-regex
export const FORBIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFFE\uFFFF]/;

export class FrontMatterError extends Error {
  constructor(public readonly path: string, message: string) {
    super(`${path}: ${message}`);
  }
}

/**
 * Bun's native YAML 1.2 parser misparsed unquoted line ranges (e.g. `lines: 298-309` -> `298`) and some
 * mappings in Bun 1.3.x. Require Bun >= 1.4.0 before enabling the native fast path; older versions fall back
 * cleanly to the `yaml` npm parser.
 */
export function isBunYamlVersionSupported(version: string | undefined): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 4);
}

const bunGlobal = (globalThis as {
  Bun?: { version?: string; YAML?: { parse?: (s: string) => unknown } };
}).Bun;

const bunYamlParse: ((s: string) => unknown) | undefined =
  isBunYamlVersionSupported(bunGlobal?.version) && typeof bunGlobal?.YAML?.parse === "function"
    ? bunGlobal.YAML.parse
    : undefined;

// Reusable flat buffer for zero-allocation duplicate-key and value-state checking:
// 4-tuples of (indent, keyStart, keyEnd, valState) where valState is:
//   0 = empty (no value yet), -1 = nested mapping, -2 = inline value, > 0 = sequence at indent (valState - 1).
const SLOT_STRIDE = 4;
let keySlots = new Int32Array(SLOT_STRIDE * 512);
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

/**
 * Only plain ASCII identifier keys (`[A-Za-z_][A-Za-z0-9_-]*`) that cannot be canonicalized by YAML 1.2 core schema
 * (booleans, nulls, numbers) or split by whitespace/tabs/nested sequence dashes are accepted for the Bun native path.
 */
function isSafePlainKey(s: string, start: number, end: number): boolean {
  const len = end - start;
  if (len <= 0) return false;
  const c0 = s.charCodeAt(start);
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95)) return false; // [A-Za-z_]
  for (let i = start + 1; i < end; i++) {
    const ch = s.charCodeAt(i);
    if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 45)) {
      return false; // [A-Za-z0-9_-]
    }
  }
  if (len === 4) {
    const sub = s.slice(start, end);
    if (sub === "true" || sub === "True" || sub === "TRUE" || sub === "null" || sub === "Null" || sub === "NULL") return false;
  } else if (len === 5) {
    const sub = s.slice(start, end);
    if (sub === "false" || sub === "False" || sub === "FALSE") return false;
  }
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

function isYamlSpecialFloatAt(s: string, start: number, end: number, dotIdx: number): boolean {
  if (dotIdx + 4 > end) return false;
  const c1 = s.charCodeAt(dotIdx + 1);
  const c2 = s.charCodeAt(dotIdx + 2);
  const c3 = s.charCodeAt(dotIdx + 3);
  const isInf = (c1 === 105 || c1 === 73) && (c2 === 110 || c2 === 78) && (c3 === 102 || c3 === 70);
  const isNan = (c1 === 110 || c1 === 78) && (c2 === 97 || c2 === 65) && (c3 === 110 || c3 === 78);
  if (!isInf && !isNan) return false;
  if (dotIdx + 4 < end) {
    const next = s.charCodeAt(dotIdx + 4);
    if (next !== 32 && next !== 9 && next !== 93 && next !== 44 && next !== 35) return false;
  }
  if (dotIdx === start) return true;
  const prev = s.charCodeAt(dotIdx - 1);
  if (prev === 32 || prev === 9 || prev === 91 || prev === 44) return true;
  if (isInf && (prev === 43 || prev === 45)) { // '+' or '-' before .inf
    if (dotIdx - 1 === start) return true;
    const beforeSign = s.charCodeAt(dotIdx - 2);
    return beforeSign === 32 || beforeSign === 9 || beforeSign === 91 || beforeSign === 44;
  }
  return false;
}

/** Index just after the closing quote of a quoted scalar starting at `start`, or -1 when unterminated. */
function quotedEnd(s: string, start: number): number {
  const quote = s.charCodeAt(start);
  let k = start + 1;
  if (quote === 34) {
    while (k < s.length) {
      const c = s.charCodeAt(k);
      if (c === 92) { k += 2; if (k > s.length) return -1; continue; }
      if (c === 34) return k + 1;
      k++;
    }
    return -1;
  }
  while (k < s.length) {
    const c = s.charCodeAt(k);
    if (c === 39) {
      if (k + 1 < s.length && s.charCodeAt(k + 1) === 39) { k += 2; continue; }
      return k + 1;
    }
    k++;
  }
  return -1;
}

/** After a quoted or flow value ends, only spaces and a separated `# comment` may precede the newline. */
function lineAfterValue(s: string, end: number): number {
  let k = end;
  let spaced = false;
  while (k < s.length) {
    const c = s.charCodeAt(k);
    if (c === 32 || c === 9) { k++; spaced = true; continue; }
    if (c === 10) return k + 1;
    if (c === 35 && spaced) {
      while (k < s.length && s.charCodeAt(k) !== 10) k++;
      return k < s.length ? k + 1 : s.length;
    }
    return -1;
  }
  return s.length;
}

/**
 * Plain scalar on one line: no leading indicator, no unquoted `: `, no braces/`{` flow ambiguity, and no YAML 1.2
 * special float. Quotes, `&`, `*` and `!` inside an already-started plain scalar are text (verified against `yaml`).
 */
function isSafePlainValue(s: string, start: number, end: number): boolean {
  if (start >= end) return true;
  const vc = s.charCodeAt(start);
  if (vc === 38 || vc === 42 || vc === 33 || vc === 123 || vc === 125 || vc === 124 || vc === 62 || vc === 39 || vc === 34 || vc === 37 || vc === 64 || vc === 96 || vc === 63 || vc === 58 || vc === 44 || vc === 93 || vc === 35) return false;
  if (vc === 45 && (start + 1 === end || s.charCodeAt(start + 1) === 32 || s.charCodeAt(start + 1) === 9)) return false;
  let bracketDepth = 0;
  for (let k = start; k < end; k++) {
    const ch = s.charCodeAt(k);
    if (ch === 35 && k > start && (s.charCodeAt(k - 1) === 32 || s.charCodeAt(k - 1) === 9)) break; // comment
    if (ch === 123 || ch === 125) return false;
    if (ch === 58 && (k + 1 === end || s.charCodeAt(k + 1) === 32 || s.charCodeAt(k + 1) === 9)) return false;
    if (ch === 46 && isYamlSpecialFloatAt(s, start, end, k)) return false;
    if (ch === 91) { bracketDepth++; continue; }
    if (ch === 93) {
      if (bracketDepth <= 0) return false;
      bracketDepth--;
      continue;
    }
    if (bracketDepth > 0 && ch === 58) return false;
  }
  return bracketDepth === 0;
}

/** A more-indented continuation line of a plain scalar (already known to start inside prose, not a new node). */
function isSafePlainContinuation(s: string, start: number, end: number): boolean {
  if (start >= end) return true;
  const c0 = s.charCodeAt(start);
  if (c0 === 38 || c0 === 42 || c0 === 33 || c0 === 123 || c0 === 125 || c0 === 124 || c0 === 62 || c0 === 39 || c0 === 34 || c0 === 44 || c0 === 63 || c0 === 58 || c0 === 35 || c0 === 93) return false;
  if (c0 === 45 && (start + 1 === end || s.charCodeAt(start + 1) === 32 || s.charCodeAt(start + 1) === 9)) return false;
  for (let k = start; k < end; k++) {
    const ch = s.charCodeAt(k);
    if (ch === 35 && k > start && (s.charCodeAt(k - 1) === 32 || s.charCodeAt(k - 1) === 9)) return true; // trailing comment
    if (ch === 123 || ch === 125) return false;
    if (ch === 58 && (k + 1 === end || s.charCodeAt(k + 1) === 32 || s.charCodeAt(k + 1) === 9)) return false;
    if (ch === 46 && isYamlSpecialFloatAt(s, start, end, k)) return false;
  }
  return true;
}

/**
 * Validator for YAML flow values (`{...}` and `[...]`, possibly across lines): quoted or plain scalars, nested flow
 * collections, simple unquoted/quoted mapping keys with verified uniqueness. Anchors, aliases, tags, comments inside
 * flow, block scalars, special floats, and ambiguous colon spacing return -1 and fall back to `yaml`.
 */
function scanFlowValue(s: string, start: number): number {
  let k = start;
  const skipWs = () => {
    while (k < s.length) {
      const c = s.charCodeAt(k);
      if (c === 32 || c === 9 || c === 10) k++;
      else break;
    }
  };
  const readQuoted = (): boolean => {
    const end = quotedEnd(s, k);
    if (end < 0) return false;
    k = end;
    return true;
  };
  const readKey = (): { text: string; quoted: boolean } | null => {
    skipWs();
    if (k >= s.length) return null;
    const c = s.charCodeAt(k);
    if (c === 34 || c === 39) {
      const startQ = k;
      const end = quotedEnd(s, k);
      if (end < 0) return null;
      const raw = s.slice(startQ + 1, end - 1);
      if (raw.includes("\n") || (c === 34 && raw.includes("\\"))) return null;
      k = end;
      return { text: c === 39 ? raw.replaceAll("''", "'") : raw, quoted: true };
    }
    const ks = k;
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95)) return null;
    k++;
    while (k < s.length) {
      const ch = s.charCodeAt(k);
      if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 45) k++;
      else break;
    }
    if (!isSafePlainKey(s, ks, k)) return null;
    return { text: s.slice(ks, k), quoted: false };
  };
  const readPlain = (): boolean => {
    const ps = k;
    while (k < s.length) {
      const c = s.charCodeAt(k);
      if (c === 10 || c === 44 || c === 93 || c === 125) break;
      k++;
    }
    let pe = k;
    while (pe > ps && (s.charCodeAt(pe - 1) === 32 || s.charCodeAt(pe - 1) === 9)) pe--;
    if (pe === ps) return false;
    const c0 = s.charCodeAt(ps);
    if (c0 === 35 || c0 === 38 || c0 === 42 || c0 === 33 || c0 === 124 || c0 === 62 || c0 === 63 || c0 === 58 || c0 === 44 || c0 === 39 || c0 === 34 || c0 === 91 || c0 === 93 || c0 === 123 || c0 === 125) return false;
    if (c0 === 45 && (pe === ps + 1 || s.charCodeAt(ps + 1) === 32 || s.charCodeAt(ps + 1) === 9)) return false;
    for (let j = ps; j < pe; j++) {
      const ch = s.charCodeAt(j);
      if (ch === 91 || ch === 123 || ch === 125 || ch === 38 || ch === 42 || ch === 33 || ch === 124) return false;
      if (ch === 35 && j > ps && (s.charCodeAt(j - 1) === 32 || s.charCodeAt(j - 1) === 9)) return false;
      if (ch === 58 && (j + 1 === pe || s.charCodeAt(j + 1) === 32 || s.charCodeAt(j + 1) === 9 || s.charCodeAt(j + 1) === 44 || s.charCodeAt(j + 1) === 93 || s.charCodeAt(j + 1) === 125)) return false;
      if (ch === 46 && isYamlSpecialFloatAt(s, ps, pe, j)) return false;
    }
    return true;
  };
  const parseNode = (depth: number): boolean => {
    if (depth > 8) return false;
    skipWs();
    if (k >= s.length) return false;
    const c = s.charCodeAt(k);
    if (c === 34 || c === 39) return readQuoted();
    if (c === 91) {
      k++;
      skipWs();
      if (k < s.length && s.charCodeAt(k) === 93) { k++; return true; }
      for (;;) {
        if (!parseNode(depth + 1)) return false;
        skipWs();
        if (k >= s.length) return false;
        const sep = s.charCodeAt(k);
        if (sep === 44) { k++; continue; }
        if (sep === 93) { k++; return true; }
        return false;
      }
    }
    if (c === 123) {
      k++;
      skipWs();
      if (k < s.length && s.charCodeAt(k) === 125) { k++; return true; }
      const keys = new Set<string>();
      for (;;) {
        const key = readKey();
        // Reject YAML 1.1 merge key `<<`: Bun.YAML.parse expands it and silently drops non-mapping arrays
        // under `<<`, diverging from YAML 1.2 core schema (#60129).
        if (key === null || key.text === "<<" || keys.has(key.text)) return false;
        keys.add(key.text);
        skipWs();
        if (k >= s.length || s.charCodeAt(k) !== 58) return false;
        k++;
        if (!key.quoted) {
          if (k >= s.length) return false;
          const after = s.charCodeAt(k);
          if (after !== 32 && after !== 9 && after !== 10) return false;
        }
        if (!parseNode(depth + 1)) return false;
        skipWs();
        if (k >= s.length) return false;
        const sep = s.charCodeAt(k);
        if (sep === 44) { k++; continue; }
        if (sep === 125) { k++; return true; }
        return false;
      }
    }
    if (c === 38 || c === 42 || c === 33 || c === 124 || c === 62 || c === 63 || c === 64 || c === 96 || c === 37) return false;
    return readPlain();
  };
  if (!parseNode(0)) return -1;
  return k;
}

/**
 * Guard for Bun's native YAML 1.2 parser: Bun.YAML.parse is ~8x faster and builds flat strings with zero JS AST
 * garbage, but unlike `yaml` with `{ uniqueKeys: true, maxAliasCount: 0 }` it silently overwrites duplicate keys
 * and resolves aliases. Zero-allocation scanner: returns true only for block YAML with verified-unique keys, simple
 * flow collections, multiline plain/quoted scalars, and no anchors, aliases, or tags; everything else falls back.
 */
function isSafeForBunYaml(yamlText: string): boolean {
  if (yamlText.includes("\r") || yamlText.includes("\t")) return false;
  const len = yamlText.length;
  // A whole flow mapping as the document root (JSON-style front matter).
  for (let top = 0; ; ) {
    while (top < len && (yamlText.charCodeAt(top) === 32 || yamlText.charCodeAt(top) === 10)) top++;
    if (top < len && yamlText.charCodeAt(top) === 35) {
      while (top < len && yamlText.charCodeAt(top) !== 10) top++;
      continue;
    }
    if (top < len && yamlText.charCodeAt(top) === 123) {
      const end = scanFlowValue(yamlText, top);
      if (end < 0) return false;
      for (let k = end; k < len; ) {
        const c = yamlText.charCodeAt(k);
        if (c === 32 || c === 9 || c === 10) { k++; continue; }
        if (c === 35) { while (k < len && yamlText.charCodeAt(k) !== 10) k++; continue; }
        return false;
      }
      return true;
    }
    break;
  }
  let slotCount = 0; // number of (indent, k0, k1, valState) 4-tuples currently on the active mapping stack
  let blockScalarIndent = -1;
  let plainContinuationIndent = -1;
  let lineStart = 0;

  const checkValue = (v0: number, v1: number, keyIndent: number): boolean => {
    const vc = yamlText.charCodeAt(v0);
    if (vc === 39 || vc === 34) {
      const end = quotedEnd(yamlText, v0);
      if (end < 0) return false;
      const next = lineAfterValue(yamlText, end);
      if (next < 0) return false;
      lineStart = next;
      plainContinuationIndent = -1;
      return true;
    }
    if (vc === 91 || vc === 123) {
      const end = scanFlowValue(yamlText, v0);
      if (end < 0) return false;
      const next = lineAfterValue(yamlText, end);
      if (next < 0) return false;
      lineStart = next;
      plainContinuationIndent = -1;
      return true;
    }
    if (vc === 124 || vc === 62) {
      if (!isBlockScalarIndicator(yamlText, v0, v1)) return false;
      blockScalarIndent = keyIndent;
      plainContinuationIndent = -1;
      return true;
    }
    if (!isSafePlainValue(yamlText, v0, v1)) return false;
    plainContinuationIndent = keyIndent;
    return true;
  };

  while (lineStart < len) {
    let lineEnd = yamlText.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = len;

    let p = lineStart;
    while (p < lineEnd && yamlText.charCodeAt(p) === 32) p++;
    const curLineStart = lineStart;
    const indent = p - curLineStart;
    lineStart = lineEnd + 1;

    if (p === lineEnd) { plainContinuationIndent = -1; continue; } // blank line
    const first = yamlText.charCodeAt(p);
    if (first === 35) { plainContinuationIndent = -1; continue; } // '#' comment

    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    if (plainContinuationIndent >= 0) {
      if (indent > plainContinuationIndent) {
        if (!isSafePlainContinuation(yamlText, p, lineEnd)) return false;
        continue;
      }
      plainContinuationIndent = -1;
    }
    if (first === 9 || first === 91 || first === 123 || first === 38 || first === 42 || first === 33) return false; // tab, [, {, &, *, !

    // Sequence item: `-` or `- ...`
    if (first === 45 && (p + 1 === lineEnd || yamlText.charCodeAt(p + 1) === 32)) {
      // Pop only deeper mappings (> indent); sibling mapping keys at `indent` remain active in the parent mapping.
      while (slotCount > 0 && keySlots[(slotCount - 1) * SLOT_STRIDE]! > indent) slotCount--;
      // A sequence item must belong to an active mapping key that does not already hold a scalar/mapping value,
      // and all items of that sequence must align at the same indentation (#60129).
      if (slotCount === 0) return false;
      const seqParent = (slotCount - 1) * SLOT_STRIDE;
      const parentState = keySlots[seqParent + 3]!;
      if (parentState < 0 || (parentState > 0 && parentState !== indent + 1)) return false;
      if (parentState === 0) keySlots[seqParent + 3] = indent + 1;
      let q = p + 2;
      while (q < lineEnd && yamlText.charCodeAt(q) === 32) q++;
      if (q < lineEnd) {
        const c0 = yamlText.charCodeAt(q);
        if (c0 === 33 || c0 === 45 || c0 === 38 || c0 === 42) return false; // ! - & *
        if (c0 === 39 || c0 === 34 || c0 === 91 || c0 === 123) {
          if (!checkValue(q, lineEnd, indent)) return false;
          continue;
        }
        const colon = yamlText.indexOf(":", q);
        if (colon > q && colon < lineEnd && (colon + 1 === lineEnd || yamlText.charCodeAt(colon + 1) === 32)) {
          if (!isSafePlainKey(yamlText, q, colon)) return false;
          const itemIndent = q - curLineStart;
          let v0 = colon + 1;
          while (v0 < lineEnd && yamlText.charCodeAt(v0) === 32) v0++;
          let v1 = lineEnd;
          while (v1 > v0 && yamlText.charCodeAt(v1 - 1) === 32) v1--;
          ensureKeySlots((slotCount + 1) * SLOT_STRIDE);
          keySlots[slotCount * SLOT_STRIDE] = itemIndent;
          keySlots[slotCount * SLOT_STRIDE + 1] = q;
          keySlots[slotCount * SLOT_STRIDE + 2] = colon;
          keySlots[slotCount * SLOT_STRIDE + 3] = v0 < v1 ? -2 : 0;
          slotCount++;
          if (v0 < v1) {
            if (!checkValue(v0, v1, itemIndent)) return false;
          } else {
            plainContinuationIndent = -1;
          }
        } else if (!checkValue(q, lineEnd, indent)) {
          return false;
        }
      }
      continue;
    }

    // Mapping key: `key: val`
    const colon = yamlText.indexOf(":", p);
    if (colon <= p || colon >= lineEnd) return false;
    if (colon + 1 < lineEnd && yamlText.charCodeAt(colon + 1) !== 32) return false;
    if (!isSafePlainKey(yamlText, p, colon)) return false;

    // Pop any deeper mappings
    while (slotCount > 0 && keySlots[(slotCount - 1) * SLOT_STRIDE]! > indent) slotCount--;
    // If this mapping key is nested inside a parent mapping key, that parent must not already hold an inline value or sequence.
    if (slotCount > 0 && keySlots[(slotCount - 1) * SLOT_STRIDE]! < indent) {
      const parentSlot = (slotCount - 1) * SLOT_STRIDE;
      if (keySlots[parentSlot + 3]! !== 0) return false;
      keySlots[parentSlot + 3] = -1;
    }
    // Check for duplicate key at this exact indent level (walk backwards while indent matches)
    for (let s = slotCount - 1; s >= 0 && keySlots[s * SLOT_STRIDE]! === indent; s--) {
      if (keysEqual(yamlText, keySlots[s * SLOT_STRIDE + 1]!, keySlots[s * SLOT_STRIDE + 2]!, p, colon)) return false;
    }

    let v0 = colon + 1;
    while (v0 < lineEnd && yamlText.charCodeAt(v0) === 32) v0++;
    let v1 = lineEnd;
    while (v1 > v0 && yamlText.charCodeAt(v1 - 1) === 32) v1--;
    ensureKeySlots((slotCount + 1) * SLOT_STRIDE);
    keySlots[slotCount * SLOT_STRIDE] = indent;
    keySlots[slotCount * SLOT_STRIDE + 1] = p;
    keySlots[slotCount * SLOT_STRIDE + 2] = colon;
    keySlots[slotCount * SLOT_STRIDE + 3] = v0 < v1 ? -2 : 0;
    slotCount++;
    if (v0 < v1) {
      if (!checkValue(v0, v1, indent)) return false;
    } else {
      plainContinuationIndent = -1;
    }
  }
  return true;
}

function parseFrontMatterYaml(yamlText: string, path: string): Record<string, unknown> {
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
  return data as Record<string, unknown>;
}

/**
 * The leading `---` block of `text` through its closing fence, as a fresh string: `parseFrontMatter` of it gives the
 * same `data` and an empty body. Text that has CRs or that `parseFrontMatter` would reject is returned whole, so the
 * same error is reported. For readers that never use bodies (the sweeper holds ~39k findings and reviews at once).
 */
export function frontMatterOnly(text: string): string {
  if (text.includes("\r") || !text.startsWith("---\n")) return text;
  const fenceRe = /\n---[ \t]*(?:\n|$)/g;
  fenceRe.lastIndex = 4;
  const fence = fenceRe.exec(text);
  if (!fence) return text;
  // Copy rather than slice: a V8 sliced string keeps the whole file text alive.
  return Buffer.from(text.slice(0, fence.index + fence[0].length), "utf8").toString("utf8");
}

/** Parse a Markdown file with a leading `---` YAML block. Throws FrontMatterError when malformed. */
export function parseFrontMatter(text: string, path = "<input>"): Parsed {
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  if (!normalized.startsWith("---\n")) throw new FrontMatterError(path, "missing front matter");
  const fenceRe = /\n---[ \t]*(?:\n|$)/g;
  fenceRe.lastIndex = 4;
  const fenceMatch = fenceRe.exec(normalized);
  if (!fenceMatch) throw new FrontMatterError(path, "unterminated front matter");
  const yamlText = normalized.slice(4, fenceMatch.index);
  const data = parseFrontMatterYaml(yamlText, path);
  const body = normalized.slice(fenceMatch.index + fenceMatch[0].length);
  return { data, body };
}

export interface ParsedBytes {
  data: Record<string, unknown>;
  body: Uint8Array;
}

/**
 * Byte-oriented `parseFrontMatter`: decodes only the YAML front matter and returns the body as a UTF-8 byte view
 * into `bytes` (no full-text decode and no per-record body string copy). CR-containing documents take the existing
 * normalizing string path and re-encode the normalized body; all other behavior matches `parseFrontMatter`.
 */
export function parseFrontMatterBytes(bytes: Uint8Array, path = "<input>"): ParsedBytes {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.includes(13)) {
    const parsed = parseFrontMatter(buf.toString("utf8"), path);
    return { data: parsed.data, body: Buffer.from(parsed.body, "utf8") };
  }
  if (buf.length < 4 || buf[0] !== 45 || buf[1] !== 45 || buf[2] !== 45 || buf[3] !== 10) {
    throw new FrontMatterError(path, "missing front matter");
  }
  let fenceAt = -1;
  let bodyAt = -1;
  for (let from = 4; ; ) {
    const i = buf.indexOf("\n---", from);
    if (i < 0) break;
    let j = i + 4;
    while (j < buf.length && (buf[j] === 32 || buf[j] === 9)) j++;
    if (j === buf.length) {
      fenceAt = i;
      bodyAt = j;
      break;
    }
    if (buf[j] === 10) {
      fenceAt = i;
      bodyAt = j + 1;
      break;
    }
    from = i + 1;
  }
  if (fenceAt < 0) throw new FrontMatterError(path, "unterminated front matter");
  const data = parseFrontMatterYaml(buf.subarray(4, fenceAt).toString("utf8"), path);
  return { data, body: buf.subarray(bodyAt) };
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
