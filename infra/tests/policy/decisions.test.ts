// Owner decisions (session 2) encoded as static checks over the HCL. ADRs 5001-5004.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, rel, resources, stripComments, tfFiles, walk } from "./hcl.ts";

const tf = tfFiles().map((p) => ({ path: rel(p), text: read(p), code: stripComments(read(p)) }));
const code = (path: string): string => {
  const f = tf.find((t) => t.path === path);
  if (!f) throw new Error(`missing ${path}`);
  return f.code;
};
const block = (path: string, type: string, name: string): string => {
  const b = resources(code(path), type).find((r) => r.name === name);
  if (!b) throw new Error(`missing ${type}.${name} in ${path}`);
  return b.body;
};
const variableDefault = (path: string, name: string): string | undefined => {
  const m = new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(path));
  return m?.[1]?.trim();
};
const lines = (path: string): string[] =>
  read(join(INFRA, path))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

describe("certificates only from ACM (owner decision)", () => {
  it("no ACME / Let's Encrypt / Caddy-ACME string anywhere in infra", () => {
    const files = walk().filter((p) => !rel(p).startsWith("tests/policy/") && !/\.(zip|lock\.hcl)$/.test(p));
    expect(files.length).toBeGreaterThan(20);
    for (const p of files) expect(read(p), rel(p)).not.toMatch(/acme|letsencrypt|let'?s ?encrypt/i);
  });

  it("CAA allows only amazon.com (plus issuewild \";\" and iodef)", () => {
    const dns = code("modules/dns/main.tf");
    const issues = [...dns.matchAll(/0 (issue|issuewild) \\"([^\\]*)\\"/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(issues.sort()).toEqual(["issue amazon.com", "issuewild ;"]);
    expect(dns).toMatch(/0 iodef \\"mailto:\$\{var\.caa_iodef_email\}\\"/);
  });

  it("the edge certificate is ACM with DNS validation and create_before_destroy", () => {
    const cert = block("modules/web-host/main.tf", "aws_acm_certificate", "edge");
    expect(cert).toMatch(/validation_method\s*=\s*"DNS"/);
    expect(cert).toMatch(/create_before_destroy\s*=\s*true/);
  });
});

describe("API host: private, no public ingress, reached only through a CloudFront VPC origin", () => {
  const web = "modules/web-host/main.tf";

  it("no ingress rule anywhere opens 0.0.0.0/0 or ::/0", () => {
    for (const f of tf) {
      for (const b of resources(f.code, "aws_vpc_security_group_ingress_rule|aws_security_group_rule")) {
        expect(b.body, `${f.path} ${b.name}`).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
      }
      for (const b of resources(f.code, "aws_security_group")) expect(b.body, `${f.path} ${b.name}`).not.toMatch(/\bingress\s*\{/);
    }
  });

  it("no SSH: no port 22 ingress and no key pair on any instance or template", () => {
    for (const f of tf) {
      for (const b of resources(f.code, "aws_vpc_security_group_ingress_rule")) expect(b.body).not.toMatch(/from_port\s*=\s*22\b/);
      for (const b of resources(f.code, "aws_instance|aws_launch_template")) expect(b.body, `${f.path} ${b.name}`).not.toMatch(/key_name/);
    }
  });

  it("API SG ingress is only the API port from CloudFront (prefix list or VPC-origin service SG)", () => {
    const rules = resources(code(web), "aws_vpc_security_group_ingress_rule");
    expect(rules.map((r) => r.name).sort()).toEqual(["api_from_cloudfront", "api_from_vpc_origin_sg"]);
    for (const r of rules) {
      expect(r.body).toMatch(/from_port\s*=\s*var\.api_port/);
      expect(r.body).toMatch(/prefix_list_id\s*=\s*data\.aws_ec2_managed_prefix_list\.cloudfront_origin\.id|referenced_security_group_id\s*=\s*var\.vpc_origin_service_sg_id/);
    }
    expect(code(web)).toMatch(/com\.amazonaws\.global\.cloudfront\.origin-facing/);
  });

  it("API host egress: proxy, S3 endpoint and resolver only", () => {
    for (const r of resources(code(web), "aws_vpc_security_group_egress_rule")) expect(r.body, r.name).not.toMatch(/0\.0\.0\.0\/0/);
  });

  it("instance: m8g.2xlarge, standard credits on burstable types only, 128 GiB encrypted gp3, IMDSv2 hop 1, no public IP", () => {
    const i = block(web, "aws_instance", "api");
    expect(variableDefault("modules/web-host/variables.tf", "instance_type")).toBe('"m8g.2xlarge"');
    expect(variableDefault("modules/web-host/variables.tf", "root_volume_gib")).toBe("128");
    // A t* type must still get `standard` credits (T-06: never the account's `unlimited` default).
    expect(i).toMatch(/dynamic\s+"credit_specification"[\s\S]*?startswith\(var\.instance_type,\s*"t"\)[\s\S]*?cpu_credits\s*=\s*"standard"/);
    expect(i).toMatch(/volume_type\s*=\s*"gp3"/);
    expect(i).toMatch(/encrypted\s*=\s*true/);
    expect(i).toMatch(/associate_public_ip_address\s*=\s*false/);
    expect(i).toMatch(/subnet_id\s*=\s*var\.subnet_id/);
    expect(code("envs/prod/main.tf")).toMatch(/subnet_id\s*=\s*module\.network\.api_subnet_id/);
  });

  it("CloudFront reaches it with aws_cloudfront_vpc_origin over HTTP on the API port", () => {
    const vo = block(web, "aws_cloudfront_vpc_origin", "api");
    expect(vo).toMatch(/origin_protocol_policy\s*=\s*"http-only"/);
    expect(vo).toMatch(/http_port\s*=\s*var\.api_port/);
    expect(variableDefault("modules/web-host/variables.tf", "api_port")).toBe("8080");
    const site = block(web, "aws_cloudfront_distribution", "site");
    expect(site).toMatch(/vpc_origin_config\s*\{\s*vpc_origin_id\s*=\s*aws_cloudfront_vpc_origin\.api\.id/);
    for (const p of ["/api/*", "/auth/*", "/internal/*", "/healthz"]) expect(code(web)).toContain(`"${p}"`);
    expect(site).toMatch(/path_pattern\s*=\s*"\/findings\/FND-\*"[\s\S]*?target_origin_id\s*=\s*"findings"/);
    expect(site).toMatch(/path_pattern\s*=\s*"\/data\/api\/\*"/);
    expect(site).toMatch(/origin_path\s*=\s*"\/site"/);
  });

  it("no EIP and no public subnet placement for the API host; the private API route table has no default route", () => {
    expect(code(web)).not.toMatch(/resource\s+"aws_eip"/);
    const net = code("modules/network/main.tf");
    for (const r of resources(net, "aws_route")) expect(r.body).not.toMatch(/aws_route_table\.(api|orchestrator|runners)/);
    for (const name of ["api", "orchestrator"]) expect(block("modules/network/main.tf", "aws_route_table", name)).not.toMatch(/\broute\s*\{/);
    expect(net).not.toMatch(/aws_nat_gateway/);
    expect(block("modules/network/main.tf", "aws_vpc_endpoint", "main_s3")).toMatch(/Gateway/);
    expect(block("modules/network/main.tf", "aws_vpc_endpoint", "main_dynamodb")).toMatch(/Gateway/);
  });

  it("artifacts distribution serves only the public logs/ prefix, never releases/", () => {
    const a = block(web, "aws_cloudfront_distribution", "artifacts");
    expect(a).toMatch(/origin_path\s*=\s*"\/logs"/);
    expect(block(web, "aws_s3_bucket_policy", "artifacts")).toMatch(/\/logs\/\*/);
    expect(block(web, "aws_s3_bucket_policy", "artifacts")).not.toMatch(/releases/);
  });

  it("boots stock Ubuntu 24.04 arm64 from Canonical with a sha256-verified release", () => {
    const root = code("envs/prod/main.tf");
    expect(root).toMatch(/owners\s*=\s*\["099720109477"\]/);
    expect(root).toMatch(/ubuntu-noble-24\.04-arm64-server-/);
    const script = read(join(INFRA, "modules/web-host/install-release.sh.tftpl"));
    expect(script).toMatch(/sha256sum -c/);
    // infra/host/README.md: extract, then run the release's own host/install.sh (it installs itself).
    expect(script).toMatch(/tar -xzf "\$TMP\/release\.tar\.gz" -C "\$TMP"/);
    expect(script).toMatch(/"\$TMP\/api-host-\$VERSION\/host\/install\.sh"/);
    const ci = read(join(INFRA, "modules/web-host/cloud-init.yaml.tftpl"));
    expect(ci).toMatch(/\/etc\/shrincs\/api\.env/);
    expect(ci).toMatch(/proxy:/);
  });

  it("api.env is exactly the infra/host/README.md contract, with no secret values", () => {
    const m = /api_env_map\s*=\s*\{([\s\S]*?)\n\s{2}\}/.exec(code(web));
    expect(m).not.toBeNull();
    const keys = (m?.[1] ?? "").split("\n").filter((x) => x.includes("=")).map((l) => l.split("=")[0]?.trim() ?? "");
    const REQUIRED = ["API_PORT", "SITE_ORIGIN", "CONTENT_REPO", "PLATFORM_REPO", "AWS_REGION", "HTTPS_PROXY", "NO_PROXY", "BACKUP_BUCKET", "SITE_BUCKET", "SECRET_ARNS", "DB_PATH", "GITHUB_CLIENT_ID"];
    const OPTIONAL = ["API_BASE", "CONTENT_ROOT", "PROTOCOL_VERSION", "MINISIGN_PUBKEY", "JOB_QUOTA_PER_DAY", "SNAPSHOT_LOCK_DAYS", "AWS_S3_US_EAST_1_REGIONAL_ENDPOINT", "CONTENT_STATE_DIR", "CONTENT_SYNC", "CONTENT_SYNC_INTERVAL_SECONDS", "CONTENT_SYNC_MIN_GAP_SECONDS", "SHRINCS_CONTENT_SYNC_MAX_ENTRIES", "SHRINCS_CONTENT_SYNC_MAX_BYTES", "BROKER_REPORTER_FUNCTION_NAME", "ISSUE_FILER"];
    for (const k of REQUIRED) expect(keys, k).toContain(k);
    for (const k of keys) expect([...REQUIRED, ...OPTIONAL], k).toContain(k);
    // The secret names are never keys (install.sh refuses them); SECRET_ARNS names all four.
    for (const k of ["INTERNAL_HMAC_KEY", "ADDRESS_HASH_KEY", "BOT_REQUEST_KEY", "GITHUB_CLIENT_SECRET"]) {
      expect(keys).not.toContain(k);
      expect(code(web)).toMatch(new RegExp(`\\n\\s+${k}\\s+= (aws_secretsmanager_secret\\.host\\[|var\\.internal_hmac_secret_arn)`));
    }
    expect(code(web)).toMatch(/INTERNAL_HMAC_KEY\s+= var\.internal_hmac_secret_arn/);
    const noProxy = /\n\s+no_proxy = join\(",", \[([^\]]*)\]/.exec(code(web))?.[1] ?? "";
    expect(code(web)).toMatch(/AWS_S3_US_EAST_1_REGIONAL_ENDPOINT = "regional"/);
    for (const n of ['"s3.amazonaws.com"', '".s3.amazonaws.com"', '"169.254.169.254"', '".s3.${var.region}.amazonaws.com"', '"s3.${var.region}.amazonaws.com"', '"localhost"', '"127.0.0.1"']) expect(noProxy).toContain(n);
  });

  it("host role: Litestream WAL, locked snapshots, and the data/api export plus its manifest", () => {
    const p = /data "aws_iam_policy_document" "api" \{([\s\S]*?)\n\}/.exec(code(web))?.[1] ?? "";
    expect(p).toMatch(/"s3:GetObject", "s3:PutObject", "s3:DeleteObject"\]\s*\n\s*resources\s*=\s*\["\$\{aws_s3_bucket\.backups\.arn\}\/backups\/web-wal\/\*"\]/);
    expect(p).toMatch(/"s3:PutObject", "s3:PutObjectRetention"\]\s*\n\s*resources\s*=\s*\["\$\{aws_s3_bucket\.backups\.arn\}\/backups\/web-snapshots\/\*"\]/);
    expect(p).toContain("${aws_s3_bucket.site.arn}/data/api-manifest.json");
    expect(p).not.toMatch(/web-snapshots\/\*"\][^}]*DeleteObject/);
  });

  it("host role: export GC deletes and lists only data/api/, never the manifest or the train's status", () => {
    const p = /data "aws_iam_policy_document" "api" \{([\s\S]*?)\n\}/.exec(code(web))?.[1] ?? "";
    expect(p).toMatch(/sid\s*=\s*"ApiDataExportGc"\s*\n\s*actions\s*=\s*\["s3:DeleteObject"\]\s*\n\s*resources\s*=\s*\["\$\{aws_s3_bucket\.site\.arn\}\/data\/api\/\*\.json"\]/);
    expect(p).toMatch(/sid\s*=\s*"ApiDataExportList"\s*\n\s*actions\s*=\s*\["s3:ListBucket"\]\s*\n\s*resources\s*=\s*\[aws_s3_bucket\.site\.arn\]\s*\n\s*condition \{\s*test\s*=\s*"StringEquals"\s*variable\s*=\s*"s3:prefix"\s*values\s*=\s*\["data\/api\/"\]/);
    expect(p).toMatch(/sid\s*=\s*"DenyMergeTrainStatusOverwrite"\s*\n\s*effect\s*=\s*"Deny"\s*\n\s*actions\s*=\s*\["s3:PutObject", "s3:DeleteObject"\]/);
    expect(p.match(/"s3:DeleteObject"/g)?.length).toBe(3); // WAL, export GC, and the merge-train deny
  });

  it("backups: snapshots expire when their Object Lock ends, not before and not never", () => {
    const lc = block("modules/web-host/main.tf", "aws_s3_bucket_lifecycle_configuration", "backups");
    expect(lc).toMatch(/prefix = "backups\/web-snapshots\/"\s*\}\s*expiration \{\s*days = var\.snapshot_lock_days\s*\}\s*noncurrent_version_expiration \{\s*noncurrent_days = 1/);
  });
});

describe("egress proxy allow-lists (03 §2.3 C; ADR 5002)", () => {
  it("orchestrator gets exactly the 03 §2.3 C list", () => {
    expect(lines("modules/egress-proxy/allowlist-orchestrator.txt").sort()).toEqual(
      [
        "api.github.com",
        "api.openai.com",
        "api.anthropic.com",
        "bedrock-runtime.us-east-1.amazonaws.com",
        "secretsmanager.us-east-1.amazonaws.com",
        "lambda.us-east-1.amazonaws.com",
        "logs.us-east-1.amazonaws.com",
        "shrincs.review",
        "staging.shrincs.review",
      ].sort(),
    );
  });
  it("API host gets only GitHub, its AWS endpoints and the apt archive", () => {
    expect(lines("modules/egress-proxy/allowlist-api.txt").sort()).toEqual(
      [
        "api.github.com",
        "github.com",
        "codeload.github.com", // content sync tarballs (ADR 0031)
        "secretsmanager.us-east-1.amazonaws.com",
        "ssm.us-east-1.amazonaws.com",
        "ssmmessages.us-east-1.amazonaws.com",
        "ec2messages.us-east-1.amazonaws.com",
        "logs.us-east-1.amazonaws.com",
      ].sort(),
    );
    expect(variableDefault("modules/egress-proxy/variables.tf", "apt_domains")).toBe('["ports.ubuntu.com"]');
  });
  it("merge-train host gets exactly its list (ADR 5098)", () => {
    expect(lines("modules/egress-proxy/allowlist-train.txt").sort()).toEqual(
      [
        "github.com", // git fetch and push of the mirror
        "api.github.com",
        "registry.npmjs.org", // bun install from main's lockfile (integrity-checked)
        "shrincs.review", // implementer context index
        "staging.shrincs.review",
        "lambda.us-east-1.amazonaws.com", // broker-train
        "sqs.us-east-1.amazonaws.com", // train events
        "ssm.us-east-1.amazonaws.com",
        "ssmmessages.us-east-1.amazonaws.com",
        "ec2messages.us-east-1.amazonaws.com",
        "logs.us-east-1.amazonaws.com",
      ].sort(),
    );
  });
  it("never allows user-content hosts", () => {
    for (const f of ["allowlist-orchestrator.txt", "allowlist-api.txt", "allowlist-train.txt"]) {
      for (const h of lines(`modules/egress-proxy/${f}`)) expect(h).not.toMatch(/raw\.githubusercontent\.com|gist\.github\.com|^\./);
    }
  });
  it("proxy is t4g.nano with standard credits", () => {
    expect(variableDefault("modules/egress-proxy/variables.tf", "instance_type")).toBe('"t4g.nano"');
    expect(block("modules/egress-proxy/main.tf", "aws_instance", "proxy")).toMatch(/cpu_credits\s*=\s*"standard"/);
  });
});

describe("DNS: nothing at the apex or www unless launch (ADR 5003)", () => {
  const dns = "modules/dns/main.tf";
  it("the zone is a data source, never managed", () => {
    for (const f of tf) expect(f.code, f.path).not.toMatch(/resource\s+"aws_route53_zone"/);
    expect(code("envs/prod/main.tf")).toMatch(/data\s+"aws_route53_zone"/);
  });
  it("apex alias, www and DMARC exist only with launch", () => {
    expect(code(dns)).toMatch(/var\.launch \? \{ \(var\.apex_domain\) = var\.site_distribution_domain \} : \{\}/);
    for (const n of ["www", "dmarc"]) expect(block(dns, "aws_route53_record", n)).toMatch(/count\s*=\s*var\.launch \? 1 : 0/);
    expect(code(dns)).toMatch(/caa_names\s*=\s*concat\([^)]*var\.launch \? \[var\.apex_domain\] : \[\]\)/);
    expect(code(dns)).toMatch(/site_names\s*=\s*\[for h in var\.site_hostnames : h if h != var\.apex_domain && h != local\.www\]/);
  });
  it("launch and hostnames are variables with the staging defaults", () => {
    const v = "envs/prod/variables.tf";
    expect(variableDefault(v, "launch")).toBe("false");
    expect(variableDefault(v, "site_hostnames")).toBe('["staging.shrincs.review"]');
    expect(variableDefault(v, "artifacts_hostname")).toBe('"artifacts.shrincs.review"');
    expect(code("envs/prod/main.tf")).toMatch(/var\.launch \? \[local\.apex, local\.www\] : \[\]/);
  });
  it("tfvars examples show both hostname sets", () => {
    const s = read(join(INFRA, "envs/prod/staging.tfvars.example"));
    const l = read(join(INFRA, "envs/prod/launch.tfvars.example"));
    expect(s).toMatch(/launch\s*=\s*false/);
    expect(l).toMatch(/launch\s*=\s*true/);
    expect(l).toMatch(/"shrincs\.review"/);
  });
});

describe("feature switches default off (first deploy omits them)", () => {
  const v = "envs/prod/variables.tf";
  for (const n of ["enable_runner_fleet", "enable_orchestrator", "enable_github", "enable_merge_train"]) {
    it(`${n} defaults to false`, () => expect(variableDefault(v, n)).toBe("false"));
  }
  it("optional modules use count", () => {
    const m = code("envs/prod/main.tf");
    expect(m).toMatch(/module\s+"runner_fleet"\s*\{\s*count\s*=\s*var\.enable_runner_fleet \? 1 : 0/);
    expect(m).toMatch(/module\s+"orchestrator"\s*\{\s*count\s*=\s*var\.enable_orchestrator \? 1 : 0/);
    expect(m).toMatch(/module\s+"github"\s*\{\s*count\s*=\s*var\.enable_github \? 1 : 0/);
    expect(m).toMatch(/module\s+"merge_train"\s*\{\s*count\s*=\s*var\.enable_merge_train \? 1 : 0/);
  });
});

describe("GuardDuty and Access Analyzer live in bootstrap", () => {
  it("only bootstrap declares them", () => {
    for (const f of tf) {
      const has = /resource\s+"aws_(guardduty_detector|accessanalyzer_analyzer)"/.test(f.code);
      expect(has, f.path).toBe(f.path === "bootstrap/main.tf");
    }
  });
});

describe("Lambdas (shared contract)", () => {
  const NAMES = ["webhook-ingest", "hygiene", "broker", "merge-queue", "reconciler", "dispatcher", "result-collector", "reaper", "sweeper", "orchestrator", "site-deployer"];
  const fns = tf.flatMap((f) => resources(f.code, "aws_lambda_function").map((b) => ({ ...b, path: f.path })));

  it("every function is Node 22 on arm64 with index.handler, a guarded hash, from lambda_dist_dir", () => {
    expect(fns.length).toBeGreaterThanOrEqual(5);
    for (const b of fns) {
      expect(b.body, b.name).toMatch(/runtime\s*=\s*"nodejs22\.x"/);
      // Lambda@Edge (ADR 5072) runs on x86_64 only, with no environment block.
      if (b.name === "edge_not_found") {
        expect(b.body).toMatch(/architectures\s*=\s*\["x86_64"\]/);
        expect(b.body).toMatch(/publish\s*=\s*true/);
        expect(b.body).not.toMatch(/environment\s*\{/);
      } else expect(b.body, b.name).toMatch(/architectures\s*=\s*\["arm64"\]/);
      expect(b.body, b.name).toMatch(/handler\s*=\s*"index\.handler"/);
      expect(b.body, b.name).toMatch(/source_code_hash\s*=\s*fileexists\(/);
      expect(b.body, b.name).not.toMatch(/AWS_REGION\s*=/); // reserved: Lambda sets it
    }
  });
  it("covers every function in the shared list, zips named <name>.zip", () => {
    const all = tf.map((f) => f.code).join("\n");
    for (const n of NAMES) expect(all, n).toMatch(new RegExp(`"${n}"|${n}\\.zip`));
    expect(variableDefault("envs/prod/variables.tf", "lambda_dist_dir")).toBe('"../../../dist/lambda"');
  });
  it("brokers: one per caller, single-caller resource policy, the shared env names", () => {
    const b = code("modules/github-app-broker/main.tf");
    for (const c of ["hygiene", "dispatcher", "collector", "merge", "reconciler", "sweeper", "webhost", "deployer", "reporter", "orchestrator"]) expect(b).toMatch(new RegExp(`\\n\\s+${c}\\s+= \\{ enabled`));
    expect(b).not.toMatch(/\n\s+pulls\s+= \{/);
    expect(b).not.toMatch(/\n\s+backup\s+= \{/);
    for (const e of ["BROKER_SCOPE", "BROKER_APP", "KMS_KEY_ID", "GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "CONTENT_REPO"]) expect(b).toContain(e);
    expect(b).toMatch(/dispatcher\s+= \{[^\n]*permissions = \{ contents = "read", pull_requests = "read" \}/);
    expect(b).toMatch(/reconciler\s+= \{[^\n]*mode = "reconciler"/);
    expect(b).not.toMatch(/hook-deliveries"/);
    expect(b).toMatch(/webhost\s+= \{ enabled = var\.enable_prelaunch_brokers/);
    expect(b).toMatch(/deployer\s+= \{ enabled = var\.enable_prelaunch_brokers/);
    expect(variableDefault("envs/prod/variables.tf", "enable_prelaunch_brokers")).toBe("true");
  });
  it("broker-reporter: always on, bot App, action-scoped reporter mode (no raw token), invoked only by the API host role", () => {
    const b = code("modules/github-app-broker/main.tf");
    expect(b).toMatch(/\n\s+reporter\s+= \{ enabled = true, app = "bot", caller = var\.callers\.reporter, mode = "reporter", permissions = \{\} \}/);
    expect(code("envs/prod/main.tf")).toMatch(/\n\s+reporter\s+= module\.web_host\.role_arn\n/);
    expect(code("envs/prod/main.tf")).toMatch(/api_extra_domains = \["lambda\.\$\{var\.region\}\.amazonaws\.com"\]/);
    const w = code("modules/web-host/main.tf");
    expect(w).toMatch(/sid\s+= "BrokerReporter"\s+actions\s+= \["lambda:InvokeFunction"\]\s+resources = \[local\.broker_reporter_arn\]/);
    expect(w).not.toMatch(/BrokerPulls|BROKER_PULLS_FUNCTION_NAME/);
    expect(b).not.toMatch(/\bpulls\s*=/);
    expect(w).toMatch(/BROKER_REPORTER_FUNCTION_NAME\s+= var\.broker_reporter_function_name/);
  });
  it("sweeper is in the base deploy (github-app-broker), hourly, with its own broker", () => {
    const b = code("modules/github-app-broker/main.tf");
    expect(b).toMatch(/fn_names = toset\(\[[^\]]*"sweeper"/);
    expect(b).toMatch(/sweeper\s+= \{ enabled = true, app = "bot"[^\n]*permissions = \{ pull_requests = "write", issues = "write", discussions = "write", checks = "read", contents = "read" \}/);
    expect(variableDefault("modules/github-app-broker/variables.tf", "sweeper_schedule")).toBe('"rate(1 hour)"');
    expect(code("modules/runner-fleet/main.tf")).not.toMatch(/sweeper/);
  });
  it("reserved concurrency: dispatcher 1, result-collector 5, orchestrator 1, site-deployer 1", () => {
    const r = code("modules/runner-fleet/main.tf");
    expect(r).toMatch(/dispatcher\s+= \{ memory = \d+, timeout = \d+, reserved = 1 \}/);
    expect(r).toMatch(/"result-collector" = \{ memory = \d+, timeout = \d+, reserved = 5 \}/);
    expect(code("modules/github-app-broker/main.tf")).toMatch(/sweeper\s+= \{ memory = \d+, timeout = \d+, reserved = 1 \}/);
    expect(block("modules/orchestrator/main.tf", "aws_lambda_function", "orchestrator")).toMatch(/reserved_concurrent_executions\s*=\s*1\b/);
    expect(block("modules/web-host/main.tf", "aws_lambda_function", "deployer")).toMatch(/reserved_concurrent_executions\s*=\s*1\b/);
  });
  it("Lambda log groups keep 30 days", () => {
    for (const f of tf.filter((t) => t.path.startsWith("modules/") && t.path.endsWith("variables.tf"))) {
      const d = variableDefault(f.path, "lambda_log_retention_days");
      if (d !== undefined) expect(d, f.path).toBe("30");
    }
  });
  it("orchestrator Bedrock access is scoped to the Opus 5.5 inference profile", () => {
    expect(variableDefault("modules/orchestrator/variables.tf", "bedrock_inference_profile_id")).toBe('"us.anthropic.claude-opus-5-5"');
    expect(variableDefault("envs/prod/variables.tf", "orchestrator_providers")).toBe('["bedrock"]');
    expect(code("modules/orchestrator/main.tf")).toMatch(/inference-profile\/\$\{var\.bedrock_inference_profile_id\}/);
  });
  it("site-deployer writes only the site/ prefix and invalidates only the site distribution", () => {
    const d = /data "aws_iam_policy_document" "deployer" \{([\s\S]*?)\n\}/.exec(code("modules/web-host/main.tf"))?.[1] ?? "";
    expect(d).toMatch(/\$\{aws_s3_bucket\.site\.arn\}\/site\/\*/);
    expect(d).not.toMatch(/data\/|artifacts|backups/);
    expect(d).toMatch(/cloudfront:CreateInvalidation[\s\S]*aws_cloudfront_distribution\.site\.arn/);
  });
  it("dispatcher PassRole is limited to shrincs-runner-io and EC2", () => {
    const r = code("modules/runner-fleet/main.tf");
    expect(r).toMatch(/Action\s*=\s*"iam:PassRole"\s*\n\s*Resource\s*=\s*aws_iam_role\.runner_io\.arn/);
    expect(r).toMatch(/"ec2:InstanceProfile" = aws_iam_instance_profile\.runner_io\.arn/);
  });
});

describe("provider pins and lock files", () => {
  const PINS: Record<string, string> = {
    "hashicorp/aws": "6.75.0",
    "integrations/github": "6.13.0",
    "hashicorp/archive": "2.8.1",
    "hashicorp/random": "3.9.1",
    "hashicorp/tls": "4.4.2",
    "hashicorp/null": "3.3.2",
    "hashicorp/cloudinit": "2.4.1",
    "hashicorp/local": "2.9.1",
  };
  for (const root of ["bootstrap", "envs/prod", "envs/mail"]) {
    const v = code(`${root}/versions.tf`);
    const declared = [...v.matchAll(/source\s*=\s*"([^"]+)"\s*\n\s*version\s*=\s*"= ([^"]+)"/g)].map((m) => [m[1] ?? "", m[2] ?? ""] as const);
    it(`${root}: providers pinned exactly to the owner's versions; OpenTofu 1.13`, () => {
      expect(declared.length).toBeGreaterThan(0);
      for (const [src, ver] of declared) expect(ver, src).toBe(PINS[src]);
      expect(v).toMatch(/required_version\s*=\s*">= 1\.13\.0, < 1\.14\.0"/);
    });
    it(`${root}: .terraform.lock.hcl pins the same versions with hashes for two platforms`, () => {
      const p = join(INFRA, root, ".terraform.lock.hcl");
      expect(existsSync(p)).toBe(true);
      const lock = read(p);
      for (const [src, ver] of declared) {
        const m = new RegExp(`provider "registry\\.opentofu\\.org/${src}" \\{([\\s\\S]*?)\\n\\}`).exec(lock);
        expect(m, src).not.toBeNull();
        expect(m?.[1]).toContain(`version     = "${ver}"`);
        // linux_amd64 + linux_arm64: one h1 hash per platform package.
        expect([...(m?.[1] ?? "").matchAll(/"h1:/g)].length, src).toBeGreaterThanOrEqual(2);
      }
    });
  }
});

describe("review fixes (boot order, least privilege)", () => {
  const web = "modules/web-host/main.tf";
  it("the API host boots after the proxy, S3 endpoint, route table and its egress rules, and waits for the proxy", () => {
    const api = block(web, "aws_instance", "api");
    for (const d of ["terraform_data.boot_dependencies", "api_to_proxy", "api_to_s3", "api_dns"]) expect(api).toContain(d);
    expect(code("envs/prod/main.tf")).toMatch(/boot_dependencies\s*=\s*\[module\.egress_proxy\.instance_id, module\.network\.main_s3_endpoint_id, module\.network\.api_route_table_association_id\]/);
    const ci = read(join(INFRA, "modules/web-host/cloud-init.yaml.tftpl"));
    expect(ci).toMatch(/bootcmd:[\s\S]*shrincs-wait-egress", "--proxy", proxy_url\], egress_targets\)/);
    expect(api).toMatch(/precondition \{[\s\S]*github_login_client_id/);
  });
  it("no AmazonSSMManagedInstanceCore and no Parameter Store reads on the hosts", () => {
    for (const f of tf) expect(f.code, f.path).not.toMatch(/AmazonSSMManagedInstanceCore/);
    for (const p of [web, "modules/egress-proxy/main.tf"]) {
      const d = /data "aws_iam_policy_document" "ssm_agent" \{([\s\S]*?)\n\}/.exec(code(p))?.[1] ?? "";
      expect(d, p).toContain("ssm:UpdateInstanceInformation");
      expect(d, p).not.toMatch(/GetParameter|"ssm:\*"/);
    }
  });
  it("dispatcher RunInstances pins instance types, IMDSv2 and hop limit; allows Spot requests", () => {
    const r = code("modules/runner-fleet/main.tf");
    expect(r).toMatch(/"ec2:InstanceType" = local\.instance_types, "ec2:MetadataHttpTokens" = "required"/);
    expect(r).toMatch(/NumericEquals = \{ "ec2:MetadataHttpPutResponseHopLimit" = "1" \}/);
    expect(r).toMatch(/spot-instances-request\/\*/);
  });
  it("App keys: admins cannot sign; only that App's broker roles may, everyone else is denied", () => {
    const b = code("modules/github-app-broker/main.tf");
    const admin = /kms_admin_actions = \[([\s\S]*?)\]/.exec(b)?.[1] ?? "";
    expect(admin).toContain("kms:ImportKeyMaterial");
    expect(admin).toContain("kms:Get*"); // GetParametersForImport
    expect(admin).not.toMatch(/kms:Sign|kms:Verify|"kms:\*"/);
    expect(b).toMatch(/Sid\s+= "DenySignToEveryoneElse"[\s\S]*Effect\s+= "Deny"/);
    expect(b).toMatch(/ArnNotEquals = \{ "aws:PrincipalArn" = local\.signers\[each\.value\.app\] \}/);
  });
  it("webhook audit/ is write-only and versioned; dedup markers live under dedup/", () => {
    const b = code("modules/github-app-broker/main.tf");
    expect(b).toMatch(/Action = "s3:PutObject", Resource = "\$\{aws_s3_bucket\.audit\.arn\}\/audit\/\*"/);
    expect(b).toMatch(/"s3:GetObject", "s3:PutObject", "s3:DeleteObject"\], Resource = "\$\{aws_s3_bucket\.audit\.arn\}\/dedup\/\*"/);
    expect(b).not.toMatch(/DeleteObject"\], Resource = "\$\{aws_s3_bucket\.audit\.arn\}\/audit/);
    expect(block("modules/github-app-broker/main.tf", "aws_s3_bucket_versioning", "audit")).toMatch(/status = "Enabled"/);
    expect(b).toMatch(/Action = "s3:ListBucket", Resource = aws_s3_bucket\.audit\.arn, Condition = \{ StringLike = \{ "s3:prefix" = \["dedup\/\*"\] \} \}/);
    expect(block("modules/github-app-broker/main.tf", "aws_s3_bucket_lifecycle_configuration", "audit")).toMatch(/prefix = "dedup\/"\s*\}\s*expiration \{\s*days = var\.audit_retention_days/);
  });
  it("tag ruleset T1 is split: protocol-v* and site-current, maintainers only (ADR 5091)", () => {
    const g = code("modules/github/main.tf");
    const proto = block("modules/github/main.tf", "github_repository_ruleset", "tags");
    expect(proto).toMatch(/include = \["refs\/tags\/protocol-v\*"\]/);
    expect(proto).not.toMatch(/Integration/);
    const site = block("modules/github/main.tf", "github_repository_ruleset", "site_current_tag");
    expect(site).toMatch(/include = \["refs\/tags\/site-current"\]/);
    expect(site).not.toMatch(/actor_type\s+= "Integration"/);
    expect(site.match(/bypass_actors \{/g)).toHaveLength(1);
    expect(g).not.toMatch(/"refs\/tags\/protocol-v\*", "refs\/tags\/site-current"/);
  });
  it("the API origin gets CloudFront-Viewer-Address; apex CAA may overwrite at launch", () => {
    expect(block(web, "aws_cloudfront_origin_request_policy", "api")).toMatch(/"CloudFront-Viewer-Address"/);
    expect(block("modules/dns/main.tf", "aws_route53_record", "caa")).toMatch(/allow_overwrite = each\.value == var\.apex_domain/);
  });
  it("apt pins and the API subnet AZ are root variables; rejected site releases and API worker/shutdown alerts alarm", () => {
    const v = code("envs/prod/variables.tf");
    for (const n of ["api_apt_packages", "proxy_apt_packages", "api_subnet_az"]) expect(v).toMatch(new RegExp(`variable "${n}"`));
    expect(block("modules/observability/main.tf", "aws_cloudwatch_log_metric_filter", "site_deployer_rejected")).toContain("site-deployer.rejected");
    const obs = code("modules/observability/main.tf");
    expect(obs).toMatch(/"api-worker-failed"\s+= \{/);
    expect(obs).toMatch(/"api-shutdown-failed"\s+= \{/);
    expect(block("modules/observability/main.tf", "aws_cloudwatch_log_metric_filter", "api_alert")).toMatch(/pattern\s+= "\\"ALERT \$\{each\.key\}\\""/);
    expect(block("modules/observability/main.tf", "aws_cloudwatch_metric_alarm", "api_alert")).toMatch(/alarm_actions\s+= \[aws_sns_topic\.alerts\.arn\]/);
    expect(code("envs/prod/main.tf")).toMatch(/module "observability" \{[\s\S]*?api_log_group_name\s+= module\.web_host\.log_group_name/);
  });
});

describe("imported App keys plan cleanly before their material exists (ADR 5005)", () => {
  it("aws_kms_external_key never pins enabled (PendingImport keys cannot be enabled)", () => {
    const tf = stripComments(readFileSync(join(INFRA, "modules/github-app-broker/main.tf"), "utf8"));
    const block = /resource "aws_kms_external_key" "app" \{([\s\S]*?)\n\}/.exec(tf)?.[1] ?? "";
    expect(block).toContain("SIGN_VERIFY");
    expect(block).not.toMatch(/^\s*enabled\s*=/m);
    expect(block).not.toMatch(/key_material_base64/);
  });
});

describe("first-boot apt is bounded and skips unneeded indexes without touching the pins (session 4)", () => {
  for (const mod of ["egress-proxy", "web-host"]) {
    it(mod, () => {
      const t = readFileSync(join(INFRA, `modules/${mod}/cloud-init.yaml.tftpl`), "utf8");
      expect(t).toContain("/etc/apt/apt.conf.d/90shrincs-boot");
      for (const k of ['Acquire::Languages "none";', 'Acquire::Retries "5";', 'Acquire::http::Timeout "30";']) expect(t).toContain(k);
      expect(t).not.toMatch(/AllowUnauthenticated|Check-Valid-Until|Pin-Priority|package_upgrade: true/);
    });
  }
});

describe("SQS visibility timeouts, dispatcher ESM batch failures, orchestrator DLQ/kill-switch, and observability queue wiring (#61421, #61531, #61669)", () => {
  it("discussions, mirror feedback, and mirror sync SQS queues enforce 6x Lambda timeout margins", () => {
    expect(block("modules/github-app-broker/main.tf", "aws_sqs_queue", "discussions")).toMatch(/visibility_timeout_seconds\s*=\s*3600\b/);
    expect(block("modules/mirror-bridge/main.tf", "aws_sqs_queue", "feedback")).toMatch(/visibility_timeout_seconds\s*=\s*360\b/);
    expect(block("modules/mirror-bridge/main.tf", "aws_sqs_queue", "sync")).toMatch(/visibility_timeout_seconds\s*=\s*5400\b/);
  });

  it("dispatcher ESM reports batch item failures", () => {
    expect(block("modules/runner-fleet/main.tf", "aws_lambda_event_source_mapping", "dispatcher")).toMatch(/function_response_types\s*=\s*\["ReportBatchItemFailures"\]/);
  });

  it("orchestrator omits dead SSM policy/env vars, has an events DLQ, and exposes an in-place root kill switch", () => {
    const orch = code("modules/orchestrator/main.tf");
    expect(orch).not.toMatch(/aws_ssm_parameter|ssm:GetParameter|EXECUTOR_POLICY_PARAM|EVENT_DEBOUNCE_MINUTES|MAX_EVENT_PASSES_PER_DAY|MAX_TOTAL_PASSES_PER_DAY|\bPAUSED\s*=/);
    expect(block("modules/orchestrator/main.tf", "aws_sqs_queue", "events_dlq")).toMatch(/message_retention_seconds\s*=\s*1209600/);
    expect(block("modules/orchestrator/main.tf", "aws_sqs_queue", "events")).toMatch(/deadLetterTargetArn\s*=\s*aws_sqs_queue\.events_dlq\.arn/);
    expect(variableDefault("envs/prod/variables.tf", "orchestrator_schedule_enabled")).toBe("true");
    expect(code("envs/prod/main.tf")).toMatch(/schedule_enabled\s*=\s*var\.orchestrator_schedule_enabled/);
    expect(read(join(INFRA, "docs/runbooks/kill-switches.md"))).toContain("orchestrator_schedule_enabled = false");
  });

  it("envs/prod wires all SQS queues (runner_fleet, merge_train, orchestrator, mirror_bridge) and DLQs into observability", () => {
    const prod = code("envs/prod/main.tf");
    expect(prod).not.toMatch(/\bpulls\s*=\s*module\.web_host\.role_arn/);
    expect(prod).toContain("flatten(module.mirror_bridge[*].all_function_names)");
    for (const mod of ["runner_fleet", "merge_train", "orchestrator", "mirror_bridge"]) {
      expect(prod, mod).toContain(`flatten(module.${mod}[*].queue_names)`);
    }
    for (const mod of ["orchestrator", "mirror_bridge"]) {
      expect(prod, `${mod} dlq`).toContain(`flatten(module.${mod}[*].dlq_names)`);
    }
  });
});
