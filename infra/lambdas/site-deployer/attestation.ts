// Verifies the GitHub Artifact Attestation for site.tgz (03 §2.3 A, T-25; ADR 5050). Minimal Sigstore bundle
// verifier on node:crypto only:
//   1. leaf (Fulcio) certificate chains to a pinned certificate authority from the trusted roots;
//   2. at least one VERIFIED timestamp (RFC 3161 token from a pinned TSA, or a Rekor signed entry timestamp from
//      a pinned transparency log whose body binds this envelope) falls inside the leaf's validity window;
//   3. the DSSE signature over PAE(payloadType, payload) verifies with the leaf key;
//   4. the leaf's Fulcio identity is site.yml at refs/heads/main of the configured repo, issued by GitHub Actions;
//   5. the in-toto statement is SLSA provenance whose subject sha256 is the digest of site.tgz.
// Anything unexpected fails closed with an AttestationError.
import { X509Certificate, createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { DerError, children, content, decodeOid, decodeString, decodeTime, expectTag, readTlv, whole } from "./der.ts";

export class AttestationError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

export const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";
export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
export const IN_TOTO_STATEMENT_V1 = "https://in-toto.io/Statement/v1";
export const IN_TOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json";

/** Fulcio certificate extension OIDs (1.3.6.1.4.1.57264.1.*). */
export const FULCIO = {
  issuerV1: "1.3.6.1.4.1.57264.1.1", // raw string (deprecated)
  issuer: "1.3.6.1.4.1.57264.1.8",
  buildSignerUri: "1.3.6.1.4.1.57264.1.9",
  runnerEnvironment: "1.3.6.1.4.1.57264.1.11",
  sourceRepositoryUri: "1.3.6.1.4.1.57264.1.12",
  sourceRepositoryDigest: "1.3.6.1.4.1.57264.1.13",
  sourceRepositoryRef: "1.3.6.1.4.1.57264.1.14",
  buildConfigUri: "1.3.6.1.4.1.57264.1.18",
  buildTrigger: "1.3.6.1.4.1.57264.1.20",
  runInvocationUri: "1.3.6.1.4.1.57264.1.21",
} as const;

/** site.yml runs on main pushes, schedules, and manual dispatch (the publish job refuses non-main refs). */
export const ALLOWED_TRIGGERS: readonly string[] = ["push", "schedule", "workflow_dispatch"];

const OID_SHA = { "2.16.840.1.101.3.4.2.1": "sha256", "2.16.840.1.101.3.4.2.2": "sha384", "2.16.840.1.101.3.4.2.3": "sha512" } as Record<string, string>;
const OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
const OID_TST_INFO = "1.2.840.113549.1.9.16.1.4";
const OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
const OID_CODE_SIGNING = "1.3.6.1.5.5.7.3.3";

// ---------------------------------------------------------------- input shapes (Sigstore JSON encodings)

interface RawBytes {
  rawBytes: string;
}
interface ValidFor {
  start?: string;
  end?: string;
}

/** One Sigstore TrustedRoot document (as printed by `gh attestation trusted-root`, one per line). */
export interface TrustedRoot {
  mediaType?: string;
  tlogs?: { baseUrl?: string; hashAlgorithm?: string; publicKey: { rawBytes: string; keyDetails?: string; validFor?: ValidFor }; logId: { keyId: string } }[];
  certificateAuthorities?: { uri?: string; certChain: { certificates: RawBytes[] }; validFor?: ValidFor }[];
  timestampAuthorities?: { uri?: string; certChain: { certificates: RawBytes[] }; validFor?: ValidFor }[];
}

export interface InclusionProof {
  logIndex: string | number;
  rootHash: string;
  treeSize: string | number;
  hashes: string[];
  checkpoint?: { envelope: string };
}

export interface SigstoreBundle {
  mediaType?: string;
  verificationMaterial: {
    certificate?: RawBytes;
    x509CertificateChain?: { certificates: RawBytes[] };
    tlogEntries?: {
      logIndex: string | number;
      logId: { keyId: string };
      kindVersion?: { kind: string; version: string };
      integratedTime?: string | number;
      inclusionPromise?: { signedEntryTimestamp: string };
      inclusionProof?: InclusionProof;
      canonicalizedBody: string;
    }[];
    timestampVerificationData?: { rfc3161Timestamps?: { signedTimestamp: string }[] };
  };
  dsseEnvelope: { payload: string; payloadType: string; signatures: { sig: string; keyid?: string }[] };
}

export interface ExpectedAttestation {
  /** owner/repo, e.g. shrincsnet/shrincs.review. */
  repo: string;
  /** e.g. .github/workflows/site.yml */
  workflowPath: string;
  /** refs/heads/main */
  ref: string;
  /** sha256 hex of site.tgz (lowercase, no prefix). */
  digest: string;
  /** Commit the release pointer claims; must equal the certificate's source repository digest. */
  sha: string;
  /** Workflow run the pointer claims; must match the certificate's run invocation URI. */
  runId: number;
  /** Subject name in the statement. */
  subjectName: string;
}

export interface VerifiedAttestation {
  trigger: string;
  sha: string;
  runId: number;
  signedAt: Date;
  timestamps: ("rfc3161" | "tlog")[];
  signerUri: string;
}

// ---------------------------------------------------------------- helpers

const b64 = (s: string): Buffer => {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(s)) throw new AttestationError("bundle", "bad base64");
  return Buffer.from(s, "base64");
};
const sha = (alg: string, data: Uint8Array) => createHash(alg).update(data).digest();
const fail = (code: string, msg: string): never => {
  throw new AttestationError(code, msg);
};

function cert(der: Uint8Array, what: string): X509Certificate {
  try {
    return new X509Certificate(der);
  } catch {
    return fail("certificate", `${what} is not an X.509 certificate`);
  }
}

function within(t: Date, from: Date | undefined, to: Date | undefined): boolean {
  return (!from || t.getTime() >= from.getTime()) && (!to || t.getTime() <= to.getTime());
}
const dateOf = (s: string | undefined) => (s ? new Date(s) : undefined);

/** Hash for a signature made by this key (EdDSA uses undefined; ECDSA hash follows the curve; RSA/others use sha256). */
function hashFor(key: KeyObject): string | undefined {
  if (key.asymmetricKeyType === "ed25519" || key.asymmetricKeyType === "ed448") return undefined;
  const curve = key.asymmetricKeyDetails?.namedCurve;
  if (curve === "secp384r1") return "sha384";
  if (curve === "secp521r1") return "sha512";
  return "sha256";
}

/** DSSE pre-authentication encoding. */
export function pae(payloadType: string, payload: Uint8Array): Buffer {
  const t = Buffer.from(payloadType, "utf8");
  return Buffer.concat([Buffer.from(`DSSEv1 ${t.length} `), t, Buffer.from(` ${payload.length} `), Buffer.from(payload)]);
}

/** Extensions of a certificate as OID → raw extnValue bytes. */
export function certExtensions(der: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const certTlv = expectTag(readTlv(der), 0x30, "Certificate");
  const tbs = expectTag(children(der, certTlv)[0], 0x30, "TBSCertificate");
  const ext = children(der, tbs).find((c) => c.tag === 0xa3);
  if (!ext) return out;
  const list = expectTag(children(der, ext)[0], 0x30, "Extensions");
  for (const e of children(der, list)) {
    const parts = children(der, e);
    const id = decodeOid(content(der, expectTag(parts[0], 0x06, "extnID")));
    const value = expectTag(parts[parts.length - 1], 0x04, "extnValue");
    if (out.has(id)) fail("certificate", `duplicate extension ${id}`);
    out.set(id, content(der, value));
  }
  return out;
}

/** Fulcio v2 extensions hold a DER UTF8String; the deprecated v1 issuer holds raw bytes. */
function fulcioString(ext: Map<string, Uint8Array>, id: string): string | undefined {
  const v = ext.get(id);
  if (!v) return undefined;
  if (id === FULCIO.issuerV1) return decodeString(v);
  let t: ReturnType<typeof readTlv>;
  try {
    t = readTlv(v);
  } catch (e) {
    // Malformed certificate bytes are a rejection, not an infrastructure failure for the deploy handler.
    if (e instanceof DerError) return fail("certificate", `extension ${id} is malformed (${e.message})`);
    throw e;
  }
  if (t.tag !== 0x0c || t.end !== v.length) fail("certificate", `extension ${id} is not a UTF8String`);
  return decodeString(content(v, t));
}

/** Verify `leaf` up to a self-signed root through one of the pinned chains, at time `t`. */
function chainsTo(leaf: X509Certificate, chains: { certs: X509Certificate[]; validFor?: ValidFor }[], t: Date): boolean {
  for (const ch of chains) {
    if (!within(t, dateOf(ch.validFor?.start), dateOf(ch.validFor?.end))) continue;
    let cur = leaf;
    let ok = ch.certs.length > 0;
    for (const issuer of ch.certs) {
      if (!issuer.ca || !cur.checkIssued(issuer) || !cur.verify(issuer.publicKey) || !within(t, new Date(issuer.validFrom), new Date(issuer.validTo))) {
        ok = false;
        break;
      }
      cur = issuer;
    }
    if (ok && cur.checkIssued(cur) && cur.verify(cur.publicKey)) return true;
  }
  return false;
}

const parseChains = (cas: { certChain: { certificates: RawBytes[] }; validFor?: ValidFor }[] | undefined, what: string) =>
  (cas ?? []).map((ca) => ({ certs: ca.certChain.certificates.map((c, i) => cert(b64(c.rawBytes), `${what} certificate ${i}`)), validFor: ca.validFor }));

// ---------------------------------------------------------------- RFC 3161

/** Verify one RFC 3161 time-stamp token over `signature`; returns genTime or throws. */
export function verifyRfc3161(token: Uint8Array, signature: Uint8Array, tsas: { certs: X509Certificate[]; validFor?: ValidFor }[]): Date {
  try {
    const ci = expectTag(readTlv(token), 0x30, "ContentInfo");
    if (ci.end !== token.length) fail("timestamp", "trailing bytes");
    const [ctype, wrapped] = children(token, ci);
    if (decodeOid(content(token, expectTag(ctype, 0x06, "contentType"))) !== OID_SIGNED_DATA) fail("timestamp", "not SignedData");
    const sd = expectTag(children(token, expectTag(wrapped, 0xa0, "content"))[0], 0x30, "SignedData");
    const sdParts = children(token, sd);
    const encap = expectTag(sdParts[2], 0x30, "encapContentInfo");
    const [eType, eWrapped] = children(token, encap);
    if (decodeOid(content(token, expectTag(eType, 0x06, "eContentType"))) !== OID_TST_INFO) fail("timestamp", "not TSTInfo");
    const tstOctets = expectTag(children(token, expectTag(eWrapped, 0xa0, "eContent"))[0], 0x04, "eContent");
    const tstInfo = content(token, tstOctets);

    const signerInfos = expectTag(sdParts[sdParts.length - 1], 0x31, "signerInfos");
    const signers = children(token, signerInfos);
    if (signers.length !== 1) fail("timestamp", "expected exactly one signer");
    const si = children(token, signers[0]!);
    const digestAlg = OID_SHA[decodeOid(content(token, children(token, expectTag(si[2], 0x30, "digestAlgorithm"))[0]!))];
    if (!digestAlg) fail("timestamp", "unsupported digest algorithm");
    const signedAttrs = expectTag(si[3], 0xa0, "signedAttrs");
    const sig = content(token, expectTag(si[si.length - 1], 0x04, "signature"));

    // messageDigest attribute must equal H(TSTInfo).
    let md: Uint8Array | undefined;
    for (const attr of children(token, signedAttrs)) {
      const [aType, aValues] = children(token, attr);
      if (decodeOid(content(token, aType!)) === OID_MESSAGE_DIGEST) md = content(token, expectTag(children(token, aValues!)[0], 0x04, "messageDigest"));
    }
    if (!md || !sha(digestAlg!, tstInfo).equals(md)) fail("timestamp", "messageDigest does not match TSTInfo");
    // The signature covers the DER SET OF attributes (the [0] IMPLICIT tag re-tagged as 0x31).
    const signedBytes = Buffer.from(whole(token, signedAttrs));
    signedBytes[0] = 0x31;

    // TSTInfo: version, policy, messageImprint {alg, hash}, serial, genTime, ...
    const tst = readTlv(tstInfo);
    const tParts = children(tstInfo, tst);
    const imprint = children(tstInfo, expectTag(tParts[2], 0x30, "messageImprint"));
    const impAlg = OID_SHA[decodeOid(content(tstInfo, children(tstInfo, imprint[0]!)[0]!))];
    if (!impAlg) fail("timestamp", "unsupported imprint algorithm");
    if (!sha(impAlg!, signature).equals(content(tstInfo, expectTag(imprint[1], 0x04, "hashedMessage")))) fail("timestamp", "imprint does not cover the signature");
    const gt = expectTag(tParts[4], 0x18, "genTime");
    const genTime = decodeTime(gt.tag, content(tstInfo, gt));

    for (const tsa of tsas) {
      const signer = tsa.certs[0];
      if (!signer || !within(genTime, dateOf(tsa.validFor?.start), dateOf(tsa.validFor?.end))) continue;
      if (!within(genTime, new Date(signer.validFrom), new Date(signer.validTo))) continue;
      if (!cryptoVerify(digestAlg!, signedBytes, signer.publicKey, sig)) continue;
      if (tsa.certs.length > 1 && !chainsTo(signer, [{ certs: tsa.certs.slice(1) }], genTime)) continue;
      return genTime;
    }
    return fail("timestamp", "no pinned TSA signed this token");
  } catch (e) {
    if (e instanceof DerError) fail("timestamp", `malformed token (${e.message})`);
    throw e;
  }
}

// ---------------------------------------------------------------- Rekor transparency log (SET & RFC 6962 inclusion proof)

type TlogEntry = NonNullable<SigstoreBundle["verificationMaterial"]["tlogEntries"]>[number];

function parseNonNegativeBigInt(v: string | number, what: string): bigint {
  const s = typeof v === "number" ? (Number.isSafeInteger(v) && v >= 0 ? String(v) : "") : typeof v === "string" ? v : "";
  if (!/^(?:0|[1-9]\d*)$/.test(s)) fail("tlog", `bad ${what}`);
  return BigInt(s);
}

const hashLeaf = (leaf: Uint8Array) => sha("sha256", Buffer.concat([Buffer.of(0x00), leaf]));
const hashNode = (left: Uint8Array, right: Uint8Array) => sha("sha256", Buffer.concat([Buffer.of(0x01), left, right]));

function decomposeInclusionProof(index: bigint, size: bigint): { inner: number; border: number } {
  const x = index ^ (size - 1n);
  const inner = x === 0n ? 0 : x.toString(2).length;
  let border = 0;
  let shifted = index >> BigInt(inner);
  while (shifted > 0n) {
    if ((shifted & 1n) === 1n) border++;
    shifted >>= 1n;
  }
  return { inner, border };
}

/**
 * Verify an RFC 6962 Merkle inclusion proof and its C2SP Signed Note checkpoint against a pinned Rekor key.
 * Works with both ECDSA (Rekor v1) and Ed25519 (Rekor v2 `log2025-1`).
 */
export function verifyInclusionProof(proof: InclusionProof, leafBytes: Uint8Array, logKey: KeyObject, logKeyId: Buffer): void {
  const index = parseNonNegativeBigInt(proof.logIndex, "inclusionProof.logIndex");
  const treeSize = parseNonNegativeBigInt(proof.treeSize, "inclusionProof.treeSize");
  if (treeSize <= 0n || index >= treeSize) fail("tlog", "inclusionProof index out of tree bounds");
  const rootHash = b64(proof.rootHash);
  if (rootHash.length !== 32) fail("tlog", "inclusionProof rootHash must be 32 bytes");
  if (!Array.isArray(proof.hashes)) fail("tlog", "inclusionProof hashes missing");
  const hashes = proof.hashes.map((h) => {
    const buf = b64(h);
    if (buf.length !== 32) fail("tlog", "inclusionProof hash must be 32 bytes");
    return buf;
  });

  const { inner, border } = decomposeInclusionProof(index, treeSize);
  if (hashes.length !== inner + border) fail("tlog", `inclusionProof expected ${inner + border} hashes, got ${hashes.length}`);

  let h: Buffer = hashLeaf(leafBytes);
  for (let i = 0; i < inner; i++) {
    const sibling = hashes[i]!;
    h = ((index >> BigInt(i)) & 1n) === 0n ? hashNode(h, sibling) : hashNode(sibling, h);
  }
  for (let i = inner; i < hashes.length; i++) {
    h = hashNode(hashes[i]!, h);
  }
  if (!h.equals(rootHash)) fail("tlog", "inclusionProof root hash mismatch");

  // Verify C2SP Signed Note checkpoint binding treeSize and rootHash under the pinned transparency log key.
  const envelope = proof.checkpoint?.envelope;
  if (typeof envelope !== "string" || !envelope) return fail("tlog", "inclusionProof missing checkpoint envelope");
  const sep = envelope.indexOf("\n\n");
  if (sep <= 0) fail("tlog", "malformed checkpoint envelope");
  const noteBody = envelope.slice(0, sep);
  const noteText = `${noteBody}\n`;
  const lines = noteBody.split("\n");
  if (lines.length < 3 || !lines[0]) fail("tlog", "malformed checkpoint body");
  if (!/^[1-9]\d*$/.test(lines[1]!) || BigInt(lines[1]!) !== treeSize) fail("tlog", "checkpoint treeSize mismatch");
  if (!b64(lines[2]!).equals(rootHash)) fail("tlog", "checkpoint rootHash mismatch");

  const sigLines = envelope.slice(sep + 2).split("\n").filter((l) => l.length > 0);
  if (sigLines.length === 0) fail("tlog", "checkpoint has no signatures");
  const keyHint = logKeyId.subarray(0, 4);
  const noteBytes = Buffer.from(noteText, "utf8");
  let verifiedSig = false;
  for (const line of sigLines) {
    if (!line.startsWith("\u2014 ")) continue;
    const sp = line.indexOf(" ", 2);
    if (sp <= 2) continue;
    let decoded: Buffer;
    try {
      decoded = b64(line.slice(sp + 1));
    } catch {
      continue;
    }
    if (decoded.length <= 4 || !decoded.subarray(0, 4).equals(keyHint)) continue;
    if (cryptoVerify(hashFor(logKey), noteBytes, logKey, decoded.subarray(4))) {
      verifiedSig = true;
      break;
    }
  }
  if (!verifiedSig) fail("tlog", "checkpoint signature did not verify");
}

function verifyTlogBodyBinding(bodyBytes: Buffer, env: SigstoreBundle["dsseEnvelope"], leafDer: Uint8Array): void {
  let body: {
    kind?: string;
    spec?: {
      payloadHash?: { algorithm?: string; value?: string };
      signatures?: { signature?: string; verifier?: string }[];
      dsseV002?: {
        payloadHash?: { algorithm?: string; digest?: string };
        signatures?: { content?: string; verifier?: { x509Certificate?: { rawBytes?: string } } }[];
      };
    };
  };
  try {
    body = JSON.parse(bodyBytes.toString("utf8"));
  } catch {
    return fail("tlog", "body is not JSON");
  }
  if (body.kind !== "dsse") fail("tlog", `unsupported entry kind ${String(body.kind)}`);
  const expectedHash = sha("sha256", b64(env.payload));
  const sigBytes = b64(env.signatures[0]!.sig);

  if (body.spec?.dsseV002) {
    const v2 = body.spec.dsseV002;
    const alg = (v2.payloadHash?.algorithm ?? "").toUpperCase();
    if ((alg !== "SHA2_256" && alg !== "SHA256") || !v2.payloadHash?.digest || !b64(v2.payloadHash.digest).equals(expectedHash)) {
      fail("tlog", "entry does not cover this payload");
    }
    const leafBuf = Buffer.from(leafDer);
    const bound = (v2.signatures ?? []).some((s) => {
      if (!s.content || !s.verifier?.x509Certificate?.rawBytes) return false;
      try {
        return b64(s.content).equals(sigBytes) && b64(s.verifier.x509Certificate.rawBytes).equals(leafBuf);
      } catch {
        return false;
      }
    });
    if (!bound) fail("tlog", "entry does not cover this signature and certificate");
    return;
  }

  if (body.spec?.payloadHash?.algorithm !== "sha256" || body.spec.payloadHash.value?.toLowerCase() !== expectedHash.toString("hex")) {
    fail("tlog", "entry does not cover this payload");
  }
  const leafPem = new X509Certificate(leafDer).toString().trim();
  const bound = (body.spec?.signatures ?? []).some((s) => {
    if (!s.signature || !s.verifier) return false;
    try {
      return b64(s.signature).equals(sigBytes) && b64(s.verifier).toString("utf8").trim() === leafPem;
    } catch {
      return false;
    }
  });
  if (!bound) fail("tlog", "entry does not cover this signature and certificate");
}

export interface VerifiedTlogEntry {
  /** Signed entry timestamp from inclusionPromise (undefined for Rekor v2 proof-only entries). */
  at?: Date;
  validFor?: ValidFor;
  verifiedProof: boolean;
  verifiedPromise: boolean;
}

/** Verify a Rekor entry (SET and/or RFC 6962 Merkle inclusion proof + checkpoint) and bind its `dsse` body to this envelope. */
export function verifyTlogEntry(entry: TlogEntry, env: SigstoreBundle["dsseEnvelope"], leafDer: Uint8Array, tlogs: NonNullable<TrustedRoot["tlogs"]>): VerifiedTlogEntry {
  if (!entry.inclusionPromise && !entry.inclusionProof) fail("tlog", "no inclusion promise or inclusion proof");
  const keyId = b64(entry.logId.keyId);
  const log = tlogs.find((l) => b64(l.logId.keyId).equals(keyId));
  if (!log) fail("tlog", "log not in trusted roots");
  const key = createPublicKey({ key: b64(log!.publicKey.rawBytes), format: "der", type: "spki" });
  const bodyBytes = b64(entry.canonicalizedBody);

  verifyTlogBodyBinding(bodyBytes, env, leafDer);

  let verifiedProof = false;
  if (entry.inclusionProof) {
    // The two indexes are not compared. On the sharded Rekor v1 log `entry.logIndex` counts across every shard and
    // `inclusionProof.logIndex` counts inside the shard's own tree, so they differ on every real GitHub attestation.
    // The proof binds the body to the tree-local index; the signed entry timestamp below binds it to the global one.
    verifyInclusionProof(entry.inclusionProof, bodyBytes, key, keyId);
    verifiedProof = true;
  }

  let at: Date | undefined;
  let verifiedPromise = false;
  if (entry.inclusionPromise) {
    const integrated = Number(entry.integratedTime);
    const index = Number(entry.logIndex);
    if (!Number.isSafeInteger(integrated) || !Number.isSafeInteger(index)) fail("tlog", "bad entry numbers");
    // Canonical JSON with sorted keys, as Rekor signs it.
    const payload = `{"body":${JSON.stringify(entry.canonicalizedBody)},"integratedTime":${integrated},"logID":${JSON.stringify(keyId.toString("hex"))},"logIndex":${index}}`;
    if (!cryptoVerify(hashFor(key), Buffer.from(payload), key, b64(entry.inclusionPromise.signedEntryTimestamp))) fail("tlog", "bad signed entry timestamp");
    at = new Date(integrated * 1000);
    if (!within(at, dateOf(log!.publicKey.validFor?.start), dateOf(log!.publicKey.validFor?.end))) fail("tlog", "log key not valid at integratedTime");
    verifiedPromise = true;
  }

  return { at, validFor: log!.publicKey.validFor, verifiedProof, verifiedPromise };
}

// ---------------------------------------------------------------- the verifier

export function loadTrustedRoots(roots: TrustedRoot[]) {
  return {
    cas: roots.flatMap((r) => parseChains(r.certificateAuthorities, "CA")),
    tsas: roots.flatMap((r) => parseChains(r.timestampAuthorities, "TSA")),
    tlogs: roots.flatMap((r) => r.tlogs ?? []),
  };
}
export type LoadedRoots = ReturnType<typeof loadTrustedRoots>;

export function verifyAttestation(bundleJson: string, expected: ExpectedAttestation, roots: LoadedRoots): VerifiedAttestation {
  if (roots.cas.length === 0) fail("trusted-roots", "no certificate authorities pinned (populate trusted-roots.json)");
  let bundle: SigstoreBundle;
  try {
    bundle = JSON.parse(bundleJson) as SigstoreBundle;
  } catch {
    return fail("bundle", "not JSON");
  }
  const vm = bundle?.verificationMaterial;
  const env = bundle?.dsseEnvelope;
  if (!vm || !env || typeof env.payload !== "string" || !Array.isArray(env.signatures)) fail("bundle", "missing verification material or DSSE envelope");
  if (env.signatures.length !== 1) fail("bundle", "expected exactly one DSSE signature");
  const leafRaw = vm.certificate?.rawBytes ?? vm.x509CertificateChain?.certificates?.[0]?.rawBytes;
  if (!leafRaw) fail("bundle", "no signing certificate");
  const leafDer = b64(leafRaw!);
  const leaf = cert(leafDer, "signing");
  const sig = b64(env.signatures[0]!.sig);
  if (leaf.ca) fail("certificate", "signing certificate is a CA");
  if (!(leaf.keyUsage ?? []).includes(OID_CODE_SIGNING)) fail("certificate", "signing certificate lacks the codeSigning usage");

  // 2. Verified timestamps.
  const times: { kind: "rfc3161" | "tlog"; at: Date }[] = [];
  const errors: string[] = [];
  for (const ts of vm.timestampVerificationData?.rfc3161Timestamps ?? []) {
    try {
      times.push({ kind: "rfc3161", at: verifyRfc3161(b64(ts.signedTimestamp), sig, roots.tsas) });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  const proofValidFors: (ValidFor | undefined)[] = [];
  for (const entry of vm.tlogEntries ?? []) {
    try {
      const verified = verifyTlogEntry(entry, env, leafDer, roots.tlogs);
      if (verified.at) times.push({ kind: "tlog", at: verified.at });
      else if (verified.verifiedProof) proofValidFors.push(verified.validFor);
    } catch (e) {
      // Never ignore a failing inclusion proof even when an RFC 3161 timestamp is also present.
      if (entry.inclusionProof) throw e;
      errors.push((e as Error).message);
    }
  }
  if (times.length === 0) fail("timestamp", `no verified timestamp${errors.length ? ` (${errors.join("; ")})` : ""}`);
  const from = new Date(leaf.validFrom);
  const to = new Date(leaf.validTo);
  for (const t of times) if (!within(t.at, from, to)) fail("certificate", `signing certificate not valid at ${t.at.toISOString()}`);

  // 1. Chain to a pinned Fulcio CA at the signing time.
  const signedAt = times[0]!.at;
  for (const vf of proofValidFors) {
    if (!within(signedAt, dateOf(vf?.start), dateOf(vf?.end))) fail("tlog", "log key not valid at signing time");
  }
  if (!chainsTo(leaf, roots.cas, signedAt)) fail("certificate", "signing certificate does not chain to a pinned CA");

  // 3. DSSE signature.
  if (env.payloadType !== IN_TOTO_PAYLOAD_TYPE) fail("statement", `payloadType ${String(env.payloadType)}`);
  const payload = b64(env.payload);
  if (!cryptoVerify(hashFor(leaf.publicKey), pae(env.payloadType, payload), leaf.publicKey, sig)) fail("signature", "DSSE signature does not verify");

  // 4. Identity.
  const repoUrl = `https://github.com/${expected.repo}`.toLowerCase();
  const signerUri = `${repoUrl}/${expected.workflowPath}@${expected.ref}`.toLowerCase();
  let ext: Map<string, Uint8Array>;
  try {
    ext = certExtensions(leafDer);
  } catch (e) {
    return fail("certificate", `cannot read extensions (${(e as Error).message})`);
  }
  const get = (id: string) => fulcioString(ext, id);
  const issuer = get(FULCIO.issuer) ?? get(FULCIO.issuerV1);
  if (issuer !== GITHUB_ACTIONS_ISSUER) fail("identity", `issuer ${String(issuer)}`);
  const san = (leaf.subjectAltName ?? "").split(/,\s*/).filter((s) => s.startsWith("URI:")).map((s) => s.slice(4).toLowerCase());
  if (san.length !== 1 || san[0] !== signerUri) fail("identity", `certificate identity ${san.join(" ") || "(none)"} is not ${signerUri}`);
  const lower = (id: string) => get(id)?.toLowerCase();
  if (lower(FULCIO.buildSignerUri) !== signerUri) fail("identity", `signer_workflow ${String(get(FULCIO.buildSignerUri))}`);
  if (lower(FULCIO.buildConfigUri) !== signerUri) fail("identity", `build config ${String(get(FULCIO.buildConfigUri))}`);
  if (lower(FULCIO.sourceRepositoryUri) !== repoUrl) fail("identity", `source repository ${String(get(FULCIO.sourceRepositoryUri))}`);
  if (get(FULCIO.sourceRepositoryRef) !== expected.ref) fail("identity", `source ref ${String(get(FULCIO.sourceRepositoryRef))}`);
  if (get(FULCIO.sourceRepositoryDigest) !== expected.sha) fail("identity", `source commit ${String(get(FULCIO.sourceRepositoryDigest))} is not ${expected.sha}`);
  if (get(FULCIO.runnerEnvironment) !== "github-hosted") fail("identity", `runner environment ${String(get(FULCIO.runnerEnvironment))}`);
  const trigger = get(FULCIO.buildTrigger) ?? "";
  if (!ALLOWED_TRIGGERS.includes(trigger)) fail("identity", `build trigger ${String(get(FULCIO.buildTrigger))}`);
  const run = lower(FULCIO.runInvocationUri) ?? "";
  if (!run.startsWith(`${repoUrl}/actions/runs/${expected.runId}/`)) fail("identity", `run ${run} is not run ${expected.runId}`);

  // 5. Statement.
  let st: {
    _type?: string;
    subject?: { name?: string; digest?: Record<string, string> }[];
    predicateType?: string;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: { ref?: string; repository?: string; path?: string } }; resolvedDependencies?: { digest?: Record<string, string> }[] } };
  };
  try {
    st = JSON.parse(payload.toString("utf8"));
  } catch {
    return fail("statement", "payload is not JSON");
  }
  if (st._type !== IN_TOTO_STATEMENT_V1) fail("statement", `_type ${String(st._type)}`);
  if (st.predicateType !== SLSA_PROVENANCE_V1) fail("statement", `predicateType ${String(st.predicateType)}`);
  const subjects = Array.isArray(st.subject) ? st.subject : [];
  if (!subjects.some((s) => s.name === expected.subjectName && s.digest?.sha256?.toLowerCase() === expected.digest)) fail("digest", `no subject ${expected.subjectName} with sha256 ${expected.digest}`);
  const wf = st.predicate?.buildDefinition?.externalParameters?.workflow;
  if (!wf || wf.ref !== expected.ref || wf.path !== expected.workflowPath || wf.repository?.toLowerCase() !== repoUrl) fail("statement", "provenance workflow parameters do not match");
  const commit = st.predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit;
  if (commit !== undefined && commit !== expected.sha) fail("statement", `resolved commit ${commit}`);

  return { trigger, sha: expected.sha, runId: expected.runId, signedAt, timestamps: times.map((t) => t.kind), signerUri };
}

