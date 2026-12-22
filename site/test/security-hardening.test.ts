// Security hardening regressions for static site routes, client scripts, XSS sinks, and snapshot derivation.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  deriveFinding,
  loadPolicy,
  type FindingBundle,
  type FindingFrontMatter,
  type ReviewFrontMatter,
} from "@shrincs/checker";
import {
  assertSafeBaseline,
  assertSafeLabelSegment,
  assertSafeSegment,
  isSafeBaseline,
  isSafeLabelSegment,
  isSafeSegment,
} from "../src/lib/safe-path.ts";
import {
  echoReviewFromSnapshot,
  humanConfirmedFromSnapshot,
  notCountedFromSnapshot,
} from "../src/lib/snapshot-derive.ts";

const SITE_ROOT = join(__dirname, "..");
const SITE_SRC = join(SITE_ROOT, "src");
const PUBLIC_JS = join(SITE_ROOT, "public/js");
const REPO_ROOT = join(SITE_ROOT, "..");

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("SEC-39: safe path-segment and baseline allowlist helpers", () => {
  it("accepts valid IDs, audit ops, and slugs in isSafeSegment / assertSafeSegment", () => {
    for (const ok of [
      "FND-000001",
      "PIN-R4-bip",
      "QST-000012",
      "ASK-000007",
      "LEAD-auto-deadbeef",
      "NTC-2026-12-14-r4-libshrincs",
      "auth.device.start",
      "auto-review.confirm",
      "review.confirm-human",
      "u12345",
      "a",
    ]) {
      expect(isSafeSegment(ok), ok).toBe(true);
      expect(assertSafeSegment(ok, "test")).toBe(ok);
    }
  });

  it("rejects traversal, separators, percent encoding, leading dots, NUL, and spaces in isSafeSegment", () => {
    for (const bad of [
      "",
      ".",
      "..",
      "../index",
      "a/b",
      "a\\b",
      ".hidden",
      "foo..bar",
      "foo%2fbar",
      "foo%ZZ",
      "foo\0bar",
      "Moonshot AI",
      "-leading-dash",
      "_leading_underscore",
      "foo?bar",
      "foo#bar",
    ]) {
      expect(isSafeSegment(bad), JSON.stringify(bad)).toBe(false);
      expect(() => assertSafeSegment(bad, "test")).toThrow(/Unsafe path segment in test/);
    }
    expect(isSafeSegment(null)).toBe(false);
    expect(isSafeSegment(undefined)).toBe(false);
    expect(isSafeSegment(123)).toBe(false);
  });

  it("allows internal spaces for label facets (e.g. Moonshot AI, Zhipu AI) while blocking traversal and %", () => {
    for (const ok of ["Anthropic", "OpenAI", "xAI", "Moonshot AI", "Zhipu AI", "DeepSeek"]) {
      expect(isSafeLabelSegment(ok), ok).toBe(true);
      expect(assertSafeLabelSegment(ok, "liar")).toBe(ok);
    }
    for (const bad of [
      "",
      ".",
      "..",
      "../etc",
      "a/b",
      "a\\b",
      "Foo%20Bar",
      "Foo%ZZ",
      " Moonshot AI",
      "Moonshot AI ",
      "foo..bar",
      ".leading",
      "foo\0bar",
    ]) {
      expect(isSafeLabelSegment(bad), JSON.stringify(bad)).toBe(false);
      expect(() => assertSafeLabelSegment(bad, "liar")).toThrow(/Unsafe label path segment in liar/);
    }
  });

  it("validates baseline directory names strictly", () => {
    for (const ok of ["R0", "R1", "R4", "R4_next", "R4-rc1"]) {
      expect(isSafeBaseline(ok), ok).toBe(true);
      expect(assertSafeBaseline(ok, "baseline")).toBe(ok);
    }
    for (const bad of ["", ".", "..", "../secrets", "R4/..", "R4\\x", "R4.0", "R4 foo", "R4\0"]) {
      expect(isSafeBaseline(bad), JSON.stringify(bad)).toBe(false);
      expect(() => assertSafeBaseline(bad, "baseline")).toThrow(/Unsafe baseline identifier in baseline/);
    }
  });

  it("enforces assertSafeSegment across all dynamic routes and removes uncaught decodeURIComponent", () => {
    const guardedRoutes = [
      "pages/audit/[...slug].astro",
      "pages/node/[id].astro",
      "pages/findings/[id].astro",
      "pages/findings/[facet]/[value].astro",
      "pages/questions/[id].astro",
      "pages/leads/[id].astro",
      "pages/errata/[pin]/index.astro",
      "pages/errata/[pin].json.ts",
      "pages/errata/[pin].md.ts",
      "pages/notices/[id]/index.astro",
      "pages/atlas/topic/[slug]/index.astro",
    ];
    for (const rel of guardedRoutes) {
      const src = readFileSync(join(SITE_SRC, rel), "utf8");
      expect(src, rel).toContain("assertSafeSegment");
    }
    const facetPage = readFileSync(join(SITE_SRC, "pages/findings/[facet]/[value].astro"), "utf8");
    expect(facetPage).not.toContain("decodeURIComponent");
    expect(facetPage).toContain("assertSafeLabelSegment");
  });

  it("validates repo.baselineCurrent before join(CONTENT_ROOT, 'baseline', ...)", () => {
    for (const rel of [
      "pages/baseline/index.astro",
      "lib/errata-data.ts",
      "lib/agent-context.ts",
    ]) {
      const src = readFileSync(join(SITE_SRC, rel), "utf8");
      expect(src, rel).toContain("assertSafeBaseline");
      expect(src, rel).not.toContain('join(CONTENT_ROOT, "baseline", repo.baselineCurrent');
    }
  });
});

describe("Single set:html call site invariant", () => {
  it("allows set:html ONLY in site/src/components/Md.astro", () => {
    const offenders: string[] = [];
    for (const file of walkFiles(SITE_SRC)) {
      const text = readFileSync(file, "utf8");
      if (text.includes("set:html")) {
        offenders.push(relative(SITE_SRC, file).replace(/\\/g, "/"));
      }
    }
    expect(offenders).toEqual(["components/Md.astro"]);
  });

  it("renders FigSha256InBitcoin.astro and FigShapes.astro without set:html", () => {
    for (const f of ["FigSha256InBitcoin.astro", "FigShapes.astro"]) {
      const src = readFileSync(join(SITE_SRC, "components/shrincs", f), "utf8");
      expect(src, f).not.toContain("set:html");
    }
  });
});

describe("Mirror publication github_url validation in findings/[id].astro", () => {
  it("gates pub.github_url to https://github.com/shrincsnet/review-* and adds rel='ugc nofollow noopener'", () => {
    const src = readFileSync(join(SITE_SRC, "pages/findings/[id].astro"), "utf8");
    expect(src).toContain("isMirrorGithubUrl(pub.github_url)");
    expect(src).toContain("const MIRROR_GITHUB_URL_RE = /^https:\\/\\/github\\.com\\/shrincsnet\\/review-");
    expect(src).toContain('<a href={pub.github_url} rel="ugc nofollow noopener">');
  });
});

// ---- Minimal DOM harness for public JS tests --------------------------------------------------------------

interface TestEl {
  tagName: string;
  attributes: Map<string, string>;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  children: unknown[];
  hidden: boolean;
  disabled: boolean;
  value: string;
  textContent: string;
  className: string;
  href: string;
  rel: string;
  type: string;
  dateTime: string;
  replaceChildren: (...nodes: unknown[]) => void;
  append: (...nodes: unknown[]) => void;
  appendChild: (node: unknown) => unknown;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  removeAttribute: (name: string) => void;
  addEventListener: (name: string, fn: (ev: unknown) => void) => void;
  querySelector: (selector: string) => TestEl | null;
  querySelectorAll: (selector: string) => TestEl[];
}

function makeTestEl(tagName = "div", attrs: Record<string, string> = {}): TestEl {
  const el: TestEl = {
    tagName: tagName.toLowerCase(),
    attributes: new Map(Object.entries(attrs)),
    listeners: new Map(),
    children: [],
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    className: "",
    href: "",
    rel: "",
    type: "",
    dateTime: "",
    replaceChildren(...nodes) {
      el.children = nodes;
    },
    append(...nodes) {
      el.children.push(...nodes);
    },
    appendChild(node) {
      el.children.push(node);
      return node;
    },
    setAttribute(name, value) {
      el.attributes.set(name, value);
    },
    getAttribute(name) {
      return el.attributes.has(name) ? el.attributes.get(name)! : null;
    },
    removeAttribute(name) {
      el.attributes.delete(name);
    },
    addEventListener(name, fn) {
      const list = el.listeners.get(name) ?? [];
      list.push(fn);
      el.listeners.set(name, list);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return el;
}

function walkTestTree(node: unknown, out: TestEl[] = []): TestEl[] {
  if (!node || typeof node !== "object") return out;
  const el = node as TestEl;
  if (typeof el.tagName === "string") {
    out.push(el);
    for (const child of el.children ?? []) walkTestTree(child, out);
  }
  return out;
}

describe("board-explorer.js hardening (CSRF cookie, envelope unwrapping, CSS selector escaping)", () => {
  const boardLiveSrc = readFileSync(join(PUBLIC_JS, "board-live.js"), "utf8");
  const boardExplorerSrc = readFileSync(join(PUBLIC_JS, "board-explorer.js"), "utf8");

  function runBoardExplorer(opts: {
    cookie: string;
    protocol: string;
    mapAreas?: unknown[];
    searchTasks?: unknown[];
    standing?: Record<string, unknown>;
    cssEscape?: (s: string) => string;
  }) {
    const liveSandbox: Record<string, unknown> = {};
    runInNewContext(boardLiveSrc, { globalThis: liveSandbox });
    const queriedSelectors: string[] = [];
    const reserveCalls: Array<{ url: string; headers: Record<string, string> }> = [];

    const searchInput = makeTestEl("input");
    const listEl = makeTestEl("ul");
    const areaCountEl = makeTestEl("span");
    const areaMetaEl = makeTestEl("span");
    const elements = new Map<string, TestEl>([
      ["[data-pick-q]", searchInput],
      ["[data-pick-list]", listEl],
      ["[data-area-count='core-protocol']", areaCountEl],
      ["[data-area-meta='core-protocol']", areaMetaEl],
    ]);

    const root = makeTestEl("div", {
      "data-site-origin": "https://shrincs.review",
      "data-api-base": "/api/v1",
      "data-pick-snapshot-count": "10",
    });
    root.querySelector = (selector: string) => {
      queriedSelectors.push(selector);
      return elements.get(selector) ?? null;
    };

    const document = {
      hidden: false,
      cookie: opts.cookie,
      querySelector: (sel: string) => (sel === "[data-issue-explorer]" ? root : null),
      createElement: (tag: string) => makeTestEl(tag),
      createTextNode: (text: string) => ({ textContent: text }),
    };

    const windowObj = {
      location: {
        origin: `${opts.protocol}//shrincs.review`,
        protocol: opts.protocol,
        pathname: "/board/",
        search: "?task=TASK-000001",
        hash: "",
      },
      history: { replaceState() {} },
      ShrincsBoardLive: liveSandbox.ShrincsBoardLive,
    };

    const fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url.includes("/tasks/map")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            generated_at: "2026-12-17T12:00:00Z",
            totals: { available: 5 },
            caller_standing: opts.standing ?? { authenticated: true, login: "alice", tier: "T2", active_picked_leases: 0, max_picked_leases: 2, active_leases: 0, max_leases: 4 },
            areas: opts.mapAreas ?? [
              { id: "core-protocol", counts: { available: 5, leased: 0, reserved: 0 } },
            ],
          }),
        };
      }
      if (url.includes("/claimability")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            availability: "available",
            reservable_in_browser: true,
            caller_standing: opts.standing ?? { authenticated: true, login: "alice", tier: "T2", active_picked_leases: 0, max_picked_leases: 2, active_leases: 0, max_leases: 4 },
            preview: { excerpt: (opts.searchTasks?.[0] as { excerpt?: unknown } | undefined)?.excerpt },
          }),
        };
      }
      if (url.includes("/leases/reserve")) {
        reserveCalls.push({ url, headers: init?.headers ?? {} });
        return {
          ok: true,
          status: 200,
          json: async () => ({ reservation_id: "RSV-abcdef12", expires_at: "2026-12-17T12:03:00Z" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: (opts.searchTasks ?? []).length,
          offset: 0,
          tasks: opts.searchTasks ?? [
            { id: "TASK-000001", title: "Sample task", area: "core-protocol", kind: "finding", availability: "available" },
          ],
        }),
      };
    };

    const ctx: Record<string, unknown> = {
      document,
      window: windowObj,
      fetch,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => undefined,
      navigator: {},
    };
    if (opts.cssEscape) ctx.CSS = { escape: opts.cssEscape };

    runInNewContext(boardExplorerSrc, ctx);
    return { listEl, areaCountEl, queriedSelectors, reserveCalls };
  }

  const flush = () => new Promise((r) => setTimeout(r, 10));

  it("prefers __Host-shrincs_csrf over shrincs_csrf across all cookies and blocks http fallback on https", async () => {
    // 1. Both present, shrincs_csrf listed first: must send __Host-shrincs_csrf value.
    const a = runBoardExplorer({
      cookie: "shrincs_csrf=attacker_val; __Host-shrincs_csrf=real_host_token",
      protocol: "https:",
    });
    await flush();
    const reserveBtnA = walkTestTree(a.listEl).find((el) => el.tagName === "button" && el.textContent.includes("Reserve 3 min"));
    expect(reserveBtnA).toBeDefined();
    for (const fn of reserveBtnA!.listeners.get("click") ?? []) await fn({});
    await flush();
    expect(a.reserveCalls[0]?.headers["X-CSRF-Token"]).toBe("real_host_token");

    // 2. HTTPS with only shrincs_csrf (no __Host- cookie): must NOT render reserve button or use shrincs_csrf.
    const b = runBoardExplorer({
      cookie: "shrincs_csrf=subdomain_injected",
      protocol: "https:",
    });
    await flush();
    const reserveBtnB = walkTestTree(b.listEl).find((el) => el.tagName === "button" && el.textContent.includes("Reserve 3 min"));
    expect(reserveBtnB).toBeUndefined();

    // 3. HTTP local dev with shrincs_csrf: fallback works.
    const c = runBoardExplorer({
      cookie: "shrincs_csrf=dev_token",
      protocol: "http:",
    });
    await flush();
    const reserveBtnC = walkTestTree(c.listEl).find((el) => el.tagName === "button" && el.textContent.includes("Reserve 3 min"));
    expect(reserveBtnC).toBeDefined();
    for (const fn of reserveBtnC!.listeners.get("click") ?? []) await fn({});
    await flush();
    expect(c.reserveCalls[0]?.headers["X-CSRF-Token"]).toBe("dev_token");

    // 4. Malformed URI sequence in cookie does not throw URIError.
    const d = runBoardExplorer({
      cookie: "__Host-shrincs_csrf=%E0%A4%A; other=1",
      protocol: "https:",
    });
    await flush();
    const reserveBtnD = walkTestTree(d.listEl).find((el) => el.tagName === "button" && el.textContent.includes("Reserve 3 min"));
    expect(reserveBtnD).toBeUndefined();
  });

  it("unwraps valid envelopes, strips foreign markers, and fails closed on malformed envelopes", async () => {
    const boundary = "deadbeef01234567";
    const run = runBoardExplorer({
      cookie: "",
      protocol: "https:",
      searchTasks: [
        {
          id: "TASK-000001",
          title: {
            _untrusted: true,
            boundary,
            content: `<<<UNTRUSTED_${boundary}>>>\nHello <<<END_UNTRUSTED_99999999>>> world\n<<<END_UNTRUSTED_${boundary}>>>`,
          },
          excerpt: {
            _untrusted: true,
            boundary: "not-hex!",
            content: "<<<UNTRUSTED_not-hex!>>>\nSHOULD NOT LEAK\n<<<END_UNTRUSTED_not-hex!>>>",
          },
          area: "core-protocol",
          kind: "finding",
          availability: "available",
        },
        {
          id: "TASK-000002",
          title: {
            _untrusted: true,
            boundary,
            content: "MALFORMED WITHOUT ENVELOPE MARKERS",
          },
          area: "core-protocol",
          kind: "finding",
          availability: "available",
        },
      ],
    });
    await flush();
    const titles = walkTestTree(run.listEl)
      .filter((el) => el.className === "bd-pick-title")
      .map((el) => el.textContent);
    expect(titles).toEqual(["Hello [marker removed] world", ""]);
    const excerpts = walkTestTree(run.listEl)
      .filter((el) => el.className === "bd-pick-excerpt")
      .map((el) => el.textContent);
    expect(excerpts).toEqual([]);
  });

  it("ignores unknown/injected area IDs and escapes selectors via CSS.escape", async () => {
    const escapedCalls: string[] = [];
    const run = runBoardExplorer({
      cookie: "",
      protocol: "https:",
      cssEscape: (s: string) => {
        escapedCalls.push(s);
        return s.replace(/[^A-Za-z0-9_-]/g, "\\$&");
      },
      mapAreas: [
        { id: "core-protocol", counts: { available: 5, leased: 0, reserved: 0 } },
        { id: "'] , script, [x='", counts: { available: 1, leased: 0, reserved: 0 } },
        { id: "__proto__", counts: { available: 1, leased: 0, reserved: 0 } },
      ],
    });
    await flush();
    expect(run.areaCountEl.textContent).toBe("5 available");
    expect(escapedCalls).toEqual(["core-protocol"]);
    expect(run.queriedSelectors.some((s) => s.includes("script"))).toBe(false);
    expect(run.queriedSelectors.some((s) => s.includes("__proto__"))).toBe(false);
  });
});

describe("status-live.js makeSpan fallback", () => {
  const statusLiveSrc = readFileSync(join(PUBLIC_JS, "status-live.js"), "utf8");

  it("falls back cleanly to <span> on non-HTTPS pr_url without throwing ReferenceError", async () => {
    const failingBody = makeTestEl("div");
    const failingCard = makeTestEl("section");
    failingCard.querySelector = (sel: string) => (sel === "[data-card-body]" ? failingBody : null);

    const intakeBody = makeTestEl("div");
    const intakeCard = makeTestEl("section");
    intakeCard.querySelector = (sel: string) => (sel === "[data-card-body]" ? intakeBody : null);

    const root = makeTestEl("div", { "data-default-interval": "60000" });
    root.querySelector = (sel: string) => {
      if (sel === "[data-triage-card='failing-prs']") return failingCard;
      if (sel === "[data-triage-card='aging-intake']") return intakeCard;
      return null;
    };

    const document = {
      hidden: false,
      querySelector: (sel: string) => (sel === "[data-live-root]" ? root : null),
      querySelectorAll: () => [],
      addEventListener: () => undefined,
      createElement: (tag: string) => makeTestEl(tag),
      createElementNS: (_ns: string, tag: string) => makeTestEl(tag),
      createDocumentFragment: () => makeTestEl("fragment"),
    };

    const livePayload = {
      schema: "shrincs-live-status/1",
      generated_at: "2026-12-17T12:00:00Z",
      service: {
        mode: "normal",
        uptime_seconds: 100,
        release: "r1",
        protocol_version: "0.3.10",
        memory: { rss_mb: 50, heap_used_mb: 20 },
        content_sync: { latest_sha: "a".repeat(40), age_seconds: 5, last_outcome: "ok" },
        audit: { total_entries: 10 },
      },
      throughput: {
        windows: {
          "5m": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "15m": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "1h": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "24h": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
        },
        buckets_5m: [],
        budgets: {
          auto_review: { day_usd: 0, day_cap_usd: 100 },
          bug_reports_today: { new_issues: 0, new_issue_cap: 500 },
        },
      },
      queues: {
        tasks: { active_leases: 0, open_slots: 0, open_tasks: 0, kinds: [] },
        prs: { open_total: 1, open_failing: 1 },
        intake: { pending: 1 },
      },
      recent_events: [],
      stuck: {
        summary: { total_attention: 2, blocking_count: 1, categories_flagged: 2 },
        failing_prs: {
          count: 2,
          blocking_count: 1,
          items: [
            { pr: 101, pr_url: "javascript:alert(1)", author_login: "eve", failing_since: "2026-12-17T11:00:00Z", age_minutes: 60, blocks_leasing: true },
            { pr: 102, pr_url: "https://github.com/shrincsnet/shrincs.review/pull/102", author_login: "bob", failing_since: "2026-12-17T11:30:00Z", age_minutes: 30, blocks_leasing: false },
          ],
        },
        stale_leases: { count: 0, overdue_count: 0, items: [] },
        auto_review: { failed_count: 0, stalled_dispatched_count: 0, provisional_unconfirmed_count: 0, prover_unverified_count: 0, failed_jobs: [], awaiting_confirmation: [], awaiting_prover: [] },
        pending_questions: { count: 0, items: [] },
        aging_intake: {
          total_in_intake: 1,
          aging_count: 1,
          items: [
            { id: "FND-000101", pr: 101, pr_url: "http://insecure.example/pr/101", author_login: "eve", claimed_severity: "high", age_minutes: 45, pr_failing: true, title: "Test intake" },
          ],
        },
        open_reports: { count: 0, items: [] },
      },
    };

    const fetch = async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.includes("api-manifest") ? { generated_at: "2026-12-17T12:00:00Z", chain_ok: true } : livePayload),
    });

    runInNewContext(statusLiveSrc, {
      document,
      window: { addEventListener: () => undefined },
      fetch,
      AbortSignal,
      performance: { now: () => 10 },
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });

    await new Promise((r) => setTimeout(r, 15));

    const failingEls = walkTestTree(failingBody);
    const pr101Span = failingEls.find((el) => el.tagName === "span" && el.textContent === "PR #101");
    const pr101Link = failingEls.find((el) => el.tagName === "a" && el.textContent === "PR #101");
    expect(pr101Span).toBeDefined();
    expect(pr101Link).toBeUndefined();

    const pr102Link = failingEls.find((el) => el.tagName === "a" && el.textContent === "PR #102");
    expect(pr102Link?.href).toBe("https://github.com/shrincsnet/shrincs.review/pull/102");
    expect(pr102Link?.rel).toBe("noopener");

    const intakeEls = walkTestTree(intakeBody);
    const intakePrSpan = intakeEls.find((el) => el.tagName === "span" && el.textContent === "PR #101");
    expect(intakePrSpan).toBeDefined();
  });

  it("renders degraded component badges, write_overload counters, auto_review capped state, and tolerates null budgets", async () => {
    const kpiService = makeTestEl("div");
    const serviceTagHost = makeTestEl("span");
    kpiService.querySelector = (sel: string) => (sel === "[data-kpi-tag]" ? serviceTagHost : null);
    const serviceSub = makeTestEl("div");
    const syncSub = makeTestEl("div");
    const queuesHost = makeTestEl("div");
    const inlineTarget = makeTestEl("span");
    const inlineStrip = makeTestEl("div");
    inlineStrip.querySelector = (sel: string) => (sel === "[data-inline-live-text]" ? inlineTarget : null);

    const root = makeTestEl("div", { "data-default-interval": "60000" });
    root.querySelector = (sel: string) => {
      if (sel === "[data-kpi='service']") return kpiService;
      if (sel === "[data-live-service-sub]") return serviceSub;
      if (sel === "[data-live-sync-sub]") return syncSub;
      if (sel === "[data-live-queues]") return queuesHost;
      return null;
    };
    root.querySelectorAll = (sel: string) => {
      const hit = root.querySelector(sel);
      return hit ? [hit] : [];
    };

    const document = {
      hidden: false,
      querySelector: (sel: string) => {
        if (sel === "[data-live-root]") return root;
        if (sel === "[data-status-live-strip]") return inlineStrip;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => undefined,
      createElement: (tag: string) => makeTestEl(tag),
      createElementNS: (_ns: string, tag: string) => makeTestEl(tag),
      createDocumentFragment: () => makeTestEl("fragment"),
    };

    const livePayload = {
      schema: "shrincs-live-status/1",
      generated_at: "2026-12-17T12:00:00Z",
      service: {
        mode: "normal",
        components: [
          { name: "task-api", state: "degraded" },
          { name: "leasing", state: "degraded" },
        ],
        write_overload: {
          since: "2026-12-17T11:59:50Z",
          until: "2026-12-17T12:00:30Z",
          refusals_1m: 4,
          refusals_5m: 7,
          retry_after: 15,
          waiting: 3,
          saturated: true,
        },
        uptime_seconds: 120,
        release: "r2",
        protocol_version: "0.3.10",
        memory: { rss_mb: 50, heap_used_mb: 20 },
        content_sync: { latest_sha: "b".repeat(40), age_seconds: 5, last_outcome: "ok" },
        audit: { total_entries: 10 },
      },
      throughput: {
        windows: {
          "5m": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "15m": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "1h": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
          "24h": { prs_merged: 0, submissions: 0, leases_claimed: 0, leases_fulfilled: 0, leases_released: 0, leases_expired: 0, ledger_entries: 0, points_awarded: 0, webhook_deliveries: 0, auto_reviews_done: 0 },
        },
        buckets_5m: [],
        budgets: {
          auto_review: { day_usd: null, day_cap_usd: null, capped: "day-cap" },
          bug_reports_today: {},
        },
      },
      queues: {
        tasks: { active_leases: 0, open_slots: 0, open_tasks: 0, kinds: [] },
        prs: { open_total: 0, open_failing: 0 },
        intake: { pending: 0 },
        auto_review: { queued: 5, dispatched: 0, done: 10, failed: 0, max_in_flight: 20 },
      },
      recent_events: [],
      stuck: {
        summary: { total_attention: 0, blocking_count: 0, categories_flagged: 0 },
        failing_prs: { count: 0, blocking_count: 0, items: [] },
        stale_leases: { count: 0, overdue_count: 0, items: [] },
        auto_review: { failed_count: 0, stalled_dispatched_count: 0, provisional_unconfirmed_count: 0, prover_unverified_count: 0, failed_jobs: [], awaiting_confirmation: [], awaiting_prover: [] },
        pending_questions: { count: 0, items: [] },
        aging_intake: { total_in_intake: 0, aging_count: 0, items: [] },
        open_reports: { count: 0, items: [] },
      },
    };

    const fetch = async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.includes("api-manifest") ? { generated_at: "2026-12-17T12:00:00Z", chain_ok: true } : livePayload),
    });

    runInNewContext(statusLiveSrc, {
      document,
      window: { addEventListener: () => undefined },
      fetch,
      AbortSignal,
      performance: { now: () => 10 },
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });

    await new Promise((r) => setTimeout(r, 15));

    // Service KPI reflects degraded component even when mode === "normal".
    expect(kpiService.getAttribute("data-alert")).toBe("blocking");
    const serviceTag = walkTestTree(serviceTagHost).find((el) => el.className.includes("tag-bad"));
    expect(serviceTag).toBeDefined();
    expect(serviceTag?.children).toContain("degraded");
    expect(serviceSub.textContent).toContain("writes overloaded: 7 refusals/5m, retry 15s");

    // Inline strip reflects degraded component and write_overload.
    const inlineBadge = walkTestTree(inlineTarget).find((el) => el.className.includes("tag-bad"));
    expect(inlineBadge?.children).toContain("degraded");
    expect(inlineTarget.children.some((c) => typeof c === "string" && c.includes("writes overloaded"))).toBe(true);

    // Budget line tolerates null day_usd/day_cap_usd and displays capped reason.
    expect(syncSub.textContent).toContain("AI $?/$? (day-cap)");
    expect(syncSub.textContent).toContain("bugs 0/?");

    // Auto-review queue row appends capped reason.
    const queueCounts = walkTestTree(queuesHost).find((el) => el.className === "lv-kind-counts");
    expect(queueCounts?.textContent).toContain("capped (day-cap)");
  });
});

describe("snapshot-derive.ts: humanConfirmed, notCounted, echoReview wiring", () => {
  const policy = loadPolicy(REPO_ROOT);

  function makeHighFindingBundle(reviewCount = 3): FindingBundle {
    const finding: FindingFrontMatter = {
      id: "FND-000500",
      type: "finding",
      title: "High severity test finding",
      summary: "High severity test finding summary",
      agent: { tool: "claude-code", model: "claude-opus-5-5", autonomy: "supervised", operator_reviewed: true, protocol_version: "0.3.10" },
      created: "2026-12-10",
      updated: "2026-12-10",
      license: "MIT",
      authors: [1001],
      finding_type: "ambiguity",
      claim: "Claim text",
      targets: ["SPC-wots-c"],
      claimed_severity: "high",
      assumptions: [],
      evidence: "Evidence text",
      finder_confidence: 0.9,
      prior_art: "None",
      task: "TASK-000001",
      lease: "LSE-000001",
    };
    const reviews = Array.from({ length: reviewCount }, (_, i) => {
      const data: ReviewFrontMatter = {
        id: `REV-00000${i + 1}`,
        type: "review",
        title: `Review ${i + 1}`,
        summary: `Review ${i + 1} summary`,
        created: "2026-12-11",
        updated: "2026-12-11",
        license: "MIT",
        authors: [2001 + i],
        subject: "FND-000500",
        subject_blob_sha: "a".repeat(40),
        review_round: 1,
        lease: `LSE-00010${i + 1}`,
        verdict: "valid",
        severity_assessment: { level: "high", definition: "high" },
        reproduction: "reproduced",
        reviewer_confidence: 0.9,
        human_confirmed: i === 0,
        agent: { tool: "claude-code", model: "claude-opus-5-5", autonomy: "supervised", operator_reviewed: true, protocol_version: "0.3.10" },
      };
      return { path: `findings/FND-000500/reviews/${data.id}.md`, data, body: "Looks valid." };
    });
    return {
      dir: "findings/FND-000500",
      finding: { path: "findings/FND-000500/finding.md", data: finding, body: "Body." },
      reviews,
      decisions: [],
      evidence: [],
    };
  }

  it("falls back to undefined when optional fields are absent in legacy snapshots", () => {
    expect(humanConfirmedFromSnapshot({})).toBeUndefined();
    expect(notCountedFromSnapshot({})).toBeUndefined();
    expect(echoReviewFromSnapshot({})).toBeUndefined();
  });

  it("rejects unconfirmed front-matter human_confirmed: true when snapshot includes human_confirmations", () => {
    const bundle = makeHighFindingBundle(3);
    const people = (id: number) => ({ tier: "T3" as const, badge: id === 2001 });
    const now = new Date("2026-12-15T00:00:00Z");

    // Snapshot present but empty: forged front-matter human_confirmed: true MUST NOT meet badge quorum.
    // Without a confirmed badge holder the finding is not verified at high. It settles at the highest severity
    // whose quorum needs no badge, which is medium for these reviews.
    const unconfirmedOutcome = deriveFinding(bundle, {
      policy,
      people,
      now,
      humanConfirmed: humanConfirmedFromSnapshot({ human_confirmations: {} }),
    });
    expect(unconfirmedOutcome.verified_severity).not.toBe("high");
    expect(unconfirmedOutcome.verified_severity).toBe("medium");

    // Snapshot confirms REV-000001 by the wrong person: still not verified at high.
    const wrongPerson = deriveFinding(bundle, {
      policy,
      people,
      now,
      humanConfirmed: humanConfirmedFromSnapshot({ human_confirmations: { "REV-000001": 9999 } }),
    });
    expect(wrongPerson.verified_severity).not.toBe("high");

    // Snapshot confirms REV-000001 by reviewer 2001: badge quorum met!
    const confirmedMap = deriveFinding(bundle, {
      policy,
      people,
      now,
      humanConfirmed: humanConfirmedFromSnapshot({ human_confirmations: { "REV-000001": 2001 } }),
    });
    expect(confirmedMap.badge_met).toBe(true);
    expect(confirmedMap.state).toBe("accepted");

    // Array representation also supported.
    const confirmedArr = deriveFinding(bundle, {
      policy,
      people,
      now,
      humanConfirmed: humanConfirmedFromSnapshot({ human_confirmations: [{ review: "REV-000001", person: 2001 }] }),
    });
    expect(confirmedArr.badge_met).toBe(true);
    expect(confirmedArr.state).toBe("accepted");
  });

  it("wires notCounted and echoReview from snapshot maps and arrays", () => {
    const bundle = makeHighFindingBundle(3);
    const people = (id: number) => ({ tier: "T3" as const, badge: id === 2001 });
    const now = new Date("2026-12-15T00:00:00Z");

    const excluded = deriveFinding(bundle, {
      policy,
      people,
      now,
      humanConfirmed: humanConfirmedFromSnapshot({ human_confirmations: { "REV-000001": 2001 } }),
      notCounted: notCountedFromSnapshot({ not_counted: { "REV-000002": "linked-account" } }),
    });
    expect(excluded.reviews.find((r) => r.id === "REV-000002")).toMatchObject({ counted: false, reason: "linked-account" });
    expect(excluded.support).toBe(2);

    const echo = echoReviewFromSnapshot({ echo_reviews: ["REV-000003"] });
    expect(echo?.("REV-000003")).toBe(true);
    expect(echo?.("REV-000001")).toBe(false);
    expect(echo?.("__proto__")).toBe(false);

    const echoObj = echoReviewFromSnapshot({ echo_reviews: { "REV-000003": true, "REV-000001": false } });
    expect(echoObj?.("REV-000003")).toBe(true);
    expect(echoObj?.("REV-000001")).toBe(false);
  });

  it("wires snapshotHumanConfirmed, snapshotNotCounted, and snapshotEchoReview into deriveCtx in data.ts", () => {
    const dataSrc = readFileSync(join(SITE_SRC, "lib/data.ts"), "utf8");
    expect(dataSrc).toContain("humanConfirmedFromSnapshot");
    expect(dataSrc).toContain("notCountedFromSnapshot");
    expect(dataSrc).toContain("echoReviewFromSnapshot");
    expect(dataSrc).toContain("humanConfirmed: snapshotHumanConfirmed");
    expect(dataSrc).toContain("notCounted: snapshotNotCounted");
    expect(dataSrc).toContain("echoReview: snapshotEchoReview");
  });
});
