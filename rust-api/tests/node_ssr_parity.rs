//! Golden-corpus XSS sanitization & HTML structure parity tests for `/node/:id/` SSR (ADR 0050).
mod common;
use common::api::Api;
use shrincs_api::{
    http_boundary::Reply,
    js,
    node_ssr::{
        SSR_ASSETS_SCHEMA, SsrAssets, TextLinkSegment, fit_headings, is_valid_node_id, render_markdown,
        set_ssr_assets, split_text_with_record_links,
    },
};

fn hdr<'a>(r: &'a Reply, name: &str) -> Option<&'a str> {
    r.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

fn route_resolver(id: &str) -> Option<String> {
    match id {
        "ASK-000468" => Some("/questions/ASK-000468/".into()),
        "FND-024664" => Some("/findings/FND-024664/".into()),
        "TASK-902757" => Some("/questions/ASK-000468/".into()),
        "TASK-030536" => Some("/node/TASK-030536/".into()),
        "GRV-002185" => Some("/node/GRV-002185/".into()),
        "PIN-R4-bip" => Some("/node/PIN-R4-bip/".into()),
        "LEAD-auto-FND-024664-1" => Some("/leads/LEAD-auto-FND-024664-1/".into()),
        "REV-004007" => Some("/node/REV-004007/".into()),
        "QST-000001" => Some("/questions/QST-000001/".into()),
        "CON-prior-art-test-vectors-todo" => Some("/node/CON-prior-art-test-vectors-todo/".into()),
        _ => None,
    }
}

// ---- Golden XSS & Markdown sanitization tests (parity with checker/test/render.test.ts) ----------------------------

#[test]
fn markdown_blocks_all_xss_vectors_and_disallowed_elements() {
    let vectors = [
        ("<script>alert(1)</script>", vec!["<script", "</script"]),
        ("Inline <script>alert(1)</script> payload", vec!["<script", "</script"]),
        ("<img src=x onerror=alert(1)>", vec!["<img", "onerror"]),
        ("![alt](https://evil.example/pixel.png)", vec!["<img", "evil.example"]),
        ("<a href=\"javascript:alert(1)\" onclick=\"alert(2)\">x</a>", vec!["javascript:", "onclick"]),
        ("[click](javascript:alert(1))", vec!["javascript:"]),
        ("[click](JaVaScRiPt:alert(1))", vec!["javascript:", "JaVaScRiPt:"]),
        ("[click](javascript&#58;alert(1))", vec!["javascript"]),
        ("[click](data:text/html,<script>alert(1)</script>)", vec!["data:text/html", "<script"]),
        ("[click](vbscript:msgbox(1))", vec!["vbscript:"]),
        ("[click](//evil.example/phish)", vec!["//evil.example"]),
        ("<iframe src=\"https://evil.example\"></iframe>", vec!["<iframe", "evil.example"]),
        ("<style>body{display:none}</style>", vec!["<style", "display:none"]),
        ("<form action=\"https://evil.example\"><input name=\"tok\"></form>", vec!["<form", "<input", "evil.example"]),
        ("<svg onload=\"alert(1)\"><script>alert(1)</script></svg>", vec!["<svg", "onload", "<script"]),
        ("<div onmouseover=\"alert(1)\" style=\"color:red\">hi</div>", vec!["onmouseover", "style="]),
        ("Raw HTML <b>bold</b> and <script>alert(1)</script>.", vec!["<b>", "<script"]),
        ("- [x] done\n- [ ] todo", vec!["<input"]),
    ];

    for (md, forbidden) in vectors {
        let html = render_markdown(md, Some(&route_resolver));
        let lower = html.to_lowercase();
        for bad in forbidden {
            assert!(!lower.contains(&bad.to_lowercase()), "XSS vector {md:?} leaked {bad:?} in {html:?}");
        }
    }
}

#[test]
fn markdown_sets_ugc_rel_and_prefixes_clobbered_ids() {
    let md = "See [external](https://example.com/path) and [email](mailto:a@example.com).\n\nNote[^1].\n\n[^1]: Footnote about ASK-000468.";
    let html = render_markdown(md, Some(&route_resolver));
    assert!(html.contains(r#"href="https://example.com/path""#), "{html}");
    assert!(html.contains(r#"href="mailto:a@example.com""#), "{html}");
    assert!(html.contains(r#"rel="ugc nofollow noopener""#), "{html}");
    // Footnote IDs & anchors must be prefixed with `ugc-` to prevent DOM clobbering.
    assert!(html.contains(r#"id="ugc-"#), "missing ugc- ID prefix in {html}");
    assert!(html.contains(r##"href="#ugc-"##), "missing #ugc- fragment prefix in {html}");
}

#[test]
fn markdown_record_id_linkification_matches_checker_render_ts() {
    // Plain behavior without resolver.
    let plain = render_markdown("Answer to ASK-000468 and FND-024664.", None);
    assert!(!plain.contains("<a "), "{plain}");
    assert!(plain.contains("ASK-000468"), "{plain}");

    // Known IDs in prose and inline code.
    let linked = render_markdown(
        "Answer to ASK-000468 under `TASK-902757`. Related: FND-024664, GRV-002185, PIN-R4-bip, LEAD-auto-FND-024664-1, CON-prior-art-test-vectors-todo.",
        Some(&route_resolver),
    );
    for expected in [
        r#"<a href="/questions/ASK-000468/" class="id-ref mono" data-record-ref="ASK-000468">ASK-000468</a>"#,
        r#"<a href="/questions/ASK-000468/" class="id-ref mono" data-record-ref="TASK-902757"><code>TASK-902757</code></a>"#,
        r#"<a href="/findings/FND-024664/" class="id-ref mono" data-record-ref="FND-024664">FND-024664</a>"#,
        r#"<a href="/node/GRV-002185/" class="id-ref mono" data-record-ref="GRV-002185">GRV-002185</a>"#,
        r#"<a href="/node/PIN-R4-bip/" class="id-ref mono" data-record-ref="PIN-R4-bip">PIN-R4-bip</a>"#,
        r#"<a href="/leads/LEAD-auto-FND-024664-1/" class="id-ref mono" data-record-ref="LEAD-auto-FND-024664-1">LEAD-auto-FND-024664-1</a>"#,
        r#"<a href="/node/CON-prior-art-test-vectors-todo/" class="id-ref mono" data-record-ref="CON-prior-art-test-vectors-todo">CON-prior-art-test-vectors-todo</a>"#,
    ] {
        assert!(linked.contains(expected), "missing {expected} in {linked}");
    }

    // Never linkify unknown IDs, fenced code blocks, existing links, or raw URL paths.
    let md = [
        "Unknown ASK-999999 stays plain.",
        "Already linked: [see ASK-000468](https://example.com/path).",
        "Raw path: https://shrincs.review/questions/ASK-000468/",
        "```\nASK-000468 FND-024664\n```",
    ]
    .join("\n\n");
    let html = render_markdown(&md, Some(&route_resolver));
    assert!(!html.contains(r#"data-record-ref="ASK-999999""#), "{html}");
    assert!(!html.contains(r#"data-record-ref="ASK-000468""#), "{html}");
    assert!(!html.contains(r#"data-record-ref="FND-024664""#), "{html}");
    assert!(html.contains(r#"<a href="https://example.com/path" rel="ugc nofollow noopener">see ASK-000468</a>"#), "{html}");
    assert!(html.contains("<pre><code>ASK-000468 FND-024664\n</code></pre>"), "{html}");

    // Refuse unsafe non-relative hrefs from a misbehaving resolver.
    let evil_resolver = |id: &str| {
        if id == "ASK-000468" { Some("javascript:alert(1)".into()) } else { Some("//evil.example/x".into()) }
    };
    let safe = render_markdown("<script>alert(1)</script> See ASK-000468 and FND-024664.", Some(&evil_resolver));
    assert!(!safe.contains("<script"), "{safe}");
    assert!(!safe.contains("javascript:"), "{safe}");
    assert!(!safe.contains("evil.example"), "{safe}");
    assert!(!safe.contains("<a "), "{safe}");

    // Split plain text for UntrustedText inline/plain rendering (including 2- and 3-digit EXP-*).
    let segs = split_text_with_record_links(
        "Follow-up to TASK-902757 (ASK-000468) and unknown ASK-888888",
        Some(&route_resolver),
    );
    assert_eq!(
        segs,
        vec![
            TextLinkSegment { text: "Follow-up to ".into(), href: None },
            TextLinkSegment { text: "TASK-902757".into(), href: Some("/questions/ASK-000468/".into()) },
            TextLinkSegment { text: " (".into(), href: None },
            TextLinkSegment { text: "ASK-000468".into(), href: Some("/questions/ASK-000468/".into()) },
            TextLinkSegment { text: ") and unknown ASK-888888".into(), href: None },
        ]
    );
    let exp_resolver = |id: &str| Some(format!("/explainer/{id}/"));
    assert_eq!(
        split_text_with_record_links("EXP-01-intro EXP-003-intro EXP-0003-too-long", Some(&exp_resolver)),
        vec![
            TextLinkSegment { text: "EXP-01-intro".into(), href: Some("/explainer/EXP-01-intro/".into()) },
            TextLinkSegment { text: " ".into(), href: None },
            TextLinkSegment { text: "EXP-003-intro".into(), href: Some("/explainer/EXP-003-intro/".into()) },
            TextLinkSegment { text: " EXP-0003-too-long".into(), href: None },
        ]
    );

    // fit_headings shifts contributor headings to h3+, preserving strictly one h1 per page.
    let shifted = fit_headings("# Same Title\n\n# Section\n\n## Sub\n\n```\n# Not a heading\n```", 3, Some("Same Title"));
    assert!(shifted.contains("### Section") && shifted.contains("#### Sub") && shifted.contains("```\n# Not a heading\n```"), "{shifted}");
    assert!(!shifted.contains("# Same Title"), "{shifted}");
}

// ---- Fixture record SSR parity, headers, redirects, and O(1) 404 fast-path -----------------------------------------

#[test]
fn renders_fixture_records_with_html_parity_and_edge_headers() {
    let api = Api::on(&common::checkout().join("tests/fixtures/content"));
    set_ssr_assets(
        &api.env.app,
        SsrAssets {
            schema: SSR_ASSETS_SCHEMA.into(),
            stylesheets: vec!["/_astro/Base.TEST1234.css".into(), "/_astro/pages-b.TEST5678.css".into()],
            fonts: vec!["/_astro/ibm-plex-sans-latin-400-normal.TEST.woff2".into()],
        },
    );

    for id in ["TASK-000001", "REV-000001", "CON-merkle-tree", "PIN-R0-bip", "FND-000001"] {
        let path = format!("/node/{id}/");
        let reply = api.send("GET", &path, &[("x-forwarded-for", "198.51.100.10")], "");
        assert_eq!(reply.status, 200, "{path}");
        assert_eq!(hdr(&reply, "content-type"), Some("text/html; charset=utf-8"), "{path}");
        assert_eq!(
            hdr(&reply, "cache-control"),
            Some("public, s-maxage=300, max-age=60, stale-while-revalidate=86400, stale-if-error=259200"),
            "{path}"
        );
        assert_eq!(hdr(&reply, "x-shrincs-render"), Some("rust-ssr"), "{path}");
        let etag = hdr(&reply, "etag").expect("strong etag");
        assert!(etag.starts_with('"') && etag.ends_with('"') && !etag.starts_with("W/"), "strong etag required: {etag}");
        assert!(hdr(&reply, "content-security-policy").is_some_and(|c| c.contains("script-src 'self'")), "{path}");

        // Conditional If-None-Match returns 304 Not Modified with empty body.
        let not_mod = api.send("GET", &path, &[("x-forwarded-for", "198.51.100.10"), ("if-none-match", etag)], "");
        assert_eq!(not_mod.status, 304, "{path}");
        assert!(not_mod.body.is_empty(), "{path}");
        assert_eq!(hdr(&not_mod, "etag"), Some(etag), "{path}");

        let html = js::from_utf8(&reply.body);
        assert!(html.starts_with("<!doctype html>"), "{path}");
        assert_eq!(html.matches("<h1").count(), 1, "{path}: expected strictly one <h1>");
        assert!(html.contains(&format!(r#"data-record="{id}""#)), "{path}");
        assert!(html.contains("data-record-type"), "{path}");
        assert!(html.contains(r#"class="record-fields" data-record-fields"#), "{path}");
        assert!(html.contains(r#"data-untrusted="true""#), "{path}");
        assert!(html.contains("untrusted-envelope"), "{path}");
        assert!(html.contains(r#"<time datetime=""#), "{path}");
        assert!(html.contains(r#"<link rel="stylesheet" href="/_astro/Base.TEST1234.css">"#), "{path}");
        assert!(html.contains(r#"<link rel="stylesheet" href="/_astro/pages-b.TEST5678.css">"#), "{path}");
        assert!(html.contains(r#"<link rel="preload" as="font" type="font/woff2" href="/_astro/ibm-plex-sans-latin-400-normal.TEST.woff2" crossorigin>"#), "{path}");
        assert!(html.contains(&format!(r#"<link rel="canonical" href="https://shrincs.review/node/{id}/">"#)), "{path}");
    }

    // Specific cross-check: FND-000001 links to its main /findings/FND-000001/ page and has typed links/backlinks.
    let fnd = api.send("GET", "/node/FND-000001/", &[("x-forwarded-for", "198.51.100.11")], "");
    let fnd_html = js::from_utf8(&fnd.body);
    assert!(fnd_html.contains(r#"<dt>Main page</dt><dd><a href="/findings/FND-000001/">/findings/FND-000001/</a></dd>"#));
    assert!(fnd_html.contains("REV-000001"));

    // Specific cross-check: TASK-000001 renders live task state & slots and pins table.
    let task = api.send("GET", "/node/TASK-000001/", &[("x-forwarded-for", "198.51.100.11")], "");
    let task_html = js::from_utf8(&task.body);
    assert!(task_html.contains("data-task-slots"));
    assert!(task_html.contains("data-pins"));
    assert!(task_html.contains("PIN-R0-bip"));
}

#[test]
fn redirects_missing_trailing_slash_and_fast_paths_404_without_touching_db() {
    let api = Api::on(&common::checkout().join("tests/fixtures/content"));

    // Missing trailing slash on valid ID -> 308 Permanent Redirect.
    let redir = api.send("GET", "/node/TASK-000001", &[("x-forwarded-for", "198.51.100.20")], "");
    assert_eq!(redir.status, 308);
    assert_eq!(hdr(&redir, "location"), Some("/node/TASK-000001/"));
    assert_eq!(hdr(&redir, "x-shrincs-render"), Some("rust-ssr"));

    // Invalid IDs (with or without slash) -> 404 HTML with 60s cache.
    for bad in ["/node/not-a-valid-id/", "/node/not-a-valid-id", "/node/A-1/", "/node/ABCDEF-1/", "/node/TASK_000001/"] {
        let r = api.send("GET", bad, &[("x-forwarded-for", "198.51.100.21")], "");
        assert_eq!(r.status, 404, "{bad}");
        assert_eq!(hdr(&r, "cache-control"), Some("public, max-age=60, s-maxage=60"), "{bad}");
        assert_eq!(hdr(&r, "x-shrincs-render"), Some("rust-ssr"), "{bad}");
    }

    // Valid-format unknown IDs -> O(1) 404 fast-path with 60s cache.
    for missing in ["/node/TASK-999999/", "/node/CON-does-not-exist/", "/node/FND-999999/"] {
        let r = api.send("GET", missing, &[("x-forwarded-for", "198.51.100.22")], "");
        assert_eq!(r.status, 404, "{missing}");
        assert_eq!(hdr(&r, "content-type"), Some("text/html; charset=utf-8"), "{missing}");
        assert_eq!(hdr(&r, "cache-control"), Some("public, max-age=60, s-maxage=60"), "{missing}");
        assert_eq!(hdr(&r, "x-shrincs-render"), Some("rust-ssr"), "{missing}");
    }

    // Sanity check regex boundaries directly.
    assert!(is_valid_node_id("TASK-000001"));
    assert!(is_valid_node_id("PIN-R0-bip"));
    assert!(is_valid_node_id("LEAD-auto-FND-000001-1"));
    assert!(!is_valid_node_id("A-1"));
    assert!(!is_valid_node_id("ABCDEF-1"));
    assert!(!is_valid_node_id("task-000001"));
    assert!(!is_valid_node_id("TASK-000001/../x"));
}

#[test]
fn ssr_assets_parser_rejects_unsafe_paths_and_wrong_schema() {
    let valid = br#"{"schema":"shrincs-ssr-assets/1","stylesheets":["/_astro/Base.abc.css","https://evil.example/x.css","/_astro/../secret.css"],"fonts":["/_astro/font.woff2","javascript:alert(1)"]}"#;
    let parsed = SsrAssets::parse(valid).expect("valid manifest");
    assert_eq!(parsed.stylesheets, vec!["/_astro/Base.abc.css"]);
    assert_eq!(parsed.fonts, vec!["/_astro/font.woff2"]);

    assert!(SsrAssets::parse(br#"{"schema":"wrong/1","stylesheets":["/_astro/Base.abc.css"],"fonts":[]}"#).is_none());
    assert!(SsrAssets::parse(br#"{"schema":"shrincs-ssr-assets/1","stylesheets":[],"fonts":[]}"#).is_none());
}
