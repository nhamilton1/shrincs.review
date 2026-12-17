// Regression tests for mirror-cache (#55155): protocol mirrors refresh on publication and have an explicit lifetime.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import * as d from "../site-deployer/der.ts";
import { FULCIO, GITHUB_ACTIONS_ISSUER, IN_TOTO_PAYLOAD_TYPE, IN_TOTO_STATEMENT_V1, SLSA_PROVENANCE_V1, loadTrustedRoots, pae, type TrustedRoot } from "../site-deployer/attestation.ts";
import { BUNDLE_ASSET, POINTER_ASSET, SITE_ASSET, cacheControl, deploy, invalidationPaths, type DeployConfig, type DeployDeps, type GithubPort, type ReleaseAsset, type StorePort } from "../site-deployer/handler.ts";
import { makeTar, type SiteFile } from "../site-deployer/untar.ts";

const REPO = "shrincsnet/shrincs.review";
const WORKFLOW = ".github/workflows/site.yml";
const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";
const T0 = new Date("2026-12-10T12:00:00Z");
const MIN = 60_000;
const YEAR = 365 * 24 * 3600_000;

const ec = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const ECDSA_SHA256 = d.seq(d.oid("1.2.840.10045.4.3.2"));
const dn = (cn?: string) => (cn ? d.seq(d.set(d.seq(d.oid("2.5.4.3"), d.utf8(cn)))) : d.seq());
const ext = (id: string, value: Uint8Array, critical = false) => d.seq(d.oid(id), ...(critical ? [d.bool(true)] : []), d.octets(value));
let serial = 1;

interface CertSpec {
  subject?: string;
  issuer: string;
  issuerKey: KeyObject;
  publicKey: KeyObject;
  notBefore: Date;
  notAfter: Date;
  ca?: boolean;
  extensions?: Uint8Array[];
}

function makeCert(s: CertSpec): Uint8Array {
  const exts = [...(s.extensions ?? [])];
  if (s.ca) exts.push(ext("2.5.29.19", d.seq(d.bool(true)), true), ext("2.5.29.15", d.bitString(Uint8Array.of(0x06), 1), true));
  const spki = new Uint8Array(s.publicKey.export({ type: "spki", format: "der" }));
  const tbs = d.seq(d.ctx(0, d.int(2)), d.int(serial++), ECDSA_SHA256, dn(s.issuer), d.seq(d.utcTime(s.notBefore), d.utcTime(s.notAfter)), dn(s.subject), spki, d.ctx(3, d.seq(...exts)));
  return d.seq(tbs, ECDSA_SHA256, d.bitString(new Uint8Array(sign("sha256", tbs, s.issuerKey))));
}

const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
const sha256hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function makeCa(cn: string) {
  const root = ec();
  const inter = ec();
  const rootDer = makeCert({ subject: `${cn} root`, issuer: `${cn} root`, issuerKey: root.privateKey, publicKey: root.publicKey, notBefore: new Date(T0.getTime() - YEAR), notAfter: new Date(T0.getTime() + YEAR), ca: true });
  const interDer = makeCert({ subject: `${cn} intermediate`, issuer: `${cn} root`, issuerKey: root.privateKey, publicKey: inter.publicKey, notBefore: new Date(T0.getTime() - YEAR), notAfter: new Date(T0.getTime() + YEAR), ca: true });
  return { cn, root, inter, rootDer, interDer };
}

const FULCIO_CA = makeCa("test-fulcio");
const TSA = makeCa("test-tsa");
const TSA_LEAF = ec();
const TSA_LEAF_DER = makeCert({ subject: "test-tsa signer", issuer: "test-tsa intermediate", issuerKey: TSA.inter.privateKey, publicKey: TSA_LEAF.publicKey, notBefore: new Date(T0.getTime() - YEAR), notAfter: new Date(T0.getTime() + YEAR) });

const TRUSTED: TrustedRoot = {
  mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
  certificateAuthorities: [{ certChain: { certificates: [{ rawBytes: b64(FULCIO_CA.interDer) }, { rawBytes: b64(FULCIO_CA.rootDer) }] }, validFor: { start: "2025-01-01T00:00:00Z" } }],
  timestampAuthorities: [{ certChain: { certificates: [{ rawBytes: b64(TSA_LEAF_DER) }, { rawBytes: b64(TSA.interDer) }, { rawBytes: b64(TSA.rootDer) }] }, validFor: { start: "2025-01-01T00:00:00Z" } }],
  tlogs: [],
};
const ROOTS = loadTrustedRoots([TRUSTED]);

function leafCert(key: KeyObject, sha: string, runId: number) {
  const signer = `https://github.com/${REPO}/${WORKFLOW}@refs/heads/main`;
  const extensions = [
    ext("2.5.29.15", d.bitString(Uint8Array.of(0x80), 7), true),
    ext("2.5.29.37", d.seq(d.oid("1.3.6.1.5.5.7.3.3"))),
    ext("2.5.29.17", d.seq(d.tlv(0x86, new TextEncoder().encode(signer))), true),
    ext(FULCIO.issuer, d.utf8(GITHUB_ACTIONS_ISSUER)),
    ext(FULCIO.buildSignerUri, d.utf8(signer)),
    ext(FULCIO.runnerEnvironment, d.utf8("github-hosted")),
    ext(FULCIO.sourceRepositoryUri, d.utf8(`https://github.com/${REPO}`)),
    ext(FULCIO.sourceRepositoryDigest, d.utf8(sha)),
    ext(FULCIO.sourceRepositoryRef, d.utf8("refs/heads/main")),
    ext(FULCIO.buildConfigUri, d.utf8(signer)),
    ext(FULCIO.buildTrigger, d.utf8("push")),
    ext(FULCIO.runInvocationUri, d.utf8(`https://github.com/${REPO}/actions/runs/${runId}/attempts/1`)),
  ];
  return makeCert({ issuer: `${FULCIO_CA.cn} intermediate`, issuerKey: FULCIO_CA.inter.privateKey, publicKey: key, notBefore: new Date(T0.getTime() - MIN), notAfter: new Date(T0.getTime() + 10 * MIN), extensions });
}

function rfc3161(signature: Uint8Array, at: Date): Uint8Array {
  const sha256 = d.seq(d.oid("2.16.840.1.101.3.4.2.1"));
  const tstInfo = d.seq(d.int(1), d.oid("1.3.6.1.4.1.99999.1"), d.seq(sha256, d.octets(createHash("sha256").update(signature).digest())), d.int(serial++), d.generalizedTime(at));
  const attrs = [d.seq(d.oid("1.2.840.113549.1.9.3"), d.set(d.oid("1.2.840.113549.1.9.16.1.4"))), d.seq(d.oid("1.2.840.113549.1.9.4"), d.set(d.octets(createHash("sha256").update(tstInfo).digest())))];
  const sig = new Uint8Array(sign("sha256", d.tlv(0x31, ...attrs), TSA_LEAF.privateKey));
  const signerInfo = d.seq(d.int(1), d.seq(dn("test-tsa intermediate"), d.int(1)), sha256, d.tlv(0xa0, ...attrs), ECDSA_SHA256, d.octets(sig));
  const signedData = d.seq(d.int(3), d.set(sha256), d.seq(d.oid("1.2.840.113549.1.9.16.1.4"), d.ctx(0, d.octets(tstInfo))), d.set(signerInfo));
  return d.seq(d.oid("1.2.840.113549.1.7.2"), d.ctx(0, signedData));
}

function makeBundle(digest: string, sha: string, runId: number): string {
  const key = ec();
  const leafDer = leafCert(key.publicKey, sha, runId);
  const statement = {
    _type: IN_TOTO_STATEMENT_V1,
    subject: [{ name: SITE_ASSET, digest: { sha256: digest } }],
    predicateType: SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType: "https://actions.github.io/buildtypes/workflow/v1",
        externalParameters: { workflow: { ref: "refs/heads/main", repository: `https://github.com/${REPO}`, path: WORKFLOW } },
        resolvedDependencies: [{ uri: `git+https://github.com/${REPO}@refs/heads/main`, digest: { gitCommit: sha } }],
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement));
  const sig = new Uint8Array(sign("sha256", pae(IN_TOTO_PAYLOAD_TYPE, payload), key.privateKey));
  const vm = { certificate: { rawBytes: b64(leafDer) }, tlogEntries: [], timestampVerificationData: { rfc3161Timestamps: [{ signedTimestamp: b64(rfc3161(sig, T0)) }] } };
  return JSON.stringify({ mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: vm, dsseEnvelope: { payload: b64(payload), payloadType: IN_TOTO_PAYLOAD_TYPE, signatures: [{ sig: b64(sig), keyid: "" }] } });
}

class FakeGithub implements GithubPort {
  assets = new Map<string, Uint8Array>();
  status: Record<string, "ahead" | "behind" | "identical" | "diverged"> = {};
  async getRelease() {
    return { assets: [...this.assets.entries()].map(([name, b], i): ReleaseAsset => ({ id: i + 1, name, size: b.length, uploader: "github-actions[bot]" })) };
  }
  async downloadAsset(a: ReleaseAsset) {
    return this.assets.get(a.name)!;
  }
  async compare(base: string, head: string) {
    return this.status[`${base}...${head}`] ?? "diverged";
  }
  publish(o: { sha: string; runId: number; files: Record<string, string> }) {
    const tgz = gzipSync(makeTar(Object.entries(o.files).map(([name, body]) => ({ name: `./${name}`, body }))));
    const digest = sha256hex(tgz);
    this.assets.set(SITE_ASSET, tgz);
    this.assets.set(BUNDLE_ASSET, Buffer.from(makeBundle(digest, o.sha, o.runId)));
    this.assets.set(POINTER_ASSET, Buffer.from(JSON.stringify({ sha: o.sha, run_id: o.runId, digest: `sha256:${digest}` })));
  }
}

class FakeStore implements StorePort {
  objects = new Map<string, { body: Uint8Array; contentType?: string; cacheControl?: string; etag: string }>();
  private n = 0;
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { body: o.body, etag: o.etag } : undefined;
  }
  async putState(key: string, body: string, ifMatch: string | undefined) {
    const cur = this.objects.get(key);
    if (ifMatch === undefined ? cur !== undefined : cur?.etag !== ifMatch) throw new Error("PreconditionFailed");
    this.objects.set(key, { body: Buffer.from(body), etag: `e${++this.n}` });
  }
  async list(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
  async put(o: { key: string; body: Uint8Array; contentType: string; cacheControl: string }) {
    this.objects.set(o.key, { body: o.body, contentType: o.contentType, cacheControl: o.cacheControl, etag: `e${++this.n}` });
  }
  async delete(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }
}

const CFG: DeployConfig = { repo: REPO, sitePrefix: "site/", releaseTag: "site-current", workflowPath: WORKFLOW };
const now = () => T0;

function setup() {
  const github = new FakeGithub();
  const store = new FakeStore();
  const invalidations: { paths: string[]; ref: string }[] = [];
  const cdn = { invalidate: async (paths: string[], ref: string) => void invalidations.push({ paths, ref }) };
  const uploadPhase = async (files: readonly SiteFile[], put: (file: SiteFile) => Promise<void>) => {
    for (const f of files) await put(f);
  };
  const deps: DeployDeps = { github, store, uploadPhase, cdn, roots: ROOTS };
  return { github, store, cdn, invalidations, deps };
}

describe("mirror-cache (#55155)", () => {
  it("classifies protocol mirrors as short-lived revalidating text without changing unrelated assets", () => {
    expect(cacheControl("protocol.txt")).toBe("public, max-age=60, must-revalidate");
    expect(cacheControl("swarm/protocol.txt")).toBe("public, max-age=60, must-revalidate");
    expect(cacheControl("robots.txt")).toBe("public, max-age=300");
    expect(cacheControl("_astro/app.Ab12Cd34.css")).toBe("public, max-age=31536000, immutable");
    expect(cacheControl("index.html")).toBe("public, max-age=60, must-revalidate");
    expect(invalidationPaths("protocol.txt")).toEqual(["/protocol.txt"]);
    expect(invalidationPaths("swarm/protocol.txt")).toEqual(["/swarm/protocol.txt"]);
    expect(invalidationPaths("robots.txt")).toEqual([]);
  });

  it("refreshes changed protocol mirrors on publication and leaves unrelated asset caching alone", async () => {
    const s = setup();
    const common = { "index.html": "<h1>home</h1>", "robots.txt": "User-agent: *", "favicon.svg": "<svg/>", "_astro/app.Ab12Cd34.css": "a{}" };
    s.github.publish({
      sha: SHA1, runId: 4242,
      files: { ...common, "protocol.txt": "protocol 0.3.9", "swarm/protocol.txt": "protocol 0.3.9" },
    });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", uploaded: 6 });
    expect(s.store.objects.get("site/protocol.txt")!.cacheControl).toBe("public, max-age=60, must-revalidate");
    expect(s.store.objects.get("site/swarm/protocol.txt")!.cacheControl).toBe("public, max-age=60, must-revalidate");
    expect(s.store.objects.get("site/robots.txt")!.cacheControl).toBe("public, max-age=300");
    expect(s.store.objects.get("site/_astro/app.Ab12Cd34.css")!.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(s.invalidations[0]!.paths).toEqual(expect.arrayContaining(["/protocol.txt", "/swarm/protocol.txt", "/", "/index.html"]));
    expect(s.invalidations[0]!.paths).not.toEqual(expect.arrayContaining(["/robots.txt"]));
    expect(s.invalidations[0]!.paths).not.toEqual(expect.arrayContaining(["/favicon.svg"]));

    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({
      sha: SHA2, runId: 4243,
      files: { ...common, "protocol.txt": "protocol 0.3.10", "swarm/protocol.txt": "protocol 0.3.10" },
    });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", uploaded: 2, invalidated: 2 });
    expect(s.invalidations[1]!.paths).toEqual(["/protocol.txt", "/swarm/protocol.txt"]);
  });
});
