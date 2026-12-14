// Content lint (REQ-576): flags, never rejects. Control characters in front matter are rejected by the schema.
import { FORBIDDEN_CHARS } from "./frontmatter.ts";
import { flag, type Issue } from "./issues.ts";
import type { Policy } from "./policy.ts";

type ContentLintPolicy = Policy["contentLint"];

/** Policy patterns are written with a leading `(?i)`; JS has no inline flag syntax, so translate it. */
export function compilePattern(p: string): RegExp {
  return p.startsWith("(?i)") ? new RegExp(p.slice(4), "i") : new RegExp(p);
}

interface CompiledPolicy {
  imperative: RegExp[];
  anyImperative: RegExp | null;
  blob: RegExp;
  allowed: Set<string>;
}

const compiled = new WeakMap<ContentLintPolicy, CompiledPolicy>();
function compiledPolicy(policy: ContentLintPolicy): CompiledPolicy {
  let res = compiled.get(policy);
  if (!res) {
    const imperative = policy.imperative_patterns.map(compilePattern);
    // Sound superset pre-filter: if no pattern matches anywhere in the whole text (multiline), no line can match.
    const anyImperative =
      imperative.length > 0 ? new RegExp(imperative.map((r) => `(?:${r.source})`).join("|"), "im") : null;
    res = {
      imperative,
      anyImperative,
      blob: new RegExp(`[A-Za-z0-9+/=_-]{${policy.max_encoded_blob_chars},}`),
      allowed: new Set(policy.allowed_hosts.map((h) => h.toLowerCase())),
    };
    compiled.set(policy, res);
  }
  return res;
}

// A full-length mainnet segwit v0/v1/v2 address (bech32 charset, at least 38 data characters). `bc1z...` placeholders
// and testnet/signet `tb1...` or regtest `bcrt1...` addresses do not match.
const MAINNET_ADDRESS = /\bbc1[pqz][02-9ac-hj-np-z]{38,}\b/i;
// The `secrets` object returned by the shrincsnet MCP `wallet_create` tool, as JSON or YAML flow mapping.
const MCP_SECRETS = /["']?\bsecrets["']?\s*:\s*\{/;

const URL_RE =/\bhttps?:\/\/([^\s/?#)>\]"'`<]+)/gi;

export function hostOf(authority: string): string {
  return authority.replace(/^[^@]*@/, "").replace(/:\d+$/, "").replace(/\.$/, "").toLowerCase();
}

/** Lint free text (a record body or any user-written field). Returns `flag` issues only. */
export function lintContent(text: string, path: string, policy: ContentLintPolicy): Issue[] {
  const out: Issue[] = [];
  const { imperative, anyImperative, blob, allowed } = compiledPolicy(policy);
  const checkImp = anyImperative !== null && anyImperative.test(text);
  const checkCtrl = FORBIDDEN_CHARS.test(text);
  if (checkImp || checkCtrl) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      if (checkImp) {
        for (const re of imperative) {
          if (re.test(ln)) {
            out.push(flag(path, "content.imperative", `line ${i + 1}: text appears to address agents with instructions`));
            break;
          }
        }
      }
      if (checkCtrl && FORBIDDEN_CHARS.test(ln)) out.push(flag(path, "content.invisible-char", `line ${i + 1}: invisible or bidirectional control characters`));
    }
  }
  if (blob.test(text)) out.push(flag(path, "content.encoded-blob", `encoded blob longer than ${policy.max_encoded_blob_chars} characters`));
  if (text.includes("<!--")) out.push(flag(path, "content.html-comment", "hidden HTML comment"));
  // Testing rules (AGENTS.md Hard rules, owner decision 2026-12-11): signet/regtest only, no committed wallet secrets.
  if (MAINNET_ADDRESS.test(text)) out.push(flag(path, "content.mainnet-address", "looks like a mainnet bech32 address (bc1q/bc1p/bc1z); testing uses only the SHRINCSNET signet or regtest"));
  if (MCP_SECRETS.test(text)) out.push(flag(path, "content.wallet-secrets", "looks like a wallet `secrets` object; MCP wallet secrets are test-only and never committed"));
  if (text.includes("://")) {
    const offList = new Set<string>();
    for (const m of text.matchAll(URL_RE)) {
      const host = hostOf(m[1] ?? "");
      if (!allowed.has(host)) offList.add(host);
    }
    for (const host of offList) out.push(flag(path, "content.host", `link to host not on the allow-list: ${host}`));
  }
  return out;
}
