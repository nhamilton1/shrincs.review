// site-deployer: attestation verification, safe unpacking and the S3/CloudFront sync, with a test PKI built
// in-process (own Fulcio-like CA, TSA and transparency-log key). No network, no AWS, no GitHub.
import { createHash, generateKeyPairSync, sign, X509Certificate, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import * as d from "../site-deployer/der.ts";
import { AttestationError, FULCIO, GITHUB_ACTIONS_ISSUER, IN_TOTO_PAYLOAD_TYPE, IN_TOTO_STATEMENT_V1, SLSA_PROVENANCE_V1, certExtensions, loadTrustedRoots, pae, verifyAttestation, verifyInclusionProof, type InclusionProof, type TrustedRoot } from "../site-deployer/attestation.ts";
import { BUNDLE_ASSET, MAX_INVALIDATION_PATHS, MAX_INVALIDATION_PATHS_PER_REQUEST, MAX_WILDCARD_INVALIDATION_PATHS, POINTER_ASSET, PUT_CONCURRENCY, SITE_ASSET, cacheControl, chunkInvalidationBatches, contentType, deploy, htmlPaths, invalidationCallerReference, isHashedAsset, parsePointer, planInvalidationPaths, validatePrefix, type DeployConfig, type GithubPort, type ReleaseAsset, type StorePort } from "../site-deployer/handler.ts";
import { STATE_CONTENT_ENCODING, STATE_CONTENT_TYPE, STATE_KEY_NAME, decodeDeployStateNdjsonGz } from "../site-deployer/state.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS, makeTar, readTarGzEntry, safePath, scanTarGz, streamRawTar, streamSelectedTarGz, untarGz } from "../site-deployer/untar.ts";
import { DEFAULTS, MAX_INFLIGHT_UPLOAD_BYTES, OPTIONAL_ENV, REQUIRED_ENV, SITE_DOWNLOAD_TIMEOUT_MS, handler, loadBundledRoots, loadConfig, makeSiteDeployer, readCapped, storePort, uploadPhase, uploadStreamPhase } from "../site-deployer/main.ts";
import { measureSiteOutput } from "../../../scripts/ops/check-site-archive-limits.ts";
import { makeLogger } from "../lib/env.ts";
import { FakeCdn, FakeInvoker, MemoryObjectStore, fakeFetch, jsonResponse } from "../lib/fakes.ts";
import type { VersionedObjectStore } from "../lib/ports.ts";

// ---------------------------------------------------------------- test PKI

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
const OTHER_CA = makeCa("attacker");
const TSA = makeCa("test-tsa");
const TSA_LEAF = ec();
const TSA_LEAF_DER = makeCert({ subject: "test-tsa signer", issuer: "test-tsa intermediate", issuerKey: TSA.inter.privateKey, publicKey: TSA_LEAF.publicKey, notBefore: new Date(T0.getTime() - YEAR), notAfter: new Date(T0.getTime() + YEAR) });
const TLOG = ec();
const TLOG_SPKI = new Uint8Array(TLOG.publicKey.export({ type: "spki", format: "der" }));
const TLOG_ID = createHash("sha256").update(TLOG_SPKI).digest();

const TRUSTED: TrustedRoot = {
  mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
  certificateAuthorities: [{ certChain: { certificates: [{ rawBytes: b64(FULCIO_CA.interDer) }, { rawBytes: b64(FULCIO_CA.rootDer) }] }, validFor: { start: "2025-01-01T00:00:00Z" } }],
  timestampAuthorities: [{ certChain: { certificates: [{ rawBytes: b64(TSA_LEAF_DER) }, { rawBytes: b64(TSA.interDer) }, { rawBytes: b64(TSA.rootDer) }] }, validFor: { start: "2025-01-01T00:00:00Z" } }],
  tlogs: [{ publicKey: { rawBytes: b64(TLOG_SPKI), keyDetails: "PKIX_ECDSA_P256_SHA_256", validFor: { start: "2025-01-01T00:00:00Z" } }, logId: { keyId: b64(TLOG_ID) } }],
};
const ROOTS = loadTrustedRoots([TRUSTED]);

interface Identity {
  repo: string;
  workflow: string;
  ref: string;
  sha: string;
  runId: number;
  issuer: string;
  runner: string;
  trigger: string;
}
const identity = (over: Partial<Identity> = {}): Identity => ({ repo: REPO, workflow: WORKFLOW, ref: "refs/heads/main", sha: SHA1, runId: 4242, issuer: GITHUB_ACTIONS_ISSUER, runner: "github-hosted", trigger: "push", ...over });

function leafCert(id: Identity, key: KeyObject, ca = FULCIO_CA, validFrom = new Date(T0.getTime() - MIN), rawExtValues: Record<string, Uint8Array> = {}) {
  const fext = (oid: string, value: Uint8Array) => ext(oid, rawExtValues[oid] ?? value);
  const signer = `https://github.com/${id.repo}/${id.workflow}@${id.ref}`;
  const extensions = [
    ext("2.5.29.15", d.bitString(Uint8Array.of(0x80), 7), true),
    ext("2.5.29.37", d.seq(d.oid("1.3.6.1.5.5.7.3.3"))),
    ext("2.5.29.17", d.seq(d.tlv(0x86, new TextEncoder().encode(signer))), true),
    fext(FULCIO.issuer, d.utf8(id.issuer)),
    fext(FULCIO.buildSignerUri, d.utf8(signer)),
    fext(FULCIO.runnerEnvironment, d.utf8(id.runner)),
    fext(FULCIO.sourceRepositoryUri, d.utf8(`https://github.com/${id.repo}`)),
    fext(FULCIO.sourceRepositoryDigest, d.utf8(id.sha)),
    fext(FULCIO.sourceRepositoryRef, d.utf8(id.ref)),
    fext(FULCIO.buildConfigUri, d.utf8(signer)),
    fext(FULCIO.buildTrigger, d.utf8(id.trigger)),
    fext(FULCIO.runInvocationUri, d.utf8(`https://github.com/${id.repo}/actions/runs/${id.runId}/attempts/1`)),
  ];
  return makeCert({ issuer: `${ca.cn} intermediate`, issuerKey: ca.inter.privateKey, publicKey: key, notBefore: validFrom, notAfter: new Date(validFrom.getTime() + 10 * MIN), extensions });
}

function rfc3161(signature: Uint8Array, at: Date, tsaKey: KeyObject = TSA_LEAF.privateKey): Uint8Array {
  const sha256 = d.seq(d.oid("2.16.840.1.101.3.4.2.1"));
  const tstInfo = d.seq(d.int(1), d.oid("1.3.6.1.4.1.99999.1"), d.seq(sha256, d.octets(createHash("sha256").update(signature).digest())), d.int(serial++), d.generalizedTime(at));
  const attrs = [d.seq(d.oid("1.2.840.113549.1.9.3"), d.set(d.oid("1.2.840.113549.1.9.16.1.4"))), d.seq(d.oid("1.2.840.113549.1.9.4"), d.set(d.octets(createHash("sha256").update(tstInfo).digest())))];
  const sig = new Uint8Array(sign("sha256", d.tlv(0x31, ...attrs), tsaKey));
  const signerInfo = d.seq(d.int(1), d.seq(dn("test-tsa intermediate"), d.int(1)), sha256, d.tlv(0xa0, ...attrs), ECDSA_SHA256, d.octets(sig));
  const signedData = d.seq(d.int(3), d.set(sha256), d.seq(d.oid("1.2.840.113549.1.9.16.1.4"), d.ctx(0, d.octets(tstInfo))), d.set(signerInfo));
  return d.seq(d.oid("1.2.840.113549.1.7.2"), d.ctx(0, signedData));
}

interface BundleOpts {
  id?: Partial<Identity>;
  digest: string;
  subjectName?: string;
  predicateType?: string;
  ca?: typeof FULCIO_CA;
  timestamp?: "rfc3161" | "tlog" | "none";
  signedAt?: Date;
  tamperPayload?: boolean;
  tsaKey?: KeyObject;
  /** Raw extnValue bytes that replace a Fulcio extension's encoded value. */
  rawExtValues?: Record<string, Uint8Array>;
}

function makeBundle(o: BundleOpts): string {
  const id = identity(o.id);
  const key = ec();
  const leafDer = leafCert(id, key.publicKey, o.ca ?? FULCIO_CA, undefined, o.rawExtValues);
  const statement = {
    _type: IN_TOTO_STATEMENT_V1,
    subject: [{ name: o.subjectName ?? SITE_ASSET, digest: { sha256: o.digest } }],
    predicateType: o.predicateType ?? SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType: "https://actions.github.io/buildtypes/workflow/v1",
        externalParameters: { workflow: { ref: id.ref, repository: `https://github.com/${id.repo}`, path: id.workflow } },
        resolvedDependencies: [{ uri: `git+https://github.com/${id.repo}@${id.ref}`, digest: { gitCommit: id.sha } }],
      },
    },
  };
  const payload = Buffer.from(JSON.stringify(statement));
  const sig = new Uint8Array(sign("sha256", pae(IN_TOTO_PAYLOAD_TYPE, payload), key.privateKey));
  const signedPayload = o.tamperPayload ? Buffer.from(JSON.stringify({ ...statement, subject: [{ name: SITE_ASSET, digest: { sha256: "0".repeat(64) } }] })) : payload;
  const at = o.signedAt ?? T0;
  const vm: Record<string, unknown> = { certificate: { rawBytes: b64(leafDer) }, tlogEntries: [] };
  if ((o.timestamp ?? "rfc3161") === "rfc3161") vm.timestampVerificationData = { rfc3161Timestamps: [{ signedTimestamp: b64(rfc3161(sig, at, o.tsaKey)) }] };
  if (o.timestamp === "tlog") {
    const pem = new X509Certificate(leafDer).toString();
    const body = b64(JSON.stringify({ apiVersion: "0.0.1", kind: "dsse", spec: { payloadHash: { algorithm: "sha256", value: sha256hex(payload) }, signatures: [{ signature: b64(sig), verifier: b64(pem) }] } }));
    const integratedTime = Math.floor(at.getTime() / 1000);
    const set = `{"body":${JSON.stringify(body)},"integratedTime":${integratedTime},"logID":"${TLOG_ID.toString("hex")}","logIndex":7}`;
    vm.tlogEntries = [{ logIndex: "7", logId: { keyId: b64(TLOG_ID) }, kindVersion: { kind: "dsse", version: "0.0.1" }, integratedTime: String(integratedTime), inclusionPromise: { signedEntryTimestamp: b64(sign("sha256", Buffer.from(set), TLOG.privateKey)) }, canonicalizedBody: body }];
  }
  return JSON.stringify({ mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: vm, dsseEnvelope: { payload: b64(signedPayload), payloadType: IN_TOTO_PAYLOAD_TYPE, signatures: [{ sig: b64(sig), keyid: "" }] } });
}

const expected = (digest: string, over: Partial<{ sha: string; runId: number }> = {}) => ({ repo: REPO, workflowPath: WORKFLOW, ref: "refs/heads/main", digest, sha: SHA1, runId: 4242, subjectName: SITE_ASSET, ...over });
const DIGEST = "ab".repeat(32);

// ---------------------------------------------------------------- attestation

describe("attestation verification", () => {
  it("accepts a bundle from site.yml at refs/heads/main with an RFC 3161 timestamp", () => {
    const v = verifyAttestation(makeBundle({ digest: DIGEST }), expected(DIGEST), ROOTS);
    expect(v).toMatchObject({ sha: SHA1, runId: 4242, timestamps: ["rfc3161"], signerUri: `https://github.com/${REPO}/${WORKFLOW}@refs/heads/main` });
  });

  it("accepts a transparency-log signed entry timestamp instead", () => {
    expect(verifyAttestation(makeBundle({ digest: DIGEST, timestamp: "tlog" }), expected(DIGEST), ROOTS).timestamps).toEqual(["tlog"]);
  });

  it("rejects a transparency-log entry from an unpinned log or with a forged promise", () => {
    const bundle = makeBundle({ digest: DIGEST, timestamp: "tlog" });
    expect(() => verifyAttestation(bundle, expected(DIGEST), loadTrustedRoots([{ ...TRUSTED, tlogs: [] }]))).toThrow(/log not in trusted roots/);
    const forged = JSON.parse(bundle);
    forged.verificationMaterial.tlogEntries[0].integratedTime = String(Number(forged.verificationMaterial.tlogEntries[0].integratedTime) + 1);
    expect(() => verifyAttestation(JSON.stringify(forged), expected(DIGEST), ROOTS)).toThrow(/bad signed entry timestamp/);
  });

  it("reads Fulcio extensions from the certificate", () => {
    const der = leafCert(identity(), ec().publicKey);
    const ext = certExtensions(der);
    expect(ext.has(FULCIO.buildSignerUri)).toBe(true);
  });

  const reject = (o: BundleOpts, code: RegExp, exp = expected(DIGEST)) => expect(() => verifyAttestation(makeBundle(o), exp, ROOTS)).toThrow(code);

  it("rejects the wrong workflow", () => reject({ digest: DIGEST, id: { workflow: ".github/workflows/ci.yml" } }, /^identity/));
  it("rejects the wrong ref", () => reject({ digest: DIGEST, id: { ref: "refs/heads/feature" } }, /^identity/));
  it("rejects the wrong repository", () => reject({ digest: DIGEST, id: { repo: "attacker/shrincs.review" } }, /^identity/));
  it("rejects the wrong issuer", () => reject({ digest: DIGEST, id: { issuer: "https://accounts.example.com" } }, /^identity: issuer/));
  it("rejects a self-hosted runner", () => reject({ digest: DIGEST, id: { runner: "self-hosted" } }, /runner environment/));
  it("rejects a pull request trigger", () => reject({ digest: DIGEST, id: { trigger: "pull_request" } }, /build trigger/));
  it.each(["schedule", "workflow_dispatch"])("accepts a %s run on main", (trigger) => {
    expect(verifyAttestation(makeBundle({ digest: DIGEST, id: { trigger } }), expected(DIGEST), ROOTS).sha).toBe(SHA1);
  });
  it("rejects a commit other than the pointer's", () => reject({ digest: DIGEST, id: { sha: SHA2 } }, /source commit/));
  it("rejects a run other than the pointer's", () => reject({ digest: DIGEST, id: { runId: 1 } }, /run .* is not run 4242/));
  it("rejects a subject digest mismatch", () => reject({ digest: "cd".repeat(32) }, /^digest/));
  it("rejects a different subject name", () => reject({ digest: DIGEST, subjectName: "other.tgz" }, /^digest/));
  it("rejects a non-SLSA predicate", () => reject({ digest: DIGEST, predicateType: "https://example.com/other" }, /predicateType/));
  it("rejects a payload that the signature does not cover", () => reject({ digest: DIGEST, tamperPayload: true }, /^(signature|digest)/));
  it("rejects a certificate from an unpinned CA", () => reject({ digest: DIGEST, ca: OTHER_CA }, /does not chain/));
  it("rejects a bundle without a verified timestamp", () => reject({ digest: DIGEST, timestamp: "none" }, /no verified timestamp/));
  it("rejects a timestamp from an unpinned TSA", () => reject({ digest: DIGEST, tsaKey: ec().privateKey }, /no verified timestamp/));
  it("rejects a timestamp outside the certificate's validity", () => reject({ digest: DIGEST, signedAt: new Date(T0.getTime() + 60 * MIN) }, /not valid at/));
  it("fails closed with no pinned roots", () => {
    expect(() => verifyAttestation(makeBundle({ digest: DIGEST }), expected(DIGEST), loadTrustedRoots([]))).toThrow(/trusted-roots/);
  });
  it("rejects a Fulcio extension that is not well-formed DER as a certificate error", () => {
    const truncated = { [FULCIO.issuer]: Uint8Array.of(0x0c, 0x05, 0x61) };
    expect(() => verifyAttestation(makeBundle({ digest: DIGEST, rawExtValues: truncated }), expected(DIGEST), ROOTS)).toThrow(/^certificate: extension .* is malformed/);
  });
  it("rejects garbage", () => {
    expect(() => verifyAttestation("{", expected(DIGEST), ROOTS)).toThrow(/^bundle/);
    expect(() => verifyAttestation("{}", expected(DIGEST), ROOTS)).toThrow(/^bundle/);
  });

  it("throws AttestationError (never TypeError) on null elements inside signatures, tlogEntries, rfc3161Timestamps, or subjects", () => {
    const base = JSON.parse(makeBundle({ digest: DIGEST }));

    // null element inside dsseEnvelope.signatures
    const nullSig = structuredClone(base);
    nullSig.dsseEnvelope.signatures = [null];
    expect(() => verifyAttestation(JSON.stringify(nullSig), expected(DIGEST), ROOTS)).toThrow(AttestationError);

    // null element inside tlogEntries and null logId
    const nullTlog = structuredClone(base);
    nullTlog.verificationMaterial.timestampVerificationData.rfc3161Timestamps = [];
    nullTlog.verificationMaterial.tlogEntries = [null, { inclusionPromise: { signedEntryTimestamp: "" }, logId: null }];
    expect(() => verifyAttestation(JSON.stringify(nullTlog), expected(DIGEST), ROOTS)).toThrow(AttestationError);

    // null element inside rfc3161Timestamps
    const nullTs = structuredClone(base);
    nullTs.verificationMaterial.timestampVerificationData.rfc3161Timestamps = [null];
    expect(() => verifyAttestation(JSON.stringify(nullTs), expected(DIGEST), ROOTS)).toThrow(AttestationError);

    // null element inside st.subject
    const key = ec();
    const leafDer = leafCert(identity(), key.publicKey, FULCIO_CA);
    const badStmt = {
      _type: IN_TOTO_STATEMENT_V1,
      subject: [null, { name: SITE_ASSET, digest: null }],
      predicateType: SLSA_PROVENANCE_V1,
      predicate: {
        buildDefinition: {
          externalParameters: { workflow: { ref: "refs/heads/main", repository: `https://github.com/${REPO}`, path: WORKFLOW } },
        },
      },
    };
    const payload = Buffer.from(JSON.stringify(badStmt));
    const sig = new Uint8Array(sign("sha256", pae(IN_TOTO_PAYLOAD_TYPE, payload), key.privateKey));
    const badSubjBundle = JSON.stringify({
      verificationMaterial: {
        certificate: { rawBytes: b64(leafDer) },
        timestampVerificationData: { rfc3161Timestamps: [{ signedTimestamp: b64(rfc3161(sig, T0)) }] },
        tlogEntries: [],
      },
      dsseEnvelope: { payload: b64(payload), payloadType: IN_TOTO_PAYLOAD_TYPE, signatures: [{ sig: b64(sig) }] },
    });
    expect(() => verifyAttestation(badSubjBundle, expected(DIGEST), ROOTS)).toThrow(AttestationError);
  });

  describe("Rekor v2 Ed25519 Merkle inclusion proof and signed checkpoint", () => {
    const hashLeaf = (b: Uint8Array) => createHash("sha256").update(Buffer.concat([Buffer.of(0x00), b])).digest();
    const hashNode = (l: Uint8Array, r: Uint8Array) => createHash("sha256").update(Buffer.concat([Buffer.of(0x01), l, r])).digest();

    function makeCheckpoint(origin: string, treeSize: number, rootHash: Buffer, logKey: KeyObject, logKeyId: Buffer, isEd25519: boolean): string {
      const note = `${origin}\n${treeSize}\n${rootHash.toString("base64")}\n`;
      const rawSig = sign(isEd25519 ? null : "sha256", Buffer.from(note, "utf8"), logKey);
      const sigBlob = Buffer.concat([logKeyId.subarray(0, 4), rawSig]).toString("base64");
      return `${note}\n\u2014 ${origin} ${sigBlob}\n`;
    }

    const ED_TLOG = generateKeyPairSync("ed25519");
    const ED_SPKI = new Uint8Array(ED_TLOG.publicKey.export({ type: "spki", format: "der" }));
    const ED_ID = createHash("sha256").update(ED_SPKI).digest();
    const ED_ROOTS = loadTrustedRoots([{
      ...TRUSTED,
      tlogs: [
        ...TRUSTED.tlogs!,
        { baseUrl: "https://log2025-1.rekor.sigstore.dev", hashAlgorithm: "SHA2_256", publicKey: { rawBytes: b64(ED_SPKI), keyDetails: "PKIX_ED25519", validFor: { start: "2025-01-01T00:00:00Z" } }, logId: { keyId: b64(ED_ID) } },
      ],
    }]);

    function makeRekorV2Bundle(treeIndex: 2 | 4): { bundle: string; proof: InclusionProof } {
      const base = JSON.parse(makeBundle({ digest: DIGEST, timestamp: "rfc3161" }));
      const leafDer = Buffer.from(base.verificationMaterial.certificate.rawBytes, "base64");
      const payload = Buffer.from(base.dsseEnvelope.payload, "base64");
      const sig = base.dsseEnvelope.signatures[0].sig as string;
      const bodyObj = {
        apiVersion: "0.0.2",
        kind: "dsse",
        spec: {
          dsseV002: {
            payloadHash: { algorithm: "SHA2_256", digest: createHash("sha256").update(payload).digest("base64") },
            signatures: [{ content: sig, verifier: { x509Certificate: { rawBytes: b64(leafDer) } } }],
          },
        },
      };
      const bodyBytes = Buffer.from(JSON.stringify(bodyObj), "utf8");
      // Build a 5-leaf RFC 6962 tree: root = N(N(N(L0, L1), N(L2, L3)), L4)
      const leaves = [0, 1, 2, 3, 4].map((i) => (i === treeIndex ? hashLeaf(bodyBytes) : hashLeaf(Buffer.from(`leaf-${i}`))));
      const n01 = hashNode(leaves[0]!, leaves[1]!);
      const n23 = hashNode(leaves[2]!, leaves[3]!);
      const n0123 = hashNode(n01, n23);
      const root = hashNode(n0123, leaves[4]!);
      const siblingHashes = treeIndex === 2 ? [leaves[3]!, n01, leaves[4]!] : [n0123];
      const proof: InclusionProof = {
        logIndex: String(treeIndex),
        treeSize: "5",
        rootHash: root.toString("base64"),
        hashes: siblingHashes.map((h) => h.toString("base64")),
        checkpoint: { envelope: makeCheckpoint("log2025-1.rekor.sigstore.dev", 5, root, ED_TLOG.privateKey, ED_ID, true) },
      };
      base.verificationMaterial.tlogEntries = [{
        logIndex: String(treeIndex),
        logId: { keyId: b64(ED_ID) },
        kindVersion: { kind: "dsse", version: "0.0.2" },
        inclusionProof: proof,
        canonicalizedBody: bodyBytes.toString("base64"),
      }];
      return { bundle: JSON.stringify(base), proof };
    }

    it.each([2, 4] as const)("verifies a Rekor v2 Ed25519 bundle with RFC 6962 inclusion proof (leaf %i of 5) and no SET", (idx) => {
      const { bundle } = makeRekorV2Bundle(idx);
      const v = verifyAttestation(bundle, expected(DIGEST), ED_ROOTS);
      expect(v.sha).toBe(SHA1);
      expect(v.timestamps).toEqual(["rfc3161"]);
    });

    it("accepts an entry whose global logIndex differs from the index inside the shard tree (sharded Rekor v1)", () => {
      const { bundle } = makeRekorV2Bundle(2);
      const b = JSON.parse(bundle);
      b.verificationMaterial.tlogEntries[0].logIndex = "4381910939";
      expect(b.verificationMaterial.tlogEntries[0].inclusionProof.logIndex).toBe("2");
      expect(verifyAttestation(JSON.stringify(b), expected(DIGEST), ED_ROOTS).sha).toBe(SHA1);
    });

    it("rejects tampered Merkle sibling hashes, bad checkpoints, or wrong keys even when RFC 3161 is valid", () => {
      const { bundle } = makeRekorV2Bundle(2);

      // Tamper with a Merkle sibling hash.
      const badSibling = JSON.parse(bundle);
      const h0 = Buffer.from(badSibling.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0], "base64");
      h0[0]! ^= 0xff;
      badSibling.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0] = h0.toString("base64");
      expect(() => verifyAttestation(JSON.stringify(badSibling), expected(DIGEST), ED_ROOTS)).toThrow(/root hash mismatch/);

      // Tamper with the checkpoint signature.
      const badSig = JSON.parse(bundle);
      const envStr = badSig.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint.envelope as string;
      badSig.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint.envelope = envStr.replace("log2025-1.rekor.sigstore.dev\n", "evil.example\n");
      expect(() => verifyAttestation(JSON.stringify(badSig), expected(DIGEST), ED_ROOTS)).toThrow(/checkpoint signature/);

      // Missing checkpoint fails closed.
      const noCp = JSON.parse(bundle);
      delete noCp.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint;
      expect(() => verifyAttestation(JSON.stringify(noCp), expected(DIGEST), ED_ROOTS)).toThrow(/missing checkpoint/);

      // Single-leaf tree direct check.
      const leaf = Buffer.from("only-leaf");
      const r0 = hashLeaf(leaf);
      const cp = makeCheckpoint("log2025-1.rekor.sigstore.dev", 1, r0, ED_TLOG.privateKey, ED_ID, true);
      expect(() => verifyInclusionProof({ logIndex: 0, treeSize: 1, rootHash: r0.toString("base64"), hashes: [], checkpoint: { envelope: cp } }, leaf, ED_TLOG.publicKey, ED_ID)).not.toThrow();
    });
  });
});

// ---------------------------------------------------------------- unpacking

describe("safe unpacking", () => {
  const tgz = (entries: Parameters<typeof makeTar>[0]) => gzipSync(makeTar(entries));

  it("unpacks regular files and skips directories", () => {
    const files = untarGz(tgz([{ name: "./", type: "5" }, { name: "./index.html", body: "<h1>hi</h1>" }, { name: "./_astro/", type: "5" }, { name: "./_astro/a.Bc12_x9Z.css", body: "a{}" }]));
    expect(files.map((f) => f.path)).toEqual(["index.html", "_astro/a.Bc12_x9Z.css"]);
    // Bodies are views into one decompressed buffer, not per-file copies.
    expect(files[0]!.body.buffer).toBe(files[1]!.body.buffer);
    expect(Buffer.from(files[1]!.body).toString()).toBe("a{}");
  });

  it.each([["../evil.html"], ["./../../etc/passwd"], ["/etc/passwd"], ["a/../../b"], ["a\\..\\b"], ["a//b"], ["_deploy/state.json"], ["bad\u0001name"]])("rejects the path %j", (name) => {
    expect(() => untarGz(tgz([{ name, body: "x" }]))).toThrow(/unpack/);
  });

  it("rejects symlinks, hard links and devices", () => {
    for (const type of ["1", "2", "3", "4", "6"]) expect(() => untarGz(tgz([{ name: "link", type }]))).toThrow(/not allowed/);
  });

  it("rejects pax paths that climb out", () => {
    const pax = "path=../../x\n";
    const rec = `${pax.length + 3} ${pax}`;
    expect(rec.length).toBe(Number(rec.split(" ")[0]));
    expect(() => untarGz(tgz([{ name: "PaxHeader", type: "x", body: rec }, { name: "fine.txt", body: "x" }]))).toThrow(/unsafe path/);
  });

  it("rejects duplicates, too many files and oversized output", () => {
    expect(() => untarGz(tgz([{ name: "a", body: "1" }, { name: "./a", body: "2" }]))).toThrow(/duplicate/);
    expect(() => untarGz(tgz([{ name: "a", body: "1" }, { name: "b", body: "2" }]), { ...DEFAULT_LIMITS, maxFiles: 1 })).toThrow(/too many/);
    const big = new Uint8Array(4 * 1024 * 1024);
    expect(() => untarGz(tgz([{ name: "a", body: big }]), { ...DEFAULT_LIMITS, maxTotalBytes: 1024 * 1024 })).toThrow(/unpack/);
    expect(() => untarGz(tgz([{ name: "a", body: big }]), { ...DEFAULT_LIMITS, maxFileBytes: 1024 })).toThrow(/too large/);
  });

  it("rejects a corrupted header and non-gzip input", () => {
    const t = makeTar([{ name: "a", body: "x" }]);
    t[0] = "b".charCodeAt(0);
    expect(() => untarGz(gzipSync(t))).toThrow(/checksum/);
    expect(() => untarGz(Buffer.from("not gzip"))).toThrow(/gunzip/);
  });

  it("parses PAX headers with multi-byte UTF-8 paths using byte lengths and rejects malformed PAX lengths", () => {
    const paxRec = (kv: string) => {
      const payload = `${kv}\n`;
      let len = Buffer.byteLength(payload, "utf8") + 2;
      while (Buffer.byteLength(`${len} ${payload}`, "utf8") !== len) len = Buffer.byteLength(`${len} ${payload}`, "utf8");
      return `${len} ${payload}`;
    };
    const multiBytePath = "café/日本語/index.html";
    const paxBody = `${paxRec(`path=${multiBytePath}`)}${paxRec("mtime=1700000000.123")}`;
    const files = untarGz(tgz([{ name: "PaxHeader", type: "x", body: paxBody }, { name: "fallback.html", body: "<h1>ok</h1>" }]));
    expect(files.map((f) => f.path)).toEqual([multiBytePath]);
    expect(Buffer.from(files[0]!.body).toString("utf8")).toBe("<h1>ok</h1>");
    // Using UTF-16 character length instead of UTF-8 byte length must be rejected.
    const badRec = `${`path=${multiBytePath}\n`.length + 3} path=${multiBytePath}\n`;
    expect(() => untarGz(tgz([{ name: "PaxHeader", type: "x", body: badRec }, { name: "fallback.html", body: "x" }]))).toThrow(/bad pax length/);
  });

  it("normalises safe paths", () => {
    expect(safePath("./a/b.html")).toBe("a/b.html");
    expect(safePath("./")).toBeUndefined();
    expect(safePath("dir/")).toBe("dir");
  });
});

// ---------------------------------------------------------------- fakes and the deploy

class FakeGithub implements GithubPort {
  assets = new Map<string, Uint8Array>();
  compares: [string, string][] = [];
  status: Record<string, "ahead" | "behind" | "identical" | "diverged"> = {};
  release = true;
  uploader: Record<string, string> = {};
  async getRelease() {
    if (!this.release) return undefined;
    return { assets: [...this.assets.entries()].map(([name, b], i): ReleaseAsset => ({ id: i + 1, name, size: b.length, uploader: this.uploader[name] ?? "github-actions[bot]" })) };
  }
  async downloadAsset(a: ReleaseAsset, max: number) {
    const b = this.assets.get(a.name)!;
    if (b.length > max) throw new Error("too large");
    return b;
  }
  async compare(base: string, head: string) {
    this.compares.push([base, head]);
    return this.status[`${base}...${head}`] ?? "diverged";
  }
  publish(o: { sha: string; runId: number; files: Record<string, string>; bundle?: (digest: string) => string; pointerDigest?: string }) {
    const tgz = gzipSync(makeTar(Object.entries(o.files).map(([name, body]) => ({ name: `./${name}`, body }))));
    const digest = sha256hex(tgz);
    this.assets.set(SITE_ASSET, tgz);
    this.assets.set(BUNDLE_ASSET, Buffer.from((o.bundle ?? ((dg) => makeBundle({ digest: dg, id: { sha: o.sha, runId: o.runId } })))(digest)));
    this.assets.set(POINTER_ASSET, Buffer.from(JSON.stringify({ sha: o.sha, run_id: o.runId, digest: `sha256:${o.pointerDigest ?? digest}` })));
    return digest;
  }
}

class FakeStore implements StorePort {
  objects = new Map<string, { body: Uint8Array; contentType?: string; contentEncoding?: string; cacheControl?: string; etag: string }>();
  puts: string[] = [];
  deletes: string[] = [];
  private n = 0;
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { body: o.body, etag: o.etag } : undefined;
  }
  async putState(
    key: string,
    body: string | Uint8Array,
    ifMatch: string | undefined,
    opts?: { contentType?: string; contentEncoding?: string },
  ) {
    const cur = this.objects.get(key);
    if (ifMatch === undefined ? cur !== undefined : cur?.etag !== ifMatch) throw new Error("PreconditionFailed");
    this.objects.set(key, {
      body: Buffer.from(body),
      contentType: opts?.contentType,
      contentEncoding: opts?.contentEncoding,
      etag: `e${++this.n}`,
    });
  }
  async list(prefix: string) {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
  async put(o: { key: string; body: Uint8Array; contentType: string; cacheControl: string }) {
    this.puts.push(o.key);
    this.objects.set(o.key, { body: o.body, contentType: o.contentType, cacheControl: o.cacheControl, etag: `e${++this.n}` });
  }
  async delete(keys: string[]) {
    this.deletes.push(...keys);
    for (const k of keys) this.objects.delete(k);
  }
}

const CFG: DeployConfig = { repo: REPO, sitePrefix: "site/", releaseTag: "site-current", workflowPath: WORKFLOW };

function setup() {
  const github = new FakeGithub();
  const store = new FakeStore();
  const invalidations: { paths: string[]; ref: string }[] = [];
  const cdn = { invalidate: async (paths: string[], ref: string) => void invalidations.push({ paths, ref }) };
  store.objects.set("data/api-manifest.json", { body: Buffer.from("{}"), etag: "d1" });
  store.objects.set("data/content/abc", { body: Buffer.from("x"), etag: "d2" });
  return { github, store, cdn, invalidations, deps: { github, store, uploadPhase, cdn, roots: ROOTS } };
}

const SITE_V1 = { "index.html": "<h1>v1</h1>", "about/index.html": "<p>about</p>", "_astro/app.Ab12Cd34.css": "a{}", "favicon.svg": "<svg/>", "old.html": "old" };
const SITE_V2 = { "index.html": "<h1>v2</h1>", "about/index.html": "<p>about</p>", "_astro/app.Zz98Yy76.css": "b{}", "favicon.svg": "<svg/>" };
const now = () => T0;

describe("deploy", () => {
  it("keeps distinct paths targeted below the cap instead of switching to a wildcard", async () => {
    const pages = { "a/index.html": "a", "b/index.html": "b", "c.html": "c" };
    const small = setup();
    small.github.publish({ sha: SHA1, runId: 4242, files: { ...pages, "index.html": "home" } });
    await deploy(CFG, small.deps, now);
    expect(small.invalidations[0]!.paths).toEqual(["/", "/a", "/a/", "/a/index.html", "/b", "/b/", "/b/index.html", "/c", "/c.html", "/index.html"]);

    const larger = setup();
    larger.github.publish({ sha: SHA1, runId: 4242, files: { ...pages, "d/index.html": "d", "index.html": "home" } });
    await deploy(CFG, larger.deps, now);
    expect(larger.invalidations[0]!.paths).toEqual(["/", "/a", "/a/", "/a/index.html", "/b", "/b/", "/b/index.html", "/c", "/c.html", "/d", "/d/", "/d/index.html", "/index.html"]);
  });

  it("collapses large task publishes and bulk HTML removals into targeted section prefixes", async () => {
    const s = setup();
    const pages = Object.fromEntries(Array.from({ length: 134 }, (_, i) => [`tasks/${i}/index.html`, "task"]));
    const home = { "index.html": "home" };
    s.github.publish({ sha: SHA1, runId: 4242, files: { ...home, ...pages } });
    // 405 expanded paths: home stays exact and the tasks section collapses to one targeted prefix.
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", invalidated: 3 });
    expect(s.invalidations[0]!.paths).toEqual(["/", "/index.html", "/tasks/*"]);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: home });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", uploaded: 0, deleted: 134, invalidated: 1 });
    expect(s.invalidations[1]!.paths).toEqual(["/tasks/*"]);
    expect(s.invalidations.flatMap((call) => call.paths)).not.toContain("/*");
  });

  it("skips CloudFront for an asset-only change", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: { ...SITE_V1, "favicon.svg": "<svg></svg>" } });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", uploaded: 1, invalidated: 0 });
    expect(s.invalidations).toHaveLength(1);
  });

  it("deploys a verified release, then only the changes of a newer one, and never touches data/", async () => {
    const s = setup();
    s.store.objects.set("site/leftover.html", { body: Buffer.from("x"), etag: "z" });
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    const r1 = await deploy(CFG, s.deps, now);
    expect(r1).toMatchObject({ outcome: "deployed", sha: SHA1, uploaded: 5, deleted: 1 });
    expect(s.github.compares).toEqual([]); // first deploy has nothing to compare against
    const idx = s.store.objects.get("site/index.html")!;
    expect(idx.contentType).toBe("text/html; charset=utf-8");
    expect(idx.cacheControl).toBe("public, max-age=60, must-revalidate");
    expect(s.store.objects.get("site/_astro/app.Ab12Cd34.css")!.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(s.store.objects.get("site/favicon.svg")!.contentType).toBe("image/svg+xml");
    // HTML uploaded after every asset.
    const firstHtml = s.store.puts.findIndex((k) => k.endsWith(".html"));
    expect(s.store.puts.slice(firstHtml).every((k) => k.endsWith(".html"))).toBe(true);
    expect(s.invalidations[0]!.paths).toEqual(expect.arrayContaining(["/", "/index.html", "/about/", "/about", "/old.html", "/leftover.html"]));
    expect(s.invalidations[0]!.paths.some((p) => p.includes("_astro"))).toBe(false);
    const stateObj = s.store.objects.get(`site/_deploy/${STATE_KEY_NAME}`)!;
    expect(stateObj.contentType).toBe(STATE_CONTENT_TYPE);
    expect(stateObj.contentEncoding).toBe(STATE_CONTENT_ENCODING);
    const state = await decodeDeployStateNdjsonGz(stateObj.body);
    expect(state).toMatchObject({ sha: SHA1, run_id: 4242, deployed_at: T0.toISOString() });

    // Same pointer again: nothing to do.
    expect(await deploy(CFG, s.deps, now)).toEqual({ outcome: "up-to-date", sha: SHA1 });

    // Newer commit, ahead of the deployed one.
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    s.store.puts = [];
    const r2 = await deploy(CFG, s.deps, now);
    // old.html is deleted immediately; _astro/app.Ab12Cd34.css is retained for 24h (ADR 0050).
    expect(r2).toMatchObject({ outcome: "deployed", sha: SHA2, uploaded: 2, deleted: 1 });
    expect(s.store.puts.sort()).toEqual(["site/_astro/app.Zz98Yy76.css", "site/index.html"]);
    expect(s.store.objects.has("site/old.html")).toBe(false);
    expect(s.store.objects.has("site/_astro/app.Ab12Cd34.css")).toBe(true);
    expect(s.store.objects.has(`site/_deploy/${STATE_KEY_NAME}`)).toBe(true);
    expect(s.invalidations[1]!.paths.sort()).toEqual(["/", "/index.html", "/old", "/old.html"]);
    // data/ untouched throughout.
    expect(s.store.objects.has("data/api-manifest.json") && s.store.objects.has("data/content/abc")).toBe(true);
    expect([...s.store.puts, ...s.store.deletes].some((k) => !k.startsWith("site/"))).toBe(false);
  });

  it("retains removed _astro/*.css, _astro/*.woff2, and fonts/* for 24h before S3 deletion (ADR 0050)", async () => {
    const SHA3 = "3333333333333333333333333333333333333333";
    const SHA4 = "4444444444444444444444444444444444444444";
    const s = setup();
    const v1 = {
      "index.html": "<h1>v1</h1>",
      "_astro/Base.AAA111.css": "body{}",
      "_astro/font.AAA111.woff2": "woff2-v1",
      "_astro/app.AAA111.js": "console.log(1)",
      "fonts/custom-v1.woff2": "custom-v1",
      "data/ssr-assets.json": '{"schema":"shrincs-ssr-assets/1","stylesheets":["/_astro/Base.AAA111.css"],"fonts":["/_astro/font.AAA111.woff2"]}',
    };
    const v2 = {
      "index.html": "<h1>v2</h1>",
      "_astro/Base.BBB222.css": "body{color:#fff}",
      "_astro/font.BBB222.woff2": "woff2-v2",
      "_astro/app.BBB222.js": "console.log(2)",
      "fonts/custom-v2.woff2": "custom-v2",
      "data/ssr-assets.json": '{"schema":"shrincs-ssr-assets/1","stylesheets":["/_astro/Base.BBB222.css"],"fonts":["/_astro/font.BBB222.woff2"]}',
    };
    const v3 = { ...v2, "index.html": "<h1>v3</h1>" };
    const v4 = { ...v2, "index.html": "<h1>v4</h1>" };

    // Deploy 1 at T0.
    s.github.publish({ sha: SHA1, runId: 4242, files: v1 });
    expect(await deploy(CFG, s.deps, () => T0)).toMatchObject({ outcome: "deployed", sha: SHA1, deleted: 0 });
    expect(s.store.objects.get("site/data/ssr-assets.json")!.cacheControl).toBe("public, max-age=60, must-revalidate");
    expect(s.invalidations[0]!.paths).toContain("/data/ssr-assets.json");

    // Deploy 2 at T0 + 1h: rotates CSS, fonts, and JS. JS is deleted immediately; CSS + fonts are retained for 7 days.
    const t1 = new Date(T0.getTime() + 60 * MIN);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: v2 });
    const r2 = await deploy(CFG, s.deps, () => t1);
    expect(r2).toMatchObject({ outcome: "deployed", sha: SHA2, deleted: 1 });
    expect(s.store.objects.has("site/_astro/app.AAA111.js")).toBe(false);
    expect(s.store.objects.has("site/_astro/Base.AAA111.css")).toBe(true);
    expect(s.store.objects.has("site/_astro/font.AAA111.woff2")).toBe(true);
    expect(s.store.objects.has("site/fonts/custom-v1.woff2")).toBe(true);
    const state2 = await decodeDeployStateNdjsonGz((await s.store.get(`site/_deploy/${STATE_KEY_NAME}`))!.body);
    expect(state2.retired_assets?.get("_astro/Base.AAA111.css")).toBe(t1.toISOString());
    expect(state2.retired_assets?.get("_astro/font.AAA111.woff2")).toBe(t1.toISOString());
    expect(state2.retired_assets?.get("fonts/custom-v1.woff2")).toBe(t1.toISOString());

    // Deploy 3 at t1 + 7d - 1m: still retained.
    const t2 = new Date(t1.getTime() + 7 * 24 * 60 * MIN - MIN);
    s.github.status[`${SHA2}...${SHA3}`] = "ahead";
    s.github.publish({ sha: SHA3, runId: 4244, files: v3 });
    const r3 = await deploy(CFG, s.deps, () => t2);
    expect(r3).toMatchObject({ outcome: "deployed", sha: SHA3, deleted: 0 });
    expect(s.store.objects.has("site/_astro/Base.AAA111.css")).toBe(true);
    expect(s.store.objects.has("site/_astro/font.AAA111.woff2")).toBe(true);
    expect(s.store.objects.has("site/fonts/custom-v1.woff2")).toBe(true);

    // Deploy 4 at t1 + 7d: retention window elapsed, all three retired assets are now deleted from S3.
    const t3 = new Date(t1.getTime() + 7 * 24 * 60 * MIN);
    s.github.status[`${SHA3}...${SHA4}`] = "ahead";
    s.github.publish({ sha: SHA4, runId: 4245, files: v4 });
    const r4 = await deploy(CFG, s.deps, () => t3);
    expect(r4).toMatchObject({ outcome: "deployed", sha: SHA4, deleted: 3 });
    expect(s.store.objects.has("site/_astro/Base.AAA111.css")).toBe(false);
    expect(s.store.objects.has("site/_astro/font.AAA111.woff2")).toBe(false);
    expect(s.store.objects.has("site/fonts/custom-v1.woff2")).toBe(false);
    const state4 = await decodeDeployStateNdjsonGz((await s.store.get(`site/_deploy/${STATE_KEY_NAME}`))!.body);
    expect(state4.retired_assets).toBeUndefined();
  });

  it.each(["behind", "diverged", "identical"] as const)("rejects a commit that is %s relative to the deployed one", async (status) => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    s.github.status[`${SHA1}...${SHA2}`] = status;
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    s.store.puts = [];
    const r = await deploy(CFG, s.deps, now);
    expect(r).toMatchObject({ outcome: "rejected", code: "not-ancestor" });
    expect(s.store.puts).toEqual([]);
  });

  it("accepts the same commit with a new digest from a newer run, but not from an older or equal run", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    // Rebuild of the same commit (e.g. SITE_ORIGIN changed at launch): equal is not "behind".
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V2 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "stale-run" });
    s.github.publish({ sha: SHA1, runId: 4250, files: SITE_V2 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", sha: SHA1 });
    expect(s.github.compares).toEqual([]);
    // An edited pointer naming an older attested build of the same commit is refused.
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "stale-run" });
  });

  it("lets scheduled refreshes expire naturally but still invalidates a new commit", async () => {
    const s = setup();
    const publish = (sha: string, runId: number) => s.github.publish({
      sha, runId, files: { "index.html": `snapshot ${runId}` },
      bundle: (digest) => makeBundle({ digest, id: { sha, runId, trigger: "schedule" } }),
    });
    publish(SHA1, 4242);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", invalidated: 2 });
    publish(SHA1, 4243);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", uploaded: 1, invalidated: 0 });
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    publish(SHA2, 4244);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", invalidated: 2 });
    expect(s.invalidations).toHaveLength(2);
  });

  it("refuses an older attested build that is still ahead (pointer substitution)", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 5000, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4999, files: SITE_V2 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "stale-run" });
  });

  it("refuses release assets not uploaded by the publish workflow", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    s.github.uploader[POINTER_ASSET] = "some-maintainer";
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "uploader" });
    expect(s.store.puts).toEqual([]);
  });

  it("enforces the MIN_SITE_SHA rollback floor even without state.json", async () => {
    const floor = "3333333333333333333333333333333333333333";
    for (const [status, outcome] of [["behind", "rejected"], ["diverged", "rejected"], ["identical", "rejected"], ["ahead", "deployed"]] as const) {
      const s = setup();
      s.github.status[`${floor}...${SHA1}`] = status;
      s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
      const r = await deploy({ ...CFG, minSha: floor }, s.deps, now);
      expect(r.outcome, status).toBe(outcome);
      if (outcome === "rejected") expect(r).toMatchObject({ code: "below-floor" });
    }
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    expect(await deploy({ ...CFG, minSha: SHA1 }, s.deps, now)).toMatchObject({ outcome: "deployed" });
    expect(s.github.compares).toEqual([]);
  });

  it("returns and logs the typed pointer rejection before downloading the archive", async () => {
    const s = setup();
    s.github.assets.set(POINTER_ASSET, Buffer.from("{"));
    const logs: unknown[] = [];
    const result = await deploy(CFG, { ...s.deps, log: (event, fields) => logs.push([event, fields]) }, now);
    const reason = "pointer: site-current.json is not JSON";
    expect(result).toEqual({ outcome: "rejected", code: "pointer", reason });
    expect(logs).toEqual([["rejected", { code: "pointer", reason }]]);
  });

  it("propagates unexpected state parser defects instead of reporting a release rejection", async () => {
    const s = setup();
    s.store.objects.set("site/_deploy/state.json", { body: Buffer.from("{"), etag: "broken" });
    await expect(deploy(CFG, s.deps, now)).rejects.toBeInstanceOf(SyntaxError);
  });

  it("rejects when site.tgz does not match the pointer digest", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1, pointerDigest: "00".repeat(32) });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "digest" });
    expect(s.store.puts).toEqual([]);
  });

  it("rejects when the attestation covers another artifact", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1, bundle: () => makeBundle({ digest: "ef".repeat(32) }) });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "digest" });
  });

  it.each([
    ["workflow", { workflow: ".github/workflows/evil.yml" }],
    ["ref", { ref: "refs/heads/dev" }],
    ["repo", { repo: "someone/fork" }],
  ] as const)("rejects an attestation from the wrong %s", async (_what, id) => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1, bundle: (dg) => makeBundle({ digest: dg, id }) });
    const r = await deploy(CFG, s.deps, now);
    expect(r).toMatchObject({ outcome: "rejected", code: "identity" });
    expect(s.store.puts).toEqual([]);
    expect(s.invalidations).toEqual([]);
  });

  it("rejects (does not throw on) an attestation whose Fulcio extension is malformed DER", async () => {
    const s = setup();
    const truncated = { [FULCIO.sourceRepositoryRef]: Uint8Array.of(0x0c, 0x7f) };
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1, bundle: (dg) => makeBundle({ digest: dg, rawExtValues: truncated }) });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "certificate" });
    expect(s.store.puts).toEqual([]);
    expect(s.invalidations).toEqual([]);
  });

  it("rejects an archive with path traversal and writes nothing", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: { "index.html": "x", "../data/api-manifest.json": "pwned" } });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "unpack" });
    expect(s.store.puts).toEqual([]);
    expect(Buffer.from(s.store.objects.get("data/api-manifest.json")!.body).toString()).toBe("{}");
  });

  it("rejects an archive that tries to overwrite the deploy state", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: { "index.html": "x", "_deploy/state.json": "{}" } });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "unpack" });
  });

  it("reports a missing release and a release missing an asset", async () => {
    const s = setup();
    s.github.release = false;
    expect(await deploy(CFG, s.deps, now)).toEqual({ outcome: "no-release" });
    s.github.release = true;
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    s.github.assets.delete(BUNDLE_ASSET);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "release" });
  });

  it("refuses a site prefix inside data/ or outside a plain key prefix", async () => {
    const s = setup();
    for (const sitePrefix of ["data/", "data/site/", "", "/site/", "site", "../site/", "a/../b/"]) {
      await expect(deploy({ ...CFG, sitePrefix }, s.deps, now)).resolves.toMatchObject({ outcome: "rejected", code: "config" });
    }
    expect(validatePrefix("site/")).toBe("site/");
  });

  it("uploads assets and HTML in parallel bounded by PUT_CONCURRENCY while keeping all assets before HTML", async () => {
    const s = setup();
    const count = PUT_CONCURRENCY + 16;
    const files: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      files[`_astro/chunk-${i}.js`] = `console.log(${i});`;
      files[`pages/p-${i}.html`] = `<p>${i}</p>`;
    }
    s.github.publish({ sha: SHA1, runId: 4242, files });
    let inFlight = 0;
    let maxInFlight = 0;
    let assetsPending = count;
    let htmlStartedWhileAssetsPending = false;
    const origPut = s.store.put.bind(s.store);
    s.store.put = async (o) => {
      if (o.key.endsWith(".html") && assetsPending > 0) htmlStartedWhileAssetsPending = true;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      await origPut(o);
      inFlight--;
      if (!o.key.endsWith(".html")) assetsPending--;
    };
    const r = await deploy(CFG, s.deps, now);
    expect(r).toMatchObject({ outcome: "deployed", uploaded: count * 2 });
    expect(htmlStartedWhileAssetsPending).toBe(false);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(PUT_CONCURRENCY);
    expect(PUT_CONCURRENCY).toBe(48);
  });

  it("drains started puts on asset failure and skips queued assets, HTML, cleanup and publication", async () => {
    const s = setup();
    const assets = Object.fromEntries(Array.from({ length: PUT_CONCURRENCY + 1 }, (_, i) => [`${i}.js`, "js"]));
    s.github.publish({ sha: SHA1, runId: 4242, files: { ...assets, "index.html": "html" } });
    s.store.objects.set("site/stale.html", { body: Buffer.from("old"), etag: "old1" });
    const failure = new Error("put failed");
    const started: string[] = [];
    let finished = 0;
    s.store.put = async ({ key }) => {
      started.push(key);
      if (key === "site/0.js") throw failure;
      await new Promise<void>((resolve) => setImmediate(resolve));
      finished++;
    };
    await expect(deploy(CFG, s.deps, now)).rejects.toBe(failure);
    expect(started).toEqual(Object.keys(assets).slice(0, PUT_CONCURRENCY).map((name) => `site/${name}`));
    expect(finished).toBe(PUT_CONCURRENCY - 1);
    expect(s.store.deletes).toEqual([]);
    expect(s.invalidations).toEqual([]);
    expect(s.store.objects.has(`site/_deploy/${STATE_KEY_NAME}`)).toBe(false);
  });

  it("joins active writes when a later upload fails after slots have refilled", async () => {
    const files = Array.from({ length: PUT_CONCURRENCY * 3 }, (_, i) => ({ path: `${i}.js`, body: new Uint8Array() }));
    const failure = new Error("later put failed");
    let started = 0;
    let settled = 0;
    let active = 0;
    let peak = 0;
    const upload = uploadPhase(files, async () => {
      const index = started++;
      peak = Math.max(peak, ++active);
      try {
        if (index === PUT_CONCURRENCY) throw failure;
        if (index !== 0) await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        active--;
        settled++;
      }
    });
    await expect(upload).rejects.toBe(failure);
    expect(peak).toBeLessThanOrEqual(PUT_CONCURRENCY);
    expect(started).toBeGreaterThan(PUT_CONCURRENCY);
    expect(started).toBeLessThan(files.length);
    expect(settled).toBe(started);
  });

  it("invalidates before persisting state so a failed invalidation retries cleanly without sticking up-to-date", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    const previous = await s.store.get(`site/_deploy/${STATE_KEY_NAME}`);
    expect(previous).toBeDefined();
    expect(s.invalidations).toHaveLength(1);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    const origInvalidate = s.cdn.invalidate;
    const invalidationFailure = new Error("invalidation failed");
    s.cdn.invalidate = async () => { throw invalidationFailure; };
    await expect(deploy(CFG, s.deps, now)).rejects.toBe(invalidationFailure);
    // State was NOT updated on invalidation failure, so the next run retries instead of returning up-to-date.
    expect(await s.store.get(`site/_deploy/${STATE_KEY_NAME}`)).toEqual(previous);

    s.cdn.invalidate = origInvalidate;
    const retried = await deploy(CFG, s.deps, now);
    expect(retried).toMatchObject({ outcome: "deployed", sha: SHA2 });
    expect(s.invalidations).toHaveLength(2);
    const saved = await decodeDeployStateNdjsonGz((await s.store.get(`site/_deploy/${STATE_KEY_NAME}`))!.body);
    expect(saved.sha).toBe(SHA2);
  });

  it("hashes invalidated paths into CloudFront CallerReference", async () => {
    const s = setup();
    s.github.publish({ sha: SHA1, runId: 4242, files: { "index.html": "<h1>v1</h1>", "about/index.html": "<p>about</p>" } });
    await deploy(CFG, s.deps, now);
    expect(s.invalidations).toHaveLength(1);
    const { paths, ref } = s.invalidations[0]!;
    const pathsHash = createHash("sha256").update(paths.join("\0")).digest("hex").slice(0, 12);
    expect(ref).toBe(`site-${SHA1}-4242-${pathsHash}`);
    expect(ref).toBe(invalidationCallerReference({ sha: SHA1, run_id: 4242 }, paths));
    expect(ref.length).toBeLessThanOrEqual(128);
  });

  it("caps wildcards at MAX_WILDCARD_INVALIDATION_PATHS in a single invalidation call when 30 sections change", async () => {
    const s = setup();
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`section${String(i).padStart(2, "0")}/page/index.html`, `<p>${i}</p>`]));
    s.github.publish({ sha: SHA1, runId: 4242, files });
    const res = await deploy(CFG, s.deps, now);
    expect(res).toMatchObject({ outcome: "deployed", sha: SHA1, uploaded: 30 });
    expect(s.invalidations).toHaveLength(1);
    const paths = s.invalidations[0]!.paths;
    expect(paths.filter((p) => p.includes("*")).length).toBeLessThanOrEqual(MAX_WILDCARD_INVALIDATION_PATHS);
    expect(paths).not.toContain("/*");
    expect(s.store.objects.has(`site/_deploy/${STATE_KEY_NAME}`)).toBe(true);
  });

  it("defers TooManyInvalidationsInProgress, persists state, and avoids re-uploading on the next run", async () => {
    const s = setup();
    const files = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`section${String(i).padStart(2, "0")}/page/index.html`, `<p>${i}</p>`]));
    s.github.publish({ sha: SHA1, runId: 4242, files });
    let invalidateCalls = 0;
    s.cdn.invalidate = async () => {
      invalidateCalls++;
      throw Object.assign(new Error("Your request contains more invalidations in progress than allowed."), {
        name: "TooManyInvalidationsInProgress",
        $metadata: { httpStatusCode: 400 },
      });
    };
    const logs: [string, Record<string, unknown> | undefined][] = [];
    const r1 = await deploy(CFG, { ...s.deps, log: (msg, fields) => void logs.push([msg, fields]) }, now);
    expect(r1).toMatchObject({ outcome: "deployed", sha: SHA1, uploaded: 20, invalidated: 0 });
    expect(r1.outcome === "deployed" && r1.deferred_invalidations).toBeGreaterThan(0);
    expect(invalidateCalls).toBe(1);
    expect(logs.some(([msg, fields]) => msg === "invalidations-deferred" && fields?.sha === SHA1 && fields?.run_id === 4242 && Number(fields?.paths) > 0)).toBe(true);
    const saved = await decodeDeployStateNdjsonGz((await s.store.get(`site/_deploy/${STATE_KEY_NAME}`))!.body);
    expect(saved.sha).toBe(SHA1);

    // Subsequent run must be up-to-date with 0 puts and 0 invalidations (no infinite loop).
    s.store.puts = [];
    invalidateCalls = 0;
    expect(await deploy(CFG, s.deps, now)).toEqual({ outcome: "up-to-date", sha: SHA1 });
    expect(s.store.puts).toEqual([]);
    expect(invalidateCalls).toBe(0);
  });

  it("storePort uses deleteBatch when available on the underlying store", async () => {
    const mem = new MemoryObjectStore();
    await mem.put("b", "site/a.html", "a");
    await mem.put("b", "site/b.html", "b");
    const batches: string[][] = [];
    const origBatch = mem.deleteBatch.bind(mem);
    mem.deleteBatch = async (bucket, keys) => {
      batches.push([...keys]);
      return origBatch(bucket, keys);
    };
    const sp = storePort(mem, "b");
    await sp.delete(["site/a.html", "site/b.html"]);
    expect(batches).toEqual([["site/a.html", "site/b.html"]]);
    expect(mem.objects.size).toBe(0);
  });

  it("diffs stale keys from state.files without listing S3 on incremental deploys and writes gzipped NDJSON state", async () => {
    const s = setup();
    let listCalls = 0;
    const origList = s.store.list.bind(s.store);
    s.store.list = async (prefix) => {
      listCalls++;
      return origList(prefix);
    };
    // Cold bootstrap (no state): lists S3 once to clean pre-existing orphans.
    s.store.objects.set("site/orphan.html", { body: Buffer.from("orphan"), etag: "o1" });
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", sha: SHA1, uploaded: 5, deleted: 1 });
    expect(listCalls).toBe(1);

    // State file is gzipped NDJSON: header on line 1, one [path, sha256] pair per line thereafter.
    const rawGz = s.store.objects.get(`site/_deploy/${STATE_KEY_NAME}`)!.body;
    const ndjsonLines = gunzipSync(rawGz).toString("utf8").trimEnd().split("\n");
    expect(ndjsonLines).toHaveLength(1 + Object.keys(SITE_V1).length);
    expect(JSON.parse(ndjsonLines[0]!)).toMatchObject({ schema: 2, sha: SHA1, run_id: 4242, file_count: Object.keys(SITE_V1).length });

    // Incremental deploy (state.ndjson.gz present): must NOT call store.list at all, yet still deletes stale keys.
    s.store.list = async () => {
      throw new Error("store.list should not be called when state.files is present");
    };
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    const r2 = await deploy(CFG, s.deps, now);
    expect(r2).toMatchObject({ outcome: "deployed", sha: SHA2, uploaded: 2, deleted: 1 });
    expect(s.store.objects.has("site/old.html")).toBe(false);
    expect(s.store.objects.has("site/_astro/app.Ab12Cd34.css")).toBe(true);
  });

  it("storePort.putState forwards contentEncoding to putIfAbsent and putIfMatch", async () => {
    const calls: { key: string; opts?: Record<string, unknown> }[] = [];
    const store: VersionedObjectStore = {
      async get() { return undefined; },
      async getVersioned() { return { body: Buffer.from("{}"), etag: '"e1"' }; },
      async put(_b, key, _body, opts) { calls.push({ key: `put:${key}`, opts }); },
      async putIfAbsent(_b, key, _body, opts) { calls.push({ key: `absent:${key}`, opts }); return true; },
      async putIfMatch(_b, key, _body, _etag, opts) { calls.push({ key: `match:${key}`, opts }); return true; },
      async delete() {},
      async list() { return []; },
    };
    const sp = storePort(store, "b");
    await sp.putState("site/_deploy/state.ndjson.gz", new Uint8Array([1, 2]), undefined, { contentType: "application/x-ndjson", contentEncoding: "gzip" });
    await sp.putState("site/_deploy/state.ndjson.gz", new Uint8Array([3, 4]), '"e1"', { contentType: "application/x-ndjson", contentEncoding: "gzip" });
    expect(calls).toEqual([
      { key: "absent:site/_deploy/state.ndjson.gz", opts: { contentType: "application/x-ndjson", contentEncoding: "gzip" } },
      { key: "match:site/_deploy/state.ndjson.gz", opts: { contentType: "application/x-ndjson", cacheControl: "no-cache", contentEncoding: "gzip" } },
    ]);
  });

  it("storePort.list passes an unbounded limit (not 100k) for cold bootstrap pagination", async () => {
    const mem = new MemoryObjectStore();
    let observedLimit: number | undefined;
    const origList = mem.list.bind(mem);
    mem.list = async (bucket, prefix, limit) => {
      observedLimit = limit;
      return origList(bucket, prefix, limit);
    };
    await mem.put("b", "site/index.html", "hi");
    const sp = storePort(mem, "b");
    expect(await sp.list("site/")).toEqual(["site/index.html"]);
    expect(observedLimit).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("helpers and configuration", () => {
  it("maps content types, cache control and invalidation paths", () => {
    expect(contentType("a/b.woff2")).toBe("font/woff2");
    expect(contentType("x.unknown")).toBe("application/octet-stream");
    expect(cacheControl("robots.txt")).toBe("public, max-age=300");
    const hashedExport = `data/content/${"a".repeat(64)}.json`;
    expect(isHashedAsset("_astro/app.Ab12Cd34.css")).toBe(true);
    expect(isHashedAsset(hashedExport)).toBe(true);
    expect(isHashedAsset("data/content-manifest.json")).toBe(false);
    expect(isHashedAsset("data/content/not-a-hash.json")).toBe(false);
    expect(isHashedAsset(`data/content/${"A".repeat(64)}.json`)).toBe(false);
    expect(cacheControl(hashedExport)).toBe("public, max-age=31536000, immutable");
    expect(cacheControl("data/content-manifest.json")).toBe("public, max-age=60, must-revalidate");
    expect(cacheControl("data/content/not-a-hash.json")).toBe("public, max-age=300");
    expect(htmlPaths("404.html")).toEqual(["/404.html", "/404"]);
    expect(htmlPaths("nodes/n 1/index.html")).toEqual(["/nodes/n%201/", "/nodes/n%201", "/nodes/n%201/index.html"]);
  });

  it("plans targeted invalidation paths: exact below cap, bounded wildcards with exact overflow above cap, never /*, and fail-closed batching", () => {
    expect(planInvalidationPaths(["index.html", "about/index.html"])).toEqual(["/", "/about", "/about/", "/about/index.html", "/index.html"]);
    // Wildcard filenames never inject `/*`.
    expect(planInvalidationPaths(["*.html"])).toEqual(["/%2A", "/%2A.html"]);
    expect(planInvalidationPaths(["*/index.html"])).toEqual(["/%2A", "/%2A/", "/%2A/index.html"]);
    expect(planInvalidationPaths(["data/content-manifest.json"])).toEqual(["/data/content-manifest.json"]);

    const touched = [
      "index.html",
      "about/index.html",
      "404.html",
      "data/content-manifest.json",
      ...Array.from({ length: 30 }, (_, i) => `node/n-${i}/index.html`),
      ...Array.from({ length: 30 }, (_, i) => `leads/l-${i}/index.html`),
      "api/index.html",
      "data/api/index.html",
      "_astro/app.html",
    ];
    const collapsed = planInvalidationPaths(touched);
    // Extensionless `/about` and `/404` stay exact alongside `/about/*` so CloudFront purges both.
    expect(collapsed).toEqual(["/", "/404", "/404.html", "/about", "/about/*", "/data/content-manifest.json", "/index.html", "/leads/*", "/node/*"]);
    expect(collapsed).not.toContain("/*");
    expect(collapsed.some((p) => p.startsWith("/api") || p.startsWith("/data/api") || p.startsWith("/_astro"))).toBe(false);

    // 30 changed sections stay within CloudFront's 15-wildcard distribution limit using deterministic selection
    // and exact-path fallback for the remaining sections (zero silent drops, zero `/*`, zero protected prefixes).
    const thirtySections = Array.from({ length: 30 }, (_, i) => `section${String(i).padStart(2, "0")}/page/index.html`);
    const huge = planInvalidationPaths(thirtySections);
    expect(huge).toEqual(planInvalidationPaths([...thirtySections].reverse()));
    const hugeWildcards = huge.filter((p) => p.includes("*"));
    const hugeExact = huge.filter((p) => !p.includes("*"));
    expect(hugeWildcards).toHaveLength(MAX_WILDCARD_INVALIDATION_PATHS);
    expect(hugeExact).toHaveLength((30 - MAX_WILDCARD_INVALIDATION_PATHS) * 3);
    expect(huge).not.toContain("/*");
    expect(huge.some((p) => p.startsWith("/api") || p.startsWith("/data/api") || p.startsWith("/_astro"))).toBe(false);
    // Every changed section is covered either by its wildcard or by all 3 exact paths.
    for (let i = 0; i < 30; i++) {
      const name = `section${String(i).padStart(2, "0")}`;
      const covered = huge.includes(`/${name}/*`) || (huge.includes(`/${name}/page/`) && huge.includes(`/${name}/page`) && huge.includes(`/${name}/page/index.html`));
      expect(covered, name).toBe(true);
    }
    const batches = chunkInvalidationBatches(huge);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual(huge);

    // maxWildcards = 0 keeps every path exact (zero wildcards, zero dropped sections).
    const zeroWildcards = planInvalidationPaths(thirtySections, 10, 0);
    expect(zeroWildcards.filter((p) => p.includes("*"))).toEqual([]);
    expect(zeroWildcards).toHaveLength(90);

    // maxWildcards = 2 selects the 2 heaviest sections as wildcards and keeps the rest exact.
    const weighted = [
      ...Array.from({ length: 5 }, (_, i) => `alpha/p-${i}/index.html`),
      ...Array.from({ length: 4 }, (_, i) => `beta/p-${i}/index.html`),
      "gamma/p-0/index.html",
      "delta/p-0/index.html",
    ];
    const top2 = planInvalidationPaths(weighted, 5, 2);
    expect(top2.filter((p) => p.includes("*"))).toEqual(["/alpha/*", "/beta/*"]);
    expect(top2).toEqual([
      "/alpha/*",
      "/beta/*",
      "/delta/p-0",
      "/delta/p-0/",
      "/delta/p-0/index.html",
      "/gamma/p-0",
      "/gamma/p-0/",
      "/gamma/p-0/index.html",
    ]);

    // chunkInvalidationBatches: empty -> [], >3,000 exact paths -> 2 batches, >15 wildcards -> RangeError.
    expect(chunkInvalidationBatches([])).toEqual([]);
    const manyExact = Array.from({ length: MAX_INVALIDATION_PATHS_PER_REQUEST + 5 }, (_, i) => `/p/${String(i).padStart(4, "0")}.html`);
    const exactBatches = chunkInvalidationBatches(manyExact);
    expect(exactBatches).toHaveLength(2);
    expect(exactBatches[0]).toHaveLength(MAX_INVALIDATION_PATHS_PER_REQUEST);
    expect(exactBatches[1]).toHaveLength(5);
    expect(exactBatches.flat()).toEqual(manyExact);

    const tooManyWildcards = Array.from({ length: MAX_WILDCARD_INVALIDATION_PATHS + 1 }, (_, i) => `/s${i}/*`);
    expect(() => chunkInvalidationBatches(tooManyWildcards)).toThrow(RangeError);
    expect(() => chunkInvalidationBatches(tooManyWildcards)).toThrow(/exceeds the 15 active wildcard limit/);
    expect(MAX_INVALIDATION_PATHS).toBe(50);

    // invalidationCallerReference: deterministic, sensitive to paths, and <= 128 chars.
    const refA = invalidationCallerReference({ sha: SHA1, run_id: 9999999999 }, ["/a", "/b"]);
    const refB = invalidationCallerReference({ sha: SHA1, run_id: 9999999999 }, ["/a", "/b"]);
    const refC = invalidationCallerReference({ sha: SHA1, run_id: 9999999999 }, ["/a", "/c"]);
    expect(refA).toBe(refB);
    expect(refA).not.toBe(refC);
    expect(refA.length).toBeLessThanOrEqual(128);
  });

  it("parses the release pointer strictly", () => {
    expect(parsePointer(Buffer.from(JSON.stringify({ sha: SHA1, run_id: 1, digest: `sha256:${DIGEST}` })))).toEqual({ sha: SHA1, run_id: 1, digest: DIGEST });
    for (const bad of [{ sha: "x", run_id: 1, digest: `sha256:${DIGEST}` }, { sha: SHA1, run_id: 0, digest: `sha256:${DIGEST}` }, { sha: SHA1, run_id: 1, digest: DIGEST }]) {
      expect(() => parsePointer(Buffer.from(JSON.stringify(bad)))).toThrow(/pointer/);
    }
  });

  it("main.ts exports REQUIRED_ENV, defaults, and well-formed bundled trust roots", () => {
    expect([...REQUIRED_ENV]).toEqual(["SITE_BUCKET", "DISTRIBUTION_ID", "PLATFORM_REPO", "ATTESTATION_SIGNER_WORKFLOW", "BROKER_FUNCTION_NAME", "AWS_REGION"]);
    expect([...OPTIONAL_ENV]).toEqual(["SITE_PREFIX", "RELEASE_TAG", "WORKFLOW_PATH", "ATTESTATION_REF", "MIN_SITE_SHA", "GITHUB_API_BASE", "GITHUB_CALL_BUDGET"]);
    expect(DEFAULTS).toEqual({ SITE_PREFIX: "site/", RELEASE_TAG: "site-current", WORKFLOW_PATH: ".github/workflows/site.yml", ATTESTATION_REF: "refs/heads/main" });
    const env = { SITE_BUCKET: "b", DISTRIBUTION_ID: "E1", PLATFORM_REPO: REPO, ATTESTATION_SIGNER_WORKFLOW: `${REPO}/${WORKFLOW}`, BROKER_FUNCTION_NAME: "broker-deployer", AWS_REGION: "us-east-1" };
    expect(loadConfig(env)).toMatchObject({ repo: REPO, sitePrefix: "site/", releaseTag: "site-current", workflowPath: WORKFLOW, ref: "refs/heads/main", bucket: "b", callBudget: 30, minSha: undefined });
    // The signer comes from PLATFORM_REPO + ATTESTATION_SIGNER_WORKFLOW, never from CONTENT_REPO.
    expect(loadConfig({ ...env, CONTENT_REPO: "someone/content" }).repo).toBe(REPO);
    expect(loadConfig({ ...env, PLATFORM_REPO: "o/platform", ATTESTATION_SIGNER_WORKFLOW: "o/platform/.github/workflows/build.yml" })).toMatchObject({ repo: "o/platform", workflowPath: ".github/workflows/build.yml" });
    expect(() => loadConfig({ ...env, ATTESTATION_SIGNER_WORKFLOW: `other/repo/${WORKFLOW}` })).toThrow(/is not PLATFORM_REPO/);
    expect(() => loadConfig({ ...env, ATTESTATION_SIGNER_WORKFLOW: "shrincsnet/shrincs.review" })).toThrow(/ATTESTATION_SIGNER_WORKFLOW must be/);
    expect(() => loadConfig({ ...env, WORKFLOW_PATH: ".github/workflows/ci.yml" })).toThrow(/disagrees/);
    expect(loadConfig({ ...env, WORKFLOW_PATH: WORKFLOW }).workflowPath).toBe(WORKFLOW);
    expect(() => loadConfig({ ...env, ATTESTATION_REF: "refs/heads/dev" })).toThrow(/ATTESTATION_REF/);
    expect(loadConfig({ ...env, MIN_SITE_SHA: SHA1 }).minSha).toBe(SHA1);
    expect(() => loadConfig({ ...env, MIN_SITE_SHA: "abc" })).toThrow(/MIN_SITE_SHA/);
    expect(() => loadConfig({ ...env, SITE_PREFIX: "data/" })).toThrow(/data/);
    expect(() => loadConfig({ ...env, SITE_BUCKET: "" })).toThrow(/SITE_BUCKET/);
    expect(() => loadConfig({ ...env, PLATFORM_REPO: "not a repo" })).toThrow(/PLATFORM_REPO/);
    expect(() => loadConfig({ ...env, WORKFLOW_PATH: "../x.yml" })).toThrow(/WORKFLOW_PATH/);
    expect(typeof handler).toBe("function");
    // The bundled roots are whatever the owner pinned (creating-main.md 6a): they must parse, and once pinned
    // (non-empty) they must give at least one Fulcio CA and one transparency log. An empty file fails closed.
    const file = JSON.parse(readFileSync(new URL("../site-deployer/trusted-roots.json", import.meta.url), "utf8")) as { roots?: unknown };
    expect(Array.isArray(file.roots)).toBe(true);
    const roots = file.roots as TrustedRoot[];
    for (const r of roots) expect((r as { mediaType?: string }).mediaType).toMatch(/^application\/vnd\.dev\.sigstore\.trustedroot\+json;version=/);
    const loaded = loadBundledRoots();
    if (roots.length === 0) {
      expect(loaded.cas).toEqual([]);
    } else {
      expect(loaded.cas.length).toBeGreaterThan(0);
      expect(loaded.tlogs.length).toBeGreaterThan(0);
    }
  });

  it("readCapped stops at the cap", async () => {
    const stream = (n: number) => new Response(new Uint8Array(n)).body!;
    expect((await readCapped(stream(10), 10, 10)).length).toBe(10);
    await expect(readCapped(stream(11), undefined, 10)).rejects.toThrow(/cap/);
    await expect(readCapped(stream(5), 50, 10)).rejects.toThrow(/cap/);
  });
});

describe("deploy: the public pointer check (no API call when nothing changed)", () => {
  class CountingGithub extends FakeGithub {
    releases = 0;
    peek: (() => Promise<Uint8Array | undefined>) | undefined;
    override async getRelease() {
      this.releases++;
      return super.getRelease();
    }
    peekPointer = () => (this.peek ? this.peek() : Promise.resolve(undefined));
  }
  function counted() {
    const s = setup();
    const github = new CountingGithub();
    return { ...s, github, deps: { ...s.deps, github } };
  }

  it("stops before any API call when the public pointer equals the deployed one", async () => {
    const s = counted();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", sha: SHA1 }); // no state yet: no peek
    expect(s.github.releases).toBe(1);
    s.github.peek = async () => s.github.assets.get(POINTER_ASSET);
    expect(await deploy(CFG, s.deps, now)).toEqual({ outcome: "up-to-date", sha: SHA1 });
    expect(s.github.releases).toBe(1);
  });

  it("takes the full checked path when the public pointer is new, unreadable or fails", async () => {
    const s = counted();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    s.github.peek = async () => s.github.assets.get(POINTER_ASSET);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "deployed", sha: SHA2 });
    for (const peek of [async () => Buffer.from("not json"), async () => undefined, async () => { throw new Error("network"); }]) {
      s.github.peek = peek as () => Promise<Uint8Array | undefined>;
      const before = s.github.releases;
      expect(await deploy(CFG, s.deps, now)).toEqual({ outcome: "up-to-date", sha: SHA2 });
      expect(s.github.releases).toBe(before + 1);
    }
  });

  it("never deploys on the strength of the public pointer: a new pointer still needs the uploader check", async () => {
    const s = counted();
    s.github.publish({ sha: SHA1, runId: 4242, files: SITE_V1 });
    await deploy(CFG, s.deps, now);
    s.github.status[`${SHA1}...${SHA2}`] = "ahead";
    s.github.publish({ sha: SHA2, runId: 4243, files: SITE_V2 });
    s.github.uploader[POINTER_ASSET] = "someone";
    s.github.peek = async () => s.github.assets.get(POINTER_ASSET);
    expect(await deploy(CFG, s.deps, now)).toMatchObject({ outcome: "rejected", code: "uploader" });
  });
});

// ---------------------------------------------------------------- main.ts handler with the lib fakes

describe("main handler with lib fakes", () => {
  const ENV = { SITE_BUCKET: "public-site", DISTRIBUTION_ID: "E123", PLATFORM_REPO: REPO, ATTESTATION_SIGNER_WORKFLOW: `${REPO}/${WORKFLOW}`, BROKER_FUNCTION_NAME: "broker-deployer", AWS_REGION: "us-east-1" };

  function world() {
    const assets = new Map<number, { name: string; body: Uint8Array }>();
    const compare: Record<string, string> = {};
    const release = () => ({ id: 1, tag_name: "site-current", draft: false, prerelease: true, assets: [...assets.entries()].map(([id, a]) => ({ id, name: a.name, size: a.body.length, content_type: "application/octet-stream", uploader: { login: "github-actions[bot]" } })) });
    let publicPointer: Uint8Array | undefined;
    let limited = 0;
    const fetch = fakeFetch((req) => {
      const p = req.url.pathname;
      if (req.url.origin === "https://github.com") {
        return p === `/${REPO}/releases/download/site-current/site-current.json` && publicPointer ? new Response(Buffer.from(publicPointer), { status: 200 }) : new Response("Not Found", { status: 404 });
      }
      if (limited && req.url.origin === "https://api.github.com") {
        return jsonResponse({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(limited) });
      }
      if (req.url.origin === "https://api.github.com") expect(req.headers.authorization).toMatch(/ghs_deployer/);
      if (p === `/repos/${REPO}/releases/tags/site-current`) return assets.size ? jsonResponse(release()) : jsonResponse({ message: "Not Found" }, 404);
      const a = /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/.exec(p);
      if (a) return new Response(null, { status: 302, headers: { location: `https://objects.example.test/asset/${a[1]}` } });
      const o = /^\/asset\/(\d+)$/.exec(p);
      if (o && req.url.origin === "https://objects.example.test") {
        expect(req.headers.authorization).toBeUndefined();
        return new Response(Buffer.from(assets.get(Number(o[1]))!.body), { status: 200 });
      }
      const c = /^\/repos\/[^/]+\/[^/]+\/compare\/(.+)$/.exec(p);
      if (c) return jsonResponse({ status: compare[decodeURIComponent(c[1]!)] ?? "diverged", ahead_by: 1, behind_by: 0, commits: [] });
      return undefined;
    });
    const publish = (sha: string, runId: number, files: Record<string, string>) => {
      const tgz = gzipSync(makeTar(Object.entries(files).map(([name, body]) => ({ name: `./${name}`, body }))));
      const digest = sha256hex(tgz);
      assets.clear();
      assets.set(11, { name: SITE_ASSET, body: tgz });
      assets.set(12, { name: BUNDLE_ASSET, body: Buffer.from(makeBundle({ digest, id: { sha, runId } })) });
      assets.set(13, { name: POINTER_ASSET, body: Buffer.from(JSON.stringify({ sha, run_id: runId, digest: `sha256:${digest}` })) });
    };
    const store = new MemoryObjectStore();
    const cdn = new FakeCdn();
    const invoker = new FakeInvoker({ "broker-deployer": () => ({ token: "ghs_deployer", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: "read" } }) });
    const lines: string[] = [];
    const logger = makeLogger({ fn: "site-deployer" }, (line) => void lines.push(line));
    const run = makeSiteDeployer(loadConfig(ENV), { invoker, store, cdn, fetch, sleep: async () => {}, roots: ROOTS, logger, now });
    const pointerBody = () => assets.get(13)!.body;
    return {
      run, publish, compare, store, cdn, invoker, fetch, lines, pointerBody,
      set publicPointer(v: Uint8Array | undefined) { publicPointer = v; },
      set limited(v: number) { limited = v; },
    };
  }

  it("deploys through the broker token, S3 fake and CloudFront fake; then refuses a non-ancestor", async () => {
    const w = world();
    await w.store.put("public-site", "data/api-manifest.json", "{}");
    expect(await w.run({ kind: "workflow_run", delivery: "d-1" })).toEqual({ outcome: "no-release" });

    w.publish(SHA1, 4242, SITE_V1);
    expect(await w.run({ kind: "workflow_run", delivery: "d-2" })).toMatchObject({ outcome: "deployed", sha: SHA1, uploaded: 5 });
    expect(w.invoker.calls.length).toBeGreaterThan(0);
    expect(w.invoker.calls.every((c) => c.name === "broker-deployer" && JSON.stringify(c.payload) === '{"action":"token"}')).toBe(true);
    const idx = w.store.objects.get("public-site/site/index.html")!;
    expect(idx).toMatchObject({ contentType: "text/html; charset=utf-8", cacheControl: "public, max-age=60, must-revalidate" });
    expect(w.store.objects.get("public-site/site/_astro/app.Ab12Cd34.css")!.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(w.cdn.invalidations[0]).toMatchObject({ distributionId: "E123" });
    expect(w.cdn.invalidations[0]!.paths).toEqual(expect.arrayContaining(["/", "/index.html", "/about/"]));
    const stateObj = w.store.objects.get(`public-site/site/_deploy/${STATE_KEY_NAME}`)!;
    expect(stateObj.contentEncoding).toBe("gzip");
    const state = await decodeDeployStateNdjsonGz(stateObj.body);
    expect(state).toMatchObject({ sha: SHA1, run_id: 4242 });

    expect(await w.run()).toEqual({ outcome: "up-to-date", sha: SHA1 });

    w.publish(SHA2, 4243, SITE_V2);
    w.lines.length = 0;
    expect(await w.run()).toMatchObject({ outcome: "rejected", code: "not-ancestor" });
    // Exactly one structured line an alarm metric filter can match: { $.msg = "site-deployer.rejected" }.
    const rejected = w.lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "site-deployer.rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ level: "warn", fn: "site-deployer", code: "not-ancestor" });
    expect(typeof rejected[0].reason).toBe("string");
    w.compare[`${SHA1}...${SHA2}`] = "ahead";
    expect(await w.run()).toMatchObject({ outcome: "deployed", sha: SHA2, uploaded: 2, deleted: 1 });
    expect(w.store.objects.has("public-site/site/old.html")).toBe(false);
    expect(w.store.objects.has("public-site/site/_astro/app.Ab12Cd34.css")).toBe(true);
    expect((await w.store.get("public-site", "data/api-manifest.json"))!.toString()).toBe("{}");
    expect(w.fetch.requests.every((r) => r.method === "GET")).toBe(true);
  });

  it("fails when the state file changes underneath a deploy", async () => {
    const w = world();
    w.publish(SHA1, 4242, SITE_V1);
    await w.run();
    w.publish(SHA2, 4243, SITE_V2);
    w.compare[`${SHA1}...${SHA2}`] = "ahead";
    const orig = w.store.getVersioned.bind(w.store);
    w.store.getVersioned = async (b: string, k: string) => {
      const v = await orig(b, k);
      return v && { ...v, etag: '"stale"' };
    };
    await expect(w.run()).rejects.toThrow(/changed during the deploy/);
  });

  it("a scheduled run reads the pointer through the public link and makes no API call when nothing changed", async () => {
    const w = world();
    w.publish(SHA1, 4242, SITE_V1);
    await w.run({ kind: "workflow_run", delivery: "d-1" });
    const pointer = (await w.store.get("public-site", `site/_deploy/${STATE_KEY_NAME}`)) ? w.pointerBody() : undefined;
    w.publicPointer = pointer;
    const n = w.fetch.requests.length;
    expect(await w.run()).toEqual({ outcome: "up-to-date", sha: SHA1 });
    const made = w.fetch.requests.slice(n);
    expect(made.map((r) => r.url.origin)).toEqual(["https://github.com"]);
    expect(made[0]!.url.pathname).toBe(`/${REPO}/releases/download/site-current/site-current.json`);
    expect(made[0]!.headers.authorization).toBeUndefined();
    // A push-triggered run always takes the API path.
    const m = w.fetch.requests.length;
    expect(await w.run({ kind: "workflow_run", delivery: "d-2" })).toEqual({ outcome: "up-to-date", sha: SHA1 });
    expect(w.fetch.requests.slice(m).some((r) => r.url.origin === "https://github.com")).toBe(false);
  });

  it("returns rate-limited with one warn line instead of throwing when GitHub's limit outlasts the allowed wait", async () => {
    const w = world();
    w.publish(SHA1, 4242, SITE_V1);
    w.limited = Math.floor(Date.now() / 1000) + 2000;
    w.lines.length = 0;
    const r = await w.run({ kind: "workflow_run", delivery: "d-9" });
    expect(r).toMatchObject({ outcome: "rate-limited" });
    expect((r as { wait_ms: number }).wait_ms).toBeGreaterThan(60_000);
    const lines = w.lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "site-deployer.rate-limited");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", delivery: "d-9" });
  });

  it("logs site-deployer.invalidations-deferred at warn level when CloudFront reports TooManyInvalidationsInProgress", async () => {
    const w = world();
    w.publish(SHA1, 4242, SITE_V1);
    w.cdn.invalidate = async () => {
      throw Object.assign(new Error("quota reached"), { name: "TooManyInvalidationsInProgress" });
    };
    w.lines.length = 0;
    const r = await w.run({ kind: "workflow_run", delivery: "d-cf" });
    expect(r).toMatchObject({ outcome: "deployed", sha: SHA1, invalidated: 0 });
    expect(r.outcome === "deployed" && r.deferred_invalidations).toBeGreaterThan(0);
    const deferredLines = w.lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "site-deployer.invalidations-deferred");
    expect(deferredLines).toHaveLength(1);
    expect(deferredLines[0]).toMatchObject({ level: "warn", delivery: "d-cf", sha: SHA1, run_id: 4242 });
  });
});

describe("unpack caps and Lambda memory", () => {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  it("leave ample headroom past the 2026-12-17 >4 GiB site and lift Node's 4 GiB gunzipSync cap (#64150)", () => {
    // Measured from 2026-12-13 (69 MB / 505 MiB) and 2026-12-17 (~597 MB compressed, >=4.13 GiB unpacked).
    expect(DEFAULT_LIMITS.maxCompressedBytes).toBeGreaterThanOrEqual(2 * GiB);
    expect(DEFAULT_LIMITS.maxTotalBytes).toBeGreaterThan(4 * GiB);
    expect(DEFAULT_LIMITS.maxTotalBytes).toBeGreaterThanOrEqual(16 * GiB);
    expect(DEFAULT_LIMITS.maxFiles).toBeGreaterThanOrEqual(4 * 20_963);
    expect(DEFAULT_LIMITS.maxFileBytes).toBeGreaterThanOrEqual(4 * 107 * MiB);
    expect(SITE_DOWNLOAD_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });

  it("fit in the deployer's memory and /tmp ephemeral storage when streaming site.tgz to /tmp", () => {
    const tf = readFileSync(new URL("../../modules/web-host/main.tf", import.meta.url), "utf8");
    const block = tf.slice(tf.indexOf('resource "aws_lambda_function" "deployer"'));
    const mem = Number(/memory_size\s*=\s*(\d+)/.exec(block)?.[1]);
    const ephemeral = Number(/ephemeral_storage\s*\{\s*size\s*=\s*(\d+)/.exec(block)?.[1]);
    expect(mem).toBeGreaterThanOrEqual(4096);
    expect(mem * MiB).toBeGreaterThanOrEqual(2 * (DEFAULT_LIMITS.maxFileBytes + MAX_INFLIGHT_UPLOAD_BYTES));
    expect(ephemeral * MiB).toBeGreaterThanOrEqual(DEFAULT_LIMITS.maxCompressedBytes + 1024 * MiB);
  });
});

describe("streaming unpack and post-pack archive guard (#64150)", () => {
  const tgz = (entries: Parameters<typeof makeTar>[0]) => gzipSync(makeTar(entries));

  it("scans, hashes, selects, and extracts entries via streaming gunzip including zero-byte files", async () => {
    const archive = tgz([
      { name: "./", type: "5" },
      { name: "./index.html", body: "<h1>hi</h1>" },
      { name: "./empty.txt", body: "" },
      { name: "./_astro/app.js", body: "console.log(1);" },
    ]);
    const hashes = await scanTarGz(archive);
    expect(Object.keys(hashes).sort()).toEqual(["_astro/app.js", "empty.txt", "index.html"]);
    expect(hashes["index.html"]).toBe(sha256hex(Buffer.from("<h1>hi</h1>")));
    expect(hashes["empty.txt"]).toBe(sha256hex(Buffer.alloc(0)));

    const selected: { path: string; text: string }[] = [];
    for await (const f of streamSelectedTarGz(archive, new Set(["_astro/app.js", "empty.txt"]))) {
      selected.push({ path: f.path, text: Buffer.from(f.body).toString("utf8") });
    }
    expect(selected).toEqual([
      { path: "empty.txt", text: "" },
      { path: "_astro/app.js", text: "console.log(1);" },
    ]);
    const single = await readTarGzEntry(archive, "index.html");
    expect(Buffer.from(single!).toString("utf8")).toBe("<h1>hi</h1>");
    expect(await readTarGzEntry(archive, "missing.html")).toBeUndefined();
  });

  it("rejects gzip bombs, cap violations, symlinks, duplicates, unsafe paths, and truncated archives in streaming mode", async () => {
    await expect(scanTarGz(tgz([{ name: "../evil.html", body: "x" }]))).rejects.toThrow(/unsafe path/);
    await expect(scanTarGz(tgz([{ name: "_deploy/state.json", body: "{}" }]))).rejects.toThrow(/reserved path/);
    await expect(scanTarGz(tgz([{ name: "link", type: "2" }]))).rejects.toThrow(/not allowed/);
    await expect(scanTarGz(tgz([{ name: "a.html", body: "1" }, { name: "./a.html", body: "2" }]))).rejects.toThrow(/duplicate/);
    await expect(scanTarGz(tgz([{ name: "a.html", body: "1" }, { name: "b.html", body: "2" }]), { ...DEFAULT_LIMITS, maxFiles: 1 })).rejects.toThrow(/too many/);
    const big = new Uint8Array(2 * 1024 * 1024);
    await expect(scanTarGz(tgz([{ name: "a.bin", body: big }]), { ...DEFAULT_LIMITS, maxTotalBytes: 1024 * 1024 })).rejects.toThrow(/size cap/);
    await expect(scanTarGz(tgz([{ name: "a.bin", body: big }]), { ...DEFAULT_LIMITS, maxFileBytes: 1024 })).rejects.toThrow(/too large/);
    await expect(scanTarGz(Buffer.from("not gzip"))).rejects.toThrow(/gunzip/);
    // Post-EOF trailing zero bomb (> 1 MiB after the 512-byte zero marker).
    const trailingBomb = Buffer.concat([makeTar([{ name: "ok.html", body: "ok" }]), Buffer.alloc(2 * 1024 * 1024)]);
    await expect(scanTarGz(gzipSync(trailingBomb))).rejects.toThrow(/size cap/);
  });

  it("handles >4 GiB logical tar streams past 2^32 bytes without 32-bit wraparound or buffering", async () => {
    const MiB = 1024 * 1024;
    const chunk = new Uint8Array(MiB); // reused 1 MiB chunk so the test allocates O(1) RAM
    const fileSize = 256 * MiB; // 17 files * 256 MiB = 4.25 GiB (> 2^32)
    const fileCount = 17;
    function makeHeader(name: string, size: number): Uint8Array {
      const h = new Uint8Array(512);
      const put = (off: number, len: number, s: string) => h.set(new TextEncoder().encode(s).subarray(0, len), off);
      put(0, 100, name);
      put(100, 8, "0000644\0");
      put(108, 8, "0000000\0");
      put(116, 8, "0000000\0");
      put(124, 12, `${size.toString(8).padStart(11, "0")}\0`);
      put(136, 12, "00000000000\0");
      h[156] = "0".charCodeAt(0);
      put(257, 6, "ustar\0");
      put(263, 2, "00");
      for (let i = 148; i < 156; i++) h[i] = 0x20;
      let sum = 0;
      for (const b of h) sum += b;
      put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
      return h;
    }
    async function* syntheticOver4GiBTar(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < fileCount; i++) {
        yield makeHeader(`./chunk-${i}.bin`, fileSize);
        for (let m = 0; m < fileSize / MiB; m++) yield chunk;
      }
      yield new Uint8Array(1024);
    }
    let seen = 0;
    for await (const entry of streamRawTar(syntheticOver4GiBTar(), DEFAULT_LIMITS, { hashAll: false })) {
      seen++;
      expect(entry.path).toMatch(/^chunk-\d+\.bin$/);
    }
    // hashAll: false + no selected yields 0 entries while still validating all 4.25 GiB; confirm cap enforcement too.
    expect(seen).toBe(0);
    await expect((async () => {
      for await (const _ of streamRawTar(syntheticOver4GiBTar(), { ...DEFAULT_LIMITS, maxTotalBytes: 4 * 1024 * MiB }, {})) {
        // drain
      }
    })()).rejects.toThrow(/size cap/);
  });

  it("uploadStreamPhase bounds concurrency and in-flight bytes, drains started puts, and stops the iterator on failure", async () => {
    const failure = new Error("stream put boom");
    let pulled = 0;
    let closed = false;
    async function* gen() {
      try {
        for (let i = 0; i < 10; i++) {
          pulled++;
          yield { path: `${i}.js`, body: new Uint8Array(100) };
        }
      } finally {
        closed = true;
      }
    }
    let active = 0;
    let peak = 0;
    let settled = 0;
    let started = 0;
    await expect(uploadStreamPhase(gen(), async (file) => {
      started++;
      peak = Math.max(peak, ++active);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, file.path === "1.js" ? 1 : 5));
        if (file.path === "1.js") throw failure;
      } finally {
        active--;
        settled++;
      }
    }, 3, 250)).rejects.toBe(failure);
    expect(peak).toBeLessThanOrEqual(3);
    expect(closed).toBe(true);
    expect(pulled).toBeLessThan(10);
    expect(settled).toBe(started);
  });

  it("measureSiteOutput validates site/dist + site.tgz against site-deployer limits", () => {
    const dir = mkdtempSync(join(tmpdir(), "site-guard-"));
    try {
      const dist = join(dir, "dist");
      const archive = join(dir, "site.tgz");
      writeFileSync(archive, Buffer.alloc(1024));
      mkdirSync(dist);
      writeFileSync(join(dist, "index.html"), "<h1>ok</h1>");
      const ok = measureSiteOutput(dist, archive);
      expect(ok.violations).toEqual([]);
      expect(ok.stats.fileCount).toBe(1);

      const fail = measureSiteOutput(dist, archive, { ...DEFAULT_LIMITS, maxTotalBytes: 5, maxCompressedBytes: 512 });
      expect(fail.violations.some((v) => v.includes("compressed size"))).toBe(true);
      expect(fail.violations.some((v) => v.includes("uncompressed bytes"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
