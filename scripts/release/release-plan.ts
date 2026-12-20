import { basename, dirname, resolve } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import {
  fileDigest, pinPrefixes, productionDir, releaseDist, releaseHosts, requireRelease,
} from "./release-bundle.ts";
import type { ReleaseBundle, ReleasePlan, ReleaseState } from "./release-json.ts";

export const reviewerFunction = "shrincs-review-auto-reviewer";
export const verdictFunction = "shrincs-review-train-verdict";
export const verdictBroker = "shrincs-review-broker-train-verdict";
export type LambdaInventory = Record<string, { hash: string; revision: string; reserved?: number }>;
export type ReleaseMigration = "broker-concurrency";
/** The complete, one-way #118195 migration. No caller-supplied addresses or limits. */
export const brokerReservations = [
  { key: "reporter", before: 5, after: 3 },
  { key: "train", before: 5, after: 2 },
  { key: "train-verdict", before: 2, after: 8 },
].map(broker => ({
  ...broker,
  name: `shrincs-review-broker-${broker.key}`,
  address: `module.github_app_broker.aws_lambda_function.broker["${broker.key}"]`,
}));
type Attributes = Record<string, unknown>;
type Change = ReleasePlan["resource_changes"][number]["change"];

/** Verify account-specific production outputs before issuing any host commands. */
export function releaseTargets(state: ReleaseState, account: string) {
  const output = (name: string) => {
    const value = state.outputs[name]?.value;
    requireRelease(typeof value === "string", `Missing production output: ${name}`);
    return value;
  };
  requireRelease(output("canonical_origin") === "https://shrincs.review" && output("merge_train_mode") === "live",
    "Expected launched production with live train");
  const bucket = (name: string) => {
    const value = output(`${name}_bucket`);
    requireRelease(value === `shrincs-review-${name}-${account}`, "Wrong release bucket");
    return value;
  };
  const ids = { "api-host": output("api_host_instance_id"), "merge-train": output("merge_train_instance_id") };
  requireRelease(new Set(Object.values(ids)).size === 2 && Object.values(ids).every(id => /^i-[0-9a-f]{17}$/.test(id)),
    "Invalid production host targets");
  return { ids, artifacts: bucket("artifacts"), backups: bucket("backups"), site: bucket("site") };
}

/** Read deployed functions from state, including multiple functions sharing one bundle. */
export function stateFunctions(state: ReleaseState): Attributes[] {
  return state.resources.filter(r => r.mode === "managed" && r.type === "aws_lambda_function")
    .flatMap(r => r.instances.map(i => i.attributes));
}

/** Reservation changes can leave the function revision and code hash untouched. */
export function checkBrokerConcurrency(state: ReleaseState, live: LambdaInventory, stage: "before" | "after") {
  const functions = stateFunctions(state);
  for (const broker of brokerReservations) {
    const fn = functions.find(f => f.function_name === broker.name);
    requireRelease(fn?.reserved_concurrent_executions === broker[stage] && live[broker.name]?.reserved === broker[stage],
      `Broker concurrency mismatch ${stage} migration: ${broker.name} expected ${broker[stage]} in state and AWS`);
  }
}

/** With no zip map, compare live code to prior state. With one, also bind every function to its exact file. */
export function lambdaHashes(functions: Attributes[], zips?: ReleaseBundle["zips"]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const { filename, function_name: name, source_code_hash: hash } of functions) {
    requireRelease(typeof name === "string" && name && !(name in hashes) && typeof hash === "string" && hash,
      "Missing or ambiguous Lambda inventory");
    if (zips) {
      requireRelease(typeof filename === "string", "Missing Lambda zip");
      const path = resolve(productionDir, filename);
      const digest = zips[basename(path)];
      requireRelease(dirname(path) === resolve(releaseDist, "lambda") && digest && /^[0-9a-f]{64}$/.test(digest),
        "Unexpected Lambda zip");
      requireRelease(Buffer.from(digest, "hex").toString("base64") === hash, `Lambda package mismatch: ${basename(path)}`);
    }
    hashes[name] = hash;
  }
  requireRelease(hashes[verdictFunction] && hashes[verdictBroker], "Migrate the isolated train verdict and broker before routine releases");
  return hashes;
}

/** Reject out-of-band code changes even on functions intended for an update. */
export function checkLiveLambdas(expected: Record<string, string>, live: LambdaInventory): void {
  const names = new Set([...Object.keys(expected), ...Object.keys(live)]);
  const different = [...names].filter(name => !expected[name] || expected[name] !== live[name]?.hash);
  requireRelease(!different.length, `Live Lambda hashes differ: ${different.join(", ")}`);
  console.log("Verified", names.size, "live Lambda hashes");
}

const reviewerArn = (account: string) => `arn:aws:lambda:us-east-1:${account}:function:${reviewerFunction}`;

/** Require exactly the one unqualified auto-reviewer invocation grant. */
export function checkReviewerPolicy(policy: unknown, account: string): void {
  requireRelease(equal(policy, { Version: "2012-10-17", Statement: [{
    Sid: "AutoReviewerInvoke", Action: "lambda:InvokeFunction", Effect: "Allow", Resource: reviewerArn(account),
  }] }), "Unexpected auto-reviewer invocation policy");
}

/** OpenTofu defers the document read on code updates. Bind it to the reviewed definition and target. */
export function checkReviewerUpdate(plan: ReleasePlan, change: Change, account: string): void {
  for (const grant of [change.before, change.after]) {
    requireRelease(grant?.role === "shrincs-review-api-host" && grant.name === "auto-reviewer-invoke",
      "Auto-reviewer grant identity changed");
  }
  checkReviewerPolicy(JSON.parse(String(change.before?.policy)), account);
  if (change.after_unknown?.policy !== true) {
    checkReviewerPolicy(JSON.parse(String(change.after?.policy)), account);
    return;
  }
  const source = resolve(productionDir, "../../modules/auto-reviewer/main.tf");
  requireRelease(fileDigest(source) === "56f3d97460d58c109f2bc166cadfcf83df49b2ab4852ee43e09751b18f009971",
    "Review the changed auto-reviewer policy definition before accepting a deferred update");
  const find = (address: string) => plan.resource_changes.find(r => r.address === `module.auto_reviewer[0].${address}`)?.change;
  const doc = find("data.aws_iam_policy_document.api_invoke");
  const fn = find("aws_lambda_function.auto_reviewer");
  const arn = reviewerArn(account);
  requireRelease(equal(doc?.actions, ["read"]) && fn && (equal(fn.actions, ["update"]) || equal(fn.actions, ["no-op"]))
    && fn.before?.arn === arn && (fn.after?.arn === undefined || fn.after.arn === arn)
    && fn.before.function_name === reviewerFunction && fn.after?.function_name === reviewerFunction,
    "Cannot establish the deferred auto-reviewer target");
  console.log("Deferred IAM document: API host invokes only", arn);
}

function containsUnknown(value: unknown): boolean {
  if (value === false) return false;
  if (value && typeof value === "object") return Object.values(value).some(containsUnknown);
  return true;
}

/** Only a changed local zip hash and provider-computed code metadata belong in a routine update. */
function lambdaBlockers(change: Change, liveHash: string | undefined): string[] {
  const before = change.before ?? {};
  const after = change.after ?? {};
  const unknown = change.after_unknown ?? {};
  const computed = new Set(["last_modified", "source_code_size", "code_sha256"]);
  if (before.publish === true) {
    for (const key of ["version", "qualified_arn", "qualified_invoke_arn"]) computed.add(key);
  }
  const blocked = [];
  if (!liveHash || before.source_code_hash !== liveHash || after.source_code_hash === liveHash) {
    blocked.push("expected code change from live hash");
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(unknown)])) {
    if (unknown[key] === true && computed.has(key) && after[key] === undefined) continue;
    if (Object.hasOwn(unknown, key) && containsUnknown(unknown[key])) {
      blocked.push(key);
    } else if (key !== "source_code_hash" && !equal(before[key], after[key])) {
      blocked.push(key);
    }
  }
  return blocked;
}

/** Collect migration blockers before prompting for approval of the actual saved plan. */
export function checkReleasePlan(plan: ReleasePlan, bundle: ReleaseBundle, live: LambdaInventory, account: string,
  migration?: ReleaseMigration) {
  const value = (key: string) => plan.variables[key]?.value;
  requireRelease(value("account_id") === account && value("region") === "us-east-1" && value("launch") === true
    && value("enable_merge_train") === true && value("merge_train_mode") === "live" && value("enable_github") === false,
    "Plan targets the wrong release environment");
  for (const host of releaseHosts) {
    const pin = bundle.packages[host] ?? bundle.before[host];
    for (const [field, expected] of Object.entries(pin)) {
      requireRelease(value(`${pinPrefixes[host]}_release_${field}`) === expected, "Incorrect saved release pins");
    }
  }
  const blockers: string[] = [];
  const functions: Attributes[] = [];
  const updating = new Set<string>();
  const pending = new Set(migration === "broker-concurrency" ? brokerReservations : []);
  for (const { mode, type, change, address, previous_address } of plan.resource_changes) {
    if (mode !== "managed") continue;
    const update = equal(change.actions, ["update"]);
    if ((change.importing !== undefined && change.importing !== null) || previous_address) {
      blockers.push(`import or move: ${address}`);
    } else if (!update && !equal(change.actions, ["no-op"])) {
      blockers.push(`${change.actions.join(",")}: ${address}`);
    } else if (update && address === "module.auto_reviewer[0].aws_iam_role_policy.api_invoke") {
      try {
        checkReviewerUpdate(plan, change, account);
      } catch {
        blockers.push(`unverified invocation grant: ${address}`);
      }
    } else if (type === "aws_lambda_function") {
      const name = change.after?.function_name;
      if (!change.after || typeof name !== "string" || change.before?.function_name !== name) {
        blockers.push(`Lambda identity changed: ${address}`);
        continue;
      }
      const broker = migration && brokerReservations.find(b => b.address === address);
      if (broker) {
        // No code, identity, other configuration or unknown values on the three migration targets.
        if (!update || !pending.delete(broker) || name !== broker.name
          || change.before.reserved_concurrent_executions !== broker.before
          || change.before.source_code_hash !== live[name]?.hash || live[name]?.reserved !== broker.before
          || containsUnknown(change.after_unknown ?? {})
          || !equal(change.after, { ...change.before, reserved_concurrent_executions: broker.after })) {
          blockers.push(`unexpected broker migration: ${address}`);
        }
      } else if (update) {
        const fields = lambdaBlockers(change, live[name]?.hash);
        if (fields.length) blockers.push(`Lambda configuration: ${address} (${fields.join(", ")})`);
        updating.add(name);
      }
      functions.push(change.after);
    } else if (update) blockers.push(`infrastructure update: ${address}`);
  }
  for (const broker of pending) blockers.push(`missing broker migration: ${broker.address}`);
  for (const [key, output] of Object.entries(plan.output_changes ?? {})) {
    if (!equal(output.actions, ["no-op"])) blockers.push(`output: ${key}`);
  }
  requireRelease(!blockers.length, `Separate migration required (infra/AGENTS.md):\n  ${blockers.sort().join("\n  ")}`);
  const expected = lambdaHashes(functions, bundle.zips);
  requireRelease(equal(Object.keys(live).sort(), Object.keys(expected).sort()), "Lambda inventory changed");
  for (const [name, { hash }] of Object.entries(live)) {
    if (hash === expected[name]) continue;
    requireRelease(updating.has(name), `Unplanned live Lambda drift: ${name}`);
    console.log("Lambda:", name, hash, "->", expected[name]);
  }
  return expected;
}
