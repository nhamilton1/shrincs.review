//! HTTP routes for CloudFront-cached `/node/:id/` SSR pages (ADR 0050).
use crate::{
    app::{Lane, Route, charge_public_read, if_none_match, plain},
    context::Ctx,
    http_boundary::{Reply, TaskRequest},
    node_ssr::{is_valid_node_id, render_node_page, render_not_found_page},
    snapshot::INTAKE_CSP,
    util::{Res, hex},
};
use sha2::{Digest, Sha256};

const CACHE_200: &str = "public, s-maxage=300, max-age=60, stale-while-revalidate=86400, stale-if-error=259200";
const CACHE_404: &str = "public, max-age=60, s-maxage=60";
const CACHE_308: &str = "public, max-age=300, s-maxage=300";
const RENDER_HEADER: &str = "rust-ssr";
const HSTS: &str = "max-age=63072000; includeSubDomains";

pub const ROUTES: &[Route] = &[
    plain("GET", "/node/:id", Lane::Read, redirect_trailing_slash),
    plain("GET", "/node/:id/", Lane::Read, node_page),
];

fn not_found_html(ctx: &Ctx, id: &str) -> Reply {
    Reply::new(404, "text/html; charset=utf-8", render_not_found_page(ctx, id))
        .header("cache-control", CACHE_404)
        .header("x-shrincs-render", RENDER_HEADER)
        .header("content-security-policy", INTAKE_CSP)
        .header("strict-transport-security", HSTS)
}

fn redirect_trailing_slash(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    charge_public_read(ctx, c)?;
    let id = c.param("id");
    if !is_valid_node_id(id) {
        return Ok(not_found_html(ctx, id));
    }
    Ok(Reply::new(308, "", "")
        .header("location", format!("/node/{id}/"))
        .header("cache-control", CACHE_308)
        .header("x-shrincs-render", RENDER_HEADER)
        .header("strict-transport-security", HSTS))
}

fn node_page(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    charge_public_read(ctx, c)?;
    let id = c.param("id");
    let Some(html) = render_node_page(ctx, id)? else {
        return Ok(not_found_html(ctx, id));
    };
    let etag = format!("\"{}\"", hex(&Sha256::digest(html.as_bytes())));
    if if_none_match(c.header("if-none-match").as_deref(), &etag) {
        return Ok(Reply::new(304, "", "")
            .header("etag", etag)
            .header("cache-control", CACHE_200)
            .header("x-shrincs-render", RENDER_HEADER)
            .header("content-security-policy", INTAKE_CSP)
            .header("strict-transport-security", HSTS));
    }
    Ok(Reply::new(200, "text/html; charset=utf-8", html)
        .header("cache-control", CACHE_200)
        .header("etag", etag)
        .header("x-shrincs-render", RENDER_HEADER)
        .header("content-security-policy", INTAKE_CSP)
        .header("strict-transport-security", HSTS))
}
