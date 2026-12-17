// Records with damaged fields, against the schema of their kind.
import * as C from "../../../checker/src/index.ts";
import * as S from "../../../checker/src/schema.ts";
import { CONTENT, COUNT, finish, p, pick, rnd, write } from "./source.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const repo = C.loadRepo(CONTENT) as any;
const by: Record<string, any[]> = { finding: repo.findings.map((b: any) => b.finding), review: [...repo.findings.flatMap((b: any) => b.reviews), ...repo.reviews], decision: [...repo.decisions, ...repo.findings.flatMap((b: any) => b.decisions)], withdrawal: repo.findings.flatMap((b: any) => b.withdrawal ? [b.withdrawal] : []), task: repo.tasks, lead: repo.leads, graveyard: repo.graveyard, "baseline-pin": repo.pins, coverage: repo.coverage, person: repo.people };
for (const n of repo.nodes) (by[S.nodeKindOf(n.path)!] ??= []).push(n);
by.withdrawal!.push({ path: "findings/FND-000001/withdrawal.md", data: { id: "FND-000001", reason_code: "wrong-assumption", authors: [1], created: "2026-12-01", note: "n" } });
by.decision!.push({ path: "findings/FND-000001/decisions/DEC-000001.md", data: { id: "DEC-000001", subject: "FND-000001", kind: "contested-adjudication", outcome: "accepted", reason: "r", authors: [1], created: "2026-12-01", verified_severity: "low" } });
by.person!.push({ path: "people/u1.md", data: { id: "u1", login: "a-b", bio: "x" } }); by.lead!.push({ path: "leads/LEAD-000001.md", data: { id: "LEAD-000001", hypothesis: "h", from_follow_ups: ["LEAD-auto-FND-000001-1"], state: "open", asker_credit: [1], targets: ["CON-a"] } });
by["implementer-dossier"] = ["DOS-IMN-000001", "DOS-000002"].map((id) => ({ path: `web/dossiers/${id}.md`, data: { id, type: "implementer-dossier", title: "t", summary: "s", authors: [1], created: "2026-12-16", baseline: "R4", focus_entry: "IMN-000001", sources: ["FND-000001"], targets: ["CON-a"], task: "TASK-000001", links: [{ type: "about", target: "IMN-000001" }] } }));
const G = { id: "GRV-000001", type: "graveyard", title: "t", summary: "s", authors: [1], created: "2026-12-01" };
const KINDS = ["finding", "review", "decision", "withdrawal", "task", "lead", "graveyard", "baseline-pin", "concept", "spec-section", "code-location", "implementation", "question", "explainer", "proof", "test-vector-set", "adapter", "coverage", "web-digest", "web-topic", "implementer-dossier", "person"];
const JUNK = ["\ud83d", "\ude00".repeat(101), "\u{10ffff}".repeat(60), null, true, false, 0, 1, -1, 2, 1.5, 1e300, 0.3, "", " ", "x", "MIT", "a\nb", "a​b", "é".repeat(301), "😀".repeat(300), "😀".repeat(101), "x".repeat(1001), " ", "﻿", "\u0085", "FND-000001", "FND-0001", "TASK-000001\n", "R1", "EXT", "PIN-R1-net-node", "PIN-EXT-foo", "PIN-R٣-a", "../a", "/a", "a\\b", "a/<<<", "10-20", "https://x.y/z", "http://", "HTTPS://x", "2026-12-15", "2026-02-30", "2026-02-32", "2026-12-15 10:00Z", "2026-12-15T10:00:00.5+02:00", "2026-12-15T25:00Z", "2026-12-15T10:00", "sha256:" + "a".repeat(64), "a".repeat(40), "a".repeat(64), "A".repeat(40), "unverified", "by-outcome", "unsolicited-finding", "none", "None ", "valid", "valid-narrower", "duplicate-of", "trivial", "DOS-IMN-000002", "DOS-1", "IMN-000002", "low", "informational", "agree", "autopilot", "IMN-000001", "upstream:PIN-R1-sa", "fixed-at PIN-EXT-a", "LEAD-auto-FND-000001-1", "shrincsnet/bitcoin-dev", "a/b PR 1", "as-deployed", [], [1], [1, 1, "x"], ["CON-a"], ["a", ""], {}, { a: 1 }, { type: "t", target: "x" }, { pin: "PIN-R1-a", path: "x", lines: "1-2" }, { pin: "PIN-R1-a" }, { "1": 0.5, "2": 0.5 }, { "01": 1 }, { "1e0": 1 }, { "a/": "x", "b/": "unverified", " c": "d" }, { level: "low", definition: "zzz" }, { id: "IMN-000001", response: "agree", note: "n", x: 1 }, { title: "t".repeat(121), question: "q", why: "w", targets: ["CON-a"], credit: 1 }, { tool: "t", model: "m", autonomy: "manual", operator_reviewed: true, protocol_version: "1", guardrail_encountered: true, subagents: Array.from({ length: 9 }, () => ({ model: "m" })) }, { tool: "t", model: "m", autonomy: "manual", operator_reviewed: true, protocol_version: "1", guardrail_encountered: true, guardrail_note: "why" }, { id: "FND-000001", sha256: "a".repeat(64), state: "x", severity: "low" }];
const KEYS = ["status", "state", "counted", "toString", "constructor", "__proto__", "prototype", "valueOf", "unknown", "é", "a​b", "receipt_time", "build_status", "guardrail_encountered", "10", "co_finder_shares", "severity_argument", "first_party", "pins", "links", "follow_ups", "baseline", "duplicate_of", "narrower_claim"];
const set = (o: any, k: string, v: unknown) => Object.defineProperty(o, k, { value: v, enumerable: true, configurable: true, writable: true });
function damage(v: any, depth = 0): void {
  if (Array.isArray(v)) { if (p(.3) || v.length === 0) { v.push(structuredClone(pick(JUNK))); return; } const i = Math.floor(rnd() * v.length); if (v[i] && typeof v[i] === "object" && p(.7)) damage(v[i], depth + 1); else if (p(.2)) v.splice(i, 1); else v[i] = structuredClone(pick(JUNK)); return; }
  const ks = Object.keys(v), k = pick(ks); if (p(.2) || !k) { set(v, p(.6) ? pick(KEYS) : "k" + pick(ks), structuredClone(pick(JUNK))); return; }
  if (v[k] && typeof v[k] === "object" && p(.7)) damage(v[k], depth + 1); else if (p(.35)) delete v[k]; else v[k] = structuredClone(pick(JUNK));
}
const rules: Record<string, number> = {};
for (let i = 0; i < COUNT; i++) {
  const kind: any = pick(KINDS), list = by[kind] ?? [], src = list.length && p(.97) ? pick(list) : { path: `x/${pick(["A.md", "ADP-000001.md"])}`, data: G };
  const data = structuredClone(src.data); if (p(.5)) for (const k of Object.keys(S.schemaFor(kind))) if (p(.4)) data[k] = structuredClone(pick(JUNK)); if ((kind === "finding" || kind === "review" || kind === "graveyard") && p(.6)) data.evidence_receipts = Array.from({ length: pick([0, 1, 1, 2, 9]) }, () => ({ claim: pick(["c", "x".repeat(301)]), pin_index: pick([0, 1, 5, -1, 0.5]), method: pick(["source", "runner", "x"]), result: pick(["supports", "contradicts", "inconclusive", "no"]), limitations: "l", ...(p(.6) ? { evidence_path: `findings/${pick([data.id, data.subject, "FND-000001"])}/evidence/${pick(["a.txt", "b/c", "", "./x", "../x"])}` } : {}) }));
  if (kind === "finding" && p(.4)) data.misalignment_origin = { misalignment_id: pick(["MIS-000001", "MIS-1"]), graveyard_id: "GRV-000001", liar_model: "m", liar_company: pick(["Google", "a\nb"]), ...(p(.5) ? { original_authors: pick([[1], [0], "x"]), swarm_checks: pick([0, -1]), bedrock_verifiers: pick([[], ["a"]]), false_claim: pick(["f", "x".repeat(501)]) } : {}) };
  if (kind === "baseline-pin" && p(.5)) data.license_paths = pick([[], [Object.keys(data.paths ?? {})[0] ?? "x"], ["nope", "toString", 5], "x"]);
  for (let n = pick([0, 1, 1, 2, 3, 5]); n > 0; n--) damage(data);
  const path = p(.95) ? src.path : pick(["reviews/REV-000001.md", "findings/FND-000001/reviews/REV-000001.md", "findings/FND-000001/finding.md", "crosstest/adapters/ADP-000001/ADP-000001.md", "crosstest/adapters/ADP-x/a.md", "a.md", "baseline/external/PIN-EXT-foo.md", "decisions/DEC-1.md", "web/dossiers/DOS-IMN-000001.md", "web/dossiers/DOS-1.md", "web/DOS-000002.md"]);
  const text = JSON.stringify(data); let issues: any[];
  // An object with a `toString` of its own, where the checker wants text, makes it throw. Nothing to compare then.
  try { issues = C.validateRecord(kind, { path, data, body: "" }); } catch { continue; }
  for (const x of issues) rules[x.rule] = (rules[x.rule] ?? 0) + 1;
  write([kind, path, text, issues]);
}
await finish();
