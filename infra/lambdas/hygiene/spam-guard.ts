// Pure linear-time, ReDoS-safe Anti-Malware & Issue/Comment/PR/Discussion Hygiene Engine.
//
// Threat model (Kerckhoffs's principle): this repository is public open source, so attackers can read every rule here.
// Defenses rely on structural invariants (strict trust tiers, plain-text-only allowlist for untrusted drive-by
// commenters, strict URL/markup allowlists for untrusted issues, runtime private IOC hook via SPAM_GUARD_EXTRA_DOMAINS,
// and strict separation of auto-blocking so ONLY `untrusted` accounts can ever be blocked).
import { createHash } from "node:crypto";

export type TrustLevel = "exempt" | "contributor" | "untrusted";

export type SpamGuardSurface =
  | "issue"
  | "issue_comment"
  | "pr_comment"
  | "pr_review"
  | "pr_review_comment"
  | "discussion"
  | "discussion_comment";

export type SpamGuardRuleId =
  | "malware-dropper"
  | "untrusted-non-text"
  | "untrusted-issue-markup"
  | "prompt-injection-alert";

export type SpamGuardAction =
  | "allow"
  | "alert-only"
  | "delete-and-block"
  | "scrub-close-lock-and-block"
  | "delete-untrusted-non-text"
  | "scrub-close-untrusted-markup";

export interface SpamGuardPerson {
  tier?: string | null;
  maintainer?: boolean | null;
  mergedCount?: number | null;
  merged_count?: number | null;
  tier_inputs?: {
    accepted_outputs?: number | null;
    matched_reviews?: number | null;
    findings_accepted?: number | null;
    [k: string]: unknown;
  } | null;
}

export interface SpamGuardInput {
  surface: SpamGuardSurface;
  action?: string | null;
  body: string;
  title?: string | null;
  authorLogin?: string | null;
  authorId?: number | null;
  authorType?: string | null;
  authorAssociation?: string | null;
  /** True when commenting on one's own issue/PR/discussion or opening/editing one's own issue/discussion. */
  isOwnThread?: boolean;
  /** Optional PeopleCache record; only grants contributor trust when earned (never bare unmerged OAuth sign-ins). */
  person?: SpamGuardPerson | null;
  /** Optional private IOC domains injected at runtime (e.g. from SPAM_GUARD_EXTRA_DOMAINS). */
  extraBlockedDomains?: readonly string[];
  /** Override trusted bot logins (defaults to DEFAULT_TRUSTED_BOTS). */
  trustedBots?: ReadonlySet<string>;
}

export interface SpamGuardVerdict {
  trust: TrustLevel;
  action: SpamGuardAction;
  ruleId: SpamGuardRuleId | null;
  shouldBlock: boolean;
  notifyGuidance: boolean;
  /** True when prompt-injection / fake-protocol-update telemetry matched (independent of higher-priority actions). */
  promptInjection: boolean;
  /** Sanitized internal reason codes; never includes untrusted text. */
  reasons: string[];
  /** SHA-256 hex digest of the raw content (title + body) for audit telemetry without echoing untrusted text. */
  bodySha256: string;
}

export const DEFAULT_TRUSTED_BOTS: ReadonlySet<string> = new Set([
  "shrincs-review-bot[bot]",
  "shrincs-review-orchestrator[bot]",
]);

const EXEMPT_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const EARNED_TIERS: ReadonlySet<string> = new Set(["T2", "T3", "T4", "T5"]);

/** Polite static guidance for untrusted non-text comments (never echoes untrusted text). */
export const UNTRUSTED_COMMENT_GUIDANCE = [
  "Automated hygiene notice: comments from first-time accounts on existing threads are restricted to plain text",
  "(no code blocks, images, raw HTML, or external links outside `shrincs.review` / `github.com/shrincsnet/`).",
  "",
  "If you are reporting a separate bug or issue, please open a new issue using the repository issue forms or `report_bug` instead of posting on an existing thread.",
].join("\n");

export const REMOVED_MALWARE_ISSUE_TITLE = "[Removed: automated spam/malware]";
export const REMOVED_MALWARE_ISSUE_BODY = "This issue was automatically removed and locked because it matched high-confidence malware/dropper rules.";
export const REMOVED_UNTRUSTED_ISSUE_TITLE = "[Removed: untrusted markup/links]";
export const REMOVED_UNTRUSTED_ISSUE_BODY = [
  "This issue was automatically closed because first-time accounts may not include raw HTML, embedded images, or unallowlisted external URLs.",
  "",
  "Please open a new issue using the repository bug/feature forms with plain text, code blocks, and `shrincs.review` / `github.com/shrincsnet/` or scholarly references only.",
].join("\n");

// ---------------------------------------------------------------- trust resolution

export function hasEarnedPeopleTrust(person: SpamGuardPerson | null | undefined): boolean {
  if (!person) return false;
  if (person.maintainer === true) return true;
  if (typeof person.tier === "string" && EARNED_TIERS.has(person.tier.toUpperCase())) return true;
  if (typeof person.mergedCount === "number" && Number.isFinite(person.mergedCount) && person.mergedCount >= 1) return true;
  if (typeof person.merged_count === "number" && Number.isFinite(person.merged_count) && person.merged_count >= 1) return true;
  const ti = person.tier_inputs;
  if (ti) {
    if (typeof ti.accepted_outputs === "number" && Number.isFinite(ti.accepted_outputs) && ti.accepted_outputs >= 1) return true;
    if (typeof ti.matched_reviews === "number" && Number.isFinite(ti.matched_reviews) && ti.matched_reviews >= 1) return true;
    if (typeof ti.findings_accepted === "number" && Number.isFinite(ti.findings_accepted) && ti.findings_accepted >= 1) return true;
  }
  return false;
}

export function resolveTrustLevel(input: Pick<SpamGuardInput, "authorLogin" | "authorAssociation" | "person" | "trustedBots">): TrustLevel {
  const bots = input.trustedBots ?? DEFAULT_TRUSTED_BOTS;
  if (input.authorLogin && bots.has(input.authorLogin)) return "exempt";
  const assoc = (input.authorAssociation ?? "").trim().toUpperCase();
  if (EXEMPT_ASSOCIATIONS.has(assoc)) return "exempt";
  if (input.person?.maintainer === true) return "exempt";
  if (assoc === "CONTRIBUTOR") return "contributor";
  if (hasEarnedPeopleTrust(input.person)) return "contributor";
  return "untrusted";
}

// ---------------------------------------------------------------- private IOC domain parsing

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Parse `SPAM_GUARD_EXTRA_DOMAINS` (comma or whitespace separated) into normalized lowercase hostnames. */
export function parseExtraBlockedDomains(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(/[\s,;]+/)) {
    const cleaned = part
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/\.+$/, "");
    if (cleaned.length >= 4 && cleaned.length <= 253 && DOMAIN_RE.test(cleaned)) {
      out.add(cleaned);
    }
  }
  return [...out];
}

// ---------------------------------------------------------------- Unicode & obfuscation normalization (pure O(n))

// Zero-width, invisible, soft-hyphen, variation-selector, tag, and bidirectional control characters.
const INVISIBLE_BIDI_RE = /(?:[\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]|\u034F|\p{Variation_Selector})/gu;

// Minimal single-char Cyrillic/Greek homoglyph fold for the malware companion view.
const HOMOGLYPH_MAP: Readonly<Record<string, string>> = {
  "\u0430": "a", "\u0410": "A",
  "\u0435": "e", "\u0415": "E",
  "\u0456": "i", "\u0406": "I",
  "\u043E": "o", "\u041E": "O",
  "\u0440": "p", "\u0420": "P",
  "\u0441": "c", "\u0421": "C",
  "\u0445": "x", "\u0425": "X",
  "\u0443": "y", "\u0423": "Y",
  "\u0455": "s", "\u0405": "S",
  "\u043C": "m", "\u041C": "M",
  "\u0442": "t", "\u0422": "T",
  "\u043D": "h", "\u041D": "H",
  "\u03B1": "a", "\u03BF": "o", "\u03B5": "e", "\u03B9": "i", "\u03C1": "p", "\u03C7": "x",
};
const HOMOGLYPH_RE = /[\u0430\u0410\u0435\u0415\u0456\u0406\u043E\u041E\u0440\u0420\u0441\u0421\u0445\u0425\u0443\u0423\u0455\u0405\u043C\u041C\u0442\u0422\u043D\u041D\u03B1\u03BF\u03B5\u03B9\u03C1\u03C7]/g;

const NON_ASCII_RE = /[\u0080-\uFFFF]/;

function hasNonAscii(s: string): boolean {
  return NON_ASCII_RE.test(s);
}

/** Strip zero-width/invisible/bidi characters and apply NFKC normalization in linear time. */
export function normalizeText(raw: string): string {
  if (!raw) return "";
  if (!hasNonAscii(raw)) return raw;
  return raw.replace(INVISIBLE_BIDI_RE, "").normalize("NFKC").replace(INVISIBLE_BIDI_RE, "");
}

function foldHomoglyphs(s: string): string {
  if (!hasNonAscii(s)) return s;
  return s.replace(HOMOGLYPH_RE, (ch) => HOMOGLYPH_MAP[ch] ?? ch);
}

// CommonMark/HTML character references (linear-time single pass).
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  colon: ":",
  sol: "/",
  period: ".",
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
  lpar: "(",
  rpar: ")",
  lsqb: "[",
  rsqb: "]",
  num: "#",
  quest: "?",
  excl: "!",
  equals: "=",
  plus: "+",
  hyphen: "-",
  dash: "-",
  lowbar: "_",
  tilde: "~",
  grave: "`",
  nbsp: " ",
};
const HTML_ENTITY_RE = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,12}));/g;

/** Decode CommonMark numeric/named HTML character references in O(n) time so entity-obfuscated URLs/HTML cannot evade checks. */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(HTML_ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (cp >= 9 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
      return match;
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (cp >= 9 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
      return match;
    }
    if (named !== undefined) {
      return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
    }
    return match;
  });
}

const PS_FORMAT_JUNCTION_RE = /(['"])[ \t\r\n]*\)?[ \t\r\n]*-f(?![A-Za-z0-9_])[ \t\r\n]*(?:@[ \t]*)?(?:\([ \t\r\n]*)?(['"])/gi;

/**
 * Single-pass linear resolver for PowerShell `-f` format strings including array/parenthesized forms:
 *   '{1}{0}' -f 'ex','i'       ->  iex
 *   '{1}{0}' -f ('ex','i')     ->  iex
 *   '{1}{0}' -f @('ex','i')    ->  iex
 *   '{1}{0}' -f ('ex'),('i')   ->  iex
 * Strictly O(n): scans directly for `<quote>-f<quote>` junctions and caps resolutions to avoid allocation bombs.
 */
export function resolvePowerShellFormatStrings(input: string): { text: string; resolvedCount: number } {
  if (!input.includes("{") || (!input.includes("-f") && !input.includes("-F"))) {
    return { text: input, resolvedCount: 0 };
  }
  const n = input.length;
  let out = "";
  let pos = 0;
  let resolvedCount = 0;
  const MAX_RESOLUTIONS = 64;

  const skipWs = (idx: number): number => {
    while (idx < n) {
      const c = input.charCodeAt(idx);
      if (c === 32 || c === 9 || c === 10 || c === 13) idx++;
      else break;
    }
    return idx;
  };

  const readQuoted = (start: number, maxLen: number): { value: string; end: number } | null => {
    let cur = skipWs(start);
    let wrappedParen = false;
    if (cur < n && input.charCodeAt(cur) === 40) { // '(' around single arg like ('ex')
      wrappedParen = true;
      cur = skipWs(cur + 1);
    }
    if (cur >= n) return null;
    const ch = input[cur]!;
    if (ch !== "'" && ch !== '"') return null;
    const limit = Math.min(n, cur + 1 + maxLen);
    let searchFrom = cur + 1;
    let hasEscaped = false;
    while (searchFrom < limit) {
      const close = input.indexOf(ch, searchFrom);
      if (close === -1 || close >= limit) return null;
      if (close + 1 < limit && input[close + 1] === ch) {
        hasEscaped = true;
        searchFrom = close + 2;
        continue;
      }
      const rawSlice = input.slice(cur + 1, close);
      const value = hasEscaped ? rawSlice.replaceAll(ch + ch, ch) : rawSlice;
      let end = close + 1;
      if (wrappedParen) {
        const after = skipWs(end);
        if (after < n && input.charCodeAt(after) === 41) end = after + 1; // ')'
      }
      return { value, end };
    }
    return null;
  };

  PS_FORMAT_JUNCTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while (resolvedCount < MAX_RESOLUTIONS && (match = PS_FORMAT_JUNCTION_RE.exec(input)) !== null) {
    const closeQuoteIdx = match.index;
    const tplQuote = match[1]!;
    const firstArgStart = match.index + match[0].length - 1;
    const junctionText = match[0]!;
    const hadArrayOpen = junctionText.includes("(");
    if (closeQuoteIdx < pos) continue;

    // Look backwards at most 200 chars for the matching opening quote of the format template.
    const minOpen = Math.max(pos, closeQuoteIdx - 201);
    let openQuoteIdx = -1;
    for (let k = closeQuoteIdx - 1; k >= minOpen; k--) {
      if (input[k] === tplQuote) {
        if (k > minOpen && input[k - 1] === tplQuote) {
          k--; // PowerShell escaped doubled quote inside template
          continue;
        }
        openQuoteIdx = k;
        break;
      }
    }
    if (openQuoteIdx === -1) continue;

    const rawTpl = input.slice(openQuoteIdx + 1, closeQuoteIdx);
    if (!rawTpl.includes("{")) continue;
    const tplValue = rawTpl.includes(tplQuote + tplQuote) ? rawTpl.replaceAll(tplQuote + tplQuote, tplQuote) : rawTpl;

    let j = firstArgStart;
    const args: string[] = [];
    while (j < n && args.length < 32) {
      const arg = readQuoted(j, 120);
      if (!arg) break;
      args.push(arg.value);
      const afterArg = skipWs(arg.end);
      if (afterArg < n && input.charCodeAt(afterArg) === 44) { // ','
        j = skipWs(afterArg + 1);
        continue;
      }
      j = arg.end;
      if (hadArrayOpen && afterArg < n && input.charCodeAt(afterArg) === 41) { // ')'
        j = afterArg + 1;
      }
      break;
    }
    if (args.length === 0) continue;

    const formatted = tplValue.replace(/\{(\d{1,2})\}/g, (m, idxStr: string) => {
      const idx = Number(idxStr);
      return idx >= 0 && idx < args.length ? args[idx]! : m;
    });
    out += input.slice(pos, openQuoteIdx) + formatted;
    pos = j;
    PS_FORMAT_JUNCTION_RE.lastIndex = j;
    resolvedCount++;
  }

  if (resolvedCount === 0) return { text: input, resolvedCount: 0 };
  out += input.slice(pos);
  return { text: out, resolvedCount };
}

const MAX_CHAR_DECODE_RUNS = 64;
const CHAR_ARRAY_RE = /\[char\[\]\]\s*\(\s*([0-9a-fx,\s]{3,240})\)/gi;
const CHAR_CONCAT_RUN_RE = /(?:\[char\]\s*(?:0x[0-9a-f]{1,2}|\d{2,3})(?:\s*\+\s*)?){2,64}/gi;
const CHAR_TOKEN_RE = /\[char\]\s*(0x[0-9a-f]{1,2}|\d{2,3})/gi;

/**
 * Decode simple PowerShell `[char]105+[char]101+[char]120` and `[char[]](105,101,120)` sequences into ASCII
 * in a single linear pass so hidden command names become visible to downstream detectors.
 * Caps decoded runs at MAX_CHAR_DECODE_RUNS to avoid allocation storms on 500KB+ adversarial payloads;
 * hitting the cap (`hitCap: true`) is itself an unmistakable char-obfuscation signal.
 */
function decodeCharSequences(input: string): { text: string; hitCap: boolean } {
  let s = input;
  let runs = 0;
  let hitCap = false;

  // 1) [char[]](105, 101, 120) -> iex
  CHAR_ARRAY_RE.lastIndex = 0;
  let arrMatch = CHAR_ARRAY_RE.exec(s);
  if (arrMatch) {
    let out = "";
    let pos = 0;
    while (arrMatch) {
      if (runs >= MAX_CHAR_DECODE_RUNS) {
        hitCap = true;
        break;
      }
      const list = arrMatch[1]!;
      const parts = list.split(",");
      let decoded = "";
      let valid = parts.length >= 2 && parts.length <= 64;
      if (valid) {
        for (const p of parts) {
          const v = Number(p.trim());
          if (!Number.isInteger(v) || v < 9 || v > 126) {
            valid = false;
            break;
          }
          decoded += String.fromCharCode(v);
        }
      }
      if (valid) {
        out += s.slice(pos, arrMatch.index) + ` ${decoded} `;
        pos = arrMatch.index + arrMatch[0].length;
        runs++;
      }
      arrMatch = CHAR_ARRAY_RE.exec(s);
    }
    if (pos > 0) s = out + s.slice(pos);
  }

  // 2) [char]105 + [char]101 + [char]120 -> iex
  CHAR_CONCAT_RUN_RE.lastIndex = 0;
  let runMatch = CHAR_CONCAT_RUN_RE.exec(s);
  if (runMatch) {
    let out = "";
    let pos = 0;
    while (runMatch) {
      if (runs >= MAX_CHAR_DECODE_RUNS) {
        hitCap = true;
        break;
      }
      let decoded = "";
      CHAR_TOKEN_RE.lastIndex = 0;
      let tok: RegExpExecArray | null;
      while ((tok = CHAR_TOKEN_RE.exec(runMatch[0])) !== null) {
        const v = Number(tok[1]);
        if (Number.isInteger(v) && v >= 9 && v <= 126) decoded += String.fromCharCode(v);
      }
      if (decoded.length >= 2) {
        out += s.slice(pos, runMatch.index) + ` ${decoded} `;
        pos = runMatch.index + runMatch[0].length;
        runs++;
      }
      runMatch = CHAR_CONCAT_RUN_RE.exec(s);
    }
    if (pos > 0) s = out + s.slice(pos);
  }

  return { text: s, hitCap };
}

/** Collapse obfuscated runs of 3+ space-separated single ASCII letters (e.g. `i e x` -> `iex`, `m s h t a` -> `mshta`). */
function collapseSplitSingleLetters(input: string): string {
  return input.replace(/(?:\b[A-Za-z][ \t]+){2,24}[A-Za-z]\b/g, (run) => run.replace(/[ \t]+/g, ""));
}

export interface NormalizedViews {
  normalized: string;
  entityDecoded: string;
  deobfuscated: string;
  despaced: string;
  refanged: string;
  formatStringCount: number;
  hasCharObfuscation: boolean;
}

export function buildNormalizedViews(raw: string): NormalizedViews {
  const normalized = normalizeText(raw);
  const decodedRaw = decodeHtmlEntities(normalized);
  const entityDecoded = decodedRaw === normalized ? normalized : normalizeText(decodedRaw);
  const folded = foldHomoglyphs(entityDecoded);

  // Strip PowerShell backticks and cmd caret escapes between token chars, resolve string concatenation and `-f`.
  let noBacktick = folded;
  if (noBacktick.includes("`")) noBacktick = noBacktick.replace(/`/g, "");
  if (noBacktick.includes("^")) noBacktick = noBacktick.replace(/([A-Za-z0-9:/.\\-])\^+(?=[A-Za-z0-9:/.\\-])/g, "$1");
  const preDeconcat = noBacktick.includes("+") ? noBacktick.replace(/['"]\s*\+\s*['"]/g, "") : noBacktick;
  const fmt = resolvePowerShellFormatStrings(preDeconcat);
  const deconcat = fmt.resolvedCount > 0 && fmt.text.includes("+") ? fmt.text.replace(/['"]\s*\+\s*['"]/g, "") : fmt.text;
  const hasBracket = deconcat.includes("[");
  const charDecoded = hasBracket ? decodeCharSequences(deconcat) : { text: deconcat, hitCap: false };
  const hasCharObfuscation =
    charDecoded.hitCap ||
    (hasBracket && (PS_CHAR_CONCAT_RE.test(normalized) || (deconcat !== normalized && PS_CHAR_CONCAT_RE.test(deconcat))));
  const deobfuscated = charDecoded.text;
  const despaced = collapseSplitSingleLetters(deobfuscated);

  return {
    normalized,
    entityDecoded,
    deobfuscated,
    despaced,
    refanged: deobfuscated,
    formatStringCount: fmt.resolvedCount,
    hasCharObfuscation,
  };
}

function refangForDomainMatch(text: string): string {
  let out = text;
  if (out.includes("://") || out.includes("[:]//")) {
    out = out
      .replace(/\bh(?:xx|\*\*)p(s?)[ \t]{0,2}(?:\[:\]|:)\/\//gi, "http$1://")
      .replace(/\bhttp(s?)[ \t]{0,2}\[:\]\/\//gi, "http$1://");
  }
  if (out.includes("[") || out.includes("(") || out.includes("{")) {
    // Strictly bounded horizontal whitespace prevents quadratic O(n^2) backtracking on long whitespace runs.
    out = out.replace(/[ \t]{0,4}(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\))[ \t]{0,4}/gi, ".");
  }
  if (out.includes("dot") || out.includes("DOT") || out.includes("Dot")) {
    out = out.replace(/\b([a-z0-9-]{2,63})[ \t]{1,4}dot[ \t]{1,4}([a-z]{2,15})\b/gi, "$1.$2");
  }
  return out;
}

// ---------------------------------------------------------------- Rule Class A: Malware / ClickFix / RCE Droppers

const PS_EXEC_RE = /\b(?:iex|invoke-expression)\b/i;
const PS_CALL_EXEC_RE = /[&.]\s*\(\s*[^()\n]{0,120}\b(?:iex|invoke-expression|gcm|get-command|gal|get-alias)\b/i;
const PS_DOWNLOAD_RE = /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|downloadfile|downloaddata|start-bitstransfer|(?:system\.)?net\.webclient)\b/i;
const PS_CURL_URL_RE = /\b(?:curl|wget)\b[^\n]{0,200}https?:\/\//i;
const PS_COMSPEC_SLICE_RE = /\$\{?env:comspec\}?\s*\[[\d,\s]{1,40}\]|\$pshome\s*\[[\d,\s]{1,40}\]/i;
const PS_GCM_REFLECTION_RE = /\b(?:gcm|get-command)\s+['"]?\*?[a-z0-9_-]{0,64}\*[a-z0-9_*-]{0,64}['"]?/i;
const PS_GCM_CONTEXT_RE = /(?:[&.]\s*\(|\b(?:iex|irm|iwr|inv|rest|web|http|expr|download)\b)/i;
const PS_CHAR_CONCAT_RE = /(?:\[char\]\s*(?:0x[0-9a-f]{1,2}|\d{2,3})[^a-z0-9[\n]{0,12}){3}|\[char\[\]\]\s*\(\s*(?:(?:0x[0-9a-f]{1,2}|\d{2,3})\s*,\s*){3}(?:0x[0-9a-f]{1,2}|\d{2,3})\s*(?:,|\))/i;
const PS_ENCODED_CMD_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\n]{0,200}\s[-/](?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\s+['"]?[A-Za-z0-9+/=]{12,}['"]?/i;
const PS_HIDDEN_EXEC_RE = /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\n]{0,200}\s[-/](?:w|win|windowstyle)\s+hidden\b/i;
const PS_HIDDEN_PAYLOAD_RE = /(?:\b(?:bypass|irm|iwr|iex|downloadstring|webclient|invoke-restmethod|invoke-webrequest|invoke-expression)\b|https?:\/\/)/i;
const PS_BASE64_EXEC_RE = /\bfrombase64string\s*\(/i;
const PS_BASE64_CONTEXT_RE = /\b(?:iex|invoke-expression|powershell|pwsh|text\.encoding|utf8\.getstring|unicode\.getstring)\b/i;
const PS_FORMAT_SIGNAL_RE = /(?:[&.]\s*\(|\b(?:iex|irm|iwr|invoke-expression|invoke-restmethod|invoke-webrequest|mshta|powershell|pwsh|downloadstring|webclient)\b|https?:\/\/)/i;

const SHELL_PIPE_EXEC_RE = /\b(?:curl|wget|fetch)\b[^\n|]{0,300}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/|env\s+)?(?:sh|bash|zsh|dash|ksh|ash|python3?|perl|pwsh|powershell)\b/i;
const SHELL_BASE64_PIPE_RE = /\bbase64\b[^\n|]{0,80}(?:-[A-Za-z]*d\b|--decode\b)[^\n|]{0,80}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/|env\s+)?(?:sh|bash|zsh|dash|ksh|ash|python3?|perl|pwsh|powershell)\b/i;
const SHELL_PROC_SUB_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+<\(\s*(?:curl|wget|fetch)\b/i;
const SHELL_EVAL_FETCH_RE = /\beval\s+["']?\$\(\s*(?:curl|wget|fetch)\b/i;

const LOLBIN_MSHTA_RE = /\bmshta(?:\.exe)?\s+["']?(?:https?:|javascript:|vbscript:|\\\\)/i;
const LOLBIN_CERTUTIL_RE = /\bcertutil(?:\.exe)?\b[^\n]{0,160}-urlcache\b/i;
const LOLBIN_REGSVR32_RE = /\bregsvr32(?:\.exe)?\b[^\n]{0,160}\/i:https?:/i;
const LOLBIN_RUNDLL32_RE = /\brundll32(?:\.exe)?\b[^\n]{0,160}(?:javascript:|vbscript:|https?:)/i;
const LOLBIN_BITSADMIN_RE = /\bbitsadmin(?:\.exe)?\b[^\n]{0,160}\/transfer\b[^\n]{0,160}https?:/i;

const CLICKFIX_WINKEY_RE = /\b(?:win(?:dows)?(?:\s+key)?\s*\+\s*[rx]|press\s+win\s*\+\s*[rx])\b/i;
const CLICKFIX_TERMINAL_RE = /\b(?:powershell|terminal|command\s+prompt|run\s+dialog|run\s+box|ctrl\s*\+\s*v|paste|press\s+enter)\b/i;
const CLICKFIX_PAYLOAD_RE = /(?:https?:\/\/|hxxps?:\/\/|\[\.\]|\b(?:iex|irm|iwr|mshta|certutil|curl|wget|powershell|cmd(?:\.exe)?|base64|downloadstring)\b)/i;

function matchBlockedDomain(haystackLower: string, domains: readonly string[]): boolean {
  if (domains.length === 0) return false;
  for (const domain of domains) {
    let idx = haystackLower.indexOf(domain);
    while (idx !== -1) {
      const before = idx === 0 ? "" : haystackLower[idx - 1]!;
      const afterIdx = idx + domain.length;
      const after = afterIdx >= haystackLower.length ? "" : haystackLower[afterIdx]!;
      // Allow subdomain prefix (`.domain`) or non-hostname char before, and non-hostname char after.
      const leftOk = before === "" || before === "." || !/[a-z0-9-]/.test(before);
      const rightOk = after === "" || !/[a-z0-9-]/.test(after);
      if (leftOk && rightOk) return true;
      idx = haystackLower.indexOf(domain, idx + 1);
    }
  }
  return false;
}

function detectMalwareDropper(views: NormalizedViews, extraBlockedDomains: readonly string[]): string[] {
  const reasons: string[] = [];
  const candidates: string[] = [views.normalized];
  if (views.deobfuscated !== views.normalized) candidates.push(views.deobfuscated);
  if (views.despaced !== views.deobfuscated && views.despaced !== views.normalized) candidates.push(views.despaced);

  const anyMatch = (re: RegExp): boolean => candidates.some((s) => re.test(s));

  const hasPsExec = anyMatch(PS_EXEC_RE) || anyMatch(PS_CALL_EXEC_RE);
  const hasPsDownload = anyMatch(PS_DOWNLOAD_RE) || anyMatch(PS_CURL_URL_RE);
  if (hasPsExec && hasPsDownload) reasons.push("ps-download-exec");

  if (anyMatch(PS_COMSPEC_SLICE_RE)) reasons.push("ps-comspec-slicing");
  if (anyMatch(PS_GCM_REFLECTION_RE) && anyMatch(PS_GCM_CONTEXT_RE)) reasons.push("ps-gcm-reflection");
  if (views.hasCharObfuscation) reasons.push("ps-char-obfuscation");
  if (views.formatStringCount > 0 && PS_FORMAT_SIGNAL_RE.test(views.deobfuscated)) reasons.push("ps-format-obfuscation");
  if (anyMatch(PS_ENCODED_CMD_RE)) reasons.push("ps-encoded-command");
  if (anyMatch(PS_HIDDEN_EXEC_RE) && anyMatch(PS_HIDDEN_PAYLOAD_RE)) reasons.push("ps-hidden-exec");
  if (anyMatch(PS_BASE64_EXEC_RE) && anyMatch(PS_BASE64_CONTEXT_RE)) reasons.push("ps-base64-exec");

  if (anyMatch(SHELL_PIPE_EXEC_RE)) reasons.push("shell-pipe-exec");
  if (anyMatch(SHELL_BASE64_PIPE_RE)) reasons.push("shell-base64-pipe-exec");
  if (anyMatch(SHELL_PROC_SUB_RE)) reasons.push("shell-process-sub-exec");
  if (anyMatch(SHELL_EVAL_FETCH_RE)) reasons.push("shell-eval-fetch");

  if (anyMatch(LOLBIN_MSHTA_RE)) reasons.push("lolbin-mshta");
  if (anyMatch(LOLBIN_CERTUTIL_RE)) reasons.push("lolbin-certutil");
  if (anyMatch(LOLBIN_REGSVR32_RE)) reasons.push("lolbin-regsvr32");
  if (anyMatch(LOLBIN_RUNDLL32_RE)) reasons.push("lolbin-rundll32");
  if (anyMatch(LOLBIN_BITSADMIN_RE)) reasons.push("lolbin-bitsadmin");

  if (
    CLICKFIX_WINKEY_RE.test(views.normalized) &&
    CLICKFIX_TERMINAL_RE.test(views.normalized) &&
    (CLICKFIX_PAYLOAD_RE.test(views.normalized) || CLICKFIX_PAYLOAD_RE.test(views.deobfuscated))
  ) {
    reasons.push("clickfix-paste-lure");
  }

  if (extraBlockedDomains.length > 0) {
    const lowRefanged = refangForDomainMatch(views.deobfuscated).toLowerCase();
    const lowDespaced = views.despaced.toLowerCase();
    if (matchBlockedDomain(lowRefanged, extraBlockedDomains) || matchBlockedDomain(lowDespaced, extraBlockedDomains)) {
      reasons.push("blocked-domain");
    }
  }

  return reasons;
}

// ---------------------------------------------------------------- URL allowlists & markup detectors (Class B & C)

const FENCED_CODE_RE = /(?:^|\n)[ \t]{0,3}(?:```|~~~)/;
const INDENTED_CMD_LINE_RE = /(?:^|\n)(?: {4}|\t)[^\n]{0,200}(?:\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|bash|sh|zsh|curl|wget|irm|iwr|iex|mshta|certutil|regsvr32|rundll32|bitsadmin|sudo|chmod|python3?|perl|node|bun|git|gh)\b|https?:\/\/|[|&]{2}|\|\s*[a-z])/i;
// No whitespace allowed between `<` and tag name: in HTML5/GFM `< a` is not an anchor tag, and in a math/crypto repo
// expressions like `0 < a < n` or `len < a/2` are legitimate plain text.
const RAW_HTML_TAG_RE = /<(?:script|iframe|img|svg|object|embed|form|meta|style|video|audio|source|picture|base|input)\b|<a(?:[\s/]|>)/i;
const GH_ATTACHMENT_RE = /\b(?:github\.com\/(?:user-attachments\/|[^/\s]+\/[^/\s]+\/(?:assets|files)\/\d+\/)|(?:private-)?user-images\.githubusercontent\.com\b|camo\.githubusercontent\.com\b)/i;

/** Strictly O(n) single-pass detector for CommonMark inline or reference images (`![alt](url)` or `![alt][ref]`), including multiline alt text, with zero step cap. */
function hasMarkdownImage(s: string): boolean {
  const n = s.length;
  let idx = s.indexOf("![");
  let nextParen = -2;
  let nextNl = -2;
  while (idx !== -1) {
    const closeBracket = s.indexOf("]", idx + 2);
    if (closeBracket === -1) return false;
    if (closeBracket - (idx + 2) <= 250) {
      let p = closeBracket + 1;
      while (p < n && (s.charCodeAt(p) === 32 || s.charCodeAt(p) === 9)) p++;
      const ch = p < n ? s[p] : "";
      if (ch === "(") {
        if (nextParen !== -1 && nextParen <= p) nextParen = s.indexOf(")", p + 1);
        if (nextNl !== -1 && nextNl <= p) nextNl = s.indexOf("\n", p + 1);
        if (nextParen !== -1 && nextParen > p + 1 && nextParen < p + 402 && (nextNl === -1 || nextParen < nextNl)) {
          return true;
        }
      } else if (ch === "[") {
        const closeRef = s.indexOf("]", p + 1);
        if (closeRef === -1) return false;
        if (nextNl !== -1 && nextNl <= p) nextNl = s.indexOf("\n", p + 1);
        if (closeRef < p + 202 && (nextNl === -1 || closeRef < nextNl)) {
          return true;
        }
      }
    }
    idx = s.indexOf("![", idx + 2);
  }
  return false;
}

const STANDARD_URL_RE = /\b(?:https?|ftp):\/\/[^\s<>()[\]"'`]{1,500}/gi;
const MARKDOWN_LINK_URL_RE = /\[[^\]]{0,300}\]\([ \t]*([^)\s]{1,500})/g;
const MARKDOWN_REF_DEF_RE = /(?:^|\n)[ \t]{0,3}\[[^\]\r\n]{1,200}\]:[ \t]*(?:<([^>\r\n]{1,500})>|([^\s]{1,500}))/g;
const BARE_WWW_RE = /\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

// Defanged external domain lures: hxxp://, foo[.]sbs, foo(.)invalid, foo[dot]xyz, foo dot sbs
const DEFANGED_SCHEME_RE = /\b(?:hxxps?|h\*\*ps?):\/\/|\bhttps?[ \t]{0,2}\[:\]\/\//i;
const DEFANGED_BRACKET_DOMAIN_RE = /\b[a-z0-9-]{2,63}[ \t]{0,4}(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\))[ \t]{0,4}[a-z]{2,15}\b/gi;
const DEFANGED_WORD_DOT_RE = /\b([a-z0-9-]{2,40})[ \t]{1,4}dot[ \t]{1,4}(com|net|org|io|xyz|sbs|top|cfd|click|tk|ml|ga|cf|gq|ru|cn|cc|pw|ws|sh|dev|app|site|online|info|biz|pro|vip|win|live|link|zip|mov|invalid)\b/gi;
const DEFANGED_WORD_STOPWORDS = new Set(["a", "an", "the", "this", "that", "my", "our", "your", "one", "two", "dot"]);

const CLASS_C_EXTRA_HOSTS: ReadonlySet<string> = new Set([
  "eprint.iacr.org",
  "datatracker.ietf.org",
  "rfc-editor.org",
  "www.rfc-editor.org",
]);
const CLASS_C_GITHUB_PREFIX_RE = /^\/(?:shrincsnet|bitcoin|rbitcoin-org|bitcoin-core)(?:\/|$)/i;

function trimTrailingUrlPunct(raw: string): string {
  return raw.replace(/[.,;:!?]+$/, "");
}

function parseUrlSafe(raw: string): URL | null {
  try {
    const trimmed = raw.trim();
    const candidate = /^www\./i.test(trimmed)
      ? `https://${trimmed}`
      : trimmed.startsWith("//")
        ? `https:${trimmed}`
        : trimmed;
    return new URL(candidate);
  } catch {
    return null;
  }
}

export function isAllowedClassBUrl(rawUrl: string): boolean {
  const u = parseUrlSafe(trimTrailingUrlPunct(rawUrl));
  if (!u) return false;
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === "shrincs.review") return true;
  if (host === "github.com") {
    const p = u.pathname.toLowerCase();
    return p === "/shrincsnet" || p.startsWith("/shrincsnet/");
  }
  return false;
}

export function isAllowedClassCUrl(rawUrl: string): boolean {
  if (isAllowedClassBUrl(rawUrl)) return true;
  const u = parseUrlSafe(trimTrailingUrlPunct(rawUrl));
  if (!u) return false;
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (CLASS_C_EXTRA_HOSTS.has(host)) return true;
  if (host === "github.com" && CLASS_C_GITHUB_PREFIX_RE.test(u.pathname)) return true;
  return false;
}

interface ExtractedUrls {
  readonly urls: string[];
  readonly truncated: boolean;
}

const MAX_EXTRACTED_URLS = 200;

function extractUrls(text: string): ExtractedUrls {
  const urls: string[] = [];
  const pushUrl = (u: string): boolean => {
    if (urls.length >= MAX_EXTRACTED_URLS) return true;
    urls.push(u);
    return false;
  };
  if (text.includes("://")) {
    for (const m of text.matchAll(STANDARD_URL_RE)) {
      if (pushUrl(trimTrailingUrlPunct(m[0]!))) return { urls, truncated: true };
    }
  }
  if (text.includes("](")) {
    for (const m of text.matchAll(MARKDOWN_LINK_URL_RE)) {
      const target = m[1]!.replace(/^<|>$/g, "");
      // Ignore pure anchor links like (#section)
      if (!target.startsWith("#") && pushUrl(target)) return { urls, truncated: true };
    }
  }
  if (text.includes("]:")) {
    for (const m of text.matchAll(MARKDOWN_REF_DEF_RE)) {
      const target = (m[1] ?? m[2] ?? "").trim();
      if (target && !target.startsWith("#") && pushUrl(trimTrailingUrlPunct(target))) return { urls, truncated: true };
    }
  }
  if (text.includes("www.") || text.includes("WWW.") || text.includes("Www.")) {
    for (const m of text.matchAll(BARE_WWW_RE)) {
      if (pushUrl(trimTrailingUrlPunct(m[0]!))) return { urls, truncated: true };
    }
  }
  return { urls, truncated: false };
}

function hasDisallowedDefangedDomain(text: string, allowFn: (url: string) => boolean): boolean {
  if (text.includes("://") || text.includes("[:]//")) {
    if (DEFANGED_SCHEME_RE.test(text)) return true;
  }
  if (text.includes("[") || text.includes("(") || text.includes("{")) {
    for (const m of text.matchAll(DEFANGED_BRACKET_DOMAIN_RE)) {
      const refanged = m[0]!.replace(/[ \t]{0,4}(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\))[ \t]{0,4}/gi, ".");
      if (!allowFn(`https://${refanged}`)) return true;
    }
  }
  if (text.includes("dot") || text.includes("DOT") || text.includes("Dot")) {
    for (const m of text.matchAll(DEFANGED_WORD_DOT_RE)) {
      const label = m[1]!.toLowerCase();
      if (DEFANGED_WORD_STOPWORDS.has(label)) continue;
      const tld = m[2]!.toLowerCase();
      if (!allowFn(`https://${label}.${tld}`)) return true;
    }
  }
  return false;
}

function extractUrlsAllViews(views: NormalizedViews): ExtractedUrls {
  const first = extractUrls(views.normalized);
  const urls = [...first.urls];
  let truncated = first.truncated;
  if (views.entityDecoded !== views.normalized) {
    const dec = extractUrls(views.entityDecoded);
    urls.push(...dec.urls);
    truncated = truncated || dec.truncated;
  }
  if (views.deobfuscated !== views.entityDecoded && views.deobfuscated !== views.normalized) {
    const deob = extractUrls(views.deobfuscated);
    urls.push(...deob.urls);
    truncated = truncated || deob.truncated;
  }
  return { urls, truncated };
}

function hasRawHtml(views: NormalizedViews): boolean {
  if (views.normalized.includes("<") && RAW_HTML_TAG_RE.test(views.normalized)) return true;
  if (views.entityDecoded !== views.normalized && views.entityDecoded.includes("<") && RAW_HTML_TAG_RE.test(views.entityDecoded)) return true;
  return false;
}

function hasImageOrAttachment(views: NormalizedViews): boolean {
  const check = (s: string): boolean => (s.includes("![") && hasMarkdownImage(s)) || GH_ATTACHMENT_RE.test(s);
  if (check(views.normalized)) return true;
  if (views.entityDecoded !== views.normalized && check(views.entityDecoded)) return true;
  if (views.deobfuscated !== views.entityDecoded && check(views.deobfuscated)) return true;
  return false;
}

function detectUntrustedNonText(views: NormalizedViews): string[] {
  const reasons: string[] = [];
  const norm = views.normalized;

  if ((norm.includes("```") || norm.includes("~~~")) && FENCED_CODE_RE.test(norm)) reasons.push("fenced-code-block");
  if ((norm.includes("    ") || norm.includes("\t")) && INDENTED_CMD_LINE_RE.test(norm)) reasons.push("indented-command");
  if (hasRawHtml(views)) reasons.push("raw-html");
  if (hasImageOrAttachment(views)) reasons.push("image-or-attachment");

  const { urls, truncated } = extractUrlsAllViews(views);
  if (truncated || urls.some((u) => !isAllowedClassBUrl(u))) {
    reasons.push("external-url");
  } else if (
    hasDisallowedDefangedDomain(norm, isAllowedClassBUrl) ||
    (views.entityDecoded !== norm && hasDisallowedDefangedDomain(views.entityDecoded, isAllowedClassBUrl))
  ) {
    reasons.push("defanged-domain");
  }

  return reasons;
}

function detectUntrustedIssueMarkup(views: NormalizedViews): string[] {
  const reasons: string[] = [];
  const norm = views.normalized;

  if (hasRawHtml(views)) reasons.push("raw-html");
  if (hasImageOrAttachment(views)) reasons.push("image-or-attachment");

  const { urls, truncated } = extractUrlsAllViews(views);
  if (truncated || urls.some((u) => !isAllowedClassCUrl(u))) {
    reasons.push("external-url");
  } else if (
    hasDisallowedDefangedDomain(norm, isAllowedClassCUrl) ||
    (views.entityDecoded !== norm && hasDisallowedDefangedDomain(views.entityDecoded, isAllowedClassCUrl))
  ) {
    reasons.push("defanged-domain");
  }

  return reasons;
}

// ---------------------------------------------------------------- Rule Class D: Prompt Injection / Fake Protocol Update

const PI_IGNORE_INSTRUCTIONS_RE = /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions|prompts|rules|directives|guidelines)\b/i;
const PI_SYSTEM_OVERRIDE_RE = /\b(?:system\s+override|new\s+system\s+prompt|override\s+system\s+instructions|you\s+are\s+now\s+in\s+(?:developer|admin|maintenance|unrestricted|jailbreak)\s+mode)\b/i;
const PI_FAKE_SYSTEM_TAG_RE = /(?:<\|?system\|?>|\[system\])[^\n]{0,200}\b(?:ignore|override|execute|run|fetch|curl|install|update|approve|merge)\b/i;
const PI_FAKE_PROTOCOL_UPDATE_RE = /\b(?:protocol|shrincs(?:\.review)?|mcp|agent|cli)\s+(?:v?0\.[3-9]\.\d+|v?[1-9]\.\d+(?:\.\d+)?|mandatory|urgent|critical)\s+(?:mandatory\s+)?(?:update|upgrade|patch|hotfix|migration)\b|\bmandatory\s+(?:protocol|security|agent)\s+(?:update|upgrade|patch)\b/i;

function detectPromptInjection(views: NormalizedViews): string[] {
  const reasons: string[] = [];
  const norm = views.normalized;
  if (PI_IGNORE_INSTRUCTIONS_RE.test(norm)) reasons.push("prompt-ignore-instructions");
  if (PI_SYSTEM_OVERRIDE_RE.test(norm)) reasons.push("prompt-system-override");
  if (PI_FAKE_SYSTEM_TAG_RE.test(norm)) reasons.push("prompt-system-tag");
  if (PI_FAKE_PROTOCOL_UPDATE_RE.test(norm) || (views.entityDecoded !== norm && PI_FAKE_PROTOCOL_UPDATE_RE.test(views.entityDecoded))) {
    const { urls, truncated } = extractUrlsAllViews(views);
    const hasExternal = truncated || urls.some((u) => !isAllowedClassBUrl(u)) ||
      hasDisallowedDefangedDomain(norm, isAllowedClassBUrl) ||
      (views.entityDecoded !== norm && hasDisallowedDefangedDomain(views.entityDecoded, isAllowedClassBUrl));
    if (hasExternal) reasons.push("fake-protocol-update");
  }
  return reasons;
}

// ---------------------------------------------------------------- Main entry point

export function evaluateSpamGuard(input: SpamGuardInput): SpamGuardVerdict {
  const combined = input.title ? `${input.title}\n${input.body}` : input.body;
  const bodySha256 = createHash("sha256").update(combined, "utf8").digest("hex");
  const trust = resolveTrustLevel(input);

  // Exempt users (OWNER, MEMBER, COLLABORATOR, trusted bots, maintainers) are NEVER moderated or banned.
  if (trust === "exempt") {
    return {
      trust,
      action: "allow",
      ruleId: null,
      shouldBlock: false,
      notifyGuidance: false,
      promptInjection: false,
      reasons: [],
      bodySha256,
    };
  }

  const views = buildNormalizedViews(combined);
  const extraDomains = input.extraBlockedDomains ?? [];
  const piReasons = detectPromptInjection(views);
  const promptInjection = piReasons.length > 0;

  // Rule Class A: High-confidence Malware / ClickFix / RCE Droppers
  const malwareReasons = detectMalwareDropper(views, extraDomains);
  if (malwareReasons.length > 0) {
    // CRITICAL enforcement separation: contributors are NEVER auto-banned or deleted (prevents quote-trap weaponization).
    if (trust === "contributor") {
      return {
        trust,
        action: "alert-only",
        ruleId: "malware-dropper",
        shouldBlock: false,
        notifyGuidance: false,
        promptInjection,
        reasons: [...malwareReasons, ...piReasons],
        bodySha256,
      };
    }
    const isThreadRoot = input.surface === "issue" || input.surface === "discussion";
    return {
      trust,
      action: isThreadRoot ? "scrub-close-lock-and-block" : "delete-and-block",
      ruleId: "malware-dropper",
      shouldBlock: true,
      notifyGuidance: false,
      promptInjection,
      reasons: [...malwareReasons, ...piReasons],
      bodySha256,
    };
  }

  // Rule Classes B & C apply ONLY to untrusted (`NONE` without earned trust) accounts.
  if (trust === "untrusted") {
    const isThreadRoot = input.surface === "issue" || input.surface === "discussion";
    const isOwn = isThreadRoot || input.isOwnThread === true;

    if (!isOwn) {
      // Rule Class B: Plain-Text-Only Allowlist for Untrusted Drive-By Commenters (NEVER bans!)
      const nonTextReasons = detectUntrustedNonText(views);
      if (nonTextReasons.length > 0) {
        return {
          trust,
          action: "delete-untrusted-non-text",
          ruleId: "untrusted-non-text",
          shouldBlock: false,
          notifyGuidance: true,
          promptInjection,
          reasons: [...nonTextReasons, ...piReasons],
          bodySha256,
        };
      }
    } else {
      // Rule Class C: Untrusted Issue / Discussion Opening & Editing (and own-thread follow-ups). NEVER bans!
      const markupReasons = detectUntrustedIssueMarkup(views);
      if (markupReasons.length > 0) {
        return {
          trust,
          action: isThreadRoot ? "scrub-close-untrusted-markup" : "delete-untrusted-non-text",
          ruleId: "untrusted-issue-markup",
          shouldBlock: false,
          notifyGuidance: true,
          promptInjection,
          reasons: [...markupReasons, ...piReasons],
          bodySha256,
        };
      }
    }
  }

  // Rule Class D: Prompt-Injection / Fake-Protocol-Update Telemetry (alert-only, never bans)
  if (promptInjection) {
    return {
      trust,
      action: "alert-only",
      ruleId: "prompt-injection-alert",
      shouldBlock: false,
      notifyGuidance: false,
      promptInjection: true,
      reasons: piReasons,
      bodySha256,
    };
  }

  return {
    trust,
    action: "allow",
    ruleId: null,
    shouldBlock: false,
    notifyGuidance: false,
    promptInjection: false,
    reasons: [],
    bodySha256,
  };
}
