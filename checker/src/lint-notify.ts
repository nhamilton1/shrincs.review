// Notification lint (REQ-1218): PR titles, bodies and commit messages must not create GitHub notifications or
// cross-repo backlinks toward upstream. These are errors (binding in shrincs-gate).
import { err, type Issue } from "./issues.ts";

/**
 * Bodies edited on github.com carry CRLF line ends (see `parsePrForm`). The masks below are line-based on `\n` and
 * would otherwise miss every closing fence (`[ \t]*$` does not match a trailing `\r`) and every `\r\n\r\n` blank line.
 */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Mask closed CommonMark fenced code blocks with spaces (keeping `\n` positions).
 * - Backtick fences (` ``` `) MUST NOT contain a backtick in their info string (CommonMark §4.5); otherwise GFM renders
 *   the line as inline code rather than a fenced block.
 * - Closing fences must use the same fence character with length >= opening fence length and trailing spaces/tabs only.
 * - Unclosed fences fail closed (not masked to EOF) so bare `@mentions` or upstream backlinks cannot hide behind a stray ` ``` `.
 */
function maskFencedCode(text: string): string {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; ) {
    // CommonMark HTML comment block: it ends at the first line containing `-->` (or EOF), and fences inside it are literal text.
    if (/^ {0,3}<!--/.test(lines[i]!)) {
      let end = i;
      while (end < lines.length && !lines[end]!.includes("-->")) end++;
      i = end < lines.length ? end + 1 : lines.length;
      continue;
    }
    const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    const open = m[1]!;
    const info = m[2]!;
    const ch = open[0]!;
    if (ch === "`" && info.includes("`")) {
      i++;
      continue;
    }
    const closeRe = new RegExp(`^ {0,3}${ch}{${open.length},}[ \\t]*$`);
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j]!)) {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx === -1) {
      i++;
      continue;
    }
    for (let k = i; k <= closeIdx; k++) {
      lines[k] = " ".repeat(lines[k]!.length);
    }
    i = closeIdx + 1;
  }
  return lines.join("\n");
}

const BLOCK_INTERRUPT_LINE_RE =
  /^ {0,3}(?:`{3,}[^`\n]*(?:\n|$)|~{3,}|#{1,6}(?:[ \t]|\n|$)|>|[*-+][ \t]|\d{1,9}[.)][ \t]|(?:=+|-+)[ \t]*$|(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$|<(?:!--|!|[?/]?[A-Za-z]))/;

/** Replace fenced code blocks and inline code spans with spaces, keeping line/column positions (linear-time O(L)). */
export function maskCode(text: string): string {
  const out = maskFencedCode(text);
  // Single-pass CommonMark inline code span scanner (never spans blank lines or paragraph-interrupting blocks).
  const chars = out.split("");
  let i = 0;
  while (i < chars.length) {
    if (chars[i] !== "`") { i++; continue; }
    // An odd run of backslashes before a backtick escapes it as a literal character (CommonMark §2.4); backslashes
    // have no escape meaning inside a code span, only before the opening backtick run.
    let slashes = 0;
    for (let k = i - 1; k >= 0 && chars[k] === "\\"; k--) slashes++;
    if (slashes % 2 === 1) { i++; continue; }
    let ticks = 0;
    while (i + ticks < chars.length && chars[i + ticks] === "`") ticks++;
    let j = i + ticks;
    let found = -1;
    while (j < chars.length) {
      if (chars[j] === "\n") {
        // A line of only spaces or tabs is blank in CommonMark too, and ends the paragraph the span is in.
        let k = j + 1;
        while (chars[k] === " " || chars[k] === "\t") k++;
        const lineEnd = out.indexOf("\n", j + 1);
        const nextLine = out.slice(j + 1, lineEnd === -1 ? Math.min(chars.length, j + 256) : Math.min(lineEnd, j + 256));
        if (k >= chars.length || chars[k] === "\n" || BLOCK_INTERRUPT_LINE_RE.test(nextLine)) break;
      }
      if (chars[j] === "`") {
        let close = 0;
        while (j + close < chars.length && chars[j + close] === "`") close++;
        if (close === ticks) { found = j + close; break; }
        j += close;
        continue;
      }
      j++;
    }
    if (found !== -1) {
      for (let k = i; k < found; k++) if (chars[k] !== "\n") chars[k] = " ";
      i = found;
    } else {
      i += ticks;
    }
  }
  return chars.join("");
}

/** In DCO and co-author trailer lines the `<email>` part is allowed (REQ-1218); require strict email syntax so mentions cannot hide inside `<...>`. */
function maskTrailerEmails(text: string): string {
  return text.replace(/^((?:Signed-off-by|Co-Authored-By):[^<\n]*)(<[^<>\s@]+@[^<>\s]+>)/gim, (_m, a: string, b: string) => a + " ".repeat(b.length));
}

const MENTION = /(?<![\w@./\\+-])@([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})(?:\/[A-Za-z0-9_.-]+)?(?![\w@-])/g;
const CROSS_REF = /(?<![\w/.-])[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+(?!\w)/g;

function lineOf(text: string, idx: number): number {
  let n = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * Lint PR text. `where` names the field (e.g. "PR title", "commit 1"). `upstreamOrgs` comes from policy/content-lint.yaml.
 * Clickable GitHub issue/PR/discussion/commit URLs are rejected for every non-`shrincsnet` repository (plus any org
 * explicitly listed in `upstreamOrgs`), so submissions can never generate cross-repo backlinks on `bitcoin/bips`,
 * `SHRINCS/*`, or any other external repository (protocol F4, F5, REQ-1218).
 * Allowed: emails in Signed-off-by trailers, anything in code spans/fences, `owner/repo@<sha>`, commit-pinned blob/tree URLs,
 * and URLs inside the `shrincsnet` organisation.
 */
const EXTERNAL_ACTIVITY_URL_RE =
  /^https?:\/\/(?:www\.)?github\.com\.?\/+([^/\s]+)\/[^/\s]+\/(?:issues|pull|pulls|discussions|commit|commits)(?:\/|[?#]|$)/i;

export function lintNotifications(text: string, where: string, upstreamOrgs: string[] = []): Issue[] {
  const out: Issue[] = [];
  const masked = maskTrailerEmails(maskCode(normalizeNewlines(text)));
  // Strip URLs in a single O(L) pass so their paths are not mistaken for mentions or cross-refs; check external issue/PR/discussion/commit URLs.
  const extra = new Set(upstreamOrgs.map((o) => o.toLowerCase()));
  const urlRe = /\bhttps?:\/\/[^\s<>)\]]+/gi;
  const noUrls = masked.replace(urlRe, (url, offset: number) => {
    const m = EXTERNAL_ACTIVITY_URL_RE.exec(url);
    if (m) {
      const owner = m[1]!.toLowerCase();
      if (owner !== "shrincsnet" || extra.has(owner)) {
        out.push(err(where, "notify.upstream-url", `line ${lineOf(masked, offset)}: clickable upstream issue/PR URL ${url} creates a backlink; put it in a code span`));
      }
    }
    return " ".repeat(url.length);
  });
  for (const m of noUrls.matchAll(MENTION)) {
    out.push(err(where, "notify.mention", `line ${lineOf(noUrls, m.index)}: standalone mention ${m[0]} would notify someone; put it in a code span`));
  }
  for (const m of noUrls.matchAll(CROSS_REF)) {
    out.push(err(where, "notify.cross-ref", `line ${lineOf(noUrls, m.index)}: ${m[0]} autolinks an issue in another repository; put it in a code span`));
  }
  return out;
}
