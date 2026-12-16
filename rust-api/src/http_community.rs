//! Public community reads (ADRs 0016, 0025, 0039). Mirrors api/src/http-community.ts. An unknown subject still
//! has an empty public view. The question queue and the watch feed are in api/src/app.ts.
use crate::{
    app::{Lane, Route, cached, plain, public_read}, context::Ctx, http_boundary::{Reply, TaskRequest}, js,
    implementers::{EntryFilter, all_entries, context_index as context_ids, paginate_watch_items, parse_scope, parse_watch_filter, read_index, snapshot_section, subject_view, watch_items, watch_rss},
    questions::{how_to_ask, question_view_by_id, question_views_page, queue_view}, snapshot::{follow_up_items, follow_up_items_page}, util::{Object, Res},
};
use serde_json::{Value, json};

pub const ROUTES: &[Route] = &[
    cached("/api/v1/follow-ups", Lane::Read, follow_ups),
    cached("/api/v1/implementer", Lane::Read, implementer),
    cached("/api/v1/implementer/subjects/:id", Lane::Read, subject),
    cached("/api/v1/questions", Lane::Read, questions),
    cached("/api/v1/questions/:id", Lane::Read, question),
    cached("/api/v1/implementer/focus", Lane::Read, focus),
    cached("/api/v1/implementer/context-index", Lane::Read, context_index),
    cached("/api/v1/questions/queue", Lane::Read, question_queue),
    // Calls `app::public_read` itself.
    plain("GET", "/api/v1/implementer/watch", Lane::Read, watch),
];

/// `{ generated_at, ...body }`
fn generated(ctx: &Ctx, body: Value) -> Object {
    let mut out = Object::new();
    out.insert("generated_at".into(), ctx.now_iso().into());
    if let Value::Object(body) = body {
        out.extend(body);
    }
    out
}

/// Default page size for opt-in GET /api/v1/follow-ups pagination when `offset` is given without `limit`.
const FOLLOW_UPS_PAGE_DEFAULT: usize = 100;
/// Maximum accepted `limit` for opt-in GET /api/v1/follow-ups pagination.
const FOLLOW_UPS_PAGE_MAX: usize = 500;
/// Default page size for opt-in GET /api/v1/questions pagination when `offset` is given without `limit`.
pub const QUESTIONS_PAGE_DEFAULT: usize = 100;
/// Maximum accepted `limit` for opt-in GET /api/v1/questions pagination.
pub const QUESTIONS_PAGE_MAX: usize = 500;

/// Opt-in pagination, (offset, limit); absent or empty parameters keep the full unpaginated read. Or why it is refused.
fn page_params(c: &TaskRequest, default_limit: usize, max_limit: usize) -> Result<Option<(usize, usize)>, String> {
    let given = |k: &str| c.query(k).filter(|v| !v.is_empty());
    let whole = |v: &str| if v.bytes().all(|b| b.is_ascii_digit()) { js::to_number(v) } else { f64::NAN };
    let (limit, offset) = (given("limit"), given("offset"));
    if limit.is_none() && offset.is_none() {
        return Ok(None);
    }
    let limit = limit.map_or(default_limit as f64, whole);
    if !(1.0..=max_limit as f64).contains(&limit) {
        return Err(format!("limit: integer 1..{max_limit}"));
    }
    let offset = offset.map_or(0.0, whole);
    if !(0.0..=9_007_199_254_740_991.0).contains(&offset) {
        return Err("offset: integer >= 0".into());
    }
    Ok(Some((offset as usize, limit as usize)))
}

/// Opt-in follow-up pagination, (offset, limit); absent or empty parameters keep the full unpaginated read. Or why it is refused.
fn follow_up_page(c: &TaskRequest) -> Result<Option<(usize, usize)>, String> {
    page_params(c, FOLLOW_UPS_PAGE_DEFAULT, FOLLOW_UPS_PAGE_MAX)
}

/// Opt-in question pagination, (offset, limit); absent or empty parameters keep the full unpaginated read. Or why it is refused.
fn question_page(c: &TaskRequest) -> Result<Option<(usize, usize)>, String> {
    page_params(c, QUESTIONS_PAGE_DEFAULT, QUESTIONS_PAGE_MAX)
}

/// Optional `id` filter (a question ID); absent or empty keeps the full list.
fn question_id_filter(c: &TaskRequest) -> Result<Option<&str>, String> {
    let Some(id) = c.query("id").filter(|id| !id.is_empty()) else { return Ok(None) };
    let digits = id.strip_prefix("ASK-").unwrap_or("");
    if digits.len() >= 6 && digits.bytes().all(|b| b.is_ascii_digit()) { Ok(Some(id)) } else { Err("id: a question ID (ASK-000001)".into()) }
}

/// Optional `target` filter; absent or empty keeps the full list. A record or graph node ID, up to 126 characters: the longest
/// target a question may name (`TARGET_RE` of questions.rs).
fn target_filter(c: &TaskRequest) -> Result<Option<&str>, String> {
    let Some(target) = c.query("target").filter(|t| !t.is_empty()) else { return Ok(None) };
    let known = target.len() <= 126 && target.as_bytes()[0].is_ascii_alphanumeric() && target.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if known { Ok(Some(target)) } else { Err("target: a record or graph node ID".into()) }
}

fn refused(reason: &str) -> Res<Reply> {
    Ok(Reply::json(400, &json!({ "error": "invalid-input", "reason": reason })))
}

fn follow_ups(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    let follow_ups = match follow_up_page(c).and_then(|page| Ok((page, target_filter(c)?))) {
        Ok((None, target)) => follow_up_items(ctx, None, target),
        Ok((Some((offset, limit)), target)) => follow_up_items_page(ctx, offset, limit, target),
        Err(reason) => return refused(&reason),
    };
    let proposals = all_entries(ctx, EntryFilter::Kind("focus"))?.into_iter().map(|e| {
        let task = e.round_task.clone();
        let mut out = json!(e);
        out["state"] = if task.as_ref().is_some_and(|t| !t.is_empty()) { "open" } else { "proposed" }.into();
        out["task"] = json!(task);
        out["priority"] = true.into();
        out
    }).collect::<Vec<_>>();
    Ok(Reply::json(200, &generated(ctx, json!({ "follow_ups": follow_ups, "priority_proposals": proposals })).into()))
}
fn implementer(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    let mut out = generated(ctx, snapshot_section(ctx)?);
    out.insert("reads".into(), read_index());
    Ok(Reply::json(200, &out.into()))
}
fn subject(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &subject_view(ctx, c.param("id"), None)?))
}
fn questions(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    let page = match question_page(c) { Ok(page) => page, Err(reason) => return refused(&reason) };
    let target = match target_filter(c) { Ok(target) => target, Err(reason) => return refused(&reason) };
    let id = match question_id_filter(c) { Ok(id) => id, Err(reason) => return refused(&reason) };
    let (offset, limit) = page.map_or((0, None), |(offset, limit)| (offset, Some(limit)));
    Ok(Reply::json(200, &generated(ctx, json!({ "questions": question_views_page(ctx, None, target, id, offset, limit)?, "ask": how_to_ask(ctx)? })).into()))
}
fn question(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    Ok(question_view_by_id(ctx, c.param("id"), None)?.map_or_else(|| Reply::json(404, &json!({ "error": "invalid-input", "reason": "not-found: question" })), |q| Reply::json(200, &q)))
}
fn focus(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &json!({ "proposals": all_entries(ctx, EntryFilter::Kind("focus"))? })))
}
fn context_index(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &generated(ctx, json!({ "context": context_ids(ctx)? })).into()))
}
fn question_queue(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    Ok(Reply::json(200, &generated(ctx, queue_view(ctx, None)?).into()))
}

fn watch(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    public_read(ctx, c)?;
    let scope = parse_scope(c.query("scope"))?;
    let is_rss = c.query("format") == Some("rss");
    let filter = parse_watch_filter(|k| c.query(k), is_rss)?;
    let all = watch_items(ctx, &scope, &filter)?;
    let reply = if is_rss {
        Reply::new(200, "application/rss+xml; charset=utf-8", watch_rss(&ctx.config.site_origin, &scope, &all, filter.limit))
    } else {
        let page = paginate_watch_items(all, filter.limit, filter.cursor.as_deref())?;
        Reply::json_reply(&generated(ctx, json!({
            "scope": scope, "items": page.items, "next_cursor": page.next_cursor, "total_matching": page.total_matching,
        })).into())
    };
    Ok(reply.header("cache-control", "public, max-age=60"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_boundary::RawRequest;

    fn request(query: &[(&str, &str)]) -> TaskRequest {
        TaskRequest {
            raw: RawRequest { method: "GET".into(), path: "/api/v1/questions".into(), query: String::new(), headers: vec![], body: vec![] },
            path: "/api/v1/questions".into(),
            query: query.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect(),
            request_id: String::new(), params: vec![], charged: false, again: false, claim: None,
        }
    }

    #[test]
    fn question_reads_have_filters_and_pagination() {
        assert!(ROUTES.iter().any(|r| r.method == "GET" && r.path == "/api/v1/questions/:id"));
        assert_eq!(question_page(&request(&[])).unwrap(), None);
        assert_eq!(question_page(&request(&[("limit", ""), ("offset", "")])).unwrap(), None);
        assert_eq!(question_page(&request(&[("limit", "1")])).unwrap(), Some((0, 1)));
        assert_eq!(question_page(&request(&[("limit", "2"), ("offset", "3")])).unwrap(), Some((3, 2)));
        assert_eq!(question_page(&request(&[("offset", "3")])).unwrap(), Some((3, QUESTIONS_PAGE_DEFAULT)));
        assert_eq!(question_page(&request(&[("limit", "0")])).unwrap_err(), "limit: integer 1..500");
        assert_eq!(question_page(&request(&[("limit", "501")])).unwrap_err(), "limit: integer 1..500");
        assert_eq!(question_page(&request(&[("offset", "-1")])).unwrap_err(), "offset: integer >= 0");
        assert_eq!(question_page(&request(&[("offset", "9007199254740992")])).unwrap_err(), "offset: integer >= 0");

        assert_eq!(question_id_filter(&request(&[])).unwrap(), None);
        assert_eq!(question_id_filter(&request(&[("id", "")])).unwrap(), None);
        assert_eq!(question_id_filter(&request(&[("id", "ASK-000001")])).unwrap(), Some("ASK-000001"));
        assert_eq!(question_id_filter(&request(&[("id", "ASK-1")])).unwrap_err(), "id: a question ID (ASK-000001)");
    }
}
