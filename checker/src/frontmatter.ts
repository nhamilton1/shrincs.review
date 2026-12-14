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

/**
 * Guard for Bun's native YAML 1.2 parser: Bun.YAML.parse is ~8x faster and builds flat strings with zero JS AST
 * garbage, but unlike `yaml` with `{ uniqueKeys: true, maxAliasCount: 0 }` it silently overwrites duplicate keys
 * and resolves aliases. Return true only for straightforward block YAML with verified-unique keys and no anchors,
 * aliases, tags, or flow mappings; everything else falls back to `yaml`.
 */
function isSafeForBunYaml(yamlText: string): boolean {
  const lines = yamlText.split("\n");
  const stack: { indent: number; keys: Set<string> }[] = [];
  let blockScalarIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (ln.trim() === "" || ln.trimStart().startsWith("#")) continue;
    let indent = 0;
    while (indent < ln.length && ln.charCodeAt(indent) === 32) indent++;
    if (ln.charCodeAt(indent) === 9) return false;
    if (blockScalarIndent >= 0) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    const rest = ln.slice(indent);
    if (rest.startsWith("- ") || rest === "-") {
      while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
      const afterDash = rest.slice(2).trimStart();
      if (afterDash.length > 0) {
        const c0 = afterDash.charCodeAt(0);
        if (c0 === 123 || c0 === 38 || c0 === 42 || c0 === 33) return false; // { & * !
        const colon = afterDash.indexOf(":");
        if (colon > 0 && (colon + 1 === afterDash.length || afterDash[colon + 1] === " ")) {
          const key = afterDash.slice(0, colon);
          if (key.includes('"') || key.includes("'")) return false;
          const val = afterDash.slice(colon + 1).trim();
          const v0 = val.charCodeAt(0);
          if (v0 === 38 || v0 === 42 || v0 === 33 || v0 === 123) return false;
          if (val === "|" || val === ">" || val === "|-" || val === ">-" || val === "|+" || val === ">+") blockScalarIndent = indent + 2;
          stack.push({ indent: indent + 2, keys: new Set([key]) });
        }
      }
      continue;
    }
    const colon = rest.indexOf(":");
    if (colon <= 0) return false;
    if (colon + 1 < rest.length && rest[colon + 1] !== " ") return false;
    const key = rest.slice(0, colon);
    if (key.includes('"') || key.includes("'") || key.includes(" ")) return false;
    while (stack.length > 0 && stack[stack.length - 1]!.indent > indent) stack.pop();
    if (stack.length === 0 || stack[stack.length - 1]!.indent < indent) {
      stack.push({ indent, keys: new Set([key]) });
    } else {
      const top = stack[stack.length - 1]!;
      if (top.keys.has(key)) return false;
      top.keys.add(key);
    }
    const val = rest.slice(colon + 1).trim();
    const v0 = val.charCodeAt(0);
    if (v0 === 38 || v0 === 42 || v0 === 33 || v0 === 123) return false;
    if (val === "|" || val === ">" || val === "|-" || val === ">-" || val === "|+" || val === ">+") blockScalarIndent = indent;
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
