import { describe, expect, it } from "vitest";
import {
  MIRROR_LABELS,
  createMirrorLinkTargetExists,
  extractMirrorFindingIds,
  extractMirrorLinks,
  findBrokenMirrorLinks,
  lintMirrorText,
  mirrorLabelsForFinding,
  omitUnavailableMirrorLinks,
  renderFeedbackAckComment,
  renderMirrorFindingPost,
  renderMirrorWelcomeIssue,
  sanitizeMirrorOutbound,
  validateMirrorLinks,
} from "../src/mirror-docs.ts";

describe("mirror-docs plain-English renderer & F5/jargon linter", () => {
  it("sanitizes @mentions, external owner/repo#N, and external GitHub issue/PR URLs without touching shrincsnet links", () => {
    const raw =
      "See @alice on SHRINCS/libshrincs#42 and https://github.com/SHRINCS/libshrincs/issues/42 or [PR 1](https://github.com/SHRINCS/libshrincs/pull/1). Keep https://github.com/shrincsnet/review-libshrincs/issues/5 clickable.";
    const clean = sanitizeMirrorOutbound(raw);
    expect(clean).toContain("`@alice`");
    expect(clean).toContain("`SHRINCS/libshrincs#42`");
    expect(clean).toContain("`https://github.com/SHRINCS/libshrincs/issues/42`");
    expect(clean).toContain("PR 1 (`https://github.com/SHRINCS/libshrincs/pull/1`)");
    expect(clean).toContain("https://github.com/shrincsnet/review-libshrincs/issues/5");
    expect(lintMirrorText(clean)).toEqual([]);
  });

  it("flags internal jargon and unsanitized F5 links", () => {
    const issues = lintMirrorText(
      "Per REQ-1301 (01 §5.11), @bob earns 500 centipoints via LSE-000123 and shrincs-gate on bitcoin/bitcoin#1.",
    );
    const rules = new Set(issues.map((i) => i.rule));
    expect(rules.has("f5.mention")).toBe(true);
    expect(rules.has("f5.cross-ref")).toBe(true);
    expect(rules.has("docs.jargon")).toBe(true);
  });

  it("renders a clean, jargon-free Welcome Issue and Finding Post that pass lintMirrorText", () => {
    const welcome = renderMirrorWelcomeIssue({
      sourceRepo: "SHRINCS/libshrincs",
      mirrorRepo: "shrincsnet/review-libshrincs",
      pinnedCommit: "e33b4a62a686330f68b043e1c75ff70deeb8db71",
      siteOrigin: "https://shrincs.review",
      pinKey: "libshrincs",
    });
    expect(lintMirrorText(welcome.title)).toEqual([]);
    expect(lintMirrorText(welcome.body)).toEqual([]);
    expect(welcome.body).toContain("Zero disruption to your working repository");

    const post = renderMirrorFindingPost({
      findingId: "FND-024664",
      title: "Buffer length mismatch when parsing signature header",
      severity: "high",
      findingType: "impl-bug",
      sourceRepo: "SHRINCS/libshrincs",
      pinnedCommit: "e33b4a62a686330f68b043e1c75ff70deeb8db71",
      siteOrigin: "https://shrincs.review",
      summary: "Parsing rejects valid 32-byte roots when trailing bytes are present (see @upstream and https://github.com/SHRINCS/libshrincs/issues/9).",
      theIssue: "The decoder checks total length instead of prefix length.",
      doesItMatter: "Valid signatures fail verification.",
      whatWouldFixIt: "Slice the exact header prefix before checking bounds.",
      supportingReviews: 3,
      kind: "issue",
    });
    expect(lintMirrorText(post.title)).toEqual([]);
    expect(lintMirrorText(post.body)).toEqual([]);
    expect(post.body).toContain("<!-- shrincs-finding-id: FND-024664 -->");
    expect(post.body).toContain("https://shrincs.review/findings/FND-024664/");
  });

  it("renders a polite feedback acknowledgement comment and defines standard labels", () => {
    const ack = renderFeedbackAckComment({
      findingId: "FND-024664",
      siteOrigin: "https://shrincs.review",
      classification: "intended-behavior",
      secondLookTask: "TASK-914001",
      authoritative: true,
    });
    expect(lintMirrorText(ack)).toEqual([]);
    expect(ack).toContain("TASK-914001");
    expect(MIRROR_LABELS.map((l) => l.name)).toContain("useful");
    expect(MIRROR_LABELS.map((l) => l.name)).toContain("not-useful");
    expect(MIRROR_LABELS.map((l) => l.name)).toContain("review-needed");
  });

  it("adds review-needed label when requested", () => {
    expect(
      mirrorLabelsForFinding({
        severity: "medium",
        findingType: "impl-bug",
        kind: "fix-pr",
        reviewNeeded: true,
      }),
    ).toEqual(["severity: medium", "type: bug", "proposal: code-fix", "review-needed"]);
  });

  it("extracts both singular and plural hyphenated finding IDs from HTML comment markers", () => {
    const body = [
      "Consolidated Draft PR covering multiple findings.",
      "<!-- shrincs-finding-id: FND-056694 -->",
      "<!-- shrincs-finding-ids: FND-056694, fnd-058254, FND-058198 -->",
    ].join("\n");
    expect(extractMirrorFindingIds(body)).toEqual(["FND-056694", "FND-058254", "FND-058198"]);
    expect(extractMirrorFindingIds("No markers here")).toEqual([]);
  });

  it("blocks CommonMark double-backtick & tilde-fence F5 smuggling, punctuation-adjacent mentions, owner/repo@sha, and www.github.com URLs (SEC-40b)", () => {
    // Double-backtick smuggling: ``a`b`` is one code span; @victim is live prose; trailing `c is unclosed.
    const doubleBacktick = "``a`b`` @victim `c";
    expect(lintMirrorText(doubleBacktick).map((i) => `${i.rule}:${i.match}`)).toContain("f5.mention:@victim");
    const sanitizedDouble = sanitizeMirrorOutbound(doubleBacktick);
    expect(sanitizedDouble).toContain("`@victim`");
    expect(lintMirrorText(sanitizedDouble)).toEqual([]);

    // Leading stray backtick before live mention must not desync newly added backticks
    const leadingStray = "`c @victim";
    expect(lintMirrorText(leadingStray).map((i) => `${i.rule}:${i.match}`)).toContain("f5.mention:@victim");
    const sanitizedLeading = sanitizeMirrorOutbound(leadingStray);
    expect(lintMirrorText(sanitizedLeading)).toEqual([]);

    // Tilde fence wrapping literal ``` must not hide live @victim after the tilde fence closes
    const tildeSmuggle = ["~~~", "```", "~~~", "@victim", "```"].join("\n");
    expect(lintMirrorText(tildeSmuggle).map((i) => `${i.rule}:${i.match}`)).toContain("f5.mention:@victim");
    expect(lintMirrorText(sanitizeMirrorOutbound(tildeSmuggle))).toEqual([]);

    // Four-backtick fence wrapping literal ``` must not hide live link after fence closes
    const fourBacktickSmuggle = ["````", "```", "````", "https://www.github.com/SHRINCS/libshrincs/issues/99", "```"].join("\n");
    expect(lintMirrorText(fourBacktickSmuggle).map((i) => i.rule)).toContain("f5.upstream-url");
    expect(lintMirrorText(sanitizeMirrorOutbound(fourBacktickSmuggle))).toEqual([]);

    // Legitimate double-backtick code span containing @safe stays untouched
    const legitDouble = "Use ``foo` @safe bar`` literally.";
    expect(lintMirrorText(legitDouble)).toEqual([]);
    expect(sanitizeMirrorOutbound(legitDouble)).toBe(legitDouble);

    // Punctuation-adjacent mentions, owner/repo@sha, www.github.com URLs, and emails
    const punctuationRaw =
      "Check **@alice**, [@bob], ,SHRINCS/libshrincs#7, SHRINCS/libshrincs@deadbeef1234, https://www.github.com/SHRINCS/libshrincs/pull/4, and email ops+mirror@shrincs.review.";
    const rawIssues = lintMirrorText(punctuationRaw);
    expect(rawIssues.map((i) => `${i.rule}:${i.match}`)).toEqual(
      expect.arrayContaining([
        "f5.mention:@alice",
        "f5.mention:@bob",
        "f5.cross-ref:SHRINCS/libshrincs#7",
        "f5.cross-ref:SHRINCS/libshrincs@deadbeef1234",
        "f5.upstream-url:https://www.github.com/SHRINCS/libshrincs/pull/4",
      ]),
    );
    // Email address must NOT be flagged as @mention
    expect(rawIssues.some((i) => i.match === "@shrincs")).toBe(false);

    const sanitizedPunct = sanitizeMirrorOutbound(punctuationRaw);
    expect(sanitizedPunct).toContain("**`@alice`**");
    expect(sanitizedPunct).toContain("[`@bob`]");
    expect(sanitizedPunct).toContain("`SHRINCS/libshrincs#7`");
    expect(sanitizedPunct).toContain("`SHRINCS/libshrincs@deadbeef1234`");
    expect(sanitizedPunct).toContain("`https://www.github.com/SHRINCS/libshrincs/pull/4`");
    expect(sanitizedPunct).toContain("ops+mirror@shrincs.review");
    expect(lintMirrorText(sanitizedPunct)).toEqual([]);
  });

  it("blocks CR line breaks, unclosed/blockquote-broken code fences, dot-segment/scheme-less GitHub URLs, HTML marker smuggling, and split title backticks", () => {
    // CR line breaks must not hide mentions or links.
    const crPayload = "Normal text\r@victim and https://github.com/SHRINCS/libshrincs/issues/9";
    expect(lintMirrorText(crPayload).map((i) => i.rule)).toEqual(expect.arrayContaining(["f5.mention", "f5.upstream-url"]));
    expect(lintMirrorText(sanitizeMirrorOutbound(crPayload))).toEqual([]);

    // Blockquote-broken and unclosed fences must fail closed (never swallow trailing prose).
    const bqFence = "> ```\n> inside quote\n\n@victim https://github.com/bitcoin/bitcoin/issues/1";
    expect(lintMirrorText(bqFence).map((i) => i.rule)).toEqual(expect.arrayContaining(["f5.mention", "f5.upstream-url"]));
    expect(lintMirrorText(sanitizeMirrorOutbound(bqFence))).toEqual([]);

    const htmlFence = "<!--\n```\n-->\n@victim https://github.com/SHRINCS/libshrincs/issues/1";
    expect(lintMirrorText(htmlFence).map((i) => i.rule)).toEqual(expect.arrayContaining(["f5.mention", "f5.upstream-url"]));
    expect(lintMirrorText(sanitizeMirrorOutbound(htmlFence))).toEqual([]);

    // Dot-segment, scheme-less www.github.com, trailing dot, port, userinfo, and double-slash URLs.
    for (const u of [
      "www.github.com/SHRINCS/libshrincs/issues/1",
      "https://github.com/shrincsnet/../SHRINCS/libshrincs/issues/1",
      "https://github.com./SHRINCS/libshrincs/issues/1",
      "https://github.com:443/SHRINCS/libshrincs/issues/1",
      "https://github.com//SHRINCS/libshrincs/issues/1",
      "https://user@github.com/SHRINCS/libshrincs/issues/1",
    ]) {
      expect(lintMirrorText(u).some((i) => i.rule === "f5.upstream-url"), u).toBe(true);
      expect(lintMirrorText(sanitizeMirrorOutbound(u)), u).toEqual([]);
    }
    // Legitimate shrincsnet/ URL must still pass cleanly.
    expect(lintMirrorText("https://github.com/shrincsnet/review-libshrincs/issues/1")).toEqual([]);

    // HTML comment marker smuggling in untrusted contributor fields must be neutralized while preserving the renderer's own marker.
    const post = renderMirrorFindingPost({
      findingId: "FND-000100",
      title: `${Array(35).fill("@a").join(" ")} @abcd`,
      summary: "Legit summary <!-- shrincs-finding-id: FND-999999 -->",
      severity: "medium",
      findingType: "code-bug",
      supportingReviews: 2,
      pinnedCommit: "abcdef1234567890",
      sourceRepo: "SHRINCS/libshrincs",
      siteOrigin: "https://shrincs.review",
      kind: "issue",
    });
    expect(extractMirrorFindingIds(post.body)).toEqual(["FND-000100"]);
    expect(post.title.length).toBeLessThanOrEqual(180);
    // Title and body must pass lint independently (no split backtick at the 180-char cutoff).
    expect(lintMirrorText(post.title)).toEqual([]);
    expect(lintMirrorText(post.body)).toEqual([]);
  });
});

describe("mirror link-target existence validator", () => {
  const MIRROR = "shrincsnet/review-shrincs-bip";
  const TREES = {
    main: ["SHRINCS.md", "docs/guide.md"],
    "proposal/e5-cost-bounds": ["SHRINCS.md", "review/changes.md", "review/evidence.md", "review/validation.md"],
    "review-dossier": ["SHRINCS.md", "review/README.md", "review/validation.md"],
  };
  const resolver = createMirrorLinkTargetExists(TREES);

  it("extracts mirror blob/tree links while stripping anchors, queries, and URL-encoding", () => {
    const body = [
      "[changes](https://github.com/shrincsnet/review-shrincs-bip/blob/proposal/e5-cost-bounds/review/changes.md#e5)",
      "https://github.com/shrincsnet/review-shrincs-bip/tree/review-dossier/review",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/docs/My%20File.md?plain=1#L10-L20",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/checks/counts.py#L10-L20.",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/a%2Fb.md",
      "https://github.com/SHRINCS/libshrincs/blob/main/missing.md",
      "https://github.com/shrincsnet/review-libshrincs/blob/main/missing.md",
      "```",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/in-fence.md",
      "```",
      "`https://github.com/shrincsnet/review-shrincs-bip/blob/main/in-span.md`",
    ].join("\n");
    const links = extractMirrorLinks(body, MIRROR);
    expect(links).toHaveLength(5);
    expect(links[0]).toMatchObject({
      repo: MIRROR,
      kind: "blob",
      ref: "proposal/e5-cost-bounds",
      path: "review/changes.md",
      anchor: "e5",
      query: null,
      malformedEncoding: false,
    });
    expect(links[1]).toMatchObject({
      kind: "tree",
      ref: "review-dossier",
      path: "review",
      anchor: null,
      query: null,
    });
    expect(links[2]).toMatchObject({
      kind: "blob",
      ref: "main",
      path: "docs/My File.md",
      anchor: "L10-L20",
      query: "plain=1",
    });
    expect(links[3]).toMatchObject({
      kind: "blob",
      ref: "main",
      path: "review/checks/counts.py",
      anchor: "L10-L20",
      query: null,
    });
    expect(links[4]).toMatchObject({ kind: "blob", ref: "main", path: "a/b.md" });
  });

  it("accepts links whose targets exist on main, proposal/<slug>, and review-dossier trees", () => {
    const md = [
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md",
      "https://github.com/shrincsnet/review-shrincs-bip/tree/main/docs",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/docs/guide.md?plain=1#L10-L20",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/proposal/e5-cost-bounds/review/changes.md#e5",
      "https://github.com/shrincsnet/review-shrincs-bip/tree/review-dossier/review",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/review-dossier/review/validation.md#L10-L20",
      // External / other mirror repo links are intentionally untouched.
      "https://github.com/SHRINCS/libshrincs/blob/main/missing.md",
      "https://github.com/shrincsnet/review-libshrincs/blob/main/missing.md",
    ].join("\n");
    const result = validateMirrorLinks(md, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(result.ok).toBe(true);
    expect(result.links).toHaveLength(6);
    expect(result.broken).toEqual([]);
    expect(md).toContain("https://github.com/SHRINCS/libshrincs/blob/main/missing.md");
  });

  it("rejects missing review/ files on main, missing proposal files, missing refs, and missing tree dirs", () => {
    const md = [
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/changes.md#e5",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md?plain=1",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/checks/counts.py#L10-L20",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/proposal/e5-cost-bounds/review/missing.md",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/proposal/unknown-slug/review/changes.md",
      "https://github.com/shrincsnet/review-shrincs-bip/tree/review-dossier/review/missing",
      // External links must not appear in broken results.
      "https://github.com/SHRINCS/libshrincs/blob/main/review/evidence.md",
      "https://github.com/shrincsnet/review-libshrincs/blob/main/review/evidence.md",
    ].join("\n");
    const result = validateMirrorLinks(md, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(result.ok).toBe(false);
    expect(result.broken).toHaveLength(6);
    expect(result.broken.map((b) => b.link.path)).toEqual([
      "review/changes.md",
      "review/evidence.md",
      "review/checks/counts.py",
      "review/missing.md",
      "review/changes.md",
      "review/missing",
    ]);
    expect(result.broken.every((b) => b.reason === "missing-target")).toBe(true);
  });

  it("strips anchors/query strings consistently across line-range and section fragments", () => {
    const base = "https://github.com/shrincsnet/review-shrincs-bip/blob/main/docs/guide.md";
    for (const suffix of ["", "#L10-L20", "#e5", "?plain=1", "?plain=1#L10-L20", "#L10-L20"]) {
      const result = validateMirrorLinks(`${base}${suffix}`, { mirrorRepo: MIRROR, targetExists: resolver });
      expect(result.ok).toBe(true);
      expect(result.links[0]?.path).toBe("docs/guide.md");
    }
  });

  it("fails closed for missing, false, throwing, or non-boolean resolvers", () => {
    const link = "https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md";
    expect(findBrokenMirrorLinks(link, { mirrorRepo: MIRROR })).toMatchObject([{ reason: "unverified" }]);
    expect(findBrokenMirrorLinks(link, { mirrorRepo: MIRROR, targetExists: () => false })).toMatchObject([
      { reason: "missing-target" },
    ]);
    expect(
      findBrokenMirrorLinks(link, {
        mirrorRepo: MIRROR,
        targetExists: () => {
          throw new Error("git ls-tree unavailable");
        },
      }),
    ).toMatchObject([{ reason: "unverified" }]);
    expect(
      findBrokenMirrorLinks(link, {
        mirrorRepo: MIRROR,
        targetExists: (() => "yes") as unknown as (target: { kind: "blob" | "tree"; ref: string; path: string }) => boolean,
      }),
    ).toMatchObject([{ reason: "missing-target" }]);
  });

  it("rejects malformed encoding, traversal paths, and blob links without a path without consulting the resolver", () => {
    const calls: string[] = [];
    const spyResolver = (target: { kind: "blob" | "tree"; ref: string; path: string }) => {
      calls.push(`${target.ref}:${target.path}`);
      return true;
    };
    const md = [
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/%E0%A4%A.md",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/../secret.md",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/./SHRINCS.md",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/a%5Cb.md",
      "https://github.com/shrincsnet/review-shrincs-bip/tree/main",
    ].join("\n");
    const result = validateMirrorLinks(md, { mirrorRepo: MIRROR, targetExists: spyResolver });
    expect(result.broken.map((b) => b.reason)).toEqual([
      "malformed-encoding",
      "invalid-path",
      "invalid-path",
      "invalid-path",
      "invalid-path",
    ]);
    expect(calls).toEqual(["main:"]);
  });

  it("is deterministic and reports duplicate dead links without mutating the input", () => {
    const dead = "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/changes.md#e5";
    const md = `${dead}\n${dead}`;
    const snapshot = md;
    const opts = { mirrorRepo: MIRROR, targetExists: resolver };
    const first = validateMirrorLinks(md, opts);
    const second = validateMirrorLinks(md, opts);
    expect(second).toEqual(first);
    expect(first.links).toHaveLength(2);
    expect(first.broken).toHaveLength(2);
    expect(md).toBe(snapshot);
  });

  it("supports Map trees and refs/heads ref normalization", () => {
    const mapResolver = createMirrorLinkTargetExists(
      new Map<string, readonly string[]>([
        ["refs/heads/main", ["SHRINCS.md", "docs/guide.md"]],
        ["refs/heads/proposal/e5-cost-bounds", ["review/changes.md"]],
      ]),
    );
    const result = validateMirrorLinks(
      [
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/heads/main/docs/guide.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/main/docs/guide.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/heads/proposal/e5-cost-bounds/review/changes.md",
      ].join("\n"),
      { mirrorRepo: MIRROR, targetExists: mapResolver },
    );
    expect(result.ok).toBe(true);
  });
});

describe("mirror ref namespaces and unavailable-link omission", () => {
  const MIRROR = "shrincsnet/review-shrincs-bip";

  it("does not alias refs/tags/<name> to a branch with the same name", () => {
    const branchOnly = createMirrorLinkTargetExists({ main: ["SHRINCS.md"] });
    const tagLink = "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/tags/main/SHRINCS.md";
    const branchLink = "https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md";
    const result = validateMirrorLinks(`${tagLink}\n${branchLink}`, {
      mirrorRepo: MIRROR,
      targetExists: branchOnly,
    });
    expect(result.broken).toHaveLength(1);
    expect(result.broken[0]?.link.ref).toBe("refs/tags/main");
    expect(result.broken[0]?.reason).toBe("missing-target");
    expect(validateMirrorLinks(branchLink, { mirrorRepo: MIRROR, targetExists: branchOnly }).ok).toBe(true);
  });

  it("keeps same-name branch and tag refs in separate trees", () => {
    const resolver = createMirrorLinkTargetExists({
      main: ["branch-file.md"],
      "refs/heads/main": ["branch-file.md"],
      "refs/tags/main": ["tag-file.md"],
      "refs/tags/v1": ["tag-file.md"],
      "refs/heads/proposal/e5": ["proposal-file.md"],
    });
    const ok = validateMirrorLinks(
      [
        "https://github.com/shrincsnet/review-shrincs-bip/blob/main/branch-file.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/heads/main/branch-file.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/tags/main/tag-file.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/tags/v1/tag-file.md",
        "https://github.com/shrincsnet/review-shrincs-bip/blob/refs/heads/proposal/e5/proposal-file.md",
      ].join("\n"),
      { mirrorRepo: MIRROR, targetExists: resolver },
    );
    expect(ok.ok).toBe(true);
    expect(
      validateMirrorLinks("https://github.com/shrincsnet/review-shrincs-bip/blob/refs/tags/main/branch-file.md", {
        mirrorRepo: MIRROR,
        targetExists: resolver,
      }).ok,
    ).toBe(false);
    expect(
      validateMirrorLinks("https://github.com/shrincsnet/review-shrincs-bip/blob/main/tag-file.md", {
        mirrorRepo: MIRROR,
        targetExists: resolver,
      }).ok,
    ).toBe(false);
  });

  it("omits unavailable markdown and bare links while preserving labels, valid links, and code spans", () => {
    const resolver = createMirrorLinkTargetExists({ main: ["SHRINCS.md"] });
    const md = [
      "See [good](https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md#L1) and [missing](https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md#e5).",
      "Bare https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/checks/counts.py trailing text.",
      "Keep `https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md` in code.",
      "```",
      "https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md",
      "```",
      "External https://github.com/SHRINCS/libshrincs/blob/main/review/evidence.md untouched.",
    ].join("\n");
    const res = omitUnavailableMirrorLinks(md, { mirrorRepo: MIRROR, targetExists: resolver });
    expect(res.omitted.map((b) => b.reason)).toEqual(["missing-target", "missing-target"]);
    expect(res.text).toContain("[good](https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md#L1)");
    expect(res.text).toContain("and missing.");
    expect(res.text).not.toContain("missing](https://");
    expect(res.text).not.toContain("review/checks/counts.py trailing");
    expect(res.text).toContain("trailing text.");
    expect(res.text).toContain("`https://github.com/shrincsnet/review-shrincs-bip/blob/main/review/evidence.md`");
    expect(res.text).toContain("https://github.com/SHRINCS/libshrincs/blob/main/review/evidence.md");
    expect(validateMirrorLinks(res.text, { mirrorRepo: MIRROR, targetExists: resolver }).ok).toBe(true);
    // Fenced code still holds the dead URL but is deliberately ignored by the validator.
    expect(res.text.split("```").length).toBe(3);
  });

  it("omits malformed, invalid, and unverified links fail-closed", () => {
    const md = [
      "[bad encoding](https://github.com/shrincsnet/review-shrincs-bip/blob/main/%E0%A4%A.md)",
      "[traversal](https://github.com/shrincsnet/review-shrincs-bip/blob/main/../secret.md)",
      "[unresolved](https://github.com/shrincsnet/review-shrincs-bip/blob/main/SHRINCS.md)",
    ].join("\n");
    const res = omitUnavailableMirrorLinks(md, { mirrorRepo: MIRROR });
    expect(res.omitted.map((b) => b.reason)).toEqual(["malformed-encoding", "invalid-path", "unverified"]);
    expect(res.text).not.toContain("https://github.com/");
    expect(res.text).toContain("bad encoding");
    expect(res.text).toContain("traversal");
    expect(res.text).toContain("unresolved");
  });
});
