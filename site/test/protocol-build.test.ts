import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadProtocolBuild } from "../src/lib/protocol-build.ts";

const options = { root: ".", contentRepo: "example/review", protocolVersion: "1.0.0", pubkey: null };
const current = "protocol/protocol.txt";
const releases = "protocol/versions/";
const archive = `${releases}protocol-v0.2.0.txt`;
const fixture = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url));
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function build(files: Record<string, Buffer>, tags?: Record<string, string | null>) {
  return loadProtocolBuild(options, {
    exists: (path) => Object.hasOwn(files, path),
    read: (path) => {
      const bytes = files[path];
      if (!bytes) throw new Error(`Unreadable fixture: ${path}`);
      return bytes;
    },
    listVersions: () => Object.keys(files).filter((path) => path.startsWith(releases)).map((path) => path.slice(releases.length)),
    git: (...args) => {
      if (!tags) throw new Error("Git unavailable");
      if (args.join(" ") === "tag -l protocol-v*") return Object.keys(tags).join("\n");
      const tag = /^show (.+):protocol\/protocol.txt$/.exec(args.join(" "))?.[1];
      const text = tag && tags[tag];
      if (text == null) throw new Error("Missing tag blob");
      return text;
    },
  });
}

it.each(["read", "listVersions"])("preserves the original filesystem error from %s", (operation) => {
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  const fail = (): never => { throw denied; };
  const load = () => loadProtocolBuild(options, {
    git: () => "",
    exists: () => operation === "read",
    read: fail,
    listVersions: fail,
  });
  expect.assertions(1);
  try { load(); } catch (error) { expect(error).toBe(denied); }
});

it("reports an unreadable current signature before an unreadable archive signature", () => {
  expect(() => loadProtocolBuild(options, {
    git: () => "",
    exists: (path) => path === current || path.endsWith(".minisig"),
    listVersions: () => ["protocol-v0.2.0.txt", "protocol-v0.2.0.txt.minisig"],
    read: (path) => {
      if (path.endsWith(".minisig")) throw new Error(`Cannot read ${path}`);
      return Buffer.from("Version: 1.0.0");
    },
  })).toThrow("Cannot read protocol/protocol.txt.minisig");
});

it("keeps an absent protocol distinct from an empty file without Git", () => {
  expect(build({})).toMatchObject({ present: false, sha256: "", version: "1.0.0", versions: [], minisign: { signed: false } });
  expect(build({ [current]: Buffer.alloc(0) })).toMatchObject({
    present: true, sha256: digest(""), versions: [{ version: "1.0.0", text: "", sha256: digest("") }],
  });
});

it("hashes original file bytes and adds an unreleased current version in a gitless build", () => {
  const bytes = Buffer.from([0xff, 0x0d, 0x0a]);
  const text = "Version: v0.10.0\r\nDate: 2026-12-13\r\nπ\r\n";
  expect(build({ [current]: Buffer.from(text), [archive]: bytes })).toMatchObject({
    text, sha256: digest(text), date: "2026-12-13",
    versions: [
      { version: "0.2.0", text: bytes.toString(), sha256: digest(bytes) },
      { version: "0.10.0", text, sha256: digest(text) },
    ],
  });
});

it("prefers tags, then copies, then current; a failed show does not hide other tags", () => {
  const tagged = "tagged π\r\n\n";
  const protocol = build({
    [current]: Buffer.from("Version: 0.2.0"), [archive]: Buffer.from("copy"),
    [`${releases}protocol-v0.3.0.txt`]: Buffer.from("other"),
  }, { "protocol-v0.2.0": null, "protocol-v0.3.0": tagged, "protocol-vbad/name": "ignored" });
  expect(protocol.versions).toEqual([
    { version: "0.2.0", text: "copy", sha256: digest("copy") },
    { version: "0.3.0", text: tagged, sha256: digest(tagged) },
  ]);
});

it("verifies signed release bytes independently of tags and tries current signatures in order", () => {
  const bytes = fixture(archive);
  const signature = fixture(`${archive}.minisig`);
  const files = {
    "protocol/signing-keys.json": fixture("protocol/signing-keys.json"),
    [current]: bytes, [archive]: bytes, [`${archive}.minisig`]: signature,
    [`${releases}protocol-v9.0.0.txt`]: Buffer.from("tampered"), [`${releases}protocol-v9.0.0.txt.minisig`]: signature,
  };
  const result = build({ ...files, [`${current}.minisig`]: Buffer.from("invalid") }, { "protocol-v0.2.0": "different" });
  expect(result.minisign).toMatchObject({
    signed: true, signaturePath: `${archive}.minisig`, lastSignedVersion: "0.2.0",
    signedBy: "C1DA24EE77117EA2", signedByStatus: "retired",
  });
  expect(build({ ...files, [`${current}.minisig`]: signature }).minisign.signaturePath).toBe(`${current}.minisig`);
  expect(build({ ...files, [current]: Buffer.concat([bytes, Buffer.from("\n")]) }).minisign).toMatchObject({
    signed: false, signaturePath: null, signedBy: null, lastSignedVersion: "0.2.0",
  });
});
