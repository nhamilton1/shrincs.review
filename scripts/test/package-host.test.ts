// `bun run package` host half: pin verification, tar format, and a full host build (with stand-in binaries) from the
// extracted release.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { HEX64, RUST_API_DOCKERFILE, bunFromNpmTarball, litestreamFrom, loadPins, migrationSql, packageHost, rustApiFrom, rustSourceDigest, rustSourceFiles, type HostPins } from "../package/host.ts";
import { createTarGz, readTar } from "../package/tar.ts";
import { sha256Hex, sha512B64 } from "../package/util.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "pkg-host-test-"));
// The directory holds a packed and an extracted copy of the repository's content, which grows every day. Removing
// it took more than the default 10 s hook limit on a loaded CI runner on 2026-12-14 and failed the whole file after
// every test in it had passed (issue 17679). Same limit as a test (vitest.config.ts).
afterAll(() => rmSync(tmp, { recursive: true, force: true }), 120_000);

/** The first bytes of an ELF file for a machine (183 = aarch64, 62 = x86-64). */
const elf = (machine: number, rest = "", { bits = 2, order = 1, type = 3 } = {}) => {
  const b = Buffer.alloc(20);
  b.write("\x7fELF", "latin1");
  b[4] = bits;
  b[5] = order;
  b.writeUInt16LE(type, 16);
  b.writeUInt16LE(machine, 18);
  return Buffer.concat([b, Buffer.from(rest)]);
};

const fakeBun = elf(183, "fake bun");
const fakeBunTgz = createTarGz([{ name: "package/bin/bun", data: fakeBun, mode: 0o755 }, { name: "package/package.json", data: Buffer.from("{}") }]);
const fakeLs = Buffer.concat([Buffer.from([0x7f]), Buffer.from("ELF fake litestream")]);
const fakeLsTgz = createTarGz([{ name: "litestream", data: fakeLs, mode: 0o755 }]);
const writer = elf(183, "checkpoint writer");

function pins(over: Partial<{ bun: Partial<HostPins["bun"]>; litestream: Partial<HostPins["litestream"]> }> = {}): HostPins {
  return {
    bun: { version: "1.4.5", tarball: "https://example.invalid/bun.tgz", integrity: `sha512-${sha512B64(fakeBunTgz)}`, binary_path: "package/bin/bun", binary_sha256: sha256Hex(fakeBun), ...over.bun },
    litestream: { version: "0.3.13", asset: "litestream.tar.gz", url: "https://example.invalid/ls.tgz", sha256: sha256Hex(fakeLsTgz), binary_name: "litestream", ...over.litestream },
    litestream_writer: { version: "test-writer", source_commit: "a".repeat(40), sha256: sha256Hex(writer) },
  };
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

const src = (...p: string[]) => readFileSync(join(repoRoot, ...p), "utf8");
/** A program that says it was built from `sources`, with the migrations of `sql`. */
const program = (sources: string, sql: string[], known = sql.length) =>
  elf(183, `shrincs-api:source=${sources};shrincs-api:migrations=${String(known).padStart(3, "0")};${sql.join("\n")}`);
const migrations = () => migrationSql(src("rust-api", "src", "migrations.rs"));

/** A small checkout with everything the packager reads. */
function checkout(dir: string, content: string[]): void {
  mkdirSync(dir, { recursive: true });
  for (const rel of ["checker", "infra/host", "rust-api/src", "rust-api/Cargo.toml", "rust-api/Cargo.lock", "scripts/package/rust-api.Dockerfile", "package.json", "tsconfig.base.json", ...content]) {
    cpSync(join(repoRoot, rel), join(dir, rel), { recursive: true });
  }
  const env = { PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"]]) expect(spawnSync("git", args, { cwd: dir, env }).status).toBe(0);
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));
}

describe("bin/shrincs-api (ADR 5100)", () => {
  it("is taken only as an ELF program for the machine of bin/bun", () => {
    expect(rustApiFrom(elf(183, "rust"), elf(183)).equals(elf(183, "rust"))).toBe(true);
    expect(() => rustApiFrom(elf(62), elf(183))).toThrow(/REFUSING.*another machine/);
    expect(() => rustApiFrom(Buffer.from("#!/bin/sh\n"), elf(183))).toThrow(/REFUSING.*not an ELF/);
    expect(rustApiFrom(elf(183, "", { type: 2 }), elf(183)).length).toBe(20);
    for (const type of [0, 1, 4]) expect(() => rustApiFrom(elf(183, "", { type }), elf(183)), `type ${type}`).toThrow(/REFUSING.*not an ELF program/);
    expect(() => rustApiFrom(elf(183, "", { bits: 1 }), elf(183))).toThrow(/REFUSING.*another machine/);
    expect(() => rustApiFrom(elf(183, "", { order: 2 }), elf(183))).toThrow(/REFUSING/);
  });

  it("reads every migration", () => {
    // Each migration but the first begins with a comment `// vN`.
    const last = Math.max(...[...src("rust-api", "src", "migrations.rs").matchAll(/^ {2}\/\/ v(\d+):/gm)].map((m) => Number(m[1])));
    expect(migrations().length).toBe(last);
  });

  it("must come from this checkout", async () => {
    const repo = join(tmp, "rust-repo");
    checkout(repo, ["config"]);
    const bunTgz = join(tmp, "elf-bun.tgz"), litestream = join(tmp, "rust-ls.tgz"), rustApi = join(tmp, "shrincs-api"), tgz = createTarGz([{ name: "package/bin/bun", data: elf(183, "bun") }]);
    writeFileSync(bunTgz, tgz);
    writeFileSync(litestream, fakeLsTgz);
    const o = { repoRoot: repo, version: "t1", pins: pins({ bun: { integrity: `sha512-${sha512B64(tgz)}`, binary_sha256: sha256Hex(elf(183, "bun")) } }), bunTgz, litestream, rustApi, outDir: join(tmp, "rust"), log: () => {} };
    const sql = migrations(), here = rustSourceDigest(repo);
    const cache = join(repo, "dist/cache");
    const cached = join(cache, `litestream-writer-${sha256Hex(writer)}`);
    await expect(packageHost(o)).rejects.toThrow(/Missing Litestream writer/);
    mkdirSync(cache, { recursive: true });
    writeFileSync(cached, fakeBun);
    await expect(packageHost(o)).rejects.toThrow(/writer hash or architecture mismatch/);
    writeFileSync(cached, writer);
    await expect(packageHost(o)).rejects.toThrow(/REFUSING: no Task API at/);
    for (const [binary, why] of [
      [program(here, sql.slice(0, -1)), /lacks database migration/],
      [program(here, sql, sql.length + 1), /knows \d+ database migrations, this checkout has/],
      [elf(183, sql.join("\n")), /knows an unknown number of/],
      [program("0".repeat(64), sql), /built from other sources/],
    ] as const) {
      writeFileSync(rustApi, binary);
      await expect(packageHost(o)).rejects.toThrow(why);
    }
    writeFileSync(rustApi, program(here, sql));
    const sha = sha256Hex(program(here, sql)), m = await packageHost(o);
    expect(m.rust_api_sha256).toBe(sha);
    const files = new Map(readTar(readFileSync(join(tmp, "rust", m.artifact))).map((f) => [f.name.replace("api-host-t1/", ""), f]));
    expect(JSON.parse(files.get("release.json")!.data.toString())).toMatchObject({ rust_api_sha256: sha });
    expect(files.get("SHA256SUMS")!.data.toString()).toContain(`${sha}  bin/shrincs-api\n`);
    for (const f of ["bin/shrincs-api", "host/install.sh", "host/shrincs-admin.sh", "host/shrincs-release.sh"]) expect(files.get(f)?.mode, f).toBe(0o755);

    // Any change of the sources, also one that Git does not know yet, makes it the program of another checkout.
    writeFileSync(join(repo, "rust-api/src/new.rs"), "");
    expect(rustSourceDigest(repo)).not.toBe(here);
    await expect(packageHost(o)).rejects.toThrow(/built from other sources/);
  });

  it("the build context holds every file the program embeds", () => {
    // rust-api.ts copies rustSourceFiles (minus the Dockerfile) into the Docker context at their repository paths, and cargo
    // runs in rust-api/. An include_str!/include_bytes! of a file left out builds in CI (cargo in the repository) but not
    // in the container, which is what broke `bun run package:rust-api` after checker/src/pin-citations.json (#55713).
    const sources = new Set(rustSourceFiles(repoRoot).filter((f) => f !== RUST_API_DOCKERFILE));
    const rs = (dir: string): string[] => readdirSync(join(repoRoot, dir), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? rs(join(dir, e.name)) : e.name.endsWith(".rs") ? [join(dir, e.name)] : []));
    const embedded: string[] = [];
    for (const file of rs("rust-api/src")) {
      for (const m of src(file).matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g)) {
        const target = join(file, "..", m[1]!);
        embedded.push(target);
        expect(sources.has(target), `${file} embeds ${target}, which the rust-api build context leaves out`).toBe(true);
      }
    }
    expect(embedded).toContain("checker/src/pin-citations.json");
  });

  it("the build pins what shapes the result", () => {
    const docker = src("scripts", "package", "rust-api.Dockerfile");
    expect(docker).toMatch(/^FROM rust:[\d.]+-bookworm@sha256:[0-9a-f]{64} AS build$/m);
    for (const pkg of /apt-get install ([\s\S]*?) > \/dev\/null/.exec(docker)![1]!.split(/[\s\\]+/).filter((w) => /^[a-z]/.test(w))) expect(pkg).toMatch(/=\d/);
    expect(docker).toContain("--locked");
  });
});

describe("host release", () => {
  it("install.sh passes bash -n", () => {
    const r = spawnSync("bash", ["-n", join(repoRoot, "infra", "host", "install.sh")], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
  });

  it("builds a verifiable tarball", async () => {
    // Build against a compact git checkout seeded with tests/fixtures/content rather than packing, extracting and
    // importing all 50k+ live repository records in a unit test.
    const fixtureRepo = join(tmp, "fixture-repo");
    const fixtureContent = join(repoRoot, "tests", "fixtures", "content");
    checkout(fixtureRepo, ["AGENTS.md", "config", "policy", "protocol"]);
    for (const rel of ["baseline", "governance", "tasks", "findings", "reviews", "decisions", "leads", "graveyard", "graph", "people", "notices"]) {
      if (existsSync(join(fixtureContent, rel))) cpSync(join(fixtureContent, rel), join(fixtureRepo, rel), { recursive: true });
    }
    expect(spawnSync("git", ["add", "."], { cwd: fixtureRepo }).status).toBe(0);

    const bunTgz = join(tmp, "bun.tgz");
    const ls = join(tmp, "ls.tgz");
    await import("node:fs").then((fs) => { fs.writeFileSync(bunTgz, fakeBunTgz); fs.writeFileSync(ls, fakeLsTgz); });
    const rustApi = join(tmp, "api-program");
    writeFileSync(rustApi, program(rustSourceDigest(fixtureRepo), migrations()));
    await expect(packageHost({ repoRoot: fixtureRepo, outDir: join(tmp, "refused"), version: "t1", pins: pins(), bunTgz, rustApi, log: () => {} })).rejects.toThrow(/REFUSING: no Litestream/);
    const out = join(tmp, "api-host");
    mkdirSync(join(fixtureRepo, "dist/cache"), { recursive: true });
    writeFileSync(join(fixtureRepo, "dist/cache", `litestream-writer-${sha256Hex(writer)}`), writer);
    const m = await packageHost({ repoRoot: fixtureRepo, outDir: out, version: "t1", pins: pins(), bunTgz, litestream: ls, rustApi, log: () => {} });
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
    expect(readFileSync(join(rel, "bin/litestream"))).toEqual(fakeLs);
    expect(readFileSync(join(rel, "bin/litestream-writer"))).toEqual(writer);
    expect(spawnSync("test", ["-x", join(rel, "bin/litestream-writer")]).status).toBe(0);
    for (const p of ["bin/bun", "bin/litestream", "bin/shrincs-api", "app/hostctl.js", "host/shrincs-admin.sh", "host/shrincs-release.sh", "content/config/project.json", "content/policy/rates.yaml",
      "content/protocol/protocol.txt", "host/install.sh", "host/pins.json", "host/litestream.yml.tmpl", "host/systemd/shrincs-api.service", "release.json", "SHA256SUMS"]) {
      expect(existsSync(join(rel, p)), p).toBe(true);
    }
    expect(existsSync(join(rel, "host/src"))).toBe(false);
    expect(readdirSync(join(rel, "app"))).toEqual(["hostctl.js"]);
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

    // The export runs the program of its own release, and ends with it.
    writeFileSync(join(rel, "bin/shrincs-api"), `#!/bin/sh\necho "$@" > ${join(tmp, "called")}\nexit 7\n`, { mode: 0o755 });
    const exported = spawnSync("bun", [join(rel, "app/hostctl.js"), "export"], { cwd: tmp, env: { PATH: process.env.PATH ?? "", HOME: tmp, SITE_BUCKET: "b", EXPORT_DIR: "/x" }, encoding: "utf8", timeout: 10_000 });
    expect(exported.status, exported.stderr).toBe(1);
    expect(exported.stderr).toContain("shrincs-api ctl export failed (7)");
    expect(readFileSync(join(tmp, "called"), "utf8")).toBe("ctl export --dir /x\n");
  });
});
