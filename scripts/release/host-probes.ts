import { requireRelease, type ReleaseHost } from "./release-bundle.ts";

/** Retry one timeout or empty reply while a cold audit fills its checkpoint. */
export const apiAuditProbe = `
curl -fsS --max-time 5 http://127.0.0.1:8080/healthz >/dev/null
audit_url=http://127.0.0.1:8080/api/v1/audit/verify
audit=$(curl -fsS --max-time 60 "$audit_url") || {
  case "$?" in 28|52) sleep 5 ;; *) exit 1 ;; esac
  audit=$(curl -fsS --max-time 60 "$audit_url")
}
printf '%s' "$audit" | ./bin/bun --no-env-file -e 'if (JSON.parse(await Bun.stdin.text()).ok !== true) process.exit(1)'
test "$(systemctl show -p MainPID --value shrincs-api)" = "$pid"
`;

/** Authenticate installed files against the archive, returning just the configuration checksum. */
export function hostProbe(host: ReleaseHost, version: string, sums: string): string {
  requireRelease(/^[a-f0-9]{10,40}$/.test(version) && /^[a-f0-9]{64}$/.test(sums), "Invalid host probe inputs");
  const api = host === "api-host";
  const prefix = api ? "/opt/shrincs" : "/opt/shrincs-train";
  const service = api ? "shrincs-api" : "shrincs-merge-train";
  const probe = `
cd ${prefix}/current
test "$(pwd -P)" = "${prefix}/releases/${version}"
echo '${sums}  SHA256SUMS' | sha256sum -c --quiet -
grep -E '  (bin/|app/|host/|release.json$)' SHA256SUMS | sha256sum --strict --quiet -c -
systemctl is-active --quiet ${service}
pid=$(systemctl show -p MainPID --value ${service})
test "$(readlink /proc/$pid/exe)" = "$(pwd -P)/bin/${api ? "shrincs-api" : "bun"}"
`;
  if (api) return probe + `
for unit in litestream shrincs-snapshot.timer shrincs-export.timer; do systemctl is-active --quiet "$unit"; done
if grep -q '  bin/litestream-writer$' SHA256SUMS; then
  writer=$(systemctl show -p MainPID --value litestream)
  cmp -s bin/litestream-writer "/proc/$writer/exe"
  test "$(systemctl show -p MainPID --value litestream)" = "$writer"
fi
${apiAuditProbe}
sha256sum /etc/shrincs/api.env
`;
  return probe + `
systemctl is-active --quiet shrincs-train-checker
checker=$(systemctl show -p MainPID --value shrincs-train-checker)
test "$(readlink /proc/$checker/exe)" = "$(pwd -P)/bin/bun"
grep -qx TRAIN_MODE=live /etc/shrincs/train.env
grep -qx HYGIENE_FUNCTION_NAME=shrincs-review-train-verdict /etc/shrincs/train.env
grep -zqx HYGIENE_FUNCTION_NAME=shrincs-review-train-verdict /proc/$pid/environ
sha256sum /etc/shrincs/train.env
`;
}

/**
 * Bound scheduled snapshot/export contention to 42 minutes per readiness check: just over shrincs-snapshot.service's
 * TimeoutStartSec=2400, so a slow but healthy snapshot (13.9 min on 2026-12-25) never fails a release.
 */
export const backupJobsWaitSeconds = 2520;
export const backupJobsProbe = `
for unit in shrincs-snapshot.timer shrincs-export.timer litestream; do systemctl is-active --quiet "$unit"; done
for n in $(seq 0 ${backupJobsWaitSeconds / 5}); do
  busy=0
  for unit in shrincs-snapshot shrincs-export; do
    test "$(systemctl show -p LoadState --value "$unit")" = loaded
    case "$(systemctl show -p ActiveState --value "$unit")" in
      inactive) ;;
      failed) test "$unit" = shrincs-export || exit 1 ;;
      activating|active|deactivating) busy=1 ;;
      *) exit 1 ;;
    esac
  done
  if [ "$busy" = 0 ]; then break; fi
  test "$n" -lt ${backupJobsWaitSeconds / 5}
  sleep 5
done
test "$(systemctl show -p Result --value shrincs-snapshot)" = success
echo "$n"
`;
