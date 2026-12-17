import { describe, expect, it } from "vitest";
import { renderMarkdown, splitTextWithRecordLinks } from "../src/render.ts";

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
