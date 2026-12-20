// Static policy tests for Two-VM BuildVM -> ChkVM proof verification separation (T-12, T-18).
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string): string => stripComments(read(join(INFRA, p)));
const RF = "modules/runner-fleet/main.tf";
const RF_VARS = "modules/runner-fleet/variables.tf";

const block = (path: string, type: string, name: string): string => {
  const b = resources(code(path), type).find((r) => r.name === name);
  if (!b) throw new Error(`missing ${type}.${name} in ${path}`);
  return b.body;
};

describe("Two-VM BuildVM -> ChkVM proof verification policy (T-12, T-18)", () => {
  it("defines distinct role=job build templates and role=checker verification templates for Lean and Rocq", () => {
    const vars = code(RF_VARS);
    expect(vars).toMatch(/"lean-build"\s*=\s*\{[^}]*role\s*=\s*"job"/);
    expect(vars).toMatch(/"rocq-build"\s*=\s*\{[^}]*role\s*=\s*"job"/);
    expect(vars).toMatch(/"lean-check"\s*=\s*\{[^}]*role\s*=\s*"checker"/);
    expect(vars).toMatch(/"rocq-check"\s*=\s*\{[^}]*role\s*=\s*"checker"/);
  });

  it("allows dispatcher to launch and terminate both job and checker VMs with shrincs:role tag enforcement", () => {
    const p = block(RF, "aws_iam_role_policy", "dispatcher");
    expect(p).toMatch(/"aws:RequestTag\/shrincs:role"\s*=\s*\["job",\s*"checker"\]/);
    expect(p).toMatch(/"ec2:ResourceTag\/shrincs:role"\s*=\s*\["job",\s*"checker"\]/);
  });

  it("grants result-collector minimal sqs:SendMessage on aws_sqs_queue.jobs.arn and passes JOBS_QUEUE_URL", () => {
    const p = block(RF, "aws_iam_role_policy", "collector");
    expect(p).toMatch(/Sid\s*=\s*"EnqueueCheckerJobs"[^}]*Action\s*=\s*"sqs:SendMessage"[^}]*Resource\s*=\s*aws_sqs_queue\.jobs\.arn/);
    const rf = code(RF);
    expect(rf).toMatch(/"result-collector"\s*=\s*\{[\s\S]*?JOBS_QUEUE_URL\s*=\s*aws_sqs_queue\.jobs\.url[\s\S]*?\}/);
  });

  it("keeps shrincs-runner-io without any SQS or EC2 rights so a compromised BuildVM cannot spoof ChkVM dispatch", () => {
    const p = block(RF, "aws_iam_role_policy", "runner_io");
    expect(p).not.toMatch(/sqs:|ec2:|lambda:|dynamodb:|secretsmanager:/i);
  });

  it("run-harness.sh enforces ChkVM isolation: lean-check avoids lake build, and rocq-check rejects PR-supplied .vo binaries before compiling fresh", () => {
    const harness = read(join(INFRA, "images/runner/agent/run-harness.sh"));
    const stripShellComments = (s: string) => s.replace(/^\s*#.*$/gm, "");
    const leanCheck = stripShellComments(/^\s*lean-check\)([\s\S]*?);;\n/m.exec(harness)?.[1] ?? "");
    expect(leanCheck).toContain("check-lean-axioms.py");
    expect(leanCheck).toContain("--run-lean");
    expect(leanCheck).not.toMatch(/\blake\s+build\b/);

    const rocqCheck = stripShellComments(/^\s*rocq-check\)([\s\S]*?);;\n/m.exec(harness)?.[1] ?? "");
    expect(rocqCheck).toContain("check-rocq-axioms.py");
    expect(rocqCheck).toContain("--run-rocq");
    // T-18: never load untrusted PR-supplied .vo/.vos/.vok/.vio binaries on ChkVM.
    expect(rocqCheck).toContain("*.vo");
  });
});
