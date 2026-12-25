import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, statSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as equal } from "node:util";
import { createGunzip } from "node:zlib";
import { IAMClient, GetRolePolicyCommand } from "@aws-sdk/client-iam";
import { LambdaClient, GetFunctionConcurrencyCommand, GetFunctionConfigurationCommand } from "@aws-sdk/client-lambda";
import {
  S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand, paginateListObjectsV2, type _Object,
} from "@aws-sdk/client-s3";
import { SSMClient, SendCommandCommand, ListCommandInvocationsCommand, type SSMClientConfig } from "@aws-sdk/client-ssm";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { fromSSO } from "@aws-sdk/credential-provider-sso";
import { sha256Hex } from "../package/util.ts";
import { backupJobsProbe, backupJobsWaitSeconds } from "./host-probes.ts";
import { fileDigest, releaseArchive, requireRelease, type ReleaseHost, type ReleasePin } from "./release-bundle.ts";
import { apiHealth, parseReleaseJson, ReleaseError, siteDeployment } from "./release-json.ts";
import {
  brokerReservations, checkReviewerPolicy, verdictBroker, verdictFunction, type LambdaInventory, type ReleaseMigration,
} from "./release-plan.ts";

type ListObjects = (bucket: string, prefix: string) => AsyncIterable<_Object>;
const minute = 60_000;

/** Snapshot names encode UTC start times, including the previous date just after midnight. */
export async function verifySnapshot(bucket: string, list: ListObjects,
  head: (key: string) => Promise<{ ContentLength?: number; ObjectLockMode?: string; ObjectLockRetainUntilDate?: Date }>,
  now = Date.now()): Promise<void> {
  const cutoff = now - 45 * minute;
  const dates = new Set([cutoff, now].map(t => new Date(t).toISOString().slice(0, 10)));
  let latest = "";
  for (const day of dates) {
    const prefix = `backups/web-snapshots/${day.replaceAll("-", "/")}/`;
    for await (const { Key } of list(bucket, prefix)) {
      if (!Key?.startsWith(prefix)) continue;
      const match = /^api-(\d{8})T(\d\d)(\d\d)(\d\d)Z\.sqlite\.zst$/.exec(Key.slice(prefix.length));
      if (!match || match[1] !== day.replaceAll("-", "")) continue;
      const stamp = Date.parse(`${day}T${match[2]}:${match[3]}:${match[4]}Z`);
      if (stamp >= cutoff && stamp <= now && Key > latest) latest = Key;
    }
  }
  requireRelease(latest, "No recent completed snapshot; repair backups before restarting the API");
  const obj = await head(latest);
  requireRelease((obj.ContentLength ?? 0) > 0 && ["GOVERNANCE", "COMPLIANCE"].includes(obj.ObjectLockMode ?? "")
    && obj.ObjectLockRetainUntilDate && obj.ObjectLockRetainUntilDate.getTime() > now + 86_400_000,
    "Snapshot empty or retention insufficient");
  console.log("Retained snapshot:", latest);
}

/** Exports are not backups. Require an actual WAL segment from the active generation. */
export async function verifyReplication(bucket: string, generation: string, list: ListObjects): Promise<void> {
  requireRelease(/^[0-9a-f]{16}$/.test(generation), "Missing active Litestream generation");
  const prefix = `backups/web-wal/generations/${generation}/wal/`;
  let latest = 0;
  for await (const obj of list(bucket, prefix)) {
    if (obj.Key?.startsWith(prefix) && obj.Key.endsWith(".wal.lz4") && (obj.Size ?? 0) > 0 && obj.LastModified) {
      latest = Math.max(latest, obj.LastModified.getTime());
    }
  }
  const age = Date.now() - latest;
  requireRelease(latest && age >= 0 && age <= 5 * minute, "No recent WAL upload from the active Litestream generation");
  console.log("Latest WAL upload:", new Date(latest).toISOString());
}

/** Hash just the authenticated file manifest without extracting the tree onto the admin machine. */
export function archiveFileManifest(path: string, host: ReleaseHost, version: string): string {
  const tar = spawnSync("tar", ["-xzOf", path, `${host}-${version}/SHA256SUMS`], { maxBuffer: 128 * 1024 * 1024 });
  requireRelease(tar.status === 0 && tar.stdout.length > 0, `Missing SHA256SUMS in ${host} archive`);
  return sha256Hex(tar.stdout);
}

/** Dispatch exactly once. Only status reads may retry; always save an acknowledged ID before polling. */
export function releaseRemote(config: SSMClientConfig, signal: AbortSignal) {
  const sender = new SSMClient({ ...config, maxAttempts: 1 });
  const reader = new SSMClient({ ...config, retryMode: "standard", maxAttempts: 3 });
  const options = () => ({ abortSignal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  return async function remote(instance: string, command: string, phase = "host check",
    submitted?: (commandId: string) => void, timeoutSeconds = 1200): Promise<string> {
    signal.throwIfAborted();
    const uncertain = `Unknown ${phase} outcome on ${instance}; inspect SSM before retry`;
    const sent = await sender.send(new SendCommandCommand({
      InstanceIds: [instance], DocumentName: "AWS-RunShellScript",
      Parameters: { commands: [`set -eu\n${command}`], executionTimeout: [String(timeoutSeconds)] },
    }), options()).catch(() => { throw new ReleaseError(uncertain); });
    const id = sent.Command?.CommandId;
    requireRelease(id, uncertain);
    if (submitted) {
      console.log(`${phase} on ${instance}: SSM ${id}`);
      submitted(id);
    }
    const interrupted = () => { throw new ReleaseError(`${uncertain}: ${id}`); };
    const deadline = performance.now() + (timeoutSeconds + 60) * 1000;
    let progress = performance.now() + 30_000;
    while (performance.now() < deadline) {
      if (signal.aborted) interrupted();
      const response = await reader.send(new ListCommandInvocationsCommand({
        CommandId: id, InstanceId: instance, Details: true,
      }), options()).catch(interrupted);
      const result = response.CommandInvocations?.[0];
      if (result && !["Pending", "InProgress", "Delayed"].includes(result.Status ?? "")) {
        requireRelease(result.Status === "Success" && result.CommandPlugins?.[0]?.Status === "Success",
          `${phase} failed: check SSM command ${id} on ${instance}`);
        return result.CommandPlugins[0].Output?.trim() ?? "";
      }
      if (performance.now() >= progress) {
        console.log(`Waiting for ${phase} on ${instance} (SSM ${id})`);
        progress = performance.now() + minute;
      }
      await delay(2000, undefined, { signal }).catch(interrupted);
    }
    return interrupted();
  };
}

/** Create clients only after login, with an explicit SSO provider and no fallback credential chain. */
export async function connectReleaseAWS(profile: string, account: string, role: string, work: string, signal: AbortSignal,
  migration?: ReleaseMigration) {
  const config = { region: "us-east-1", credentials: fromSSO({ profile }) };
  const options = { abortSignal: signal };
  const sts = new STSClient(config);
  const identity = await sts.send(new GetCallerIdentityCommand({}), options);
  const prefix = `arn:aws:sts::${account}:assumed-role/AWSReservedSSO_${role}_`;
  requireRelease(identity.Account === account && identity.Arn?.startsWith(prefix)
    && /^[0-9a-fA-F]{16}\/[^/]+$/.test(identity.Arn.slice(prefix.length)), "Unexpected AWS account or role");
  const s3 = new S3Client(config);
  const iam = new IAMClient(config);
  const lambda = new LambdaClient(config);
  const remote = releaseRemote(config, signal);

  async function inventory(names: string[]): Promise<LambdaInventory> {
    const live: LambdaInventory = {};
    const inspect = async (name: string) => {
      const result = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }), options);
      requireRelease(result.State === "Active" && result.LastUpdateStatus === "Successful"
        && result.RevisionId && result.CodeSha256, `Lambda not ready: ${name}`);
      const vars = result.Environment?.Variables;
      if (name === verdictFunction) {
        requireRelease(vars?.TRAIN_VERDICT_ONLY === "true" && vars.BROKER_FUNCTION_NAME === verdictBroker,
          "Train verdict isolation missing");
      }
      if (name === verdictBroker) {
        requireRelease(equal(JSON.parse(vars?.BROKER_SCOPE ?? "null"), { contents: "read", pull_requests: "read" }),
          "Unexpected verdict broker scope");
      }
      live[name] = { hash: result.CodeSha256, revision: result.RevisionId };
      if (migration === "broker-concurrency" && brokerReservations.some(b => b.name === name)) {
        const limit = await lambda.send(new GetFunctionConcurrencyCommand({ FunctionName: name }), options);
        requireRelease(limit.ReservedConcurrentExecutions !== undefined, `Missing broker concurrency: ${name}`);
        live[name].reserved = limit.ReservedConcurrentExecutions;
      }
    };
    for (let i = 0; i < names.length; i += 4) await Promise.all(names.slice(i, i + 4).map(inspect));
    return live;
  }

  async function reviewerGrant() {
    const result = await iam.send(new GetRolePolicyCommand({
      RoleName: "shrincs-review-api-host", PolicyName: "auto-reviewer-invoke",
    }), options);
    requireRelease(result.PolicyDocument, "Missing auto-reviewer policy");
    const json = result.PolicyDocument.trim();
    checkReviewerPolicy(JSON.parse(json.startsWith("{") ? json : decodeURIComponent(json)), account);
  }

  async function* list(bucket: string, prefix: string) {
    const pages = paginateListObjectsV2({ client: s3 }, { Bucket: bucket, Prefix: prefix }, options);
    for await (const page of pages) yield* page.Contents ?? [];
  }

  async function backups(bucket: string, instance: string, wait: boolean): Promise<void> {
    const rounds = wait
      ? await remote(instance, backupJobsProbe, "snapshot/export readiness (42 minute limit)", undefined, backupJobsWaitSeconds + 180)
      : "0";
    requireRelease(/^\d+$/.test(rounds), "Unknown backup readiness result");
    const generation = await remote(instance,
      "systemctl is-active --quiet litestream\ncat /var/lib/shrincs/.api.sqlite-litestream/generation");
    await verifyReplication(bucket, generation, list);
    await verifySnapshot(bucket, list, key => s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), options));
  }

  async function download(bucket: string, key: string, path: string) {
    const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), options);
    requireRelease(result.Body, "Missing release object");
    await pipeline(result.Body as Readable, createWriteStream(path, { mode: 0o600 }), { signal });
  }

  async function siteReceipt(bucket: string) {
    const path = join(work, "site.gz");
    await download(bucket, "site/_deploy/state.ndjson.gz", path);
    let header = "";
    const stream = createReadStream(path);
    try {
      for await (const chunk of stream.pipe(createGunzip())) {
        header += chunk.toString("utf8").split("\n", 1)[0];
        requireRelease(header.length <= 8192, "Oversize site receipt");
        if (chunk.includes(10)) break;
      }
    } finally {
      stream.destroy();
    }
    const receipt = parseReleaseJson(siteDeployment, header, "site deployment receipt");
    console.log("Independent site deployment:", receipt.sha, receipt.deployed_at);
  }

  async function archive(bucket: string, host: ReleaseHost, pin: ReleasePin, upload: boolean) {
    const key = `releases/${host}/${pin.version}.tar.gz`;
    if (upload) {
      const local = releaseArchive(host, pin.version);
      requireRelease(fileDigest(local) === pin.sha256, `Release archive changed: ${host}`);
      const body = createReadStream(local);
      try {
        await s3.send(new PutObjectCommand({
          Bucket: bucket, Key: key, Body: body, ContentLength: statSync(local).size, IfNoneMatch: "*",
          ChecksumSHA256: Buffer.from(pin.sha256, "hex").toString("base64"),
        }), options);
      } catch (error) {
        if (!(error instanceof Error && error.name === "PreconditionFailed")) throw error;
      } finally {
        body.destroy();
      }
    }
    const path = join(work, `${host}-${pin.version}.tar.gz`);
    await download(bucket, key, path);
    requireRelease(fileDigest(path) === pin.sha256, `Stored archive hash mismatch: ${key}`);
    return archiveFileManifest(path, host, pin.version);
  }

  async function publicHealth() {
    const response = await fetch("https://shrincs.review/api/v1/status", { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    const result = parseReleaseJson(apiHealth, await response.text(), "public API health");
    requireRelease(response.ok && result.mode === "normal" && ["task-api", "leasing"].every(name =>
      result.components.find(c => c.name === name)?.state === "ok"), "Public API or leasing unhealthy");
  }

  return { remote, inventory, reviewerGrant, backups, siteReceipt, archive, publicHealth };
}
