import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TrustedConfigLoader } from "../hygiene/adapters.ts";
import type { GitHubClient } from "../lib/github.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const blobSha = (path: string) => (path.length.toString(16).padStart(40, "0"));

function fakeGithub() {
  const counts = { branch: 0, list: 0, file: 0 };
  let branch = SHA_A;
  let incomplete = false;
  let change = "";
  const listDir = async (ref: string, dir: string) => {
    expect(ref).toBe(branch);
    counts.list++;
    if (incomplete && dir === "governance") return [];
    return readdirSync(join(ROOT, dir), { withFileTypes: true })
      .filter((e) => e.isFile() && /^[a-z0-9-]+\.ya?ml$/.test(e.name))
      .filter((e) => change !== "removed" || e.name !== "badges.yaml")
      .map((e) => ({ name: e.name, path: `${dir}/${e.name}`, type: "file", size: 1,
        sha: change && change !== "removed" && e.name === "maintainers.yaml" ? change : blobSha(`${dir}/${e.name}`) }));
  };
  return {
    counts,
    setBranch(sha: string) { branch = sha; },
    setIncomplete() { incomplete = true; },
    setChange(value: string) { change = value; },
    gh: {
      async getBranchSha() { counts.branch++; return branch; },
      listDir,
      async getFileContent(ref: string, path: string) {
        expect(ref).toBe(branch);
        counts.file++;
        return readFileSync(join(ROOT, path), "utf8");
      },
    } as unknown as GitHubClient,
  };
}

describe("TrustedConfigLoader warm reuse", () => {
  it("reuses unchanged policy and governance while advancing the trusted SHA", async () => {
    let now = 0;
    const fake = fakeGithub();
    const loader = new TrustedConfigLoader("main", 100, () => now);
    const first = await loader.load(fake.gh);
    const firstFileCalls = fake.counts.file;
    fake.setBranch(SHA_B);
    expect(await loader.load(fake.gh)).toBe(first);
    expect(fake.counts.branch).toBe(1);
    now = 101;
    const second = await loader.load(fake.gh);

    expect(fake.counts.file).toBe(firstFileCalls);
    expect(fake.counts.list).toBe(4);
    expect(second.sha).toBe(SHA_B);
    expect(second.policy).toBe(first.policy);
    expect(second.governance).toBe(first.governance);
  });

  it("does not reuse when directory metadata is incomplete", async () => {
    let now = 0;
    const fake = fakeGithub();
    const loader = new TrustedConfigLoader("main", 100, () => now);
    await loader.load(fake.gh);
    fake.setBranch(SHA_B);
    fake.setIncomplete();
    now = 101;

    await expect(loader.load(fake.gh)).rejects.toThrow("incomplete trusted directory listing");
    expect(fake.counts.file).toBeGreaterThan(0);
    expect(fake.counts.list).toBe(4);
  });

  it.each(["bad", "c".repeat(40), "removed"])("reloads at the new SHA on manifest change: %s", async (change) => {
    let now = 0;
    const fake = fakeGithub();
    const loader = new TrustedConfigLoader("main", 100, () => now);
    await loader.load(fake.gh);
    const firstFileCalls = fake.counts.file;
    fake.setBranch(SHA_B);
    fake.setChange(change);
    now = 101;

    const reloaded = await loader.load(fake.gh);
    expect(reloaded.sha).toBe(SHA_B);
    expect(fake.counts.branch).toBe(2);
    expect(fake.counts.file).toBeGreaterThan(firstFileCalls);
  });
});
