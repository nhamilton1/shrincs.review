// `bun run package` Lambda half: a fake lambda dir becomes a reproducible zip whose index.handler runs under node.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findLambdas, packageLambdas } from "../package/lambdas.ts";
import { parseArgs } from "../package/cli.ts";
import { crc32, createZip } from "../package/zip.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "pkg-lambda-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function fakeLambdas(): string {
  const dir = join(tmp, "lambdas");
  mkdirSync(join(dir, "fake-fn"), { recursive: true });
  mkdirSync(join(dir, "no-main"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "fake-fn", "core.ts"), "export const add = (a: number, b: number): number => a + b;\n");
  writeFileSync(join(dir, "fake-fn", "main.ts"), [
    'import { createHash } from "node:crypto";',
    'import { add } from "./core.ts";',
    'export const REQUIRED_ENV = ["CONTENT_REPO", "AWS_REGION"];',
    "export async function handler(event: { a: number; b: number }) {",
    '  return { sum: add(event.a, event.b), h: createHash("sha256").update("x").digest("hex").slice(0, 8) };',
    "}",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "no-main", "handler.ts"), "export const x = 1;\n");
  return dir;
}

describe("zip writer", () => {
  it("computes the standard CRC-32 check value", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });
  it("is deterministic and order-independent", () => {
    const a = createZip([{ name: "b.txt", data: Buffer.from("bbb") }, { name: "a.txt", data: Buffer.from("a".repeat(500)) }]);
    const b = createZip([{ name: "a.txt", data: Buffer.from("a".repeat(500)) }, { name: "b.txt", data: Buffer.from("bbb") }]);
    expect(a.equals(b)).toBe(true);
  });
  it("rejects path traversal and duplicates", () => {
    expect(() => createZip([{ name: "../x", data: Buffer.from("") }])).toThrow(/bad zip entry/);
    expect(() => createZip([{ name: "x", data: Buffer.from("") }, { name: "x", data: Buffer.from("") }])).toThrow(/duplicate/);
  });
});

describe("package lambdas", () => {
  it("parses CLI options", () => {
    expect(parseArgs(["--lambdas-only", "--version", "abc123"])).toMatchObject({ lambdasOnly: true, version: "abc123" });
    expect(() => parseArgs(["--lambdas-only", "--host-only"])).toThrow();
    expect(() => parseArgs(["--version", "../x"])).toThrow();
    expect(() => parseArgs(["--bogus"])).toThrow();
  });

  it("fails loudly when a lambda does not export REQUIRED_ENV", () => {
    const dir = join(tmp, "bad-lambdas");
    mkdirSync(join(dir, "no-env"), { recursive: true });
    writeFileSync(join(dir, "no-env", "main.ts"), "export async function handler() { return 1; }\n");
    expect(() => packageLambdas({ repoRoot, lambdasDir: dir, outDir: join(tmp, "bad-out"), version: "t", log: () => {} })).toThrow(/no-env: reading REQUIRED_ENV failed/);
  });

  it("packages every dir with main.ts into a reproducible zip whose handler runs under node", () => {
    const dir = fakeLambdas();
    expect(findLambdas(dir)).toEqual(["fake-fn"]);
    const out1 = join(tmp, "out1");
    const out2 = join(tmp, "out2");
    const logs: string[] = [];
    const m1 = packageLambdas({ repoRoot, lambdasDir: dir, outDir: out1, version: "test1", log: (s) => logs.push(s) });
    packageLambdas({ repoRoot, lambdasDir: dir, outDir: out2, version: "test1", log: () => {} });
    expect(m1.functions).toHaveLength(1);
    const f = m1.functions[0]!;
    expect(f).toMatchObject({ name: "fake-fn", zip: "fake-fn.zip", handler: "index.handler", runtime: "nodejs22.x", required_env: ["CONTENT_REPO", "AWS_REGION"] });
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(f.base64_sha256, "base64").toString("hex")).toBe(f.sha256);
    expect(logs.join("\n")).toContain(f.base64_sha256);
    expect(readFileSync(join(out1, "fake-fn.zip")).equals(readFileSync(join(out2, "fake-fn.zip")))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(out1, "manifest.json"), "utf8")) as { functions: unknown[]; version: string };
    expect(manifest.version).toBe("test1");

    const unz = join(tmp, "unzipped");
    const u = spawnSync("unzip", ["-o", join(out1, "fake-fn.zip"), "-d", unz], { encoding: "utf8" });
    expect(u.status, u.stderr).toBe(0);
    const t = spawnSync("unzip", ["-t", join(out1, "fake-fn.zip")], { encoding: "utf8" });
    expect(t.stdout).toContain("No errors detected");
    // The JS runtime running this suite (Node locally, Bun in CI, which has no Node): never `node` from PATH.
    const runner = join(tmp, "run-handler.mjs");
    writeFileSync(runner, `import(${JSON.stringify(join(unz, "index.mjs"))}).then(async (m) => console.log(JSON.stringify(await m.handler({ a: 2, b: 3 }))))\n`);
    const run = spawnSync(process.execPath, [runner], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ sum: 5, h: "2d711642" });
  });

  it("produces identical zips across different checkout paths when CJS dependencies read __filename or __dirname", () => {
    const buildIn = (label: string) => {
      const root = join(tmp, label);
      const lambdasDir = join(root, "infra", "lambdas");
      const outDir = join(root, "dist");
      mkdirSync(join(lambdasDir, "cjs-fn", "sub"), { recursive: true });
      writeFileSync(join(lambdasDir, "cjs-fn", "mod.cjs"), "module.exports = { file: __filename, dir: __dirname };\n");
      writeFileSync(join(lambdasDir, "cjs-fn", "sub", "nested.cjs"), "module.exports = { file: __filename, dir: __dirname };\n");
      writeFileSync(join(lambdasDir, "cjs-fn", "main.ts"), [
        'import mod from "./mod.cjs";',
        'import nested from "./sub/nested.cjs";',
        'export const REQUIRED_ENV = ["AWS_REGION"];',
        "export async function handler() { return { mod, nested }; }",
        "",
      ].join("\n"));
      const manifest = packageLambdas({ repoRoot: root, lambdasDir, outDir, version: "same", log: () => {} });
      return { root, zip: readFileSync(join(outDir, "cjs-fn.zip")), manifest };
    };

    const a = buildIn("checkout-alpha");
    const b = buildIn("checkout-beta");
    expect(a.manifest.functions[0]!.sha256).toBe(b.manifest.functions[0]!.sha256);
    expect(a.zip.equals(b.zip)).toBe(true);

    const unz = join(tmp, "unzipped-cjs");
    const u = spawnSync("unzip", ["-o", join(a.root, "dist", "cjs-fn.zip"), "-d", unz], { encoding: "utf8" });
    expect(u.status, u.stderr).toBe(0);
    const bundle = readFileSync(join(unz, "index.mjs"), "utf8");
    expect(bundle).not.toContain("checkout-alpha");
    expect(bundle).not.toContain("checkout-beta");
    const runner = join(tmp, "run-cjs-handler.mjs");
    writeFileSync(runner, `import(${JSON.stringify(join(unz, "index.mjs"))}).then(async (m) => console.log(JSON.stringify(await m.handler())))\n`);
    const res = spawnSync(process.execPath, [runner], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      mod: { file: "infra/lambdas/cjs-fn/mod.cjs", dir: "infra/lambdas/cjs-fn" },
      nested: { file: "infra/lambdas/cjs-fn/sub/nested.cjs", dir: "infra/lambdas/cjs-fn/sub" },
    });
  });
});
