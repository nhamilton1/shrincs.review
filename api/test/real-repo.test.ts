// Integration smoke against the REAL repository content (seed pack, protocol, governance).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { minisignVerifyKeyring, parseKeyring, protocolDate } from "@shrincs/checker";
import { setControl } from "../src/controls.ts";
import { all } from "../src/db.ts";
import { approverInvolvement } from "../src/internal.ts";
import { effectiveTier, isConflicted, limitsKey, publicPerson, refreshTier, requirePerson, type PersonRow } from "../src/people.ts";
import { AGENT, REAL_ROOT, makeEnv } from "./helpers.ts";

describe("task API on the real repo", () => {
  it("imports the Day-1 seed pack with ≥200 slots and publishes the protocol hash", async () => {
    const env = makeEnv({ root: REAL_ROOT });
    const t = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: { id: string; slots: number; kind: string }[] };
    const seed = t.tasks.filter((x) => /^TASK-\d{6}$/.test(x.id));
    expect(seed.length).toBeGreaterThanOrEqual(100);
    expect(seed.reduce((a, x) => a + x.slots, 0)).toBeGreaterThanOrEqual(200);
    const status = (await (await env.req("GET", "/api/v1/status")).json()) as { protocol: { version: string; sha256: string } };
    const sha = createHash("sha256").update(readFileSync(join(REAL_ROOT, "protocol", "protocol.txt"))).digest("hex");
    expect(status.protocol.sha256).toBe(sha);
    expect(status.protocol.version).toBe("0.3.6");
    // Released older versions stay reachable byte-for-byte (REQ-504).
    const old = (await (await env.req("GET", "/api/v1/protocol/0.1.0")).json()) as { version: string; sha256: string };
    expect(old.version).toBe("0.1.0");
    expect(old.sha256).toBe(createHash("sha256").update(readFileSync(join(REAL_ROOT, "protocol", "versions", "protocol-v0.1.0.txt"))).digest("hex"));
  });

  it("serves a minisign signature only when it verifies against the served bytes", async () => {
    const minisignPubkey = (JSON.parse(readFileSync(join(REAL_ROOT, "config", "project.json"), "utf8")) as { minisignPubkey: string }).minisignPubkey;
    const minisignKeys = parseKeyring(readFileSync(join(REAL_ROOT, "protocol", "signing-keys.json"), "utf8"));
    // This test exercises the real protocol bytes through the API, not repository import. Keep the normal
    // fixture startup and point protocol reads at the real repo so keyring checks don't re-import every task.
    function protocolEnv(config: Parameters<typeof makeEnv>[0] = {}) {
      const env = makeEnv(config);
      env.ctx.repoRoot = REAL_ROOT;
      return env;
    }

    // The current key alone does not verify 0.2.0 (ADR 0028: it was signed by the retired key).
    const curOnly = protocolEnv({ config: { minisignPubkey } });
    expect(((await (await curOnly.req("GET", "/api/v1/protocol/0.2.0")).json()) as { minisign_signature: string | null }).minisign_signature).toBeNull();
    const env = protocolEnv({ config: { minisignPubkey, minisignKeys } });

    const v2 = (await (await env.req("GET", "/api/v1/protocol/0.2.0")).json()) as { minisign_signature: string | null; minisign_key_id: string | null };
    expect(v2.minisign_signature).toBe(readFileSync(join(REAL_ROOT, "protocol", "versions", "protocol-v0.2.0.txt.minisig"), "utf8"));
    expect(v2.minisign_key_id).toBe("C1DA24EE77117EA2");
    const cur = (await (await env.req("GET", "/api/v1/protocol/latest")).json()) as { version: string; minisign_signature: string | null };
    const status = (await (await env.req("GET", "/api/v1/status")).json()) as { protocol: { minisign_signed: boolean; last_signed_version: string | null } };
    const curSig = join(REAL_ROOT, "protocol", "versions", `protocol-v${cur.version}.txt.minisig`);
    const curBytes = readFileSync(join(REAL_ROOT, "protocol", "protocol.txt"));
    const signed = existsSync(curSig) && minisignVerifyKeyring(curBytes, readFileSync(curSig, "utf8"), minisignKeys, protocolDate(curBytes.toString("utf8"))).ok;
    expect(cur.minisign_signature !== null).toBe(signed);
    expect(status.protocol.minisign_signed).toBe(signed);
    expect(status.protocol.last_signed_version).toBe(signed ? cur.version : "0.3.4");
    // Without a key nothing can be verified, so nothing is claimed.
    const nokey = protocolEnv();
    expect(((await (await nokey.req("GET", "/api/v1/protocol/0.2.0")).json()) as { minisign_signature: string | null }).minisign_signature).toBeNull();
    expect(((await (await nokey.req("GET", "/api/v1/status")).json()) as { protocol: { last_signed_version: string | null } }).protocol.last_signed_version).toBeNull();
  });

  it("a T1 newcomer gets a general-track seed task with an enveloped work packet", async () => {
    const env = makeEnv({ root: REAL_ROOT });
    const tok = await env.signIn(5001, "newcomer");
    setControl(env.ctx, "tier:5001", { tier: "T1" }, "test", "u1");
    refreshTier(env.ctx, 5001);
    await env.req("PUT", "/api/v1/me/profile", { token: tok, body: { capability: { tracks: ["general"], tools: [] } } });
    const r = await env.req("POST", "/api/v1/leases/next", { token: tok, body: { agent: AGENT } });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { lease: { id: string; task: string }; packet: Record<string, unknown> };
    expect(j.lease.task).toMatch(/^TASK-\d{6}$/);
    const hasEnvelope = JSON.stringify(j).includes("UNTRUSTED_");
    expect(hasEnvelope).toBe(true);
  });

  // Owner decision 2026-12-12 (ADR 0010 update): the roster in governance/maintainers.yaml has three members.
  it("the three roster maintainers get the maintainer role, rank T3 with the M limits, and count as maintainer approvers; an author is involved", async () => {
    const env = makeEnv({ root: REAL_ROOT });
    expect(env.ctx.governance.maintainers.map((m) => [m.id, m.login, m.granted_by])).toEqual([
      [6456095, "Rob1Ham", "owner (C20, initial roster)"], [3104223, "portlandhodl", "Rob1Ham"], [86306035, "nhamilton1", "Rob1Ham"],
    ]);
    for (const m of env.ctx.governance.maintainers) {
      expect(isConflicted(env.ctx, { id: m.id, login: m.login } as PersonRow), m.login).toBe(false); // criteria.md 3
      const s = await env.browserSignIn(m.id, m.login);
      const me = (await (await env.req("GET", "/api/v1/me", { headers: { cookie: s.cookie } })).json()) as Record<string, any>;
      expect(me, m.login).toMatchObject({ eligible: true, tier_source: "maintainer" });
      const p = requirePerson(env.ctx, m.id);
      expect(effectiveTier(env.ctx, p)).toBe("T3");
      expect(limitsKey(env.ctx, p)).toBe("M");
      expect(publicPerson(env.ctx, p).maintainer).toBe(true);
      expect(all<{ role: string }>(env.ctx.db, "SELECT role FROM sessions WHERE person = ?", m.id)).toEqual([{ role: "maintainer" }]);
    }
    // A PR by one maintainer: all three are reported as maintainers (what the gate's platform approval needs) and
    // only the author is involved as "author". "reviewed-author-twice-in-30d" depends on the review history in the
    // repo and is information only while the per-author cap is off (ADR 0032), so the other two stay uninvolved.
    const inv = approverInvolvement(env.ctx, { pr: 9001, author: 6456095, approvers: [6456095, 3104223, 86306035], co_authors: [] });
    expect(inv.approvers.map((a) => [a.user_id, a.maintainer, a.reasons.includes("author")])).toEqual([
      [6456095, true, true], [3104223, true, false], [86306035, true, false],
    ]);
    expect(inv.approvers.map((a) => a.involved)).toEqual([true, false, false]);
  });
});

describe("work packet templates", () => {
  it("every task kind's template file exists (REQ-574)", async () => {
    const { existsSync } = await import("node:fs");
    const { TASK_KINDS } = await import("@shrincs/checker");
    for (const k of TASK_KINDS) expect(existsSync(join(REAL_ROOT, "protocol", "templates", `${k}.md`)), k).toBe(true);
  });
});
