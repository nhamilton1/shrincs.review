// lastSignedProtocolVersion runs on every /status and MCP call; it rescans only when the content checkout changes.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parseKeyring } from "@shrincs/checker";
import { lastSignedProtocolVersion } from "../src/snapshot.ts";
import { REAL_ROOT, makeEnv } from "./helpers.ts";

const minisignKeys = parseKeyring(readFileSync(join(REAL_ROOT, "protocol", "signing-keys.json"), "utf8"));

/** A checkout holding the signed 0.3.6 and 0.3.7 releases from the real repository. */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "signed-version-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const versions = join(root, "protocol", "versions");
  mkdirSync(versions, { recursive: true });
  for (const v of ["0.3.6", "0.3.7"]) {
    for (const f of [`protocol-v${v}.txt`, `protocol-v${v}.txt.minisig`]) copyFileSync(join(REAL_ROOT, "protocol", "versions", f), join(versions, f));
  }
  return root;
}

it("scans and verifies the signed releases once per content checkout", () => {
  const env = makeEnv({ config: { minisignKeys } });
  const first = checkout();
  env.ctx.repoRoot = first;
  expect(lastSignedProtocolVersion(env.ctx)).toBe("0.3.7");

  // The same checkout is not read again: removing a signature from it changes nothing.
  rmSync(join(first, "protocol", "versions", "protocol-v0.3.7.txt.minisig"));
  expect(lastSignedProtocolVersion(env.ctx)).toBe("0.3.7");

  // A content sync swaps in a new checkout directory, which is scanned afresh.
  const second = checkout();
  rmSync(join(second, "protocol", "versions", "protocol-v0.3.7.txt.minisig"));
  env.ctx.repoRoot = second;
  expect(lastSignedProtocolVersion(env.ctx)).toBe("0.3.6");

  // A re-import over the same directory replaces ctx.repo, which also invalidates the memo.
  rmSync(join(second, "protocol", "versions", "protocol-v0.3.6.txt.minisig"));
  expect(lastSignedProtocolVersion(env.ctx)).toBe("0.3.6");
  const repo = env.ctx.repo;
  expect(repo).not.toBeNull();
  env.ctx.repo = repo && { ...repo };
  expect(lastSignedProtocolVersion(env.ctx)).toBeNull();
});

it("does not reuse a result verified under another keyring", () => {
  const env = makeEnv({ config: { minisignKeys } });
  env.ctx.repoRoot = checkout();
  expect(lastSignedProtocolVersion(env.ctx)).toBe("0.3.7");
  env.ctx.config = { ...env.ctx.config, minisignKeys: [], minisignPubkey: null };
  expect(lastSignedProtocolVersion(env.ctx)).toBeNull();
});

it("keeps each context's result separate", () => {
  const signed = makeEnv({ config: { minisignKeys } });
  const unsigned = makeEnv();
  const root = checkout();
  signed.ctx.repoRoot = root;
  unsigned.ctx.repoRoot = root;
  expect(lastSignedProtocolVersion(signed.ctx)).toBe("0.3.7");
  expect(lastSignedProtocolVersion(unsigned.ctx)).toBeNull();
});
