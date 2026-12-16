// Work packet task record projection (#42309): expose tasks/<TASK-id>.md acceptance criteria, trusted when maintainer-authored.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { leaseRow, workPacket } from "../src/leases.ts";
import { AGENT, makeEnv } from "./helpers.ts";

const PROFILE = { capability: { tracks: ["cryptography", "engineering"], tools: ["python"] } };
const CRITERIA = [
  "# Lesson",
  "",
  "**Question:** Which average is pooled per byte?",
  "",
  "## Reader exercise",
  "",
  "Compare envelopes A and B.",
  "",
  "## Acceptance criteria",
  "",
  "1. Show both rankings from the same four entries.",
  "2. Find the first added copy that changes the pooled ranking.",
].join("\n");

function withTaskBody(env: ReturnType<typeof makeEnv>, id: string, body: string) {
  env.ctx.repo = {
    ...env.ctx.repo!,
    tasks: env.ctx.repo!.tasks.map((t) => (t.data.id === id ? { ...t, body } : t)),
  };
}

async function claimPacket(env: ReturnType<typeof makeEnv>, id: number, login: string, task: string) {
  const token = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token, body: PROFILE })).status).toBe(200);
  const claimed = await env.req("POST", "/api/v1/leases/claim", { token, body: { agent: AGENT, task } });
  expect(claimed.status).toBe(200);
  const lease = ((await claimed.json()) as { lease: { id: string } }).lease;
  return workPacket(env.ctx, leaseRow(env.ctx, lease.id)!) as {
    boundary: string;
    task: {
      record_path?: string;
      record_url?: string;
      record_trusted?: boolean;
      record_sha256?: string;
      record_text?: unknown;
    };
  };
}

describe("work packet task record (#42309)", () => {
  it("envelopes contributor-written task record text and keeps its link and hash", async () => {
    const env = makeEnv();
    withTaskBody(env, "TASK-000001", CRITERIA);
    const packet = await claimPacket(env, 9_870_201, "record-untrusted", "TASK-000001");
    expect(packet.task.record_path).toBe("tasks/TASK-000001.md");
    expect(packet.task.record_url).toBe("https://github.com/shrincsnet/shrincs.review/blob/main/tasks/TASK-000001.md");
    expect(packet.task.record_trusted).toBe(false);
    expect(packet.task.record_sha256).toBe(createHash("sha256").update(CRITERIA).digest("hex"));
    expect(packet.task.record_text).toMatchObject({
      _untrusted: true,
      boundary: packet.boundary,
      object_id: "TASK-000001",
      author_id: 1,
    });
    const content = (packet.task.record_text as { content: string }).content;
    expect(content).toContain("**Question:** Which average is pooled per byte?");
    expect(content).toContain("## Reader exercise");
    expect(content).toContain("## Acceptance criteria");
    expect(content).toContain("1. Show both rankings from the same four entries.");
    expect(content).toContain("2. Find the first added copy that changes the pooled ranking.");
  });

  it("returns maintainer-authored task record text raw and omits records for tasks without a task file", async () => {
    const env = makeEnv();
    withTaskBody(env, "TASK-000002", CRITERIA);
    const trusted = await claimPacket(env, 9_870_202, "record-trusted", "TASK-000002");
    expect(trusted.task).toMatchObject({
      record_path: "tasks/TASK-000002.md",
      record_trusted: true,
      record_text: CRITERIA,
      record_sha256: createHash("sha256").update(CRITERIA).digest("hex"),
    });

    env.ctx.repo = { ...env.ctx.repo!, tasks: env.ctx.repo!.tasks.filter((t) => t.data.id !== "TASK-000002") };
    const lease = env.ctx.db.prepare("SELECT id FROM leases WHERE task = 'TASK-000002'").get() as { id: string };
    const missing = workPacket(env.ctx, leaseRow(env.ctx, lease.id)!) as { task: Record<string, unknown> };
    expect(missing.task.record_path).toBeUndefined();
    expect(missing.task.record_text).toBeUndefined();
  });
});
