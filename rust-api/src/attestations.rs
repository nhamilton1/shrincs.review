//! Closed-loop offline execution attestations (result-collector -> POST /internal/events -> SQLite -> auto-review -> site).
use crate::{
    audit::{AuditEntry, AuditInput, append_audit},
    autoreview::{designation_row, prover_verified, resettle},
    context::Ctx,
    js,
    util::{Object, Res, invalid},
};
use regex::Regex;
use rusqlite::params;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::LazyLock};

pub const ATTESTATION_STATUSES: [&str; 5] = ["passed", "failed", "skipped", "timeout", "error"];
pub const ATTESTATION_JOB_TYPES: [&str; 4] = ["harness-untrusted", "crosstest", "lean-build", "rocq-build"];
pub const LOG_EXCERPT_MAX_BYTES: usize = 4096;

crate::row! {
    pub struct ExecutionAttestationRow {
        pub object: String,
        pub content_hash: String,
        pub job_type: String,
        pub status: String,
        pub exit_code: i64,
        pub duration_s: i64,
        pub toolchain_digest: Option<String>,
        pub log_excerpt: String,
        pub check_url: Option<String>,
        pub at: String,
        pub delivery_key: String,
    }
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> String {
    let raw = js::to_utf8(text);
    let bytes = raw.as_bytes();
    if bytes.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }
    js::from_utf8(&bytes[..end]).into_owned()
}

fn normalize_check_url(raw: Option<&Value>) -> Res<Option<String>> {
    // `/^https:\/\/[^\s<>"]{1,500}$/`
    let is_url = |s: &str| s.strip_prefix("https://").is_some_and(|r| (1..=500).contains(&js::len(r)) && !r.contains(|c| js::is_space(c) || matches!(c, '<' | '>' | '"')));
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = js::trim(s);
            if trimmed.is_empty() {
                return Ok(None);
            }
            if !is_url(trimmed) {
                return invalid("check_url");
            }
            Ok(Some(trimmed.to_owned()))
        }
        _ => invalid("check_url"),
    }
}

/// Ingest a signed `execution.attested` internal event from `result-collector`.
/// Idempotent by `delivery_key` and `(object, content_hash, job_type)`.
/// Job type and subject must match: `harness-untrusted` binds to `FND-*` evidence jobs and `crosstest` binds to
/// `TVS-*` vector sets (adapters are not executed by the crosstest harness).
/// In `runner_fleet_mode == "live"`, passing `lean-build`/`rocq-build` attestations matching the designated hash
/// auto-call `prover_verified`, and passing `crosstest` attestations trigger re-settlement for `TVS-*`.
pub fn record_execution_attestation(ctx: &Ctx, ev: &Object, request_id: &str) -> Res<Value> {
    static OBJECT_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z]+-[A-Za-z0-9-]{1,56}$").unwrap());
    static HASH_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{40,64}$").unwrap());
    static DIGEST_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9:_./-]{1,128}$").unwrap());

    let trimmed = |key: &str| ev.get(key).and_then(Value::as_str).map(js::trim).unwrap_or("");
    let object = trimmed("object").to_owned();
    if !OBJECT_ID_RE.is_match(&object) {
        return invalid("object");
    }
    let content_hash = trimmed("content_hash").to_owned();
    if !HASH_RE.is_match(&content_hash) {
        return invalid("content_hash");
    }
    let job_type = trimmed("job_type").to_owned();
    if !ATTESTATION_JOB_TYPES.contains(&job_type.as_str()) {
        return invalid("job_type");
    }
    let subject_matches_job = match job_type.as_str() {
        "harness-untrusted" => object.starts_with("FND-"),
        "crosstest" => object.starts_with("TVS-"),
        _ => true,
    };
    if !subject_matches_job {
        return invalid("object");
    }
    let status = trimmed("status").to_owned();
    if !ATTESTATION_STATUSES.contains(&status.as_str()) {
        return invalid("status");
    }
    let Some(exit_code) = js::integer(ev.get("exit_code")).filter(|n| (-1..=255).contains(n)) else {
        return invalid("exit_code");
    };
    let Some(duration_s) = ev.get("duration_s").and_then(Value::as_f64).filter(|n| n.is_finite() && (0.0..=86400.0).contains(n)).map(|n| js::round(n) as i64) else {
        return invalid("duration_s");
    };
    let toolchain_digest = match ev.get("toolchain_digest") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) if DIGEST_RE.is_match(s) => Some(s.clone()),
        _ => return invalid("toolchain_digest"),
    };
    let log_excerpt = match ev.get("log_excerpt").and_then(Value::as_str) {
        Some(s) => truncate_utf8_bytes(s, LOG_EXCERPT_MAX_BYTES),
        None => String::new(),
    };
    let check_url = normalize_check_url(ev.get("check_url"))?;
    let at = match ev.get("at").and_then(Value::as_str).map(js::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_owned(),
        None => ctx.now_iso(),
    };
    let delivery_key = match ev.get("delivery_key").and_then(Value::as_str).map(js::trim).filter(|s| !s.is_empty()) {
        Some(s) => js::slice(s, 0, 200).into_owned(),
        None => request_id.to_owned(),
    };

    let inserted = ctx.db.tx(|| {
        if ctx.db.exists("SELECT 1 FROM execution_attestations WHERE delivery_key = ?", [&delivery_key])? {
            return Ok(false);
        }
        ctx.db.run(
            "INSERT INTO execution_attestations (object, content_hash, job_type, status, exit_code, duration_s, toolchain_digest, log_excerpt, check_url, at, delivery_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(object, content_hash, job_type) DO UPDATE SET
            status = excluded.status,
            exit_code = excluded.exit_code,
            duration_s = excluded.duration_s,
            toolchain_digest = excluded.toolchain_digest,
            log_excerpt = excluded.log_excerpt,
            check_url = excluded.check_url,
            at = excluded.at,
            delivery_key = excluded.delivery_key",
            params![object, content_hash, job_type, status, exit_code, duration_s, toolchain_digest, log_excerpt, check_url, at, delivery_key],
        )?;
        append_audit(ctx, AuditInput {
            at: at.clone(),
            actor: "system:witness-runner".into(),
            op: "execution.attested",
            object: object.clone(),
            prior_state: None,
            new_state: Some(status.clone()),
            reason: None,
            request_id: request_id.into(),
            data: json!({
                "delivery_key": delivery_key,
                "content_hash": content_hash,
                "job_type": job_type,
                "status": status,
                "exit_code": exit_code,
                "duration_s": duration_s,
                "toolchain_digest": toolchain_digest,
                "log_excerpt": log_excerpt,
                "check_url": check_url,
                "at": at,
            }),
        })?;
        Ok(true)
    })?;

    if !inserted {
        return Ok(json!({ "recorded": true, "duplicate": true, "object": object, "job_type": job_type, "status": status }));
    }

    let mut auto_prover_verified = false;
    let mut resettled = false;
    if ctx.config.runner_fleet_mode == "live" && status == "passed" {
        if job_type == "lean-build" || job_type == "rocq-build" {
            if let Some(d) = designation_row(ctx, &object)? {
                let hash_matches = d.finding_hash.as_deref() == Some(content_hash.as_str()) || d.content_hash == content_hash;
                if d.proof_related == 1 && d.prover_verified_by.is_none() && hash_matches {
                    let evidence = check_url.clone().unwrap_or_else(|| format!("offline runner {job_type} ({delivery_key})"));
                    prover_verified(ctx, &object, "system:witness-runner", &evidence, &delivery_key)?;
                    auto_prover_verified = true;
                }
            }
        } else if job_type == "crosstest" {
            if let Some(d) = designation_row(ctx, &object)? && d.content_hash == content_hash {
                resettle(ctx, request_id)?;
                resettled = true;
            }
        }
    }

    let mut out = Object::new();
    out.insert("recorded".into(), true.into());
    out.insert("duplicate".into(), false.into());
    out.insert("object".into(), object.into());
    out.insert("job_type".into(), job_type.into());
    out.insert("status".into(), status.into());
    out.insert("mode".into(), ctx.config.runner_fleet_mode.clone().into());
    if auto_prover_verified {
        out.insert("prover_verified".into(), true.into());
    }
    if resettled {
        out.insert("resettled".into(), true.into());
    }
    Ok(out.into())
}

/// Deterministic audit replay for `execution.attested` rows.
pub fn replay_execution_attestation(ctx: &Ctx, e: &AuditEntry) -> Res<bool> {
    if e.op != "execution.attested" {
        return Ok(false);
    }
    let d = e.data.as_object();
    let or = |key: &str, fallback: &str| d.and_then(|o| o.get(key)).filter(|v| !v.is_null()).map_or_else(|| fallback.to_owned(), |v| js::string_of(Some(v)));
    let content_hash = or("content_hash", "");
    let job_type = or("job_type", "");
    let status = or("status", "error");
    let exit_code = js::number_of(d.and_then(|o| o.get("exit_code")).filter(|v| !v.is_null()).or(Some(&json!(-1)))) as i64;
    let duration_s = js::number_of(d.and_then(|o| o.get("duration_s")).filter(|v| !v.is_null()).or(Some(&json!(0)))) as i64;
    let toolchain_digest = d.and_then(|o| o.get("toolchain_digest")).and_then(Value::as_str);
    let log_excerpt = d.and_then(|o| o.get("log_excerpt")).and_then(Value::as_str).unwrap_or("");
    let check_url = d.and_then(|o| o.get("check_url")).and_then(Value::as_str);
    let at = d.and_then(|o| o.get("at")).and_then(Value::as_str).unwrap_or(&e.at);
    let delivery_key = match d.and_then(|o| o.get("delivery_key")).and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(k) => k.to_owned(),
        None if !e.request_id.is_empty() => e.request_id.clone(),
        None => format!("{}:{job_type}:{at}", e.object),
    };
    ctx.db.run(
        "INSERT INTO execution_attestations (object, content_hash, job_type, status, exit_code, duration_s, toolchain_digest, log_excerpt, check_url, at, delivery_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(object, content_hash, job_type) DO UPDATE SET
          status = excluded.status,
          exit_code = excluded.exit_code,
          duration_s = excluded.duration_s,
          toolchain_digest = excluded.toolchain_digest,
          log_excerpt = excluded.log_excerpt,
          check_url = excluded.check_url,
          at = excluded.at,
          delivery_key = excluded.delivery_key",
        params![e.object, content_hash, job_type, status, exit_code, duration_s, toolchain_digest, log_excerpt, check_url, at, delivery_key],
    )?;
    Ok(true)
}

/// Return attestations for `object`, optionally filtered to one or more matching content hashes.
pub fn attestations_for_object(ctx: &Ctx, object: &str, content_hashes: Option<&[&str]>) -> Res<Vec<ExecutionAttestationRow>> {
    let rows = ctx.db.all::<ExecutionAttestationRow>(
        "SELECT * FROM execution_attestations WHERE object = ? ORDER BY at DESC, job_type ASC",
        [object],
    )?;
    let Some(hashes) = content_hashes.filter(|h| !h.is_empty()) else {
        return Ok(rows);
    };
    let allowed: HashSet<&str> = hashes.iter().copied().filter(|h| !h.is_empty()).collect();
    Ok(rows.into_iter().filter(|r| allowed.contains(r.content_hash.as_str())).collect())
}

/// True iff runner fleet mode is `"live"` and a passing attestation exists for `(object, job_type, content_hash)`.
pub fn has_live_passing_attestation(ctx: &Ctx, object: &str, job_type: &str, content_hash: Option<&str>) -> Res<bool> {
    let Some(hash) = content_hash.filter(|h| !h.is_empty()) else {
        return Ok(false);
    };
    if ctx.config.runner_fleet_mode != "live" {
        return Ok(false);
    }
    ctx.db.exists(
        "SELECT 1 AS x FROM execution_attestations WHERE object = ? AND job_type = ? AND content_hash = ? AND status = 'passed' LIMIT 1",
        [object, job_type, hash],
    )
}

/// All execution attestations for `ApiSnapshot`.
pub fn all_execution_attestations(ctx: &Ctx) -> Res<Vec<Value>> {
    let rows = ctx.db.all::<ExecutionAttestationRow>(
        "SELECT * FROM execution_attestations ORDER BY object ASC, at DESC, job_type ASC",
        [],
    )?;
    Ok(rows.into_iter().map(|r| json!({
        "object": r.object,
        "content_hash": r.content_hash,
        "job_type": r.job_type,
        "status": r.status,
        "exit_code": r.exit_code,
        "duration_s": r.duration_s,
        "toolchain_digest": r.toolchain_digest,
        "log_excerpt": r.log_excerpt,
        "check_url": r.check_url,
        "at": r.at,
        "delivery_key": r.delivery_key,
    })).collect())
}
