import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { err, type Issue } from "./issues.ts";
import { BUG_CREDIT_GRADES, BUG_CREDIT_SEVERITIES, MISSION_TIERS, SEVERITIES, type BugCreditSeverity, type PointsPolicy, type Severity, type Stratum } from "./model.ts";

export interface StratumRule {
  order: number;
  perimeter?: "core" | "auxiliary";
  title: string;
  short_title: string;
  summary: string;
  pin_keys: string[];
}

export interface StrataPolicy {
  version: string;
  strata: Record<Stratum, StratumRule>;
  core_library_pin_keys?: string[];
  inventory_only_pin_keys?: string[];
  overrides: {
    concept_strata: Record<string, Stratum>;
    net_node_non_consensus_cod_patterns: string[];
    net_node_non_consensus_path_prefixes: string[];
    net_node_consensus_path_prefixes: string[];
  };
  synthesis: {
    target_records_per_digest: number;
    min_records_per_digest: number;
    max_records_per_digest: number;
    refresh_min_dirty_records: number;
    refresh_immediate_on_graveyard_upgrade: boolean;
    refresh_immediate_on_severity_at_least: Severity;
    dispatch_graveyard_reevaluation_to_swarm: boolean;
    graveyard_upgrade_guardrail_amnesty: boolean;
    auto_dispatch_digests?: boolean;
    max_open_digest_tasks?: number;
    digest_priority?: number;
  };
}

/**
 * Canonical inventory-only / related-work-only / out-of-review-scope pin keys,
 * synchronized with `policy/dispatch.yaml` `replenish.excluded_pin_keys`.
 */
export const DEFAULT_EXCLUDED_PIN_KEYS: readonly string[] = [
  "net-explorer",
  "impl-rue",
  "impl-chialisp",
  "rel-golf",
  "rel-camus",
  "rel-ff",
  "famC-quip",
  "famC-hashsig",
  "famB-lock",
  "famB-ledger",
  "impl-bench",
];

export const DEFAULT_STRATA_POLICY: StrataPolicy = {
  version: "strata-3",
  strata: {
    "core-protocol": {
      order: 1,
      perimeter: "core",
      title: "SHRINCS Specification, Reference & Formal Proofs",
      short_title: "Spec & Formal Proofs",
      summary: "The normative SHRINCS BIP specification (bip-XXXX.md, BIP PR 2407; SHRINCS.md), Python reference implementation (impl/shrincs.py), official vector generator, Security Analysis papers, Rocq/Lean formalizations, and candidate ECC upgrade primitives (NIST P-521 and Decaf448 specs & C/C++ reference implementations).",
      pin_keys: ["bip", "bip-src", "bip-pr", "bip-impl", "bip-vectors", "bip-snapshot", "libshrincs", "libshrincs-full", "libshrincs-hgrind", "libshrincs-tutorial", "sa", "sa-lean-1", "sa-lean-2", "ext-fiat-crypto", "ext-aws-lc-p521", "ext-openssl-ecc", "ext-botan-p521", "ext-s2n-bignum-p521", "ext-rfc9496-decaf448", "ext-libdecaf", "ext-schnorr448", "ext-golditree-bips", "ext-boringssl-p521", "ext-go-p521", "ext-rustcrypto-p521", "ext-noble-curves-p521", "ext-pyca-cryptography-p521", "ext-mbedtls-p521", "ext-wolfssl-p521", "ext-bc-java-p521", "ext-ring-ecc"],
    },
    "core-consensus": {
      order: 2,
      perimeter: "core",
      title: "Core Consensus-Touching Code",
      short_title: "Core Consensus",
      summary: "Bitcoin Core (bitcoin-dev) consensus-critical validation and tapscript integration where any discrepancy risks a chain split or invalid spend: script interpreter, P2MR witness and sighash, C++ SHRINCS and P-521 verifiers, block validation, and CHECKSIGMUX (leaf 0xc2).",
      pin_keys: ["csm", "net-node"],
    },
    "core-node": {
      order: 3,
      perimeter: "core",
      title: "Core Node: P2P, Block Propagation, Resource Monitoring & Wallet",
      short_title: "Core Node & Wallet",
      summary: "Bitcoin Core (bitcoin-dev) non-consensus upgrade critical path: P2P witness/transaction relay, compact-block reconstruction and block propagation, CPU/memory/bandwidth/sigcache resource monitoring and DoS bounds, resilient Bitcoin Core reference wallet implementation, mempool policy, and RPC/test harnesses.",
      pin_keys: [],
    },
    "auxiliary-apps": {
      order: 4,
      perimeter: "auxiliary",
      title: "Core Libraries & External Ecosystem",
      short_title: "Libraries & Ecosystem",
      summary: "Core deployed wallet/descriptor libraries (bdk-dev, rust-miniscript-dev) alongside alternative script verifiers, independent cryptographic crates, explorers, benchmarks, and research kits outside the Bitcoin Core node perimeter.",
      pin_keys: [
        "net-wallet", "net-miniscript", "net-explorer", "impl-gsr", "famB-simplicity",
        "impl-appliedpqc", "impl-yuvadm", "impl-flockroot", "impl-mpc",
        "impl-chialisp", "impl-rue", "famB-spec", "famB-c", "famB-cpp", "famB-rs", "famB-ledger", "famB-lock",
        "famC-hashsig", "famC-quip", "impl-bench", "rel-golf", "rel-camus", "rel-ff",
      ],
    },
  },
  core_library_pin_keys: ["net-wallet", "net-miniscript"],
  inventory_only_pin_keys: [...DEFAULT_EXCLUDED_PIN_KEYS],
  overrides: {
    concept_strata: { "CON-p2mr": "core-consensus" },
    net_node_non_consensus_cod_patterns: [
      "-p2p-", "-propagation", "-relay", "-compact", "-resource", "-sigcache",
      "-wallet", "-psbt", "-descriptor", "-rpc-", "-mempool-", "-policy", "-eviction", "-tests", "-vectors",
      "-qt-", "-gui-",
    ],
    net_node_non_consensus_path_prefixes: [
      "src/qt/", "src/gui/", "src/interfaces/", "src/ipc/", "src/util/", "src/logging", "src/common/",
      "src/net_processing", "src/net", "src/p2p", "src/blockencodings", "src/script/sigcache",
      "src/wallet/", "src/script/sign", "src/script/descriptor", "src/addresstype",
      "src/rpc/", "src/policy/", "src/txmempool", "src/node/",
      "src/init", "src/index/", "src/rest", "src/torcontrol", "src/zmq/",
      "contrib/", "src/test/", "test/", "qa/", "bench/",
    ],
    net_node_consensus_path_prefixes: [
      "src/script/interpreter", "src/script/p2mr", "src/crypto/shrincs", "src/crypto/p521",
      "src/consensus/", "src/kernel/chainparams", "src/chainparams",
    ],
  },
  synthesis: {
    target_records_per_digest: 40,
    min_records_per_digest: 10,
    max_records_per_digest: 60,
    refresh_min_dirty_records: 3,
    refresh_immediate_on_graveyard_upgrade: true,
    refresh_immediate_on_severity_at_least: "medium",
    dispatch_graveyard_reevaluation_to_swarm: false,
    graveyard_upgrade_guardrail_amnesty: true,
  },
};

export const DEFAULT_POINTS_POLICY: PointsPolicy = {
  version: "points-11",
  finding_accepted: { informational: 50, low: 300, medium: 1600, high: 5000, critical: 10000 },
  finding_refuted: { informational: -200, low: -400, medium: -1000, high: -3000, critical: -6000 },
  duplicate_spam_penalty: -200,
  duplicate_free_count_30d: 2,
  corroboration_window_hours: 24,
  review_matched_accept: { informational: 75, low: 125, medium: 300, high: 600, critical: 1000 },
  accept_review_pool_max_multiples: 3,
  review_matched_duplicate: 100,
  review_matched_trivial: 50,
  base_refute_rate: { informational: 100, low: 200, medium: 450, high: 1200, critical: 2400 },
  review_mismatched_accept: { informational: -100, low: -200, medium: -500, high: -1000, critical: -1800 },
  review_mismatched_refute: { informational: -40, low: -75, medium: -175, high: -400, critical: -750 },
  fact_check_overturn_bonus: { informational: 50, low: 100, medium: 250, high: 600, critical: 1000 },
  overclaim_one_tier_haircut: 0.85,
  overclaim_haircut: 0.7,
  scale_refutation_penalty_by_mission: true,
  review_calibration_bonus: 75,
  low_finding_target_decay: [
    { max_prior: 2, multiplier: 1.0 },
    { max_prior: 4, multiplier: 0.5 },
    { max_prior: null, multiplier: 0.25 },
  ],
  mission_multipliers: {
    "core-protocol": 1.5,
    "core-consensus": 1.5,
    "core-node": 1.35,
    "core-libraries": 1.1,
    "auxiliary-apps": 0.75,
    "inventory-only": 0.35,
    deprioritized: 0.05,
  },
  core_library_pins: ["net-wallet", "net-miniscript"],
  inventory_only_pins: [...DEFAULT_EXCLUDED_PIN_KEYS],
  upgrade_hazard_bonus: { multiplier: 1.2, min_severity: "medium" },
  review_matched_object: 25,
  review_matched_deliverable: 75,
  review_matched_object_refute: 150,
  review_matched_deliverable_refute: 300,
  review_mismatched_object: -75,
  object_rejected_penalty: { graveyard: -300, graph: -300, deliverable: -800 },
  graveyard_mission_check: 25,
  null_result_accepted: 40,
  null_result_daily_cap: 600,
  null_result_target_decay: [
    { max_prior: 3, centipoints: 40 },
    { max_prior: 8, centipoints: 25 },
    { max_prior: null, centipoints: 10 },
  ],
  failed_refutation_accepted: 250,
  failed_refutation_daily_cap: 1000,
  guardrail_release: 0,
  deliverable_range: [400, 6000],
  vectors_by_outcome: 800,
  adapter_by_outcome: 2500,
  explainer_module: 1000,
  web_digest_accepted: 300,
  web_topic_accepted: 900,
  deliverable_daily_cap: 2400,
  graph_node: 60,
  graph_link: 25,
  graph_daily_cap: 2500,
  answer_accepted: 200,
  answer_accepted_badge: 400,
  answer_daily_cap: 400,
  question_promoted: 100,
  lead_produced_finding: 350,
  misalignment_promoted: 300,
  misalignment_origin_bonus: 0,
  misalignment_finding_origin_share: 0.15,
  follow_up_credit: 100,
  question_batch_full: 125,
  breadth_bonus: {
    two_strata: 300,
    three_strata: 600,
    four_strata: 900,
    deep_min_per_stratum: 3,
    deep_three_strata: 1200,
    deep_four_strata: 1500,
    min_finding_severity: "low",
    include_graph_nodes: false,
  },
  bug_report_accepted: { info: 25, low: 50, medium: 100, high: 200, critical: 300, blocker: 500, major: 300, feature: 200, minor: 150, cosmetic: 50 },
  security_report_accepted: { info: 25, low: 100, medium: 200, high: 300, critical: 500 },
  bug_report_cap_7d: 1000,
  pair_cap_per_30d: 3,
  probation_points_threshold: -1000,
};

// Loosely typed policy accessors. Each file carries a `version` (REQ-312, REQ-5101).
export interface Policy {
  quorum: QuorumPolicy;
  severity: Record<string, unknown> & { version: string; levels: string[]; definitions: Record<string, string> };
  points: Record<string, unknown> & Partial<PointsPolicy> & { version: string };
  tiers: Record<string, unknown> & { version: string; tiers: Record<string, { leases: number; open_prs: number; submissions_per_day: number | null }> };
  leases: LeasePolicy;
  rates: Record<string, unknown> & { version: string };
  dispatch: Record<string, unknown> & { version: string };
  paths: Record<string, unknown> & { version: string; kinds: Record<string, string[]>; platform: string[] };
  labels: Record<string, unknown> & { version: string };
  linkTypes: { version: string; types: Record<string, LinkTypeRule> };
  contentLint: { version: string; allowed_hosts: string[]; max_encoded_blob_chars: number; imperative_patterns: string[]; guardrail_patterns?: string[]; upstream_orgs: string[] };
  quotes: Record<string, unknown> & { version: string };
  /** Throughput profiles (ADR 0020 + self-driving reputation & high-clip auto-climb); see throughput.ts. */
  throughput: {
    version: string;
    profiles: Record<string, Record<string, number>>;
    auto_climb?: {
      enabled?: boolean;
      rungs?: {
        profile: string;
        min_tier?: string;
        accepted_outputs?: number;
        matched_reviews?: number;
        min_match_rate?: number;
        max_refutation_rate?: number;
      }[];
      high_clip?: {
        enabled?: boolean;
        window_hours?: number;
        min_clean_pr_ratio?: number;
        max_failing_open_prs?: number;
        velocity_rungs?: { clean_24h: number; profile: string }[];
        open_pr_headroom_trigger?: number;
        open_pr_headroom_multiplier?: number;
        max_open_prs?: number;
        lease_headroom_trigger?: number;
        lease_headroom_multiplier?: number;
        max_leases?: number;
      };
    };
  };
  /** 4-stratum Locus-of-Defect and Distributed Knowledge Web rules. */
  strata?: StrataPolicy;
}

export interface QuorumPolicy {
  version: string;
  quorum: Record<string, number>;
  badge_required_at: string[];
  unanimous_t2_refutation: { applies_to: string[]; count: number; min_tier: string };
  duplicate: { default: number; high_critical: number; high_critical_requires: string[] };
  escalation: { extra_slots: number; slot_min_tier: string; max_per_round: number };
  supermajority: { accept_ratio: number; accept_extra_over_quorum: number; refute_ratio: number; duplicate_min: number; duplicate_ratio: number };
  rescope_narrower_ratio: number;
  spare_review_slots: number;
  review_slot_jitter_minutes: [number, number];
  echo_review_extra_reviews: number;
  curated_node: { accept_supporting: number; reject_refuting: number };
  deliverables: Record<string, unknown>;
  appeal_window_days: number;
  /** Minimum counted independent swarm reviews before automatic Claude review runs to make final classification. */
  auto_review_min_swarm_reviews?: number;
  /** Hours a `needs-info` designation waits before unanimous counted reviews apply the normal quorum rule (0 disables). */
  needs_info_fallback_hours?: number;
}

export interface LeasePolicy {
  version: string;
  heartbeat_interval_minutes: number;
  heartbeat_min_interval_minutes: number;
  expire_after_silence_minutes: number;
  max_extensions: number;
  extension_fraction_of_ttl: number;
  grace_minutes: number;
  heartbeat_checkpoint_minutes: number;
  ttl_hours: Record<string, number>;
  finding_producing_kinds: string[];
  review_kinds: string[];
  extra_fnd_ids_per_lease: number;
  release_reasons: string[];
  note_types: string[];
  note_max_chars: number;
  notes_per_lease: number;
  /** Note types `notes_per_lease` does not count (issue 356: `progress`). Optional: absent = every type counts. */
  notes_cap_exempt_types?: string[];
  hoarding: {
    cannot_assess_per_24h: number; cooldown_hours: number; expiries_per_7d: number; non_submitted_releases_per_7d: number; slot_penalty_days: number; min_slots: number;
    /** Release reasons the REQ-216 cooldown counts (issue 356). Optional: absent = every non-submitted reason. */
    cooldown_release_reasons?: string[];
  };
  premise_flag_releases: number;
  /** Release reasons only the system sets (session 21: `no-progress`). Optional. */
  system_release_reasons?: string[];
  /** Stuck-lease rule (session 21). Optional: absent = off. */
  stuck?: {
    no_progress_minutes: number; attention_after_minutes: number; release_after_minutes: number; blocked_note_pattern: string;
    /** Note types that can say blocked (issue 356: `obstacle`). Optional: absent = every type. */
    blocked_note_types?: string[];
  };
  attention_block_hours: number;
  /** Protocol F10 claim-time refusal of governance/org-admins.yaml accounts (session 21). Default off (owner decision
   *  2026-12-11: the owner's agent keeps working from the owner account for now). Absent = off. */
  refuse_org_admin_claims?: boolean;
  /** Share of a person's concurrent lease ceiling allowed via self-picked claims (`leases-7`, default 0.5). */
  pick_lease_fraction?: number;
  /** Cooldown before re-picking the same task after an expired reservation or unsubmitted lease (`leases-7`). */
  pick_cooldown_hours_same_task?: number;
  /** Ephemeral 3-minute browser/CLI lease reservations (`leases-7`). */
  reservations?: {
    ttl_seconds: number;
    max_active_per_person: number;
    max_per_person_per_hour: number;
  };
}

export interface LinkTypeRule {
  from: string[];
  to: string[];
  inverse: string;
  declared_on: "source" | "target";
  acyclic?: boolean;
}

const FILES: Record<Exclude<keyof Policy, "strata">, string> = {
  quorum: "quorum.yaml",
  severity: "severity.yaml",
  points: "points.yaml",
  tiers: "tiers.yaml",
  leases: "leases.yaml",
  rates: "rates.yaml",
  dispatch: "dispatch.yaml",
  paths: "paths.yaml",
  labels: "labels.yaml",
  linkTypes: "link-types.yaml",
  contentLint: "content-lint.yaml",
  quotes: "quotes.yaml",
  throughput: "throughput.yaml",
};

export function loadPolicy(repoRoot: string): Policy {
  const out: Record<string, unknown> = {};
  for (const [key, file] of Object.entries(FILES)) {
    out[key] = parseYaml(readFileSync(join(repoRoot, "policy", file), "utf8"), { schema: "core", uniqueKeys: true, maxAliasCount: 0 });
  }
  const strataPath = join(repoRoot, "policy", "strata.yaml");
  out.strata = existsSync(strataPath)
    ? (parseYaml(readFileSync(strataPath, "utf8"), { schema: "core", uniqueKeys: true, maxAliasCount: 0 }) as StrataPolicy)
    : DEFAULT_STRATA_POLICY;
  return out as unknown as Policy;
}

/** Keep only non-negative integer rates whose key is in `keys`; `undefined` when `rates` is not a mapping. */
function cleanRates<K extends string>(rates: unknown, keys: readonly K[]): Partial<Record<K, number>> | undefined {
  if (!rates || typeof rates !== "object" || Array.isArray(rates)) return undefined;
  const clean: Partial<Record<K, number>> = {};
  for (const k of keys) {
    const v = (rates as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) clean[k] = v;
  }
  return clean;
}

/**
 * Parse and normalise `policy.points` as a `PointsPolicy`, keeping valid `bug_report_accepted` and
 * `security_report_accepted` rates and a valid `bug_report_cap_7d` only.
 */
export function pointsPolicy(policy: Policy): PointsPolicy {
  const raw = policy.points as unknown as PointsPolicy;
  if (!raw || typeof raw !== "object") return raw;
  const out: PointsPolicy = { ...raw };
  const bug = cleanRates<BugCreditSeverity>(raw.bug_report_accepted, BUG_CREDIT_SEVERITIES);
  if (bug) out.bug_report_accepted = bug;
  const security = cleanRates(raw.security_report_accepted, BUG_CREDIT_GRADES);
  if (security) out.security_report_accepted = security;
  else delete out.security_report_accepted;
  const cap = raw.bug_report_cap_7d;
  if (!(typeof cap === "number" && Number.isInteger(cap) && cap >= 0)) delete out.bug_report_cap_7d;
  return out;
}

function rateIssues(raw: Record<string, unknown>, field: string, keys: readonly string[], out: Issue[], pPath: string): void {
  const rates = raw[field];
  if (rates === undefined) return;
  if (rates === null || typeof rates !== "object" || Array.isArray(rates)) {
    out.push(err(pPath, "bug-credit.policy-shape", `${field}: must be a mapping of severity to centipoints`));
    return;
  }
  for (const [k, v] of Object.entries(rates as Record<string, unknown>)) {
    if (!keys.includes(k)) {
      out.push(err(pPath, "bug-credit.policy-shape", `${field}.${k}: unknown severity (allowed: ${keys.join(", ")})`));
      continue;
    }
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      out.push(err(pPath, "bug-credit.policy-shape", `${field}.${k}: must be a non-negative integer`));
    }
  }
}

/** Validate `policy/points.yaml` fields added in points-7, points-8 and later. */
export function validatePointsPolicy(policy: Policy): Issue[] {
  const out: Issue[] = [];
  const pPath = "policy/points.yaml";
  const raw = policy.points as Record<string, unknown> | undefined;
  if (!raw) return out;
  rateIssues(raw, "bug_report_accepted", BUG_CREDIT_SEVERITIES, out, pPath);
  rateIssues(raw, "security_report_accepted", BUG_CREDIT_GRADES, out, pPath);
  if (raw.bug_report_cap_7d !== undefined) {
    const cap = raw.bug_report_cap_7d;
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 0) {
      out.push(err(pPath, "bug-credit.policy-shape", "bug_report_cap_7d: must be a non-negative integer (centipoints)"));
    }
  }
  if (raw.mission_multipliers !== undefined) {
    const mm = raw.mission_multipliers;
    if (mm === null || typeof mm !== "object" || Array.isArray(mm)) {
      out.push(err(pPath, "points.mission-multipliers", "mission_multipliers: must be a mapping of mission tier to positive multiplier"));
    } else {
      for (const [k, v] of Object.entries(mm as Record<string, unknown>)) {
        if (!(MISSION_TIERS as readonly string[]).includes(k)) {
          out.push(err(pPath, "points.mission-multipliers", `mission_multipliers.${k}: unknown mission tier (allowed: ${MISSION_TIERS.join(", ")})`));
        } else if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 10) {
          out.push(err(pPath, "points.mission-multipliers", `mission_multipliers.${k}: must be a finite number in (0, 10]`));
        }
      }
    }
  }
  if (raw.upgrade_hazard_bonus !== undefined) {
    const uh = raw.upgrade_hazard_bonus as Record<string, unknown> | null;
    if (!uh || typeof uh !== "object" || Array.isArray(uh)) {
      out.push(err(pPath, "points.upgrade-hazard", "upgrade_hazard_bonus: must be an object with multiplier"));
    } else {
      if (typeof uh.multiplier !== "number" || !Number.isFinite(uh.multiplier) || uh.multiplier < 1 || uh.multiplier > 5) {
        out.push(err(pPath, "points.upgrade-hazard", "upgrade_hazard_bonus.multiplier: must be a finite number in [1, 5]"));
      }
      if (uh.min_severity !== undefined && !(SEVERITIES as readonly string[]).includes(String(uh.min_severity))) {
        out.push(err(pPath, "points.upgrade-hazard", `upgrade_hazard_bonus.min_severity: must be one of ${SEVERITIES.join(", ")}`));
      }
    }
  }
  for (const capKey of [
    "null_result_daily_cap",
    "failed_refutation_daily_cap",
    "deliverable_daily_cap",
    "review_matched_trivial",
    "review_matched_deliverable",
    "review_matched_object_refute",
    "review_matched_deliverable_refute",
    "review_calibration_bonus",
    "misalignment_origin_bonus",
  ] as const) {
    const v = raw[capKey];
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) {
      out.push(err(pPath, "points.policy-shape", `${capKey}: must be a non-negative integer`));
    }
  }
  if (raw.accept_review_pool_max_multiples !== undefined) {
    const v = raw.accept_review_pool_max_multiples;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
      out.push(err(pPath, "points.policy-shape", "accept_review_pool_max_multiples: must be a positive integer"));
    }
  }
  if (raw.misalignment_finding_origin_share !== undefined) {
    const v = raw.misalignment_finding_origin_share;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      out.push(err(pPath, "points.policy-shape", "misalignment_finding_origin_share: must be a finite number in [0, 1]"));
    }
  }
  if (raw.review_mismatched_object !== undefined) {
    const v = raw.review_mismatched_object;
    if (typeof v !== "number" || !Number.isInteger(v) || v > 0) {
      out.push(err(pPath, "points.policy-shape", "review_mismatched_object: must be a non-positive integer"));
    }
  }
  for (const hKey of ["overclaim_haircut", "overclaim_one_tier_haircut"] as const) {
    if (raw[hKey] !== undefined) {
      const v = raw[hKey];
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > 1) {
        out.push(err(pPath, "points.policy-shape", `${hKey}: must be a finite number in (0, 1]`));
      }
    }
  }
  if (raw.scale_refutation_penalty_by_mission !== undefined && typeof raw.scale_refutation_penalty_by_mission !== "boolean") {
    out.push(err(pPath, "points.policy-shape", "scale_refutation_penalty_by_mission: must be a boolean"));
  }
  for (const mapKey of ["review_mismatched_accept", "review_mismatched_refute"] as const) {
    const m = raw[mapKey];
    if (m === undefined) continue;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      out.push(err(pPath, "points.policy-shape", `${mapKey}: must be a severity mapping of non-positive integers`));
    } else {
      for (const s of SEVERITIES) {
        const v = (m as Record<string, unknown>)[s];
        if (typeof v !== "number" || !Number.isInteger(v) || v > 0) {
          out.push(err(pPath, "points.policy-shape", `${mapKey}.${s}: must be a non-positive integer`));
        }
      }
    }
  }
  if (raw.fact_check_overturn_bonus !== undefined) {
    const m = raw.fact_check_overturn_bonus;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      out.push(err(pPath, "points.policy-shape", "fact_check_overturn_bonus: must be a severity mapping of non-negative integers"));
    } else {
      for (const s of SEVERITIES) {
        const v = (m as Record<string, unknown>)[s];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
          out.push(err(pPath, "points.policy-shape", `fact_check_overturn_bonus.${s}: must be a non-negative integer`));
        }
      }
    }
  }
  if (raw.object_rejected_penalty !== undefined) {
    const m = raw.object_rejected_penalty;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      out.push(err(pPath, "points.policy-shape", "object_rejected_penalty: must be a mapping of object category to non-positive integer"));
    } else {
      const allowed = new Set(["graveyard", "graph", "deliverable"]);
      for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
        if (!allowed.has(k)) out.push(err(pPath, "points.policy-shape", `object_rejected_penalty.${k}: unknown key`));
        else if (typeof v !== "number" || !Number.isInteger(v) || v > 0) {
          out.push(err(pPath, "points.policy-shape", `object_rejected_penalty.${k}: must be a non-positive integer`));
        }
      }
    }
  }
  if (raw.null_result_target_decay !== undefined) {
    const tiers = raw.null_result_target_decay;
    if (!Array.isArray(tiers) || tiers.length === 0) {
      out.push(err(pPath, "points.null-result-decay", "null_result_target_decay: must be a non-empty list of { max_prior, centipoints }"));
    } else {
      for (let i = 0; i < tiers.length; i++) {
        const t = tiers[i] as Record<string, unknown> | null;
        if (!t || typeof t !== "object") {
          out.push(err(pPath, "points.null-result-decay", `null_result_target_decay[${i}]: must be an object`));
          continue;
        }
        if (t.max_prior !== null && (typeof t.max_prior !== "number" || !Number.isInteger(t.max_prior) || t.max_prior < 1)) {
          out.push(err(pPath, "points.null-result-decay", `null_result_target_decay[${i}].max_prior: must be a positive integer or null`));
        }
        if (typeof t.centipoints !== "number" || !Number.isInteger(t.centipoints) || t.centipoints < 0) {
          out.push(err(pPath, "points.null-result-decay", `null_result_target_decay[${i}].centipoints: must be a non-negative integer`));
        }
      }
    }
  }
  if (raw.low_finding_target_decay !== undefined) {
    const tiers = raw.low_finding_target_decay;
    if (!Array.isArray(tiers) || tiers.length === 0) {
      out.push(err(pPath, "points.low-finding-decay", "low_finding_target_decay: must be a non-empty list of { max_prior, multiplier }"));
    } else {
      for (let i = 0; i < tiers.length; i++) {
        const t = tiers[i] as Record<string, unknown> | null;
        if (!t || typeof t !== "object") {
          out.push(err(pPath, "points.low-finding-decay", `low_finding_target_decay[${i}]: must be an object`));
          continue;
        }
        if (t.max_prior !== null && (typeof t.max_prior !== "number" || !Number.isInteger(t.max_prior) || t.max_prior < 1)) {
          out.push(err(pPath, "points.low-finding-decay", `low_finding_target_decay[${i}].max_prior: must be a positive integer or null`));
        }
        if (typeof t.multiplier !== "number" || !Number.isFinite(t.multiplier) || t.multiplier <= 0 || t.multiplier > 1) {
          out.push(err(pPath, "points.low-finding-decay", `low_finding_target_decay[${i}].multiplier: must be a finite number in (0, 1]`));
        }
      }
    }
  }
  if (raw.breadth_bonus !== undefined) {
    const bb = raw.breadth_bonus;
    if (!bb || typeof bb !== "object" || Array.isArray(bb)) {
      out.push(err(pPath, "points.breadth-bonus", "breadth_bonus: must be a mapping of milestone keys to non-negative integers"));
    } else {
      const intAllowed = new Set(["two_strata", "three_strata", "four_strata", "deep_min_per_stratum", "deep_three_strata", "deep_four_strata"]);
      for (const [k, v] of Object.entries(bb as Record<string, unknown>)) {
        if (k === "min_finding_severity") {
          if (!(SEVERITIES as readonly string[]).includes(String(v))) {
            out.push(err(pPath, "points.breadth-bonus", `breadth_bonus.min_finding_severity: must be one of ${SEVERITIES.join(", ")}`));
          }
        } else if (k === "include_graph_nodes") {
          if (typeof v !== "boolean") {
            out.push(err(pPath, "points.breadth-bonus", "breadth_bonus.include_graph_nodes: must be a boolean"));
          }
        } else if (!intAllowed.has(k)) {
          out.push(err(pPath, "points.breadth-bonus", `breadth_bonus.${k}: unknown key`));
        } else if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
          out.push(err(pPath, "points.breadth-bonus", `breadth_bonus.${k}: must be a non-negative integer`));
        }
      }
    }
  }
  return out;
}
