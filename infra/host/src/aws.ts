// Minimal AWS clients for the API host: instance-role credentials (IMDSv2), S3 PutObject (via the S3 gateway
// endpoint, no proxy) and Secrets Manager GetSecretValue (through HTTPS_PROXY, the egress allow-list proxy).
// I/O goes through a `Fetch` port so the logic is testable with fakes.
import { createHash } from "node:crypto";
import { sign, type Credentials } from "./sigv4.ts";

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array | string; proxy?: string }) => Promise<{ status: number; text(): Promise<string> }>;

/** True when `host` matches a NO_PROXY entry (exact, `.suffix`, or `*`). */
export function bypassProxy(host: string, noProxy: string | undefined): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  for (const raw of (noProxy ?? "").split(",")) {
    const e = raw.trim().toLowerCase().replace(/:\d+$/, "");
    if (!e) continue;
    if (e === "*") return true;
    if (e.startsWith(".") ? h.endsWith(e) || h === e.slice(1) : h === e || h.endsWith(`.${e}`)) return true;
  }
  return false;
}

export function proxyFor(url: string, env: Record<string, string | undefined>): string | undefined {
  const u = new URL(url);
  if (bypassProxy(u.host, env.NO_PROXY ?? env.no_proxy)) return undefined;
  return (u.protocol === "https:" ? env.HTTPS_PROXY ?? env.https_proxy : env.HTTP_PROXY ?? env.http_proxy) || undefined;
}

/** Real transport: Bun's fetch with an explicit `proxy` (Bun supports it; Node ignores it). */
export function realFetch(env: Record<string, string | undefined>): Fetch {
  return async (url, init) => {
    const proxy = proxyFor(url, env);
    const res = await fetch(url, { method: init.method, headers: init.headers, body: init.body as never, signal: AbortSignal.timeout(20_000), ...(proxy ? { proxy } : {}) } as RequestInit);
    return { status: res.status, text: () => res.text() };
  };
}

const IMDS = "http://169.254.169.254";

/** Static credentials from the environment, else the instance role via IMDSv2 (never proxied). */
export async function getCredentials(f: Fetch, env: Record<string, string | undefined>): Promise<Credentials & { expiration?: string }> {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN || undefined };
  }
  const tokRes = await f(`${IMDS}/latest/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "300" } });
  if (tokRes.status !== 200) throw new Error(`IMDS token: HTTP ${tokRes.status}`);
  const token = (await tokRes.text()).trim();
  const h = { "x-aws-ec2-metadata-token": token };
  const roleRes = await f(`${IMDS}/latest/meta-data/iam/security-credentials/`, { method: "GET", headers: h });
  if (roleRes.status !== 200) throw new Error(`IMDS role: HTTP ${roleRes.status}`);
  const role = (await roleRes.text()).split("\n")[0]?.trim();
  if (!role || !/^[\w+=,.@-]+$/.test(role)) throw new Error("IMDS: no instance role");
  const credRes = await f(`${IMDS}/latest/meta-data/iam/security-credentials/${role}`, { method: "GET", headers: h });
  if (credRes.status !== 200) throw new Error(`IMDS credentials: HTTP ${credRes.status}`);
  const c = JSON.parse(await credRes.text()) as { AccessKeyId: string; SecretAccessKey: string; Token: string; Expiration: string };
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.Token, expiration: c.Expiration };
}

export interface AwsCtx {
  fetch: Fetch;
  region: string;
  credentials: Credentials;
  now?: () => Date;
}

export const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
export const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;

export function s3ObjectUrl(bucket: string, region: string, key: string): string {
  if (!BUCKET_RE.test(bucket) || bucket.includes("..")) throw new Error(`bad bucket name ${bucket}`);
  if (!REGION_RE.test(region)) throw new Error(`bad region ${region}`);
  if (!key || key.startsWith("/") || key.split("/").includes("..")) throw new Error(`bad key ${key}`);
  const path = key.split("/").map((s) => encodeURIComponent(s)).join("/");
  return `https://${bucket}.s3.${region}.amazonaws.com/${path}`;
}

export interface PutOptions {
  contentType?: string;
  cacheControl?: string;
  /** Object Lock: mode + retain-until (bucket policy requires GOVERNANCE, >= 30 days for snapshots). */
  lock?: { mode: "GOVERNANCE" | "COMPLIANCE"; retainUntil: Date };
  /** If-None-Match: * (do not overwrite). */
  ifNoneMatch?: boolean;
}

export async function s3Put(a: AwsCtx, bucket: string, key: string, body: Uint8Array, o: PutOptions = {}): Promise<void> {
  const url = s3ObjectUrl(bucket, a.region, key);
  const headers: Record<string, string> = {
    "content-type": o.contentType ?? "application/octet-stream",
    // Object Lock puts require an integrity header; send it always.
    "content-md5": createHash("md5").update(body).digest("base64"),
  };
  if (o.cacheControl) headers["cache-control"] = o.cacheControl;
  if (o.lock) {
    headers["x-amz-object-lock-mode"] = o.lock.mode;
    headers["x-amz-object-lock-retain-until-date"] = o.lock.retainUntil.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (o.ifNoneMatch) headers["if-none-match"] = "*";
  const signed = sign({ method: "PUT", url, headers, body, region: a.region, service: "s3", credentials: a.credentials, date: (a.now ?? (() => new Date()))() });
  const res = await a.fetch(url, { method: "PUT", headers: signed, body });
  if (res.status !== 200) throw new Error(`s3 PUT s3://${bucket}/${key}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}

export interface S3Listed {
  key: string;
  lastModified: Date;
}

const xmlText = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** ListObjectsV2 of the keys directly under `prefix` (delimiter `/`, so deeper "folders" are never returned), every page. */
export async function s3ListDirect(a: AwsCtx, bucket: string, prefix: string): Promise<S3Listed[]> {
  const base = s3ObjectUrl(bucket, a.region, "x").slice(0, -1);
  const out: S3Listed[] = [];
  let token: string | undefined;
  do {
    const q = new URLSearchParams({ "list-type": "2", prefix, delimiter: "/", "max-keys": "1000" });
    if (token) q.set("continuation-token", token);
    const url = `${base}?${q.toString()}`;
    const signed = sign({ method: "GET", url, headers: {}, region: a.region, service: "s3", credentials: a.credentials, date: (a.now ?? (() => new Date()))() });
    const res = await a.fetch(url, { method: "GET", headers: signed });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`s3 LIST s3://${bucket}/${prefix}: HTTP ${res.status} ${text.slice(0, 300)}`);
    for (const m of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1];
      const lm = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(m[1]!)?.[1];
      const t = lm ? new Date(lm) : undefined;
      if (key && t && !Number.isNaN(t.getTime())) out.push({ key: xmlText(key), lastModified: t });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(text) ? /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(text)?.[1] : undefined;
    if (token) token = xmlText(token);
  } while (token);
  return out;
}

const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** DeleteObjects (at most 1000 keys, quiet mode). Returns the keys S3 reported as not deleted. */
export async function s3DeleteBatch(a: AwsCtx, bucket: string, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  if (keys.length > 1000) throw new Error("s3 DeleteObjects takes at most 1000 keys");
  for (const k of keys) s3ObjectUrl(bucket, a.region, k);
  const url = `${s3ObjectUrl(bucket, a.region, "x").slice(0, -1)}?delete=`;
  const body = new TextEncoder().encode(`<Delete><Quiet>true</Quiet>${keys.map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join("")}</Delete>`);
  const headers = { "content-type": "application/xml", "content-md5": createHash("md5").update(body).digest("base64") };
  const signed = sign({ method: "POST", url, headers, body, region: a.region, service: "s3", credentials: a.credentials, date: (a.now ?? (() => new Date()))() });
  const res = await a.fetch(url, { method: "POST", headers: signed, body });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`s3 DeleteObjects s3://${bucket}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return [...text.matchAll(/<Error>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Error>/g)].map((m) => xmlText(m[1]!));
}

export async function getSecretValue(a: AwsCtx, secretId: string): Promise<string> {
  const url = `https://secretsmanager.${a.region}.amazonaws.com/`;
  const body = JSON.stringify({ SecretId: secretId });
  const headers = { "content-type": "application/x-amz-json-1.1", "x-amz-target": "secretsmanager.GetSecretValue" };
  const signed = sign({ method: "POST", url, headers, body, region: a.region, service: "secretsmanager", credentials: a.credentials, date: (a.now ?? (() => new Date()))() });
  const res = await a.fetch(url, { method: "POST", headers: signed, body });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GetSecretValue ${secretId}: HTTP ${res.status} ${text.slice(0, 200)}`);
  const v = JSON.parse(text) as { SecretString?: string };
  if (typeof v.SecretString !== "string") throw new Error(`secret ${secretId} has no SecretString`);
  return v.SecretString;
}
