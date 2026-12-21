import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { hostProbe } from "./host-probes.ts";
import type { connectReleaseAWS } from "./live-release.ts";
import {
  brokerReservations, checkBrokerConcurrency, checkLiveLambdas, checkReleasePlan, lambdaHashes, releaseTargets,
  reviewerFunction, stateFunctions, type ReleaseMigration,
} from "./release-plan.ts";
import { orderedReleaseState, type ReleaseBundle, type ReleasePlan, type ReleaseState } from "./release-json.ts";
import {
  fileDigest, readReleasePins, releaseHosts, releasePhase, replaceReleasePin, requireRelease, writeReleaseFile,
  type ReleaseHost, type ReleasePins,
} from "./release-bundle.ts";

/** All privileged I/O goes through the authenticated operator session. */
export interface ReleaseSession extends Awaited<ReturnType<typeof connectReleaseAWS>> {
  migration?: ReleaseMigration;
  work: string;
  account: string;
  launch: string;
  receiptDir: string;
  state(): Promise<ReleaseState>;
  plan(path: string): Promise<ReleasePlan>;
  tofu(...args: string[]): Promise<void>;
  approve(phrase: string): Promise<void>;
  validate(): ReleaseBundle;
  record(phase: string, evidence?: Record<string, unknown>): void;
  signal: AbortSignal;
}

const pendingPath = (directory: string) => join(directory, "pending-install.json");

/** Shared across worktrees and commits. A lost send acknowledgement can leave a live installer with no ID. */
export function checkPendingInstall(directory: string): void {
  const path = pendingPath(directory);
  requireRelease(!lstatSync(path, { throwIfNoEntry: false }),
    `Unresolved host install: reconcile ${path} and SSM before retry (infra/AGENTS.md)`);
}

function startInstall(directory: string, evidence: object) {
  const path = pendingPath(directory);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(evidence) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(directory, "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

async function observeHosts(session: ReleaseSession, state: ReleaseState, pins: ReleasePins) {
  const targets = releaseTargets(state, session.account);
  await session.publicHealth();
  await session.siteReceipt(targets.site);
  const evidence = new Map<ReleaseHost, { probe: string; original: string }>();
  for (const host of releaseHosts) {
    const pin = pins[host];
    const sums = await session.archive(targets.artifacts, host, pin, false);
    const probe = hostProbe(host, pin.version, sums);
    const original = await session.remote(targets.ids[host], probe);
    requireRelease(/^[a-f0-9]{64}  \/etc\/shrincs\/(api|train)\.env$/.test(original), `Missing ${host} configuration checksum`);
    evidence.set(host, { probe, original });
    console.log("Verified", host, targets.ids[host], pin.version, pin.sha256);
  }
  return { targets, evidence };
}

/** Verify from fresh state and immutable archives, independently of any earlier activation checks. */
export async function verifyRelease(session: ReleaseSession, bundle: ReleaseBundle): Promise<void> {
  const pins = { ...bundle.before, ...bundle.packages };
  requireRelease(equal(readReleasePins(readFileSync(session.launch, "utf8")), pins), "Launch pins do not match the release");
  const state = await session.state();
  const { targets } = await observeHosts(session, state, pins);
  const expected = lambdaHashes(stateFunctions(state), bundle.zips);
  const live = await session.inventory(Object.keys(expected));
  checkLiveLambdas(expected, live);
  if (session.migration) checkBrokerConcurrency(state, live, "after");
  if (expected[reviewerFunction]) await session.reviewerGrant();
  if (bundle.packages["api-host"]) await session.backups(targets.backups, targets.ids["api-host"], false);
  console.log("Verified backend release", bundle.commit);
}

/** One approval binds the plan, host restart order and rollback pins to the observed baseline. */
export async function deployRelease(session: ReleaseSession, bundle: ReleaseBundle): Promise<void> {
  checkPendingInstall(session.receiptDir);
  const launchText = () => readFileSync(session.launch, "utf8");
  let text = launchText();
  const pins = readReleasePins(text);
  const changes = releaseHosts.filter(host => bundle.packages[host] && !equal(pins[host], bundle.packages[host]));
  const state = await session.state();
  const { ids, backups, artifacts } = releaseTargets(state, session.account);
  const baseline = lambdaHashes(stateFunctions(state));
  const names = Object.keys(baseline);
  const live = await session.inventory(names);
  checkLiveLambdas(baseline, live);
  const { migration } = session;
  if (migration) checkBrokerConcurrency(state, live, "before");
  const checkReviewer = async () => { if (live[reviewerFunction]) await session.reviewerGrant(); };
  const waitForBackup = () => session.backups(backups, ids["api-host"], true);
  const { evidence } = await releasePhase("live host and rollback checks", async () => {
    const observed = await observeHosts(session, state, pins);
    if (changes.includes("api-host")) await waitForBackup();
    return observed;
  });

  const variables = join(session.work, "next.tfvars");
  const saved = join(session.work, "release.plan");
  let target = text;
  for (const host of changes) target = replaceReleasePin(target, host, bundle.packages[host]!);
  writeFileSync(variables, target, { mode: 0o600 });
  await releasePhase("production plan", () => session.tofu("plan", "-input=false", `-var-file=${variables}`, `-out=${saved}`));
  const planHash = fileDigest(saved);
  session.record("planned", { plan_sha256: planHash });
  const expected = checkReleasePlan(await session.plan(saved), bundle, live, session.account, migration);
  await checkReviewer();
  await session.tofu("show", "-no-color", saved);
  console.log("Saved plan:", planHash, "commit:", bundle.commit);
  if (migration) {
    console.log("Review #118195 reserved concurrency migration:");
    for (const broker of brokerReservations) console.log(broker.name, broker.before, "->", broker.after);
  }
  console.log("After apply: upload, install, restart, verify and save pins in order:");
  for (const host of changes) console.log(host, ids[host], "rollback:", pins[host], "target:", bundle.packages[host]);
  const action = migration ? "MIGRATE BROKERS AND DEPLOY" : "DEPLOY";
  await session.approve(`${action} ${bundle.commit.slice(0, 10)}`);
  session.signal.throwIfAborted();
  session.record("approved", { plan_sha256: planHash, hosts: changes, migration });

  if (changes.includes("api-host")) await waitForBackup();
  requireRelease(equal(session.validate(), bundle) && launchText() === text, "Release inputs moved");
  await session.publicHealth();
  for (const [host, { probe, original }] of evidence) {
    requireRelease(await session.remote(ids[host], probe) === original, `${host} configuration moved`);
  }
  requireRelease(equal(await session.inventory(names), live), "Lambda concurrency or revision moved during review");
  await checkReviewer();
  requireRelease(fileDigest(saved) === planHash && launchText() === text, "Saved plan or launch pins changed");
  session.signal.throwIfAborted();
  await releasePhase("apply approved plan", () => session.tofu("apply", "-input=false", saved));
  await checkReviewer();
  const current = orderedReleaseState(await session.state());
  requireRelease(equal(current.outputs, state.outputs), "Deployment targets moved");
  const applied = await session.inventory(Object.keys(lambdaHashes(stateFunctions(current), bundle.zips)));
  checkLiveLambdas(expected, applied);
  if (migration) checkBrokerConcurrency(current, applied, "after");
  session.record("applied", { lambdas: expected, targets: ids });
  for (const host of changes) {
    const pin = bundle.packages[host]!;
    const sums = await session.archive(artifacts, host, pin, true);
    const { probe, original } = evidence.get(host)!;
    if (host === "api-host") await waitForBackup();
    await session.publicHealth();
    const unchanged = (matches: boolean, source: string) => {
      if (!matches) session.record("activation-drift", { host, source });
      requireRelease(matches, `Deployment changed before ${host} activation: ${source}`);
    };
    unchanged(await session.remote(ids[host], probe) === original, "host configuration");
    unchanged(equal(await session.inventory(names), applied), "Lambda inventory");
    unchanged(equal(orderedReleaseState(await session.state()), current), "OpenTofu state");
    unchanged(launchText() === text, "launch pins");
    await releasePhase(`install and verify ${host} ${pin.version}`, async () => {
      session.signal.throwIfAborted();
      const evidence = { host, instance: ids[host], pin, file_manifest_sha256: sums, plan_sha256: planHash };
      startInstall(session.receiptDir, { ...evidence, utc: new Date().toISOString(), commit: bundle.commit });
      session.record("installing", evidence);
      await session.remote(ids[host], `/usr/local/sbin/shrincs-install-release ${pin.version} ${pin.sha256}`,
        `${host} install`, commandId => session.record("install-submitted", { host, instance: ids[host], commandId }));
      session.record("installer-returned", { host });
      requireRelease(await session.remote(ids[host], hostProbe(host, pin.version, sums)) === original,
        `Check ${host} configuration after install`);
    });
    session.signal.throwIfAborted();
    requireRelease(launchText() === text, "Pins moved during installation; reconcile before retry");
    text = replaceReleasePin(text, host, pin);
    writeReleaseFile(session.launch, text);
    session.record("pin-saved", { host, pin });
    unlinkSync(pendingPath(session.receiptDir));
    await session.publicHealth();
  }
  await verifyRelease(session, bundle);
}
