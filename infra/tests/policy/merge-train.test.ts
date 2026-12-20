// Merge-train host (ADR 5098) as static checks over the HCL and the host files: dry run by default, live only with the
// train App, a private host with no ingress and no secret, and a checker with no network.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string): string => stripComments(read(join(INFRA, p)));
const MT = "modules/merge-train/main.tf";
const GAB = "modules/github-app-broker/main.tf";
const ROOT = "envs/prod/main.tf";
const HOST = "train-host";
const variable = (path: string, name: string): string => {
  const m = new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\}`).exec(code(path));
  if (!m) throw new Error(`missing variable ${name} in ${path}`);
  return m[0];
};
const moduleBody = (name: string): string => {
  const m = new RegExp(`module\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\}`).exec(code(ROOT));
  if (!m) throw new Error(`missing module ${name}`);
  return m[0];
};
const iamDoc = (path: string, name: string): string => {
  const m = new RegExp(`data "aws_iam_policy_document" "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(code(path));
  if (!m) throw new Error(`missing policy document ${name}`);
  return m[1] ?? "";
};

describe("merge-train switches and mode", () => {
  it("is off by default and dry-run by default, in the root and in the module", () => {
    expect(variable("envs/prod/variables.tf", "enable_merge_train")).toMatch(/default\s*=\s*false/);
    const m = variable("envs/prod/variables.tf", "merge_train_mode");
    expect(m).toMatch(/default\s*=\s*"dry-run"/);
    expect(m).toMatch(/contains\(\["dry-run", "live"\], var\.merge_train_mode\)/);
    expect(variable("modules/merge-train/variables.tf", "mode")).toMatch(/contains\(\["dry-run", "live"\], var\.mode\)/);
    expect(variable("modules/github-app-broker/variables.tf", "merge_train_mode")).toMatch(/default\s*=\s*"dry-run"/);
  });

  it("needs the train App in both modes: the root refuses the switch without train_app_id and train_installation_id", () => {
    expect(code(ROOT)).toMatch(/condition\s+= !var\.enable_merge_train \|\| \(var\.merge_train_app == "train" \? \(var\.train_app_id != "" && var\.train_installation_id != ""\) : \(var\.queue_app_id != "" && var\.queue_installation_id != ""\)\)/);
  });

  it("broker-train: only with the switch, caller is the host role, read-only unless live", () => {
    const g = code(GAB);
    expect(g).toMatch(/\n\s+train = \{ enabled = var\.enable_merge_train, app = local\.train_app, caller = var\.callers\.train, mode = "installation-token", permissions = local\.train_permissions \}/);
    expect(g).toMatch(/train_read\s+= var\.merge_train_app == "queue" \? \{ contents = "read", pull_requests = "read" \} : \{ contents = "read", pull_requests = "read", checks = "read", merge_queues = "read" \}/);
    expect(g).toMatch(/train_permissions = var\.merge_train_mode == "live" \? merge\(local\.train_read, \{ contents = "write", pull_requests = "write" \}\) : local\.train_read/);
    // Never more than contents and pull_requests write: no workflows, administration, checks or actions write.
    const scope = /train_permissions = [^\n]*/.exec(g)?.[0] ?? "";
    expect(scope).not.toMatch(/workflows|administration|actions|checks = "write"|issues|discussions/);
    // Its own App, or the queue App by the owner's choice; never the bot App (the gate's limit).
    expect(g).toMatch(/train_app\s+= var\.merge_train_app == "queue" \? "queue" : "train"\n/);
    expect(variable("envs/prod/variables.tf", "merge_train_app")).toMatch(/default\s*=\s*"train"/);
    expect(moduleBody("github_app_broker")).toMatch(/\n\s+train\s+= one\(module\.merge_train\[\*\]\.role_arn\)/);
    expect(moduleBody("github_app_broker")).toMatch(/\n\s+merge_train_mode\s+= var\.merge_train_mode\n/);
  });

  it("the train App's KMS key exists only with the switch and the App, and only its brokers may sign", () => {
    const g = code(GAB);
    expect(g).toMatch(/train_keyed = var\.enable_merge_train && var\.merge_train_app == "train"\n/);
    expect(g).toMatch(/concat\(\["bot", "orchestrator", "queue", "train"\], keys\(var\.reader_apps\)\)/);
  });

  it("the merge-queue hand-over is off by default and needs the train enabled and live", () => {
    expect(variable("envs/prod/variables.tf", "merge_train_handoff")).toMatch(/default\s*=\s*false/);
    expect(code(ROOT)).toMatch(/condition\s+= !var\.merge_train_handoff \|\| \(var\.enable_merge_train && var\.merge_train_mode == "live"\)/);
    expect(code(GAB)).toMatch(/HAND_OFF_RECORDS_TO_TRAIN = tostring\(var\.merge_train_handoff\)/);
    expect(code(GAB)).toMatch(/DIRECT_MERGE_RECORDS\s+= "false"/);
  });

  it("webhook-ingest's train route is disabled while the train is off", () => {
    expect(code(GAB)).toMatch(/TRAIN_QUEUE_URL\s+= var\.train_events_queue_url == null \? "disabled" : var\.train_events_queue_url/);
    expect(moduleBody("github_app_broker")).toMatch(/train_events_queue_url\s+= one\(module\.merge_train\[\*\]\.events_queue_url\)/);
  });

  it("the egress proxy gets a train source only with the switch (null leaves squid.conf unchanged)", () => {
    expect(moduleBody("egress_proxy")).toMatch(/train_client_cidr\s+= var\.enable_merge_train \? module\.network\.train_subnet_cidr : null/);
    expect(code("modules/egress-proxy/main.tf")).toMatch(/var\.train_client_cidr == null \? \{\} : \{/);
    expect(variable("modules/egress-proxy/variables.tf", "train_client_cidr")).toMatch(/default\s*=\s*null/);
  });
});

describe("merge-train host: private, no ingress, no secret", () => {
  const inst = resources(code(MT), "aws_instance").find((b) => b.name === "train")?.body ?? "";

  it("is an m9g.large in the private train subnet with no public IP and no key pair", () => {
    expect(variable("modules/merge-train/variables.tf", "instance_type")).toMatch(/default\s*=\s*"m9g\.large"/);
    expect(inst).toMatch(/associate_public_ip_address\s*=\s*false/);
    expect(inst).not.toMatch(/key_name/);
    expect(moduleBody("merge_train")).toMatch(/subnet_id\s+= module\.network\.train_subnet_id/);
    const subnet = resources(code("modules/network/main.tf"), "aws_subnet").find((b) => b.name === "train")?.body ?? "";
    expect(subnet).toMatch(/map_public_ip_on_launch\s*=\s*false/);
    // The train route table holds only local and the gateway endpoints.
    expect(resources(code("modules/network/main.tf"), "aws_route").map((r) => r.body).join("\n")).not.toMatch(/aws_route_table\.train/);
  });

  it("has no ingress rule and its egress is the proxy, the S3 and DynamoDB endpoints and the resolver only", () => {
    expect(resources(code(MT), "aws_vpc_security_group_ingress_rule|aws_security_group_rule")).toEqual([]);
    const egress = resources(code(MT), "aws_vpc_security_group_egress_rule");
    expect(egress.map((r) => r.name).sort()).toEqual(["train_dns", "train_to_dynamodb", "train_to_proxy", "train_to_s3"]);
    for (const r of egress) expect(r.body, r.name).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
  });

  it("its role has no EC2, KMS, IAM or Secrets Manager rights and invokes broker-train and hygiene only", () => {
    const doc = iamDoc(MT, "train");
    expect(doc).not.toMatch(/"(ec2|kms|iam|secretsmanager|sts):/);
    const invokes = [...doc.matchAll(/lambda:InvokeFunction"\]\s*\n\s*resources\s*=\s*\[([^\]]*)\]/g)].map((m) => m[1]);
    expect(invokes).toEqual(["local.broker_arn", "local.hygiene_arn"]);
    expect(moduleBody("merge_train")).toMatch(/hygiene_function_name = "\$\{var\.name_prefix\}-train-verdict"/);
    const perm = resources(code(GAB), "aws_lambda_permission").find((r) => r.name === "hygiene_train_verdict")?.body ?? "";
    expect(perm).toMatch(/count\s+= var\.enable_merge_train \? 1 : 0/);
    expect(perm).toMatch(/function_name\s+= aws_lambda_function\.train_verdict\[0\]\.function_name/);
    expect(perm).toMatch(/principal\s+= var\.callers\.train/);
    const tvFn = resources(code(GAB), "aws_lambda_function").find((r) => r.name === "train_verdict")?.body ?? "";
    expect(tvFn).toMatch(/TRAIN_VERDICT_ONLY\s+= "true"/);
    expect(tvFn).toMatch(/BROKER_FUNCTION_NAME\s+= aws_lambda_function\.broker\["train-verdict"\]\.function_name/);
    expect(code(MT)).toMatch(/broker_arn\s+= "arn:aws:lambda:\$\{var\.region\}:\$\{local\.account_id\}:function:\$\{var\.broker_function_name\}"/);
    expect(moduleBody("merge_train")).toMatch(/broker_function_name\s+= local\.brokers\["train"\]/);
  });

  it("writes its public status only under data/api/merge-train/ of the site bucket", () => {
    const doc = iamDoc(MT, "train");
    expect(doc).toMatch(/sid\s+= "StatusDocuments"\s+actions\s+= \["s3:PutObject"\]\s+resources = \["arn:aws:s3:::\$\{var\.site_bucket_name\}\/data\/api\/merge-train\/\*\.json"\]/);
    expect([...doc.matchAll(/"s3:[A-Za-z]+"/g)].map((m) => m[0]).sort()).toEqual(['"s3:GetObject"', '"s3:PutObject"']);
  });

  it("writes no secret into its user data", () => {
    const env = /train_env = join\("", \[for k, v in \{([\s\S]*?)\}/.exec(code(MT))?.[1] ?? "";
    expect(env).toMatch(/TRAIN_MODE\s+= var\.mode/);
    expect(env).not.toMatch(/TOKEN|SECRET|PRIVATE|PASSWORD|KEY\s*=/);
  });

  it("refuses to boot without a release", () => {
    expect(inst).toMatch(/can\(regex\("\^\[0-9a-f\]\{64\}\$", var\.release_sha256\)\)/);
  });
});

describe("merge-train checker isolation (train-host)", () => {
  const checker = read(join(INFRA, HOST, "systemd/shrincs-train-checker.service"));
  const daemon = read(join(INFRA, HOST, "systemd/shrincs-merge-train.service"));
  const nft = read(join(INFRA, HOST, "train.nft"));
  const install = read(join(INFRA, HOST, "install.sh"));

  it("the checker runs as shrincs-validate with no network, no IMDS and no mirror", () => {
    expect(checker).toMatch(/^User=shrincs-validate$/m);
    expect(checker).toMatch(/^IPAddressDeny=any$/m);
    expect(checker).toMatch(/^IPAddressAllow=localhost$/m);
    expect(checker).toMatch(/^InaccessiblePaths=[^\n]*\/var\/lib\/shrincs-train\/mirror\.git/m);
    expect(checker).toMatch(/^InaccessiblePaths=[^\n]*\/etc\/shrincs/m);
    expect(checker).toMatch(/^PrivateNetwork=yes$/m);
    expect(checker).toMatch(/^ReadOnlyPaths=[^\n]*\/var\/lib\/shrincs-train\/work\b/m);
    expect(checker).not.toMatch(/^ReadWritePaths=[^\n]*\/var\/lib\/shrincs-train\/work\b/m);
    expect(checker).toMatch(/^Environment=SHRINCS_VITEST_CACHE_DIR=\/var\/lib\/shrincs-validate\/vitest-cache$/m);
    expect(checker).toMatch(/^Group=shrincs-work$/m);
    expect(checker).toMatch(/^SupplementaryGroups=shrincs-work$/m);
    expect(checker).toMatch(/^Requires=shrincs-train-firewall\.service$/m);
    expect(checker).not.toMatch(/EnvironmentFile/);
  });

  it("train.nft rejects every packet (including loopback) of the checker user", () => {
    expect(nft).toMatch(/meta skuid "shrincs-validate" counter reject/);
    expect(nft).not.toMatch(/oifname != "lo"/);
  });

  it("the daemon runs unprivileged with the usual hardening", () => {
    expect(daemon).toMatch(/^User=shrincs-train$/m);
    for (const k of ["NoNewPrivileges=yes", "ProtectSystem=strict", "CapabilityBoundingSet=", "PrivateTmp=yes"]) expect(daemon).toMatch(new RegExp(`^${k}$`, "m"));
  });

  it("install.sh refuses secrets in train.env, never starts the checker without the firewall, and prunes old releases and stale worktrees", () => {
    expect(install).toMatch(/\(TOKEN\|SECRET\|PRIVATE_KEY\|PASSWORD\)/);
    expect(install).toMatch(/systemctl restart shrincs-train-firewall\.service \|\| die/);
    expect(install).toMatch(/must not be in group \$TRAIN_USER/);
    expect(install).toContain("pruning old release");
    expect(install).toContain("CURRENT_NAME=");
    expect(install).toContain("prune_stale_worktrees");
    expect(install).toContain("! -name 'batch-current'");
  });

  it("sizes daemon and checker cgroup memory limits for production headroom on the 8 GiB train host", () => {
    expect(daemon).toMatch(/^MemoryMax=4400M$/m);
    expect(checker).toMatch(/^MemoryMax=5500M$/m);
  });
});
