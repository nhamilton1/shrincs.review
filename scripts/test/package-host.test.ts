// `bun run package` host half: pin verification, tar format, and a full host build (with stand-in binaries) whose
// bundled API serves /healthz from the extracted release.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HEX64, bunFromNpmTarball, litestreamFrom, loadPins, packageHost, type HostPins } from "../package/host.ts";
import { createTarGz, readTar } from "../package/tar.ts";
import { sha256Hex, sha512B64 } from "../package/util.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "pkg-host-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fakeBun = Buffer.from("#!/bin/sh\necho fake bun\n");
const fakeBunTgz = createTarGz([{ name: "package/bin/bun", data: fakeBun, mode: 0o755 }, { name: "package/package.json", data: Buffer.from("{}") }]);
const fakeLs = Buffer.concat([Buffer.from([0x7f]), Buffer.from("ELF fake litestream")]);
const fakeLsTgz = createTarGz([{ name: "litestream", data: fakeLs, mode: 0o755 }]);

function pins(over: Partial<{ bun: Partial<HostPins["bun"]>; litestream: Partial<HostPins["litestream"]> }> = {}): HostPins {
  return {
    bun: { version: "1.4.5", tarball: "https://example.invalid/bun.tgz", integrity: `sha512-${sha512B64(fakeBunTgz)}`, binary_path: "package/bin/bun", binary_sha256: sha256Hex(fakeBun), ...over.bun },
    litestream: { version: "0.3.13", asset: "litestream.tar.gz", url: "https://example.invalid/ls.tgz", sha256: sha256Hex(fakeLsTgz), binary_name: "litestream", ...over.litestream },
  };
}

async function freePort(): Promise<number> {
  return new Promise((ok) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
}

describe("tar", () => {
  it("round-trips long names, modes and symlinks deterministically", () => {
    const long = `${"d".repeat(80)}/${"e".repeat(60)}/file.txt`;
    const a = createTarGz([{ name: long, data: Buffer.from("x") }, { name: "bin/", mode: 0o755 }, { name: "bin/run", data: Buffer.from("r"), mode: 0o755 }, { name: "cur", linkname: "bin" }]);
    const b = createTarGz([{ name: "cur", linkname: "bin" }, { name: "bin/run", data: Buffer.from("r"), mode: 0o755 }, { name: "bin/", mode: 0o755 }, { name: long, data: Buffer.from("x") }]);
    expect(a.equals(b)).toBe(true);
    const files = readTar(a);
    expect(files.find((f) => f.name === long)?.data.toString()).toBe("x");
    expect(files.find((f) => f.name === "bin/run")?.mode).toBe(0o755);
    expect(files.find((f) => f.name === "cur")).toMatchObject({ type: "2", linkname: "bin" });
    const dir = join(tmp, "tar-rt");
    mkdirSync(dir);
    const t = spawnSync("tar", ["-xzf", "-", "-C", dir], { input: a });
    expect(t.status, String(t.stderr)).toBe(0);
    expect(readFileSync(join(dir, long), "utf8")).toBe("x");
  });
});

describe("pins", () => {
  it("checked-in pins are well formed; Litestream is a real digest", () => {
    const p = loadPins(join(repoRoot, "infra", "host", "pins.json"));
    expect(p.bun.version).toBe("1.4.5");
    expect(p.bun.tarball).toBe("https://registry.npmjs.org/@oven/bun-linux-aarch64/-/bun-linux-aarch64-1.4.5.tgz");
    expect(p.bun.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(p.bun.binary_sha256).toMatch(HEX64);
    expect(p.litestream.sha256).toMatch(HEX64);
  });
  it("accepts a matching bun npm tarball and refuses a tampered one", () => {
    expect(bunFromNpmTarball(fakeBunTgz, pins().bun).equals(fakeBun)).toBe(true);
    const evil = createTarGz([{ name: "package/bin/bun", data: Buffer.from("evil") }]);
    expect(() => bunFromNpmTarball(evil, pins().bun)).toThrow(/REFUSING.*integrity/);
    expect(() => bunFromNpmTarball(fakeBunTgz, pins({ bun: { binary_sha256: "0".repeat(64) } }).bun)).toThrow(/REFUSING.*binary/);
  });
  it("refuses Litestream when the pin is UNVERIFIED or does not match", () => {
    expect(() => litestreamFrom(fakeLsTgz, pins({ litestream: { sha256: "UNVERIFIED" } }).litestream)).toThrow(/REFUSING.*UNVERIFIED/);
    expect(() => litestreamFrom(fakeLsTgz, pins({ litestream: { sha256: "a".repeat(64) } }).litestream)).toThrow(/REFUSING.*mismatch/);
    expect(litestreamFrom(fakeLsTgz, pins().litestream).equals(fakeLs)).toBe(true);
    expect(litestreamFrom(fakeLs, pins({ litestream: { sha256: sha256Hex(fakeLs) } }).litestream).equals(fakeLs)).toBe(true);
  });
});

describe("host release", () => {
  it("install.sh passes bash -n", () => {
    const r = spawnSync("bash", ["-n", join(repoRoot, "infra", "host", "install.sh")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("builds a verifiable tarball whose bundled API serves /healthz", async ({ task }) => {
    const bunTgz = join(tmp, "bun.tgz");
    const ls = join(tmp, "ls.tgz");
    await import("node:fs").then((fs) => { fs.writeFileSync(bunTgz, fakeBunTgz); fs.writeFileSync(ls, fakeLsTgz); });
    await expect(packageHost({ repoRoot, outDir: join(tmp, "refused"), version: "t1", pins: pins(), bunTgz, log: () => {} })).rejects.toThrow(/REFUSING: no Litestream/);
    const out = join(tmp, "api-host");
    const m = await packageHost({ repoRoot, outDir: out, version: "t1", pins: pins(), bunTgz, litestream: ls, log: () => {} });
    expect(m.artifact).toBe("api-host-t1.tar.gz");
    const tgz = readFileSync(join(out, m.artifact));
    expect(sha256Hex(tgz)).toBe(m.sha256);
    expect(readFileSync(join(out, `${m.artifact}.sha256`), "utf8")).toBe(`${m.sha256}  ${m.artifact}\n`);
    const check = spawnSync("sha256sum", ["-c", `${m.artifact}.sha256`], { cwd: out, encoding: "utf8" });
    expect(check.status, check.stderr).toBe(0);

    const ex = join(tmp, "extract");
    mkdirSync(ex);
    expect(spawnSync("tar", ["-xzf", join(out, m.artifact), "-C", ex]).status).toBe(0);
    const rel = join(ex, "api-host-t1");
    for (const p of ["bin/bun", "bin/litestream", "app/server.js", "app/hostctl.js", "content/config/project.json", "content/policy/rates.yaml",
      "content/protocol/protocol.txt", "host/install.sh", "host/pins.json", "host/litestream.yml.tmpl", "host/systemd/shrincs-api.service", "release.json", "SHA256SUMS"]) {
      expect(existsSync(join(rel, p)), p).toBe(true);
    }
    expect(existsSync(join(rel, "host/src"))).toBe(false);
    // Match install.sh: per-file success lines can exceed spawnSync's output buffer.
    const sums = spawnSync("sha256sum", ["--quiet", "--strict", "-c", "SHA256SUMS"], { cwd: rel, encoding: "utf8" });
    expect(sums.status, sums.error?.message ?? sums.stderr + sums.stdout).toBe(0);
    expect(spawnSync("test", ["-x", join(rel, "host/install.sh")]).status).toBe(0);
    expect(spawnSync("test", ["-x", join(rel, "bin/bun")]).status).toBe(0);
    expect(JSON.parse(readFileSync(join(rel, "release.json"), "utf8"))).toMatchObject({ version: "t1", bun: "1.4.5" });

    // Load the real ExecStartPre bundle. Stop at argument validation, before any secret lookup.
    const hostctl = spawnSync("bun", [join(rel, "app/hostctl.js"), "fetch-secrets", "--out"], {
      cwd: rel, env: { PATH: process.env.PATH ?? "", HOME: tmp }, encoding: "utf8", timeout: 10_000,
    });
    expect(hostctl.status, hostctl.stderr).toBe(1);
    expect(hostctl.stderr).toContain("hostctl: --out needs a path");

    // Run the bundled API from the extracted release with the local Bun (the shipped one is arm64).
    const port = await freePort();
    const data = join(tmp, "data");
    mkdirSync(data);
    const proc = spawn("bun", [join(rel, "app/server.js")], {
      env: { PATH: process.env.PATH ?? "", HOME: tmp, API_PORT: String(port), HOST: "127.0.0.1", CONTENT_ROOT: join(rel, "content"), CONTENT_SYNC: "0", DB_PATH: join(data, "api.sqlite"),
        GITHUB_CLIENT_ID: "x", GITHUB_CLIENT_SECRET: "x", INTERNAL_HMAC_KEY: "k", ADDRESS_HASH_KEY: "a", BOT_REQUEST_KEY: "b" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    proc.stdout.on("data", (d: Buffer) => { logs += d.toString(); });
    proc.stderr.on("data", (d: Buffer) => { logs += d.toString(); });
    try {
      let res: Response | null = null;
      // The extracted server imports the full repository before binding. Honor a longer
      // Vitest timeout on loaded hosts while keeping the normal 90 s startup budget.
      const deadline = Date.now() + Math.max(90_000, task.timeout - 60_000);
      while (!res && proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) {
        try { res = await fetch(`http://127.0.0.1:${port}/healthz`); } catch { await new Promise((r) => setTimeout(r, 250)); }
      }
      expect(res?.status, `exit=${proc.exitCode ?? proc.signalCode ?? "running"}\n${logs}`).toBe(200);
      expect(await res!.json()).toEqual({ ok: true });
      const nf = await fetch(`http://127.0.0.1:${port}/api/v1/does-not-exist`);
      expect(nf.status).toBe(404);
      expect(await nf.json()).toMatchObject({ error: "invalid-input" });
    } finally {
      proc.kill("SIGTERM");
    }
  });
});
