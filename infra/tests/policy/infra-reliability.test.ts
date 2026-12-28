// Infrastructure reliability, concurrency isolation, observability, and DynamoDB GSI policy checks (W1-PR5).
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INFRA, read, resources, stripComments } from "./hcl.ts";

const code = (p: string): string => stripComments(read(join(INFRA, p)));
const block = (path: string, type: string, name: string): string => {
  const b = resources(code(path), type).find((r) => r.name === name);
  if (!b) throw new Error(`missing ${type}.${name} in ${path}`);
  return b.body;
};
const variableDefault = (path: string, name: string): string | undefined => {
  const m = new RegExp(`variable\\s+"${name}"\\s*\\{[\\s\\S]*?\\n\\s*default\\s*=\\s*([^\\n]+)`).exec(code(path));
  return m?.[1]?.trim();
};

describe("Lambda concurrency isolation and account limit math", () => {
  const ACCOUNT_LIMIT = 400;
  const MIN_UNRESERVED = 100;

  it("leaves hygiene uncapped, caps mirror-webhook, and reserves dedicated concurrency for brokers", () => {
    const gabVars = "modules/github-app-broker/variables.tf";
    const gabMain = code("modules/github-app-broker/main.tf");
    const mbVars = "modules/mirror-bridge/variables.tf";
    const mbMain = code("modules/mirror-bridge/main.tf");

    // A reservation is also a cap, and the gate peaked at 188 concurrent runs: it stays unreserved.
    expect(variableDefault(gabVars, "hygiene_reserved_concurrency")).toBe("50");
    expect(gabMain).toMatch(/hygiene\s*=\s*\{\s*memory\s*=\s*10240,\s*timeout\s*=\s*600,\s*reserved\s*=\s*var\.hygiene_reserved_concurrency\s*\}/);

    const brokerDefault = Number(variableDefault(gabVars, "broker_reserved_concurrency"));
    expect(brokerDefault).toBeGreaterThanOrEqual(1);
    expect(gabMain).toMatch(/reserved_concurrent_executions\s*=\s*lookup\(var\.broker_reserved_concurrency_overrides,\s*startswith\(each\.key, "hygiene-read"\) \? "hygiene-read" : each\.key,\s*var\.broker_reserved_concurrency\)/);

    const overridesBlock = /variable\s+"broker_reserved_concurrency_overrides"\s*\{[\s\S]*?default\s*=\s*\{([\s\S]*?)\n\s*\}/.exec(code(gabVars))?.[1] ?? "";
    for (const critical of ["hygiene", "merge", "collector", "reporter", "train", "train-verdict"]) {
      expect(overridesBlock, critical).toMatch(new RegExp(`(?:"${critical}"|${critical})\\s*=\\s*[1-9]\\d*`));
    }

    expect(Number(variableDefault(mbVars, "webhook_reserved_concurrency"))).toBeGreaterThanOrEqual(1);
    expect(Number(variableDefault(mbVars, "broker_reserved_concurrency"))).toBeGreaterThanOrEqual(1);
    expect(Number(variableDefault(mbVars, "translator_reserved_concurrency"))).toBeGreaterThanOrEqual(1);
    expect(Number(variableDefault(mbVars, "sync_reserved_concurrency"))).toBeGreaterThanOrEqual(2);
    for (const fn of ["broker_mirror_translator", "broker_mirror_sync", "mirror_webhook", "mirror_translator", "mirror_sync"]) {
      expect(block("modules/mirror-bridge/main.tf", "aws_lambda_function", fn), fn).toMatch(/reserved_concurrent_executions\s*=\s*var\./);
    }
    expect(mbMain).not.toMatch(/reserved_concurrent_executions\s*=\s*-1/);
  });

  it("keeps worst-case total reserved concurrency across all modules safely under the 400 account limit (>= 100 unreserved) and leaves the gate room in production", () => {
    const gabVars = "modules/github-app-broker/variables.tf";
    const mbVars = "modules/mirror-bridge/variables.tf";

    const brokerDefault = Number(variableDefault(gabVars, "broker_reserved_concurrency"));
    const overridesBlock = /variable\s+"broker_reserved_concurrency_overrides"\s*\{[\s\S]*?default\s*=\s*\{([\s\S]*?)\n\s*\}/.exec(code(gabVars))?.[1] ?? "";
    const overrides = new Map<string, number>();
    for (const m of overridesBlock.matchAll(/(?:"([^"]+)"|([a-z0-9_-]+))\s*=\s*(\d+)/g)) {
      overrides.set((m[1] ?? m[2])!, Number(m[3]));
    }

    const fixedBrokers = [
      "hygiene",
      "merge",
      "hygiene-read",
      "reconciler",
      "sweeper",
      "dispatcher",
      "collector",
      "webhost",
      "deployer",
      "reporter",
      "orchestrator",
      "train",
      "train-verdict",
    ];
    const READER_APPS = 2; // reader1 and reader2 in production: one hygiene-read broker each
    const reservedFor = (name: string) => overrides.get(name) ?? brokerDefault;
    const brokerTotal = READER_APPS * reservedFor("hygiene-read") + fixedBrokers.reduce((sum, name) => sum + reservedFor(name), 0);

    const totalReserved =
      5 + // envs/mail forwarder
      1 + // web-host site-deployer
      (1 + 5 + 1) + // runner-fleet: dispatcher, result-collector, reaper
      1 + // orchestrator
      Number(variableDefault("envs/prod/variables.tf", "auto_reviewer_reserved_concurrency")) +
      Number(variableDefault(gabVars, "webhook_reserved_concurrency")) +
      Number(variableDefault(gabVars, "merge_queue_reserved_concurrency")) +
      1 + // reconciler
      1 + // sweeper
      brokerTotal +
      2 * Number(variableDefault(mbVars, "broker_reserved_concurrency")) + // translator and sync brokers
      Number(variableDefault(mbVars, "webhook_reserved_concurrency")) +
      Number(variableDefault(mbVars, "translator_reserved_concurrency")) +
      Number(variableDefault(mbVars, "sync_reserved_concurrency"));

    expect(totalReserved).toBeLessThanOrEqual(ACCOUNT_LIMIT - MIN_UNRESERVED);
    expect(ACCOUNT_LIMIT - totalReserved).toBeGreaterThanOrEqual(MIN_UNRESERVED);

    // The modules that are off by default (runner fleet, orchestrator, mirror bridge, webhost broker) are not in
    // production. Without them the unreserved pool must hold the gate's observed peak. Raise the account limit before
    // enabling them all: with every module on, the pool is smaller than that peak.
    const HYGIENE_PEAK = 188;
    const optional =
      (1 + 5 + 1) + 1 + // runner-fleet, orchestrator
      ["dispatcher", "collector", "webhost", "orchestrator"].reduce((sum, name) => sum + reservedFor(name), 0) +
      ["broker", "broker", "webhook", "translator", "sync"].reduce((sum, k) => sum + Number(variableDefault(mbVars, `${k}_reserved_concurrency`)), 0);
    expect(ACCOUNT_LIMIT - (totalReserved - optional)).toBeGreaterThanOrEqual(HYGIENE_PEAK);
  });
});

describe("result-collector memory, DLQ, and DynamoDB jobs GSIs", () => {
  const rf = "modules/runner-fleet/main.tf";

  it("bumps result-collector memory to 1536 MB and attaches an SQS on_failure DLQ", () => {
    expect(code(rf)).toMatch(/"result-collector"\s*=\s*\{\s*memory\s*=\s*1536,\s*timeout\s*=\s*120,\s*reserved\s*=\s*5\s*\}/);
    const dlq = block(rf, "aws_sqs_queue", "collector_dlq");
    expect(dlq).toMatch(/sqs_managed_sse_enabled\s*=\s*true/);
    const cfg = block(rf, "aws_lambda_function_event_invoke_config", "collector");
    expect(cfg).toMatch(/function_name\s*=\s*aws_lambda_function\.fn\["result-collector"\]\.function_name/);
    expect(cfg).toMatch(/on_failure\s*\{\s*destination\s*=\s*aws_sqs_queue\.collector_dlq\.arn\s*\}/);
    const policy = block(rf, "aws_iam_role_policy", "collector");
    expect(policy).toMatch(/Action\s*=\s*"sqs:SendMessage",\s*Resource\s*=\s*aws_sqs_queue\.collector_dlq\.arn/);
    expect(code("modules/runner-fleet/outputs.tf")).toMatch(/aws_sqs_queue\.collector_dlq\.name/);
  });

  it("defines sparse by-active-state, by-day, and by-pr GSIs on jobs table and grants /index/* IAM access", () => {
    const table = block(rf, "aws_dynamodb_table", "jobs");
    expect(table).toMatch(/global_secondary_index\s*\{[^}]*name\s*=\s*"by-active-state"[^}]*hash_key\s*=\s*"active_state"/);
    expect(table).toMatch(/global_secondary_index\s*\{[^}]*name\s*=\s*"by-day"[^}]*hash_key\s*=\s*"day"/);
    expect(table).toMatch(/global_secondary_index\s*\{[^}]*name\s*=\s*"by-pr"[^}]*hash_key\s*=\s*"pr"/);
    for (const rolePolicy of ["dispatcher", "collector", "reaper"]) {
      expect(block(rf, "aws_iam_role_policy", rolePolicy), rolePolicy).toContain("${aws_dynamodb_table.jobs.arn}/index/*");
    }
  });
});

describe("mirror-reconciler-15m EventBridge wiring", () => {
  const mb = "modules/mirror-bridge/main.tf";

  it("attaches event target and Lambda invoke permission to mirror_reconciler rule", () => {
    const target = block(mb, "aws_cloudwatch_event_target", "mirror_reconciler");
    expect(target).toMatch(/rule\s*=\s*aws_cloudwatch_event_rule\.mirror_reconciler\.name/);
    expect(target).toMatch(/arn\s*=\s*aws_lambda_function\.mirror_sync\.arn/);
    expect(target).toMatch(/action\s*=\s*"reconcile"/);
    expect(target).toMatch(/maxNewPerRun\s*=\s*0/);
    expect(target).toMatch(/maxNewPerMirror\s*=\s*0/);

    const perm = block(mb, "aws_lambda_permission", "mirror_reconciler");
    expect(perm).toMatch(/action\s*=\s*"lambda:InvokeFunction"/);
    expect(perm).toMatch(/function_name\s*=\s*aws_lambda_function\.mirror_sync\.function_name/);
    expect(perm).toMatch(/principal\s*=\s*"events\.amazonaws\.com"/);
    expect(perm).toMatch(/source_arn\s*=\s*aws_cloudwatch_event_rule\.mirror_reconciler\.arn/);
  });
});

describe("egress-proxy logrotate + auto-recover and api-host alert shipper + 24G cgroup", () => {
  it("configures bounded Squid logrotate, LimitNOFILE drop-in, fwupd mask and StatusCheckFailed_System auto-recover on egress-proxy", () => {
    const ci = read(join(INFRA, "modules/egress-proxy/cloud-init.yaml.tftpl"));
    expect(ci).toContain("path: /etc/logrotate.d/squid");
    expect(ci).toContain("su proxy proxy");
    expect(ci).toContain("maxsize 100M");
    expect(ci).toContain("rotate 7");
    expect(ci).toContain("compress");
    expect(ci).toContain("/usr/sbin/squid -k rotate");
    expect(ci).toContain("path: /etc/systemd/system/squid.service.d/10-limit-nofile.conf");
    expect(ci).toContain("LimitNOFILE=16384");
    expect(ci).toContain("systemctl daemon-reload");
    expect(ci).toContain("systemctl mask fwupd-refresh.timer fwupd-refresh.service");

    const alarm = block("modules/egress-proxy/main.tf", "aws_cloudwatch_metric_alarm", "proxy_recover");
    expect(alarm).toMatch(/metric_name\s*=\s*"StatusCheckFailed_System"/);
    expect(alarm).toMatch(/dimensions\s*=\s*\{\s*InstanceId\s*=\s*aws_instance\.proxy\.id\s*\}/);
    expect(alarm).toMatch(/alarm_actions\s*=\s*\["arn:aws:automate:\$\{var\.region\}:ec2:recover"\]/);
  });

  it("sets shrincs-api.service MemoryMax=48G, masks fwupd-refresh, bounds edge-not-found logs, and wires all six sanitized journal ALERT markers", () => {
    const unit = read(join(INFRA, "host/systemd/shrincs-api.service"));
    expect(unit).toMatch(/^MemoryMax=48G$/m);
    expect(unit).toMatch(/^Environment=SQLITE_WAL_AUTOCHECKPOINT=0$/m);

    const litestream = read(join(INFRA, "host/litestream.yml.tmpl"));
    expect(litestream).toMatch(/^\s+max-checkpoint-page-count:\s*0$/m);

    const ci = read(join(INFRA, "modules/web-host/cloud-init.yaml.tftpl"));
    expect(ci).toContain("systemctl mask fwupd-refresh.timer fwupd-refresh.service");
    expect(ci).toContain("path: /usr/local/sbin/shrincs-alert-shipper");
    expect(ci).toContain("path: /etc/systemd/system/shrincs-alert-shipper.service");
    expect(ci).toContain("_SYSTEMD_UNIT=shrincs-api.service");
    expect(ci).toContain("^ALERT (?P<marker>api-worker-failed|api-shutdown-failed|content-sync-failed|bug-report-record-failed|auto-review-failed|auto-review-budget-exhausted)(?:[ :]|$)");
    expect(ci).toContain("ALERT api-worker-failed");
    expect(ci).toContain("ALERT api-shutdown-failed");
    expect(ci).toContain("ALERT content-sync-failed");
    expect(ci).toContain("ALERT bug-report-record-failed");
    expect(ci).toContain("ALERT auto-review-failed");
    expect(ci).toContain("ALERT auto-review-budget-exhausted");
    expect(ci).toContain("shrincs-alert-shipper.service");

    const edgeLogs = block("modules/web-host/main.tf", "aws_cloudwatch_log_group", "edge_not_found");
    expect(edgeLogs).toMatch(/name\s*=\s*"\/aws\/lambda\/us-east-1\.\$\{local\.edge_nf_fn\}"/);
    expect(edgeLogs).toMatch(/retention_in_days\s*=\s*var\.lambda_log_retention_days/);

    const budget = block("modules/observability/main.tf", "aws_budgets_budget", "bedrock");
    for (const sku of [
      "Amazon Bedrock",
      "Amazon Bedrock Service",
      "Claude Opus 5.5 (Amazon Bedrock Edition)",
      "Claude Sonnet 5.5 (Amazon Bedrock Edition)",
    ]) {
      expect(budget).toContain(`"${sku}"`);
    }

    // Extract the embedded Python script and syntax-check it when python3 is available.
    const m = /path: \/usr\/local\/sbin\/shrincs-alert-shipper\n[\s\S]*?content: \|\n([\s\S]*?)\n  - path: \/etc\/systemd\/system\/shrincs-alert-shipper\.service/.exec(ci);
    expect(m).not.toBeNull();
    const pyScript = (m?.[1] ?? "").replace(/^      /gm, "");
    const check = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], { input: pyScript, encoding: "utf8" });
    if (check.error === undefined) {
      expect(check.status, check.stderr).toBe(0);
    }

    // Verify rendered cloud-init plus boot scripts stays well below EC2's 16 KiB gzipped user_data ceiling.
    const bootScripts = ["wait-egress.sh", "ensure-packages.sh", "first-boot.sh", "check-no-ssh.sh"]
      .map((f) => read(join(INFRA, "modules/web-host/boot", f)))
      .join("\n");
    const installScript = read(join(INFRA, "modules/web-host/install-release.sh.tftpl"));
    const approxGzipBytes = gzipSync(Buffer.from(ci + bootScripts + installScript, "utf8")).length;
    expect(approxGzipBytes).toBeLessThan(12_000);
  });

  it("pins large public API endpoints to a 60s gzip-only CloudFront cache policy and enables additional CloudFront metrics", () => {
    const web = read(join(INFRA, "modules/web-host/main.tf"));
    const apiPublic = block("modules/web-host/main.tf", "aws_cloudfront_cache_policy", "api_public");
    expect(apiPublic).toMatch(/enable_accept_encoding_gzip\s*=\s*true/);
    expect(apiPublic).toMatch(/enable_accept_encoding_brotli\s*=\s*false/);

    const apiLarge = block("modules/web-host/main.tf", "aws_cloudfront_cache_policy", "api_large");
    expect(apiLarge).toMatch(/min_ttl\s*=\s*60\b/);
    expect(apiLarge).toMatch(/default_ttl\s*=\s*60\b/);
    expect(apiLarge).toMatch(/max_ttl\s*=\s*60\b/);
    expect(apiLarge).toMatch(/enable_accept_encoding_gzip\s*=\s*true/);
    expect(apiLarge).toMatch(/enable_accept_encoding_brotli\s*=\s*false/);

    for (const path of ["/api/v1/snapshot", "/api/v1/snapshot/site", "/api/v1/board", "/api/v1/designations"]) {
      expect(web).toContain(`"${path}"`);
    }
    const cachedList = /public_cached_api_paths\s*=\s*\[([\s\S]*?)\]/.exec(web)?.[1] ?? "";
    for (const path of ["/api/v1/snapshot", "/api/v1/snapshot/site", "/api/v1/leaderboards", "/api/v1/leaderboards/*"]) {
      expect(cachedList, path).toContain(`"${path}"`);
    }
    const largeList = /public_large_api_paths\s*=\s*\[([\s\S]*?)\]/.exec(web)?.[1] ?? "";
    for (const path of ["/api/v1/snapshot", "/api/v1/snapshot/site"]) {
      expect(largeList, path).toContain(`"${path}"`);
    }
    for (const path of ["/api/v1/leaderboards", "/api/v1/leaderboards/*"]) {
      expect(largeList, path).not.toContain(`"${path}"`);
    }
    expect(web).not.toContain("/api/v1/snapshot?");
    expect(web).toContain("contains(local.public_large_api_paths, ordered_cache_behavior.value) ? aws_cloudfront_cache_policy.api_large.id : aws_cloudfront_cache_policy.api_public.id");

    const monitoring = block("modules/web-host/main.tf", "aws_cloudfront_monitoring_subscription", "site");
    expect(monitoring).toMatch(/distribution_id\s*=\s*aws_cloudfront_distribution\.site\.id/);
    expect(monitoring).toMatch(/monitoring_subscription\s*\{[\s\S]*realtime_metrics_subscription_config\s*\{[\s\S]*realtime_metrics_subscription_status\s*=\s*"Enabled"/);
  });

  it("routes /node/* SSR through CloudFront with 7d max_ttl, site_csp, edge-404/308 function, and WAF rate limit (ADR 0050)", () => {
    const web = "modules/web-host/main.tf";
    const nodePolicy = block(web, "aws_cloudfront_cache_policy", "node_ssr");
    expect(nodePolicy).toMatch(/min_ttl\s*=\s*0\b/);
    expect(nodePolicy).toMatch(/default_ttl\s*=\s*300\b/);
    expect(nodePolicy).toMatch(/max_ttl\s*=\s*604800\b/);
    expect(nodePolicy).toMatch(/enable_accept_encoding_gzip\s*=\s*true/);
    expect(nodePolicy).toMatch(/enable_accept_encoding_brotli\s*=\s*true/);
    expect(nodePolicy).toMatch(/cookie_behavior\s*=\s*"none"/);
    expect(nodePolicy).toMatch(/query_string_behavior\s*=\s*"none"/);
    expect(nodePolicy).toMatch(/header_behavior\s*=\s*"none"/);

    const fn = block(web, "aws_cloudfront_function", "node_viewer_request");
    expect(fn).toMatch(/runtime\s*=\s*"cloudfront-js-2\.0"/);
    expect(fn).toMatch(/publish\s*=\s*true/);
    expect(fn).toContain("node-viewer-request.js.tftpl");

    const fnSrc = read(join(INFRA, "modules/web-host/node-viewer-request.js.tftpl"));
    expect(fnSrc).toContain("/^\\/node\\/[A-Z]{2,5}-[A-Za-z0-9-]+\\/?$/");
    expect(fnSrc).toContain("statusCode: 404");
    expect(fnSrc).toContain("statusCode: 308");
    // Execute the CloudFront Function body against representative edge inputs.
    const rendered = fnSrc
      .replace("${jsonencode(canonical)}", JSON.stringify("shrincs.review"))
      .replace("${jsonencode(redirect_hosts)}", JSON.stringify(["www.shrincs.review"]));
    const runEdge = new Function("event", `${rendered}\nreturn handler(event);`) as (event: {
      request: { uri: string; headers: Record<string, { value: string }> };
    }) => { statusCode?: number; headers?: Record<string, { value: string }>; uri?: string };
    expect(runEdge({ request: { uri: "/node/TASK-000001/", headers: { host: { value: "shrincs.review" } } } })).toMatchObject({ uri: "/node/TASK-000001/" });
    expect(runEdge({ request: { uri: "/node/TASK-000001", headers: { host: { value: "shrincs.review" } } } })).toMatchObject({
      statusCode: 308,
      headers: { location: { value: "/node/TASK-000001/" } },
    });
    for (const bad of ["/node/", "/node/invalid", "/node/TASK-000001/extra", "/node/../etc/passwd", "/node/a-1/"]) {
      expect(runEdge({ request: { uri: bad, headers: { host: { value: "shrincs.review" } } } }), bad).toMatchObject({ statusCode: 404 });
    }
    expect(runEdge({ request: { uri: "/node/TASK-000001/", headers: { host: { value: "www.shrincs.review" } } } })).toMatchObject({
      statusCode: 301,
      headers: { location: { value: "https://shrincs.review/node/TASK-000001/" } },
    });

    const siteDist = block(web, "aws_cloudfront_distribution", "site");
    expect(siteDist).toMatch(
      /path_pattern\s*=\s*"\/node\/\*"[\s\S]*?target_origin_id\s*=\s*"api"[\s\S]*?cache_policy_id\s*=\s*aws_cloudfront_cache_policy\.node_ssr\.id[\s\S]*?origin_request_policy_id\s*=\s*aws_cloudfront_origin_request_policy\.api_public\.id[\s\S]*?response_headers_policy_id\s*=\s*aws_cloudfront_response_headers_policy\.site\.id[\s\S]*?event_type\s*=\s*"viewer-request"[\s\S]*?function_arn\s*=\s*aws_cloudfront_function\.node_viewer_request\.arn/,
    );

    const siteHeaders = block(web, "aws_cloudfront_response_headers_policy", "site");
    expect(siteHeaders).toMatch(/content_security_policy\s*=\s*local\.site_csp[\s\S]*?override\s*=\s*true/);

    const waf = block(web, "aws_wafv2_web_acl", "site");
    expect(waf).toMatch(
      /name\s*=\s*"rate-limit-node"[\s\S]*?limit\s*=\s*300\b[\s\S]*?search_string\s*=\s*"\/node\/"[\s\S]*?positional_constraint\s*=\s*"STARTS_WITH"/,
    );
  });
});

describe("billing cost guardrails (right-sizing, S3 lifecycle, async retries, cost alerts)", () => {
  const gabMain = "modules/github-app-broker/main.tf";
  const gabVars = "modules/github-app-broker/variables.tf";
  const webMain = "modules/web-host/main.tf";
  const webVars = "modules/web-host/variables.tf";
  const mbVars = "modules/mirror-bridge/variables.tf";
  const obsMain = "modules/observability/main.tf";

  it("right-sizes train-verdict and sweeper and bounds their retries", () => {
    expect(variableDefault(gabVars, "train_verdict_memory_mb")).toBe("1536");
    const tv = block(gabMain, "aws_lambda_function", "train_verdict");
    expect(tv).toMatch(/memory_size\s*=\s*var\.train_verdict_memory_mb\b/);
    expect(tv).toMatch(/ephemeral_storage\s*\{\s*size\s*=\s*2048\s*\}/);
    expect(block(gabMain, "aws_lambda_function", "fn")).toMatch(/ephemeral_storage\s*\{\s*size\s*=\s*lookup\(\{ hygiene = 10240, sweeper = 6144 \}/);
    expect(code(gabMain)).toMatch(/sweeper\s*=\s*\{\s*memory\s*=\s*5120,\s*timeout\s*=\s*600,\s*reserved\s*=\s*1\s*\}/);
    expect(code(gabMain)).toMatch(/RESWEEP_INTERVAL_MINUTES = "180"/);

    const retryConfig = block(gabMain, "aws_lambda_function_event_invoke_config", "no_async_retry");
    expect(retryConfig).toMatch(/maximum_retry_attempts\s*=\s*0\b/);
    expect(retryConfig).toMatch(/for_each\s*=\s*toset\(\["hygiene", "merge-queue", "sweeper"\]\)/);
  });

  // 2026-12-24/25: with 0 retries and no destination, hygiene dropped 178 async events in 6 h without a trace.
  it("sends failed hygiene and merge-queue async events to an encrypted, alarmed DLQ", () => {
    const retryConfig = block(gabMain, "aws_lambda_function_event_invoke_config", "no_async_retry");
    expect(retryConfig).toMatch(/on_failure\s*\{\s*destination\s*=\s*destination_config\.value\s*\}/);
    expect(retryConfig).toMatch(/aws_sqs_queue\.async_failures\[each\.key\]\.arn/);
    const dlq = block(gabMain, "aws_sqs_queue", "async_failures");
    expect(dlq).toMatch(/for_each\s*=\s*toset\(\["hygiene", "merge-queue"\]\)/);
    expect(dlq).toMatch(/sqs_managed_sse_enabled\s*=\s*true/);
    expect(dlq).toMatch(/message_retention_seconds\s*=\s*1209600/);
    for (const [policy, fn] of [["hygiene", "hygiene"], ["merge_queue", "merge-queue"]] as const) {
      expect(block(gabMain, "aws_iam_role_policy", policy), fn).toMatch(
        new RegExp(`Action\\s*=\\s*"sqs:SendMessage",\\s*Resource\\s*=\\s*aws_sqs_queue\\.async_failures\\["${fn}"\\]\\.arn`),
      );
    }
    expect(code("modules/github-app-broker/outputs.tf")).toMatch(/output\s+"dlq_names"[\s\S]*?aws_sqs_queue\.async_failures/);
    expect(code("envs/prod/main.tf")).toMatch(/sqs_dlq_names\s*=\s*concat\(\s*module\.github_app_broker\.dlq_names,/);
  });

  it("tightens S3 noncurrent/deletion-marker lifecycles and deployer cadence", () => {
    expect(variableDefault(webVars, "site_noncurrent_retention_days")).toBe("2");
    expect(variableDefault(webVars, "deployer_schedule")).toBe('"rate(15 minutes)"');
    expect(block(webMain, "aws_s3_bucket_lifecycle_configuration", "site")).toMatch(/id\s*=\s*"site-expired-delete-markers"[\s\S]*?expiration\s*\{\s*expired_object_delete_marker\s*=\s*true\s*\}/);
    const artifacts = block(webMain, "aws_s3_bucket_lifecycle_configuration", "artifacts");
    expect(artifacts).toMatch(/id\s*=\s*"artifacts-noncurrent-cleanup"[\s\S]*?noncurrent_version_expiration\s*\{\s*noncurrent_days\s*=\s*7\s*\}/);
    expect(artifacts).toMatch(/id\s*=\s*"artifacts-expired-delete-markers"[\s\S]*?expiration\s*\{\s*expired_object_delete_marker\s*=\s*true\s*\}/);
    const audit = block(gabMain, "aws_s3_bucket_lifecycle_configuration", "audit");
    expect(audit).toMatch(/id\s*=\s*"cleanup-expired-delete-markers"[\s\S]*?expiration\s*\{\s*expired_object_delete_marker\s*=\s*true\s*\}/);
    expect(audit).toMatch(/id\s*=\s*"dedup-retention"[\s\S]*?prefix\s*=\s*"dedup\/"[\s\S]*?days\s*=\s*var\.audit_retention_days/);
    expect(block(webMain, "aws_lambda_function", "deployer")).toMatch(/memory_size\s*=\s*4096\b/);
  });

  it("reduces mirror-bridge reconcile frequency while keeping sync concurrency aligned with SQS ESM minimum", () => {
    expect(variableDefault(mbVars, "reconcile_schedule")).toBe('"rate(1 hour)"');
    expect(variableDefault(mbVars, "sync_reserved_concurrency")).toBe("2");
  });

  it("alerts on Bedrock 50%/100% actual spend, cost anomalies, and sustained hygiene duration", () => {
    const budget = block(obsMain, "aws_budgets_budget", "bedrock");
    expect(budget).toMatch(/threshold\s*=\s*50\s+threshold_type\s*=\s*"PERCENTAGE"\s+notification_type\s*=\s*"ACTUAL"/);
    expect(budget).toMatch(/threshold\s*=\s*100\s+threshold_type\s*=\s*"PERCENTAGE"\s+notification_type\s*=\s*"ACTUAL"/);
    expect(budget).toMatch(/threshold\s*=\s*80\s+threshold_type\s*=\s*"PERCENTAGE"\s+notification_type\s*=\s*"ACTUAL"/);
    expect(budget).toMatch(/threshold\s*=\s*100\s+threshold_type\s*=\s*"PERCENTAGE"\s+notification_type\s*=\s*"FORECASTED"/);
    expect(block(obsMain, "aws_ce_anomaly_monitor", "services")).toMatch(/monitor_type\s*=\s*"DIMENSIONAL"[\s\S]*monitor_dimension\s*=\s*"SERVICE"/);
    const sub = block(obsMain, "aws_ce_anomaly_subscription", "daily");
    expect(sub).toMatch(/frequency\s*=\s*"DAILY"/);
    expect(sub).toMatch(/type\s*=\s*"EMAIL"[\s\S]*address\s*=\s*var\.alert_email/);
    expect(sub).toMatch(/key\s*=\s*"ANOMALY_TOTAL_IMPACT_ABSOLUTE"[\s\S]*match_options\s*=\s*\["GREATER_THAN_OR_EQUAL"\][\s\S]*values\s*=\s*\["50"\]/);
    const alarm = block(obsMain, "aws_cloudwatch_metric_alarm", "hygiene_duration");
    expect(alarm).toMatch(/metric_name\s*=\s*"Duration"/);
    expect(alarm).toMatch(/statistic\s*=\s*"Average"/);
    expect(alarm).toMatch(/threshold\s*=\s*120000\b/);
    expect(alarm).toMatch(/evaluation_periods\s*=\s*local\.sustained_periods\b/);
    expect(alarm).toMatch(/datapoints_to_alarm\s*=\s*local\.sustained_datapoints\b/);
    expect(alarm).not.toMatch(/ok_actions|insufficient_data_actions/);
    expect(code("envs/prod/main.tf")).toMatch(/hygiene_function_name\s*=\s*module\.github_app_broker\.function_names\["hygiene"\]/);
  });

  // The 12-26 spiral: AsyncEventAge climbed past 10 min hours before events dropped at 6 h, and the DLQ inflow hit
  // 1,679/h while the visible-messages DLQ alarm (in ALARM since 12-25) stayed silent.
  it("alerts on a building hygiene async backlog (AsyncEventAge) and on hourly DLQ inflow", () => {
    const age = block(obsMain, "aws_cloudwatch_metric_alarm", "hygiene_async_event_age");
    expect(age).toMatch(/count\s*=\s*var\.hygiene_function_name\s*==\s*null\s*\|\|\s*var\.hygiene_function_name\s*==\s*""\s*\?\s*0\s*:\s*1/);
    expect(age).toMatch(/namespace\s*=\s*"AWS\/Lambda"/);
    expect(age).toMatch(/metric_name\s*=\s*"AsyncEventAge"/);
    expect(age).toMatch(/dimensions\s*=\s*\{\s*FunctionName\s*=\s*var\.hygiene_function_name\s*\}/);
    expect(age).toMatch(/statistic\s*=\s*"Maximum"/);
    expect(age).toMatch(/period\s*=\s*300\b/);
    expect(age).toMatch(/evaluation_periods\s*=\s*2\b/);
    expect(age).toMatch(/datapoints_to_alarm\s*=\s*2\b/);
    expect(age).toMatch(/threshold\s*=\s*600000\b/);
    expect(age).toMatch(/comparison_operator\s*=\s*"GreaterThanOrEqualToThreshold"/);
    expect(age).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);
    expect(age).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);

    const dlq = block(obsMain, "aws_cloudwatch_metric_alarm", "hygiene_dlq_inflow");
    expect(dlq).toMatch(/count\s*=\s*var\.hygiene_dlq_name\s*==\s*null\s*\|\|\s*var\.hygiene_dlq_name\s*==\s*""\s*\?\s*0\s*:\s*1/);
    expect(dlq).toMatch(/namespace\s*=\s*"AWS\/SQS"/);
    expect(dlq).toMatch(/metric_name\s*=\s*"NumberOfMessagesSent"/);
    expect(dlq).toMatch(/dimensions\s*=\s*\{\s*QueueName\s*=\s*var\.hygiene_dlq_name\s*\}/);
    expect(dlq).toMatch(/statistic\s*=\s*"Sum"/);
    expect(dlq).toMatch(/period\s*=\s*3600\b/);
    expect(dlq).toMatch(/evaluation_periods\s*=\s*1\b/);
    expect(dlq).not.toMatch(/datapoints_to_alarm/);
    expect(dlq).toMatch(/threshold\s*=\s*60\b/);
    expect(dlq).toMatch(/comparison_operator\s*=\s*"GreaterThanOrEqualToThreshold"/);
    expect(dlq).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);
    expect(dlq).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);

    expect(variableDefault("modules/observability/variables.tf", "hygiene_dlq_name")).toBe("null");
    // Wired from the broker's real queue names (the queue is `<prefix>-hygiene-async-failures-dlq`), never a literal.
    expect(code("envs/prod/main.tf")).toMatch(
      /hygiene_dlq_name\s*=\s*one\(\[for q in module\.github_app_broker\.dlq_names : q if endswith\(q, "-hygiene-async-failures-dlq"\)\]\)/,
    );
    expect(code("modules/github-app-broker/main.tf")).toMatch(/name\s*=\s*"\$\{var\.name_prefix\}-\$\{each\.key\}-async-failures-dlq"/);
  });
});

describe("API host gp3 IOPS/throughput and edge/host saturation alarms", () => {
  const webMain = "modules/web-host/main.tf";
  const webVars = "modules/web-host/variables.tf";
  const webOut = "modules/web-host/outputs.tf";
  const obsMain = "modules/observability/main.tf";
  const obsVars = "modules/observability/variables.tf";

  it("provisions API host gp3 root volume with 6000 IOPS, 250 MiB/s throughput, ratio preconditions, and root_volume_id output", () => {
    expect(variableDefault(webVars, "root_volume_iops")).toBe("6000");
    expect(variableDefault(webVars, "root_volume_throughput")).toBe("250");
    expect(code(webVars)).toMatch(/var\.root_volume_iops\s*>=\s*3000\s*&&\s*var\.root_volume_iops\s*<=\s*16000/);
    expect(code(webVars)).toMatch(/var\.root_volume_throughput\s*>=\s*125\s*&&\s*var\.root_volume_throughput\s*<=\s*1000/);

    const api = block(webMain, "aws_instance", "api");
    expect(api).toMatch(/root_block_device\s*\{[\s\S]*?volume_type\s*=\s*"gp3"[\s\S]*?iops\s*=\s*var\.root_volume_iops\b[\s\S]*?throughput\s*=\s*var\.root_volume_throughput\b[\s\S]*?encrypted\s*=\s*true[\s\S]*?delete_on_termination\s*=\s*true/);
    expect(api).toMatch(/condition\s*=\s*var\.root_volume_iops\s*<=\s*var\.root_volume_gib\s*\*\s*500/);
    expect(api).toMatch(/condition\s*=\s*var\.root_volume_throughput\s*<=\s*var\.root_volume_iops\s*\*\s*0\.25/);

    expect(code(webOut)).toMatch(/output\s+"root_volume_id"\s*\{[\s\S]*?value\s*=\s*aws_instance\.api\.root_block_device\[0\]\.volume_id/);
  });

  it("defines count-guarded CloudFront 503/504, EC2 CPU/status-check, and EBS queue-length alarms wired in prod", () => {
    expect(variableDefault(obsVars, "api_instance_id")).toBe('""');
    expect(variableDefault(obsVars, "api_volume_id")).toBe('""');
    expect(variableDefault(obsVars, "site_503_error_rate_threshold")).toBe("1");
    expect(variableDefault(obsVars, "site_504_error_rate_threshold")).toBe("1");
    expect(variableDefault(obsVars, "api_cpu_threshold_percent")).toBe("85");
    expect(variableDefault(obsVars, "ebs_queue_length_threshold")).toBe("5");

    const specs = [
      {
        name: "site_503_error_rate",
        count: /count\s*=\s*var\.site_distribution_id == "" \? 0 : 1/,
        ns: "AWS/CloudFront",
        metric: "503ErrorRate",
        dims: /DistributionId\s*=\s*var\.site_distribution_id,\s*Region\s*=\s*"Global"/,
        stat: "Average",
        period: "60",
        evals: "5",
        datapoints: "3",
        threshold: /threshold\s*=\s*var\.site_503_error_rate_threshold\b/,
        op: "GreaterThanThreshold",
      },
      {
        name: "site_504_error_rate",
        count: /count\s*=\s*var\.site_distribution_id == "" \? 0 : 1/,
        ns: "AWS/CloudFront",
        metric: "504ErrorRate",
        dims: /DistributionId\s*=\s*var\.site_distribution_id,\s*Region\s*=\s*"Global"/,
        stat: "Average",
        period: "60",
        evals: "5",
        datapoints: "3",
        threshold: /threshold\s*=\s*var\.site_504_error_rate_threshold\b/,
        op: "GreaterThanThreshold",
      },
      {
        name: "api_cpu_high",
        count: /count\s*=\s*var\.api_instance_id == "" \? 0 : 1/,
        ns: "AWS/EC2",
        metric: "CPUUtilization",
        dims: /InstanceId\s*=\s*var\.api_instance_id/,
        stat: "Average",
        period: "300",
        evals: "3",
        datapoints: "3",
        threshold: /threshold\s*=\s*var\.api_cpu_threshold_percent\b/,
        op: "GreaterThanThreshold",
      },
      {
        name: "api_status_check_instance",
        count: /count\s*=\s*var\.api_instance_id == "" \? 0 : 1/,
        ns: "AWS/EC2",
        metric: "StatusCheckFailed_Instance",
        dims: /InstanceId\s*=\s*var\.api_instance_id/,
        stat: "Maximum",
        period: "60",
        evals: "2",
        datapoints: null,
        threshold: /threshold\s*=\s*1\b/,
        op: "GreaterThanOrEqualToThreshold",
      },
      {
        name: "api_ebs_queue_length",
        count: /count\s*=\s*var\.api_volume_id == "" \? 0 : 1/,
        ns: "AWS/EBS",
        metric: "VolumeQueueLength",
        dims: /VolumeId\s*=\s*var\.api_volume_id/,
        stat: "Average",
        period: "300",
        evals: "3",
        datapoints: "3",
        threshold: /threshold\s*=\s*var\.ebs_queue_length_threshold\b/,
        op: "GreaterThanThreshold",
      },
    ] as const;

    for (const s of specs) {
      const a = block(obsMain, "aws_cloudwatch_metric_alarm", s.name);
      expect(a, s.name).toMatch(s.count);
      expect(a, s.name).toMatch(new RegExp(`namespace\\s*=\\s*"${s.ns}"`));
      expect(a, s.name).toMatch(new RegExp(`metric_name\\s*=\\s*"${s.metric}"`));
      expect(a, s.name).toMatch(s.dims);
      expect(a, s.name).toMatch(new RegExp(`statistic\\s*=\\s*"${s.stat}"`));
      expect(a, s.name).toMatch(new RegExp(`period\\s*=\\s*${s.period}\\b`));
      expect(a, s.name).toMatch(new RegExp(`evaluation_periods\\s*=\\s*${s.evals}\\b`));
      if (s.datapoints !== null) {
        expect(a, s.name).toMatch(new RegExp(`datapoints_to_alarm\\s*=\\s*${s.datapoints}\\b`));
      }
      expect(a, s.name).toMatch(s.threshold);
      expect(a, s.name).toMatch(new RegExp(`comparison_operator\\s*=\\s*"${s.op}"`));
      expect(a, s.name).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);
      expect(a, s.name).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
      expect(a, s.name).not.toMatch(/ok_actions|insufficient_data_actions/);
    }

    const prodObs = /module\s+"observability"\s*\{([\s\S]*?)\n\}/.exec(code("envs/prod/main.tf"))?.[1] ?? "";
    expect(prodObs).toMatch(/api_instance_id\s*=\s*module\.web_host\.instance_id\b/);
    expect(prodObs).toMatch(/api_volume_id\s*=\s*module\.web_host\.root_volume_id\b/);
  });
});
