// infra/host: systemd units carry the required hardening and no secrets; timers fire every 15 minutes; the
// Litestream template syncs every 60 s to backups/web-wal; the api.env contract is documented and consistent.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnvFile, parseSecretArns, REQUIRED_SECRETS } from "../../infra/host/src/envfile.ts";
import { backupJobsWaitSeconds } from "../release/host-probes.ts";

const hostDir = resolve(import.meta.dirname, "../../infra/host");
const unitDir = join(hostDir, "systemd");

type Unit = Record<string, Record<string, string[]>>;
function parseUnit(text: string): Unit {
  const out: Unit = {};
  let sec = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const m = /^\[(\w+)\]$/.exec(line);
    if (m) {
      sec = m[1] as string;
      out[sec] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 1 || !sec) throw new Error(`bad unit line: ${line}`);
    const k = line.slice(0, eq);
    ((out[sec] as Record<string, string[]>)[k] ??= []).push(line.slice(eq + 1));
  }
  return out;
}

const units = Object.fromEntries(readdirSync(unitDir).sort().map((n) => [n, { text: readFileSync(join(unitDir, n), "utf8"), unit: parseUnit(readFileSync(join(unitDir, n), "utf8")) }]));
const services = Object.keys(units).filter((n) => n.endsWith(".service"));

const HARDENING: Record<string, string> = {
  NoNewPrivileges: "yes", ProtectSystem: "strict", ProtectHome: "yes", PrivateTmp: "yes", PrivateDevices: "yes", ReadWritePaths: "/var/lib/shrincs",
  CapabilityBoundingSet: "", RestrictSUIDSGID: "yes", LockPersonality: "yes", ProtectKernelTunables: "yes", ProtectKernelModules: "yes", ProtectControlGroups: "yes",
  SystemCallArchitectures: "native", User: "shrincs",
};

describe("systemd units", () => {
  it("has the expected set", () => {
    expect(Object.keys(units)).toEqual(["litestream.service", "shrincs-api.service", "shrincs-export.service", "shrincs-export.timer", "shrincs-snapshot.service", "shrincs-snapshot.timer"]);
  });

  it.each(services)("%s is hardened and only writes the data dir", (name) => {
    const s = units[name]!.unit.Service!;
    for (const [k, v] of Object.entries(HARDENING)) expect(s[k], `${name} ${k}`).toEqual([v]);
    expect(s.MemoryMax?.[0]).toMatch(/^\d+[MG]$/);
    expect(s.EnvironmentFile).toContain("/etc/shrincs/api.env");
    for (const e of s.ExecStart ?? []) expect(e).toMatch(/^(\/usr\/bin\/env LAMBDA_BASE=https:\/\/lambda\.\$\{AWS_REGION\}\.amazonaws\.com )?\/opt\/shrincs\/current\/bin\/(bun \/opt\/shrincs\/current\/app\/hostctl\.js|shrincs-api$|litestream-writer replicate )/);
  });

  it("long-running services restart; the API fetches secrets into tmpfs before start", () => {
    for (const n of ["shrincs-api.service", "litestream.service"]) expect(units[n]!.unit.Service!.Restart).toEqual(["always"]);
    const api = units["shrincs-api.service"]!.unit.Service!;
    expect(api.ExecStartPre).toEqual(["/opt/shrincs/current/bin/bun /opt/shrincs/current/app/hostctl.js fetch-secrets --out /run/shrincs/api-secrets.env"]);
    expect(api.EnvironmentFile).toEqual(["/etc/shrincs/api.env", "-/run/shrincs/api-secrets.env"]);
    expect(api.RuntimeDirectory).toEqual(["shrincs"]);
    expect(api.RuntimeDirectoryMode).toEqual(["0700"]);
    expect(api.Environment).toContain("HOST=0.0.0.0");
    expect(api.Environment).toContain("API_PORT=8080");
  });

  it("names every service that the API calls, and the API has no other way to reach one", () => {
    const api = units["shrincs-api.service"]!.unit.Service!;
    const set = Object.fromEntries(api.Environment!.map((e) => e.split(/=(.*)/s)));
    expect(set).toMatchObject({
      ALLOW_REAL_CLIENTS: "1", GITHUB_WEB_BASE: "https://github.com", GITHUB_API_BASE: "https://api.github.com", GITHUB_DOWNLOAD_BASE: "https://codeload.github.com", AWS_METADATA_BASE: "http://169.254.169.254",
    });
    expect(api.UnsetEnvironment).toEqual(["FIXED_NOW"]);
    const read = [...readFileSync(join(hostDir, "../../rust-api/src/api_config.rs"), "utf8").matchAll(/base\("([A-Z_]+)"/g)].map((m) => m[1]!);
    expect([...new Set(read)].sort()).toEqual(["AWS_METADATA_BASE", "GITHUB_API_BASE", "GITHUB_DOWNLOAD_BASE", "GITHUB_WEB_BASE", "LAMBDA_BASE"]);
    expect(api.ExecStart![0]).toContain("LAMBDA_BASE=");
  });

  it("the host's commands are the ones that install.sh installs", () => {
    const install = readFileSync(join(hostDir, "install.sh"), "utf8");
    for (const command of ["shrincs-admin", "shrincs-release"]) {
      expect(install).toContain(`"$DEST/host/${command}.sh" "$SBIN_DIR/${command}`);
      expect(spawnSync("bash", ["-n", join(hostDir, `${command}.sh`)]).status).toBe(0);
    }
    expect(readFileSync(join(hostDir, "shrincs-admin.sh"), "utf8")).toContain('"$PREFIX/current/bin/shrincs-api" ctl "$@"');
    // Refused before anything is touched.
    expect(install.indexOf("has no bin/shrincs-api")).toBeLessThan(install.indexOf("useradd"));
    expect(install.indexOf("ctl check")).toBeLessThan(install.indexOf('mv -Tf "$PREFIX/current.tmp"'));
  });

  it.each(Object.keys(units))("%s contains no secrets", (name) => {
    const t = units[name]!.text;
    for (const s of [...REQUIRED_SECRETS, "GITHUB_APP_READ_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID"]) expect(t).not.toMatch(new RegExp(`${s}=`));
    expect(t).not.toMatch(/AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY/);
  });

  it("Litestream uses the regional S3 endpoint (never the proxy); install waits long enough on first boot", () => {
    expect(units["litestream.service"]!.unit.Service!.Environment).toContain("AWS_S3_US_EAST_1_REGIONAL_ENDPOINT=regional");
    const install = readFileSync(join(hostDir, "install.sh"), "utf8");
    expect(install).toMatch(/env -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy\s*\\\s*\n\s*AWS_REGION="\$\{CFG\[AWS_REGION\]\}" AWS_S3_US_EAST_1_REGIONAL_ENDPOINT=regional NO_PROXY=/);
    expect(install).toMatch(/HEALTHZ_TIMEOUT="\$\{SHRINCS_HEALTHZ_TIMEOUT:-.* echo 120 \|\| echo 300\)\}"/);
    const api = units["shrincs-api.service"]!.unit;
    expect(Number(api.Service!.TimeoutStartSec?.[0])).toBeGreaterThanOrEqual(240);
    expect(api.Unit!.StartLimitIntervalSec).toEqual(["0"]);
  });

  it("timers run every 15 minutes, have headroom for 1G+ databases, and clean up snapshot temp files on failure", () => {
    for (const n of ["shrincs-snapshot.timer", "shrincs-export.timer"]) {
      const t = units[n]!.unit.Timer!;
      expect(t.OnCalendar?.[0]).toMatch(/^\*:\d{2}\/15$/);
      expect(t.Persistent).toEqual(["yes"]);
      expect(t.Unit).toEqual([n.replace(".timer", ".service")]);
    }
    expect(units["shrincs-snapshot.service"]!.unit.Service!.MemoryMax).toEqual(["12G"]);
    // 900 s killed most snapshots on 2026-12-24 (38 of 96 uploaded; a healthy run took 13.9 min). The release readiness wait
    // must outlast a run that is allowed to finish.
    const snapshotTimeout = Number(units["shrincs-snapshot.service"]!.unit.Service!.TimeoutStartSec?.[0]);
    expect(snapshotTimeout).toBe(2400);
    expect(backupJobsWaitSeconds).toBeGreaterThan(snapshotTimeout);
    expect(units["shrincs-export.service"]!.unit.Service!.MemoryMax).toEqual(["8G"]);
    expect(units["shrincs-export.service"]!.unit.Service!.TimeoutStartSec).toEqual(["600"]);
    expect(units["shrincs-snapshot.service"]!.unit.Service!.ExecStopPost).toEqual([
      '-/usr/bin/find /var/lib/shrincs/tmp -maxdepth 1 -type f -name "snapshot-*.sqlite*" -delete',
    ]);
  });

  it("snapshot and export services yield CPU and disk I/O to the API and Litestream", () => {
    for (const n of ["shrincs-snapshot.service", "shrincs-export.service"]) {
      const s = units[n]!.unit.Service!;
      expect(s.Nice, n).toEqual(["19"]);
      expect(s.IOSchedulingClass, n).toEqual(["idle"]);
      expect(s.IOSchedulingPriority, n).toEqual(["7"]);
      expect(s.CPUWeight, n).toEqual(["10"]);
      expect(s.IOWeight, n).toEqual(["10"]);
    }
  });
});

describe("litestream template and api.env contract", () => {
  it("syncs every 60 s to backups/web-wal with placeholders install.sh fills", () => {
    const t = readFileSync(join(hostDir, "litestream.yml.tmpl"), "utf8");
    expect(t).toMatch(/sync-interval: 60s/);
    expect(t).toMatch(/path: backups\/web-wal/);
    for (const p of ["@DB_PATH@", "@BACKUP_BUCKET@", "@AWS_REGION@"]) expect(t).toContain(p);
  });

  it("api.env.sample has every required key, no secret values, and each key is documented", () => {
    const env = parseEnvFile(readFileSync(join(hostDir, "api.env.sample"), "utf8"));
    const readme = readFileSync(join(hostDir, "README.md"), "utf8");
    const install = readFileSync(join(hostDir, "install.sh"), "utf8");
    const required = ["API_PORT", "SITE_ORIGIN", "CONTENT_REPO", "PLATFORM_REPO", "AWS_REGION", "HTTPS_PROXY", "NO_PROXY", "BACKUP_BUCKET", "SITE_BUCKET", "SECRET_ARNS", "DB_PATH", "GITHUB_CLIENT_ID"];
    for (const k of required) {
      expect(env[k], k).toBeTruthy();
      expect(readme).toContain(`\`${k}\``);
      expect(install).toContain(k);
    }
    for (const k of Object.keys(env)) expect(readme).toContain(`\`${k}\``);
    for (const s of REQUIRED_SECRETS) expect(env[s]).toBeUndefined();
    expect(parseSecretArns(env.SECRET_ARNS).map(([n]) => n)).toEqual(expect.arrayContaining([...REQUIRED_SECRETS]));
    expect(env.CONTENT_REPO).toBe("shrincsnet/shrincs.review");
    expect(env.NO_PROXY?.split(",")).toEqual(expect.arrayContaining(["169.254.169.254", ".s3.us-east-1.amazonaws.com"]));
  });
});
