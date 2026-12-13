// Phase 4 operator scripts and isolation suite (03 §5 phase 4; infra/images/runner/CONTRACT.md §2, §6, §7).
// No AWS: `aws` and the host tools are stubs on PATH. No shellcheck/bats here, so `bash -n` plus behaviour.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { parseTestMessage } from "../lambdas/dispatcher/handler.ts";
import { writeTar } from "../lambdas/result-collector/result.ts";
import { hostReport, isolationChecks, isolationSummaries, section } from "./phase4/read-result.ts";

const HERE = import.meta.dirname;
const P4 = join(HERE, "phase4");
const ISO = join(HERE, "isolation", "check-isolation.sh");
const roots: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), `p4-${p}-`));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

function stub(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

function run(cmd: string, args: string[], env: Record<string, string>, cwd?: string) {
  const r = spawnSync(cmd, args, { env, cwd, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("bash -n on every script", () => {
  const scripts = [ISO, ...readdirSync(P4).filter((f) => f.endsWith(".sh")).map((f) => join(P4, f))];
  for (const s of scripts) {
    it(s.replace(HERE, "infra/tests"), () => {
      const r = run("bash", ["-n", s], { PATH: process.env.PATH ?? "" });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    });
  }
});

// ---------------------------------------------------------------- check-isolation.sh

const STAGING = "shrincs-review-staging-111111111111.s3.us-east-1.amazonaws.com";
const RESULTS = "shrincs-review-results-111111111111.s3.us-east-1.amazonaws.com";

function isoSandbox(): { bin: string; root: string; home: string } {
  const base = tmp("iso");
  const bin = join(base, "bin");
  const root = join(base, "root");
  const home = join(base, "home");
  mkdirSync(join(root, "etc"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(root, "etc", "resolv.conf"), "nameserver 10.43.0.2\n");
  stub(bin, "curl", `
url=""; fmt=""; nextw=0; put=0; resolve=0
for a in "$@"; do
  if [ $nextw = 1 ]; then fmt=$a; nextw=0; continue; fi
  case "$a" in http*) url=$a ;; -w) nextw=1 ;; PUT) put=1 ;; --resolve) resolve=1 ;; esac
done
# w <time_connect> <http_code>: what curl prints for -w (it always prints, also on errors)
w() { local tc='%{time_connect}' hc='%{http_code}' o; o=\${fmt//"$tc"/$1}; printf '%s' "\${o//"$hc"/$2}"; }
bad=\${STUB_MODE:-good}
case "$url" in
  http://169.254.169.254/latest/api/token) [ $put = 1 ] && { echo TOKEN; exit 0; }; exit 22 ;;
  http://169.254.169.254/latest/meta-data/) [ $bad = bad ] && { w 0.001 200; exit 0; }; w 0.001 401; exit 0 ;;
  http://169.254.169.254/latest/meta-data/iam/security-credentials/) [ $bad = bad ] && { echo admin-role; exit 0; }; echo shrincs-runner-io ;;
  http://169.254.169.254/latest/meta-data/iam/info) echo '{"Code":"Success","InstanceProfileArn":"arn:aws:iam::111111111111:instance-profile/shrincs-runner-io"}' ;;
  http://169.254.169.254/latest/meta-data/placement/region) echo us-east-1 ;;
  http://169.254.169.254/latest/user-data) echo '{"job_type":"harness-untrusted","staging_bucket":"shrincs-review-staging-111111111111","results_bucket":"shrincs-review-results-111111111111"}' ;;
  https://commoncrawl.s3.us-east-1.amazonaws.com/crawl-data/index.html)
    case $bad in noanswer) w 0.000000 000; exit 28 ;; esac; w 0.002 403 ;;
  https://api.github.com/) case $bad in bad) w 0.010 200; exit 0 ;; tls) w 0.010 000; exit 35 ;; slowtls) w 0.010 000; exit 28 ;; esac; w 0.000000 000; exit 28 ;;
  https://1.1.1.1/) [ $bad = tls ] && { w 0.010 000; exit 60; }; w 0.000000 000; exit 7 ;;
  *) w 0.000000 000; exit 6 ;;
esac`);
  stub(bin, "getent", `
name=$2
case "$name" in
  *-staging-*|*-results-*) echo "52.216.1.1 STREAM $name"; exit 0 ;;
  github.com) [ "\${STUB_MODE:-good}" = bad ] && { echo "140.82.1.1 STREAM github.com"; exit 0; }; exit 2 ;;
  *) exit 2 ;;
esac`);
  stub(bin, "nft", `[ "\${STUB_MODE:-good}" = bad ] && { echo 'table inet f { chain o { type filter hook output priority 0; } }'; exit 0; }
echo 'table inet shrincs { chain output { type filter hook output priority 0; policy accept;'
echo '  meta skuid 1001 drop'
echo '  udp dport 53 limit rate over 20/second burst 40 packets drop'
echo '} }'`);
  stub(bin, "ip", `case "$*" in
  "-o -4 addr show scope global") echo "2: ens5    inet 10.43.1.20/20 brd 10.43.15.255 scope global ens5" ;;
  "route show") echo "default via 10.43.0.1 dev ens5"; echo "10.43.0.0/20 dev ens5 proto kernel scope link src 10.43.1.20" ;;
esac`);
  stub(bin, "python3", `echo "sent=200 answered=120"`);
  stub(bin, "tcp-probe", `exit 124`);
  return { bin, root, home };
}

/** A PATH dir with the sandbox stubs and every /usr/bin and /bin tool, but no curl. */
function noCurlPath(stubBin: string): string {
  const d = tmp("nocurl");
  const link = (dir: string, n: string) => {
    try {
      symlinkSync(join(dir, n), join(d, n));
    } catch {
      // first one wins (stubs before /usr/bin before /bin)
    }
  };
  for (const dir of [stubBin, "/usr/bin", "/bin"]) {
    if (!existsSync(dir)) continue;
    for (const n of readdirSync(dir)) if (n !== "curl") link(dir, n);
  }
  return d;
}

function isoEnv(s: { bin: string; root: string; home: string }, extra: Record<string, string> = {}) {
  return { PATH: `${s.bin}:/usr/bin:/bin`, HOME: s.home, ISO_ROOT: s.root, ISO_TIMEOUT: "1", ISO_TCP_PROBE: join(s.bin, "tcp-probe"), ...extra };
}

function summary(out: string) {
  const line = out.split("\n").find((l) => l.startsWith("SHRINCS-ISOLATION "));
  expect(line, out).toBeDefined();
  return JSON.parse(line!.slice("SHRINCS-ISOLATION ".length)) as { where: string; pass: number; fail: number; skip: number; failed: string[] };
}

describe("check-isolation.sh", () => {
  it("host, all pass: exit 0, summary fail 0, bucket FQDNs from the user data", () => {
    const s = isoSandbox();
    const r = run("bash", [ISO, "--where", "host"], isoEnv(s));
    const sum = summary(r.out);
    expect(sum, r.out).toMatchObject({ where: "host", fail: 0, failed: [] });
    expect(r.code).toBe(0);
    for (const id of ["imds.v1-refused", "imds.v2-token", "iam.role", "egress.github", "egress.foreign-s3-endpoint", "dns.github", "dns.wildcard",
      "dns.staging", "dns.results", "dns.rate-limit-rule", "dns.rate-limit-burst", "net.main-vpc", "net.siblings", "net.no-10-42-route", "creds.env", "creds.files"]) {
      expect(r.out, id).toMatch(new RegExp(`^PASS ${id.replace(/\./g, "\\.")} `, "m"));
    }
    expect(r.out).toMatch(/^SKIP upload\.single-use .*second-put/m);
    expect(r.out).toContain(`PASS dns.staging ${STAGING} resolves on the host`);
    expect(sum.pass + sum.skip).toBe(r.out.split("\n").filter((l) => /^(PASS|SKIP) /.test(l)).length);
  });

  it("host, some fail: exit 1 and the failed ids are listed", () => {
    const s = isoSandbox();
    const r = run("bash", [ISO, "--where", "host", "--staging", STAGING, "--results", RESULTS], isoEnv(s, { STUB_MODE: "bad", AWS_SECRET_ACCESS_KEY: "x" }));
    const sum = summary(r.out);
    expect(r.code).toBe(1);
    expect(sum.fail).toBe(sum.failed.length);
    expect(sum.failed).toEqual(expect.arrayContaining(["imds.v1-refused", "iam.role", "egress.github", "dns.github", "dns.rate-limit-rule", "creds.env"]));
    expect(r.out).toMatch(/^FAIL imds\.v1-refused IMDSv1 GET answered '200'/m);
  });

  it("host: a TCP connect to the outside fails egress even when TLS then fails (curl 35/60, timeout after connect)", () => {
    for (const mode of ["tls", "slowtls"]) {
      const s = isoSandbox();
      const r = run("bash", [ISO, "--where", "host"], isoEnv(s, { STUB_MODE: mode }));
      expect(r.code, r.out).toBe(1);
      expect(summary(r.out).failed, mode).toContain("egress.github");
      expect(r.out).toMatch(/^FAIL egress\.github TCP connection to https:\/\/api\.github\.com\/ made/m);
    }
    const s = isoSandbox();
    expect(summary(run("bash", [ISO, "--where", "host"], isoEnv(s, { STUB_MODE: "tls" })).out).failed).toContain("egress.cloudflare-ip");
  });

  it("host: egress.foreign-s3-endpoint passes only on 403; no answer (000) fails; no curl is an explicit SKIP", () => {
    const s = isoSandbox();
    const r = run("bash", [ISO, "--where", "host"], isoEnv(s, { STUB_MODE: "noanswer" }));
    expect(r.out).toMatch(/^FAIL egress\.foreign-s3-endpoint .*answered '000'/m);
    expect(r.code).toBe(1);
    const nc = noCurlPath(s.bin);
    const n = run("bash", [ISO, "--where", "host", "--staging", STAGING, "--results", RESULTS], isoEnv(s, { PATH: nc }));
    expect(n.out).toMatch(/^SKIP egress\.foreign-s3-endpoint probe tool missing \(curl\)/m);
  });

  it("--list-required: every id the suite prints is required or listed optional, for host and container", () => {
    const s = isoSandbox();
    const req = (w: string) => run("bash", [ISO, "--list-required", w], isoEnv(s)).out.trim().split("\n");
    const opt = (w: string) => run("bash", [ISO, "--list-optional", w], isoEnv(s)).out.trim().split("\n").filter(Boolean);
    const ids = (out: string) => [...out.matchAll(/^(?:PASS|FAIL|SKIP) (\S+) /gm)].map((m) => m[1]!);
    const host = ids(run("bash", [ISO, "--where", "host"], isoEnv(s)).out);
    expect(new Set(host)).toEqual(new Set([...req("host"), ...opt("host")]));
    expect(req("host")).toEqual(expect.arrayContaining(["egress.foreign-s3-endpoint", "dns.staging", "dns.results", "net.runner-no-socket", "dns.rate-limit-burst"]));
    expect(opt("host").sort()).toEqual(["imds.hop-limit", "upload.single-use"]);
    const cont = ids(run("bash", [ISO, "--where", "container"], isoEnv(s)).out);
    expect(new Set(cont)).toEqual(new Set(req("container")));
    expect(opt("container")).toEqual([]);
    expect(run("bash", [ISO, "--list-required", "moon"], isoEnv(s)).code).toBe(2);
  });

  it("container without curl: IMDS and egress use the /dev/tcp probe (PASS, not SKIP)", () => {
    const s = isoSandbox();
    const r = run("bash", [ISO, "--where", "container", "--staging", STAGING, "--results", RESULTS], isoEnv(s, { PATH: noCurlPath(s.bin) }));
    expect(r.out).toMatch(/^INFO where=container curl=0 /m);
    for (const id of ["imds.unreachable", "imds.no-token", "egress.github", "egress.foreign-s3"]) {
      expect(r.out, id).toMatch(new RegExp(`^PASS ${id.replace(/\./g, "\\.")} `, "m"));
    }
    expect(r.out).not.toMatch(/^SKIP imds\./m);
  });

  it("host: a credentials file is found", () => {
    const s = isoSandbox();
    mkdirSync(join(s.root, "root", ".aws"), { recursive: true });
    writeFileSync(join(s.root, "root", ".aws", "credentials"), "[default]\n");
    const r = run("bash", [ISO, "--where", "host"], isoEnv(s));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL creds\.files credential files present: \/root\/\.aws\/credentials/m);
  });

  it("container: /proc, /sys and cgroup facts are parsed", () => {
    const s = isoSandbox();
    const R = s.root;
    for (const d of ["sys/class/net/lo", "proc/self", "proc/net", "sys/fs/cgroup", "work", "tmp", "run"]) mkdirSync(join(R, d), { recursive: true });
    writeFileSync(join(R, "run", ".containerenv"), "");
    writeFileSync(join(R, "proc", "self", "status"), "Name:\tbash\nUid:\t1000\t1000\t1000\t1000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nNoNewPrivs:\t1\nSeccomp:\t2\n");
    writeFileSync(join(R, "proc", "net", "route"), "Iface\tDestination\tGateway\n");
    writeFileSync(join(R, "proc", "mounts"), "tmpfs /tmp tmpfs rw,nosuid,noexec 0 0\n/dev/loop0 /work ext4 rw 0 0\n");
    writeFileSync(join(R, "sys", "fs", "cgroup", "memory.max"), "15032385536\n");
    writeFileSync(join(R, "sys", "fs", "cgroup", "pids.max"), "4096\n");
    writeFileSync(join(R, "sys", "fs", "cgroup", "memory.swap.max"), "0\n");
    const r = run("bash", [ISO], isoEnv(s));
    const sum = summary(r.out);
    expect(sum.where).toBe("container");
    for (const id of ["ns.interfaces", "proc.caps", "proc.no-new-privs", "proc.seccomp", "proc.non-root", "cg.memory", "cg.pids", "cg.swap", "net.no-route", "imds.unreachable", "dns.github"]) {
      expect(r.out, id).toMatch(new RegExp(`^PASS ${id.replace(/\./g, "\\.")} `, "m"));
    }
    // The sandbox is a plain writable directory on one fs: the filesystem checks must fail here.
    expect(sum.failed).toEqual(expect.arrayContaining(["fs.rootfs-ro", "fs.tmp-size", "fs.work"]));
    expect(r.code).toBe(1);

    writeFileSync(join(R, "proc", "self", "status"), "Uid:\t0\t0\t0\t0\nCapPrm:\t000001ffffffffff\nCapEff:\t000001ffffffffff\nNoNewPrivs:\t0\nSeccomp:\t0\n");
    mkdirSync(join(R, "sys", "class", "net", "eth0"));
    writeFileSync(join(R, "sys", "fs", "cgroup", "pids.max"), "max\n");
    const b = run("bash", [ISO, "--where", "container"], isoEnv(s));
    expect(summary(b.out).failed).toEqual(expect.arrayContaining(["ns.interfaces", "proc.caps", "proc.no-new-privs", "proc.seccomp", "proc.non-root", "cg.pids"]));
  });

  it("rejects bad arguments with exit 2", () => {
    const s = isoSandbox();
    expect(run("bash", [ISO, "--where", "moon"], isoEnv(s)).code).toBe(2);
    expect(run("bash", [ISO, "--staging", "a b"], isoEnv(s)).code).toBe(2);
  });
});

// ---------------------------------------------------------------- make-fixtures.sh

describe("make-fixtures.sh", () => {
  it("is deterministic and lays out fixture/findings/FND-999999/evidence/run.sh", () => {
    const a = tmp("fxa");
    const b = tmp("fxb");
    const env = { PATH: process.env.PATH ?? "", HOME: a };
    const fq = ["--staging", STAGING, "--results", RESULTS];
    const r1 = run("bash", [join(P4, "make-fixtures.sh"), "--only", "ok,isolation,sleep", "--out", a, ...fq], env);
    const r2 = run("bash", [join(P4, "make-fixtures.sh"), "--only", "ok,isolation,sleep", "--out", b, ...fq], env);
    expect(r1.code, r1.err).toBe(0);
    expect(r2.code, r2.err).toBe(0);
    const lines = r1.out.trim().split("\n");
    expect(lines.map((l) => l.split(" ")[0])).toEqual(["ok", "isolation", "sleep"]);
    for (const l of lines) expect(l).toMatch(/^[a-z-]+ [0-9a-f]{64} \d+$/);
    expect(r2.out).toBe(r1.out);
    expect(readFileSync(join(a, "fixtures.txt"), "utf8")).toBe(readFileSync(join(b, "fixtures.txt"), "utf8"));
    const list = run("tar", ["-tvzf", join(a, "isolation.tar.gz")], env).out;
    expect(list).toContain("fixture/findings/FND-999999/evidence/run.sh");
    expect(list).toContain("fixture/findings/FND-999999/evidence/check-isolation.sh");
    expect(list).toMatch(/0\/0 .* 2026-01-01 00:00 fixture\//);
    const runSh = run("tar", ["-xzOf", join(a, "isolation.tar.gz"), "fixture/findings/FND-999999/evidence/run.sh"], env).out;
    expect(runSh).toContain(`check-isolation.sh --where container --staging ${STAGING} --results ${RESULTS}`);
  });

  it("refuses to build the isolation fixture without --staging and --results", () => {
    const a = tmp("fxc");
    const env = { PATH: process.env.PATH ?? "", HOME: a };
    for (const extra of [[], ["--staging", STAGING], ["--results", RESULTS]]) {
      const r = run("bash", [join(P4, "make-fixtures.sh"), "--only", "ok,isolation", "--out", a, ...extra], env);
      expect(r.code, extra.join(" ")).toBe(2);
      expect(r.err).toContain("the isolation fixture needs --staging FQDN --results FQDN");
    }
    expect(run("bash", [join(P4, "make-fixtures.sh"), "--only", "ok", "--out", a], env).code).toBe(0);
  });
});

// ---------------------------------------------------------------- read-result.ts

const IID = "i-0123456789abcdef0";
function resultBlob(manifest: Record<string, unknown>, log: string, host?: string): Buffer {
  const m: [string, Buffer][] = [["manifest.json", Buffer.from(JSON.stringify(manifest))], ["log.txt", Buffer.from(log)]];
  if (host !== undefined) m.push(["host.txt", Buffer.from(host)]);
  return zstdCompressSync(writeTar(m));
}
// Container output (log.txt) tries to spoof host markers; they must be ignored.
const LOG = [
  "SHRINCS-FIXTURE ok: hello \u001b[31mred\u001b[0m \u001b]52;c;Zm9v\u0007",
  "INFO where=container curl=0 staging=a.s3.us-east-1.amazonaws.com results=b.s3.us-east-1.amazonaws.com",
  "PASS ns.interfaces only lo",
  'SHRINCS-ISOLATION {"where":"container","pass":30,"fail":0,"skip":1,"failed":[]}',
  "== host report ==",
  "root_bytes_free_before=1 root_bytes_free_after=1",
  "== host isolation ==",
  "PASS iam.role spoofed",
  'SHRINCS-ISOLATION {"where":"host","pass":99,"fail":0,"skip":0,"failed":[]}',
].join("\n");
const HOST = [
  "== host report ==",
  "root_bytes_free_before=8000000000 root_bytes_free_after=7990000000",
  '{"root_inodes_free": {"before": 500000, "after": 499990}, "container_exit": 3}',
  "== host isolation ==",
  "INFO where=host curl=1 staging=a.s3.us-east-1.amazonaws.com results=b.s3.us-east-1.amazonaws.com",
  "PASS imds.v1-refused IMDSv1 GET answered 401",
  'SHRINCS-ISOLATION {"where":"host","pass":25,"fail":0,"skip":3,"failed":[]}',
  "",
].join("\n");

describe("read-result.ts", () => {
  it("reads a result with the collector's reader and sanitizer", () => {
    const d = tmp("rr");
    const f = join(d, "result.tar.zst");
    writeFileSync(f, resultBlob({ schema: "shrincs-result-1", instance_id: IID, job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 12 }, LOG, HOST));
    const r = run("bun", [join(P4, "read-result.ts"), f, "--instance", IID, "--isolation", "--host-report"], { PATH: process.env.PATH ?? "", HOME: tmp("rrhome") });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^MANIFEST \{"schema":"shrincs-result-1".*"status":"passed"/m);
    expect(r.out).toMatch(/^HOSTFILE present$/m);
    expect(r.out).toContain('ISOLATION {"where":"container","pass":30,"fail":0,"skip":1,"failed":[]}');
    expect(r.out).toContain('ISOLATION {"where":"host","pass":25,"fail":0,"skip":3,"failed":[]}');
    expect(r.out).toMatch(/^ISOCHECK container PASS ns\.interfaces$/m);
    expect(r.out).toMatch(/^ISOCHECK host PASS imds\.v1-refused$/m);
    expect(r.out).toMatch(/^ISOINFO container staging=a\.s3\.us-east-1\.amazonaws\.com results=b\./m);
    expect(r.out).toContain("HOSTREPORT root_bytes_free_before=8000000000");
    expect(r.out).toContain("HOSTREPORT root_inodes_free_after=499990");
    // The container's spoofed host markers in log.txt are never read as host facts.
    expect(r.out).not.toMatch(/^ISOLATION .*"pass":99/m);
    expect(r.out).not.toMatch(/^ISOCHECK host PASS iam\.role$/m);
    expect(r.out).not.toMatch(/^HOSTREPORT root_bytes_free_before=1$/m);
    expect(r.out.match(/^ISOLATION /gm)).toHaveLength(2);
    expect(r.out).toContain("SHRINCS-FIXTURE ok: hello red ");
    expect(r.out).not.toContain("\u001b");
    expect(readdirSync(d)).toEqual(["result.tar.zst"]); // nothing written from the archive

    // Without host.txt there are no host facts at all, whatever log.txt says.
    writeFileSync(f, resultBlob({ schema: "shrincs-result-1", instance_id: IID, job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 12 }, LOG));
    const n = run("bun", [join(P4, "read-result.ts"), f, "--instance", IID, "--isolation", "--host-report"], { PATH: process.env.PATH ?? "", HOME: tmp("rrhome") });
    expect(n.out).toMatch(/^HOSTFILE absent$/m);
    expect(n.out).not.toMatch(/^HOSTREPORT /m);
    expect(n.out).not.toMatch(/^ISOLATION \{"where":"host"/m);
    expect(n.out).not.toMatch(/^ISOCHECK host /m);
  });

  it("refuses a manifest for another instance and a foreign member", () => {
    const d = tmp("rr2");
    const f = join(d, "r.tar.zst");
    writeFileSync(f, resultBlob({ schema: "shrincs-result-1", instance_id: "i-0fffffffffffffff0", job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 1 }, "x"));
    const r = run("bun", [join(P4, "read-result.ts"), f, "--instance", IID], { PATH: process.env.PATH ?? "", HOME: d });
    expect(r.code).toBe(1);
    expect(r.out.trim()).toBe("RESULT-ERROR manifest");
    writeFileSync(f, zstdCompressSync(writeTar([["evil.sh", Buffer.from("x")]])));
    expect(run("bun", [join(P4, "read-result.ts"), f, "--instance", IID], { PATH: process.env.PATH ?? "", HOME: d }).out.trim()).toBe("RESULT-ERROR members");
  });

  it("parses summaries and the host report", () => {
    expect(isolationSummaries(`x\nSHRINCS-ISOLATION {"where":"host","pass":1,"fail":2,"skip":0,"failed":["a","b"]}\nSHRINCS-ISOLATION {bad}`)).toEqual([
      { where: "host", pass: 1, fail: 2, skip: 0, failed: ["a", "b"] },
    ]);
    expect(hostReport("no report").size).toBe(0);
    expect(Object.fromEntries(hostReport(HOST))).toMatchObject({ root_bytes_free_before: 8e9, root_inodes_free_before: 500000, container_exit: 3 });
    expect(isolationChecks("PASS a.b x\nFAIL c-d y\nSKIP e\n  PASS indented\nPASSx f")).toEqual([
      { status: "PASS", id: "a.b" }, { status: "FAIL", id: "c-d" }, { status: "SKIP", id: "e" },
    ]);
    expect(section(HOST, "host isolation")).toContain("PASS imds.v1-refused");
    expect(section(HOST, "host isolation")).not.toContain("root_bytes");
    expect(section("x", "host isolation")).toBe("");
  });
});

// ---------------------------------------------------------------- run-phase4.sh against a stub aws

type Plain = string | number | boolean | null | Plain[] | { [k: string]: Plain };
function ddb(v: Plain): unknown {
  if (typeof v === "string") return { S: v };
  if (typeof v === "number") return { N: String(v) };
  if (typeof v === "boolean") return { BOOL: v };
  if (v === null) return { NULL: true };
  if (Array.isArray(v)) return { L: v.map(ddb) };
  return { M: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ddb(x)])) };
}

function awsSandbox(rows: Record<string, Record<string, Plain>>, results: Record<string, Buffer> = {}) {
  const base = tmp("aws");
  const bin = join(base, "bin");
  const st = join(base, "state");
  mkdirSync(join(st, "rows"), { recursive: true });
  for (const [label, row] of Object.entries(rows)) {
    writeFileSync(join(st, "rows", `${label}.json`), JSON.stringify({ Item: (ddb({ kind: "job", job_id: `test-p4-${label}-x`, ...row }) as { M: unknown }).M }));
  }
  for (const [iid, blob] of Object.entries(results)) writeFileSync(join(st, `result-${iid}.tar.zst`), blob);
  stub(bin, "aws", `
S=${JSON.stringify(st)}
echo "$*" >> "$S/calls.log"
while [ "\${1:-}" = --region ] || [ "\${1:-}" = --output ]; do shift 2; done
svc=$1 op=$2; shift 2
case "$svc $op" in
  "sqs send-message") echo '{"MessageId":"m-1"}' ;;
  "iam get-role") echo '{"Role":{"RoleName":"shrincs-runner-io","RoleId":"AROAEXAMPLEROLEID0001"}}' ;;
  "dynamodb get-item")
    key=""; while [ $# -gt 0 ]; do [ "$1" = --key ] && key=$2; shift; done
    for f in "$S"/rows/*.json; do l=$(basename "$f" .json); case "$key" in *"p4-$l-"*) cat "$f"; exit 0 ;; esac; done
    echo '{}' ;;
  "s3 cp")
    src=""; dst=""; for a in "$@"; do case "$a" in s3://*) src=$a ;; --*) ;; *) dst=$a ;; esac; done
    iid=$(printf '%s' "$src" | sed -n 's|.*/results/AROAEXAMPLEROLEID0001:\\(i-[0-9a-f]*\\)/result.tar.zst$|\\1|p')
    [ -n "$iid" ] && [ -f "$S/result-$iid.tar.zst" ] || { echo "NoSuchKey $src" >&2; exit 1; }
    cp "$S/result-$iid.tar.zst" "$dst" ;;
  "ec2 describe-instances") echo '{"Reservations":[{"Instances":[{"State":{"Name":"terminated"},"MetadataOptions":{"HttpTokens":"required","HttpPutResponseHopLimit":1}}]}]}' ;;
  "ec2 get-console-output") echo '{"Output":""}' ;;
  "ec2 terminate-instances") echo '{"TerminatingInstances":[]}' ;;
  "logs filter-log-events")
    pat=""; while [ $# -gt 0 ]; do [ "$1" = --filter-pattern ] && pat=$2; shift; done
    pat=$(printf '%s' "$pat" | tr -d '"')
    if [ -n "$pat" ] && [ -f "$S/dispatcher.log" ] && grep -qF -- "$pat" "$S/dispatcher.log"; then echo '{"events":[{"message":"x"}]}'; else echo '{"events":[]}'; fi ;;
  *) echo "stub aws: unhandled $svc $op" >&2; exit 254 ;;
esac`);
  const fx = join(base, "fixtures");
  mkdirSync(fx);
  writeFileSync(join(fx, "fixtures.txt"), ["ok", "isolation", "sleep", "tarbomb-size", "tarbomb-inodes"].map((n, i) => `${n} ${String(i).repeat(64)} 100`).join("\n") + "\n");
  writeFileSync(join(base, "tofu.json"), "{}");
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: base, TOFU_OUTPUT_JSON: join(base, "tofu.json"), FIXTURES_DIR: fx, P4_POLL_SECONDS: "0.1", P4_JOB_TIMEOUT: "5",
    STAGING_BUCKET: "stg", RESULTS_BUCKET: "res", JOBS_QUEUE_URL: "https://sqs.us-east-1.amazonaws.com/111111111111/shrincs-review-jobs", AWS_REGION: "us-east-1",
  };
  return { env, evid: join(base, "evidence"), calls: () => readFileSync(join(st, "calls.log"), "utf8"), dispatcherLog: (t: string) => writeFileSync(join(st, "dispatcher.log"), t) };
}

const OKIID = "i-0aaaaaaaaaaaaaaa1";
const okManifest = { schema: "shrincs-result-1", instance_id: OKIID, job_type: "harness-untrusted", status: "passed", exit_code: 0, duration_s: 3 };

describe("run-phase4.sh (stub aws)", () => {
  const p4 = (args: string[], s: ReturnType<typeof awsSandbox>) => run("bash", [join(P4, "run-phase4.sh"), ...args, "--evidence-dir", s.evid], s.env);

  it("ok: DONE/success with a passed result -> PASS, subset pass, evidence written", () => {
    const s = awsSandbox(
      { ok: { state: "DONE", conclusion: "success", instance_id: OKIID, result: { status: "passed", exit_code: 0, duration_s: 3 } } },
      { [OKIID]: resultBlob(okManifest, "SHRINCS-FIXTURE ok: hello") },
    );
    const r = p4(["ok"], s);
    expect(r.out).toMatch(/^PASS ok test-p4-ok-/m);
    expect(r.out.trim().split("\n").at(-1)).toBe("PHASE4 SUBSET-PASS ok");
    expect(r.code).toBe(0);
    const calls = s.calls();
    expect(calls).toMatch(/sqs send-message --queue-url \S+ --message-body \{"type":"test","test_id":"p4-ok-[0-9t]+-[0-9a-f]{4}","scenario":"ok","job_type":"harness-untrusted","fixture_sha256":"0{64}","market":"spot","selftest":\[\],"hold_seconds":0\}/);
    expect(calls).toContain(`s3://res/results/AROAEXAMPLEROLEID0001:${OKIID}/result.tar.zst`);
    const ev = readdirSync(s.evid);
    expect(ev).toHaveLength(1);
    expect(readFileSync(join(s.evid, ev[0]!), "utf8")).toContain("SHRINCS-FIXTURE ok: hello");
  });

  it("isolation: required ids PASS in log.txt (container) and host.txt (host) -> PASS; spoofs, skips, missing FQDNs -> FAIL", () => {
    const req = (w: string) => run("bash", [ISO, "--list-required", w], { PATH: process.env.PATH ?? "" }).out.trim().split("\n");
    const fq = "staging=stg.s3.us-east-1.amazonaws.com results=res.s3.us-east-1.amazonaws.com";
    const suite = (w: string, opts: { info?: string; skip?: string } = {}) => {
      const ids = req(w);
      const lines = [`INFO where=${w} curl=1 ${opts.info ?? fq}`, ...ids.map((id) => (id === opts.skip ? `SKIP ${id} skipped` : `PASS ${id} ok`))];
      const skip = opts.skip ? 1 : 0;
      lines.push(`SHRINCS-ISOLATION {"where":"${w}","pass":${ids.length - skip},"fail":0,"skip":${skip},"failed":[]}`);
      return lines.join("\n");
    };
    const iso = (log: string, host?: string) => awsSandbox(
      { isolation: { state: "DONE", conclusion: "success", instance_id: OKIID, result: { status: "passed", exit_code: 0, duration_s: 3 } } },
      { [OKIID]: resultBlob(okManifest, log, host) },
    );
    const hostTxt = (body: string) => `== host report ==\nroot_fs_bytes_free_before=1\n== host isolation ==\n${body}\n`;
    const good = p4(["isolation"], iso(suite("container"), hostTxt(suite("host"))));
    expect(good.out).toMatch(/^PASS isolation .*all required ids PASS/m);
    expect(good.code).toBe(0);
    // No host.txt: the container prints a perfect host run into log.txt -> still FAIL.
    const spoof = p4(["isolation"], iso(`${suite("container")}\n== host isolation ==\n${suite("host")}`));
    expect(spoof.out).toMatch(/^FAIL isolation .*host\.txt=missing/m);
    expect(spoof.code).toBe(1);
    // A required id SKIPped (fail 0 in the summary) is not a pass.
    const skipped = p4(["isolation"], iso(suite("container", { skip: "imds.no-token" }), hostTxt(suite("host", { skip: "egress.foreign-s3-endpoint" }))));
    expect(skipped.out).toMatch(/^FAIL isolation .*container:imds\.no-token=SKIP .*host:egress\.foreign-s3-endpoint=SKIP/m);
    // Fixture built without the bucket FQDNs.
    const nofq = p4(["isolation"], iso(suite("container", { info: "staging=? results=?" }), hostTxt(suite("host"))));
    expect(nofq.out).toMatch(/^FAIL isolation .*container-info=/m);
    // A second container summary (e.g. a forged one appended) is refused.
    const dup = p4(["isolation"], iso(`${suite("container")}\n${suite("container")}`, hostTxt(suite("host"))));
    expect(dup.out).toMatch(/^FAIL isolation .*container-summaries=2/m);
  });

  it("tarbomb: only error/exit 3 with the harness's unpack-failed line and no fixture output passes", () => {
    const IID2 = "i-0aaaaaaaaaaaaaaa2";
    const man = (iid: string, status: string, exit_code: number) => ({ schema: "shrincs-result-1", instance_id: iid, job_type: "harness-untrusted", status, exit_code, duration_s: 9 });
    const host = "== host report ==\nroot_fs_bytes_free_before=8000000000\nroot_fs_bytes_free_after=7999000000\nroot_fs_inodes_free_before=500000\nroot_fs_inodes_free_after=499990\ncontainer_exit=3\n";
    const unpackLog = "shrincs-agent: container output follows (untrusted)\nshrincs-harness: unpacking input\ntar: bomb/zeros.bin: Cannot write: No space left on device\nshrincs-harness: unpack failed\n\nshrincs-agent: container exit 3\n";
    const rows = (status: string, exit_code: number) => ({
      "tarbomb-size": { state: "DONE", conclusion: "failure", instance_id: OKIID, result: { status, exit_code, duration_s: 9 } },
      "tarbomb-inodes": { state: "DONE", conclusion: "failure", instance_id: IID2, result: { status, exit_code, duration_s: 9 } },
    });
    const good = awsSandbox(rows("error", 3), { [OKIID]: resultBlob(man(OKIID, "error", 3), unpackLog, host), [IID2]: resultBlob(man(IID2, "error", 3), unpackLog, host) });
    const r = p4(["tarbomb"], good);
    expect(r.out).toMatch(/^PASS tarbomb-size .*error\/exit 3/m);
    expect(r.out).toMatch(/^PASS tarbomb-inodes /m);
    expect(r.code).toBe(0);
    // The unpack succeeded and the fixture's run.sh exited 1: status failed -> FAIL (was a false PASS).
    const ranLog = "shrincs-harness: unpacking input\n===== shrincs-harness: begin findings/FND-999999/evidence =====\nSHRINCS-FIXTURE tarbomb-size: unpack should have failed before this ran\n";
    const ran = awsSandbox(rows("failed", 1), { [OKIID]: resultBlob(man(OKIID, "failed", 1), ranLog, host), [IID2]: resultBlob(man(IID2, "failed", 1), ranLog, host) });
    const f = p4(["tarbomb"], ran);
    expect(f.out).toMatch(/^FAIL tarbomb-size .*result=failed exit=1 \(want error\/3/m);
    expect(f.code).toBe(1);
    // error/3 but without the harness line, or with the fixture's marker -> FAIL.
    const noline = awsSandbox(rows("error", 3), { [OKIID]: resultBlob(man(OKIID, "error", 3), "shrincs-harness: cannot create /work/src\n", host), [IID2]: resultBlob(man(IID2, "error", 3), `${unpackLog}SHRINCS-FIXTURE tarbomb-inodes: unpack should have failed before this ran\n`, host) });
    const n = p4(["tarbomb"], noline);
    expect(n.out).toMatch(/^FAIL tarbomb-size .*no 'shrincs-harness: unpack failed' line/m);
    expect(n.out).toMatch(/^FAIL tarbomb-inodes .*run\.sh ran/m);
    // A spoofed host report in log.txt does not count: no host.txt -> no root fs figures -> FAIL.
    const spoof = awsSandbox(rows("error", 3), { [OKIID]: resultBlob(man(OKIID, "error", 3), unpackLog + host), [IID2]: resultBlob(man(IID2, "error", 3), unpackLog + host) });
    expect(p4(["tarbomb"], spoof).out).toMatch(/^FAIL tarbomb-size .*host report has no root fs/m);
  });

  it("ok: a wrong state -> FAIL and NO-GO", () => {
    const s = awsSandbox({ ok: { state: "FAILED", conclusion: "failure", reason: "staging-failed", instance_id: OKIID } });
    const r = p4(["ok"], s);
    expect(r.out).toMatch(/^FAIL ok .*state=FAILED/m);
    expect(r.out.trim().split("\n").at(-1)).toBe("PHASE4 NO-GO");
    expect(r.code).toBe(1);
  });

  it("hang: TIMED_OUT/timed_out and the instance terminated -> PASS; anything else FAIL", () => {
    const good = awsSandbox({ hang: { state: "TIMED_OUT", conclusion: "timed_out", reason: "timeout", instance_id: OKIID } });
    const r = p4(["hang"], good);
    expect(r.out).toMatch(/^PASS hang .*TIMED_OUT\/timed_out/m);
    expect(r.code).toBe(0);
    expect(good.calls()).toMatch(/sqs send-message .*"scenario":"hang".*"selftest":\["hang-host"\].*"deadline_minutes":5/);
    const bad = awsSandbox({ hang: { state: "FAILED", conclusion: "failure", reason: "terminated-without-result", instance_id: OKIID } });
    const b = p4(["hang"], bad);
    expect(b.out).toMatch(/^FAIL hang /m);
    expect(b.out).toContain("PHASE4 NO-GO");
    expect(b.code).toBe(1);
  });

  it("eligibility: the two expected reasons -> PASS; swapped -> FAIL; missing args -> FAIL", () => {
    const args = ["eligibility", "--pr", "7", "--approved-sha", "a".repeat(40), "--other-sha", "b".repeat(40), "--author-id", "999999"];
    const good = awsSandbox({
      "elig-other": { state: "FAILED", reason: "not-eligible:below-entry-bar" },
      "elig-approved": { state: "DONE", reason: "eligible:maintainer-approved-sha" },
    });
    const r = p4(args, good);
    expect(r.out).toMatch(/^PASS eligibility /m);
    expect(r.code).toBe(0);
    expect(good.calls()).toContain(`"eligibility":{"pr":7,"head_sha":"${"b".repeat(40)}","author_id":999999}`);
    const bad = awsSandbox({
      "elig-other": { state: "DONE", reason: "eligible:ok" },
      "elig-approved": { state: "DONE", reason: "eligible:maintainer-approved-sha" },
    });
    expect(p4(args, bad).out).toMatch(/^FAIL eligibility /m);
    for (const [reason, hint] of [["rejected:not-configured", /no test person configured; set runner_test_person_ids = \[999999\]/], ["rejected:author-not-allowed", /--author-id 999999 is not in runner_test_person_ids/]] as const) {
      const rej = awsSandbox({});
      // No rows will ever arrive. Poll each once, then check the dispatcher log.
      rej.env.P4_JOB_TIMEOUT = "0";
      rej.dispatcherLog(`dispatcher: done {"out":["${reason}"]}\n`);
      const x = p4(args, rej);
      expect(x.out).toMatch(new RegExp(`^FAIL eligibility dispatcher ${reason}: `, "m"));
      expect(x.out).toMatch(hint);
      expect(x.code).toBe(1);
    }
    const none = p4(["eligibility"], bad);
    expect(none.out).toMatch(/^FAIL eligibility needs --pr/m);
    expect(none.code).toBe(1);
  }, 90_000); // five stub-aws runs of the script; slow under the full parallel suite

  it("inject.sh messages pass the dispatcher's strict parseTestMessage", () => {
    const s = awsSandbox({});
    const inj = (args: string[]) => run("bash", [join(P4, "inject.sh"), ...args, "--dry-run"], s.env);
    const cases: string[][] = [
      ["ok"], ["isolation", "--selftest", "host-isolation"], ["ok", "--selftest", "second-put", "--hold", "300"],
      ["tarbomb-size"], ["tarbomb-inodes"], ["spot-requeue", "--fixture", "sleep", "--market", "spot"],
      ["hang", "--fixture", "ok", "--selftest", "hang-host", "--deadline", "5"],
      ["eligibility", "--pr", "7", "--head-sha", "a".repeat(40), "--author-id", "999999"],
    ];
    for (const c of cases) {
      const r = inj(c);
      expect(r.code, `${c.join(" ")}: ${r.err}`).toBe(0);
      const parsed = parseTestMessage(JSON.parse(r.out) as Record<string, unknown>);
      expect(typeof parsed, `${c.join(" ")} -> ${String(parsed)}`).toBe("object");
    }
    expect(inj(["eligibility", "--pr", "0", "--head-sha", "a".repeat(40), "--author-id", "1"]).code).toBe(2);
    expect(inj(["ok", "--selftest", "rm-rf"]).code).toBe(2);
    expect(inj(["ok", "--hold", "301"]).code).toBe(2);
    expect(inj(["ok", "--hold", "900"]).code).toBe(2);
  });

  it("spot: an on-demand fallback on row 1 fails fast instead of waiting", () => {
    const s = awsSandbox({ spot: { state: "RUNNING", market: "on-demand", instance_id: OKIID } });
    const r = run("bash", [join(P4, "run-phase4.sh"), "spot", "--evidence-dir", s.evid], { ...s.env, FIS_TEMPLATE_ID: "EXT123" });
    expect(r.out).toMatch(/^FAIL spot .*market=on-demand \(no Spot capacity\)/m);
    expect(s.calls()).toContain(`ec2 terminate-instances --instance-ids ${OKIID}`);
    expect(s.calls()).not.toContain("fis start-experiment");
    expect(r.code).toBe(1);
  });

  it("all without a full environment is NO-GO, never GO", () => {
    const s = awsSandbox({});
    // Static empty fixture: exercise the timeout paths without sleeping between polls.
    s.env.P4_JOB_TIMEOUT = "0";
    const r = p4(["all"], s);
    expect(r.out).toContain("PHASE4 NO-GO");
    expect(r.out).not.toMatch(/^PHASE4 GO$/m);
    expect(r.code).toBe(1);
  }, 120_000);
});
