// Node-only build inputs. Astro pages consume the synchronous result through data.ts.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { effectiveKeyring, minisignKeyId, minisignVerifyKeyring, parseKeyring, protocolDate } from "@shrincs/checker";
import type { ProtocolInfo } from "./data.ts";

interface ProtocolBuildOptions {
  root: string;
  contentRepo: string;
  protocolVersion: string;
  pubkey: string | null;
}

function protocolInputs(root: string) {
  const dir = join(root, "protocol", "versions");
  return {
    git: (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
    listVersions: () => existsSync(dir) ? readdirSync(dir) : [],
    read: (path: string): Buffer => readFileSync(join(root, path)),
    exists: (path: string) => existsSync(join(root, path)),
  };
}

type ProtocolInputs = ReturnType<typeof protocolInputs>;

/** SHA-256 hex digest of the original bytes or UTF-8 text. */
export function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

function parseVersion(text: string) {
  const head = text.split("\n").slice(0, 15).join("\n");
  const v = /version\s*[:=]?\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(head);
  const d = /date\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i.exec(head);
  return { version: v?.[1] ?? null, date: d?.[1] ?? null };
}

function semverDesc(a: string, b: string) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  return (pb[0]! - pa[0]!) || (pb[1]! - pa[1]!) || (pb[2]! - pa[2]!);
}

// Git is optional (REQ-504). A missing blob drops only that tag; disk read failures remain fatal.
const gitTaggedVersions = Effect.fnUntraced(function* ({ git }: ProtocolInputs) {
  const listing = yield* Effect.try(() => git("tag", "-l", "protocol-v*")).pipe(Effect.orElseSucceed(() => ""));
  const versions: ProtocolInfo["versions"] = [];
  for (const line of listing.split("\n")) {
    const tag = line.trim();
    const version = tag.replace(/^protocol-v/, "");
    if (!/^[0-9A-Za-z.+-]+$/.test(version)) continue;
    const text = yield* Effect.try(() => git("show", `${tag}:protocol/protocol.txt`)).pipe(Effect.orElseSucceed(() => null));
    if (text !== null) versions.push({ version, text, sha256: sha256(text) });
  }
  return versions;
});

function protocolFileIO<A>(read: () => A) {
  return Effect.try({ try: read, catch: (cause) => cause });
}

function optionalFile(inputs: ProtocolInputs, path: string) {
  return protocolFileIO(() => inputs.exists(path) ? inputs.read(path) : null);
}

/** Load the protocol once per build, keeping signature verification independent of Git tag precedence. */
export function loadProtocolBuild(options: ProtocolBuildOptions, inputs = protocolInputs(options.root)): ProtocolInfo {
  return Effect.runSync(Effect.gen(function* () {
    const { contentRepo, pubkey } = options;
    const current = yield* optionalFile(inputs, "protocol/protocol.txt");
    const text = current?.toString("utf8") ?? "";
    const parsed = parseVersion(text);
    const version = parsed.version ?? options.protocolVersion;
    const taggedUrl = `https://github.com/${contentRepo}/blob/protocol-v${version}/protocol/protocol.txt`;
    const rawTaggedUrl = `https://raw.githubusercontent.com/${contentRepo}/protocol-v${version}/protocol/protocol.txt`;
    const versions = yield* gitTaggedVersions(inputs);
    const seen = new Set(versions.map((v) => v.version));
    const files = yield* protocolFileIO(inputs.listVersions);
    const copies = new Map<string, Buffer>();
    for (const file of files) {
      const release = /^protocol-v(\d+\.\d+\.\d+)\.txt$/.exec(file)?.[1];
      if (!release) continue;
      const path = `protocol/versions/${file}`;
      const bytes = yield* protocolFileIO(() => inputs.read(path));
      copies.set(release, bytes);
      if (!seen.has(release)) {
        seen.add(release);
        versions.push({ version: release, text: bytes.toString("utf8"), sha256: sha256(bytes) });
      }
    }
    const digest = current === null ? "" : sha256(current);
    if (current !== null && !seen.has(version)) versions.push({ version, text, sha256: digest });
    versions.sort((a, b) => semverDesc(b.version, a.version) || a.version.localeCompare(b.version));

    const ringText = (yield* optionalFile(inputs, "protocol/signing-keys.json"))?.toString("utf8");
    const keys = effectiveKeyring(ringText ? parseKeyring(ringText) : [], pubkey);
    const check = (bytes: Buffer, sig: Buffer) =>
      minisignVerifyKeyring(bytes, sig.toString("utf8"), keys, protocolDate(bytes.toString("utf8")));
    const retired = keys.filter((k) => k.status === "retired").map(({ keyId, pubkey: pk, validFrom, validUntil, file }) =>
      ({ keyId, pubkey: pk, validFrom, validUntil, ...(file ? { file } : {}) }));
    const minisign: ProtocolInfo["minisign"] = {
      pubkey, keyId: pubkey ? minisignKeyId(pubkey) : null, retired, lastSignedVersion: null,
      signed: false, signaturePath: null, signedBy: null, signedByStatus: null,
    };
    if (current !== null) {
      for (const path of ["protocol/protocol.txt.minisig", `protocol/versions/protocol-v${version}.txt.minisig`]) {
        const signature = yield* optionalFile(inputs, path);
        if (signature === null) continue;
        const result = check(current, signature);
        if (!result.ok) continue;
        minisign.signed = true;
        minisign.signaturePath = path;
        minisign.signedBy = result.signedBy;
        minisign.signedByStatus = result.keyStatus;
        break;
      }
    }
    // Report current signature errors before archive errors, even when a Git tag won display precedence.
    const signedVersions: string[] = [];
    for (const file of files) {
      const release = /^protocol-v(\d+\.\d+\.\d+)\.txt\.minisig$/.exec(file)?.[1];
      if (!release) continue;
      const bytes = copies.get(release);
      if (!bytes) continue;
      const signature = yield* protocolFileIO(() => inputs.read(`protocol/versions/${file}`));
      if (check(bytes, signature).ok) signedVersions.push(release);
    }
    minisign.lastSignedVersion = signedVersions.sort(semverDesc)[0] ?? null;
    return { present: current !== null, text, version, date: parsed.date, sha256: digest, taggedUrl, rawTaggedUrl, versions, minisign };
  }));
}
