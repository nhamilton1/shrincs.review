// `site-deployer` (03 §2.3 A, T-25; owner decision: a dedicated Lambda whose role may only write the S3 site
// prefix and create CloudFront invalidations). One run:
//   read the `site-current` release → download site-current.json, spill site.tgz to /tmp and download its Sigstore
//   bundle → check the digest → verify the attestation (attestation.ts) → require the new commit to be AHEAD of the
//   last deployed one (GitHub compare API) → unpack safely (untar.ts) → upload changed objects (assets first, HTML
//   last) → delete stale objects → invalidate changed HTML paths → write `<prefix>_deploy/state.ndjson.gz` (CAS).
// All I/O goes through the ports below; main.ts wires them. Nothing here touches keys outside the site prefix,
// so the `data/` exports are never written or deleted.
import { createHash } from "node:crypto";
import type { gen } from "effect/Effect";
import { AttestationError, verifyAttestation, type LoadedRoots } from "./attestation.ts";
import type { DeployState } from "./state.ts";
import { DEFAULT_LIMITS, RESERVED_TOP, UnpackError, scanTarGzMap, streamSelectedTarGz, type SiteFile, type TarGzInput, type UntarLimits } from "./untar.ts";

export type { DeployState } from "./state.ts";

export const POINTER_ASSET = "site-current.json";
export const SITE_ASSET = "site.tgz";
export const BUNDLE_ASSET = "site.tgz.sigstore.json";
export const MAIN_REF = "refs/heads/main";
export const MAX_POINTER_BYTES = 4096;
export const MAX_BUNDLE_BYTES = 1024 * 1024;
/** Preserve the asset cache for small edits. CloudFront's 1,000 free invalidation paths are per month, not per publish. */
export const MAX_INVALIDATION_PATHS = 50;
/** CloudFront allows at most 15 active wildcard invalidation paths per distribution (shared across requests and retained invalidation objects). */
export const MAX_WILDCARD_INVALIDATION_PATHS = 15;
/** CloudFront allows at most 3,000 exact invalidation paths per CreateInvalidation request. */
export const MAX_INVALIDATION_PATHS_PER_REQUEST = 3000;
/** Paths whose caches a site deploy must never invalidate (API snapshots and immutable hashed assets). */
const PROTECTED_INVALIDATION_PREFIXES = ["/api/", "/data/api/", "/_astro/"] as const;
/** Root files and protocol mirrors that stay exact even when a large deploy collapses directories to wildcards. */
const EXACT_COLLAPSED_PATHS = new Set(["/", "/index.html", "/protocol.txt", "/swarm/protocol.txt", "/data/content-manifest.json", "/data/ssr-assets.json"]);
/** First path segments never collapsed to a wildcard (`data/` holds API exports). */
const NEVER_COLLAPSE_SEGMENTS = new Set(["api", "_astro", "data"]);
/** Bounded concurrency for parallel S3 PutObject uploads so large static builds stay well within Lambda's 300 s timeout. */
export const PUT_CONCURRENCY = 48;
/** Minimum S3 retention window (7 days, matching CloudFront node_ssr max_ttl) for retired CSS/font assets so CloudFront-cached SSR HTML never 404s a rotated asset (ADR 0050). */
export const RETIRED_ASSET_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReleaseAsset {
  id: number;
  name: string;
  size: number;
  /** Login of the account that uploaded the asset (GitHub `uploader.login`). */
  uploader?: string;
}

/** site-publish uploads with GITHUB_TOKEN, so every asset's uploader is the Actions bot (UNVERIFIED login form). */
export const PUBLISH_UPLOADER = "github-actions[bot]";

/**
 * Handle to a downloaded archive (typically spilled to `/tmp` rather than buffered in V8 heap).
 * Callers MUST invoke `cleanup()` in a `finally`/release block so warm Lambda containers never leak `/tmp`.
 */
export interface DownloadedArchive {
  /** SHA-256 hex digest computed while streaming the archive bytes. */
  readonly digest: string;
  /** Compressed byte count written. */
  readonly bytes: number;
  /** Source usable across multiple streaming passes (`scanTarGzMap` + assets + HTML). */
  readonly source: TarGzInput;
  /** Idempotently remove any backing temporary file. */
  cleanup(): Promise<void>;
}

/** GitHub, through `broker-deployer` (contents:read) while the repo is private. */
export interface GithubPort {
  /** The release with this tag, or undefined when there is none. */
  getRelease(tag: string): Promise<{ assets: ReleaseAsset[] } | undefined>;
  /** Asset bytes; implementations must stop reading past `maxBytes` and throw. */
  downloadAsset(asset: ReleaseAsset, maxBytes: number): Promise<Uint8Array>;
  /**
   * Optional streaming download to disk (e.g. `/tmp`), hashing SHA-256 on the fly and enforcing `maxBytes`
   * before exhausting `/tmp`. Used for `site.tgz` so a 2 GiB archive is never held in V8 RAM.
   */
  downloadAssetToFile?(asset: ReleaseAsset, maxBytes: number): Promise<DownloadedArchive>;
  /** `GET /repos/{repo}/compare/{base}...{head}` → `status`. */
  compare(base: string, head: string): Promise<"ahead" | "behind" | "identical" | "diverged">;
  /**
   * Optional: the pointer's bytes read without the REST API (the release's public download link), or undefined
   * when that fails. Used only to skip a run when nothing changed; it can never cause a deploy, so it is not
   * checked against the uploader the way the API path is.
   */
  peekPointer?(): Promise<Uint8Array | undefined>;
}

/** S3, limited by the Lambda role to the site prefix. Keys passed in always start with that prefix. */
export interface StorePort {
  get(key: string): Promise<{ body: Uint8Array; etag: string } | undefined>;
  /** `ifMatch` undefined means create-only (`If-None-Match: *`). */
  putState(
    key: string,
    body: string | Uint8Array,
    ifMatch: string | undefined,
    opts?: { contentType?: string; contentEncoding?: string },
  ): Promise<void>;
  list(prefix: string): Promise<string[]>;
  put(obj: { key: string; body: Uint8Array; contentType: string; cacheControl: string; sha256: string }): Promise<void>;
  delete(keys: string[]): Promise<void>;
}

export interface CdnPort {
  invalidate(paths: string[], callerReference: string): Promise<void>;
}

export interface DeployConfig {
  repo: string;
  sitePrefix: string;
  releaseTag: string;
  workflowPath: string;
  /** Ref the attested build must come from (default refs/heads/main). */
  ref?: string;
  /** Rollback floor: the candidate must equal this commit or be ahead of it (MIN_SITE_SHA). */
  minSha?: string;
  /** Required uploader of the release assets; default PUBLISH_UPLOADER. */
  uploader?: string;
  limits?: UntarLimits;
}

export interface DeployDeps {
  github: GithubPort;
  store: StorePort;
  /** Drain started writes before rejecting a failed upload phase. */
  uploadPhase(files: readonly SiteFile[], put: (file: SiteFile) => Promise<void>): Promise<void>;
  /** Optional streaming upload phase for bounded-memory deployment of large archives (>4 GiB unpacked). */
  uploadStreamPhase?(files: AsyncIterable<SiteFile>, put: (file: SiteFile) => Promise<void>): Promise<void>;
  cdn: CdnPort;
  roots: LoadedRoots;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export type DeployResult =
  | { outcome: "deployed"; sha: string; uploaded: number; deleted: number; invalidated: number; deferred_invalidations?: number }
  | { outcome: "up-to-date"; sha: string }
  | { outcome: "no-release" }
  | { outcome: "rate-limited"; wait_ms: number }
  | { outcome: "rejected"; code: string; reason: string };

export class DeployError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

// ---------------------------------------------------------------- pure helpers

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  webmanifest: "application/manifest+json",
  map: "application/json",
  pdf: "application/pdf",
  sig: "application/octet-stream",
  minisig: "text/plain; charset=utf-8",
  pub: "text/plain; charset=utf-8",
};

export function contentType(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return (ext && TYPES[ext]) || "application/octet-stream";
}

export const isHtml = (path: string) => /\.html?$/i.test(path);
const HASHED_CONTENT_EXPORT_RE = /^data\/content\/[0-9a-f]{64}\.json$/;
/** Content-hashed assets whose filenames change whenever their bytes do (`_astro/*` bundles and `data/content/<sha256>.json` exports). */
export const isHashedAsset = (path: string) =>
  path.startsWith("_astro/") || HASHED_CONTENT_EXPORT_RE.test(path);
/** Hashed CSS and font assets retained for 24 hours after removal so CloudFront-cached SSR pages keep styling cleanly (ADR 0050). */
export const isRetainedSsrAsset = (path: string) =>
  (path.startsWith("_astro/") && (path.endsWith(".css") || path.endsWith(".woff2") || path.endsWith(".woff"))) ||
  path.startsWith("fonts/");
/** The two unversioned mirrors of protocol/protocol.txt; their URL bytes must change as soon as a release changes them. */
export const isProtocolMirror = (path: string) => path === "protocol.txt" || path === "swarm/protocol.txt";

export function cacheControl(path: string): string {
  // Bound mirror staleness to the same 60 s as HTML and the content manifest; publication also invalidates them.
  if (isProtocolMirror(path)) return "public, max-age=60, must-revalidate";
  if (isHtml(path) || path === "data/content-manifest.json" || path === "data/ssr-assets.json") return "public, max-age=60, must-revalidate";
  if (isHashedAsset(path)) return "public, max-age=31536000, immutable";
  return "public, max-age=300";
}

function encodePathSegment(segment: string): string {
  // CloudFront treats `*` as a wildcard character; encode it so a filename can never inject `/*`.
  return encodeURIComponent(segment).replaceAll("*", "%2A");
}

/** CloudFront paths that serve this HTML file. */
export function htmlPaths(path: string): string[] {
  const norm = path.replace(/^\/+/, "");
  const p = `/${norm.split("/").map(encodePathSegment).join("/")}`;
  if (norm === "index.html") return ["/", "/index.html"];
  if (norm.endsWith("/index.html")) {
    const dir = p.slice(0, -"index.html".length);
    return [dir, dir.slice(0, -1), p];
  }
  return [p, p.replace(/\.html?$/i, "")];
}

/** CloudFront paths to purge for a changed or deleted object; unrelated assets keep their cache. */
export function invalidationPaths(path: string): string[] {
  const norm = path.replace(/^\/+/, "");
  if (isHtml(norm)) return htmlPaths(norm);
  if (isProtocolMirror(norm) || norm === "data/content-manifest.json" || norm === "data/ssr-assets.json") return [`/${norm}`];
  return [];
}

function isProtectedInvalidationPath(path: string): boolean {
  if (path === "/api" || path === "/data/api" || path === "/_astro") return true;
  return PROTECTED_INVALIDATION_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function collapseInvalidationPath(path: string): string | undefined {
  if (isProtectedInvalidationPath(path)) return undefined;
  if (EXACT_COLLAPSED_PATHS.has(path)) return path;
  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0) return "/";
  // Keep single-segment paths exact (e.g. `/about`, `/tasks`, `/404`, `/404.html`): `/about/*` does not match `/about`.
  if (segments.length === 1 && !path.endsWith("/")) return path;
  const first = segments[0]!;
  if (NEVER_COLLAPSE_SEGMENTS.has(first)) return path;
  return `/${first}/*`;
}

/**
 * Expand changed relative paths into CloudFront invalidation paths. Small deploys stay exact; larger ones
 * collapse only the heaviest affected site sections into targeted `/<section>/*` prefixes (at most `maxWildcards`)
 * and keep overflow sections as exact paths so a bulk change never emits the whole-site `/*` wildcard (which
 * would purge `/api/v1/snapshot` and immutable `/_astro/*`), never exceeds CloudFront's 15-wildcard distribution
 * quota, and never silently drops changed paths.
 */
export function planInvalidationPaths(
  touchedRelPaths: readonly string[],
  maxPaths: number = MAX_INVALIDATION_PATHS,
  maxWildcards: number = MAX_WILDCARD_INVALIDATION_PATHS,
): string[] {
  const exact = [...new Set(touchedRelPaths.flatMap(invalidationPaths))]
    .filter((p) => !isProtectedInvalidationPath(p) && p !== "/*")
    .sort();
  if (exact.length <= maxPaths) return exact;
  const wildcardCap = Number.isNaN(maxWildcards) ? 0 : Math.max(0, Math.floor(maxWildcards));
  if (wildcardCap === 0) return exact;

  const forced = new Set<string>();
  const wildcardHits = new Map<string, number>();
  const collapsedByExact = new Map<string, string>();
  for (const path of exact) {
    const mapped = collapseInvalidationPath(path);
    if (mapped === undefined || mapped === "/*") continue;
    if (mapped.includes("*")) {
      wildcardHits.set(mapped, (wildcardHits.get(mapped) ?? 0) + 1);
      collapsedByExact.set(path, mapped);
    } else {
      forced.add(mapped);
    }
  }
  if (wildcardHits.size <= wildcardCap) {
    return [...new Set([...forced, ...wildcardHits.keys()])].sort();
  }

  const selectedWildcards = new Set(
    [...wildcardHits.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, wildcardCap)
      .map(([prefix]) => prefix),
  );
  const out = new Set<string>(forced);
  for (const prefix of selectedWildcards) out.add(prefix);
  for (const path of exact) {
    const collapsed = collapsedByExact.get(path);
    if (collapsed !== undefined && !selectedWildcards.has(collapsed)) {
      out.add(path);
    }
  }
  return [...out].sort();
}

/**
 * Split invalidation paths into CloudFront-compliant batches of at most `maxPaths` paths per request.
 * Fails closed when the plan exceeds CloudFront's `maxWildcards` distribution-wide active wildcard limit
 * instead of splitting wildcards across concurrent requests.
 */
export function chunkInvalidationBatches(
  paths: readonly string[],
  maxWildcards: number = MAX_WILDCARD_INVALIDATION_PATHS,
  maxPaths: number = MAX_INVALIDATION_PATHS_PER_REQUEST,
): string[][] {
  if (paths.length === 0) return [];
  let wildcardCount = 0;
  for (const p of paths) {
    if (p.includes("*")) wildcardCount++;
  }
  const wildcardCap = Number.isNaN(maxWildcards) ? 0 : Math.max(0, Math.floor(maxWildcards));
  if (wildcardCount > wildcardCap) {
    throw new RangeError(`cloudfront: planned ${wildcardCount} wildcard paths exceeds the ${wildcardCap} active wildcard limit`);
  }
  const sorted = [...paths].sort();
  const step = Math.max(1, Number.isFinite(maxPaths) ? Math.floor(maxPaths) : MAX_INVALIDATION_PATHS_PER_REQUEST);
  const batches: string[][] = [];
  for (let i = 0; i < sorted.length; i += step) {
    batches.push(sorted.slice(i, i + step));
  }
  return batches;
}

/** Deterministic CloudFront CallerReference hashing the batch paths for idempotent retries (<= 128 chars). */
export function invalidationCallerReference(pointer: Pick<Pointer, "sha" | "run_id">, batch: readonly string[]): string {
  const pathsHash = sha256(new TextEncoder().encode([...batch].join("\0"))).slice(0, 12);
  return `site-${pointer.sha}-${pointer.run_id}-${pathsHash}`;
}

/** True when a CloudFront error reports the per-distribution TooManyInvalidationsInProgress quota. */
export function isTooManyInvalidationsInProgress(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  for (const field of ["name", "Code", "code"] as const) {
    const value = record[field];
    if (typeof value === "string" && (value === "TooManyInvalidationsInProgress" || value.endsWith("#TooManyInvalidationsInProgress"))) {
      return true;
    }
  }
  if (typeof record.message === "string" && record.message.includes("TooManyInvalidationsInProgress")) {
    return true;
  }
  return false;
}

export function validatePrefix(prefix: string): string {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/$/.test(prefix)) throw new DeployError("config", `SITE_PREFIX ${JSON.stringify(prefix)} must be a relative key prefix ending in /`);
  if (prefix.split("/").some((s) => s === "." || s === "..")) throw new DeployError("config", "SITE_PREFIX may not contain . or ..");
  if (prefix === "data/" || prefix.startsWith("data/")) throw new DeployError("config", "SITE_PREFIX may not be inside data/");
  return prefix;
}

export interface Pointer {
  sha: string;
  run_id: number;
  digest: string; // sha256 hex
}

export function parsePointer(bytes: Uint8Array): Pointer {
  let j: { sha?: unknown; run_id?: unknown; digest?: unknown };
  try {
    j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new DeployError("pointer", `${POINTER_ASSET} is not JSON`);
  }
  if (typeof j.sha !== "string" || !/^[0-9a-f]{40}$/.test(j.sha)) throw new DeployError("pointer", "sha must be a 40-hex commit");
  if (typeof j.run_id !== "number" || !Number.isSafeInteger(j.run_id) || j.run_id <= 0) throw new DeployError("pointer", "run_id must be a positive integer");
  const m = typeof j.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(j.digest) : null;
  if (!m) throw new DeployError("pointer", "digest must be sha256:<64 hex>");
  return { sha: j.sha, run_id: j.run_id, digest: m[1]! };
}

function parseLegacyState(bytes: Uint8Array): DeployState {
  const s = JSON.parse(new TextDecoder().decode(bytes)) as {
    sha?: unknown;
    run_id?: unknown;
    digest?: unknown;
    deployed_at?: unknown;
    signed_at?: unknown;
    files?: unknown;
  };
  if (
    typeof s !== "object" ||
    s === null ||
    typeof s.sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(s.sha) ||
    typeof s.files !== "object" ||
    s.files === null ||
    Array.isArray(s.files)
  ) {
    throw new DeployError("state", "state.json is malformed");
  }
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(s.files as Record<string, unknown>)) {
    if (typeof v !== "string") throw new DeployError("state", "state.json is malformed");
    files.set(k, v);
  }
  return {
    sha: s.sha,
    run_id: typeof s.run_id === "number" ? s.run_id : 0,
    digest: typeof s.digest === "string" ? s.digest : "",
    deployed_at: typeof s.deployed_at === "string" ? s.deployed_at : "",
    ...(typeof s.signed_at === "string" ? { signed_at: s.signed_at } : {}),
    files,
  };
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------- the deploy

type DeployRejection = DeployError | AttestationError | UnpackError;
type DeployPortFailure = { readonly kind: "port"; readonly cause: unknown };

function isDeployRejection(error: unknown): error is DeployRejection {
  return error instanceof DeployError || error instanceof AttestationError || error instanceof UnpackError;
}

export async function deploy(cfg: DeployConfig, deps: DeployDeps, now: () => Date = () => new Date()): Promise<DeployResult> {
  // site-snapshot-source imports parsePointer before packages are installed and copies only handler/attestation/der/untar.
  const [Effect, stateCodec] = await Promise.all([import("effect/Effect"), import("./state.ts")]);
  const log = deps.log ?? (() => {});
  const result = await Effect.runPromise(Effect.result(Effect.gen(() => run(cfg, deps, now, log, Effect, stateCodec))));
  if (result._tag === "Success") return result.success;
  const error = result.failure;
  if (!isDeployRejection(error)) throw error.cause; // infrastructure failure: let Lambda retry / alarm
  const code = error instanceof UnpackError ? "unpack" : error.code;
  log("rejected", { code, reason: error.message });
  return { outcome: "rejected", code, reason: error.message };
}

function* run(
  cfg: DeployConfig, deps: DeployDeps, now: () => Date, log: NonNullable<DeployDeps["log"]>,
  Effect: typeof import("effect/Effect"),
  stateCodec: typeof import("./state.ts"),
): gen.Return<DeployResult, DeployRejection | DeployPortFailure> {
  const port = <A>(call: () => Promise<A>) => Effect.tryPromise({
    try: call,
    catch: (cause): DeployRejection | DeployPortFailure => isDeployRejection(cause) ? cause : { kind: "port", cause },
  });
  const validate = <A>(check: () => A) => Effect.try({
    try: check,
    catch: (error) => {
      if (isDeployRejection(error)) return error;
      throw error;
    },
  });
  const prefix = yield* validate(() => validatePrefix(cfg.sitePrefix));
  const stateKey = `${prefix}${RESERVED_TOP}/${stateCodec.STATE_KEY_NAME}`;
  const legacyStateKey = `${prefix}${RESERVED_TOP}/${stateCodec.LEGACY_STATE_KEY_NAME}`;
  const limits = cfg.limits ?? DEFAULT_LIMITS;

  // State first (S3, no GitHub call). Primary is streamed gzipped NDJSON (`state.ndjson.gz`); if absent on
  // first deploy after upgrade, fall back to legacy `state.json` and create `state.ndjson.gz` with If-None-Match: *.
  // When the public pointer equals the deployed one there is nothing to do, spending no GitHub API call.
  const prev = yield* port(() => deps.store.get(stateKey));
  let state: DeployState | undefined;
  let stateIfMatch: string | undefined;
  if (prev) {
    state = yield* port(() => stateCodec.decodeDeployStateNdjsonGz(prev.body));
    stateIfMatch = prev.etag;
  } else {
    const legacyPrev = yield* port(() => deps.store.get(legacyStateKey));
    if (legacyPrev) {
      state = yield* validate(() => parseLegacyState(legacyPrev.body));
      stateIfMatch = undefined;
    }
  }
  if (state && deps.github.peekPointer) {
    const peeked = yield* port(() => deps.github.peekPointer!().catch(() => undefined));
    let p: Pointer | undefined;
    try {
      p = peeked ? parsePointer(peeked) : undefined;
    } catch {
      p = undefined;
    }
    if (p && p.sha === state.sha && p.digest === state.digest) return { outcome: "up-to-date", sha: p.sha };
  }

  const release = yield* port(() => deps.github.getRelease(cfg.releaseTag));
  if (!release) return { outcome: "no-release" };
  const uploader = cfg.uploader ?? PUBLISH_UPLOADER;
  const asset = (name: string) => {
    const matches = release.assets.filter((a) => a.name === name);
    if (matches.length !== 1) throw new DeployError("release", `release ${cfg.releaseTag} must have exactly one ${name}`);
    // Pointer substitution: a person with contents:write can edit the release, but uploads made by hand show
    // that person as uploader, not the workflow's GITHUB_TOKEN.
    if (matches[0]!.uploader !== uploader) throw new DeployError("uploader", `${name} was uploaded by ${String(matches[0]!.uploader)}, not ${uploader}`);
    return matches[0]!;
  };
  const download = (name: string, limit: number) => port(() => deps.github.downloadAsset(asset(name), limit));
  const pointerBytes = yield* download(POINTER_ASSET, MAX_POINTER_BYTES);
  const pointer = yield* validate(() => parsePointer(pointerBytes));

  if (state && state.sha === pointer.sha && state.digest === pointer.digest) return { outcome: "up-to-date", sha: pointer.sha };

  // Stream `site.tgz` to `/tmp` (when supported by the port) while computing SHA-256 on the fly, and always
  // remove the temp file via `acquireUseRelease` on success, rejection, infrastructure failure, or interruption.
  const { digest, verified, next, changedPaths, uploaded } = yield* Effect.acquireUseRelease(
    port(async (): Promise<DownloadedArchive> => {
      const a = asset(SITE_ASSET);
      if (deps.github.downloadAssetToFile) {
        return deps.github.downloadAssetToFile(a, limits.maxCompressedBytes);
      }
      const bytes = await deps.github.downloadAsset(a, limits.maxCompressedBytes);
      return {
        digest: sha256(bytes),
        bytes: bytes.byteLength,
        source: bytes,
        cleanup: async () => {},
      };
    }),
    (archive) => Effect.gen(function* () {
      // Digest first (already computed while streaming), then the attestation binding digest, commit, run, workflow, ref.
      const digest = archive.digest;
      if (digest !== pointer.digest) return yield* Effect.fail(new DeployError("digest", `${SITE_ASSET} sha256 ${digest} does not match ${POINTER_ASSET} ${pointer.digest}`));
      const bundle = new TextDecoder().decode(yield* download(BUNDLE_ASSET, MAX_BUNDLE_BYTES));
      const verified = yield* validate(() => verifyAttestation(
        bundle,
        { repo: cfg.repo, workflowPath: cfg.workflowPath, ref: cfg.ref ?? MAIN_REF, digest, sha: pointer.sha, runId: pointer.run_id, subjectName: SITE_ASSET },
        deps.roots,
      ));
      log("attestation verified", { sha: verified.sha, run_id: verified.runId, signed_at: verified.signedAt.toISOString(), timestamps: verified.timestamps });

      // Rollback floor (MIN_SITE_SHA): holds even when state is missing.
      if (cfg.minSha && cfg.minSha !== pointer.sha) {
        const floor = cfg.minSha;
        const status = yield* port(() => deps.github.compare(floor, pointer.sha));
        if (status !== "ahead") return yield* Effect.fail(new DeployError("below-floor", `${pointer.sha} is ${status} relative to MIN_SITE_SHA ${floor}`));
      }

      // Only move forward along main. The same commit with a new digest (a rebuild, e.g. after SITE_ORIGIN changed)
      // is allowed; so is any commit ahead. Either way the workflow run must be newer than the deployed one, so an
      // edited pointer can't swap in an older attested build (run IDs only grow; re-runs keep their ID).
      if (state) {
        if (state.sha !== pointer.sha) {
          const status = yield* port(() => deps.github.compare(state.sha, pointer.sha));
          if (status !== "ahead") return yield* Effect.fail(new DeployError("not-ancestor", `${pointer.sha} is ${status} relative to deployed ${state.sha}`));
        }
        if (!(pointer.run_id > state.run_id)) return yield* Effect.fail(new DeployError("stale-run", `run ${pointer.run_id} is not newer than deployed run ${state.run_id}`));
        if (state.signed_at && verified.signedAt.getTime() < Date.parse(state.signed_at)) return yield* Effect.fail(new DeployError("stale-run", `attestation signed ${verified.signedAt.toISOString()} predates the deployed one (${state.signed_at})`));
      }

      // Pass 1: stream gunzip + tar validation & incremental SHA-256 hashing before any S3 write,
      // enforcing every T-25 path/type/size/count invariant without buffering the full decompressed tar.
      const next = yield* port(() => scanTarGzMap(archive.source, limits));
      const changedPaths: string[] = [];
      const changedAssets = new Set<string>();
      const changedHtml = new Set<string>();
      for (const [path, hash] of next) {
        if (state?.files.get(path) === hash) continue;
        changedPaths.push(path);
        if (isHtml(path)) changedHtml.add(path);
        else changedAssets.add(path);
      }

      // Pass 2 & 3: assets before HTML so a fresh page never points at an object that isn't there yet;
      // stream only changed entries with bounded concurrency, then release the spilled archive file.
      const putFile = (f: SiteFile) =>
        deps.store.put({ key: prefix + f.path, body: f.body, contentType: contentType(f.path), cacheControl: cacheControl(f.path), sha256: next.get(f.path)! });
      const uploadSelected = async (selected: ReadonlySet<string>) => {
        if (selected.size === 0) return;
        if (deps.uploadStreamPhase) {
          await deps.uploadStreamPhase(streamSelectedTarGz(archive.source, selected, limits), putFile);
          return;
        }
        const batch: SiteFile[] = [];
        for await (const f of streamSelectedTarGz(archive.source, selected, limits)) batch.push(f);
        await deps.uploadPhase(batch, putFile);
      };
      yield* port(() => uploadSelected(changedAssets));
      yield* port(() => uploadSelected(changedHtml));
      return { digest, verified, next, changedPaths, uploaded: changedAssets.size + changedHtml.size };
    }),
    (archive) => Effect.promise(() => archive.cleanup().catch(() => {})),
  );

  // Stale objects last. Never the deployer's own namespace, never outside the prefix.
  // When prior state exists, diff its recorded file map in memory instead of listing 100k+ S3 keys every run.
  // Only fall back to a full paginated S3 list on cold bootstrap when no prior state exists.
  // Retired `_astro/*.css`, `_astro/*.woff2`, `_astro/*.woff`, and `fonts/*` assets are retained for 24h
  // (ADR 0050) so CloudFront-cached SSR pages never 404 a rotated stylesheet or font.
  const reserved = `${prefix}${RESERVED_TOP}/`;
  const deployTime = now();
  const deployTimeMs = deployTime.getTime();
  const deployTimeIso = deployTime.toISOString();
  const nextRetired = new Map<string, string>();
  const stale: string[] = [];

  if (state?.retired_assets) {
    for (const [rel, retiredAt] of state.retired_assets) {
      if (next.has(rel)) continue;
      const retiredMs = Date.parse(retiredAt);
      if (!Number.isFinite(retiredMs) || deployTimeMs - retiredMs >= RETIRED_ASSET_RETENTION_MS) {
        const k = `${prefix}${rel}`;
        if (k.startsWith(prefix) && !k.startsWith(reserved)) stale.push(k);
      } else {
        nextRetired.set(rel, retiredAt);
      }
    }
  }

  let candidateRemoved: string[];
  if (state) {
    candidateRemoved = [];
    for (const rel of state.files.keys()) {
      if (!next.has(rel)) candidateRemoved.push(rel);
    }
  } else {
    candidateRemoved = (yield* port(() => deps.store.list(prefix)))
      .filter((k) => k.startsWith(prefix) && !k.startsWith(reserved) && !next.has(k.slice(prefix.length)))
      .map((k) => k.slice(prefix.length));
  }
  for (const rel of candidateRemoved) {
    if (isRetainedSsrAsset(rel)) {
      if (!nextRetired.has(rel)) nextRetired.set(rel, deployTimeIso);
      continue;
    }
    const k = `${prefix}${rel}`;
    if (k.startsWith(prefix) && !k.startsWith(reserved)) stale.push(k);
  }
  if (stale.length) yield* port(() => deps.store.delete(stale));

  // Snapshot-only refreshes can wait for the 60 s HTML and protocol-mirror TTL. Avoid purging the whole CDN every thirty minutes.
  const scheduledRefresh = verified.trigger === "schedule" && state?.sha === pointer.sha;
  const touched = scheduledRefresh ? [] : [...changedPaths, ...stale.map((k) => k.slice(prefix.length))];
  const paths = planInvalidationPaths(touched);

  // Invalidate BEFORE persisting state so a transient CloudFront failure leaves state unchanged and retries cleanly
  // (deployer runs at reserved_concurrency = 1). If CloudFront reports TooManyInvalidationsInProgress, defer those
  // invalidation paths and still persist state: all changed HTML/mirror/manifest files use
  // `public, max-age=60, must-revalidate` and `_astro/*` is immutable, so letting the short TTL expire avoids an
  // infinite re-upload + error-alarm loop.
  let invalidated = 0;
  let deferred = 0;
  for (const batch of chunkInvalidationBatches(paths)) {
    const ref = invalidationCallerReference(pointer, batch);
    const outcome = yield* Effect.result(port(() => deps.cdn.invalidate(batch, ref)));
    if (outcome._tag === "Success") {
      invalidated += batch.length;
      continue;
    }
    const cause = isDeployRejection(outcome.failure) ? outcome.failure : outcome.failure.cause;
    if (isTooManyInvalidationsInProgress(cause)) {
      deferred += batch.length;
      continue;
    }
    return yield* Effect.fail(outcome.failure);
  }
  if (deferred > 0) {
    log("invalidations-deferred", { sha: pointer.sha, run_id: pointer.run_id, paths: deferred });
  }
  const newState: DeployState = {
    sha: pointer.sha,
    run_id: pointer.run_id,
    digest,
    deployed_at: deployTimeIso,
    signed_at: verified.signedAt.toISOString(),
    files: next,
    ...(nextRetired.size > 0 ? { retired_assets: nextRetired } : {}),
  };
  const encodedState = yield* port(() => stateCodec.encodeDeployStateNdjsonGz(newState));
  yield* port(() => deps.store.putState(stateKey, encodedState, stateIfMatch, {
    contentType: stateCodec.STATE_CONTENT_TYPE,
    contentEncoding: stateCodec.STATE_CONTENT_ENCODING,
  }));
  const deferredFields = deferred > 0 ? { deferred_invalidations: deferred } : {};
  log("deployed", { sha: pointer.sha, uploaded, deleted: stale.length, invalidated, ...deferredFields });
  return { outcome: "deployed", sha: pointer.sha, uploaded, deleted: stale.length, invalidated, ...deferredFields };
}
