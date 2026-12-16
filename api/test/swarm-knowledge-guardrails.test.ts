import { describe, expect, it } from "vitest";
import {
  buildKnowledgeAtlas,
  buildLeaseKnowledgeContext,
  computeInputsMerkleRoot,
  isEnvelope,
  lintContent,
  loadPolicy,
  loadRepo,
  neutralizeForContext,
  recordContentSha256,
  streamChecksWhileLoading,
  validateContent,
  type CommonFrontMatter,
  type FindingBundle,
  type GraveyardFrontMatter,
  type Policy,
  type RepoContent,
  type WebDigestFrontMatter,
} from "@shrincs/checker";
import { all, openDb } from "../src/db.ts";
import { allAudit } from "../src/audit.ts";
import { defaultConfig, makeCtx } from "../src/context.ts";
import { callTool } from "../src/mcp/tools.ts";
import { DIGEST_FRESH, DIGEST_SUFFIX, replenishDigests } from "../src/replenish.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { importRepo, type TaskRow } from "../src/tasks.ts";
import { FIXTURE, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const AGENT_037 = {
  tool: "claude-code",
  model: "claude-opus-5-5",
  autonomy: "supervised" as const,
  operator_reviewed: true,
  protocol_version: "0.3.7",
  guardrail_encountered: false,
};

const AGENT_036 = {
  ...AGENT_037,
  protocol_version: "0.3.6",
};

describe("Guardrail-safe sanitization and conformance framing", () => {
  it("sanitizes offensive cyber-trigger terms while preserving capitalization", () => {
    const raw = "Vulnerability allows an attacker or adversary to exploit an attack vector, cause DoS, or steal funds.";
    const clean = neutralizeForContext(raw);
    expect(clean).not.toMatch(/\b(vulnerability|attacker|adversary|exploit|attack vector|DoS|steal funds)\b/i);
    expect(clean).toContain("Specification discrepancy");
    expect(clean).toContain("arbitrary-input caller");
    expect(clean).toContain("input condition");
    expect(clean).toContain("resource-bound");
    expect(clean).toContain("cause an unauthorized spend");
  });

  it("emits advisory flag (never hard error) for guardrail-trigger terms under shipped content-lint policy", () => {
    const shipped = loadPolicy(REAL_ROOT);
    const issues = lintContent("This vulnerability is exploitable via a crafted attack vector.", "findings/FND-099999/finding.md", shipped.contentLint);
    expect(issues.some((i) => i.rule === "content.guardrail-term" && i.level === "flag")).toBe(true);
    expect(issues.every((i) => i.level === "flag")).toBe(true);
  });

  it("projects sanitized summaries, assumptions, boundary_tested, 1-hop graph_nodes, and mcp_curl_example into lease knowledge_context", () => {
    const base = loadRepo(FIXTURE);
    const repo = structuredClone(base);
    repo.nodes.push({
      path: "graph/spec/SPC-state.md",
      data: {
        id: "SPC-state",
        type: "spec-section",
        title: "SHRINCS.md: State handling",
        summary: "Durable counter persistence rules.",
        authors: [7001],
        agent: AGENT_036,
        created: "2026-12-04",
        updated: "2026-12-04",
        license: "MIT",
        baseline: "R0",
        pins: [{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: repo.pins[0]!.data.paths["SHRINCS.md"], lines: "1-20" }],
        links: [{ type: "part-of", target: "PIN-R0-bip" }],
      } as unknown as CommonFrontMatter,
      body: "State section.",
    });
    // Inject offensive terms into an existing fixture finding & graveyard record on SPC-state
    const fnd = repo.findings[0]!;
    fnd.finding.data.targets = ["SPC-state"];
    fnd.finding.data.title = "Vulnerability where attacker exploits state rollback";
    fnd.finding.data.summary = "Attacker exploits vulnerability to cause DoS.";
    fnd.finding.data.assumptions = ["Adversary triggers host crash before fsync."];

    repo.graveyard.push({
      path: "graveyard/GRV-000701.md",
      data: {
        id: "GRV-000701",
        type: "graveyard",
        title: "Tested state counter under adversary replay",
        summary: "No exploitable vulnerability when fsync completes.",
        authors: [7001],
        agent: AGENT_036,
        created: "2026-12-11",
        updated: "2026-12-11",
        license: "MIT",
        kind: "null-result",
        subject: "SPC-state",
        reason_code: "claim-survived",
        what_was_tried: "Simulated attacker replay across 10 restarts",
        where_it_broke: "Monotonic counter rejected duplicate leaf",
      } as GraveyardFrontMatter,
      body: "Verified invariant.",
    });

    const atlas = buildKnowledgeAtlas(repo, { policy: POLICY });
    const kctx = buildLeaseKnowledgeContext(
      atlas,
      { taskId: "TASK-000001", targets: ["SPC-state"], pins: ["PIN-R0-bip"], siteOrigin: "https://shrincs.review" },
      "BND123",
    ) as {
      mcp_endpoint: string;
      mcp_curl_example: string;
      graph_nodes: { id: string; title: { content: string }; summary?: { content: string } }[];
      prior_breaks: { id: string; title: { content: string }; summary?: { content: string }; assumptions?: { content: string }[] }[];
      prior_holds: { id: string; title: { content: string }; summary?: { content: string }; boundary_tested?: { content: string } }[];
    };

    expect(kctx.mcp_endpoint).toBe("https://shrincs.review/api/v1/mcp");
    expect(kctx.mcp_curl_example).toContain("tools/call");
    expect(kctx.mcp_curl_example).toContain("context_pack");
    expect(kctx.graph_nodes.some((n) => n.id === "SPC-state")).toBe(true);

    const pb = kctx.prior_breaks.find((x) => x.id === fnd.finding.data.id)!;
    expect(pb).toBeDefined();
    expect(isEnvelope(pb.title)).toBe(true);
    expect(isEnvelope(pb.summary)).toBe(true);
    expect(pb.title.content).not.toMatch(/\b(vulnerability|attacker|exploits)\b/i);
    expect(pb.summary!.content).not.toMatch(/\b(vulnerability|attacker|exploits|DoS)\b/i);
    expect(pb.assumptions?.[0]?.content).not.toMatch(/\badversary\b/i);

    const ph = kctx.prior_holds.find((x) => x.id === "GRV-000701")!;
    expect(ph).toBeDefined();
    expect(isEnvelope(ph.summary)).toBe(true);
    expect(isEnvelope(ph.boundary_tested)).toBe(true);
    expect(ph.summary!.content).not.toMatch(/\b(exploitable|vulnerability)\b/i);
    expect(ph.boundary_tested!.content).not.toMatch(/\battacker\b/i);
  });
});

describe("Mandatory prior-work citation on populated targets (protocol >= 0.3.7)", () => {
  const PLAIN_BODY = [
    "## What the text says",
    "In SHRINCS.md lines 10 to 25, the signer increments the state counter in memory and writes the updated state buffer before returning a stateful signature.",
    "",
    "## The issue",
    "When two signing threads load the state buffer before either write completes, both threads read the same counter index and sign distinct messages under one leaf.",
    "",
    "## Does it matter",
    "Signing two distinct messages with the same one-time counter index reveals enough chain preimages for a third party to construct another valid signature.",
    "",
    "## What would fix it",
    "Acquire an exclusive file lock around the combined counter read, increment, and durable flush before computing any stateful signature.",
    "",
    "## Words I introduce",
    "None.",
    "",
    "## Detailed analysis",
    "Static inspection of the reference state handling path.",
  ].join("\n");

  function make037Finding(id: string, target: string, extra: Record<string, unknown> = {}, bodyExtra = ""): FindingBundle {
    const base = loadRepo(FIXTURE);
    const seed = structuredClone(base.findings[0]!);
    seed.dir = `findings/${id}`;
    seed.finding.path = `findings/${id}/finding.md`;
    seed.finding.data = {
      ...seed.finding.data,
      id,
      lease: `LSE-${id.slice(4)}`,
      created: "2026-12-15",
      updated: "2026-12-15",
      agent: AGENT_037 as never,
      targets: [target],
      links: [{ type: "about", target: "PIN-R0-bip" }],
      prior_art: "Checked specification text directly.",
      ...extra,
    };
    seed.finding.body = `${PLAIN_BODY}\n${bodyExtra}`;
    seed.reviews = [];
    seed.decisions = [];
    return seed;
  }

  it("requires 0.3.7 findings and graveyard records on populated targets to cite prior work, while exempting 0.3.6 and unpopulated targets", () => {
    const repo = loadRepo(FIXTURE);
    // SPC-state already has FND-000001 in FIXTURE (created 2026-12-08).
    const unlinked037 = make037Finding("FND-000500", "SPC-state");
    const repoBad = { ...repo, findings: [...repo.findings, unlinked037] };
    const badIssues = validateContent(repoBad, POLICY);
    expect(badIssues.some((i) => i.path === "findings/FND-000500/finding.md" && i.rule === "prior-work.citation-required" && i.level === "error")).toBe(true);

    // Streaming loader check produces the exact same error
    const stream = streamChecksWhileLoading(repoBad.pins.map((p) => p.data), POLICY);
    const repoStream = structuredClone(repoBad);
    for (const b of repoStream.findings) stream.onRecord(b.finding, "finding");
    for (const g of repoStream.graveyard) stream.onRecord(g, "graveyard");
    const streamIssues = validateContent(repoStream, POLICY, { prechecked: stream.results, pinIssuesByPath: stream.pinIssuesByPath });
    expect(streamIssues.some((i) => i.path === "findings/FND-000500/finding.md" && i.rule === "prior-work.citation-required")).toBe(true);

    // Citing FND-000001 in prior_art (or links) satisfies the requirement and keeps plain-writing clean
    const linked037 = make037Finding("FND-000500", "SPC-state", {
      prior_art: "Extends FND-000001 (single-process rollback) to concurrent multi-thread state loads before flush.",
      links: [{ type: "about", target: "PIN-R0-bip" }, { type: "refines", target: "FND-000001" }],
    });
    const repoGood = { ...repo, findings: [...repo.findings, linked037] };
    const goodIssues = validateContent(repoGood, POLICY);
    expect(goodIssues.filter((i) => i.path === "findings/FND-000500/finding.md" && i.level === "error")).toEqual([]);
    // Monotonicity: adding FND-000500 never triggers prior-work.citation-required on older FND-000001
    expect(goodIssues.filter((i) => i.path === "findings/FND-000001/finding.md" && i.rule === "prior-work.citation-required")).toEqual([]);

    // Pre-0.3.7 record on 2026-12-15 is grandfathered
    const legacy036 = make037Finding("FND-000501", "SPC-state", { agent: AGENT_036 });
    const repoLegacy = { ...repo, findings: [...repo.findings, legacy036] };
    expect(validateContent(repoLegacy, POLICY).some((i) => i.path === "findings/FND-000501/finding.md" && i.rule === "prior-work.citation-required")).toBe(false);

    // MCP validate_draft also catches missing prior-work citation before PR creation
    const env = makeEnv({ root: FIXTURE });
    const draftRaw = [
      "---",
      'id: "FND-000555"',
      'type: "finding"',
      'title: "Concurrent state reads reuse the same counter slot"',
      'summary: "Two threads read the same counter before flush."',
      "authors: [7001]",
      "agent:",
      '  tool: "claude-code"',
      '  model: "claude-opus-5-5"',
      '  autonomy: "supervised"',
      "  operator_reviewed: true",
      '  protocol_version: "0.3.7"',
      "  guardrail_encountered: false",
      'created: "2026-12-15"',
      'updated: "2026-12-15"',
      'license: "MIT"',
      'baseline: "R0"',
      'task: "TASK-000001"',
      'lease: "LSE-000099"',
      'finding_type: "sec"',
      'claimed_severity: "medium"',
      'severity_argument: "Matches medium row of policy/severity.yaml: concurrent misuse hazard."',
      'claim: "Concurrent calls read the same state counter."',
      'targets: ["SPC-state"]',
      'assumptions: ["Two threads share one state file."]',
      'evidence: "Static inspection of SHRINCS.md lines 10-25."',
      "finder_confidence: 0.9",
      'prior_art: "None checked."',
      "pins:",
      '  - pin: "PIN-R0-bip"',
      '    path: "SHRINCS.md"',
      `    blob: "${repo.pins[0]!.data.paths["SHRINCS.md"]}"`,
      '    lines: "1-10"',
      "links:",
      '  - type: "about"',
      '    target: "SPC-state"',
      "---",
      "",
      PLAIN_BODY,
    ].join("\n");

    const draftRes = JSON.parse(callTool(env.ctx, "validate_draft", { path: "findings/FND-000555/finding.md", content: draftRaw })) as {
      ok: boolean;
      issues: { rule: string; level: string }[];
    };
    expect(draftRes.ok).toBe(false);
    expect(draftRes.issues.some((i) => i.rule === "prior-work.citation-required" && i.level === "error")).toBe(true);
  });
});

describe("Closed-loop Knowledge Web digest synthesis tasks (replenishDigests)", () => {
  it("opens graph-curation digest tasks for unsynthesized shards, closes them when fresh, and replays from audit", () => {
    const pol = structuredClone(POLICY) as Policy;
    pol.strata = {
      ...pol.strata!,
      synthesis: {
        ...pol.strata!.synthesis,
        auto_dispatch_digests: true,
        min_records_per_digest: 2,
        target_records_per_digest: 10,
        max_open_digest_tasks: 3,
        digest_priority: 52,
      },
    };
    const env = makeEnv({ root: FIXTURE, policy: pol });
    const base = structuredClone(env.ctx.repo!) as RepoContent;
    base.nodes.push({
      path: "graph/spec/SPC-state.md",
      data: {
        id: "SPC-state",
        type: "spec-section",
        title: "SHRINCS.md: State handling",
        summary: "Durable counter persistence rules.",
        authors: [7001],
        agent: AGENT_036,
        created: "2026-12-04",
        updated: "2026-12-04",
        license: "MIT",
        baseline: "R0",
        pins: [{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: base.pins[0]!.data.paths["SHRINCS.md"], lines: "1-20" }],
        links: [{ type: "part-of", target: "PIN-R0-bip" }],
      } as unknown as CommonFrontMatter,
      body: "State section.",
    });
    base.graveyard.push({
      path: "graveyard/GRV-000801.md",
      data: {
        id: "GRV-000801",
        type: "graveyard",
        title: "Counter monotonic on single thread",
        summary: "Single-thread counter increments monotonically.",
        authors: [7001],
        agent: AGENT_036,
        created: "2026-12-10",
        updated: "2026-12-10",
        license: "MIT",
        kind: "null-result",
        subject: "SPC-state",
        reason_code: "claim-survived",
        what_was_tried: "Sequential signing loop",
        where_it_broke: "Held",
      } as GraveyardFrontMatter,
      body: "Held.",
    });
    importRepo(env.ctx, "imp-1", "system:import", base);

    const r1 = replenishDigests(env.ctx, "rep-dig-1");
    expect(r1.opened.length).toBeGreaterThanOrEqual(1);
    const openTasks = all<TaskRow>(env.ctx.db, `SELECT * FROM tasks WHERE subject LIKE '%${DIGEST_SUFFIX}' AND base_state = 'open'`);
    expect(openTasks.length).toBe(r1.opened.length);
    const digTask = openTasks.find((t) => t.subject === "DIG-core-protocol-0001#digest")!;
    expect(digTask).toBeDefined();
    expect(digTask.kind).toBe("graph-curation");
    expect(digTask.deliverable).toBe("web/digests/DIG-core-protocol-0001.md");
    expect(digTask.scope).toContain("## Confirmed discrepancies");
    expect(digTask.scope).toContain("## Verified invariants");

    // Author merges fresh DIG-core-protocol-0001.md using neutral headings -> validateContent passes & task closes as digest-fresh!
    const atlas = buildKnowledgeAtlas(base, { policy: pol, computeAllShas: true });
    const coreRecords = [...atlas.records.values()]
      .filter((r) => r.stratum === "core-protocol" && (r.kind === "finding" || r.kind === "graveyard"))
      .sort((a, b) => (a.targets[0] ?? "").localeCompare(b.targets[0] ?? "") || a.id.localeCompare(b.id));
    const inputs = coreRecords.map((r) => ({ id: r.id, sha256: r.sha256, state: r.state, ...(r.severity ? { severity: r.severity } : {}) }));
    const merkleRoot = computeInputsMerkleRoot(inputs);

    const digNode = {
      path: "web/digests/DIG-core-protocol-0001.md",
      data: {
        id: "DIG-core-protocol-0001",
        type: "web-digest",
        title: "State management conformance digest",
        summary: "Synthesizes state counter discrepancies and single-thread invariants.",
        authors: [7001],
        agent: AGENT_037,
        created: "2026-12-15",
        updated: "2026-12-15",
        license: "MIT",
        stratum: "core-protocol",
        targets: ["SPC-state"],
        themes: ["state-counter"],
        inputs_merkle_root: merkleRoot,
        records: inputs,
        links: [{ type: "about", target: "SPC-state" }],
      } as unknown as CommonFrontMatter & WebDigestFrontMatter,
      body: [
        "## Scope",
        "State counter persistence and concurrency checks.",
        "",
        "## Confirmed discrepancies",
        `- Rollback state reuse on un-synced restore [${coreRecords.find((r) => r.kind === "finding")!.id}].`,
        "",
        "## Verified invariants",
        "- Single-thread sequential signing preserves monotonic counter order [GRV-000801].",
        "",
        "## Unverified boundaries",
        "- Multi-process lock contention across NFS mounts.",
      ].join("\n"),
    };
    const repoWithDig: RepoContent = { ...base, nodes: [...base.nodes, digNode as never] };
    const webErrors = validateContent(repoWithDig, pol).filter((i) => i.path.startsWith("web/") && i.level === "error");
    expect(webErrors).toEqual([]);

    importRepo(env.ctx, "imp-2", "system:import", repoWithDig);
    const r2 = replenishDigests(env.ctx, "rep-dig-2");
    expect(r2.closed).toContain(digTask.id);
    const closedRow = all<{ base_state: string }>(env.ctx.db, "SELECT base_state FROM tasks WHERE id = ?", digTask.id)[0];
    expect(closedRow?.base_state).toBe("done");

    // Deterministic audit rebuild restores the synthesized digest task and its closed state
    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: FIXTURE, config: defaultConfig(), secrets: env.ctx.secrets, policy: env.ctx.policy, random: () => 0, repo: repoWithDig });
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    const rebuiltRow = all<{ id: string; subject: string; base_state: string }>(fresh.db, "SELECT id, subject, base_state FROM tasks WHERE id = ?", digTask.id)[0];
    expect(rebuiltRow).toEqual({ id: digTask.id, subject: "DIG-core-protocol-0001#digest", base_state: "done" });
    expect(DIGEST_FRESH).toBe("digest-fresh");
  });

  it("exposes finding_web via MCP with guardrail-sanitized envelopes and omits it from lease recommended_mcp_calls (#41579)", () => {
    const base = loadRepo(FIXTURE);
    const repo = structuredClone(base);
    repo.nodes.push({
      path: "graph/spec/SPC-state.md",
      data: {
        id: "SPC-state",
        type: "spec-section",
        title: "SHRINCS.md: State handling",
        summary: "Durable counter persistence rules.",
        authors: [7001],
        agent: AGENT_036,
        created: "2026-12-04",
        updated: "2026-12-04",
        license: "MIT",
        baseline: "R0",
        pins: [{ pin: "PIN-R0-bip", path: "SHRINCS.md", blob: repo.pins[0]!.data.paths["SHRINCS.md"], lines: "1-20" }],
        links: [{ type: "part-of", target: "PIN-R0-bip" }],
      } as unknown as CommonFrontMatter,
      body: "State section.",
    });
    const fnd = repo.findings[0]!;
    fnd.finding.data.targets = ["SPC-state"];
    fnd.finding.data.title = "Vulnerability where attacker exploits state rollback";
    fnd.finding.data.summary = "Attacker exploits vulnerability to steal funds.";
    fnd.decisions.push({
      path: `findings/${fnd.finding.data.id}/decisions/DEC-000901.md`,
      data: {
        id: "DEC-000901",
        type: "decision",
        title: "Accept finding",
        summary: "Accepted.",
        authors: [1],
        agent: AGENT_037,
        created: "2026-12-12",
        updated: "2026-12-12",
        license: "MIT",
        subject: fnd.finding.data.id,
        kind: "acceptance",
        outcome: "accepted",
        verified_severity: "high",
        reason: "Confirmed.",
      } as never,
      body: "Confirmed.",
    });

    const env = makeEnv({ root: FIXTURE });
    importRepo(env.ctx, "imp-fw", "system:import", repo);
    const raw = callTool(env.ctx, "finding_web", { target: "SPC-state" });
    const parsed = JSON.parse(raw) as {
      findings: { id: string; title: { content: string }; summary?: { content: string } }[];
    };
    expect(parsed.findings.length).toBeGreaterThanOrEqual(1);
    const f0 = parsed.findings[0]!;
    expect(isEnvelope(f0.title)).toBe(true);
    expect(f0.title.content).not.toMatch(/\b(vulnerability|attacker|exploit)\b/i);
    expect(f0.summary?.content ?? "").not.toMatch(/\bsteal funds\b/i);

    const atlas = buildKnowledgeAtlas(repo, { policy: POLICY });
    const kctx = buildLeaseKnowledgeContext(
      atlas,
      { taskId: "TASK-000001", targets: ["SPC-state"], pins: ["PIN-R0-bip"], siteOrigin: "https://shrincs.review" },
      "BND-FW",
    ) as { recommended_mcp_calls: { tool: string }[] };
    expect(kctx.recommended_mcp_calls.map((c) => c.tool)).not.toContain("finding_web");
  });
});
