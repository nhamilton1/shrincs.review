/**
 * Plain-English, jargon-free GitHub content generator & outbound safety linter for clean organizational mirror forks.
 *
 * All content published to `shrincsnet/review-*` mirrors passes through:
 *  1. F5 outbound notification neutralization (no raw `@mentions`, no external `owner/repo#N`, no clickable external
 *     GitHub issue/PR/discussion/commit URLs that would trigger cross-repo backlink spam to upstream repositories).
 *  2. Internal jargon removal (zero `REQ-*`, `01 §`, `centipoints`, `LSE-*`, `IMN-*`, `shrincs-gate`, `work packet`,
 *     `claim_class`, or unexplained swarm terminology on human-facing mirror pages).
 */

export interface MirrorLabelSpec {
  name: string;
  color: string;
  description: string;
}

/** Standard human-friendly label catalog ensured on every clean mirror fork. */
export const MIRROR_LABELS: readonly MirrorLabelSpec[] = [
  // Maintainer feedback labels
  { name: "useful", color: "0e8a16", description: "Confirmed helpful finding or fix for this library" },
  { name: "already-fixed", color: "1d76db", description: "Already resolved upstream since the pinned commit" },
  { name: "intended-behavior", color: "fbca04", description: "Working as designed or intentionally out of scope" },
  { name: "not-useful", color: "d93f0b", description: "Low-value, noisy, or not helpful for maintainers" },
  { name: "invalid", color: "b60205", description: "Technically incorrect or cannot be reproduced" },
  { name: "severity-too-high", color: "e99695", description: "Real issue, but practical impact is lower than rated" },
  { name: "severity-too-low", color: "c2e0c6", description: "Real issue with higher practical impact than rated" },
  { name: "needs-repro", color: "5319e7", description: "Needs a smaller or clearer reproduction test" },
  { name: "status: second-look-running", color: "0052cc", description: "Independent swarm reviewers are re-checking with maintainer feedback" },
  // Severity labels (color-coded for quick triage)
  { name: "severity: critical", color: "b60205", description: "Highest verified severity is critical" },
  { name: "severity: high", color: "d93f0b", description: "Highest verified severity is high" },
  { name: "severity: medium", color: "fbca04", description: "Highest verified severity is medium" },
  { name: "severity: low", color: "9be9a8", description: "Highest verified severity is low" },
  { name: "severity: informational", color: "bfdadc", description: "Highest verified severity is informational" },
  // Category & proposal labels
  { name: "type: security", color: "c93c37", description: "Security or cryptographic safety issue" },
  { name: "type: crypto-math", color: "8957e5", description: "Cryptographic or mathematical bound issue" },
  { name: "type: discrepancy", color: "f97316", description: "Spec vs. implementation or cross-document mismatch" },
  { name: "type: spec-ambiguity", color: "7057ff", description: "Specification ambiguity or missing normative rule" },
  { name: "type: bug", color: "d73a4a", description: "Implementation bug or crash" },
  { name: "type: vectors-tests", color: "0e8a16", description: "Test vectors or test coverage gap" },
  { name: "type: docs", color: "0075ca", description: "Documentation or diagram correction" },
  { name: "type: design-decision", color: "5319e7", description: "Grouped design question requiring a maintainer choice before proposing code" },
  { name: "proposal: code-fix", color: "1f883d", description: "Draft PR proposing a verified code, spec, or test change" },
  { name: "proposal: repro-test", color: "0969da", description: "Draft PR adding a reproduction test" },
  { name: "review-needed", color: "d4c5f9", description: "Includes findings still awaiting final confirmation, maintainer decision, or prover verification" },
];

const SEVERITY_LABEL_MAP: Record<string, string> = {
  critical: "severity: critical",
  high: "severity: high",
  medium: "severity: medium",
  low: "severity: low",
  informational: "severity: informational",
};

const TYPE_LABEL_MAP: Record<string, string> = {
  sec: "type: security",
  math: "type: crypto-math",
  discrepancy: "type: discrepancy",
  ambiguity: "type: spec-ambiguity",
  "impl-bug": "type: bug",
  "vector-gap": "type: vectors-tests",
  docs: "type: docs",
};

/** Prefix of auto-managed taxonomy labels (maintainer feedback labels are never overwritten). */
export function isManagedTaxonomyLabel(label: string): boolean {
  const lower = label.trim().toLowerCase();
  return lower.startsWith("severity: ") || lower.startsWith("type: ") || lower.startsWith("proposal: ");
}

/** Extract all unique `FND-*` IDs declared by `<!-- shrincs-finding-id(s): ... -->` HTML markers in a mirror issue or PR body. */
export function extractMirrorFindingIds(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(/<!--\s*shrincs-finding-id:\s*(FND-\d{6,})\s*-->/gi)) {
    if (m[1]) out.add(m[1].toUpperCase());
  }
  for (const m of body.matchAll(/<!--\s*shrincs-finding-ids:\s*([\s\S]*?)\s*-->/gi)) {
    for (const id of (m[1] ?? "").matchAll(/FND-\d{6,}/gi)) {
      out.add(id[0].toUpperCase());
    }
  }
  return [...out];
}

/** Compute the color-coded severity, category, and proposal labels for a mirror issue or PR. */
export function mirrorLabelsForFinding(opts: {
  severity: string;
  findingType: string;
  kind?: "issue" | "draft-pr" | "fix-pr";
  reviewNeeded?: boolean;
}): string[] {
  const out: string[] = [];
  const sev = SEVERITY_LABEL_MAP[opts.severity.trim().toLowerCase()];
  if (sev) out.push(sev);
  const typ = TYPE_LABEL_MAP[opts.findingType.trim().toLowerCase()];
  if (typ) out.push(typ);
  if (opts.kind === "fix-pr") out.push("proposal: code-fix");
  else if (opts.kind === "draft-pr") out.push("proposal: repro-test");
  if (opts.reviewNeeded) out.push("review-needed");
  return out;
}

export interface MirrorWelcomeInput {
  sourceRepo: string;
  mirrorRepo: string;
  pinnedCommit: string;
  siteOrigin: string;
  pinKey: string;
}

export interface MirrorFindingInput {
  findingId: string;
  title: string;
  severity: string;
  findingType: string;
  sourceRepo: string;
  pinnedCommit: string;
  siteOrigin: string;
  summary: string;
  whatTextSays?: string;
  theIssue?: string;
  doesItMatter?: string;
  whatWouldFixIt?: string;
  supportingReviews: number;
  reproSummary?: string;
  kind: "issue" | "draft-pr" | "fix-pr";
  branch?: string;
}

export interface MirrorLintIssue {
  rule: "f5.mention" | "f5.cross-ref" | "f5.upstream-url" | "docs.jargon";
  match: string;
  message: string;
}

const EXTERNAL_GH_LINK_RE =
  /(?:https?:\/\/[^\s)\]`"'<>]*?github\.com\.?(?::\d+)?\/+[^\s)\]`"'<>]*[^\s)\]`"'<>.,;:!?]|(?<![A-Za-z0-9._:/-])www\.github\.com\/[^\s)\]`"'<>]*[^\s)\]`"'<>.,;:!?])/gi;
const EXTERNAL_GH_MD_LINK_RE =
  /\[([^\]]+)\]\(((?:https?:\/\/[^\s)\]`"'<>]*?github\.com\.?(?::\d+)?\/+|www\.github\.com\/)[^)\s]*)\)/gi;
const BARE_MENTION_RE = /(?<![A-Za-z0-9_/-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\/[A-Za-z0-9_.-]+)?)\b/g;
const CROSS_REF_RE = /(?<![A-Za-z0-9_/-])(?!shrincsnet\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/gi;
const COMMIT_REF_RE = /(?<![A-Za-z0-9_/-])(?!shrincsnet\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{7,40})\b/gi;
const SANITIZE_COMBINED_RE = new RegExp(
  [EXTERNAL_GH_LINK_RE.source, COMMIT_REF_RE.source, CROSS_REF_RE.source, BARE_MENTION_RE.source].join("|"),
  "gi",
);

const EXTERNAL_GH_ACTIVITY_SEGS = new Set(["issues", "pull", "pulls", "discussions", "commit", "commits"]);

/** Normalize CRLF and bare CR line endings to LF so CR cannot hide links/mentions from line-oriented Markdown parsing. */
function normalizeMirrorNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/**
 * URL-aware F5 check for GitHub activity links: resolves dot-segments (`/shrincsnet/../SHRINCS/...`),
 * double slashes, trailing DNS dots (`github.com.`), ports, userinfo, percent-encoding, and scheme-less `www.github.com/...`.
 * Returns true if the URL points to an issue/PR/discussion/commit outside `shrincsnet/`.
 */
function isExternalGithubActivityUrl(raw: string): boolean {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return true;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host !== "github.com" && host !== "www.github.com") return false;
  const segments = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (segments.length < 3) return false;
  if (segments[0]!.toLowerCase() === "shrincsnet") return false;
  return EXTERNAL_GH_ACTIVITY_SEGS.has(segments[2]!.toLowerCase());
}

/** Neutralize HTML comment delimiters in untrusted contributor fields so they cannot smuggle `<!-- shrincs-* -->` markers. */
function neutralizeHtmlComments(text: string): string {
  return text.replace(/<!--/g, "&lt;!--").replace(/-->/g, "--&gt;");
}

/** Truncate raw text BEFORE F5 sanitization so code-span backtick wrappers are never split across the cutoff. */
function sanitizeBoundedTitle(raw: string, maxChars = 180): string {
  const clean = neutralizeHtmlComments(normalizeMirrorNewlines(raw)).replace(/\n+/g, " ").trim();
  const direct = sanitizeMirrorOutbound(clean);
  if (direct.length <= maxChars) return direct;
  let lo = 0;
  let hi = Math.min(clean.length, maxChars);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sanitizeMirrorOutbound(clean.slice(0, mid)).length <= maxChars) lo = mid;
    else hi = mid - 1;
  }
  return sanitizeMirrorOutbound(clean.slice(0, lo));
}

const JARGON_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bREQ-\d{3,}\b/g, label: "internal requirement code (REQ-*)" },
  { re: /\b0[123]\s*§\s*\d+/g, label: "internal spec section code (01/02/03 §)" },
  { re: /\bcentipoints?\b/gi, label: "internal scoring unit (centipoints)" },
  { re: /\bLSE-\d{5,}\b/g, label: "internal lease ID (LSE-*)" },
  { re: /\bIMN-\d{5,}\b/g, label: "internal implementer entry ID (IMN-*)" },
  { re: /\bshrincs-gate\b/gi, label: "internal CI check name (shrincs-gate)" },
  { re: /\bwork packet\b/gi, label: "internal swarm jargon (work packet)" },
  { re: /\bclaim_class\b/gi, label: "internal schema field (claim_class)" },
  { re: /\bnull-result graveyard\b/gi, label: "internal swarm jargon (graveyard)" },
];

interface MarkdownSegment {
  text: string;
  isCode: boolean;
}

const FENCE_OPEN_RE = /^((?: {0,3}> ?)*) {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^((?: {0,3}> ?)*) {0,3}(`{3,}|~{3,})[ \t]*$/;

function blockquoteDepth(prefix: string): number {
  let depth = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === ">") depth++;
  }
  return depth;
}

function lineBlockquoteDepth(line: string): number {
  const m = /^((?: {0,3}> ?)*)/.exec(line);
  return m ? blockquoteDepth(m[1]!) : 0;
}

/**
 * Scan inline CommonMark/GFM code spans (§6.1) within a non-fenced text chunk.
 * Matches exact backtick-run lengths (`N` opening backticks require an exact run of `N` closing backticks
 * within the same paragraph); unmatched backtick runs remain plain text.
 */
function scanInlineCodeSpans(chunk: string, out: MarkdownSegment[]): void {
  let plainStart = 0;
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === "\\" && i + 1 < chunk.length && chunk[i + 1] === "`") {
      i += 2;
      continue;
    }
    if (chunk[i] !== "`") {
      i++;
      continue;
    }
    let runLen = 0;
    while (i + runLen < chunk.length && chunk[i + runLen] === "`") runLen++;

    // Search forward for an exact closing run of `runLen` backticks before a blank line (paragraph break).
    let j = i + runLen;
    let matchedEnd = -1;
    while (j < chunk.length) {
      if (chunk[j] === "\n") {
        let k = j + 1;
        while (k < chunk.length && (chunk[k] === " " || chunk[k] === "\t" || chunk[k] === "\r")) k++;
        if (k < chunk.length && chunk[k] === "\n") break;
        j++;
        continue;
      }
      if (chunk[j] === "`") {
        let closeLen = 0;
        while (j + closeLen < chunk.length && chunk[j + closeLen] === "`") closeLen++;
        if (closeLen === runLen) {
          matchedEnd = j + closeLen;
          break;
        }
        j += closeLen;
        continue;
      }
      j++;
    }

    if (matchedEnd !== -1) {
      if (i > plainStart) out.push({ text: chunk.slice(plainStart, i), isCode: false });
      out.push({ text: chunk.slice(i, matchedEnd), isCode: true });
      i = matchedEnd;
      plainStart = matchedEnd;
    } else {
      i += runLen;
    }
  }
  if (plainStart < chunk.length) {
    out.push({ text: chunk.slice(plainStart), isCode: false });
  }
}

/**
 * Partition Markdown into CommonMark/GFM code blocks/spans (`isCode: true`) and live prose (`isCode: false`),
 * handling both backtick and tilde fenced code blocks (§4.5) and arbitrary-length backtick inline code spans (§6.1).
 */
function tokenizeMarkdownCode(rawMd: string): MarkdownSegment[] {
  const md = normalizeMirrorNewlines(rawMd);
  const out: MarkdownSegment[] = [];
  const lineRe = /[^\n]*(?:\n|$)/g;
  let plainBuf = "";
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  let fenceBuf = "";

  const flushPlain = () => {
    if (plainBuf) {
      scanInlineCodeSpans(plainBuf, out);
      plainBuf = "";
    }
  };

  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(md)) !== null) {
    const rawLine = m[0];
    if (rawLine.length === 0) break;
    const strippedLine = rawLine.replace(/\n$/, "");

    if (fenceChar !== null) {
      // Fail closed if a blockquote container ends or an HTML comment closes before the fence closes:
      // treat the unclosed fence buffer as live prose so trailing mentions/URLs can never be hidden.
      const depth = lineBlockquoteDepth(strippedLine);
      if (depth < fenceQuoteDepth) {
        plainBuf += fenceBuf;
        fenceChar = null;
        fenceLen = 0;
        fenceQuoteDepth = 0;
        fenceBuf = "";
        // Fall through to process current line as plain/opening line.
      } else {
        fenceBuf += rawLine;
        const closeMatch = FENCE_CLOSE_RE.exec(strippedLine);
        if (
          closeMatch &&
          blockquoteDepth(closeMatch[1]!) === fenceQuoteDepth &&
          closeMatch[2]![0] === fenceChar &&
          closeMatch[2]!.length >= fenceLen
        ) {
          out.push({ text: fenceBuf, isCode: true });
          fenceChar = null;
          fenceLen = 0;
          fenceQuoteDepth = 0;
          fenceBuf = "";
        }
        continue;
      }
    }

    const openMatch = FENCE_OPEN_RE.exec(strippedLine);
    if (openMatch) {
      const qPrefix = openMatch[1] ?? "";
      const marker = openMatch[2]!;
      const info = openMatch[3] ?? "";
      // Per CommonMark §4.5, info strings for backtick code fences cannot contain backtick characters.
      if (marker[0] === "~" || !info.includes("`")) {
        flushPlain();
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
        fenceQuoteDepth = blockquoteDepth(qPrefix);
        fenceBuf = rawLine;
        continue;
      }
    }

    plainBuf += rawLine;
  }

  // Fail closed on unclosed fences at EOF: treat as live prose so an unclosed fence (e.g., inside an HTML comment)
  // can never hide downstream mentions or external URLs from sanitization/linting.
  if (fenceChar !== null && fenceBuf) {
    plainBuf += fenceBuf;
  }
  flushPlain();
  return out;
}

/**
 * Strip inline code spans and fenced code blocks before linting for clickable links / mentions.
 */
function stripCodeSpans(md: string): string {
  return tokenizeMarkdownCode(md)
    .map((seg) => (seg.isCode ? " ".repeat(seg.text.length) : seg.text))
    .join("");
}

/**
 * Sanitize external GitHub notifications (F5) in prose before posting to a clean mirror repo:
 * - wraps external GitHub issue/PR/commit/discussion URLs (including `www.github.com`) in backticks so GitHub never creates upstream backlinks,
 * - defangs bare `@username` mentions to `` `@username` `` so upstream authors are never pinged,
 * - wraps external `owner/repo#123` and `owner/repo@<sha>` references in backticks.
 */
export function sanitizeMirrorOutbound(rawMd: string): string {
  const md = normalizeMirrorNewlines(rawMd);
  // Pass 1: unwrap external GitHub markdown links `[label](url)` in plain prose so `url` becomes a code span
  // while `label` stays eligible for mention/cross-ref sanitization in Pass 2.
  const unwrapped = tokenizeMarkdownCode(md)
    .map((seg) =>
      seg.isCode
        ? seg.text
        : seg.text.replace(EXTERNAL_GH_MD_LINK_RE, (full, label: string, url: string) =>
            isExternalGithubActivityUrl(url) ? `${label} (\`${url}\`)` : full,
          ),
    )
    .join("");

  // Pass 2: wrap bare URLs, commit refs, issue/PR cross-refs, and @mentions in plain prose.
  return tokenizeMarkdownCode(unwrapped)
    .map((seg) => {
      if (seg.isCode) return seg.text;
      SANITIZE_COMBINED_RE.lastIndex = 0;
      if (!SANITIZE_COMBINED_RE.test(seg.text)) return seg.text;
      // Escape any unclosed stray backticks in this plain segment so newly inserted code spans cannot desync.
      const safe = seg.text.replace(/(?<!\\)`/g, "\\`");
      SANITIZE_COMBINED_RE.lastIndex = 0;
      return safe.replace(SANITIZE_COMBINED_RE, (match) => {
        if (/^(?:https?:\/\/|www\.github\.com\/)/i.test(match) && !isExternalGithubActivityUrl(match)) {
          return match;
        }
        return `\`${match}\``;
      });
    })
    .join("");
}

/**
 * Lint mirror-bound Markdown for F5 notification leaks and internal jargon.
 * Returns an empty array when safe and human-friendly.
 */
export function lintMirrorText(rawMd: string): MirrorLintIssue[] {
  const md = normalizeMirrorNewlines(rawMd);
  const issues: MirrorLintIssue[] = [];
  const plain = stripCodeSpans(md);

  for (const m of plain.matchAll(EXTERNAL_GH_LINK_RE)) {
    if (!isExternalGithubActivityUrl(m[0])) continue;
    issues.push({
      rule: "f5.upstream-url",
      match: m[0],
      message: "Clickable external GitHub issue/PR/commit URL would notify the upstream repository; wrap it in backticks.",
    });
  }
  for (const m of plain.matchAll(CROSS_REF_RE)) {
    issues.push({
      rule: "f5.cross-ref",
      match: `${m[1]}#${m[2]}`,
      message: "Bare external owner/repo#N cross-reference would create an upstream backlink; wrap it in backticks.",
    });
  }
  for (const m of plain.matchAll(COMMIT_REF_RE)) {
    issues.push({
      rule: "f5.cross-ref",
      match: `${m[1]}@${m[2]}`,
      message: "Bare external owner/repo@sha commit reference would create an upstream backlink; wrap it in backticks.",
    });
  }
  for (const m of plain.matchAll(BARE_MENTION_RE)) {
    issues.push({
      rule: "f5.mention",
      match: `@${m[1]}`,
      message: "Bare @mention would send an unsolicited GitHub notification; wrap it in backticks.",
    });
  }
  for (const { re, label } of JARGON_PATTERNS) {
    for (const m of md.matchAll(re)) {
      issues.push({
        rule: "docs.jargon",
        match: m[0],
        message: `Remove ${label} from external maintainer-facing documentation.`,
      });
    }
  }
  return issues;
}

export type MirrorLinkKind = "blob" | "tree";

export interface MirrorLink {
  /** Original URL as it appeared in the text (trailing sentence punctuation trimmed). */
  url: string;
  /** `owner/name` repository parsed from the URL. */
  repo: string;
  kind: MirrorLinkKind;
  /** URL-decoded git ref (e.g. `main`, `proposal/<slug>`, `review-dossier`). */
  ref: string;
  /** URL-decoded path inside the repository, without a leading slash. Empty only for a repo-root `tree` link. */
  path: string;
  /** Fragment after `#` (e.g. `L10-L20`), without the leading `#`. */
  anchor: string | null;
  /** Query string after `?`, without the leading `?`. */
  query: string | null;
  /** True when the ref or path contained malformed percent-encoding. */
  malformedEncoding: boolean;
}

export interface MirrorLinkTarget {
  kind: MirrorLinkKind;
  ref: string;
  path: string;
}

export type MirrorLinkTargetExists = (target: MirrorLinkTarget) => boolean;

export interface BrokenMirrorLink {
  link: MirrorLink;
  reason: "malformed-encoding" | "invalid-path" | "missing-target" | "unverified";
  message: string;
}

export interface MirrorLinkValidationResult {
  ok: boolean;
  links: MirrorLink[];
  broken: BrokenMirrorLink[];
}

const MIRROR_GH_LINK_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(blob|tree)\/([^\s)\]<>"'`|*]+)/gi;

function trimLinkPunctuation(raw: string): string {
  return raw.replace(/[.,;:!]+$/, "");
}

function splitGithubRefAndPath(rawTail: string): { refSegments: string[]; pathSegments: string[] } {
  const cleaned = rawTail.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned) return { refSegments: [], pathSegments: [] };
  const segments = cleaned.split("/");
  const first = segments[0];
  if (first === "refs" && (segments[1] === "heads" || segments[1] === "tags") && segments.length >= 3) {
    const afterPrefix = segments.slice(2);
    if ((afterPrefix[0] === "proposal" || afterPrefix[0] === "decision") && afterPrefix.length >= 2) {
      return { refSegments: segments.slice(0, 4), pathSegments: segments.slice(4) };
    }
    return { refSegments: segments.slice(0, 3), pathSegments: segments.slice(3) };
  }
  if ((first === "proposal" || first === "decision") && segments.length >= 2) {
    return { refSegments: segments.slice(0, 2), pathSegments: segments.slice(2) };
  }
  return { refSegments: segments.slice(0, 1), pathSegments: segments.slice(1) };
}

function decodeLinkSegments(segments: readonly string[]): { value: string; ok: boolean } {
  let ok = true;
  const decoded = segments.map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      ok = false;
      return segment;
    }
  });
  return { value: decoded.join("/"), ok };
}

function parseMirrorLinkMatch(match: RegExpExecArray): MirrorLink {
  const repo = match[1]!;
  const kind: MirrorLinkKind = match[2]!.toLowerCase() === "tree" ? "tree" : "blob";
  const rawTail = trimLinkPunctuation(match[3]!);
  const url = trimLinkPunctuation(match[0]!);

  const hashIdx = rawTail.indexOf("#");
  const beforeHash = hashIdx >= 0 ? rawTail.slice(0, hashIdx) : rawTail;
  const rawAnchor = hashIdx >= 0 ? rawTail.slice(hashIdx + 1) : "";
  const queryIdx = beforeHash.indexOf("?");
  const beforeQuery = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const rawQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : "";

  const { refSegments, pathSegments } = splitGithubRefAndPath(beforeQuery);
  const refDecoded = decodeLinkSegments(refSegments);
  const pathDecoded = decodeLinkSegments(pathSegments);

  return {
    url,
    repo,
    kind,
    ref: refDecoded.value,
    path: pathDecoded.value,
    anchor: rawAnchor || null,
    query: rawQuery || null,
    malformedEncoding: !refDecoded.ok || !pathDecoded.ok,
  };
}

/**
 * Extract GitHub `blob`/`tree` links pointing at `mirrorRepo`, stripping `#anchor` and `?query` from the target.
 * Links inside inline code spans or fenced code blocks are ignored, and links to other repositories are untouched.
 */
export function extractMirrorLinks(md: string, mirrorRepo: string): MirrorLink[] {
  const targetRepo = mirrorRepo.trim().toLowerCase();
  if (!targetRepo) return [];
  const plain = stripCodeSpans(md);
  const out: MirrorLink[] = [];
  for (const match of plain.matchAll(MIRROR_GH_LINK_RE)) {
    if (match[1]!.toLowerCase() !== targetRepo) continue;
    out.push(parseMirrorLinkMatch(match));
  }
  return out;
}

function invalidMirrorLinkPath(link: MirrorLink): string | null {
  if (!link.ref) return "is missing a git ref";
  if (link.kind === "blob" && !link.path) return "is missing a file path";
  if (!link.path) return null;
  for (const segment of link.path.split("/")) {
    if (!segment || segment === "." || segment === ".." || segment.includes("\0") || segment.includes("\\")) {
      return `contains an unsupported path segment "${segment}"`;
    }
  }
  return null;
}

function brokenMirrorLink(
  link: MirrorLink,
  opts: { targetExists?: MirrorLinkTargetExists },
): BrokenMirrorLink | null {
  if (link.malformedEncoding) {
    return {
      link,
      reason: "malformed-encoding",
      message: `Mirror link ${link.url} has malformed URL encoding.`,
    };
  }
  const pathIssue = invalidMirrorLinkPath(link);
  if (pathIssue) {
    return { link, reason: "invalid-path", message: `Mirror link ${link.url} ${pathIssue}.` };
  }
  if (typeof opts.targetExists !== "function") {
    return {
      link,
      reason: "unverified",
      message: `Mirror link ${link.url} cannot be verified because no target resolver is configured.`,
    };
  }
  let exists = false;
  try {
    exists = opts.targetExists({ kind: link.kind, ref: link.ref, path: link.path }) === true;
  } catch (err) {
    return {
      link,
      reason: "unverified",
      message: `Mirror link ${link.url} could not be verified: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!exists) {
    return {
      link,
      reason: "missing-target",
      message: `Mirror link ${link.url} points to missing target ${link.ref}:${link.path || "/"}.`,
    };
  }
  return null;
}

/**
 * Pure mirror link-target validator. Fails closed: missing paths, missing refs, malformed encoding, invalid paths,
 * resolver exceptions, and an omitted resolver are all reported as broken links.
 */
export function validateMirrorLinks(
  md: string,
  opts: { mirrorRepo: string; targetExists?: MirrorLinkTargetExists },
): MirrorLinkValidationResult {
  const links = extractMirrorLinks(md, opts.mirrorRepo);
  const broken: BrokenMirrorLink[] = [];
  for (const link of links) {
    const issue = brokenMirrorLink(link, opts);
    if (issue) broken.push(issue);
  }
  return { ok: broken.length === 0, links, broken };
}

export interface OmitMirrorLinksResult {
  text: string;
  omitted: BrokenMirrorLink[];
}

/**
 * Remove markdown/plain links to unavailable mirror targets while keeping their visible label intact.
 * Links inside code spans or fenced code blocks are left untouched. Fails closed without a resolver.
 */
export function omitUnavailableMirrorLinks(
  md: string,
  opts: { mirrorRepo: string; targetExists?: MirrorLinkTargetExists },
): OmitMirrorLinksResult {
  const omitted: BrokenMirrorLink[] = [];
  const checkUrl = (rawUrl: string): BrokenMirrorLink | null => {
    const cleaned = rawUrl.replace(/^<|>$/g, "").trim();
    const links = extractMirrorLinks(cleaned, opts.mirrorRepo);
    if (links.length !== 1) return null;
    return brokenMirrorLink(links[0]!, opts);
  };
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  const text = parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      let out = part.replace(
        /\[([^\]\n]*)\]\(\s*<?(https?:\/\/github\.com\/[^)\s>]+)>?\s*\)/gi,
        (whole, label: string, rawUrl: string) => {
          const issue = checkUrl(rawUrl);
          if (!issue) return whole;
          omitted.push(issue);
          const trimmedLabel = label.trim();
          const isBareUrlLabel = /^https?:\/\//i.test(trimmedLabel);
          return isBareUrlLabel ? "" : label;
        },
      );
      out = out.replace(MIRROR_GH_LINK_RE, (whole) => {
        const trimmed = trimLinkPunctuation(whole);
        const suffix = whole.slice(trimmed.length);
        const issue = checkUrl(trimmed);
        if (!issue) return whole;
        omitted.push(issue);
        return suffix;
      });
      return out;
    })
    .join("");
  return { text, omitted };
}

/** Convenience wrapper returning only the broken mirror links. */
export function findBrokenMirrorLinks(
  md: string,
  opts: { mirrorRepo: string; targetExists?: MirrorLinkTargetExists },
): BrokenMirrorLink[] {
  return validateMirrorLinks(md, opts).broken;
}

function normalizeMirrorRef(ref: string): string {
  const trimmed = ref.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("refs/heads/")) {
    const branch = trimmed.slice("refs/heads/".length).replace(/\/+$/, "");
    return branch ? `heads:${branch}` : "";
  }
  if (trimmed.startsWith("refs/tags/")) {
    const tag = trimmed.slice("refs/tags/".length).replace(/\/+$/, "");
    return tag ? `tags:${tag}` : "";
  }
  if (trimmed.startsWith("refs/")) return `refs:${trimmed}`;
  return `heads:${trimmed}`;
}

/**
 * Build a fail-closed target resolver from a per-ref file listing (e.g. `git ls-tree -r --name-only <ref>`).
 * A `blob` must match a file exactly; a `tree` must match a directory prefix (file or repo root also accepted).
 */
export function createMirrorLinkTargetExists(
  trees: ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>,
): MirrorLinkTargetExists {
  const index = new Map<string, { files: Set<string>; dirs: Set<string> }>();
  const entries: Array<[string, readonly string[]]> = trees instanceof Map ? [...trees.entries()] : Object.entries(trees);
  for (const [rawRef, rawFiles] of entries) {
    const ref = normalizeMirrorRef(rawRef);
    if (!ref) continue;
    let entry = index.get(ref);
    if (!entry) {
      entry = { files: new Set(), dirs: new Set() };
      index.set(ref, entry);
    }
    const files = Array.isArray(rawFiles) ? rawFiles : [];
    for (const rawFile of files) {
      if (typeof rawFile !== "string") continue;
      const norm = rawFile.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
      if (!norm) continue;
      entry.files.add(norm);
      const parts = norm.split("/");
      for (let i = 1; i < parts.length; i++) {
        entry.dirs.add(parts.slice(0, i).join("/"));
      }
    }
  }
  return (target) => {
    const entry = index.get(normalizeMirrorRef(target.ref));
    if (!entry) return false;
    if (target.kind === "tree") {
      if (target.path === "") return true;
      return entry.dirs.has(target.path) || entry.files.has(target.path);
    }
    return entry.files.has(target.path);
  };
}

const HUMAN_TYPE: Record<string, string> = {
  sec: "Security issue",
  math: "Cryptographic / mathematical issue",
  ambiguity: "Specification ambiguity",
  discrepancy: "Spec vs. implementation mismatch",
  "impl-bug": "Implementation bug",
  "vector-gap": "Missing test vector / test coverage",
  docs: "Documentation error",
};

/** Render the pinned "Start Here" Welcome Issue for a clean organizational mirror fork. */
export function renderMirrorWelcomeIssue(input: MirrorWelcomeInput): { title: string; body: string } {
  const shortSha = input.pinnedCommit.slice(0, 12);
  const findingsUrl = `${input.siteOrigin.replace(/\/$/, "")}/findings/`;
  const title = "Start Here: How to Browse Findings & Give Feedback";
  const body = sanitizeMirrorOutbound(
    [
      `Welcome! This repository (\`${input.mirrorRepo}\`) is a **clean, read-friendly mirror** of \`${input.sourceRepo}\` pinned at commit \`${shortSha}\`.`,
      "",
      "## Why this mirror exists",
      "",
      "- **Zero disruption to your working repository:** Our automated security review never opens issues, pull requests, comments, or notifications in upstream repositories.",
      "- **Clean Git history:** The default branch stays byte-for-byte identical to the pinned commit so you can cleanly inspect, fetch, or cherry-pick any proposed fix branch without extra commits.",
      "- **Only independently verified findings:** Issues and Pull Requests here represent findings that passed independent peer review on [shrincs.review](" +
        findingsUrl +
        "), written in plain English.",
      "",
      "## How to give feedback (10 seconds)",
      "",
      "Your feedback directly teaches the review swarm what is helpful and what is noise. On any Issue or Pull Request here, you can:",
      "",
      "- Add a label: `useful`, `already-fixed`, `intended-behavior`, `not-useful`, `invalid`, `severity-too-high`, `severity-too-low`, or `needs-repro`.",
      "- Or leave a short comment explaining why (optional quick commands like `/useful`, `/not-useful`, `/intended`, `/invalid`, or `/fixed <commit>` also work).",
      "",
      "**Who decides:** Upstream library maintainers and implementers have **final say** on the classification here. Trusted community reviewers can also comment and suggest tags. If a maintainer flags a finding as `invalid`, `intended-behavior`, or `severity-too-high`, the swarm automatically queues a fresh, independent **second look** that incorporates your explanation.",
      "",
      "## Links",
      "",
      `- Full evidence & peer reviews: ${findingsUrl}`,
      `- Pinned target key: \`${input.pinKey}\` (commit \`${input.pinnedCommit}\`)`,
    ].join("\n"),
  );
  return { title, body };
}

/** Render a plain-English GitHub Issue or Pull Request body for an accepted finding on a clean mirror fork. */
export function renderMirrorFindingPost(input: MirrorFindingInput): { title: string; body: string } {
  const shortSha = input.pinnedCommit.slice(0, 12);
  const findingUrl = `${input.siteOrigin.replace(/\/$/, "")}/findings/${input.findingId}/`;
  const humanType = HUMAN_TYPE[input.findingType] ?? input.findingType;
  const prefix = input.kind === "fix-pr" ? "Fix: " : input.kind === "draft-pr" ? "Repro: " : "";
  const title = sanitizeBoundedTitle(`${prefix}${input.title}`, 180);

  const sections: string[] = [
    `> **Confirmed finding from [shrincs.review](${findingUrl})** · Severity: **${input.severity}** · Category: **${humanType}** · Pinned commit: \`${shortSha}\` (\`${input.sourceRepo}\`)`,
    "",
    "## Summary",
    "",
    neutralizeHtmlComments(input.summary.trim()),
  ];

  if (input.theIssue?.trim()) {
    sections.push("", "## What is happening", "", neutralizeHtmlComments(input.theIssue.trim()));
  }
  if (input.doesItMatter?.trim()) {
    sections.push("", "## Why it matters", "", neutralizeHtmlComments(input.doesItMatter.trim()));
  }
  if (input.reproSummary?.trim()) {
    sections.push("", "## Reproduction", "", neutralizeHtmlComments(input.reproSummary.trim()));
  }
  if (input.whatWouldFixIt?.trim()) {
    sections.push("", "## Suggested fix", "", neutralizeHtmlComments(input.whatWouldFixIt.trim()));
  }

  sections.push(
    "",
    "## Verification & full record",
    "",
    `- Independently reviewed by **${input.supportingReviews}** reviewer${input.supportingReviews === 1 ? "" : "s"} against \`${input.sourceRepo}\` commit \`${shortSha}\`.`,
    `- Full write-up, evidence files, and peer reviews: ${findingUrl}`,
    "",
    "---",
    "",
    "### Quick maintainer feedback",
    "",
    "Is this helpful for your library? Add a label (`useful`, `already-fixed`, `intended-behavior`, `not-useful`, `invalid`, `severity-too-high`, `needs-repro`) or drop a short comment.",
    "- Upstream maintainers and implementers have final say on the classification.",
    "- Flagging `invalid`, `intended-behavior`, or `severity-too-high` automatically queues an independent second look using your feedback.",
    "",
    `<!-- shrincs-finding-id: ${input.findingId} -->`,
  );

  const body = sanitizeMirrorOutbound(sections.join("\n"));
  return { title, body };
}

/** Render a brief, polite acknowledgement comment when maintainer feedback triggers a swarm action. */
export function renderFeedbackAckComment(opts: {
  findingId: string;
  siteOrigin: string;
  classification: string;
  secondLookTask?: string | null;
  authoritative: boolean;
}): string {
  const findingUrl = `${opts.siteOrigin.replace(/\/$/, "")}/findings/${opts.findingId}/`;
  const lines = [
    opts.authoritative
      ? `Recorded maintainer classification **${opts.classification}** on [${opts.findingId}](${findingUrl}).`
      : `Recorded trusted reviewer note (**${opts.classification}**) on [${opts.findingId}](${findingUrl}). Upstream maintainers and implementers retain final say on the classification.`,
  ];
  if (opts.secondLookTask) {
    lines.push(
      "",
      `Queued an independent **second look** (\`${opts.secondLookTask}\`) so fresh reviewers re-examine this finding with your feedback included.`,
    );
  }
  return sanitizeMirrorOutbound(lines.join("\n"));
}
