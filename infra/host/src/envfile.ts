// Parsing api.env and writing the tmpfs secrets EnvironmentFile. Pure functions (tested in scripts/test).

export const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Secret values are tokens/keys: restrict the charset so no quoting or escaping is ever needed in the env file. */
export const SECRET_VALUE_RE = /^[A-Za-z0-9+/=._~:@-]{1,4096}$/;
const ARN_RE = /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/;

/** Parse a simple KEY=VALUE file (systemd EnvironmentFile subset: no quotes, `#` comments, blank lines). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) throw new Error(`api.env line ${i + 1}: expected KEY=VALUE`);
    const k = line.slice(0, eq).trim();
    if (!ENV_NAME_RE.test(k)) throw new Error(`api.env line ${i + 1}: bad key ${k}`);
    out[k] = line.slice(eq + 1).trim();
  }
  return out;
}

/** SECRET_ARNS="NAME=arn,NAME=arn" → [[NAME, arn], ...]. */
export function parseSecretArns(v: string | undefined): [string, string][] {
  if (!v || !v.trim()) throw new Error("SECRET_ARNS is empty");
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const part of v.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    const name = part.slice(0, eq);
    const arn = part.slice(eq + 1);
    if (eq < 1 || !ENV_NAME_RE.test(name)) throw new Error(`SECRET_ARNS: bad entry ${part}`);
    if (!ARN_RE.test(arn)) throw new Error(`SECRET_ARNS: ${name} is not a Secrets Manager ARN`);
    if (seen.has(name)) throw new Error(`SECRET_ARNS: duplicate ${name}`);
    seen.add(name);
    out.push([name, arn]);
  }
  return out;
}

/** Required API secrets (api/src/api-config.ts `requiredSecret`). GITHUB_APP_READ_TOKEN is optional. */
export const REQUIRED_SECRETS = ["GITHUB_CLIENT_SECRET", "INTERNAL_HMAC_KEY", "ADDRESS_HASH_KEY", "BOT_REQUEST_KEY"] as const;

export function renderSecretsEnv(values: [string, string][]): string {
  const lines = ["# Generated at service start by hostctl fetch-secrets. tmpfs only; never copy to disk."];
  for (const [k, v] of values) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`bad secret name ${k}`);
    if (!SECRET_VALUE_RE.test(v)) throw new Error(`secret ${k}: value has characters outside [A-Za-z0-9+/=._~:@-] or is empty/too long`);
    lines.push(`${k}=${v}`);
  }
  return `${lines.join("\n")}\n`;
}
