// ADR 0027 and ADR 0036: the prod canary cannot remove the native context.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string) => stripComments(read(join(INFRA, p)));
const varDefault = (p: string, name: string) =>
  new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(p))?.[1]?.trim();

describe("hygiene verification of merge group CI (ADR 0036)", () => {
  const prod = code("envs/prod/main.tf");
  const broker = code("modules/github-app-broker/main.tf");

  it("defaults off and passes the prod switch to hygiene", () => {
    expect(varDefault("envs/prod/variables.tf", "verify_merge_group_ci")).toBe("false");
    expect(varDefault("modules/github-app-broker/variables.tf", "verify_merge_group_ci")).toBe("false");
    expect(code("envs/prod/launch.tfvars.example")).toMatch(/^verify_merge_group_ci\s*=\s*false\b/m);
    expect(prod).toMatch(/module "github_app_broker" \{[^}]*verify_merge_group_ci\s*=\s*var\.verify_merge_group_ci/);
    expect(broker).toMatch(/hygiene = \{\s*BROKER_FUNCTION_NAME[^\n]*\s+VERIFY_MERGE_GROUP_CI\s*=\s*tostring\(var\.verify_merge_group_ci\)/);
  });

  it("adds Actions and merge queue reads only to the enabled hygiene verifier", () => {
    expect(broker).toMatch(/hygiene\s+= \{ enabled = true,[^\n]*permissions = local\.hygiene_permissions \}/);
    expect(broker.match(/local\.hygiene_permissions\b/g)).toHaveLength(1);
    expect(broker.match(/\bactions\s*=\s*"/g)).toHaveLength(1);
    expect(broker).toMatch(/hygiene_permissions = merge\(\s*\{ contents = "read", checks = "write", issues = "write", pull_requests = "write", discussions = "write" \},\s*var\.verify_merge_group_ci \? \{ actions = "read", merge_queues = "read" \} : \{\},\s*var\.enable_hygiene_org_blocking \? \{ organization_user_blocking = "write" \} : \{\},\s*\)/);
    expect(varDefault("modules/github-app-broker/variables.tf", "enable_hygiene_org_blocking")).toBe("false");
  });

  it("rejects native check removal even during a targeted GitHub canary apply", () => {
    const guards = resources(prod, "terraform_data").find((r) => r.name === "guards")!.body;
    expect(guards).toMatch(/precondition \{\s*condition\s*=\s*var\.require_ci_merge_group\s+error_message/);
    expect(prod).toMatch(/module "github" \{[^}]*depends_on\s*=\s*\[terraform_data\.guards\]\s+require_ci_merge_group\s*=\s*true\s*\}/);
  });

  it("wires the optional checkpoint bucket and expires queue attempts separately from audit records", () => {
    const hygiene = code("lambdas/hygiene/main.ts");
    expect(hygiene).toMatch(/export const OPTIONAL_ENV\s*=\s*\[[^\]]*"QUEUE_CI_BUCKET"/);
    expect(broker).toMatch(/hygiene = \{\s*BROKER_FUNCTION_NAME[^\n]*\s+VERIFY_MERGE_GROUP_CI[^\n]*\s+QUEUE_CI_BUCKET\s*=\s*aws_s3_bucket\.audit\.id\b/);
    const lifecycle = resources(broker, "aws_s3_bucket_lifecycle_configuration").find(r => r.name === "audit")!.body;
    expect(lifecycle).toMatch(/bucket\s*=\s*aws_s3_bucket\.audit\.id\b/);
    expect(lifecycle).toMatch(/rule \{\s*id\s*=\s*"queue-ci-attempts"\s+status\s*=\s*"Enabled"\s+filter \{\s*prefix\s*=\s*"queue-ci\/"\s*\}\s+expiration \{\s*days\s*=\s*7\s*\}\s+noncurrent_version_expiration \{\s*noncurrent_days\s*=\s*1\s*\}/);
  });

  it("confines the enabled hygiene checkpoint grant to queue-ci objects", () => {
    const policy = resources(broker, "aws_iam_role_policy").find(r => r.name === "hygiene")!.body;
    expect(policy).toMatch(/var\.verify_merge_group_ci \? \[\s*\{ Sid = "QueueCiAttempts".*Action = \["s3:GetObject", "s3:PutObject"\], Resource = "\$\{aws_s3_bucket\.audit\.arn\}\/queue-ci\/\*"/);
    // Every other S3 grant is on the shared base-archive bucket (infra/lambdas/hygiene/shared-archives.ts and its
    // prebuilt base snapshots, base-snapshots.ts), not the audit bucket.
    const s3Statements = policy.split("\n").filter((l) => /"s3:/.test(l));
    const onAudit = s3Statements.filter((l) => l.includes("aws_s3_bucket.audit"));
    expect(onAudit.flatMap((l) => l.match(/"s3:[^"]+"/g) ?? [])).toEqual(['"s3:GetObject"', '"s3:PutObject"']);
    for (const l of s3Statements.filter((l) => !l.includes("aws_s3_bucket.audit"))) {
      expect(l).toMatch(/Resource = (?:"\$\{aws_s3_bucket\.base_archives\.arn\}\/(?:archives|base-snapshots)\/\*"|aws_s3_bucket\.base_archives\.arn) \}/);
    }
    expect(s3Statements).toHaveLength(4);
  });

  it("confines base snapshots to their prefix, expires them, and leaves hygiene unchanged while they are off", () => {
    const policy = resources(broker, "aws_iam_role_policy").find((r) => r.name === "hygiene")!.body;
    expect(policy).toMatch(/\{ Sid = "BaseSnapshots", Effect = "Allow", Action = \["s3:GetObject", "s3:PutObject"\], Resource = "\$\{aws_s3_bucket\.base_archives\.arn\}\/base-snapshots\/\*" \}/);
    const lifecycle = resources(broker, "aws_s3_bucket_lifecycle_configuration").find((r) => r.name === "base_archives")!.body;
    expect(lifecycle).toMatch(/rule \{\s*id\s*=\s*"base-snapshots-2d"\s+status\s*=\s*"Enabled"\s+filter \{\s*prefix\s*=\s*"base-snapshots\/"\s*\}\s+expiration \{\s*days\s*=\s*2\s*\}/);
    expect(varDefault("modules/github-app-broker/variables.tf", "hygiene_base_snapshot_mode")).toBe('"off"');
    expect(varDefault("modules/github-app-broker/variables.tf", "hygiene_base_snapshot_write")).toBe("false");
    // Each switch reaches the function only when it is not the default.
    expect(broker).toMatch(/var\.hygiene_base_snapshot_mode != "off" \? \{ HYGIENE_BASE_SNAPSHOT_MODE = var\.hygiene_base_snapshot_mode \} : \{\}/);
    expect(broker).toMatch(/var\.hygiene_base_snapshot_write \? \{ HYGIENE_BASE_SNAPSHOT_WRITE = "on" \} : \{\}/);
    expect(broker).toMatch(/var\.hygiene_base_snapshot_write_max_rss_mb != null \? \{ HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB = tostring\(var\.hygiene_base_snapshot_write_max_rss_mb\) \} : \{\}/);
    expect(varDefault("modules/github-app-broker/variables.tf", "hygiene_base_snapshot_write_max_rss_mb")).toBe("null");
    expect(broker).toMatch(/each\.key == "hygiene" \? local\.hygiene_snapshot_env : \{\}/);
    // The dedicated snapshot writer: hygiene may invoke itself, and nothing else new, only while writes are on.
    expect(policy).toMatch(/var\.hygiene_base_snapshot_write \? \[\{ Sid = "BaseSnapshotWriter", Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function\.fn\["hygiene"\]\.arn \}\] : \[\]/);
    expect(policy.match(/lambda:InvokeFunction/g)).toHaveLength(2);
    // Puts are single conditional PUTs, as for the archives: the bucket's NoOverwrite deny covers every key.
    expect(code("lambdas/hygiene/base-snapshots.ts")).toMatch(/putIfAbsentEffect\(bucket, key, body/);
  });

  it("sets hygiene's glibc allocator variables only when asked, and on no other function", () => {
    for (const v of ["hygiene_malloc_arena_max", "hygiene_malloc_trim_threshold_bytes"]) {
      expect(varDefault("modules/github-app-broker/variables.tf", v)).toBe("null");
      expect(varDefault("envs/prod/variables.tf", v)).toBe("null");
      expect(code("envs/prod/main.tf")).toMatch(new RegExp(`\\b${v}\\s*=\\s*var\\.${v}\\b`));
    }
    expect(broker).toMatch(/var\.hygiene_malloc_arena_max != null \? \{ MALLOC_ARENA_MAX = tostring\(var\.hygiene_malloc_arena_max\) \} : \{\}/);
    expect(broker).toMatch(/var\.hygiene_malloc_trim_threshold_bytes != null \? \{ MALLOC_TRIM_THRESHOLD_ = tostring\(var\.hygiene_malloc_trim_threshold_bytes\) \} : \{\}/);
    expect(broker).toMatch(/each\.key == "hygiene" \? local\.hygiene_malloc_env : \{\}/);
    expect(broker.match(/local\.hygiene_malloc_env/g)).toHaveLength(1);
  });

  it("never lets a shared base archive be replaced: every PutObject must carry If-None-Match", () => {
    const policy = resources(broker, "aws_s3_bucket_policy").find((r) => r.name === "base_archives")!.body;
    expect(policy).toMatch(/Sid\s*=\s*"NoOverwrite"\s+Effect\s*=\s*"Deny"\s+Principal\s*=\s*"\*"\s+Action\s*=\s*"s3:PutObject"\s+Resource\s*=\s*"\$\{aws_s3_bucket\.base_archives\.arn\}\/\*"\s+Condition\s*=\s*\{ Null = \{ "s3:if-none-match" = "true" \} \}/);
    const hygiene = resources(broker, "aws_iam_role_policy").find((r) => r.name === "hygiene")!.body;
    expect(hygiene).not.toMatch(/s3:DeleteObject|s3:AbortMultipartUpload/);
    expect(code("lambdas/hygiene/shared-archives.ts")).toMatch(/putIfAbsentEffect\(bucket, key, body/);
  });
});

describe("ci-merge-group as a required check (ADR 0027)", () => {
  const main = resources(code("modules/github/main.tf"), "github_repository_ruleset").find((r) => r.name === "main")!.body;
  it("defaults native enforcement on only in production", () => {
    expect(varDefault("modules/github/variables.tf", "require_ci_merge_group")).toBe("false");
    expect(varDefault("envs/prod/variables.tf", "require_ci_merge_group")).toBe("true");
  });
  it("keeps shrincs-gate unconditional and adds ci-merge-group only behind the variable", () => {
    expect(main).toMatch(/required_check\s*\{\s*context\s*=\s*var\.required_check\s*integration_id\s*=\s*var\.bot_app_id/);
    expect(main).toMatch(/dynamic\s+"required_check"\s*\{\s*for_each\s*=\s*var\.require_ci_merge_group\s*\?\s*\[1\]\s*:\s*\[\]/);
    expect(main).toMatch(/context\s*=\s*var\.ci_merge_group_check/);
    expect(varDefault("modules/github/variables.tf", "ci_merge_group_check")).toBe('"ci-merge-group"');
  });
  it("the required job exists on merge_group and is enabled in the prod example", () => {
    const ci = readFileSync(join(INFRA, "../.github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/\n  ci-merge-group:\n    if: github\.event_name == 'merge_group'/);
    expect(read(join(INFRA, "envs/prod/launch.tfvars.example"))).toMatch(/^require_ci_merge_group = true\b/m);
  });
});
