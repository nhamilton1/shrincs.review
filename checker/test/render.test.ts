import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import type { Element, ElementContent, Root, RootContent, Text } from "hast";
import { describe, expect, it } from "vitest";
import { RECORD_ID_RE, renderMarkdown, splitTextWithRecordLinks, type RecordHrefResolver } from "../src/render.ts";

const ROUTES: Record<string, string> = {
  "ASK-000468": "/questions/ASK-000468/",
  "FND-024664": "/findings/FND-024664/",
  "TASK-902757": "/questions/ASK-000468/",
  "TASK-030536": "/node/TASK-030536/",
  "GRV-002185": "/node/GRV-002185/",
  "PIN-R4-bip": "/node/PIN-R4-bip/",
  "LEAD-auto-FND-024664-1": "/leads/LEAD-auto-FND-024664-1/",
  "REV-004007": "/node/REV-004007/",
  "QST-000001": "/questions/QST-000001/",
  "CON-prior-art-test-vectors-todo": "/node/CON-prior-art-test-vectors-todo/",
};

const resolveHref = (id: string) => ROUTES[id] ?? null;

describe("renderMarkdown record ID cross-linking", () => {
  it("keeps plain behavior when no resolver is provided", () => {
    const html = renderMarkdown("Answer to ASK-000468 and FND-024664.");
    expect(html).not.toContain("<a ");
    expect(html).toContain("ASK-000468");
  });

  it("links known ASK-, FND-, TASK-, GRV-, PIN-, LEAD-, and graph IDs in prose and inline code", () => {
    const html = renderMarkdown(
      "Answer to ASK-000468 under `TASK-902757`. Related: FND-024664, GRV-002185, PIN-R4-bip, LEAD-auto-FND-024664-1, CON-prior-art-test-vectors-todo.",
      { resolveHref },
    );
    expect(html).toContain('<a href="/questions/ASK-000468/" class="id-ref mono" data-record-ref="ASK-000468">ASK-000468</a>');
    expect(html).toContain('<a href="/questions/ASK-000468/" class="id-ref mono" data-record-ref="TASK-902757"><code>TASK-902757</code></a>');
    expect(html).toContain('<a href="/findings/FND-024664/" class="id-ref mono" data-record-ref="FND-024664">FND-024664</a>');
    expect(html).toContain('<a href="/node/GRV-002185/" class="id-ref mono" data-record-ref="GRV-002185">GRV-002185</a>');
    expect(html).toContain('<a href="/node/PIN-R4-bip/" class="id-ref mono" data-record-ref="PIN-R4-bip">PIN-R4-bip</a>');
    expect(html).toContain('<a href="/leads/LEAD-auto-FND-024664-1/" class="id-ref mono" data-record-ref="LEAD-auto-FND-024664-1">LEAD-auto-FND-024664-1</a>');
    expect(html).toContain('<a href="/node/CON-prior-art-test-vectors-todo/" class="id-ref mono" data-record-ref="CON-prior-art-test-vectors-todo">CON-prior-art-test-vectors-todo</a>');
  });

  it("never emits links for unknown IDs, fenced code blocks, existing links, or raw URLs", () => {
    const md = [
      "Unknown ASK-999999 stays plain.",
      "Already linked: [see ASK-000468](https://example.com/path).",
      "Raw path: https://shrincs.review/questions/ASK-000468/",
      "```\nASK-000468 FND-024664\n```",
    ].join("\n\n");
    const html = renderMarkdown(md, { resolveHref });
    expect(html).not.toContain('data-record-ref="ASK-999999"');
    expect(html).not.toContain('data-record-ref="ASK-000468"');
    expect(html).not.toContain('data-record-ref="FND-024664"');
    expect(html).toContain('<a href="https://example.com/path" rel="ugc nofollow noopener">see ASK-000468</a>');
    expect(html).toContain("<pre><code>ASK-000468 FND-024664\n</code></pre>");
  });

  it("refuses unsafe non-relative hrefs from a misbehaving resolver and keeps XSS sanitization", () => {
    const html = renderMarkdown('<script>alert(1)</script> See ASK-000468 and FND-024664.', {
      resolveHref: (id) => (id === "ASK-000468" ? "javascript:alert(1)" : "//evil.example/x"),
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("<a ");
  });

  it("links explainer IDs with both historical 2-digit and reserved 3-digit prefixes", () => {
    const ids = ["EXP-01-intro", "EXP-003-intro", "EXP-999-intro"];
    const segs = splitTextWithRecordLinks(ids.join(" "), (id) => `/explainer/${id}/`);
    expect(segs).toEqual([
      { text: "EXP-01-intro", href: "/explainer/EXP-01-intro/" },
      { text: " ", href: null },
      { text: "EXP-003-intro", href: "/explainer/EXP-003-intro/" },
      { text: " ", href: null },
      { text: "EXP-999-intro", href: "/explainer/EXP-999-intro/" },
    ]);
    expect(splitTextWithRecordLinks("EXP-0003-too-long", (id) => `/explainer/${id}/`)).toEqual([{ text: "EXP-0003-too-long", href: null }]);
  });

  it("splits plain text cleanly for UntrustedText inline/plain rendering", () => {
    const segs = splitTextWithRecordLinks("Follow-up to TASK-902757 (ASK-000468) and unknown ASK-888888", resolveHref);
    expect(segs).toEqual([
      { text: "Follow-up to ", href: null },
      { text: "TASK-902757", href: "/questions/ASK-000468/" },
      { text: " (", href: null },
      { text: "ASK-000468", href: "/questions/ASK-000468/" },
      { text: ") and unknown ASK-888888", href: null },
    ]);
  });
});

// Full reference GFM pipeline (no fast-path, no CM split) for byte-for-byte equivalence checks.
function referenceGfmRender(md: string, resolver?: RecordHrefResolver): string {
  const refSchema = {
    ...defaultSchema,
    clobberPrefix: "ugc-",
    protocols: { ...defaultSchema.protocols, href: ["http", "https", "mailto"], src: ["https"], cite: ["http", "https"] },
    tagNames: (defaultSchema.tagNames ?? []).filter((t) => t !== "img" && t !== "input" && t !== "picture" && t !== "source"),
  };
  const exactIdRe = new RegExp(`^(?:${RECORD_ID_RE.source})$`);
  const safeHref = (href: string | null | undefined) => (typeof href === "string" && href.startsWith("/") && !href.startsWith("//") ? href : null);
  const proc = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, refSchema)
    .use(() => (tree: Root) => {
      const walk = (node: Root | Element) => {
        for (const c of node.children) {
          if (c.type !== "element") continue;
          if (c.tagName === "a") c.properties = { ...c.properties, rel: ["ugc", "nofollow", "noopener"] };
          walk(c);
        }
      };
      walk(tree);
    });
  if (resolver) {
    proc.use(() => (tree: Root) => {
      const makeLink = (id: string, href: string, child: ElementContent): Element => ({
        type: "element",
        tagName: "a",
        properties: { href, className: ["id-ref", "mono"], "data-record-ref": id },
        children: [child],
      });
      const visit = (node: Root | Element) => {
        const next: RootContent[] = [];
        for (const c of node.children) {
          if (c.type === "text") {
            const segs = splitTextWithRecordLinks(c.value, resolver);
            if (segs.length === 1 && segs[0]!.href === null) next.push(c);
            else {
              for (const s of segs) {
                const t: Text = { type: "text", value: s.text };
                next.push(s.href ? makeLink(s.text, s.href, t) : t);
              }
            }
            continue;
          }
          if (c.type === "element") {
            if (c.tagName === "a" || c.tagName === "pre") {
              next.push(c);
              continue;
            }
            if (c.tagName === "code" && c.children.length === 1 && c.children[0]!.type === "text") {
              const raw = c.children[0]!.value.trim();
              const href = exactIdRe.test(raw) ? safeHref(resolver(raw)) : null;
              if (href) {
                next.push(makeLink(raw, href, c));
                continue;
              }
            }
            visit(c);
            next.push(c);
            continue;
          }
          next.push(c);
        }
        if (node.type === "root") node.children = next;
        else node.children = next as ElementContent[];
      };
      visit(tree);
    });
  }
  return String(proc.use(rehypeStringify).processSync(md));
}

describe("renderMarkdown fast-path, CommonMark split, and bounded memo equivalence", () => {
  const cases: string[] = [
    "",
    "   ",
    "Plain single sentence with no markdown.",
    "  Leading and trailing spaces  ",
    "   Three leading spaces stay a paragraph",
    "    Four leading spaces are an indented code block",
    "\tTab starts an indented code block",
    "Unicode \u00a0NBSP\u00a0 and quotes \"double\" 'single' and symbols $5 % ^ = + : ; , . ?",
    "References FND-024664 and ASK-000468 and TASK-030536 in plain text.",
    "FND-024664",
    "Path /findings/FND-024664 or query=FND-024664 or .FND-024664 stays plain.",
    "- bullet item",
    "+ plus bullet",
    "-",
    "+",
    "---",
    "1. ordered item",
    "1) ordered paren item",
    "1.",
    "1)",
    "Version 2.0 release notes without ordered list prefix.",
    "CommonMark **bold** and *italic* and `FND-024664` and [link](https://example.com).",
    "Multi-paragraph\n\nSecond paragraph with ASK-000468.\n\n## Heading\n\n> Quote",
    "Raw HTML <b>bold</b> and <script>alert(1)</script> and entity &amp; &#x26;.",
    "Escaped \\*not italic\\* and backslash\\\\end.",
    "GFM ~single tilde~ and ~~double tilde~~ strike.",
    "GFM autolink https://example.com/path and http://example.org and www.example.com and WWW.EXAMPLE.COM.",
    "GFM email user@example.com and mailto:user@example.com.",
    "GFM table:\n\n| Col A | Col B |\n| --- | --- |\n| FND-024664 | ok |",
    "GFM task list:\n\n- [x] done\n- [ ] todo",
    "GFM footnote[^1].\n\n[^1]: Note about ASK-000468.",
    "Null byte \u0000 replaced and CR\rline.",
  ];

  const queryResolver: RecordHrefResolver = (id) =>
    id === "TASK-030536" ? "/board/?task=TASK-030536&tab=open" : resolveHref(id);

  it("matches full gfmProcessor byte-for-byte without resolver", () => {
    for (const md of cases) {
      expect(renderMarkdown(md), JSON.stringify(md)).toBe(referenceGfmRender(md));
    }
  });

  it("matches full gfmProcessor byte-for-byte with record ID resolver (including query amps)", () => {
    for (const md of cases) {
      expect(renderMarkdown(md, { resolveHref: queryResolver }), JSON.stringify(md)).toBe(
        referenceGfmRender(md, queryResolver),
      );
    }
  });

  it("memoizes per resolveHref function with bounded capacity", () => {
    let calls = 0;
    const countedResolver: RecordHrefResolver = (id) => {
      calls++;
      return resolveHref(id);
    };
    const first = renderMarkdown("Check FND-024664 now.", { resolveHref: countedResolver });
    const second = renderMarkdown("Check FND-024664 now.", { resolveHref: countedResolver });
    expect(second).toBe(first);
    expect(calls).toBe(1);

    // Separate resolver function gets its own cache and sees its own href.
    const other = renderMarkdown("Check FND-024664 now.", { resolveHref: () => "/custom/FND-024664/" });
    expect(other).toContain('href="/custom/FND-024664/"');
  });
});
