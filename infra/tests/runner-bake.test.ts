// Runner AMI bake (infra/images/runner): bake.sh end-to-end against a stub `aws` on PATH, plus the provision.sh
// helpers sourced on their own. Nothing here talks to AWS. 03 §2.3 B (image supply chain), CONTRACT.md §5.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");
const runnerDir = join(repoRoot, "infra/images/runner");
const tmp = mkdtempSync(join(tmpdir(), "runner-bake-test-"));
const fake = join(tmp, "repo");
const bin = join(tmp, "bin");
const BASE_AMI = "ami-0base0000000000001";

const AGENT_FILES: Record<string, string> = {
  "infra/images/runner/agent/shrincs-agent.py": "#!/usr/bin/env python3\nprint('agent stub')\n",
  "infra/images/runner/agent/run-harness.sh": "#!/bin/sh\nexit 0\n",
  "infra/images/runner/agent/shrincs-agent.service": "[Unit]\nDescription=stub\n[Service]\nExecStart=/opt/shrincs/agent/shrincs-agent.py\n",
  "infra/images/runner/agent/nftables.conf": "flush ruleset\n",
};

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

// System directories for the hermetic PATH (no real aws or tofu). Overridable so the suite can be proved on a host
// whose /usr/bin has a node binary that CI lacks (SHRINCS_TEST_SYSTEM_PATH, see docs/runbooks or BUILD-LOG).
const SYSTEM_PATH = process.env.SHRINCS_TEST_SYSTEM_PATH ?? "/usr/bin:/bin";

// The stub logs every call as a JSON argv line and answers from canned data. Scenario knobs come from env.
// It is CommonJS run by the JS runtime that runs this suite (process.execPath: Bun in CI, which has no Node, or Node
// locally) through a POSIX sh wrapper, so it never looks up `node` on the hermetic PATH below.
const AWS_STUB_JS = String.raw`
const fs = require("fs"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
const argv = process.argv.slice(2);
const dir = process.env.STUB_DIR;
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(argv) + "\n");
if (argv[0] === "--version") { console.log("aws-cli/2.17.0 Python/3.12 Linux"); process.exit(0); }
const a = []; for (let i = 0; i < argv.length; i++) { if (argv[i] === "--region" || argv[i] === "--output") { i++; continue; } a.push(argv[i]); }
const [svc, op] = a;
const opt = (k) => { const i = a.indexOf(k); return i < 0 ? undefined : a[i + 1]; };
const out = (o) => { process.stdout.write(typeof o === "string" ? o + "\n" : JSON.stringify(o) + "\n"); process.exit(0); };
const OWNER = "099720109477";
const base = (id, owner, name) => ({ ImageId: id, OwnerId: owner, Name: name, Architecture: "x86_64", State: "available",
  RootDeviceName: "/dev/sda1", CreationDate: "2026-12-01T00:00:00.000Z", BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeSize: 8 } }] });
const NAME = "ubuntu/images/hvm-ssd-gp3/ubuntu-resolute-26.04-amd64-server-20261201";
const subnets = { "subnet-bake1": ["vpc-main", "bake"], "subnet-job1": ["vpc-runner", "job"], "subnet-sneaky": ["vpc-runner", "bake"] };
const vpcs = { "vpc-main": ["10.42.0.0/16", "network", "shrincs-review"], "vpc-runner": ["10.43.0.0/16", "runner-network", "shrincs-runners"] };
if (svc === "sts") out({ Account: "123456789012", Arn: "arn:aws:iam::123456789012:user/operator" });
const tagOf = (k) => { for (let i = 0; i < a.length; i++) { if (a[i] !== "--tag-specifications") continue; for (let j = i + 1; j < a.length && !a[j].startsWith("--"); j++) { const t = (JSON.parse(a[j]).Tags || []).find((x) => x.Key === k); if (t) return t.Value; } } return undefined; };
const mark = (name, v) => fs.writeFileSync(path.join(dir, name), v);
const marked = (name) => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : undefined;
// Discovery by tag answers only for the bake id the resource was tagged with at creation.
const byTag = (name) => { const f = opt("--filters") || ""; const m = /^Name=tag:shrincs:bake-id,Values=(.+)$/.exec(f); return m && marked(name) === m[1]; };
if (svc === "s3api" && op === "put-object") {
  const f = opt("--body"); mark("bundle.sha256", crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex")); fs.copyFileSync(f, path.join(dir, "bundle.tar.gz"));
  if (process.env.STUB_PUT_HANG) { mark("put-started", "1"); setTimeout(() => process.exit(1), 30000); return; }
  out(process.env.STUB_PUT_NO_VERSION ? { ETag: "x" } : { ETag: "x", VersionId: "v-put-1" });
}
if (svc === "s3api" && op === "head-object") out({ ETag: "x", VersionId: "v-head-1" });
if (svc === "s3api" && op === "list-object-versions") out({ Versions: [{ Key: opt("--prefix"), VersionId: "v-list-1" }, { Key: opt("--prefix") + ".other", VersionId: "v-other" }] });
if (svc === "s3api") out({});
if (svc === "s3" && op === "presign") out("https://shrincs-review-artifacts-123456789012.s3.us-east-1.amazonaws.com/" + a[2].replace(/^s3:\/\/[^/]+\//, "") + "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=" + opt("--expires-in") + "&X-Amz-Signature=abc");
if (svc === "s3") out("");
if (svc !== "ec2") { console.error("stub: unexpected " + svc); process.exit(2); }
switch (op) {
  case "describe-subnets": {
    if (opt("--filters")) out({ Subnets: [{ SubnetId: "subnet-bake1" }] });
    const id = opt("--subnet-ids"); const s = subnets[id];
    if (!s) { console.error("InvalidSubnetID.NotFound"); process.exit(254); }
    out({ Subnets: [{ SubnetId: id, VpcId: s[0], Tags: [{ Key: "shrincs:role", Value: s[1] }] }] });
  }
  case "describe-vpcs": { const v = vpcs[opt("--vpc-ids")]; out({ Vpcs: [{ CidrBlock: v[0], Tags: [{ Key: "shrincs:role", Value: v[1] }, { Key: "Name", Value: v[2] }] }] }); }
  case "describe-images": {
    const id = opt("--image-ids");
    if (opt("--owners") === "self") out({ Images: byTag("image-tag") ? [{ ImageId: "ami-0new0000000000001" }] : [] });
    if (id === "ami-0new0000000000001") out({ Images: [{ ImageId: id, State: "available", BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { SnapshotId: "snap-0new1" } }] }] });
    if (id === "ami-0evil000000000001") out({ Images: [base(id, "111122223333", NAME)] });
    if (id) out({ Images: [base(id, OWNER, NAME)] });
    out({ Images: [base("ami-0old0000000000001", OWNER, NAME.replace("1201", "1101")), Object.assign(base("${BASE_AMI}", OWNER, NAME), { CreationDate: "2026-12-02T00:00:00.000Z" })] });
  }
  case "create-security-group": mark("sg-tag", tagOf("shrincs:bake-id")); out({ GroupId: "sg-0bake1" });
  case "describe-security-groups":
    if (opt("--filters")) out({ SecurityGroups: byTag("sg-tag") ? [{ GroupId: "sg-0bake1" }] : [] });
    out({ SecurityGroups: [{ GroupId: "sg-0bake1", IpPermissions: [] }] });
  case "run-instances": {
    const ud = opt("--user-data"); fs.copyFileSync(ud.replace(/^file:\/\//, ""), path.join(dir, "user-data.sh"));
    mark("instance-tag", tagOf("shrincs:bake-id"));
    // The VM exists but the response never arrives (the caller is interrupted while waiting).
    if (process.env.STUB_RUN_HANG) { setTimeout(() => process.exit(1), 30000); return; }
    out({ Instances: [{ InstanceId: "i-0bake1" }] });
  }
  case "describe-instances":
    if (opt("--filters")) out({ Reservations: byTag("instance-tag") ? [{ Instances: [{ InstanceId: "i-0bake1", State: { Name: "running" } }] }] : [] });
    out({ Reservations: [{ Instances: [{ State: { Name: process.env.STUB_HANG ? "running" : "stopped" } }] }] });
  case "get-console-output": {
    let text = fs.readFileSync(path.join(dir, "console.txt"), "utf8");
    const mf = path.join(dir, "manifest-template.json");
    if (text.includes("@@MANIFEST@@")) {
      const m = JSON.parse(fs.readFileSync(mf, "utf8"));
      m.bundle.sha256 = fs.readFileSync(path.join(dir, "bundle.sha256"), "utf8").trim();
      const b64 = zlib.gzipSync(Buffer.from(JSON.stringify(m))).toString("base64").replace(/(.{76})/g, "$1\n");
      text = text.replace("@@MANIFEST@@", b64);
    }
    out({ InstanceId: "i-0bake1", Output: text.replace(/\n/g, "\r\n") });
  }
  case "create-image": mark("image-tag", tagOf("shrincs:bake-id")); if (process.env.STUB_IMAGE_HANG) { setTimeout(() => process.exit(1), 30000); return; } out({ ImageId: "ami-0new0000000000001" });
  case "describe-snapshots": out({ Snapshots: [{ SnapshotId: "snap-0new1", Encrypted: true, FullSnapshotSizeInBytes: Number(process.env.STUB_SNAP_BYTES || 1610612736) }] });
  default: out({});
}
`;

const shq = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
const awsWrapper = (runtime: string, script: string): string => `#!/bin/sh\nexec ${shq(runtime)} ${shq(script)} "$@"\n`;

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  calls: string[][];
}

function stubDir(name: string): string {
  const d = join(tmp, "stub-" + name);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
}

function readCalls(d: string): string[][] {
  const f = join(d, "calls.log");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);
}

const op = (c: string[]): string => c.filter((x, i) => !x.startsWith("--") && !(i > 0 && ["--region", "--output"].includes(c[i - 1] ?? ""))).slice(0, 2).join(" ");
const calls = (r: Run, name: string): string[][] => r.calls.filter((c) => op(c) === name);
const arg = (c: string[], k: string): string | undefined => {
  const i = c.indexOf(k);
  return i < 0 ? undefined : c[i + 1];
};

function bake(name: string, args: string[], opts: { console?: string; env?: Record<string, string>; killAfter?: (d: string) => boolean; killGroup?: boolean } = {}): Promise<Run> {
  const d = stubDir(name);
  writeFileSync(join(d, "console.txt"), opts.console ?? "");
  copyFileSync(join(tmp, "manifest-template.json"), join(d, "manifest-template.json"));
  const env: Record<string, string> = {
    PATH: `${bin}:${SYSTEM_PATH}`,
    HOME: tmp,
    TMPDIR: tmp,
    STUB_DIR: d,
    SHRINCS_BAKE_TOFU: "/nonexistent/tofu",
    BAKE_POLL_SECONDS: "0.2",
    BAKE_CONSOLE_ATTEMPTS: "2",
    ...opts.env,
  };
  return new Promise((done) => {
    // killGroup: SIGTERM the whole process group, like Ctrl-C / a closed terminal (the in-flight aws call dies too).
    const p = spawn("bash", [join(fake, "infra/images/runner/bake.sh"), ...args], { env, detached: opts.killGroup === true });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (out += b));
    let timer: NodeJS.Timeout | undefined;
    if (opts.killAfter) {
      const kill = opts.killAfter;
      timer = setInterval(() => {
        if (kill(d)) {
          clearInterval(timer);
          if (opts.killGroup && p.pid) process.kill(-p.pid, "SIGTERM");
          else p.kill("SIGTERM");
        }
      }, 50);
    }
    p.on("close", (code, signal) => {
      if (timer) clearInterval(timer);
      done({ code, signal, out, calls: readCalls(d) });
    });
  });
}

function sh(script: string, env: Record<string, string> = {}): { code: number; out: string } {
  const r = spawnSync("bash", ["-c", `set -euo pipefail; source ${join(runnerDir, "provision.sh")}; ${script}`], {
    env: { PATH: SYSTEM_PATH, HOME: tmp, CONSOLE: join(tmp, "console.out"), ...env },
    encoding: "utf8",
  });
  return { code: r.status ?? -1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function okConsole(): string {
  return [
    "[    0.000000] Linux version 7.0.0-1001-aws",
    "SHRINCS-BAKE-STEP bootstrap",
    "SHRINCS-BAKE-STEP preflight",
    "SHRINCS-BAKE-STEP manifest",
    "SHRINCS-BAKE-MANIFEST-BEGIN x",
    "@@MANIFEST@@",
    "SHRINCS-BAKE-MANIFEST-END",
    "SHRINCS-BAKE-OK",
    "[  612.1] reboot: Power down",
    "",
  ].join("\n");
}

beforeAll(() => {
  // A throw-away checkout with the real bake files and stub agent files, committed so the dirty check passes.
  for (const f of ["bake.sh", "provision.sh", "pins.json"]) {
    mkdirSync(join(fake, "infra/images/runner"), { recursive: true });
    copyFileSync(join(runnerDir, f), join(fake, "infra/images/runner", f));
  }
  for (const [rel, body] of Object.entries(AGENT_FILES)) {
    mkdirSync(dirname(join(fake, rel)), { recursive: true });
    writeFileSync(join(fake, rel), body);
  }
  mkdirSync(join(fake, "infra/tests/isolation"), { recursive: true });
  copyFileSync(join(repoRoot, "infra/tests/isolation/check-isolation.sh"), join(fake, "infra/tests/isolation/check-isolation.sh"));
  const git = (...a: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: fake, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");

  mkdirSync(bin, { recursive: true });
  writeFileSync(join(tmp, "aws-stub.cjs"), AWS_STUB_JS);
  writeFileSync(join(bin, "aws"), awsWrapper(process.execPath, join(tmp, "aws-stub.cjs")));
  chmodSync(join(bin, "aws"), 0o755);

  // The console manifest is produced by provision.sh's own write_manifest from a fake state dir.
  const st = join(tmp, "state");
  mkdirSync(st, { recursive: true });
  writeFileSync(join(st, "bake-info.json"), JSON.stringify({ bake_id: "x", source_sha: "0".repeat(40), source_dirty: false, base_ami: { id: BASE_AMI, name: "n", pin_status: "tofu-recorded" } }));
  writeFileSync(
    join(st, "facts"),
    ["bundle_sha256=" + "a".repeat(64), "keyring=/usr/share/keyrings/ubuntu-archive-keyring.gpg", "keyring_sha256=" + "b".repeat(64), "keyring_status=tofu-recorded", "harness_tag=localhost/shrincs-harness:0123456789ab", "harness_rootfs_sha256=0123456789ab" + "c".repeat(52), "rootfs_used_bytes=2000000000", "kernel=7.0.0-1001-aws"].join("\n") + "\n",
  );
  writeFileSync(join(st, "packages"), "podman=5.6.0-1\ncrun=1.21-1\n");
  writeFileSync(join(st, "debs.sha256"), `${"d".repeat(64)}  ./podman_5.6.0-1_amd64.deb\n`);
  writeFileSync(join(st, "harness-packages"), "bash=5.2-1\n");
  writeFileSync(join(st, "cgroup.json"), JSON.stringify({ ok: true, unified: true, controllers: ["cpu", "cpuset", "io", "memory", "pids"], memory_max: "67108864", pids_max: "64", cpu_max: "50000 100000" }));
  const bundlePath: Record<string, string> = {
    "infra/images/runner/agent/shrincs-agent.py": "agent/shrincs-agent.py /opt/shrincs/agent/shrincs-agent.py",
    "infra/images/runner/agent/run-harness.sh": "agent/run-harness.sh /opt/shrincs/harness/run-harness.sh",
    "infra/images/runner/agent/shrincs-agent.service": "agent/shrincs-agent.service /etc/systemd/system/shrincs-agent.service",
    "infra/images/runner/agent/nftables.conf": "agent/nftables.conf /etc/nftables.conf",
  };
  const lines = Object.entries(AGENT_FILES).map(([rel, body]) => `${bundlePath[rel]} ${sha256(body)}`);
  lines.push(`tests/check-isolation.sh /opt/shrincs/tests/check-isolation.sh ${sha256(readFileSync(join(repoRoot, "infra/tests/isolation/check-isolation.sh")))}`);
  writeFileSync(join(st, "agent-files"), lines.join("\n") + "\n");
  const r = sh(`write_manifest ${join(tmp, "manifest-template.json")}`, { STATE: st });
  expect(r.code, r.out).toBe(0);
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("aws stub runtime", () => {
  it("runs with an empty PATH (no node, no bun lookup), as in CI where only Bun is installed, off /usr/bin", () => {
    const d = stubDir("runtime");
    const r = spawnSync(join(bin, "aws"), ["--version"], { env: { PATH: "/nonexistent", STUB_DIR: d }, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("aws-cli/2.");
    expect(readFileSync(join(bin, "aws"), "utf8")).not.toMatch(/env node/);
  });
});

describe("syntax", () => {
  for (const f of ["bake.sh", "provision.sh"]) {
    it(`bash -n ${f}`, () => {
      const r = spawnSync("bash", ["-n", join(runnerDir, f)], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
    });
  }

  it("pins.json lists phase 7 toolchains as out of scope and enforces the Canonical owner", () => {
    const p = JSON.parse(readFileSync(join(runnerDir, "pins.json"), "utf8")) as { base_ami: { owner: string; name_pattern: string }; out_of_scope: Record<string, string> };
    expect(p.base_ami.owner).toBe("099720109477");
    expect(p.base_ami.name_pattern).toBe("ubuntu/images/hvm-ssd-gp3/ubuntu-resolute-26.04-amd64-server-*");
    for (const k of ["lean", "rocq", "crosstest"]) expect(p.out_of_scope[k]).toBe("out-of-scope (phase 7)");
  });
});

describe("bake.sh against a stub aws", () => {
  let ok: Run;
  beforeAll(async () => {
    ok = await bake("ok", [], { console: okConsole() });
  });

  it("succeeds, prints runner_ami_id and writes the manifest record", () => {
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toContain('runner_ami_id = "ami-0new0000000000001"');
    const files = readdirSync(join(fake, "infra/images/runner/manifests")).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const rec = JSON.parse(readFileSync(join(fake, "infra/images/runner/manifests", files[0] ?? ""), "utf8")) as { ami: { id: string; name: string }; image_manifest: { base_ami: { id: string } }; image_manifest_sha256: string };
    expect(rec.ami.id).toBe("ami-0new0000000000001");
    expect(rec.ami.name).toMatch(/^shrincs-runner-\d{8}t\d{6}z-[0-9a-f]{7}$/);
    expect(rec.image_manifest.base_ami.id).toBe(BASE_AMI);
    expect(ok.out).toContain("TOFU values recorded");
  });

  it("uses the bake subnet found by tag and the newest Canonical image", () => {
    expect(calls(ok, "ec2 describe-subnets")[0]).toContain("Name=tag:shrincs:role,Values=bake");
    const img = calls(ok, "ec2 describe-images")[0] ?? [];
    expect(arg(img, "--owners")).toBe("099720109477");
    expect(arg(calls(ok, "ec2 run-instances")[0] ?? [], "--image-id")).toBe(BASE_AMI);
  });

  it("launches with no instance profile, IMDSv2 hop limit 1, encrypted gp3, stop on shutdown", () => {
    const runs = calls(ok, "ec2 run-instances");
    expect(runs).toHaveLength(1);
    const c = runs[0] ?? [];
    expect(c).not.toContain("--iam-instance-profile");
    expect(c).not.toContain("--key-name");
    const md = arg(c, "--metadata-options") ?? "";
    expect(md).toContain("HttpTokens=required");
    expect(md).toContain("HttpPutResponseHopLimit=1");
    const bdm = JSON.parse(arg(c, "--block-device-mappings") ?? "[]") as { Ebs: { Encrypted: boolean; VolumeType: string } }[];
    expect(bdm[0]?.Ebs.Encrypted).toBe(true);
    expect(bdm[0]?.Ebs.VolumeType).toBe("gp3");
    expect(arg(c, "--instance-initiated-shutdown-behavior")).toBe("stop");
    const nic = JSON.parse(arg(c, "--network-interfaces") ?? "[]") as { SubnetId: string; Groups: string[] }[];
    expect(nic[0]?.SubnetId).toBe("subnet-bake1");
    expect(nic[0]?.Groups).toEqual(["sg-0bake1"]);
    expect(c.join(" ")).toContain('{"Key":"shrincs:role","Value":"bake"}');
    expect(c.join(" ")).toContain('{"Key":"project","Value":"shrincs-review"}');
  });

  it("temporary SG: no inbound rule, default egress revoked, egress 80/443 and DNS to the VPC resolver only", () => {
    expect(ok.calls.some((c) => op(c).startsWith("ec2 authorize-security-group-ingress"))).toBe(false);
    expect(calls(ok, "ec2 revoke-security-group-egress")).toHaveLength(1);
    const perms = JSON.parse(arg(calls(ok, "ec2 authorize-security-group-egress")[0] ?? [], "--ip-permissions") ?? "[]") as { IpProtocol: string; FromPort: number; IpRanges: { CidrIp: string }[] }[];
    for (const p of perms) {
      if (p.FromPort === 53) expect(p.IpRanges.map((r) => r.CidrIp)).toEqual(["10.42.0.2/32"]);
      else expect([80, 443]).toContain(p.FromPort);
      expect(p.IpProtocol).not.toBe("-1");
    }
  });

  it("user data carries the presigned URL and bundle sha256 and parses", () => {
    const ud = readFileSync(join(tmp, "stub-ok", "user-data.sh"), "utf8");
    const bundleSha = readFileSync(join(tmp, "stub-ok", "bundle.sha256"), "utf8").trim();
    expect(ud).toContain(bundleSha);
    expect(ud).toMatch(/X-Amz-Expires=3600/);
    expect(ud).toContain("SHRINCS-BAKE-FAILED");
    writeFileSync(join(tmp, "ud.sh"), ud);
    expect(spawnSync("bash", ["-n", join(tmp, "ud.sh")]).status).toBe(0);
    expect(arg(calls(ok, "s3 presign")[0] ?? [], "--expires-in")).toBe("3600");
    const put = calls(ok, "s3api put-object")[0] ?? [];
    expect(arg(put, "--bucket")).toBe("shrincs-review-artifacts-123456789012");
    expect(arg(put, "--key")).toMatch(/^bake\/\d{8}t\d{6}z-[0-9a-f]{7}\/bundle\.tar\.gz$/);
  });

  it("bundle holds provision.sh, pins.json, the agent files and the isolation script", () => {
    const r = spawnSync("tar", ["-tzf", join(tmp, "stub-ok", "bundle.tar.gz")], { encoding: "utf8" });
    const names = r.stdout.split("\n").map((n) => n.replace(/^\.\//, ""));
    for (const n of ["provision.sh", "pins.json", "FILES.sha256", "bake-info.json", "agent/shrincs-agent.py", "agent/run-harness.sh", "agent/shrincs-agent.service", "agent/nftables.conf", "tests/check-isolation.sh"]) {
      expect(names).toContain(n);
    }
  });

  it("nothing uploaded or sent to the VM names the operator", () => {
    const x = join(tmp, "bundle-x");
    mkdirSync(x, { recursive: true });
    expect(spawnSync("tar", ["-xzf", join(tmp, "stub-ok", "bundle.tar.gz"), "-C", x]).status).toBe(0);
    const info = JSON.parse(readFileSync(join(x, "bake-info.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(info).sort()).toEqual(["bake_id", "base_ami", "source_dirty", "source_sha"]);
    const ud = readFileSync(join(tmp, "stub-ok", "user-data.sh"), "utf8");
    for (const text of [JSON.stringify(info), ud]) {
      expect(text).not.toContain("arn:aws:iam");
      expect(text).not.toContain("operator");
    }
    // The local, committed record keeps the role but not the session name.
    const files = readdirSync(join(fake, "infra/images/runner/manifests")).filter((f) => f.endsWith(".json"));
    const rec = JSON.parse(readFileSync(join(fake, "infra/images/runner/manifests", files[0] ?? ""), "utf8")) as { bake: { operator: string } };
    expect(rec.bake.operator).toBe("arn:aws:iam::123456789012:user");
  });

  it("tags every resource with the bake id at creation and launches with a client token", () => {
    const id = (/bake id (\S+);/.exec(ok.out) ?? [])[1] ?? "";
    expect(id).toMatch(/^\d{8}t\d{6}z-[0-9a-f]{7}$/);
    const tag = `{"Key":"shrincs:bake-id","Value":"${id}"}`;
    for (const name of ["ec2 create-security-group", "ec2 run-instances", "ec2 create-image"]) expect(calls(ok, name)[0]?.join(" ")).toContain(tag);
    expect(arg(calls(ok, "ec2 run-instances")[0] ?? [], "--client-token")).toBe(`shrincs-bake-${id}`);
    // On success the discovery finds the kept AMI and does not deregister it.
    expect(calls(ok, "ec2 describe-images").some((c) => arg(c, "--owners") === "self")).toBe(true);
  });

  it("on success the trap terminates the VM, deletes the SG and the bundle, keeps the AMI", () => {
    expect(calls(ok, "ec2 create-image")).toHaveLength(1);
    expect(calls(ok, "ec2 terminate-instances")[0]).toContain("i-0bake1");
    expect(calls(ok, "ec2 delete-security-group")[0]).toContain("sg-0bake1");
    const del = calls(ok, "s3api delete-object");
    expect(del).toHaveLength(1);
    expect(arg(del[0] ?? [], "--version-id")).toBe("v-put-1");
    expect(arg(del[0] ?? [], "--key")).toMatch(/^bake\/\d{8}t\d{6}z-[0-9a-f]{7}\/bundle\.tar\.gz$/);
    expect(calls(ok, "s3 rm")).toHaveLength(0);
    expect(calls(ok, "ec2 deregister-image")).toHaveLength(0);
    const ci = calls(ok, "ec2 create-image")[0]?.join(" ") ?? "";
    expect(ci).toContain("shrincs:manifest-sha256");
  });

  it("refuses a non-bake subnet and a bake-tagged subnet in the runner VPC", async () => {
    for (const s of ["subnet-job1", "subnet-sneaky"]) {
      const r = await bake("subnet-" + s, ["--subnet", s]);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/bake subnet|runner VPC/);
      expect(calls(r, "ec2 run-instances")).toHaveLength(0);
      expect(calls(r, "ec2 create-security-group")).toHaveLength(0);
    }
  });

  it("refuses a base AMI not owned by Canonical", async () => {
    const r = await bake("evil", ["--base-ami", "ami-0evil000000000001"]);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("not Canonical");
    expect(calls(r, "ec2 run-instances")).toHaveLength(0);
  });

  it("on SHRINCS-BAKE-FAILED: no AMI, VM terminated, SG and bundle deleted", async () => {
    const r = await bake("failed", [], { console: "SHRINCS-BAKE-STEP apt-update\nSHRINCS-BAKE-FAILED apt-update\nSHRINCS-BAKE-LOG W: GPG error\n" });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("bake failed at step: apt-update");
    expect(r.out).toContain("log: W: GPG error");
    expect(calls(r, "ec2 create-image")).toHaveLength(0);
    expect(calls(r, "ec2 terminate-instances")).toHaveLength(1);
    expect(calls(r, "ec2 delete-security-group")).toHaveLength(1);
    expect(arg(calls(r, "s3api delete-object")[0] ?? [], "--version-id")).toBe("v-put-1");
  });

  it("with no result marker on the console: no AMI", async () => {
    const r = await bake("silent", [], { console: "[ 1.0] booting\n" });
    expect(r.code).not.toBe(0);
    expect(calls(r, "ec2 create-image")).toHaveLength(0);
    expect(calls(r, "ec2 terminate-instances")).toHaveLength(1);
  });

  it("when interrupted mid-wait: cleans up and makes no AMI", async () => {
    // Signal during nap's wait, not while Bash is still parsing the state query.
    const waitBin = join(tmp, "wait-bin");
    mkdirSync(waitBin, { recursive: true });
    writeFileSync(join(waitBin, "sleep"), `#!/bin/sh
if [ ! -f "$STUB_DIR/first-poll" ]; then
  touch "$STUB_DIR/first-poll"
  exec /bin/sleep "$@"
fi
: > "$STUB_DIR/poll-sleep"
exec /bin/sleep 10
`, { mode: 0o755 });
    const r = await bake("interrupt", [], {
      console: okConsole(),
      env: { STUB_HANG: "1", PATH: `${waitBin}:${bin}:${SYSTEM_PATH}` },
      killGroup: true,
      killAfter: (d) => existsSync(join(d, "poll-sleep")),
    });
    expect(r.code, r.out).toBe(143);
    expect(calls(r, "ec2 describe-instances").length).toBeGreaterThanOrEqual(2);
    expect(r.out).toContain("interrupted (TERM)");
    expect(calls(r, "ec2 create-image")).toHaveLength(0);
    expect(calls(r, "ec2 terminate-instances")).toHaveLength(1);
    expect(calls(r, "ec2 delete-security-group")).toHaveLength(1);
    expect(arg(calls(r, "s3api delete-object")[0] ?? [], "--version-id")).toBe("v-put-1");
  });

  it("when interrupted during run-instances: finds the VM by tag, terminates it, then deletes the SG and the bundle version", async () => {
    const r = await bake("interrupt-run", [], {
      console: okConsole(),
      env: { STUB_RUN_HANG: "1" },
      killGroup: true,
      killAfter: (d) => existsSync(join(d, "instance-tag")),
    });
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("interrupted (TERM)");
    const found = calls(r, "ec2 describe-instances").find((c) => arg(c, "--filters")?.startsWith("Name=tag:shrincs:bake-id,"));
    expect(found).toBeDefined();
    expect(found?.join(" ")).toContain("Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down");
    const term = calls(r, "ec2 terminate-instances");
    expect(term).toHaveLength(1);
    expect(term[0]).toContain("i-0bake1");
    const names = r.calls.map(op);
    const sgDel = names.indexOf("ec2 delete-security-group");
    expect(sgDel).toBeGreaterThan(names.indexOf("ec2 wait"));
    expect(names.indexOf("ec2 wait")).toBeGreaterThan(names.indexOf("ec2 terminate-instances"));
    expect(calls(r, "ec2 delete-security-group")).toHaveLength(1);
    expect(arg(calls(r, "s3api delete-object")[0] ?? [], "--version-id")).toBe("v-put-1");
    expect(calls(r, "ec2 create-image")).toHaveLength(0);
  });

  it("when interrupted during create-image: deregisters the AMI found by tag and deletes its snapshot", async () => {
    const r = await bake("interrupt-image", [], {
      console: okConsole(),
      env: { STUB_IMAGE_HANG: "1" },
      killGroup: true,
      killAfter: (d) => existsSync(join(d, "image-tag")),
    });
    expect(r.code, r.out).not.toBe(0);
    expect(calls(r, "ec2 deregister-image")[0]).toContain("ami-0new0000000000001");
    expect(calls(r, "ec2 delete-snapshot")[0]).toContain("snap-0new1");
    expect(calls(r, "ec2 terminate-instances")[0]).toContain("i-0bake1");
    expect(r.out).not.toContain("runner_ami_id");
  });

  it("when interrupted during the upload: deletes every version of this bake's bundle key, nothing else", async () => {
    const r = await bake("interrupt-put", [], {
      env: { STUB_PUT_HANG: "1" },
      killGroup: true,
      killAfter: (d) => existsSync(join(d, "put-started")),
    });
    expect(r.code, r.out).not.toBe(0);
    expect(calls(r, "s3api list-object-versions")).toHaveLength(1);
    const del = calls(r, "s3api delete-object");
    expect(del.map((c) => arg(c, "--version-id"))).toEqual(["v-list-1"]);
    expect(calls(r, "ec2 create-security-group")).toHaveLength(0);
    // Nothing tagged can exist yet, so no EC2 discovery call is made.
    expect(calls(r, "ec2 describe-instances")).toHaveLength(0);
  });

  it("takes the bundle version from head-object when put-object does not return it", async () => {
    const r = await bake("headver", [], { console: okConsole(), env: { STUB_PUT_NO_VERSION: "1" } });
    expect(r.code, r.out).toBe(0);
    expect(calls(r, "s3api head-object")).toHaveLength(1);
    expect(arg(calls(r, "s3api delete-object")[0] ?? [], "--version-id")).toBe("v-head-1");
  });

  it("deregisters the AMI when the snapshot holds 3 GiB or more", async () => {
    const r = await bake("bigsnap", [], { console: okConsole(), env: { STUB_SNAP_BYTES: String(4 * 1024 ** 3) } });
    expect(r.code).not.toBe(0);
    expect(calls(r, "ec2 deregister-image")[0]).toContain("ami-0new0000000000001");
    expect(calls(r, "ec2 delete-snapshot")[0]).toContain("snap-0new1");
    expect(r.out).not.toContain("runner_ami_id");
  });

  it("--dry-run makes no aws call and prints them instead", async () => {
    const r = await bake("dry", ["--dry-run"]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toHaveLength(0);
    expect(r.out).toMatch(/DRY-RUN: aws --region us-east-1 --output json ec2 run-instances/);
    expect(r.out).toMatch(/DRY-RUN: aws .* ec2 terminate-instances/);
    expect(r.out).toMatch(/DRY-RUN: aws .* ec2 create-image/);
  });
});

describe("provision.sh helpers", () => {
  it("pin_status", () => {
    expect(sh('pin_status "" abc').out.trim()).toBe("tofu-recorded");
    expect(sh("pin_status abc abc").out.trim()).toBe("verified");
    expect(sh("pin_status abc abd").out.trim()).toBe("mismatch");
  });

  it("apt_targets applies version pins", () => {
    const f = join(tmp, "pins-test.json");
    writeFileSync(f, JSON.stringify({ apt: { packages: { podman: "5.6.0-1", crun: "" }, build_only_packages: { mmdebstrap: "" } } }));
    expect(sh(`apt_targets ${f} packages`).out.trim().split("\n")).toEqual(["crun", "podman=5.6.0-1"]);
    expect(sh(`apt_targets ${f} build_only_packages`).out.trim()).toBe("mmdebstrap");
    expect(sh(`json_get ${f} apt.packages.podman`).out.trim()).toBe("5.6.0-1");
  });

  it("the real pins.json parses with the helpers", () => {
    const p = join(runnerDir, "pins.json");
    expect(sh(`apt_targets ${p} packages`).out).toContain("podman");
    expect(sh(`json_get ${p} apt.keyring`).out.trim()).toBe("/usr/share/keyrings/ubuntu-archive-keyring.gpg");
  });

  it("check_apt_config rejects anything that disables signature checks", () => {
    const d = join(tmp, "apt");
    mkdirSync(join(d, "sources.list.d"), { recursive: true });
    writeFileSync(join(d, "sources.list.d/ubuntu.sources"), "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\n# Trusted: yes is never allowed\n");
    expect(sh(`check_apt_config ${d}`).code).toBe(0);
    writeFileSync(join(d, "sources.list.d/evil.list"), "deb [trusted=yes] http://evil.invalid/ x main\n");
    expect(sh(`check_apt_config ${d}`).code).not.toBe(0);
    rmSync(join(d, "sources.list.d/evil.list"));
    mkdirSync(join(d, "apt.conf.d"), { recursive: true });
    writeFileSync(join(d, "apt.conf.d/99x"), 'APT::Get::AllowUnauthenticated "true";\n');
    expect(sh(`check_apt_config ${d}`).code).not.toBe(0);
  });

  it("apt_output_ok fails on warnings", () => {
    const f = join(tmp, "apt-update.log");
    writeFileSync(f, "Hit:1 http://archive.ubuntu.com/ubuntu resolute InRelease\nReading package lists...\n");
    expect(sh(`apt_output_ok ${f}`).code).toBe(0);
    writeFileSync(f, "Err:2 http://x resolute InRelease\nW: GPG error: NO_PUBKEY 871920D1991BC93C\n");
    expect(sh(`apt_output_ok ${f}`).code).not.toBe(0);
  });

  it("deb822_sources and harness_mirrors pick main, -updates and -security", () => {
    const f = join(tmp, "ubuntu.sources");
    writeFileSync(
      f,
      [
        "Types: deb",
        "URIs: http://us-east-1.ec2.archive.ubuntu.com/ubuntu/",
        "Suites: resolute resolute-updates resolute-backports",
        "Components: main restricted universe multiverse",
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
        "",
        "Types: deb",
        "URIs: http://security.ubuntu.com/ubuntu/",
        "Suites: resolute-security",
        "Components: main restricted universe multiverse",
        "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg",
        "",
        "Types: deb-src",
        "URIs: http://src.invalid/",
        "Suites: resolute",
        "",
      ].join("\n"),
    );
    const src = sh(`deb822_sources ${f}`).out.trim().split("\n");
    expect(src).toHaveLength(4);
    expect(src[0]).toBe("http://us-east-1.ec2.archive.ubuntu.com/ubuntu/ resolute /usr/share/keyrings/ubuntu-archive-keyring.gpg");
    expect(sh(`deb822_sources ${f} | harness_mirrors resolute`).out.trim().split("\n")).toEqual([
      "deb http://us-east-1.ec2.archive.ubuntu.com/ubuntu/ resolute main",
      "deb http://us-east-1.ec2.archive.ubuntu.com/ubuntu/ resolute-updates main",
      "deb http://security.ubuntu.com/ubuntu/ resolute-security main",
    ]);
  });

  it("controllers_ok and cgroup_readback_ok", () => {
    expect(sh('controllers_ok "cpuset cpu io memory hugetlb pids rdma misc"').code).toBe(0);
    expect(sh('controllers_ok "cpu memory pids"').code).not.toBe(0);
    expect(sh(`cgroup_readback_ok "$(printf '67108864\\n64\\n50000 100000')"`).code).toBe(0);
    expect(sh(`cgroup_readback_ok "$(printf 'max\\n64\\n50000 100000')"`).code).not.toBe(0);
    expect(sh(`cgroup_readback_ok "$(printf '67108864\\nmax\\nmax 100000')"`).code).not.toBe(0);
  });

  it("bad_listeners allows loopback only", () => {
    const ss = ["LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*", "LISTEN 0 4096 127.0.0.54:53 0.0.0.0:*", "LISTEN 0 4096 [::1]:323 [::]:*"].join("\n");
    expect(sh(`printf '%s\\n' '${ss}' | bad_listeners`).out.trim()).toBe("");
    expect(sh(`printf '%s\\n' 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*' '${ss}' | bad_listeners`).out).toContain("0.0.0.0:22");
    expect(sh(`printf '%s\\n' 'LISTEN 0 128 [::]:22 [::]:*' | bad_listeners`).out).toContain("[::]:22");
  });

  it("write_manifest records pin statuses and print_manifest round-trips through the console", () => {
    const m = JSON.parse(readFileSync(join(tmp, "manifest-template.json"), "utf8")) as Record<string, unknown> & { schema: string; pins: Record<string, { status: string }>; agent_files: Record<string, { path: string }>; harness: { tag: string } };
    expect(m.schema).toBe("shrincs-runner-image-manifest-1");
    expect(m.pins.base_ami?.status).toBe("tofu-recorded");
    expect(m.pins.apt_packages?.status).toBe("apt-signed");
    expect(m.pins.bundle?.status).toBe("verified");
    expect(m.pins.lean?.status).toBe("out-of-scope (phase 7)");
    expect(m.agent_files["agent/shrincs-agent.py"]?.path).toBe("/opt/shrincs/agent/shrincs-agent.py");
    expect(m.harness.tag).toBe("localhost/shrincs-harness:0123456789ab");

    const consoleFile = join(tmp, "console-rt.out");
    writeFileSync(consoleFile, "");
    const r = sh(`print_manifest ${join(tmp, "manifest-template.json")} >/dev/null`, { CONSOLE: consoleFile });
    expect(r.code, r.out).toBe(0);
    const text = readFileSync(consoleFile, "utf8");
    const b64 = text.split("\n").slice(1, -2).join("");
    expect(text.split("\n").at(-2)).toBe("SHRINCS-BAKE-MANIFEST-END");
    const back = gunzipSync(Buffer.from(b64, "base64"));
    expect(sha256(back)).toBe(sha256(readFileSync(join(tmp, "manifest-template.json"))));
  });

  it("fail prints the failed step and the log tail, then powers off", () => {
    const log = join(tmp, "fail.log");
    writeFileSync(log, "line one\nE: something broke\n");
    const consoleFile = join(tmp, "console-fail.out");
    writeFileSync(consoleFile, "");
    const r = sh(`step cgroup-check >/dev/null; fail`, { CONSOLE: consoleFile, LOG_FILE: log, POWEROFF: "echo POWEROFF" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("POWEROFF");
    const text = readFileSync(consoleFile, "utf8");
    expect(text).toContain("SHRINCS-BAKE-FAILED cgroup-check");
    expect(text).toContain("SHRINCS-BAKE-LOG E: something broke");
  });
});
