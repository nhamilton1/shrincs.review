import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { all } from "../src/db.ts";
import { loadRepo, type CommonFrontMatter, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { postLedger } from "../src/ops.ts";
import { importRepo } from "../src/tasks.ts";
import { REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const DIGEST = "DIG-core-protocol-0002";
const AUTHOR = 7201;
const R1 = 7202;
const R2 = 7203;
const ORIGINAL_AGENT = {
  tool: "claude-code", model: "claude-opus-5-5", autonomy: "autopilot", operator_reviewed: false, protocol_version: "0.3.9",
};
const REFRESHER_AGENT = {
  tool: "opencode", model: "glm-5.4", autonomy: "autopilot", operator_reviewed: false, protocol_version: "0.3.9",
};

type Row = { seq: number; person: number; centipoints: number; event: string; subject: string; agent: string | null; reverses: number | null };
const rows = (env: ReturnType<typeof makeEnv>) =>
  all<Row>(env.ctx.db, "SELECT seq, person, centipoints, event, subject, agent, reverses FROM ledger WHERE subject = ? ORDER BY seq", DIGEST);
const model = (r: Row) => (r.agent ? (JSON.parse(r.agent) as { model?: string }).model : null);

let revSeq = 720000;
function review(subject: string, reviewer: number): RecordFile<ReviewFrontMatter> {
  const id = `REV-${++revSeq}`;
  return {
    path: `reviews/${id}.md`,
    body: "",
    data: {
      id, type: "review", title: `Object review of ${subject}`, summary: "Fixture digest review.", authors: [reviewer],
      agent: ORIGINAL_AGENT, created: "2026-12-15", updated: "2026-12-15", license: "MIT",
      subject, subject_blob_sha: "a".repeat(40), review_round: 1, lease: "LSE-000200", verdict: "valid",
      reproduction: "not-applicable", reviewer_confidence: 0.9,
    } as unknown as ReviewFrontMatter,
  };
}

function digest(agent: Record<string, unknown> | null): RecordFile<CommonFrontMatter> {
  return {
    path: `web/digests/${DIGEST}.md`,
    body: "",
    data: {
      id: DIGEST, type: "web-digest", title: "Digest: fixture refresh", summary: "Fixture digest of null results.",
      authors: [AUTHOR], agent, created: "2026-12-15", updated: "2026-12-15", baseline: "R4", license: "MIT",
      stratum: "core-protocol", targets: ["COD-bip-impl-fxmss-pubkey-from-sig"], themes: ["fixture"],
      inputs_merkle_root: "a".repeat(64), records: [{ id: "GRV-000001", sha256: "b".repeat(64), state: "accepted" }],
    } as unknown as CommonFrontMatter,
  };
}

function withDigest(base: RepoContent, node: RecordFile<CommonFrontMatter> | null, reviews: RecordFile<ReviewFrontMatter>[]): RepoContent {
  return {
    ...base,
    nodes: node ? [...base.nodes, node] : base.nodes,
    reviews: [...base.reviews, ...reviews],
  };
}

describe("a settlement re-post after a digest refresh keeps the original agent (issue 47281)", () => {
  it("a digest's re-post keeps its first agent even after an incorrect re-post already exists", () => {
    const env = makeEnv({ root: CONTENT });
    const base = loadRepo(CONTENT);
    const reviews = [review(DIGEST, R1), review(DIGEST, R2)];

    importRepo(env.ctx, "r0", "system:import", withDigest(base, digest(ORIGINAL_AGENT), reviews));
    const initial = rows(env).filter((r) => r.person === AUTHOR && r.event === "web-digest-accepted");
    expect(initial).toHaveLength(1);
    const first = initial[0]!;
    expect(model(first)).toBe("claude-opus-5-5");

    // Taking the digest away copies the reversed row's agent (existing take-back semantics).
    importRepo(env.ctx, "r1", "system:import", withDigest(base, null, reviews));
    const afterRemoval = rows(env);
    const takeBack = afterRemoval.find((r) => r.reverses === first.seq)!;
    expect(takeBack.agent).toBe(first.agent);

    // An earlier buggy settlement already re-posted the refreshed agent (as seq 169391 did).
    postLedger(env.ctx, {
      person: AUTHOR, centipoints: first.centipoints, event: "web-digest-accepted", subject: DIGEST, agent: REFRESHER_AGENT,
    }, "system:settle", "historical-repost");
    const refreshed = withDigest(base, digest(REFRESHER_AGENT), reviews);
    const beforeRefreshImport = rows(env).at(-1)!.seq;
    importRepo(env.ctx, "r2", "system:import", refreshed);
    expect(rows(env).filter((r) => r.seq > beforeRefreshImport && r.event === "web-digest-accepted")).toEqual([]);

    // Another reversal and re-post must use the first row's agent, not the latest incorrect re-post or the refreshed record.
    importRepo(env.ctx, "r3", "system:import", withDigest(base, null, reviews));
    const beforeRepost = rows(env).at(-1)!.seq;
    importRepo(env.ctx, "r4", "system:import", refreshed);
    const reposted = rows(env).filter((r) => r.seq > beforeRepost && r.person === AUTHOR && r.event === "web-digest-accepted");
    expect(reposted).toHaveLength(1);
    expect(reposted[0]!.reverses).toBeNull();
    expect(model(reposted[0]!)).toBe("claude-opus-5-5");
    expect(model(reposted[0]!)).not.toBe("glm-5.4");
  });

  it("a null original agent stays null instead of falling back to the refreshed record's agent", () => {
    const env = makeEnv({ root: CONTENT });
    const base = loadRepo(CONTENT);
    const reviews = [review(DIGEST, R1), review(DIGEST, R2)];

    importRepo(env.ctx, "r0", "system:import", withDigest(base, digest(null), reviews));
    const initial = rows(env).find((r) => r.person === AUTHOR && r.event === "web-digest-accepted")!;
    expect(initial.agent).toBeNull();

    importRepo(env.ctx, "r1", "system:import", withDigest(base, null, reviews));
    const beforeRepost = rows(env).at(-1)!.seq;
    importRepo(env.ctx, "r2", "system:import", withDigest(base, digest(REFRESHER_AGENT), reviews));
    const reposted = rows(env).find((r) => r.seq > beforeRepost && r.person === AUTHOR && r.event === "web-digest-accepted")!;
    expect(reposted.reverses).toBeNull();
    expect(reposted.agent).toBeNull();
  });

  it("a null original agent's take-back stays null when a changed refresh reprices the digest while the refreshed record is present", () => {
    const env = makeEnv({ root: CONTENT });
    const base = loadRepo(CONTENT);
    const reviews = [review(DIGEST, R1), review(DIGEST, R2)];

    importRepo(env.ctx, "r0", "system:import", withDigest(base, digest(null), reviews));
    const initial = rows(env).find((r) => r.person === AUTHOR && r.event === "web-digest-accepted")!;
    expect(initial.agent).toBeNull();

    const repriced = structuredClone(env.ctx.policy);
    repriced.points.web_digest_accepted = Number(repriced.points.web_digest_accepted) + 100;
    env.ctx.policy = repriced;
    const before = rows(env).at(-1)!.seq;
    importRepo(env.ctx, "r1", "system:import", withDigest(base, digest(REFRESHER_AGENT), reviews));

    const takeBack = rows(env).find((r) => r.seq > before && r.reverses === initial.seq)!;
    expect(takeBack.event).toBe("reconcile-adjust");
    expect(takeBack.agent).toBeNull();
    const reposted = rows(env).find((r) => r.seq > takeBack.seq && r.person === AUTHOR && r.event === "web-digest-accepted")!;
    expect(reposted.reverses).toBeNull();
    expect(reposted.agent).toBeNull();
  });
});
