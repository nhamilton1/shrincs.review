import { signInternal } from "@shrincs/checker/internal-hmac";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { PR_RECONCILE, reconcilePrs } from "../src/pr-reconcile.ts";
import { AGENT, MIN, makeEnv } from "./helpers.ts";

describe("security hardening (api)", () => {
  const CAP = { capability: { tracks: ["cryptography", "engineering", "general"], tools: ["python"] } };

  it("SEC-API-H01: blocks hijacking foreign/closed/cross-lease PRs in linkSubmission, caps unverified submissions, and reconciles 404 orphan PRs", async () => {
    const env = makeEnv();
    const alice = await env.signIn(6101, "alice");
    const bob = await env.signIn(6102, "bob");
    await env.req("PUT", "/api/v1/me/profile", { token: alice, body: CAP });
    await env.req("PUT", "/api/v1/me/profile", { token: bob, body: CAP });

    // Alice claims TASK-000001 and opens PR #500
    const cAlice = await (await env.req("POST", "/api/v1/leases/claim", { token: alice, body: { agent: AGENT, task: "TASK-000001" } })).json() as any;
    const leaseAlice = cAlice.lease.id as string;
    await env.internal("/internal/events", { type: "pr.opened", pr: 500, author: 6101, lease: leaseAlice, checks: "passing" });

    // Bob claims TASK-000002 and attempts to link Alice's PR #500 -> rejected (pr-author-mismatch)
    const cBob = await (await env.req("POST", "/api/v1/leases/claim", { token: bob, body: { agent: AGENT, task: "TASK-000002" } })).json() as any;
    const leaseBob = cBob.lease.id as string;
    const hijack = await env.req("POST", `/api/v1/leases/${leaseBob}/submissions`, { token: bob, body: { pr: 500, claim: "c", evidence: "e" } });
    expect(hijack.status).toBe(403);
    expect(await hijack.json()).toMatchObject({ error: "not-eligible", reason: "pr-author-mismatch" });

    // Closed PR cannot be linked
    await env.internal("/internal/events", { type: "pr.opened", pr: 501, author: 6102, checks: "passing" });
    await env.internal("/internal/events", { type: "pr.closed", pr: 501 });
    const closedLink = await env.req("POST", `/api/v1/leases/${leaseBob}/submissions`, { token: bob, body: { pr: 501, claim: "c", evidence: "e" } });
    expect(closedLink.status).toBe(400);
    expect(await closedLink.json()).toMatchObject({ error: "invalid-input", reason: "pr-closed" });

    // Alice links PR #500 to her lease; she cannot reuse PR #500 on a second lease
    expect((await env.req("POST", `/api/v1/leases/${leaseAlice}/submissions`, { token: alice, body: { pr: 500, claim: "c", evidence: "e" } })).status).toBe(200);
    const cAlice2 = await (await env.req("POST", "/api/v1/leases/claim", { token: alice, body: { agent: AGENT, task: "unsolicited-finding" } })).json() as any;
    const reuse = await env.req("POST", `/api/v1/leases/${cAlice2.lease.id}/submissions`, {
      token: alice,
      body: { pr: 500, claim: "c", evidence: "e", finding_id: cAlice2.reserved_ids[0], closing: true },
    });
    expect(reuse.status).toBe(400);
    expect(await reuse.json()).toMatchObject({ error: "invalid-input", reason: "pr-linked-to-another-lease" });

    // Bob links a bogus non-existent PR #999111 -> pr-reconcile discovers 404 on GitHub after settleMs and releases the slot!
    expect((await env.req("POST", `/api/v1/leases/${leaseBob}/submissions`, { token: bob, body: { pr: 999111, claim: "c", evidence: "e", closing: true } })).status).toBe(200);
    expect((env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseBob) as { state: string }).state).toBe("fulfilled");
    env.clock.advance(PR_RECONCILE.settleMs + MIN);
    const recRes = await reconcilePrs(env.ctx, { pull: () => Effect.succeed(null) }, new Map(), undefined, () => {});
    expect(recRes.closed).toContain(999111);
    expect((env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseBob) as { state: string }).state).toBe("released");

    // Issue #36049: a real PR closed unmerged before pr.opened reached the API (e.g. gate auto-close for bad branch)
    // returns an unexpired fulfilled lease to active rather than penalizing it as no-progress.
    const cBob2 = await (await env.req("POST", "/api/v1/leases/claim", { token: bob, body: { agent: AGENT, task: "TASK-000002" } })).json() as any;
    const leaseBob2 = cBob2.lease.id as string;
    expect((await env.req("POST", `/api/v1/leases/${leaseBob2}/submissions`, { token: bob, body: { pr: 999222, claim: "c", evidence: "e", closing: true } })).status).toBe(200);
    env.clock.advance(PR_RECONCILE.settleMs + MIN);
    const recClosed = await reconcilePrs(env.ctx, { pull: () => Effect.succeed({ state: "closed", merged: false, merged_at: null }) }, new Map(), undefined, () => {});
    expect(recClosed.closed).toContain(999222);
    const leaseRow = env.ctx.db.prepare("SELECT state, release_reason, ended_at FROM leases WHERE id = ?").get(leaseBob2) as { state: string; release_reason: string | null; ended_at: string | null };
    expect(leaseRow).toEqual({ state: "active", release_reason: null, ended_at: null });
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 999222").get(leaseBob2) as { n: number }).n).toBe(0);

    // Issue #31493: a 404 orphan submission alongside a valid closing submission on the same lease is deleted
    // without releasing the fulfilled lease.
    await env.internal("/internal/events", { type: "pr.opened", pr: 999300, author: 6102, lease: leaseBob2, checks: "passing" });
    expect((await env.req("POST", `/api/v1/leases/${leaseBob2}/submissions`, { token: bob, body: { pr: 999300, closing: true } })).status).toBe(200);
    expect((await env.req("POST", `/api/v1/leases/${leaseBob2}/submissions`, { token: bob, body: { pr: 999301, closing: true } })).status).toBe(200);
    env.clock.advance(PR_RECONCILE.settleMs + MIN);
    const recMixed = await reconcilePrs(
      env.ctx,
      { pull: (pr) => Effect.succeed(pr === 999301 ? null : { state: "open", merged: false, merged_at: null }) },
      new Map(),
      undefined,
      () => {},
    );
    expect(recMixed.closed).toContain(999301);
    expect((env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(leaseBob2) as { state: string }).state).toBe("fulfilled");
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 999301").get(leaseBob2) as { n: number }).n).toBe(0);
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE lease = ? AND pr = 999300").get(leaseBob2) as { n: number }).n).toBe(1);
  });

  it("issue #36585: pullReader cap bypass refuses to backfill an open PR authored by a different user", async () => {
    const env = makeEnv({
      pullReader: {
        pull: () => Effect.succeed({ state: "open", merged: false, merged_at: null, author_id: 9999 }),
      },
    });
    const mallory = await env.signIn(6109, "mallory-cap");
    await env.req("PUT", "/api/v1/me/profile", { token: mallory, body: CAP });
    const at = env.clock.now().toISOString();
    for (let i = 1; i <= 8; i++) {
      const lid = `LSE-CAP-${i}`;
      env.ctx.db.prepare(`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at,
        expires_at, hard_deadline, state, last_checkpoint_at, ended_at)
        VALUES (?, 'TASK-000001', ?, 6109, 'area-review', '{}', ?, ?, ?, ?, 'fulfilled', ?, ?)`)
        .run(lid, i + 20, at, at, at, at, at, at);
      env.ctx.db.prepare(`INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
        VALUES (?, ?, ?, 'h', ?, 1, ?)`)
        .run(lid, 7000 + i, `https://github.com/shrincsnet/shrincs.review/pull/${7000 + i}`, at, at);
    }
    const c = await (await env.req("POST", "/api/v1/leases/claim", { token: mallory, body: { agent: AGENT, task: "TASK-000002" } })).json() as { lease: { id: string } };
    const res = await env.req("POST", `/api/v1/leases/${c.lease.id}/submissions`, { token: mallory, body: { pr: 7999, closing: true } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "limit-reached", reason: "unverified-submissions" });
    expect(env.ctx.db.prepare("SELECT 1 FROM prs WHERE pr = 7999").get()).toBeUndefined();
  });

  it("SEC-API-H02 & M03 & M06: suspending an account revokes active leases, invalidates /internal/leases/verify, blocks bug/prior-work reports, and returns clean 403 on /me", async () => {
    const env = makeEnv();
    const { cookie, csrf } = await env.browserSignIn(1, "maint");
    const mh = { cookie, origin: env.ctx.config.siteOrigin, "x-csrf-token": csrf };

    const mallory = await env.signIn(6201, "mallory");
    await env.req("PUT", "/api/v1/me/profile", { token: mallory, body: CAP });
    const claim = await (await env.req("POST", "/api/v1/leases/claim", { token: mallory, body: { agent: AGENT, task: "TASK-000001" } })).json() as any;
    const leaseId = claim.lease.id as string;

    // Suspend mallory via operator control
    const susp = await env.req("POST", "/api/v1/admin/control", { headers: mh, body: { action: "suspend", person: 6201, reason: "abuse" } });
    expect(susp.status).toBe(200);
    expect((await susp.json()) as any).toMatchObject({ revoked_leases: [leaseId] });

    // Lease is now revoked AND verifyLease reports valid: false
    const ts = String(Math.floor(env.clock.now().getTime() / 1000));
    const verifyPath = `/internal/leases/verify?lease=${leaseId}&holder=6201`;
    const verifyRes = await env.app.request(verifyPath, {
      method: "GET",
      headers: { ...signInternal(env.hmacKey, ts, "v-susp-1", "", { method: "GET", pathWithQuery: verifyPath }) },
    });
    expect(await verifyRes.json()).toMatchObject({ valid: false });

    // Even if a session row were active while people.suspended_reason is set, /me and /reports/prior-work reject with 401
    env.ctx.db.prepare("UPDATE sessions SET revoked_at = NULL WHERE person = 6201").run();
    const meRes = await env.req("GET", "/api/v1/me", { token: mallory });
    expect(meRes.status).toBe(401);

    const priorRes = await env.req("POST", "/api/v1/reports/prior-work", {
      token: mallory,
      body: { object: "FND-000001", url: "https://example.org/prior" },
    });
    expect(priorRes.status).toBe(401);
  });

  it("SEC-API-H04: rejects cross-endpoint replay when x-shrincs-signature-v2-256 is bound to another route or query", async () => {
    const env = makeEnv();
    const ts = String(Math.floor(env.clock.now().getTime() / 1000));
    const signedForPeople = signInternal(env.hmacKey, ts, "v2-bind-1", "", { method: "GET", pathWithQuery: "/internal/people" });

    // Valid on /internal/people:
    const okRes = await env.app.request("/internal/people", { method: "GET", headers: signedForPeople });
    expect(okRes.status).toBe(200);

    // Replayed onto /internal/leases/reassignable -> 401 bad-signature:
    const replayRes = await env.app.request("/internal/leases/reassignable", { method: "GET", headers: signedForPeople });
    expect(replayRes.status).toBe(401);

    // Stripping x-shrincs-signature-v2-256 cannot downgrade to v1 on /internal/* or /api/v1/leases?include_grace=1:
    const { "x-shrincs-signature-v2-256": _stripped, ...v1Only } = signedForPeople;
    const downgradeInternal = await env.app.request("/internal/leases/reassignable", { method: "GET", headers: v1Only });
    expect(downgradeInternal.status).toBe(401);
    expect(await downgradeInternal.json()).toMatchObject({ error: "unauthenticated", reason: "missing-signature-headers" });

    const replayGrace = await env.app.request("/api/v1/leases?include_grace=1", { method: "GET", headers: signedForPeople });
    expect(replayGrace.status).toBe(401);
    const downgradeGrace = await env.app.request("/api/v1/leases?include_grace=1", { method: "GET", headers: v1Only });
    expect(downgradeGrace.status).toBe(401);
    expect(await downgradeGrace.json()).toMatchObject({ error: "unauthenticated", reason: "missing-signature-headers" });

    // Properly v2-bound request to /api/v1/leases?include_grace=1 succeeds:
    const signedForGrace = signInternal(env.hmacKey, ts, "v2-bind-grace", "", { method: "GET", pathWithQuery: "/api/v1/leases?include_grace=1" });
    const okGrace = await env.app.request("/api/v1/leases?include_grace=1", { method: "GET", headers: signedForGrace });
    expect(okGrace.status).toBe(200);
  });

  it("SEC-BUG-01: neutralizes F4/F5 cross-repo backlinks and @mentions in bug report titles and adjacent-backtick body URLs", async () => {
    const { formatBody, issueTitle, validateBug } = await import("../src/bugreport.ts");
    const bug = validateBug({
      title: "Check bitcoin/bips#2407 and @alice and https://github.com/bitcoin/bips/pull/2407",
      component: "api",
      severity: "minor",
      steps: "Adjacent backtick `x`https://github.com/bitcoin/bips/pull/2407 and already-quoted `https://github.com/SHRINCS/shrincs-bip/issues/1`",
      expected: "Escaped \\` https://github.com/bitcoin/bips/pull/2407 ` and mismatched ` https://github.com/bitcoin/bips/pull/2407 ``",
      actual: "See `code`https://github.com/bitcoin/bitcoin/issues/123",
    });
    const title = issueTitle(bug);
    expect(title).not.toContain("bitcoin/bips#2407");
    expect(title).toContain("bitcoin/bips#\u200b2407");
    expect(title).toContain("@\u200balice");
    expect(title).not.toContain("https://github.com/bitcoin/bips");

    const body = formatBody(bug, {
      reported_at: "2026-12-15T00:00:00Z",
      protocol_version: "0.3.7",
      protocol_sha256: "a".repeat(64),
      release: "test",
      reporter: "bob",
      requests: [],
    }, []);
    expect(body).toContain("`x` `https://github.com/bitcoin/bips/pull/2407`");
    // Audit rows quoted under "Server record" can hold text the reporter wrote earlier (a profile update).
    const quoted = formatBody(bug, {
      reported_at: "2026-12-15T00:00:00Z", protocol_version: "0.3.7", protocol_sha256: "a".repeat(64), release: "test", reporter: "bob",
      requests: [{ id: "req-1", recorded: 'profile.update → {"languages":["@alice | x","https://github.com/bitcoin/bips/pull/2407"]} at 2026-12-15T00:00:00Z' }],
    }, []);
    const row = quoted.split("\n").find((l) => l.startsWith("| `req-1`"))!;
    expect(row).toContain("@\u200balice");
    expect(row).not.toMatch(/(^|[^`])https:\/\/github\.com\/bitcoin\/bips/);
    expect(row).toContain("\\|");
    expect(body).toContain("`https://github.com/SHRINCS/shrincs-bip/issues/1`");
    expect(body).toContain("`code` `https://github.com/bitcoin/bitcoin/issues/123`");
    expect(body).not.toContain("\\` https://github.com/bitcoin/bips/pull/2407 `");
    expect(body).not.toContain("mismatched ` https://github.com/bitcoin/bips/pull/2407 ``");
    expect(body).toContain("https://github.\u200bcom/bitcoin/bips/pull/2407");
  });

  it("SEC-R2-LEASE: a branch name cannot attach, release or squat another holder's lease or PR", async () => {
    const env = makeEnv();
    const alice = await env.signIn(7101, "alice");
    const bob = await env.signIn(7102, "bob");
    await env.req("PUT", "/api/v1/me/profile", { token: alice, body: CAP });
    await env.req("PUT", "/api/v1/me/profile", { token: bob, body: CAP });
    const leaseBob = ((await (await env.req("POST", "/api/v1/leases/claim", { token: bob, body: { agent: AGENT, task: "TASK-000001" } })).json()) as any).lease.id as string;
    const leaseAlice = ((await (await env.req("POST", "/api/v1/leases/claim", { token: alice, body: { agent: AGENT, task: "TASK-000002" } })).json()) as any).lease.id as string;
    const prLease = (pr: number) => (env.ctx.db.prepare("SELECT lease FROM prs WHERE pr = ?").get(pr) as { lease: string | null }).lease;
    const leaseState = (id: string) => (env.ctx.db.prepare("SELECT state FROM leases WHERE id = ?").get(id) as { state: string }).state;

    // Alice's fork PR on a branch naming Bob's lease: not recorded under it, and its stale close leaves it alone.
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 700, author: 7101, lease: leaseBob })).status).toBe(200);
    expect(prLease(700)).toBeNull();
    const closed = (await (await env.internal("/internal/events", { type: "pr.closed", pr: 700, reason: "stale", lease: leaseBob, lease_release: "time-exhausted" })).json()) as any;
    expect(closed.result.lease_release).toMatchObject({ released: false, reason: "lease-not-linked-to-pr" });
    expect(leaseState(leaseBob)).toBe("active");

    // "submitted" needs a PR behind it.
    const fake = await env.req("POST", `/api/v1/leases/${leaseBob}/release`, { token: bob, body: { reason: "submitted" } });
    expect(fake.status).toBe(400);
    expect(await fake.json()).toMatchObject({ error: "invalid-input", reason: "submitted-without-pr" });

    // Bob pre-links a PR number GitHub has not seen; once Alice opens it, Bob's link is void and Alice can link it.
    expect((await env.req("POST", `/api/v1/leases/${leaseBob}/submissions`, { token: bob, body: { pr: 701, claim: "c", evidence: "e", closing: false } })).status).toBe(200);
    expect((await env.internal("/internal/events", { type: "pr.opened", pr: 701, author: 7101, lease: leaseAlice })).status).toBe(200);
    expect(prLease(701)).toBe(leaseAlice);
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE pr = 701 AND lease = ?").get(leaseBob)).toEqual({ n: 0 });
    expect((await env.req("POST", `/api/v1/leases/${leaseAlice}/submissions`, { token: alice, body: { pr: 701, claim: "c", evidence: "e" } })).status).toBe(200);
    expect(leaseState(leaseAlice)).toBe("fulfilled");
  });

  it("SEC-API-M02, M05 & L02: blocks orchestrator tokens on contributor mutations, rejects MCP JSON-RPC batch arrays, and freezes lease agent identity", async () => {
    const env = makeEnv();
    const cred = (await (await env.internal("/internal/orchestrator/credential", { run_id: "orch-sec-test" })).json()) as any;
    const claimAsOrch = await env.req("POST", "/api/v1/leases/next", { token: cred.access_token, body: { agent: AGENT } });
    expect(claimAsOrch.status).toBe(403);
    expect(await claimAsOrch.json()).toMatchObject({ error: "not-eligible", reason: "contributor-role-required" });

    // MCP JSON-RPC batch array rejected with 400 -32600
    const mcpBatch = await env.app.request("/api/v1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]),
    });
    expect(mcpBatch.status).toBe(400);

    // Lease agent model stays immutable when guardrail disclosure sends a different model on /notes
    const u = await env.signIn(6301, "honest");
    await env.req("PUT", "/api/v1/me/profile", { token: u, body: CAP });
    const c = (await (await env.req("POST", "/api/v1/leases/claim", { token: u, body: { agent: AGENT, task: "TASK-000001" } })).json()) as any;
    const noteRes = await env.req("POST", `/api/v1/leases/${c.lease.id}/notes`, {
      token: u,
      body: {
        type: "progress",
        content: "Checking invariants",
        agent: { ...AGENT, model: "spoofed-other-family-model", guardrail_encountered: false },
      },
    });
    expect(noteRes.status).toBe(200);
    const storedAgent = JSON.parse((env.ctx.db.prepare("SELECT agent FROM leases WHERE id = ?").get(c.lease.id) as { agent: string }).agent);
    expect(storedAgent.model).toBe(AGENT.model);
    expect(storedAgent.guardrail_encountered).toBe(false);
  });
});
