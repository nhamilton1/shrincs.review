// API host / egress proxy first boot (ADR 5070, 5071): the egress readiness gate treats a squid 403/407/5xx as
// NOT ready, pinned apt packages are verified with retries, every first-boot step runs and failures are reported,
// install.sh starts the timers independently of the API, sshd is masked on both hosts.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");
const boot = join(repoRoot, "infra/modules/web-host/boot");
const tmp = mkdtempSync(join(tmpdir(), "host-boot-test-"));

function run(cmd: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    const p = spawn(cmd, args, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => done({ code: code ?? -1, out }));
  });
}

function stubDir(name: string, stubs: Record<string, string>): string {
  const d = join(tmp, name);
  mkdirSync(d, { recursive: true });
  for (const [n, body] of Object.entries(stubs)) {
    writeFileSync(join(d, n), `#!/bin/bash\n${body}\n`);
    chmodSync(join(d, n), 0o755);
  }
  return d;
}

// A fake squid: `mode.status` answers both plain-HTTP proxy requests and CONNECT (squid's default config answers
// 403 to every client until the shrincs allow-list is loaded).
const mode = { status: 403 };
let proxy: Server;
let proxyUrl = "";
beforeAll(async () => {
  proxy = createServer((_req, res) => res.writeHead(mode.status, { "content-type": "text/html" }).end("squid"));
  proxy.on("connect", (_req, sock) => {
    sock.end(`HTTP/1.1 ${mode.status} Forbidden\r\ncontent-length: 0\r\n\r\n`);
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});
afterAll(() => {
  proxy.close();
  rmSync(tmp, { recursive: true, force: true });
});

const wait = join(boot, "wait-egress.sh");
const APT = "proxy:http://ports.ubuntu.com/ubuntu-ports/dists/noble-updates/InRelease";
const SM = "proxy:https://secretsmanager.us-east-1.amazonaws.com/";

describe("wait-egress.sh (real curl against a fake proxy)", () => {
  it("a squid 403 for the apt mirror and for CONNECT is NOT ready; times out with exit 1 and names the targets", async () => {
    mode.status = 403;
    const r = await run("bash", [wait, "--timeout", "2", "--interval", "1", "--proxy", proxyUrl, APT, SM]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("proxy answered 403");
    expect(r.out).toContain("CONNECT answered 403");
    expect(r.out).toMatch(/FATAL: egress not ready after 2s; still failing: .*noble-updates.*secretsmanager/);
  });

  it.each([407, 502, 503])("a proxy %i is NOT ready", async (status) => {
    mode.status = status;
    const r = await run("bash", [wait, "--timeout", "1", "--interval", "1", "--proxy", proxyUrl, APT]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`proxy answered ${status}`);
  });

  it("an allowed plain-HTTP answer through the proxy is ready", async () => {
    mode.status = 200;
    const r = await run("bash", [wait, "--timeout", "5", "--interval", "1", "--proxy", proxyUrl, APT]);
    expect(r.out).toContain("egress ready");
    expect(r.code).toBe(0);
  });

  it("a closed proxy port is NOT ready", async () => {
    const r = await run("bash", [wait, "--timeout", "1", "--interval", "1", "--proxy", "http://127.0.0.1:1", APT]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("proxy answered 000");
  });

  it("rejects bad arguments", async () => {
    expect((await run("bash", [wait, "--proxy", proxyUrl])).code).toBe(2);
    expect((await run("bash", [wait, "ftp://x"])).code).toBe(2);
  });
});

describe("wait-egress.sh decision table (stub curl prints '<http_connect> <http_code>')", () => {
  const cases: [string, string, boolean][] = [
    [SM, "200 404", true], // tunnel open, AWS answers 4xx to an unsigned GET
    [SM, "200 400", true],
    [SM, "403 000", false], // squid denies CONNECT
    [SM, "407 000", false],
    [SM, "200 503", false], // origin 5xx
    [SM, "000 000", false], // refused
    [APT, "000 200", true],
    [APT, "000 301", true],
    [APT, "000 403", false],
    ["direct:https://bucket.s3.us-east-1.amazonaws.com/", "000 403", true], // S3 anonymous 403 = reachable
    ["direct:https://bucket.s3.us-east-1.amazonaws.com/", "000 000", false],
    ["direct:https://bucket.s3.us-east-1.amazonaws.com/", "000 500", false],
  ];
  it.each(cases)("%s with %s -> ready=%s", async (target, codes, ready) => {
    const bin = stubDir(`curl-${codes.replace(" ", "-")}`, { curl: `printf '%s' '${codes}'; exit 0` });
    const r = await run("bash", [wait, "--timeout", "1", "--interval", "1", "--proxy", "http://10.0.0.1:3128", target], { PATH: `${bin}:${process.env.PATH}` });
    expect(r.code, r.out).toBe(ready ? 0 : 1);
  });
});

describe("ensure-packages.sh", () => {
  const ensure = join(boot, "ensure-packages.sh");
  function fakeApt(name: string, installOnAttempt: number) {
    const state = join(tmp, `${name}.state`);
    writeFileSync(state, "0");
    return stubDir(name, {
      "dpkg-query": `n=$(cat ${state}); if [ "$n" -ge ${installOnAttempt} ]; then printf 'installed 3.45.1-1ubuntu2.12'; else exit 1; fi`,
      "apt-get": `case " $* " in *" install "*) inst=1;; *) inst=0;; esac; if [ "$inst" = 1 ]; then echo $(( $(cat ${state}) + 1 )) > ${state}; fi; exit 0`,
    });
  }
  it("retries apt until the pinned version is installed", async () => {
    const bin = fakeApt("apt-ok", 2);
    const r = await run("bash", [ensure, "--interval", "0", "sqlite3=3.45.1-1ubuntu2.12"], { PATH: `${bin}:${process.env.PATH}` });
    expect(r.out).toContain("attempt 2/5");
    expect(r.out).toContain("pinned packages installed");
    expect(r.code).toBe(0);
  });
  it("fails loudly when the pinned version never appears", async () => {
    const bin = fakeApt("apt-never", 99);
    const r = await run("bash", [ensure, "--attempts", "2", "--interval", "0", "sqlite3=3.45.1-1ubuntu2.12"], { PATH: `${bin}:${process.env.PATH}` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("FATAL: pinned packages still missing after 2 attempts: sqlite3=3.45.1-1ubuntu2.12");
  });
});

describe("first-boot.sh", () => {
  it("runs every step even when the egress wait fails, and exits 1 with a FAILED summary", async () => {
    const calls = join(tmp, "calls.log");
    const rec = (n: string, rc: number) => `echo "${n} $*" >> ${calls}; exit ${rc}`;
    const sbin = stubDir("sbin", {
      "shrincs-check-no-ssh": rec("check-no-ssh", 0),
      "shrincs-wait-egress": rec("wait-egress", 1),
      "shrincs-ensure-packages": rec("ensure-packages", 0),
      "shrincs-install-release": rec("install-release", 0),
    });
    const bin = stubDir("bin-systemctl", { systemctl: rec("systemctl", 0) });
    const conf = join(tmp, "boot.conf");
    writeFileSync(conf, `proxy=http://10.42.0.10:3128\ntarget=${APT}\ntarget=${SM}\npackage=sqlite3=3.45.1-1ubuntu2.12\npackage=zstd=1.5.5+dfsg2-2ubuntu0.1\n`);
    const r = await run("bash", [join(boot, "first-boot.sh"), "0.1.0", "a".repeat(64)], { PATH: `${bin}:${process.env.PATH}`, SHRINCS_BOOT_CONF: conf, SHRINCS_SBIN: sbin });
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAILED steps: wait-egress");
    const log = readFileSync(calls, "utf8");
    expect(log).toContain(`wait-egress --timeout 600 --proxy http://10.42.0.10:3128 ${APT} ${SM}`);
    expect(log).toContain("ensure-packages sqlite3=3.45.1-1ubuntu2.12 zstd=1.5.5+dfsg2-2ubuntu0.1");
    expect(log).toContain("systemctl mask ssh.socket ssh.service");
    expect(log).toContain(`install-release 0.1.0 ${"a".repeat(64)}`);
    const order = log.split("\n").map((l) => l.split(" ")[0]);
    expect(order.indexOf("install-release")).toBeGreaterThan(order.indexOf("ensure-packages"));
  });
});

describe("check-no-ssh.sh", () => {
  const check = join(boot, "check-no-ssh.sh");
  it("fails on a :22 listener or an unmasked ssh.socket; passes when masked and quiet", async () => {
    const listening = stubDir("ss-22", { ss: "echo 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*'", systemctl: "echo enabled" });
    const r1 = await run("bash", [check], { PATH: `${listening}:${process.env.PATH}` });
    expect(r1.code).toBe(1);
    expect(r1.out).toContain("FAIL tcp/22 listener present");
    expect(r1.out).toContain("FAIL ssh.socket is enabled");
    const quiet = stubDir("ss-none", { ss: "exit 0", systemctl: "echo masked" });
    const r2 = await run("bash", [check], { PATH: `${quiet}:${process.env.PATH}` });
    expect(r2.out).toContain("PASS no tcp/22 listener");
    expect(r2.code).toBe(0);
  });
});

describe("cloud-init and install.sh wiring", () => {
  const webCi = readFileSync(join(repoRoot, "infra/modules/web-host/cloud-init.yaml.tftpl"), "utf8");
  const proxyCi = readFileSync(join(repoRoot, "infra/modules/egress-proxy/cloud-init.yaml.tftpl"), "utf8");
  const webMain = readFileSync(join(repoRoot, "infra/modules/web-host/main.tf"), "utf8");
  const install = readFileSync(join(repoRoot, "infra/host/install.sh"), "utf8");

  it("the API host no longer treats any HTTP answer from the proxy as ready", () => {
    expect(webCi).not.toMatch(/curl -s -o \/dev\/null[^\n]*-x/);
    expect(webCi).toMatch(/bootcmd:[\s\S]*shrincs-wait-egress", "--proxy", proxy_url\], egress_targets\)/);
    expect(webCi).toMatch(/runcmd:\n\s+- \[\/usr\/local\/sbin\/shrincs-first-boot, /);
    for (const t of ["proxy:http://ports.ubuntu.com/ubuntu-ports/dists/noble-updates/InRelease", "proxy:https://secretsmanager.${var.region}.amazonaws.com/", "direct:https://${aws_s3_bucket.artifacts.bucket}.s3.${var.region}.amazonaws.com/"]) expect(webMain).toContain(t);
    expect(webMain).toMatch(/user_data_base64 = base64gzip\(local\.user_data\)/);
    expect(webMain).toMatch(/ignore_changes = \[ami, user_data, user_data_base64\]/);
  });

  it("squid cannot answer with Ubuntu's default config: policy-rc.d blocks the package start until runcmd", () => {
    expect(proxyCi).toMatch(/bootcmd:[\s\S]*cloud-init-per, instance, shrincs-policy-rc[\s\S]*exit 101[\s\S]*policy-rc\.d/);
    const run = proxyCi.slice(proxyCi.indexOf("runcmd:"));
    expect(run.indexOf("rm, -f, /usr/sbin/policy-rc.d")).toBeGreaterThan(0);
    expect(run.indexOf("squid -k parse")).toBeLessThan(run.indexOf("systemctl restart squid"));
    expect(proxyCi).toMatch(/defer: true/);
  });

  it.each([["web-host", webCi], ["egress-proxy", proxyCi]])("%s masks ssh.socket and ssh.service at boot", (_n, ci) => {
    expect(ci).toMatch(/bootcmd:\n(?:#.*\n|\s+#.*\n)*\s+- \[sh, -c, "systemctl disable --now ssh\.socket ssh\.service; systemctl mask ssh\.socket ssh\.service; true"\]/);
    expect(ci).toContain("/usr/local/sbin/shrincs-check-no-ssh");
  });

  it("install.sh starts Litestream and the timers before the API, and a failed API start is not fatal", () => {
    const timers = install.indexOf("systemctl start shrincs-snapshot.timer shrincs-export.timer");
    const api = install.indexOf("systemctl restart shrincs-api.service");
    expect(timers).toBeGreaterThan(0);
    expect(api).toBeGreaterThan(timers);
    expect(install).toMatch(/systemctl restart shrincs-api\.service \|\| log /);
    expect(install).not.toMatch(/systemctl restart litestream\.service shrincs-api\.service/);
  });
});

describe("install.sh symlink handling", () => {
  const installSrc = readFileSync(join(repoRoot, "infra/host/install.sh"), "utf8");

  it("rejects symlinked data paths before install -d or chown and creates subdirs unprivileged", () => {
    const dataCheck = installSrc.indexOf('if [ -L "$DATA_DIR" ]; then die "$DATA_DIR must not be a symlink"; fi');
    const dataInstall = installSrc.indexOf('install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA_DIR"');
    const subInstall = installSrc.indexOf('runuser -u "$SVC_USER" -g "$SVC_USER" -- mkdir -p -m 0750 "$d"');
    expect(dataCheck).toBeGreaterThan(0);
    expect(dataInstall).toBeGreaterThan(dataCheck);
    expect(subInstall).toBeGreaterThan(dataInstall);
    const preData = installSrc.slice(dataCheck, dataInstall);
    expect(preData).toContain('[ -e "$DATA_DIR" ] && [ ! -d "$DATA_DIR" ]');
    const preSub = installSrc.slice(dataInstall, subInstall);
    expect(preSub).toContain('for d in "$DATA_DIR/export" "$DATA_DIR/tmp"; do');
    expect(preSub).toContain('if [ -L "$d" ]; then die "$d must not be a symlink"; fi');
    expect(preSub).toContain('[ -e "$d" ] && [ ! -d "$d" ]');
    expect(installSrc).not.toContain(
      'install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA_DIR" "$DATA_DIR/export" "$DATA_DIR/tmp"',
    );
    expect(installSrc).not.toContain(
      'install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$d"',
    );
  });

  it("rejects a symlinked DB_PATH before restore or chown, and chowns without following links", () => {
    const dbCheck = 'if [ -L "${CFG[DB_PATH]}" ]; then die "${CFG[DB_PATH]} must not be a symlink"; fi';
    const beforeRestore = installSrc.indexOf(
      'if [ ! -e "${CFG[DB_PATH]}" ] && [ "${SHRINCS_SKIP_RESTORE:-0}" != 1 ]; then',
    );
    const restore = installSrc.indexOf('"$DEST/bin/litestream" restore');
    const chown = installSrc.indexOf('chown -h "$SVC_USER":"$SVC_USER" "${CFG[DB_PATH]}"');
    expect(beforeRestore).toBeGreaterThan(0);
    expect(installSrc.indexOf(dbCheck)).toBeGreaterThan(0);
    expect(installSrc.indexOf(dbCheck)).toBeLessThan(beforeRestore);
    expect(restore).toBeGreaterThan(beforeRestore);
    expect(chown).toBeGreaterThan(restore);
    expect(installSrc.slice(restore, chown)).toContain(dbCheck);
    expect(installSrc).not.toMatch(/chown "\$SVC_USER":"\$SVC_USER" "\$\{CFG\[DB_PATH\]\}"/);
  });
});
