// ADR 0030: operator-only admin controls. The HTTP control routes are off by default (404 route-not-found); the
// operator CLI (`hostctl control` / `hostctl controls`, installed as shrincs-admin) calls the same functions.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/context.ts";
import { all } from "../src/db.ts";
import { listControls, operatorControl } from "../src/ops.ts";
import { parseControlArgs, runControl, runControls } from "../../infra/host/src/hostctl.ts";
import { REAL_ROOT, makeEnv } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "opctl-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("HTTP admin control routes (ADR 0030)", () => {
  it("are off by default: the normal 404 route-not-found, even without auth", async () => {
    const env = makeEnv({ config: defaultConfig() });
    for (const [m, p] of [["POST", "/api/v1/admin/control"], ["GET", "/api/v1/admin/controls"]] as const) {
      const r = await env.req(m, p, m === "POST" ? { body: { action: "pause", reason: "test pause" } } : {});
      expect(r.status, p).toBe(404);
      expect(await r.json()).toEqual({ error: "invalid-input", reason: "not-found: route" });
    }
  });
  it("other admin routes stay as they were", async () => {
    const env = makeEnv({ config: { adminHttpControls: false } });
    expect((await env.req("POST", "/api/v1/admin/leases/LSE-1/revoke", { body: { reason: "x" } })).status).not.toBe(404);
  });
});

describe("operator path", () => {
  it("runs the same validation and writes an operator_audit row with the operator actor and reason", async () => {
    const env = makeEnv({ config: { adminHttpControls: false } });
    expect(operatorControl(env.ctx, "operator:ssm", { action: "pause", scope: "global", reason: "emergency pause" }, "r1")).toEqual({ action: "pause", scope: "global" });
    expect(((await (await env.req("GET", "/api/v1/status")).json()) as { pauses: { scope: string }[] }).pauses.map((p) => p.scope)).toContain("global");
    const pub = all<{ actor: string; op: string; reason: string }>(env.ctx.db, "SELECT actor, op, reason FROM audit WHERE op = 'control.pause'");
    expect(pub).toEqual([{ actor: "operator:ssm", op: "control.pause", reason: "emergency pause" }]);
    // Same validation as HTTP: bad scope, missing reason, unknown action, retired tier-override.
    for (const b of [{ action: "pause", scope: "everything", reason: "bad scope" }, { action: "pause" }, { action: "nuke", reason: "nope nope" }, { action: "tier-override", person: 4, tier: "T2", reason: "known" }]) {
      expect(() => operatorControl(env.ctx, "operator:ssm", b, "r2")).toThrow();
    }
    expect(operatorControl(env.ctx, "operator:ssm", { action: "resume", scope: "global", reason: "all clear" }, "r3")).toEqual({ action: "resume", scope: "global" });
    const rows = (listControls(env.ctx).operator_audit as { actor: string; op: string; reason: string | null; data: { outcome: string } }[]);
    expect(rows.map((r) => [r.actor, r.op, r.data.outcome])).toEqual([
      ["operator:ssm", "operator.control.pause", "ok"],
      ["operator:ssm", "operator.control.pause", "refused"],
      ["operator:ssm", "operator.control.pause", "refused"],
      ["operator:ssm", "operator.control.nuke", "refused"],
      ["operator:ssm", "operator.control.tier-override", "refused"],
      ["operator:ssm", "operator.control.resume", "ok"],
    ]);
    expect(rows[0]!.reason).toBe("emergency pause");
  });
  it("refuses a malformed actor, and verify-fixed needs a maintainer on the operator path", () => {
    const env = makeEnv();
    expect(() => operatorControl(env.ctx, "u1", { action: "mode", mode: "normal", reason: "xyz" }, "r")).toThrow(/actor/);
    expect(() => operatorControl(env.ctx, "operator:ssm", { action: "verify-fixed", finding: "FND-000001", reason: "fixed upstream" }, "r")).toThrow();
  });
  it("parses CLI arguments into the HTTP body", () => {
    expect(parseControlArgs(["pause", "--reason", "rescoping", "scope=kind:area-review"])).toEqual({ actor: "operator:ssm", body: { action: "pause", reason: "rescoping", scope: "kind:area-review" } });
    expect(parseControlArgs(["cap", "--reason", "load", "scope=tier:T1", "leases=1", "--operator", "oncall"])).toEqual({ actor: "operator:oncall", body: { action: "cap", reason: "load", scope: "tier:T1", leases: 1 } });
    expect(parseControlArgs(["--body", '{"action":"flag-cluster","members":[1,2]}', "--reason", "same ip"]).body).toEqual({ action: "flag-cluster", members: [1, 2], reason: "same ip" });
    expect(() => parseControlArgs(["pause", "extra"])).toThrow(/unexpected/);
    expect(() => parseControlArgs(["pause", "--operator", "Bad Name"])).toThrow();
  });
  it("hostctl control / controls work against the host database", () => {
    const dbPath = join(tmp, "api.sqlite");
    const env = makeEnv({ dbPath });
    env.ctx.db.close();
    const hostEnv = { CONTENT_ROOT: REAL_ROOT, DB_PATH: dbPath };
    expect(runControl(hostEnv, ["mode", "--reason", "incident 7", "mode=degraded-no-leases"])).toEqual({ action: "mode", mode: "degraded-no-leases" });
    const listing = runControls(hostEnv) as { controls: { scope: string; by: string }[]; operator_audit: { actor: string }[] };
    expect(listing.controls).toContainEqual(expect.objectContaining({ scope: "mode", by: "operator:ssm" }));
    expect(listing.operator_audit.map((r) => r.actor)).toEqual(["operator:ssm"]);
  });
});
