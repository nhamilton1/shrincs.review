import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sha256Hex } from "../package/util.ts";
import { deployRelease, type ReleaseSession } from "../release/deploy-release.ts";
import { apiAuditProbe, backupJobsProbe, backupJobsWaitSeconds } from "../release/host-probes.ts";
import { archiveFileManifest, releaseRemote, verifyReplication, verifySnapshot } from "../release/live-release.ts";
import { releaseReceipt, withReleaseWorkspace } from "../release/operator-session.ts";
import { runReleaseProcess } from "../release/release-process.ts";
import { parseReleaseJson, parseReleaseManifest, releasePlan, releaseState, type ReleasePlan, type ReleaseState } from "../release/release-json.ts";
import {
  buildReleasePackages, checkLaunchPins, checkReleaseJobs, pinPrefixes, readReleasePins, releaseHosts,
  replaceReleasePin, type ReleasePins,
} from "../release/release-bundle.ts";
import {
  checkReleasePlan, checkReviewerUpdate, verdictBroker, verdictFunction,
  type LambdaInventory,
} from "../release/release-plan.ts";

const sha = "c".repeat(40);
const account = "0".repeat(12);
const baseline = `api_release_version = "aaaaaaaaaa" # API
api_release_sha256 = "${"1".repeat(64)}"
merge_train_release_version = "bbbbbbbbbb"
merge_train_release_sha256 = "${"2".repeat(64)}"
launch = true
`;
const target = { version: sha.slice(0, 10), sha256: "3".repeat(64) };
const prepared = replaceReleasePin(baseline, "api-host", target);
let work: string;
beforeEach(() => { work = mkdtempSync(join(tmpdir(), "release-test-")); });
afterEach(() => { rmSync(work, { recursive: true, force: true }); });

function fixture() {
  const bundle = {
    commit: sha, ci_run: 1, before: readReleasePins(baseline), packages: { "api-host": target } as Partial<ReleasePins>,
    launch_sha256: sha256Hex(Buffer.from(baseline)), zips: {} as Record<string, string>,
  };
  const variables: Record<string, unknown> = {
    account_id: account, region: "us-east-1", launch: true, enable_merge_train: true, merge_train_mode: "live", enable_github: false,
  };
  for (const host of releaseHosts) {
    for (const [field, value] of Object.entries(bundle.packages[host] ?? bundle.before[host])) {
      variables[`${pinPrefixes[host]}_release_${field}`] = value;
    }
  }
  const values = (entries: Record<string, unknown>) => Object.fromEntries(Object.entries(entries).map(([k, value]) => [k, { value }]));
  const plan = {
    variables: values(variables), resource_changes: [] as Array<ReleasePlan["resource_changes"][number]>,
    output_changes: {} as NonNullable<ReleasePlan["output_changes"]>,
  };
  const inventory: LambdaInventory = {};
  const state = {
    outputs: values({
      canonical_origin: "https://shrincs.review", merge_train_mode: "live",
      artifacts_bucket: `shrincs-review-artifacts-${account}`, backups_bucket: `shrincs-review-backups-${account}`,
      site_bucket: `shrincs-review-site-${account}`, api_host_instance_id: `i-${"a".repeat(17)}`,
      merge_train_instance_id: `i-${"b".repeat(17)}`,
    }), resources: [] as Array<ReleaseState["resources"][number]>,
  };
  for (const [name, file] of [[verdictFunction, "hygiene"], ["shrincs-review-hygiene", "hygiene"], [verdictBroker, "broker"]] as const) {
    const digest = sha256Hex(Buffer.from(file));
    const hash = Buffer.from(digest, "hex").toString("base64");
    bundle.zips[`${file}.zip`] = digest;
    inventory[name] = { hash, revision: "rev" };
    const attributes = { function_name: name, source_code_hash: hash, filename: `../../../dist/lambda/${file}.zip` };
    const resource = { mode: "managed", type: "aws_lambda_function" } as const;
    state.resources.push({ ...resource, instances: [{ attributes }] });
    plan.resource_changes.push({ ...resource, address: name, change: { before: attributes, after: attributes, actions: ["no-op"] } });
  }
  return { bundle, inventory, plan, state };
}

test("release JSON validates closed manifests and keeps all state evidence without echoing private values", () => {
  const { bundle, plan, state } = fixture();
  expect(parseReleaseManifest(JSON.stringify(bundle))).toEqual(bundle);
  for (const bad of [
    { ...bundle, ci_run: "1" }, { ...bundle, packages: { extra: target } },
    { ...bundle, before: { "api-host": target } }, { ...bundle, zips: { "a.zip": "private" } },
  ]) expect(() => parseReleaseManifest(JSON.stringify(bad))).toThrow(/^Invalid release manifest JSON$/);
  const raw = { ...state, serial: 14, lineage: "state-lineage" };
  expect(parseReleaseJson(releaseState, JSON.stringify(raw), "state")).toEqual(raw);
  expect(parseReleaseJson(releasePlan, JSON.stringify(plan), "plan")).toEqual(plan);
  for (const text of ["private{", JSON.stringify({ ...plan, resource_changes: [{ mode: "private" }] }),
    JSON.stringify({ ...plan, output_changes: { x: { actions: [] } } })]) {
    expect(() => parseReleaseJson(releasePlan, text, "plan")).toThrow(/^Invalid plan JSON$/);
  }
});

test("resume accepts only prepared pins, preserving comments and rejecting unrelated config edits", () => {
  const { bundle } = fixture();
  expect(prepared).toContain("# API");
  checkLaunchPins(prepared, bundle);
  for (const edited of [prepared.replace("true", "false"), prepared.replace("bbbbbbbbbb", "dddddddddd"),
    prepared + 'api_release_version = "dddddddddd"\n']) {
    expect(() => checkLaunchPins(edited, bundle)).toThrow();
  }
});

test("scope-only CI, failed matrix shards and missing aggregate checks never qualify", () => {
  const green = ["check-rust (cases)", "check-rust (clippy)", "check-e2e (1)", "check-unit (live)", "infra", "check"]
    .map(name => ({ name, conclusion: "success" }));
  checkReleaseJobs(green);
  expect(() => checkReleaseJobs([{ name: "push-scope", conclusion: "success" }])).toThrow();
  expect(() => checkReleaseJobs(green.slice(0, -1))).toThrow();
  green[0]!.conclusion = "skipped";
  expect(() => checkReleaseJobs(green)).toThrow(/check-rust/);
});

test("snapshot across midnight checks both start time and retention", async () => {
  const now = Date.parse("2026-06-01T00:05:00Z");
  let Key = "backups/web-snapshots/2026/05/31/api-20260531T235500Z.sqlite.zst";
  const list = async function* (_bucket: string, prefix: string) {
    if (Key.startsWith(prefix)) yield { Key };
  };
  const meta = { ContentLength: 100, ObjectLockMode: "GOVERNANCE", ObjectLockRetainUntilDate: new Date("2026-07-01") };
  const check = () => verifySnapshot("test", list, async () => meta, now);
  await check();
  meta.ObjectLockRetainUntilDate = new Date("2026-05-31");
  await expect(check()).rejects.toThrow(/retention/);
  Key = Key.replace("235500", "224500");
  await expect(check()).rejects.toThrow(/recent/);
});

test("replication requires a recent nonempty segment from this generation", async () => {
  const generation = "1234567890abcdef";
  let LastModified = new Date();
  const list = async function* (_bucket: string, prefix: string) {
    expect(prefix).toBe(`backups/web-wal/generations/${generation}/wal/`);
    yield { Key: `${prefix}empty.wal.lz4`, Size: 0, LastModified: new Date() };
    yield { Key: `${prefix}segment.wal.lz4`, Size: 100, LastModified };
  };
  await verifyReplication("test", generation, list);
  LastModified = new Date(Date.now() - 360_000);
  await expect(verifyReplication("test", generation, list)).rejects.toThrow(/No recent WAL/);
});

test("archive evidence is bound to the file list for the selected host version", () => {
  const dir = `api-host-${target.version}`;
  mkdirSync(join(work, dir));
  writeFileSync(join(work, dir, "SHA256SUMS"), "file list\n");
  const path = join(work, "archive.tgz");
  expect(spawnSync("tar", ["-czf", path, dir], { cwd: work }).status).toBe(0);
  expect(archiveFileManifest(path, "api-host", target.version)).toBe(sha256Hex(Buffer.from("file list\n")));
  expect(() => archiveFileManifest(path, "merge-train", target.version)).toThrow(/SHA256SUMS/);
});

test("cold audit retries only a timeout or empty reply on the same API process", () => {
  mkdirSync(join(work, "bin"));
  const bun = spawnSync("which", ["bun"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(bun, join(work, "bin/bun"));
  const script = `set -eu
pid=123
first=$1 second=$2 running=$3
sleep() { :; }
systemctl() { echo "$running"; }
curl() {
  case "$*" in *healthz*) return 0 ;; esac
  if test -s requests; then code=$second; else code=$first; fi
  echo audit >>requests
  case "$code" in
    0) echo '{"ok":true}' ;;
    1) echo '{"ok":false}' ;;
    2) echo invalid ;;
    *) return "$code" ;;
  esac
}
${apiAuditProbe}`;
  for (const [first, second, pid, attempts, success] of [
    [52, 0, 123, 2, true], [28, 0, 123, 2, true], [52, 52, 123, 2, false], [52, 0, 456, 2, false],
    [22, 0, 123, 1, false], [0, 0, 123, 1, true], [1, 0, 123, 1, false], [2, 0, 123, 1, false],
  ] as const) {
    const log = join(work, "requests");
    writeFileSync(log, "");
    const result = spawnSync("sh", ["-c", script, "check", String(first), String(second), String(pid)], { cwd: work });
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(attempts);
    expect(result.status === 0).toBe(success);
  }
});

test("backup check waits for running jobs but rejects snapshot failure, unknown states and timeout", () => {
  const run = (rounds: string, finish: string) => spawnSync("sh", ["-c", `set -eu
active_rounds=$1 finish=$2
sleep() { :; }
systemctl() {
  case "$*" in
    *LoadState*) echo loaded ;;
    *ActiveState*shrincs-snapshot)
      if [ "$n" -lt "$active_rounds" ]; then echo activating; else echo "$finish"; fi ;;
    *ActiveState*) echo inactive ;;
    *Result*) echo success ;;
  esac
}
${backupJobsProbe}`, "check", rounds, finish], { encoding: "utf8" });
  expect(run("0", "failed").status).not.toBe(0);
  expect(run("0", "unknown").status).not.toBe(0);
  expect(run(String(backupJobsWaitSeconds / 5 + 8), "inactive").status).not.toBe(0);
  // A 20-minute snapshot is within shrincs-snapshot.service's TimeoutStartSec=2400 and must not fail the release.
  expect(run("240", "inactive").stdout.trim()).toBe("240");
  expect(run("2", "inactive").stdout.trim()).toBe("2");
});

test("Rust overlaps Lambda and train packaging; a failed build blocks the API archive", async () => {
  const events: string[] = [];
  let finish!: () => void;
  const wait = new Promise<void>(ok => { finish = ok; });
  const run = async (name: string) => {
    events.push(name);
    if (name === "Rust API build") {
      await wait;
      throw new Error("compiler failed");
    }
    if (name === "Train archive") finish();
  };
  await expect(buildReleasePackages(sha, [...releaseHosts], true, undefined, undefined, run)).rejects.toThrow("compiler failed");
  expect(events).toEqual(["Rust API build", "Lambda bundles", "Train archive"]);
  events.length = 0;
  await buildReleasePackages(sha, [], true, undefined, undefined, run);
  expect(events).toEqual(["Lambda bundles"]);
});

test("plan checks each function sharing a zip and aggregates unsupported changes", () => {
  const { bundle, inventory, plan } = fixture();
  const check = () => checkReleasePlan(plan, bundle, inventory, account);
  expect(Object.keys(check())).toHaveLength(3);
  inventory[verdictBroker]!.hash = "out-of-band";
  expect(check).toThrow(/drift/);
  plan.resource_changes[2] = { ...plan.resource_changes[2]!, change: { actions: ["delete", "create"] } };
  plan.resource_changes.push({ mode: "managed", type: "aws_iam_role_policy", address: "iam.api", change: { actions: ["update"] } });
  plan.output_changes = { host_id: { actions: ["update"] } };
  expect(check).toThrow(/migration.*broker-train-verdict.*iam\.api.*host_id/s);
});

test("only Lambda zip changes and computed metadata pass the routine guard", () => {
  const { bundle, inventory, plan } = fixture();
  const resource = plan.resource_changes[0]!;
  const before = { ...resource.change.before, role: "original", timeout: 10, last_modified: "prior", publish: true };
  const after = { ...resource.change.after, role: "original", timeout: 10, publish: true };
  const change = {
    actions: ["update"] as const, before: { ...before, source_code_hash: "old" }, after,
    after_unknown: { last_modified: true, qualified_arn: true, version: true, layers: [], tracing_config: [{}] },
  };
  inventory[verdictFunction]!.hash = "old";
  const check = (diff: Partial<typeof resource.change>) => {
    plan.resource_changes[0] = { ...resource, change: { ...change, ...diff } };
    return checkReleasePlan(parseReleaseJson(releasePlan, JSON.stringify(plan), "plan"), bundle, inventory, account);
  };
  expect(check({})[verdictFunction]).toBe(resource.change.after?.source_code_hash);
  for (const field of ["role", "timeout", "environment", "filename", "runtime", "unknown_future_setting"]) {
    expect(() => check({ after: { ...after, [field]: "changed" } })).toThrow(/Lambda configuration/);
  }
  expect(() => check({ after_unknown: { ...change.after_unknown, environment: [{ variables: true }] } })).toThrow(/environment/);
  expect(() => check({ before: { ...change.before, source_code_hash: "drift" } })).toThrow(/live hash/);
});

test("even a deferred invocation grant must remain single-target and on the same role", () => {
  const name = "shrincs-review-auto-reviewer";
  const arn = `arn:aws:lambda:us-east-1:${account}:function:${name}`;
  const statement = { Action: "lambda:InvokeFunction", Effect: "Allow", Resource: arn, Sid: "AutoReviewerInvoke" };
  const policy = JSON.stringify({ Version: "2012-10-17", Statement: [statement] });
  const grant = { role: "shrincs-review-api-host", name: "auto-reviewer-invoke", policy };
  const fn = { arn, function_name: name };
  const update = { before: fn, after: { ...fn }, actions: ["update"] as const };
  const { plan } = fixture();
  plan.resource_changes.push(
    { mode: "data", type: "aws_iam_policy_document", address: "module.auto_reviewer[0].data.aws_iam_policy_document.api_invoke", change: { actions: ["read"] } },
    { mode: "managed", type: "aws_lambda_function", address: "module.auto_reviewer[0].aws_lambda_function.auto_reviewer", change: update },
  );
  const change = { before: grant, after: { ...grant }, actions: ["update"] as const, after_unknown: { policy: false } };
  const check = () => checkReviewerUpdate(plan, change, account);
  check();
  change.after.policy = policy.replace(arn, "*");
  expect(check).toThrow(/invocation policy/);
  change.after.policy = "";
  change.after_unknown.policy = true;
  check();
  update.after.function_name = "other";
  expect(check).toThrow(/deferred auto-reviewer/);
  update.after.function_name = name;
  change.after.role = "other";
  expect(check).toThrow(/identity changed/);
});

function simulation() {
  const { bundle, inventory, plan, state } = fixture();
  const launch = join(work, "launch.tfvars");
  const saved = join(work, "release.plan");
  writeFileSync(launch, baseline);
  const receipt = releaseReceipt(work, sha);
  const commands: string[][] = [];
  const installs: string[] = [];
  const session: ReleaseSession = {
    work, receiptDir: work, account, launch, record: receipt.record, signal: new AbortController().signal,
    state: async () => state, plan: async () => plan, validate: () => bundle,
    inventory: async () => inventory, reviewerGrant: async () => {}, backups: async () => {},
    siteReceipt: async () => {}, publicHealth: async () => {}, archive: async () => "0".repeat(64),
    remote: async (_id, command, _phase, submitted) => {
      if (command.includes("shrincs-install-release")) {
        installs.push(command);
        submitted?.("test-command");
        return "";
      }
      return `${"e".repeat(64)}  /etc/shrincs/${command.includes("api.env") ? "api" : "train"}.env`;
    },
    tofu: async (...args) => {
      commands.push(args);
      if (args[0] === "plan") writeFileSync(saved, "saved");
    },
    approve: vi.fn(async (phrase: string) => { expect(phrase).toBe(`DEPLOY ${target.version}`); }),
  };
  const run = () => deployRelease(session, bundle);
  return { session, run, saved, receipt, inventory, plan, state, commands, installs, text: () => readFileSync(launch, "utf8") };
}

function brokerMigration() {
  const sim = simulation();
  const broker = sim.plan.resource_changes.pop()!;
  sim.state.resources.pop();
  const hash = sim.inventory[verdictBroker]!.hash;
  const applied = structuredClone(sim.inventory);
  const current = structuredClone(sim.state);
  for (const [key, from, to] of [["train", 5, 2], ["reporter", 5, 3], ["train-verdict", 2, 8]] as const) {
    const name = `shrincs-review-broker-${key}`;
    const address = `module.github_app_broker.aws_lambda_function.broker["${key}"]`;
    const before = { ...broker.change.before, function_name: name, reserved_concurrent_executions: from };
    const after = { ...before, reserved_concurrent_executions: to };
    sim.plan.resource_changes.push({ ...broker, address, change: { actions: ["update"], before, after } });
    sim.state.resources.push({ mode: "managed", type: broker.type, instances: [{ attributes: before }] });
    current.resources.push({ mode: "managed", type: broker.type, instances: [{ attributes: after }] });
    sim.inventory[name] = { hash, revision: "same", reserved: from };
    applied[name] = { hash, revision: "same", reserved: to };
  }
  const didApply = () => sim.commands.at(-1)?.[0] === "apply";
  sim.session.state = async () => didApply() ? current : sim.state;
  sim.session.inventory = async () => structuredClone(didApply() ? applied : sim.inventory);
  sim.session.approve = vi.fn(async () => {});
  return { ...sim, applied };
}

test("broker reservations require the explicit migration and its own approval on the full saved plan", async () => {
  const sim = brokerMigration();
  await expect(sim.run()).rejects.toThrow(/Separate migration/);
  expect(sim.session.approve).not.toHaveBeenCalled();
  sim.session.migration = "broker-concurrency";
  await sim.run();
  expect(sim.session.approve).toHaveBeenCalledWith(`MIGRATE BROKERS AND DEPLOY ${target.version}`);
  expect(sim.commands.at(-1)).toEqual(["apply", "-input=false", sim.saved]);
  expect(sim.text()).toBe(prepared);
});

test("broker migration rejects partial sets, unknowns, other settings and unexpected counts", async () => {
  const sim = brokerMigration();
  sim.session.migration = "broker-concurrency";
  const verdict = sim.plan.resource_changes.pop()!;
  const change = verdict.change;
  for (const diff of [
    { actions: ["no-op"] as const }, { after_unknown: { reserved_concurrent_executions: true } },
    { after: { ...change.after, role: "other" } }, { after: { ...change.after, reserved_concurrent_executions: 9 } },
    { before: { ...change.before, reserved_concurrent_executions: 1 } },
  ]) {
    sim.plan.resource_changes.push({ ...verdict, change: { ...change, ...diff } });
    await expect(sim.run()).rejects.toThrow(/migration/);
    sim.plan.resource_changes.pop();
  }
  expect(sim.session.approve).not.toHaveBeenCalled();
});

test("broker concurrency drift without a revision change stops apply or host activation", async () => {
  const sim = brokerMigration();
  sim.session.migration = "broker-concurrency";
  sim.inventory[verdictBroker]!.reserved = 8;
  await expect(sim.run()).rejects.toThrow(/concurrency mismatch before/);
  expect(sim.commands).toEqual([]);
  sim.inventory[verdictBroker]!.reserved = 2;
  sim.session.approve = async () => { sim.inventory[verdictBroker]!.reserved = 4; };
  await expect(sim.run()).rejects.toThrow(/moved during review/);
  expect(sim.commands.at(-1)?.[0]).toBe("show");
  sim.inventory[verdictBroker]!.reserved = 2;
  sim.applied[verdictBroker]!.reserved = 2;
  sim.session.approve = async () => {};
  await expect(sim.run()).rejects.toThrow(/concurrency/);
  expect(sim.installs).toEqual([]);
  expect(sim.text()).toBe(baseline);
});

test("live code drift blocks planning and approval", async () => {
  const sim = simulation();
  sim.inventory[verdictFunction]!.hash = "unknown";
  await expect(sim.run()).rejects.toThrow(/Live Lambda hashes differ/);
  expect(sim.session.approve).not.toHaveBeenCalled();
  expect(sim.commands).toEqual([]);
});

test("revision changes during approval invalidate the plan", async () => {
  const sim = simulation();
  sim.session.inventory = vi.fn(async () => ({})).mockResolvedValueOnce(sim.inventory);
  await expect(sim.run()).rejects.toThrow(/revision moved/);
  expect(sim.commands.map(c => c[0])).toEqual(["plan", "show"]);
  expect(sim.text()).toBe(baseline);
});

test("approval cannot apply a substituted plan", async () => {
  const sim = simulation();
  sim.session.approve = async () => writeFileSync(sim.saved, "changed");
  await expect(sim.run()).rejects.toThrow(/Saved plan/);
  expect(sim.commands.map(c => c[0])).toEqual(["plan", "show"]);
});

test("an interruption during approval cannot apply or activate anything", async () => {
  const sim = simulation();
  const controller = new AbortController();
  sim.session.signal = controller.signal;
  sim.session.approve = async () => controller.abort();
  await expect(sim.run()).rejects.toThrow();
  expect(sim.commands.map(c => c[0])).toEqual(["plan", "show"]);
  expect(sim.installs).toEqual([]);
  expect(sim.text()).toBe(baseline);
});

function stateWithChecks() {
  const sim = simulation();
  const checks = [
    { object_kind: "var", config_addr: "var.region", status: "pass" },
    { object_kind: "resource", config_addr: "aws_instance.host", status: "pass", objects: [
      { object_addr: "aws_instance.host[0]", status: "pass" },
      { object_addr: "aws_instance.host[1]", status: "pass" },
    ] },
  ];
  const original = { ...sim.state, serial: 42, check_results: checks };
  const next = structuredClone(original);
  next.check_results.reverse();
  next.check_results[0]!.objects!.reverse();
  let reads = 0;
  sim.session.state = async () => parseReleaseJson(releaseState, JSON.stringify(++reads > 2 ? next : original), "state");
  return { ...sim, next };
}

test("independent OpenTofu reads may reorder check results and checked objects", async () => {
  const sim = stateWithChecks();
  await sim.run();
  expect(sim.installs).toHaveLength(1);
});

test.each(["status", "missing", "duplicate", "serial", "resource"])(
  "reordered checks still reject %s drift before installation", async change => {
    const sim = stateWithChecks();
    const objects = sim.next.check_results[0]!.objects!;
    if (change === "status") objects[0]!.status = "fail";
    if (change === "missing") objects.pop();
    if (change === "duplicate") objects.push(objects[0]!);
    if (change === "serial") sim.next.serial++;
    if (change === "resource") {
      const fn = sim.next.resources[0]!;
      sim.next.resources[0] = { ...fn, instances: [{ attributes: { ...fn.instances[0]!.attributes, timeout: 60 } }] };
    }
    await expect(sim.run()).rejects.toThrow(/before api-host activation: OpenTofu state/);
    const last = readFileSync(sim.receipt.path, "utf8").trim().split("\n").at(-1)!;
    expect(JSON.parse(last)).toMatchObject({ phase: "activation-drift", host: "api-host", source: "OpenTofu state" });
    expect(sim.installs).toEqual([]);
    expect(sim.text()).toBe(baseline);
  },
);

test("drift even during an idle backup check prevents install and pin save", async () => {
  const sim = simulation();
  let checks = 0;
  sim.session.backups = async () => { checks++; };
  sim.session.inventory = async () => checks >= 3 ? {} : sim.inventory;
  await expect(sim.run()).rejects.toThrow(/before api-host activation/);
  expect(sim.installs).toEqual([]);
  expect(sim.text()).toBe(baseline);
});

test("unhealthy public API after apply prevents a restart even with idle backups", async () => {
  const sim = simulation();
  sim.session.publicHealth = async () => {
    if (sim.commands.at(-1)?.[0] === "apply") throw new Error("unhealthy");
  };
  await expect(sim.run()).rejects.toThrow("unhealthy");
  expect(sim.installs).toEqual([]);
  expect(sim.text()).toBe(baseline);
});

test("API-only deploy applies the reviewed file and a fresh approval skips the verified host on resume", async () => {
  const sim = simulation();
  await sim.run();
  expect(sim.commands.at(-1)).toEqual(["apply", "-input=false", sim.saved]);
  expect(sim.text()).toBe(prepared);
  expect(existsSync(join(work, "pending-install.json"))).toBe(false);
  await sim.run();
  expect(sim.installs).toEqual([`/usr/local/sbin/shrincs-install-release ${target.version} ${target.sha256}`]);
  expect(sim.session.approve).toHaveBeenCalledTimes(2);
});

test("failed cold probe records the installation but never adopts an unverified pin", async () => {
  const sim = simulation();
  const remote = sim.session.remote;
  sim.session.remote = async (...args) => {
    if (sim.installs.length) throw new Error("audit failed");
    return remote(...args);
  };
  await expect(sim.run()).rejects.toThrow(/audit failed/);
  const events = readFileSync(sim.receipt.path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(events.at(-1).phase).toBe("installer-returned");
  expect(events.at(-2)).toMatchObject({ phase: "install-submitted", commandId: "test-command" });
  expect(events.at(-3).pin).toEqual(target);
  expect(statSync(sim.receipt.path).mode & 0o777).toBe(0o600);
  expect(sim.text()).toBe(baseline);
  await expect(sim.run()).rejects.toThrow(/Unresolved host install/);
  expect(sim.installs).toHaveLength(1);
});

test("lost install acknowledgement leaves a private marker and blocks a fresh attempt before planning", async () => {
  const sim = simulation();
  const remote = sim.session.remote;
  sim.session.remote = async (...args) => {
    if (args[1].includes("shrincs-install-release")) throw new Error("lost reply");
    return remote(...args);
  };
  await expect(sim.run()).rejects.toThrow("lost reply");
  const marker = join(work, "pending-install.json");
  expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ host: "api-host", pin: target });
  expect(statSync(marker).mode & 0o777).toBe(0o600);
  const retry = simulation();
  await expect(retry.run()).rejects.toThrow(/Unresolved host install/);
  expect(retry.commands).toEqual([]);
  expect(retry.installs).toEqual([]);
});

function fakeSSM(statuses: number[], controller = new AbortController()) {
  const calls: string[] = [];
  const bodies: string[] = [];
  const remote = releaseRemote({
    region: "us-east-1", credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    requestHandler: {
      async handle(request: { headers: Record<string, string>; body?: unknown }) {
        const method = request.headers["x-amz-target"]!.split(".").at(-1)!;
        calls.push(method);
        bodies.push(String(request.body ?? ""));
        const statusCode = statuses.shift() ?? 400;
        const data = statusCode !== 200 ? { __type: "InternalServerError", message: "private" }
          : method === "SendCommand" ? { Command: { CommandId: "test-id" } }
          : { CommandInvocations: [{ Status: "Success", CommandPlugins: [{ Status: "Success", Output: "done" }] }] };
        return { response: { statusCode, headers: {}, body: Readable.from([Buffer.from(JSON.stringify(data))]) } };
      },
    },
  }, controller.signal);
  return { calls, bodies, remote };
}

test("SSM commands time out after 20 minutes unless the caller allows longer, as the backup readiness wait does", async () => {
  const timeout = (body: string) => JSON.parse(body).Parameters.executionTimeout;
  const install = fakeSSM([200, 200]);
  await expect(install.remote("instance", "install")).resolves.toBe("done");
  expect(timeout(install.bodies[0]!)).toEqual(["1200"]);
  const backups = fakeSSM([200, 200]);
  await expect(backups.remote("instance", backupJobsProbe, "readiness", undefined, backupJobsWaitSeconds + 180)).resolves.toBe("done");
  expect(timeout(backups.bodies[0]!)).toEqual([String(backupJobsWaitSeconds + 180)]);
});

test("SSM retries transient reads but never resends a mutation, even after a server error", async () => {
  const sent = fakeSSM([500, 200]);
  await expect(sent.remote("instance", "install", "API install")).rejects.toThrow(/^Unknown API install outcome on instance; inspect SSM before retry$/);
  expect(sent.calls).toEqual(["SendCommand"]);
  const polled = fakeSSM([200, 500, 200]);
  await expect(polled.remote("instance", "install")).resolves.toBe("done");
  expect(polled.calls).toEqual(["SendCommand", "ListCommandInvocations", "ListCommandInvocations"]);
});

test("SSM reports the acknowledged install ID before an interrupted status read", async () => {
  const controller = new AbortController();
  const { remote, calls } = fakeSSM([200], controller);
  const submitted = vi.fn(() => controller.abort());
  await expect(remote("instance", "install", "API install", submitted)).rejects.toThrow(/inspect SSM before retry: test-id/);
  expect(submitted).toHaveBeenCalledWith("test-id");
  expect(calls).toEqual(["SendCommand"]);
});

test("a TERM-ignoring release process cannot strand logout or the private workspace", async () => {
  const controller = new AbortController();
  const logout = vi.fn();
  const ready = join(work, "ready");
  let workspace = "";
  const attempt = withReleaseWorkspace(work, vi.fn(), async dir => {
    workspace = dir;
    await runReleaseProcess("sh", ["-c", 'trap "" TERM; echo ready >ready; exec sleep 15'], {
      cwd: work, signal: controller.signal, graceMs: 100,
    });
  }, logout);
  await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
  controller.abort();
  await expect(attempt).rejects.toThrow(/interrupted/);
  expect(logout).toHaveBeenCalledOnce();
  expect(existsSync(workspace)).toBe(false);
}, 5000);

test("session removes private files on both apply failure and logout failure", async () => {
  for (const failLogout of [false, true]) {
    let path = "";
    const logout = vi.fn(() => { if (failLogout) throw new Error("logout failed"); });
    await expect(withReleaseWorkspace(work, vi.fn(), async dir => {
      path = dir;
      writeFileSync(join(dir, "registration.json"), "{}");
      throw new Error("apply failed");
    }, logout)).rejects.toThrow(failLogout ? "logout failed" : "apply failed");
    expect(logout).toHaveBeenCalledWith(path);
    expect(existsSync(path)).toBe(false);
  }
});
