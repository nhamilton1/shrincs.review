import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import type { Root, Element, ElementContent, RootContent, Text } from "hast";

// Non-MDX, sanitised CommonMark/GFM pipeline for contributor content (REQ-579, 03 §2.3 A).
// Raw HTML in the source is dropped (remark-rehype without allowDangerousHtml), then the HAST is sanitised.

const schema = {
  ...defaultSchema,
  clobberPrefix: "ugc-",
  protocols: { ...defaultSchema.protocols, href: ["http", "https", "mailto"], src: ["https"], cite: ["http", "https"] },
  tagNames: (defaultSchema.tagNames ?? []).filter((t) => t !== "img" && t !== "input" && t !== "picture" && t !== "source"),
};

/**
 * Matches canonical shrincs.review record identifiers in prose and inline code spans.
 * Ordered so hyphenated families (LEAD-auto-, GRV-auto-, PIN-R4-, PIN-EXT-, COV-LSE-, NTC-YYYY-MM-DD-)
 * match greedily before shorter numeric prefixes.
 */
export const RECORD_ID_RE =
  /\b(?:ASK-\d{6,}|FND-\d{6,}|TASK-\d{6,}|REV-\d{6,}|DEC-\d{6,}|QST-\d{6,}|PRF-\d{6,}|TVS-\d{6,}|ADP-\d{6,}|COV-(?:LSE-)?\d{6,}|LEAD-(?:auto-[A-Za-z0-9-]+|\d{6,})|GRV-(?:auto-[A-Za-z0-9-]+|\d{6,})|PIN-(?:R\d+|EXT)-[A-Za-z0-9][A-Za-z0-9-]*|EXP-\d{2,3}-[A-Za-z0-9][A-Za-z0-9-]*|NTC-\d{4}-\d{2}-\d{2}-[A-Za-z0-9][A-Za-z0-9-]*|(?:DIG|TOP|SPC|COD|CON|IMP)-[A-Za-z0-9][A-Za-z0-9-]*)\b/g;

export type RecordHrefResolver = (id: string) => string | null;

export interface RenderMarkdownOptions {
  /** Optional resolver turning known shrincs.review record IDs into internal relative site paths (`/…`). */
  resolveHref?: RecordHrefResolver;
}

export interface TextLinkSegment {
  text: string;
  href: string | null;
}

function safeInternalHref(href: string | null | undefined): string | null {
  if (typeof href !== "string") return null;
  // Only permit site-relative paths (reject protocol-relative `//`, `javascript:`, or external origins).
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  return href;
}

/**
 * Split plain text into runs of escaped text and internal record links without producing raw HTML.
 * Intended for safe rendering inside Astro components (e.g. `UntrustedText` inline/plain modes).
 */
export function splitTextWithRecordLinks(text: string, resolveHref?: RecordHrefResolver): TextLinkSegment[] {
  if (!text || !resolveHref) return text ? [{ text, href: null }] : [];
  const out: TextLinkSegment[] = [];
  const re = new RegExp(RECORD_ID_RE.source, "g");
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const id = match[0];
    const start = match.index;
    const end = start + id.length;
    // Skip IDs embedded inside URL paths or query strings (e.g. `https://shrincs.review/findings/FND-000001`).
    const before = start > 0 ? text[start - 1] : "";
    if (before === "/" || before === "=" || before === "#" || before === ".") continue;
    const href = safeInternalHref(resolveHref(id));
    if (!href) continue;
    if (start > last) out.push({ text: text.slice(last, start), href: null });
    out.push({ text: id, href });
    last = end;
  }
  if (last === 0) return [{ text, href: null }];
  if (last < text.length) out.push({ text: text.slice(last), href: null });
  return out;
}

function relUgc() {
  return (tree: Root) => {
    const visit = (node: Root | Element) => {
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "a") {
          child.properties = { ...child.properties, rel: ["ugc", "nofollow", "noopener"] };
        }
        visit(child);
      }
    };
    visit(tree);
  };
}

function makeRecordLink(id: string, href: string, childNode: ElementContent): Element {
  return {
    type: "element",
    tagName: "a",
    properties: { href, className: ["id-ref", "mono"], "data-record-ref": id },
    children: [childNode],
  };
}

function linkifyRecordIds(resolveHref: RecordHrefResolver) {
  const exactIdRe = new RegExp(`^(?:${RECORD_ID_RE.source})$`);
  return (tree: Root) => {
    const visit = (node: Root | Element, insideLinkOrPre: boolean) => {
      if (insideLinkOrPre) return;
      const nextChildren: RootContent[] = [];
      for (const child of node.children) {
        if (child.type === "text") {
          const segments = splitTextWithRecordLinks(child.value, resolveHref);
          if (segments.length === 1 && segments[0]!.href === null) {
            nextChildren.push(child);
          } else {
            for (const seg of segments) {
              const t: Text = { type: "text", value: seg.text };
              nextChildren.push(seg.href ? makeRecordLink(seg.text, seg.href, t) : t);
            }
          }
          continue;
        }
        if (child.type === "element") {
          if (child.tagName === "a" || child.tagName === "pre") {
            nextChildren.push(child);
            continue;
          }
          // Linkify exact-match inline `<code>ASK-000468</code>` spans so backticked IDs are clickable too.
          if (child.tagName === "code" && child.children.length === 1 && child.children[0]!.type === "text") {
            const raw = child.children[0]!.value.trim();
            if (exactIdRe.test(raw)) {
              const href = safeInternalHref(resolveHref(raw));
              if (href) {
                nextChildren.push(makeRecordLink(raw, href, child));
                continue;
              }
            }
            nextChildren.push(child);
            continue;
          }
          visit(child, false);
          nextChildren.push(child);
          continue;
        }
        nextChildren.push(child);
      }
      if (node.type === "root") node.children = nextChildren;
      else node.children = nextChildren as ElementContent[];
    };
    visit(tree, false);
  };
}

function buildProcessor(useGfm: boolean, resolveHref?: RecordHrefResolver) {
  const p = unified().use(remarkParse);
  if (useGfm) p.use(remarkGfm);
  p.use(remarkRehype, { allowDangerousHtml: false }).use(rehypeSanitize, schema).use(relUgc);
  if (resolveHref) p.use(() => linkifyRecordIds(resolveHref));
  return p.use(rehypeStringify);
}

const gfmBaseProcessor = buildProcessor(true);
const cmBaseProcessor = buildProcessor(false);
const gfmResolverProcessors = new WeakMap<RecordHrefResolver, typeof gfmBaseProcessor>();
const cmResolverProcessors = new WeakMap<RecordHrefResolver, typeof cmBaseProcessor>();

function processorFor(useGfm: boolean, resolveHref?: RecordHrefResolver) {
  if (!resolveHref) return useGfm ? gfmBaseProcessor : cmBaseProcessor;
  const cache = useGfm ? gfmResolverProcessors : cmResolverProcessors;
  let proc = cache.get(resolveHref);
  if (!proc) {
    proc = buildProcessor(useGfm, resolveHref);
    cache.set(resolveHref, proc);
  }
  return proc;
}

// Strict single-paragraph plain-text guard: rejects any ASCII control char (\r, \n, \t, \0, etc.), any CommonMark/GFM
// inline/block metacharacter, any HTML/entity char, and any GFM autolink prefix.
// Matches hast-util-to-html byte-for-byte when the guard passes.
// eslint-disable-next-line no-control-regex
const PLAIN_DISALLOW_RE = /[\u0000-\u001f*_~`[\]()<>\\#!&|@]/;
const PLAIN_AUTOLINK_RE = /(?:https?:\/\/|www\.|mailto:|xmpp:)/i;
const PLAIN_BLOCK_PREFIX_RE = /^(?:[-+]|\d{1,9}[.)](?: |$))/;
// Features added by remark-gfm beyond CommonMark: tables (| or pipe-less alignment delimiter), strikethrough (~), autolinks, task lists, footnotes.
const GFM_SYNTAX_RE = /[|~@]|(?:^|\n)[ \t]*(?::-+|-+:|:-+:)[ \t]*(?:\n|$)|(?:https?:\/\/|www\.|mailto:|xmpp:)|\[[ xX]\]|\[\^/i;

function escapeHtmlText(s: string): string {
  return s.replace(/[&<>]/g, (ch) => (ch === "&" ? "&#x26;" : ch === "<" ? "&lt;" : "&gt;"));
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/[&"]/g, (ch) => (ch === "&" ? "&#x26;" : "&#x22;"));
}

/** Fast path for strictly plain single-paragraph text; returns null if full Markdown parsing is needed. */
function tryRenderPlainParagraph(md: string, resolveHref?: RecordHrefResolver): string | null {
  if (md.length === 0) return "";
  if (PLAIN_DISALLOW_RE.test(md)) return null;
  // Four or more leading spaces starts an indented code block in CommonMark.
  if (md.startsWith("    ")) return null;
  // CommonMark strips leading/trailing ASCII spaces on paragraphs (preserving Unicode whitespace like NBSP).
  const trimmed = md.replace(/^ +| +$/g, "");
  if (trimmed.length === 0) return "";
  if (PLAIN_BLOCK_PREFIX_RE.test(trimmed)) return null;
  if (PLAIN_AUTOLINK_RE.test(trimmed)) return null;

  if (!resolveHref) {
    return `<p>${escapeHtmlText(trimmed)}</p>`;
  }
  const segments = splitTextWithRecordLinks(trimmed, resolveHref);
  if (segments.length === 1 && segments[0]!.href === null) {
    return `<p>${escapeHtmlText(trimmed)}</p>`;
  }
  let out = "<p>";
  for (const seg of segments) {
    if (seg.href) {
      out += `<a href="${escapeHtmlAttr(seg.href)}" class="id-ref mono" data-record-ref="${escapeHtmlAttr(seg.text)}">${escapeHtmlText(seg.text)}</a>`;
    } else {
      out += escapeHtmlText(seg.text);
    }
  }
  out += "</p>";
  return out;
}

const RENDER_CACHE_MAX = 4096;
const RENDER_CACHE_MAX_INPUT_LEN = 8192;
const defaultRenderCache = new Map<string, string>();
const resolverRenderCaches = new WeakMap<RecordHrefResolver, Map<string, string>>();

function renderCacheFor(resolveHref?: RecordHrefResolver): Map<string, string> {
  if (!resolveHref) return defaultRenderCache;
  let cache = resolverRenderCaches.get(resolveHref);
  if (!cache) {
    cache = new Map<string, string>();
    resolverRenderCaches.set(resolveHref, cache);
  }
  return cache;
}

function renderMarkdownUncached(md: string, resolveHref?: RecordHrefResolver): string {
  const plain = tryRenderPlainParagraph(md, resolveHref);
  if (plain !== null) return plain;
  const useGfm = GFM_SYNTAX_RE.test(md);
  return String(processorFor(useGfm, resolveHref).processSync(md));
}

/** Render untrusted Markdown to safe HTML. Never use for trusted templates; those are Astro components. */
export function renderMarkdown(md: string, opts?: RenderMarkdownOptions): string {
  const resolveHref = opts?.resolveHref;
  if (md.length <= RENDER_CACHE_MAX_INPUT_LEN) {
    const cache = renderCacheFor(resolveHref);
    const cached = cache.get(md);
    if (cached !== undefined) return cached;
    const html = renderMarkdownUncached(md, resolveHref);
    if (cache.size >= RENDER_CACHE_MAX) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(md, html);
    return html;
  }
  return renderMarkdownUncached(md, resolveHref);
}
