//! Reads of the points ledger.
use crate::{
    checker::{ledger_reasons::explain_ledger_entry, points::REVERSAL_EVENT},
    context::Ctx,
    js,
    settle::ReversalCauseHelper,
    util::{Res, parse_json},
};
use serde_json::{Value, json};
use std::collections::HashMap;

crate::row! {
    struct LedgerRow {
        seq: i64, person: i64, centipoints: f64, event: String, subject: String, policy_version: String, at: String, agent: Option<String>, reverses: Option<i64>,
        reversal_reason: Option<String>,
    }
}

/// Entries in sequence order, including reversals and their derived explanations: the whole ledger for the snapshot, or the
/// entries of one person.
pub fn read_ledger_entries(ctx: &Ctx, person: Option<i64>) -> Res<Vec<Value>> {
    let rows = match person {
        None => ctx.db.all::<LedgerRow>("SELECT * FROM ledger ORDER BY seq", [])?,
        Some(person) => ctx.db.all::<LedgerRow>("SELECT * FROM ledger WHERE person = ? ORDER BY seq", [person])?,
    };
    let events: HashMap<i64, &str> = rows.iter().map(|r| (r.seq, r.event.as_str())).collect();
    let mut causes: Option<ReversalCauseHelper> = None;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        let mut v = json!({
            "seq": r.seq, "person": r.person, "centipoints": js::num(r.centipoints), "event": r.event, "subject": r.subject, "policy_version": r.policy_version,
            "at": r.at, "agent": parse_json(r.agent.as_deref()), "reverses": r.reverses,
        });
        let stored = r.reversal_reason.as_deref().map(str::trim).filter(|reason| !reason.is_empty());
        let mut reason: Option<String> = stored.map(str::to_owned);
        if reason.is_none() && r.event == REVERSAL_EVENT {
            let original = match r.reverses {
                Some(seq) => match events.get(&seq).copied() {
                    Some(event) => Some(event.to_owned()),
                    None => ctx.db.get::<String>("SELECT event FROM ledger WHERE seq = ?", [seq])?,
                },
                None => None,
            };
            if let (Some(original), Some(repo)) = (original, ctx.repo.as_ref()) {
                let helper = causes.get_or_insert_with(|| ReversalCauseHelper::new(ctx, repo));
                reason = Some(helper.reason(&original, &r.subject, r.person, None)?);
            }
        }
        if let Some((code, note)) = explain_ledger_entry(&r.event, r.reverses, reason.as_deref(), |seq| events.get(&seq).copied()) {
            v["reason_code"] = code.into();
            v["note"] = note.into();
        }
        out.push(v);
    }
    Ok(out)
}

/// `{ ledger_entry_count, ledger_max_seq }`: the watermark that public snapshots and authenticated ledger reads share, to
/// compare how fresh they are.
pub fn read_ledger_watermark(ctx: &Ctx) -> Res<(i64, Option<i64>)> {
    Ok(ctx.db.get::<(i64, Option<i64>)>("SELECT COUNT(*) AS ledger_entry_count, MAX(seq) AS ledger_max_seq FROM ledger", [])?.unwrap_or_default())
}
