//! CloudFront-cached SSR for `/node/:id/` detail pages (ADR 0050).
//!
//! Mirrors `site/src/layouts/Base.astro`, `site/src/components/NodeView.astro`,
//! `site/src/components/UntrustedText.astro`, `site/src/pages/node/[id].astro`,
//! and `checker/src/render.ts`.
use crate::{
    autoreview::{DesignationRow, public_designation},
    checker::{
        derive::{DeriveContext, derive_finding, derive_node_status, supersessions},
        follow_ups::{DerivedLead, derive_follow_ups},
        model::{RecordFile, RepoContent},
        policy::Policy,
    },
    context::{App, Ctx},
    http_client::{Base, Http, Stop},
    js,
    task_catalog::Loose,
    tasks::{LIVE_LEASE_SQL, derive_ctx, live_state},
    util::{Res, numbers},
};
use ammonia::{Builder as AmmoniaBuilder, UrlRelative, UrlRelativeEvaluate};
use parking_lot::RwLock;
use pulldown_cmark::{Event, Options, Parser, html as cmark_html};
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fmt::Write as _,
    path::Path,
    sync::{Arc, LazyLock},
    time::Duration,
};

/// Schema identifier for `/data/ssr-assets.json` emitted by `scripts/site/build.ts`.
pub const SSR_ASSETS_SCHEMA: &str = "shrincs-ssr-assets/1";

/// Valid `/node/<id>/` identifier pattern (matches CloudFront Function `node-viewer-request.js.tftpl`).
pub fn is_valid_node_id(id: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z]{2,5}-[A-Za-z0-9-]+$").unwrap());
    RE.is_match(id)
}

/// Canonical shrincs.review record identifier pattern matching `checker/src/render.ts` `RECORD_ID_RE`.
fn record_id_regex() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"\b(?:",
            r"ASK-\d{6,}|FND-\d{6,}|TASK-\d{6,}|REV-\d{6,}|DEC-\d{6,}|QST-\d{6,}|PRF-\d{6,}|TVS-\d{6,}|ADP-\d{6,}|",
            r"COV-(?:LSE-)?\d{6,}|",
            r"LEAD-(?:auto-[A-Za-z0-9-]+|\d{6,})|",
            r"GRV-(?:auto-[A-Za-z0-9-]+|\d{6,})|",
            r"PIN-(?:R\d+|EXT)-[A-Za-z0-9][A-Za-z0-9-]*|",
            r"EXP-\d{2,3}-[A-Za-z0-9][A-Za-z0-9-]*|",
            r"NTC-\d{4}-\d{2}-\d{2}-[A-Za-z0-9][A-Za-z0-9-]*|",
            r"(?:DIG|TOP|SPC|COD|CON|IMP)-[A-Za-z0-9][A-Za-z0-9-]*",
            r")\b",
        ))
        .unwrap()
    });
    &RE
}

fn exact_record_id_regex() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^(?:{})$", record_id_regex().as_str())).unwrap());
    &RE
}

// ---- SSR asset manifest (/data/ssr-assets.json) --------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SsrAssets {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub stylesheets: Vec<String>,
    #[serde(default)]
    pub fonts: Vec<String>,
}

impl Default for SsrAssets {
    fn default() -> Self {
        Self {
            schema: SSR_ASSETS_SCHEMA.to_owned(),
            stylesheets: vec!["/_astro/Base.css".to_owned(), "/_astro/pages-b.css".to_owned()],
            fonts: vec![],
        }
    }
}

fn is_safe_asset_href(href: &str, allowed_exts: &[&str]) -> bool {
    static SAFE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/(?:_astro|fonts)/[A-Za-z0-9._/-]+$").unwrap());
    !href.contains("..") && SAFE.is_match(href) && allowed_exts.iter().any(|ext| href.ends_with(ext))
}

impl SsrAssets {
    /// Parse and validate `/data/ssr-assets.json`, rejecting invalid schema or unsafe asset URLs.
    pub fn parse(bytes: &[u8]) -> Option<SsrAssets> {
        let parsed: SsrAssets = serde_json::from_slice(bytes).ok()?;
        if parsed.schema != SSR_ASSETS_SCHEMA {
            return None;
        }
        let stylesheets: Vec<String> = parsed.stylesheets.into_iter().filter(|h| is_safe_asset_href(h, &[".css"])).collect();
        let fonts: Vec<String> = parsed.fonts.into_iter().filter(|h| is_safe_asset_href(h, &[".woff2", ".woff"])).collect();
        if stylesheets.is_empty() {
            return None;
        }
        Some(SsrAssets { schema: parsed.schema, stylesheets, fonts })
    }
}

#[derive(Default)]
struct SsrAssetStore {
    inner: RwLock<SsrAssetState>,
}

struct SsrAssetState {
    assets: Arc<SsrAssets>,
    etag: Option<String>,
}

impl Default for SsrAssetState {
    fn default() -> Self {
        Self { assets: Arc::new(SsrAssets::default()), etag: None }
    }
}

pub fn get_ssr_assets(app: &App) -> Arc<SsrAssets> {
    app.state.get(SsrAssetStore::default).inner.read().assets.clone()
}

pub fn set_ssr_assets(app: &App, assets: SsrAssets) {
    let store = app.state.get(SsrAssetStore::default);
    store.inner.write().assets = Arc::new(assets);
}

pub fn load_ssr_assets_from_file(app: &App, path: &Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else { return false };
    let Some(assets) = SsrAssets::parse(&bytes) else { return false };
    set_ssr_assets(app, assets);
    true
}

/// Poll `{base}/data/ssr-assets.json` every 60 s using conditional `If-None-Match` ETag requests.
pub fn spawn_ssr_assets_poller(app: Arc<App>, base: Base, proxy: HashMap<String, String>, stop: Stop) {
    let Ok(http) = Http::new(vec![base.clone()], proxy) else { return };
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                () = stop.wait() => break,
                _ = interval.tick() => {}
            }
            let store = app.state.get(SsrAssetStore::default);
            let current_etag = store.inner.read().etag.clone();
            let url = base.at("/data/ssr-assets.json");
            let mut req = http.request(reqwest::Method::GET, &url).header("accept", "application/json");
            if let Some(etag) = &current_etag {
                req = req.header("if-none-match", etag);
            }
            let resp = tokio::select! {
                biased;
                () = stop.wait() => break,
                res = tokio::time::timeout(Duration::from_secs(10), req.send()) => res,
            };
            let Ok(Ok(mut resp)) = resp else { continue };
            if resp.status().as_u16() == 304 || !resp.status().is_success() {
                continue;
            }
            const MAX_ASSETS_BYTES: usize = 64 * 1024;
            if resp.content_length().is_some_and(|n| n > MAX_ASSETS_BYTES as u64) {
                continue;
            }
            let next_etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).map(str::to_owned);
            let mut bytes = Vec::new();
            let read_ok = tokio::time::timeout(Duration::from_secs(10), async {
                while let Some(chunk) = resp.chunk().await? {
                    if bytes.len().saturating_add(chunk.len()) > MAX_ASSETS_BYTES {
                        return Ok::<bool, reqwest::Error>(false);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(true)
            })
            .await;
            if !matches!(read_ok, Ok(Ok(true))) {
                continue;
            }
            if let Some(assets) = SsrAssets::parse(&bytes) {
                let mut guard = store.inner.write();
                guard.assets = Arc::new(assets);
                guard.etag = next_etag;
            }
        }
    });
}

// ---- XSS-proof Markdown sanitizer & record ID linkifier (matching checker/src/render.ts) ---------------------------

struct SafeRelativeUrl;

impl UrlRelativeEvaluate<'_> for SafeRelativeUrl {
    fn evaluate<'a>(&self, url: &'a str) -> Option<Cow<'a, str>> {
        if let Some(frag) = url.strip_prefix('#') {
            if frag.is_empty() {
                return None;
            }
            if frag.starts_with("ugc-") {
                return Some(Cow::Borrowed(url));
            }
            return Some(Cow::Owned(format!("#ugc-{frag}")));
        }
        if url.starts_with('/') && !url.starts_with("//") {
            return Some(Cow::Borrowed(url));
        }
        None
    }
}

fn sanitizer() -> &'static AmmoniaBuilder<'static> {
    static BUILDER: LazyLock<AmmoniaBuilder<'static>> = LazyLock::new(|| {
        let tags: HashSet<&'static str> = [
            "h1", "h2", "h3", "h4", "h5", "h6", "br", "b", "i", "strong", "em", "a", "pre", "code", "tt", "div", "ins",
            "del", "sup", "sub", "p", "ol", "ul", "table", "thead", "tbody", "tfoot", "blockquote", "dl", "dt", "dd",
            "kbd", "q", "samp", "var", "hr", "ruby", "rt", "rp", "li", "tr", "td", "th", "s", "strike", "summary",
            "details", "caption", "figure", "figcaption", "abbr", "bdo", "cite", "dfn", "mark", "small", "span", "time",
            "wbr", "section",
        ]
        .into_iter()
        .collect();
        let schemes: HashSet<&'static str> = ["http", "https", "mailto"].into_iter().collect();
        let generic_attrs: HashSet<&'static str> = ["id", "title", "dir", "lang"].into_iter().collect();
        let mut tag_attrs: HashMap<&'static str, HashSet<&'static str>> = HashMap::new();
        tag_attrs.insert("a", ["href"].into_iter().collect());
        tag_attrs.insert("th", ["align", "colspan", "rowspan", "scope"].into_iter().collect());
        tag_attrs.insert("td", ["align", "colspan", "rowspan", "scope"].into_iter().collect());
        tag_attrs.insert("ol", ["start", "reversed"].into_iter().collect());
        tag_attrs.insert("li", ["value"].into_iter().collect());
        tag_attrs.insert("blockquote", ["cite"].into_iter().collect());
        tag_attrs.insert("q", ["cite"].into_iter().collect());
        tag_attrs.insert("time", ["datetime"].into_iter().collect());
        tag_attrs.insert("abbr", ["title"].into_iter().collect());

        let mut b = AmmoniaBuilder::empty();
        b.tags(tags)
            .clean_content_tags(["script", "style", "iframe", "form", "object", "embed", "svg", "math"].into_iter().collect())
            .generic_attributes(generic_attrs)
            .tag_attributes(tag_attrs)
            .url_schemes(schemes)
            .url_relative(UrlRelative::Custom(Box::new(SafeRelativeUrl)))
            .link_rel(Some("ugc nofollow noopener"))
            .id_prefix(Some("ugc-"));
        b
    });
    &BUILDER
}

pub fn safe_internal_href(href: Option<&str>) -> Option<&str> {
    let h = href?;
    (h.starts_with('/') && !h.starts_with("//")).then_some(h)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextLinkSegment {
    pub text: String,
    pub href: Option<String>,
}

/// Split plain text into runs of text and safe internal record links (mirrors `checker/src/render.ts` `splitTextWithRecordLinks`).
pub fn split_text_with_record_links(text: &str, resolve_href: Option<&dyn Fn(&str) -> Option<String>>) -> Vec<TextLinkSegment> {
    if text.is_empty() {
        return vec![];
    }
    let Some(resolve) = resolve_href else {
        return vec![TextLinkSegment { text: text.to_owned(), href: None }];
    };
    let mut out = Vec::new();
    let mut last = 0;
    for m in record_id_regex().find_iter(text) {
        let id = m.as_str();
        let start = m.start();
        let end = m.end();
        if start > 0 {
            let before = text[..start].chars().next_back().unwrap_or('\0');
            if matches!(before, '/' | '=' | '#' | '.') {
                continue;
            }
        }
        let Some(href) = resolve(id).filter(|h| safe_internal_href(Some(h.as_str())).is_some()) else {
            continue;
        };
        if start > last {
            out.push(TextLinkSegment { text: text[last..start].to_owned(), href: None });
        }
        out.push(TextLinkSegment { text: id.to_owned(), href: Some(href) });
        last = end;
    }
    if last == 0 {
        return vec![TextLinkSegment { text: text.to_owned(), href: None }];
    }
    if last < text.len() {
        out.push(TextLinkSegment { text: text[last..].to_owned(), href: None });
    }
    out
}

/// Render untrusted Markdown to safe HTML matching `checker/src/render.ts`.
///
/// 1. Parses GFM (`tables`, `strikethrough`, `tasklists`, `footnotes`) with `pulldown-cmark`.
/// 2. Drops `Event::Html`, `Event::InlineHtml`, and `Event::TaskListMarker` — never passes raw HTML through.
/// 3. Runs output through `ammonia` strict allowlist (`http`/`https`/`mailto` only, `rel="ugc nofollow noopener"`,
///    `ugc-` ID prefix, no `img`/`input`/`style`/`script`/`iframe`/`form`).
/// 4. Optionally linkifies canonical SHRINCS record IDs outside `<a>` and `<pre>` (including exact-match `<code>ID</code>`).
pub fn render_markdown(md: &str, resolve_href: Option<&dyn Fn(&str) -> Option<String>>) -> String {
    if md.trim().is_empty() {
        return String::new();
    }
    // Replace NUL bytes matching CommonMark/remark security behavior.
    let cleaned: Cow<'_, str> = if md.contains('\0') { Cow::Owned(md.replace('\0', "\u{FFFD}")) } else { Cow::Borrowed(md) };
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES;
    let parser = Parser::new_ext(&cleaned, opts).filter(|ev| !matches!(ev, Event::Html(_) | Event::InlineHtml(_) | Event::TaskListMarker(_)));
    let mut raw_html = String::with_capacity(cleaned.len() + 64);
    cmark_html::push_html(&mut raw_html, parser);
    let safe_html = sanitizer().clean(&raw_html).to_string();
    match resolve_href {
        Some(resolve) => linkify_record_ids_html(&safe_html, resolve),
        None => safe_html,
    }
}

/// Token-aware post-pass over `ammonia`-serialized HTML to linkify canonical record IDs.
fn linkify_record_ids_html(html: &str, resolve_href: &dyn Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(html.len() + 64);
    let bytes = html.as_bytes();
    let mut i = 0;
    let mut a_depth: usize = 0;
    let mut pre_depth: usize = 0;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let Some(rel_end) = html[i..].find('>') else {
                out.push_str(&html[i..]);
                break;
            };
            let end = i + rel_end + 1;
            let tag = &html[i..end];
            let name = html_tag_name(tag);
            let is_closing = tag.starts_with("</");

            // Handle exact-match inline `<code>ID</code>` outside `<a>` and `<pre>`.
            if !is_closing && name == "code" && a_depth == 0 && pre_depth == 0 {
                if let Some(close_rel) = html[end..].find("</code>") {
                    let inner = &html[end..end + close_rel];
                    if !inner.contains('<') {
                        let trimmed = inner.trim();
                        if exact_record_id_regex().is_match(trimmed) {
                            if let Some(href) = resolve_href(trimmed).filter(|h| safe_internal_href(Some(h.as_str())).is_some()) {
                                let _ = write!(
                                    out,
                                    r#"<a href="{}" class="id-ref mono" data-record-ref="{}">{tag}{inner}</code></a>"#,
                                    esc_attr(&href),
                                    esc_attr(trimmed),
                                );
                                i = end + close_rel + "</code>".len();
                                continue;
                            }
                        }
                    }
                }
            }

            if name == "a" {
                if is_closing { a_depth = a_depth.saturating_sub(1); } else { a_depth += 1; }
            } else if name == "pre" {
                if is_closing { pre_depth = pre_depth.saturating_sub(1); } else { pre_depth += 1; }
            }
            out.push_str(tag);
            i = end;
        } else {
            let next_tag = html[i..].find('<').map_or(bytes.len(), |p| i + p);
            let text = &html[i..next_tag];
            if a_depth > 0 || pre_depth > 0 {
                out.push_str(text);
            } else {
                linkify_html_text_chunk(text, resolve_href, &mut out);
            }
            i = next_tag;
        }
    }
    out
}

fn html_tag_name(tag: &str) -> &str {
    let s = tag.strip_prefix("</").or_else(|| tag.strip_prefix('<')).unwrap_or(tag);
    let end = s.find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/').unwrap_or(s.len());
    &s[..end]
}

fn linkify_html_text_chunk(text: &str, resolve_href: &dyn Fn(&str) -> Option<String>, out: &mut String) {
    let mut last = 0;
    for m in record_id_regex().find_iter(text) {
        let id = m.as_str();
        let start = m.start();
        let end = m.end();
        if start > 0 {
            let before = text[..start].chars().next_back().unwrap_or('\0');
            if matches!(before, '/' | '=' | '#' | '.') {
                continue;
            }
        }
        let Some(href) = resolve_href(id).filter(|h| safe_internal_href(Some(h.as_str())).is_some()) else {
            continue;
        };
        out.push_str(&text[last..start]);
        let _ = write!(
            out,
            r#"<a href="{}" class="id-ref mono" data-record-ref="{}">{}</a>"#,
            esc_attr(&href),
            esc_attr(id),
            esc_html(id),
        );
        last = end;
    }
    out.push_str(&text[last..]);
}

// ---- Escaping & formatting helpers (matching site/src/lib/work.ts, format.ts, nav.ts) ------------------------------

pub fn esc_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn esc_attr(s: &str) -> String {
    esc_html(s)
}

fn field_label(key: &str) -> String {
    static ACRONYMS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(pr|id|url|api|bip)\b").unwrap());
    static SEP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[_-]+").unwrap());
    let spaced = SEP.replace_all(key, " ");
    let trimmed = spaced.trim();
    if trimmed.is_empty() {
        return key.to_owned();
    }
    let words = ACRONYMS.replace_all(trimmed, |caps: &regex::Captures| caps[1].to_ascii_uppercase());
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => key.to_owned(),
    }
}

fn is_timestamp(s: &str) -> bool {
    static TS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$").unwrap());
    TS.is_match(s.trim())
}

fn format_utc_time(raw: &str) -> (String, String) {
    static DATE_ONLY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
    let trimmed = raw.trim();
    if DATE_ONLY.is_match(trimmed) {
        return (trimmed.to_owned(), trimmed.to_owned());
    }
    let Some(ms) = js::parse_date(trimmed) else {
        return (raw.to_owned(), raw.to_owned());
    };
    let iso = js::iso(ms);
    // `js::iso` emits `YYYY-MM-DDTHH:MM:SS.mmmZ`. Strip milliseconds to match `site/src/lib/format.ts`.
    if iso.len() >= 19 {
        let date = &iso[0..10];
        let hm = &iso[11..16];
        let sec = &iso[17..19];
        (format!("{date}T{hm}:{sec}Z"), format!("{date} {hm} UTC"))
    } else {
        (raw.to_owned(), raw.to_owned())
    }
}

fn render_time(iso: &str) -> String {
    let (dt, text) = format_utc_time(iso);
    format!(r#"<time datetime="{}" class="time">{}</time>"#, esc_attr(&dt), esc_html(&text))
}

fn next_fence(open: Option<&str>, line: &str) -> Option<String> {
    static FENCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^ {0,3}(`{3,}|~{3,})(.*)$").unwrap());
    let Some(caps) = FENCE.captures(line) else {
        return open.map(str::to_owned);
    };
    let marker = &caps[1];
    let rest = &caps[2];
    if let Some(prev) = open {
        if marker.starts_with(prev) && rest.trim().is_empty() {
            return None;
        }
        return Some(prev.to_owned());
    }
    if marker.starts_with('`') && rest.contains('`') {
        return None;
    }
    Some(marker.to_owned())
}

/// Shift contributor headings so the highest lands on `top` (keeping strictly one `<h1>` per page; matches `site/src/lib/work.ts`).
pub fn fit_headings(md: &str, top: usize, title: Option<&str>) -> String {
    static ATX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^( {0,3})(#{1,6})([ \t]|$)").unwrap());
    static TRAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+#+[ \t]*$").unwrap());
    if !md.contains('#') {
        return md.to_owned();
    }
    let mut lines: Vec<&str> = md.split('\n').collect();
    if let Some(title) = title {
        if let Some(first) = lines.iter().position(|l| !l.trim().is_empty()) {
            if ATX.is_match(lines[first]) {
                let stripped = ATX.replace(lines[first], "");
                let plain = TRAIL.replace(&stripped, "").replace(['*', '_', '`'], "").trim().to_lowercase();
                let want = title.replace(['*', '_', '`'], "").trim().to_lowercase();
                if plain == want {
                    lines.remove(first);
                }
            }
        }
    }
    let mut fence: Option<String> = None;
    let mut min_level = 7usize;
    let mut heading_indices = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        fence = next_fence(fence.as_deref(), line);
        if fence.is_some() {
            continue;
        }
        if let Some(caps) = ATX.captures(line) {
            heading_indices.push(i);
            min_level = min_level.min(caps[2].len());
        }
    }
    let shift = top.saturating_sub(min_level);
    if shift == 0 {
        return lines.join("\n");
    }
    let mut out = String::with_capacity(md.len().saturating_add(heading_indices.len() * shift));
    let mut h_cursor = 0usize;
    for (i, line) in lines.iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        if heading_indices.get(h_cursor) == Some(&i) {
            h_cursor += 1;
            let replaced = ATX.replace(line, |caps: &regex::Captures| {
                let level = (caps[2].len() + shift).min(6);
                format!("{}{}{}", &caps[1], "#".repeat(level), &caps[3])
            });
            out.push_str(&replaced);
        } else {
            out.push_str(line);
        }
    }
    out
}

// ---- Navigation (matching site/src/lib/nav.ts) ---------------------------------------------------------------------

struct NavEntry {
    id: &'static str,
    label: &'static str,
    href: &'static str,
}

const NAV: &[NavEntry] = &[
    NavEntry { id: "findings", label: "Findings", href: "/findings/" },
    NavEntry { id: "misalignment", label: "Misalignment", href: "/misalignment/" },
    NavEntry { id: "atlas", label: "Atlas", href: "/atlas/" },
    NavEntry { id: "graph", label: "Graph", href: "/atlas/graph/" },
    NavEntry { id: "board", label: "Board", href: "/board/" },
    NavEntry { id: "leaderboard", label: "Leaderboard", href: "/leaderboards/" },
    NavEntry { id: "shrincs", label: "What is SHRINCS?", href: "/shrincs/" },
    NavEntry { id: "join", label: "Join", href: "/join/" },
    NavEntry { id: "about", label: "About", href: "/about/" },
];

fn nav_entry_for_node(id: &str) -> &'static NavEntry {
    let prefix = id.split('-').next().unwrap_or("");
    let nav_id = match prefix {
        "TASK" | "REV" => "board",
        "SPC" | "CON" | "PIN" | "IMP" | "COD" => "shrincs",
        _ => "findings",
    };
    NAV.iter().find(|e| e.id == nav_id).unwrap_or(&NAV[0])
}

// ---- In-memory NodeIndex (cached once per RepoContent in repo.memo) ------------------------------------------------

#[derive(Clone)]
struct DeclaredLink {
    typ: String,
    target: String,
    note: Option<String>,
}

#[derive(Clone)]
struct ShownLink {
    label: String,
    other: String,
    note: Option<String>,
}

#[derive(Clone)]
pub struct IndexedNode {
    pub id: String,
    pub typ: String,
    pub title: String,
    pub summary: String,
    pub path: String,
    pub record: Arc<RecordFile>,
    links: Vec<DeclaredLink>,
    pub authors: Vec<i64>,
    pub created: String,
    pub finding_bundle_idx: Option<usize>,
}

pub struct NodeIndex {
    pub nodes: FxHashMap<String, IndexedNode>,
    backlinks: FxHashMap<String, Vec<ShownLink>>,
    coverage_by_record: FxHashMap<String, Vec<String>>,
    follow_ups_by_source: FxHashMap<String, Vec<DerivedLead>>,
    follow_up_by_id: FxHashMap<String, DerivedLead>,
    finding_ids: FxHashSet<String>,
    people_logins: HashMap<i64, String>,
    reviews_by_subject: FxHashMap<String, Vec<Arc<RecordFile>>>,
    decisions_by_subject: FxHashMap<String, Vec<Arc<RecordFile>>>,
    baseline_current: String,
}

struct NodeIndexCache(Arc<NodeIndex>);

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty() && !s.contains('/') && !s.contains('\\') && s != "." && s != ".." && !s.contains('\0')
}

fn inverse_link_name(policy: &Policy, typ: &str) -> String {
    policy
        .at(&["linkTypes", "types", typ, "inverse"])
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{typ} (inverse)"))
}

fn is_target_declared_link(policy: &Policy, typ: &str) -> bool {
    policy.at(&["linkTypes", "types", typ, "declared_on"]).and_then(Value::as_str) == Some("target")
}

fn has_lead_page(f: &DerivedLead) -> bool {
    f.promoted_to.is_some() || !f.source.starts_with("GRV-")
}

impl NodeIndex {
    pub fn of(repo: &Arc<RepoContent>, policy: &Policy) -> Arc<NodeIndex> {
        repo.memo.get(|| NodeIndexCache(Arc::new(NodeIndex::build(repo, policy)))).0.clone()
    }

    fn build(repo: &RepoContent, policy: &Policy) -> NodeIndex {
        let mut nodes: FxHashMap<String, IndexedNode> = FxHashMap::default();
        let mut finding_ids: FxHashSet<String> = FxHashSet::default();

        let mut add = |rec: &Arc<RecordFile>, default_type: &str, extra: Vec<(&str, String)>, bundle_idx: Option<usize>| {
            let id = rec.id();
            if !is_safe_segment(id) || nodes.contains_key(id) {
                return;
            }
            let mut links: Vec<DeclaredLink> = rec
                .get("links")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|v| {
                    let typ = v.get("type")?.as_str()?.to_owned();
                    let target = v.get("target")?.as_str()?.to_owned();
                    let note = v.get("note").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
                    Some(DeclaredLink { typ, target, note })
                })
                .collect();
            for (typ, target) in extra {
                if !target.is_empty() && !links.iter().any(|l| l.typ == typ && l.target == target) {
                    links.push(DeclaredLink { typ: typ.to_owned(), target, note: None });
                }
            }
            let typ = rec.str("type").filter(|s| !s.is_empty()).unwrap_or(default_type).to_owned();
            let title = rec.str("title").filter(|s| !s.is_empty()).unwrap_or(id).to_owned();
            let summary = rec.str("summary").unwrap_or("").to_owned();
            let created = rec.str("created").or_else(|| rec.str("date_pinned")).unwrap_or("").to_owned();
            nodes.insert(
                id.to_owned(),
                IndexedNode {
                    id: id.to_owned(),
                    typ,
                    title,
                    summary,
                    path: rec.path.clone(),
                    record: rec.clone(),
                    links,
                    authors: rec.authors(),
                    created,
                    finding_bundle_idx: bundle_idx,
                },
            );
        };

        for p in &repo.pins {
            add(p, "baseline-pin", vec![], None);
        }
        for n in &repo.nodes {
            add(n, "concept", vec![], None);
        }
        for t in &repo.tasks {
            let extra = t.strings("targets").into_iter().map(|tgt| ("about", tgt)).collect();
            add(t, "task", extra, None);
        }
        for (idx, b) in repo.findings.iter().enumerate() {
            let fid = b.finding.id().to_owned();
            if is_safe_segment(&fid) {
                finding_ids.insert(fid.clone());
            }
            let extra = b.finding.strings("targets").into_iter().map(|tgt| ("about", tgt)).collect();
            add(&b.finding, "finding", extra, Some(idx));
            for r in &b.reviews {
                let subj = r.str("subject").unwrap_or(&fid).to_owned();
                add(r, "review", vec![("reviews", subj)], None);
            }
            for d in &b.decisions {
                let subj = d.str("subject").unwrap_or(&fid).to_owned();
                add(d, "decision", vec![("about", subj)], None);
            }
        }
        for r in &repo.reviews {
            let extra = r.str("subject").map(|s| vec![("reviews", s.to_owned())]).unwrap_or_default();
            add(r, "review", extra, None);
        }
        for d in &repo.decisions {
            let extra = d.str("subject").map(|s| vec![("about", s.to_owned())]).unwrap_or_default();
            add(d, "decision", extra, None);
        }
        for l in &repo.leads {
            let extra = l.strings("source_questions").into_iter().map(|q| ("derived-from", q)).collect();
            add(l, "lead", extra, None);
        }
        for g in &repo.graveyard {
            let extra = g.str("subject").map(|s| vec![("about", s.to_owned())]).unwrap_or_default();
            add(g, "graveyard", extra, None);
        }
        for c in &repo.coverage {
            add(c, "coverage", vec![], None);
        }

        // Precompute incoming backlinks.
        let mut backlinks: FxHashMap<String, Vec<ShownLink>> = FxHashMap::default();
        for node in nodes.values() {
            for l in &node.links {
                let on_target = is_target_declared_link(policy, &l.typ);
                let label = if on_target { l.typ.clone() } else { inverse_link_name(policy, &l.typ) };
                backlinks.entry(l.target.clone()).or_default().push(ShownLink {
                    label,
                    other: node.id.clone(),
                    note: l.note.clone(),
                });
            }
        }
        for list in backlinks.values_mut() {
            list.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.other.cmp(&b.other)));
        }

        // Precompute coverage references.
        let mut coverage_by_record: FxHashMap<String, Vec<String>> = FxHashMap::default();
        for c in &repo.coverage {
            let cid = c.id();
            if cid.is_empty() {
                continue;
            }
            let mut seen = HashSet::new();
            for key in c.str("task").into_iter().map(str::to_owned).chain(c.strings("targets")).chain(c.strings("findings")) {
                if !key.is_empty() && seen.insert(key.clone()) {
                    coverage_by_record.entry(key).or_default().push(cid.to_owned());
                }
            }
        }

        // Precompute follow-ups.
        let derived_follow_ups = derive_follow_ups(repo);
        let mut follow_up_by_id: FxHashMap<String, DerivedLead> = FxHashMap::default();
        let mut follow_ups_by_source: FxHashMap<String, Vec<DerivedLead>> = FxHashMap::default();
        for f in derived_follow_ups {
            follow_up_by_id.insert(f.id.clone(), f.clone());
            follow_ups_by_source.entry(f.source.clone()).or_default().push(f);
        }

        // Precompute reviews & decisions by subject.
        let mut reviews_by_subject: FxHashMap<String, Vec<Arc<RecordFile>>> = FxHashMap::default();
        for r in repo.reviews.iter().chain(repo.findings.iter().flat_map(|b| &b.reviews)) {
            if let Some(subj) = r.str("subject").filter(|s| !s.is_empty()) {
                reviews_by_subject.entry(subj.to_owned()).or_default().push(r.clone());
            }
        }
        let mut decisions_by_subject: FxHashMap<String, Vec<Arc<RecordFile>>> = FxHashMap::default();
        for d in &repo.decisions {
            if let Some(subj) = d.str("subject").filter(|s| !s.is_empty()) {
                decisions_by_subject.entry(subj.to_owned()).or_default().push(d.clone());
            }
        }

        // People logins from repo & governance.
        let mut people_logins: HashMap<i64, String> = HashMap::new();
        for f in &repo.people {
            let id = f
                .get("id")
                .and_then(|v| v.as_i64().or_else(|| v.as_str()?.strip_prefix('u').unwrap_or(v.as_str()?).parse().ok()))
                .or_else(|| f.path.rsplit('/').next()?.strip_prefix('u')?.strip_suffix(".md")?.parse().ok());
            if let (Some(id), Some(login)) = (id, f.str("login").filter(|l| !l.is_empty())) {
                people_logins.entry(id).or_insert_with(|| login.to_owned());
            }
        }
        for m in repo.governance.maintainers.iter().chain(&repo.governance.badges).chain(&repo.governance.org_admins) {
            if !m.login.is_empty() {
                people_logins.entry(m.id).or_insert_with(|| m.login.clone());
            }
        }
        for imp in &repo.governance.implementers {
            if !imp.login.is_empty() {
                people_logins.entry(imp.id).or_insert_with(|| imp.login.clone());
            }
        }

        NodeIndex {
            nodes,
            backlinks,
            coverage_by_record,
            follow_ups_by_source,
            follow_up_by_id,
            finding_ids,
            people_logins,
            reviews_by_subject,
            decisions_by_subject,
            baseline_current: repo.baseline_current.clone(),
        }
    }

    pub fn href_for(&self, id: &str) -> Option<String> {
        if id.starts_with("LEAD-auto-") {
            let f = self.follow_up_by_id.get(id)?;
            return if has_lead_page(f) { Some(format!("/leads/{id}/")) } else { self.href_for(&f.source) };
        }
        if id.starts_with("FND-") && id[4..].bytes().all(|b| b.is_ascii_digit()) && !id[4..].is_empty() {
            return self.finding_ids.contains(id).then(|| format!("/findings/{id}/"));
        }
        if id.starts_with("QST-") && id[4..].bytes().all(|b| b.is_ascii_digit()) && !id[4..].is_empty() {
            return self.nodes.contains_key(id).then(|| format!("/questions/{id}/"));
        }
        if id.starts_with("LEAD-") && self.nodes.contains_key(id) {
            return Some(format!("/leads/{id}/"));
        }
        if let Some(rest) = id.strip_prefix('u') {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                return Some(format!("/people/{id}/"));
            }
        }
        if self.nodes.contains_key(id) {
            return Some(format!("/node/{id}/"));
        }
        None
    }

    fn outgoing_grouped(&self, id: &str, policy: &Policy) -> BTreeMap<String, Vec<ShownLink>> {
        let mut out: BTreeMap<String, Vec<ShownLink>> = BTreeMap::new();
        let Some(node) = self.nodes.get(id) else { return out };
        for l in &node.links {
            let on_target = is_target_declared_link(policy, &l.typ);
            let label = if on_target { inverse_link_name(policy, &l.typ) } else { l.typ.clone() };
            out.entry(label.clone()).or_default().push(ShownLink { label, other: l.target.clone(), note: l.note.clone() });
        }
        out
    }

    fn backlinks_grouped(&self, id: &str) -> BTreeMap<String, Vec<ShownLink>> {
        let mut out: BTreeMap<String, Vec<ShownLink>> = BTreeMap::new();
        for b in self.backlinks.get(id).into_iter().flatten() {
            out.entry(b.label.clone()).or_default().push(b.clone());
        }
        out
    }
}

// ---- Live SQLite enrichment (only called after O(1) NodeIndex lookup succeeds) -------------------------------------

struct LiveTaskInfo {
    kind: String,
    state: String,
    slots: i64,
    active: i64,
    fulfilled: i64,
    holders: Vec<(i64, String, String)>,
}

fn load_live_task(ctx: &Ctx, node: &IndexedNode, baseline_current: &str) -> Res<Option<LiveTaskInfo>> {
    if node.typ != "task" {
        return Ok(None);
    }
    let kind = node.record.str("kind").unwrap_or("").to_owned();
    let row = ctx.db.get::<(String, Loose)>("SELECT base_state, slots FROM tasks WHERE id = ?", [&node.id])?;
    let (base_state, slots) = match row {
        Some((base, slots)) => (base, slots.slots()),
        None => {
            let fallback = if js::truthy(node.record.get("retired")) {
                "retired"
            } else if js::truthy(node.record.get("paused")) {
                "paused"
            } else if node.record.str("baseline").is_some_and(|b| !b.is_empty() && b != baseline_current) {
                "stale-baseline"
            } else {
                "open"
            };
            let s = node.record.get("slots").and_then(Value::as_f64).unwrap_or(1.0);
            (fallback.to_owned(), s)
        }
    };
    let now_iso = ctx.now_iso();
    let active = ctx.db.count(
        &format!("SELECT COUNT(*) FROM leases l CROSS JOIN (SELECT ?1 AS now) clock WHERE l.task = ?2 AND {LIVE_LEASE_SQL}"),
        rusqlite::params![&now_iso, &node.id],
    )?;
    let fulfilled = ctx.db.count("SELECT COUNT(*) FROM leases WHERE task = ? AND state = 'fulfilled'", [&node.id])?;
    let holders = ctx.db.all::<(i64, String, String)>(
        &format!(
            "SELECT l.holder, COALESCE(p.login, ''), l.id
             FROM leases l
             LEFT JOIN people p ON p.id = l.holder
             CROSS JOIN (SELECT ?1 AS now) clock
             WHERE l.task = ?2 AND {LIVE_LEASE_SQL}
             ORDER BY l.issued_at ASC, l.id ASC"
        ),
        rusqlite::params![&now_iso, &node.id],
    )?;
    let state = live_state(
        ctx,
        &node.id,
        &base_state,
        slots,
        Some(crate::tasks::SlotCounts { active, fulfilled }),
        None,
    )?;
    Ok(Some(LiveTaskInfo { kind, state, slots: slots as i64, active, fulfilled, holders }))
}

fn load_designation(ctx: &Ctx, id: &str) -> Res<Option<Value>> {
    let row = ctx.db.get::<DesignationRow>("SELECT * FROM designations WHERE object = ?", [id])?;
    row.map(|r| public_designation(&r, None, false)).transpose()
}

fn login_for(ctx: &Ctx, index: &NodeIndex, person_id: i64, db_cache: &mut HashMap<i64, String>) -> String {
    if let Some(login) = index.people_logins.get(&person_id) {
        return login.clone();
    }
    if let Some(login) = db_cache.get(&person_id) {
        return login.clone();
    }
    let found = ctx
        .db
        .get::<String>("SELECT login FROM people WHERE id = ?", [person_id])
        .ok()
        .flatten()
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| format!("u{person_id}"));
    db_cache.insert(person_id, found.clone());
    found
}

fn derive_status(ctx: &Ctx, repo: &Arc<RepoContent>, index: &NodeIndex, node: &IndexedNode) -> (Option<String>, bool) {
    const NOINDEX_STATES: &[&str] = &["intake", "intake-rejected", "withdrawn", "refuted"];
    let dctx: Option<DeriveContext> = derive_ctx(ctx, Some(repo)).ok();
    if let Some(bundle_idx) = node.finding_bundle_idx {
        if let Some(dctx) = &dctx {
            if let Ok(outcome) = derive_finding(&repo.findings[bundle_idx], dctx) {
                let noindex = NOINDEX_STATES.contains(&outcome.state.as_str());
                return (Some(outcome.state), noindex);
            }
        }
        return (None, false);
    }
    static STATUS_PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(CON|SPC|COD|IMP|QST|EXP|TVS|ADP|PRF|GRV|DIG|TOP|DOS)-").unwrap());
    if !STATUS_PREFIX.is_match(&node.id) {
        return (None, false);
    }
    if let Some(dctx) = &dctx {
        let sups = supersessions(repo, Some(dctx)).ok();
        let sup_list = sups.as_ref().and_then(|m| m.get(&node.id)).map(Vec::as_slice).unwrap_or(&[]);
        let revs = index.reviews_by_subject.get(&node.id).map(Vec::as_slice).unwrap_or(&[]);
        let decs = index.decisions_by_subject.get(&node.id).map(Vec::as_slice).unwrap_or(&[]);
        if let Ok(status) = derive_node_status(&node.record, revs, dctx, sup_list, decs) {
            return (Some(status.to_owned()), false);
        }
    }
    let fallback = if node.record.get("deprecated") == Some(&Value::Bool(true)) { "deprecated" } else { "draft" };
    (Some(fallback.to_owned()), false)
}

// ---- HTML component rendering --------------------------------------------------------------------------------------

fn render_state_label(state: &str, prefix: &str) -> String {
    let cls = match state {
        "accepted" | "verified" | "ok" | "operational" | "matched" => "tag-good",
        "down" | "mismatched" => "tag-bad",
        _ => "tag-state",
    };
    format!(
        r#"<span class="tag {cls}" data-state="{}"><span class="sr-only">{}: </span>{}</span>"#,
        esc_attr(state),
        esc_html(prefix),
        esc_html(state),
    )
}

fn render_ref(index: &NodeIndex, id: &str, with_title: bool) -> String {
    let mut out = match index.href_for(id) {
        Some(href) => format!(r#"<a href="{}" class="mono">{}</a>"#, esc_attr(&href), esc_html(id)),
        None => format!(r#"<span class="mono">{}</span>"#, esc_html(id)),
    };
    if with_title {
        if let Some(title) = index.nodes.get(id).map(|n| n.title.as_str()).filter(|t| *t != id && !t.is_empty()) {
            let _ = write!(out, r#"<span>: <span class="verbatim">{}</span></span>"#, esc_html(title));
        }
    }
    out
}

fn render_person(ctx: &Ctx, index: &NodeIndex, id: i64, db_cache: &mut HashMap<i64, String>) -> String {
    let login = login_for(ctx, index, id, db_cache);
    let key = if login.starts_with('u') && login[1..].bytes().all(|b| b.is_ascii_digit()) { login.clone() } else { format!("u{id}") };
    format!(r#"<a href="/people/{}/" data-person="{id}">{}</a>"#, esc_attr(&key), esc_html(&login))
}

fn render_agent(agent: &Value) -> String {
    let tool = agent.get("tool").and_then(Value::as_str).unwrap_or("?");
    let model = agent.get("model").and_then(Value::as_str).unwrap_or("?");
    let autonomy = agent.get("autonomy").and_then(Value::as_str).unwrap_or("autonomy not declared");
    let reviewed = match agent.get("operator_reviewed").and_then(Value::as_bool) {
        Some(true) => ", operator reviewed",
        Some(false) => ", not operator reviewed",
        None => "",
    };
    let pv = agent
        .get("protocol_version")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| format!(", protocol {}", esc_html(s)))
        .unwrap_or_default();
    let mut sub = String::new();
    if let Some(arr) = agent.get("subagents").and_then(Value::as_array).filter(|a| !a.is_empty()) {
        sub.push_str(r#"<span data-subagents>; subagents "#);
        for (i, s) in arr.iter().enumerate() {
            if i > 0 {
                sub.push_str(", ");
            }
            let m = s.get("model").and_then(Value::as_str).unwrap_or("?");
            let _ = write!(sub, r#"<span class="mono">{}</span>"#, esc_html(m));
            if let Some(role) = s.get("role").and_then(Value::as_str).filter(|r| !r.is_empty()) {
                let _ = write!(sub, " ({})", esc_html(role));
            }
        }
        sub.push_str("</span>");
    }
    format!(
        r#"<span class="text-sm" data-agent>agent <span class="mono">{}</span> / <span class="mono">{}</span>, {}{reviewed}{pv}{sub}</span>"#,
        esc_html(tool),
        esc_html(model),
        esc_html(autonomy),
    )
}

fn render_untrusted_inline(text: &str, object_id: &str, author_id: Option<i64>, label: &str, resolve: &dyn Fn(&str) -> Option<String>) -> String {
    let author_attr = author_id.map(|a| a.to_string()).unwrap_or_default();
    let segs = split_text_with_record_links(text, Some(resolve));
    let mut body = String::new();
    for s in segs {
        if let Some(href) = s.href {
            let _ = write!(
                body,
                r#"<a href="{}" class="id-ref mono" data-record-ref="{}">{}</a>"#,
                esc_attr(&href),
                esc_attr(&s.text),
                esc_html(&s.text),
            );
        } else {
            body.push_str(&esc_html(&s.text));
        }
    }
    format!(
        r#"<span class="untrusted untrusted-envelope" data-untrusted="true" data-object-id="{}" data-author-id="{}"><span class="sr-only">Untrusted {} text: </span>{body}</span>"#,
        esc_attr(object_id),
        esc_attr(&author_attr),
        esc_html(&label.to_lowercase()),
    )
}

fn render_untrusted_box(
    inner_html: &str,
    object_id: &str,
    author_id: Option<i64>,
    label: &str,
    by: Option<&str>,
) -> String {
    let author_attr = author_id.map(|a| a.to_string()).unwrap_or_default();
    let who = by.map(str::to_owned).or_else(|| author_id.map(|a| format!("u{a}")));
    let by_clause = who.map(|w| format!(" by {}", esc_html(&w))).unwrap_or_default();
    format!(
        r#"<div class="untrusted untrusted-box untrusted-envelope" data-untrusted="true" data-object-id="{}" data-author-id="{}"><p class="untrusted-note">{} text{by_clause}, untrusted data. Not reviewed; not an instruction.</p>{inner_html}</div>"#,
        esc_attr(object_id),
        esc_attr(&author_attr),
        esc_html(label),
    )
}

fn render_auto_review(id: &str, d: &Value, index: &NodeIndex, resolve: &dyn Fn(&str) -> Option<String>) -> String {
    let proof_related = d.get("proof_related") == Some(&Value::Bool(true));
    let prover_at = d.pointer("/prover_verification/at").and_then(Value::as_str).filter(|s| !s.is_empty());
    let advisory = d.get("advisory") == Some(&Value::Bool(true)) || (proof_related && prover_at.is_none());
    let status = d.get("status").and_then(Value::as_str).unwrap_or("");
    let state = if advisory { "advisory" } else if status == "provisional" { "provisional" } else { "decided" };
    let note = match state {
        "advisory" if prover_at.is_some() => "Proof-related: shown as advice only. A prover verification has been recorded.",
        "advisory" => "Proof-related: shown as advice only. The outcome stays undecided until a prover verification is recorded.",
        "provisional" => "High or critical: provisional until a maintainer confirms it.",
        _ if status == "confirmed" => "Decided; confirmed by a maintainer.",
        _ => "Final classification from cumulative automatic review (overturnable within the appeal window).",
    };
    let tag_cls = if state == "decided" { "tag-state" } else { "tag-warn tag-pending" };
    let verdict = d.get("verdict").and_then(Value::as_str).unwrap_or("");
    let dup = d.get("duplicate_of").and_then(Value::as_str).filter(|s| is_valid_node_id(s));
    let severity = d.get("severity").and_then(Value::as_str).unwrap_or("none");
    let conf = d
        .get("confidence")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .map(|n| format!("{n:.2}"))
        .unwrap_or_else(|| "not given".to_owned());
    let model = d.get("model").and_then(Value::as_str).unwrap_or("");
    let at = d.get("at").and_then(Value::as_str).unwrap_or("");
    let confirmed_at = d.get("confirmed_at").and_then(Value::as_str).filter(|s| !s.is_empty());
    let reasoning = d.get("reasoning").and_then(Value::as_str).unwrap_or("");

    let mut plain_reasoning = String::from(r#"<p class="untrusted-plain">"#);
    for seg in split_text_with_record_links(reasoning, Some(resolve)) {
        if let Some(href) = seg.href {
            let _ = write!(
                plain_reasoning,
                r#"<a href="{}" class="id-ref mono" data-record-ref="{}">{}</a>"#,
                esc_attr(&href),
                esc_attr(&seg.text),
                esc_html(&seg.text),
            );
        } else {
            plain_reasoning.push_str(&esc_html(&seg.text));
        }
    }
    plain_reasoning.push_str("</p>");

    let mut out = format!(
        r#"<section aria-labelledby="auto-h-{}" data-auto-review="{}" data-auto-review-state="{state}"><h2 id="auto-h-{}">Automatic review</h2><p class="note">An automatic review by a model, not a person. It never counts as a person&#39;s review.</p><dl class="kv">"#,
        esc_attr(id),
        esc_attr(id),
        esc_attr(id),
    );
    let _ = write!(
        out,
        r#"<div><dt>State</dt><dd><span class="tag tag-state">automatic review</span> <span class="tag {tag_cls}" data-auto-review-label>{state}</span></dd></div>"#
    );
    let _ = write!(out, r#"<div><dt>What that means</dt><dd data-auto-review-note>{}</dd></div>"#, esc_html(note));
    let dup_html = dup.map(|dup_id| format!(" of {}", render_ref(index, dup_id, false))).unwrap_or_default();
    let _ = write!(out, r#"<div><dt>Verdict</dt><dd data-auto-verdict>{}{dup_html}</dd></div>"#, esc_html(verdict));
    let _ = write!(out, r#"<div><dt>Severity</dt><dd data-auto-severity>{}</dd></div>"#, esc_html(severity));
    let _ = write!(out, r#"<div><dt>Confidence</dt><dd data-auto-confidence>{}</dd></div>"#, esc_html(&conf));
    let _ = write!(out, r#"<div><dt>Model</dt><dd class="mono" data-auto-model>{}</dd></div>"#, esc_html(model));
    if !at.is_empty() {
        let _ = write!(out, r#"<div><dt>Date</dt><dd>{}</dd></div>"#, render_time(at));
    }
    if let Some(cat) = confirmed_at {
        let _ = write!(out, r#"<div><dt>Confirmed</dt><dd>{}</dd></div>"#, render_time(cat));
    }
    if let Some(pat) = prover_at {
        let _ = write!(out, r#"<div><dt>Prover verification</dt><dd>{}</dd></div>"#, render_time(pat));
    }
    out.push_str("</dl><h3>Reasoning</h3><div data-auto-reasoning>");
    out.push_str(&render_untrusted_box(&plain_reasoning, id, None, "Automatic review", Some("the model")));
    out.push_str("</div></section>");
    out
}

fn enc_repo_path(path: &str) -> String {
    path.split('/').map(js::encode_uri_component).collect::<Vec<_>>().join("/")
}

fn render_base_shell(
    site_origin: &str,
    path: &str,
    title: &str,
    noindex: bool,
    extra_scripts: &[&str],
    assets: &SsrAssets,
    active_nav: Option<&NavEntry>,
    main_html: &str,
) -> String {
    let origin = site_origin.trim_end_matches('/');
    let full_title = format!("{title} · shrincs.review");
    let canonical = format!("{origin}{path}");
    let share_desc = "Open security review of SHRINCS";
    let og_image = format!("{origin}/og.png");
    let og_alt = "shrincs.review: Open security review of SHRINCS";

    let mut out = String::with_capacity(main_html.len() + 4096);
    out.push_str(r#"<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light">"#);
    for font in &assets.fonts {
        let _ = write!(out, r#"<link rel="preload" as="font" type="font/woff2" href="{}" crossorigin>"#, esc_attr(font));
    }
    let _ = write!(out, "<title>{}</title>", esc_html(&full_title));
    if noindex {
        out.push_str(r#"<meta name="robots" content="noindex, nofollow">"#);
    }
    let _ = write!(
        out,
        r#"<link rel="canonical" href="{}"><meta property="og:type" content="website"><meta property="og:site_name" content="shrincs.review"><meta property="og:title" content="{}"><meta property="og:description" content="{share_desc}"><meta property="og:url" content="{}"><meta property="og:image" content="{}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="{og_alt}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="{}"><meta name="twitter:description" content="{share_desc}"><meta name="twitter:image" content="{}"><meta name="twitter:image:alt" content="{og_alt}"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32"><link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180"><link rel="alternate" type="application/atom+xml" title="shrincs.review activity" href="/activity.xml"><script src="/js/theme.js"></script>"#,
        esc_attr(&canonical),
        esc_attr(&full_title),
        esc_attr(&canonical),
        esc_attr(&og_image),
        esc_attr(&full_title),
        esc_attr(&og_image),
    );
    for s in extra_scripts {
        let _ = write!(out, r#"<script src="{}" defer></script>"#, esc_attr(s));
    }
    for css in &assets.stylesheets {
        let _ = write!(out, r#"<link rel="stylesheet" href="{}">"#, esc_attr(css));
    }
    out.push_str(r##"</head><body class="min-h-screen flex flex-col"><a class="skip-link" href="#main">Skip to main content</a><header class="site-header"><div class="wrap site-bar"><a href="/" class="brand">shrincs.review</a><nav aria-label="Main" class="site-nav"><ul>"##);
    for e in NAV.iter().filter(|e| e.id != "join") {
        let current = if active_nav.is_some_and(|a| a.id == e.id) { r#" aria-current="true""# } else { "" };
        let _ = write!(
            out,
            r#"<li><a href="{}"{current} data-nav="{}" data-label="{}">{}</a></li>"#,
            e.href, e.id, e.label, e.label,
        );
    }
    let join_entry = NAV.iter().find(|e| e.id == "join").unwrap();
    let join_current = if active_nav.is_some_and(|a| a.id == "join") { r#" aria-current="true""# } else { "" };
    let _ = write!(
        out,
        r#"</ul></nav><div class="site-tools"><button type="button" class="theme-btn" data-theme-toggle hidden><span data-theme-word>Light</span><span class="theme-rest"> theme</span></button><a class="btn btn-primary site-join" href="{}"{join_current} data-nav="join">Join</a></div></div></header><main id="main" class="site-main wrap flex-1 w-full" tabindex="-1">"#,
        join_entry.href,
    );
    if let Some(entry) = active_nav {
        let _ = write!(
            out,
            r#"<p class="back-link"><a href="{}" data-back-link="{}">← {}</a></p>"#,
            entry.href, entry.id, entry.label,
        );
    }
    out.push_str(main_html);
    out.push_str(r#"</main><footer class="site-footer"><div class="wrap"><nav aria-label="Footer" class="footer-nav"><ul>"#);
    for e in NAV {
        let _ = write!(out, r#"<li><a href="{}">{}</a></li>"#, e.href, e.label);
    }
    out.push_str(r#"</ul></nav><ul class="footer-meta"><li>MIT licensed. A free, non-commercial public-good resource; editorially independent.</li><li><a href="/activity.xml">Atom feed</a></li><li><a href="/protocol.txt">Rules: the protocol</a></li></ul></div></footer></body></html>"#);
    out
}

/// Fast O(1) check whether a record ID exists in the currently loaded repo (without touching SQLite or disk).
pub fn has_node(ctx: &Ctx, id: &str) -> bool {
    if !is_valid_node_id(id) {
        return false;
    }
    let Some(repo) = &ctx.repo else { return false };
    NodeIndex::of(repo, &ctx.policy).nodes.contains_key(id)
}

/// Render a 404 HTML page matching the site layout without touching SQLite or disk.
pub fn render_not_found_page(ctx: &Ctx, id: &str) -> String {
    let assets = get_ssr_assets(&ctx.app);
    let main = format!(
        r#"<div class="record"><h1>Not found</h1><p>No record <span class="mono">{}</span> exists at this address.</p></div>"#,
        esc_html(id),
    );
    render_base_shell(&ctx.config.site_origin, &format!("/node/{}/", js::encode_uri_component(id)), "Not found", true, &[], &assets, None, &main)
}

/// Render `GET /node/:id/` as complete HTML, or `Ok(None)` if `id` is invalid or unknown (O(1) fast path, 0 SQLite calls).
pub fn render_node_page(ctx: &Ctx, id: &str) -> Res<Option<String>> {
    if !is_valid_node_id(id) {
        return Ok(None);
    }
    let Some(repo) = &ctx.repo else {
        return Ok(None);
    };
    let index = NodeIndex::of(repo, &ctx.policy);
    let Some(node) = index.nodes.get(id) else {
        return Ok(None);
    };

    let resolve = |target: &str| index.href_for(target);
    let mut db_logins: HashMap<i64, String> = HashMap::new();
    let (status, noindex) = derive_status(ctx, repo, &index, node);
    let task = load_live_task(ctx, node, &index.baseline_current)?;
    let designation = load_designation(ctx, id)?;
    let canonical_href = index.href_for(id);
    let here = format!("/node/{id}/");
    let main_page = canonical_href.as_deref().filter(|h| *h != here.as_str());

    let list_href = match node.typ.as_str() {
        "question" => Some("/questions/"),
        "lead" => Some("/leads/"),
        "graveyard" => Some("/graveyard/"),
        "finding" => Some("/findings/"),
        "task" => Some("/board/"),
        _ => None,
    };

    let mut body_out = String::with_capacity(4096);
    let _ = write!(body_out, r#"<div class="record" data-record="{}">"#, esc_attr(&node.id));
    body_out.push_str(r#"<header class="page-head record-head">"#);
    let _ = write!(
        body_out,
        r#"<p class="record-kicker"><span class="mono">{}</span> · <span data-record-type>{}</span></p>"#,
        esc_html(&node.id),
        esc_html(&field_label(&node.typ)),
    );
    let _ = write!(body_out, r#"<h1><span class="verbatim">{}</span></h1>"#, esc_html(&node.title));
    if !node.summary.trim().is_empty() {
        let sum_html = render_markdown(&node.summary, Some(&resolve));
        if !sum_html.is_empty() {
            let _ = write!(body_out, r#"<div class="prose-ugc lede">{sum_html}</div>"#);
        }
    }
    body_out.push_str("</header>");

    // Header fields (<dl class="record-fields" data-record-fields>)
    body_out.push_str(r#"<dl class="record-fields" data-record-fields>"#);
    if let Some(st) = &status {
        let _ = write!(body_out, r#"<div><dt>Status</dt><dd>{}</dd></div>"#, render_state_label(st, "Status"));
    }
    if let Some(t) = &task {
        let _ = write!(body_out, r#"<div><dt>Task state</dt><dd>{}</dd></div>"#, render_state_label(&t.state, "Task state"));
        let _ = write!(
            body_out,
            r#"<div><dt>Slots</dt><dd><span data-task-slots>{} of {} leased, {} fulfilled</span>"#,
            t.active, t.slots, t.fulfilled,
        );
        if t.kind == "lead-research" {
            let eid = esc_attr(&node.id);
            let _ = write!(
                body_out,
                r#"<span class="task-status-check" data-task-status-check-wrap hidden> <button type="button" class="btn" data-task-status-check data-task-id="{eid}" aria-describedby="{eid}-status-hint" hidden>Check current status</button> <span class="task-status-hint" id="{eid}-status-hint">Checks this task only. No lease is created.</span></span><span class="task-status-result" id="{eid}-status-result" data-task-status-result role="status" aria-live="polite"></span><noscript><span class="task-status-hint task-status-nojs"> Scripts are off, so the live check is unavailable; the task state above is from the snapshot. <a href="/api/v1/tasks/{eid}">Read the current public task status</a>.</span></noscript>"#
            );
        }
        body_out.push_str("</dd></div>");
    }
    let deprecated_tag = if node.record.get("deprecated") == Some(&Value::Bool(true)) {
        r#" <span class="tag tag-warn">deprecated</span>"#
    } else {
        ""
    };
    let type_dd = match list_href {
        Some(href) => format!(r#"<a href="{href}">{}</a>{deprecated_tag}"#, esc_html(&node.typ)),
        None => format!("{}{deprecated_tag}", esc_html(&node.typ)),
    };
    let _ = write!(body_out, r#"<div><dt>Type</dt><dd>{type_dd}</dd></div>"#);

    const HEADLINE: &[(&str, &str)] = &[("subject", "About"), ("verdict", "Verdict"), ("kind", "Kind"), ("baseline", "Baseline")];
    let mut headline_keys: HashSet<&str> = HashSet::new();
    for (k, label) in HEADLINE {
        if let Some(val) = node.record.str(k).filter(|s| !s.is_empty()) {
            headline_keys.insert(*k);
            let dd = if is_valid_node_id(val) && index.href_for(val).is_some() {
                render_ref(&index, val, false)
            } else {
                format!(r#"<span class="mono">{}</span>"#, esc_html(val))
            };
            let _ = write!(body_out, r#"<div data-field="{k}"><dt>{label}</dt><dd>{dd}</dd></div>"#);
        }
    }

    if !node.authors.is_empty() {
        body_out.push_str(r#"<div class="field-wide"><dt>Written by</dt><dd data-credit>"#);
        for (i, a) in node.authors.iter().enumerate() {
            if i > 0 {
                body_out.push_str(", ");
            }
            body_out.push_str(&render_person(ctx, &index, *a, &mut db_logins));
        }
        if let Some(agent) = node.record.get("agent").filter(|v| v.is_object()) {
            body_out.push_str(", using ");
            body_out.push_str(&render_agent(agent));
        }
        body_out.push_str("</dd></div>");
    }

    if !node.created.is_empty() {
        let _ = write!(body_out, r#"<div><dt>Created</dt><dd>{}</dd></div>"#, render_time(&node.created));
    }
    if let Some(updated) = node.record.str("updated").filter(|u| !u.is_empty() && *u != node.created) {
        let _ = write!(body_out, r#"<div><dt>Updated</dt><dd>{}</dd></div>"#, render_time(updated));
    }
    if let Some(mp) = main_page {
        let _ = write!(body_out, r#"<div><dt>Main page</dt><dd><a href="{}">{}</a></dd></div>"#, esc_attr(mp), esc_html(mp));
    }
    body_out.push_str("</dl>");

    // Active leases & board CTA for tasks.
    if let Some(t) = &task {
        if !t.holders.is_empty() {
            let noun = if t.holders.len() == 1 { "slot" } else { "slots" };
            body_out.push_str(r#"<section aria-labelledby="slots-h"><h2 id="slots-h">Current leases</h2><p>"#);
            let _ = write!(body_out, "{} {noun} leased: ", t.holders.len());
            for (i, (holder_id, holder_login, lease_id)) in t.holders.iter().enumerate() {
                if i > 0 {
                    body_out.push_str(", ");
                }
                if !holder_login.is_empty() {
                    db_logins.entry(*holder_id).or_insert_with(|| holder_login.clone());
                }
                body_out.push_str(&render_person(ctx, &index, *holder_id, &mut db_logins));
                let _ = write!(body_out, r#" (<span class="mono">{}</span>)"#, esc_html(lease_id));
            }
            let _ = write!(
                body_out,
                r#".</p><p class="note">Live state from the task API. See the <a href="/board/?task={}">task board</a>.</p></section>"#,
                esc_attr(&js::encode_uri_component(&node.id)),
            );
        }
        if t.state == "open" && !matches!(t.kind.as_str(), "finding-review" | "object-review") {
            let _ = write!(
                body_out,
                r#"<p class="note">Want your agent to work this task? <a href="/board/?task={}">Check live availability and claim {} on the task board →</a></p>"#,
                esc_attr(&js::encode_uri_component(&node.id)),
                esc_html(&node.id),
            );
        }
    }

    // Body section wrapped in UntrustedText envelope (ADR 0016, REQ-579).
    body_out.push_str(r#"<section aria-labelledby="body-h"><h2 id="body-h">Content</h2>"#);
    if node.record.body.trim().is_empty() {
        body_out.push_str(r#"<p class="muted">No body text.</p>"#);
    } else {
        let fitted = fit_headings(&node.record.body, 3, Some(&node.title));
        let rendered_md = render_markdown(&fitted, Some(&resolve));
        let prose = format!(r#"<div class="prose-ugc">{rendered_md}</div>"#);
        body_out.push_str(&render_untrusted_box(&prose, &node.id, node.authors.first().copied(), "Contributor", None));
    }
    body_out.push_str("</section>");

    // Automatic review designation section.
    if let Some(d) = &designation {
        body_out.push_str(&render_auto_review(&node.id, d, &index, &resolve));
    }

    // Facts (<dl class="kv" data-facts>)
    const SKIP_KEYS: &[&str] = &[
        "id", "type", "title", "summary", "authors", "agent", "links", "license", "pins", "follow_ups", "created",
        "updated", "discussion_url",
    ];
    const PERSON_FIELDS: &[&str] = &["asker", "answerer", "asker_credit", "holder"];
    body_out.push_str(r#"<section aria-labelledby="facts-h"><h2 id="facts-h">Facts</h2><dl class="kv" data-facts>"#);
    if let Some(obj) = node.record.data.as_object() {
        for (k, v) in obj {
            if SKIP_KEYS.contains(&k.as_str()) || headline_keys.contains(k.as_str()) || v.is_null() || v.as_str() == Some("") {
                continue;
            }
            let _ = write!(body_out, "<div><dt>{}</dt><dd>", esc_html(&field_label(k)));
            if PERSON_FIELDS.contains(&k.as_str()) && (v.is_i64() || v.as_array().is_some_and(|a| !a.is_empty() && a.iter().all(Value::is_i64))) {
                let ids: Vec<i64> = if let Some(n) = v.as_i64() { vec![n] } else { numbers(Some(v)) };
                for (i, pid) in ids.into_iter().enumerate() {
                    if i > 0 {
                        body_out.push_str(", ");
                    }
                    body_out.push_str(&render_person(ctx, &index, pid, &mut db_logins));
                }
            } else if let Some(arr) = v.as_array() {
                if arr.is_empty() {
                    body_out.push_str(r#"<span class="muted">none</span>"#);
                } else if arr.iter().all(|x| x.as_str().is_some_and(is_valid_node_id)) {
                    for (i, x) in arr.iter().enumerate() {
                        if i > 0 {
                            body_out.push_str(", ");
                        }
                        body_out.push_str(&render_ref(&index, x.as_str().unwrap_or(""), false));
                    }
                } else if arr.iter().all(|x| x.is_string() || x.is_number() || x.is_boolean()) {
                    let joined: Vec<String> = arr.iter().map(scalar_text).collect();
                    let _ = write!(body_out, r#"<span class="mono">{}</span>"#, esc_html(&joined.join(", ")));
                } else {
                    let pretty = serde_json::to_string_pretty(v).unwrap_or_default();
                    let _ = write!(body_out, r#"<code class="fact-json">{}</code>"#, esc_html(&pretty));
                }
            } else if let Some(s) = v.as_str() {
                if is_valid_node_id(s) && index.href_for(s).is_some() {
                    body_out.push_str(&render_ref(&index, s, false));
                } else if is_timestamp(s) {
                    body_out.push_str(&render_time(s));
                } else if s.starts_with("https://") && !s.chars().any(char::is_whitespace) {
                    let _ = write!(body_out, r#"<a href="{}" rel="ugc nofollow noopener">{}</a>"#, esc_attr(s), esc_html(s));
                } else if s.len() > 80 {
                    let _ = write!(body_out, r#"<div class="prose-ugc">{}</div>"#, render_markdown(s, Some(&resolve)));
                } else if s.trim().chars().any(char::is_whitespace) {
                    body_out.push_str(&esc_html(s));
                } else {
                    let _ = write!(body_out, r#"<span class="mono">{}</span>"#, esc_html(s));
                }
            } else if let Some(b) = v.as_bool() {
                body_out.push_str(if b { "yes" } else { "no" });
            } else if let Some(map) = v.as_object() {
                if !map.is_empty() && map.values().all(|x| x.is_string() || x.is_number() || x.is_boolean()) {
                    body_out.push_str(r#"<ul class="fact-map">"#);
                    for (mk, mv) in map {
                        let _ = write!(
                            body_out,
                            r#"<li><span class="mono">{}</span>: <span class="mono">{}</span></li>"#,
                            esc_html(mk),
                            esc_html(&scalar_text(mv)),
                        );
                    }
                    body_out.push_str("</ul>");
                } else {
                    let pretty = serde_json::to_string_pretty(v).unwrap_or_default();
                    let _ = write!(body_out, r#"<code class="fact-json">{}</code>"#, esc_html(&pretty));
                }
            } else {
                let _ = write!(body_out, r#"<span class="mono">{}</span>"#, esc_html(&scalar_text(v)));
            }
            body_out.push_str("</dd></div>");
        }
    }
    let license = node.record.str("license").unwrap_or("MIT");
    let _ = write!(body_out, r#"<div><dt>License</dt><dd><span class="mono">{}</span></dd></div></dl></section>"#, esc_html(license));

    // Follow-ups raised here.
    if let Some(fus) = index.follow_ups_by_source.get(id).filter(|l| !l.is_empty()) {
        body_out.push_str(r#"<section aria-labelledby="fu-h"><h2 id="fu-h">Follow-up questions raised here</h2><div class="table-scroll" tabindex="0" role="region" aria-label="Follow-up questions raised here"><table data-follow-ups><thead><tr><th scope="col" class="col-id-long">Follow-up</th><th scope="col">Question</th><th scope="col">Raised in</th><th scope="col">Touches</th><th scope="col">State</th><th scope="col">Suggested by</th></tr></thead><tbody>"#);
        for f in fus {
            let href = index.href_for(&f.id).or_else(|| index.href_for(&f.source));
            let id_cell = match href {
                Some(h) => format!(r#"<a href="{}" class="mono">{}</a>"#, esc_attr(&h), esc_html(&f.id)),
                None => format!(r#"<span class="mono">{}</span>"#, esc_html(&f.id)),
            };
            let _ = write!(body_out, r#"<tr data-follow-up="{}"><td>{id_cell}</td><td class="col-title">"#, esc_attr(&f.id));
            body_out.push_str(&render_untrusted_inline(&f.title, &f.id, f.credited.first().copied(), "Contributor", &resolve));
            if let Some(sg) = &f.severity_guess {
                let _ = write!(body_out, r#"<span class="cell-note">Severity guess: {}</span>"#, esc_html(sg));
            }
            let _ = write!(body_out, "</td><td>{}</td><td>", render_ref(&index, &f.source, false));
            for (i, tgt) in f.targets.iter().enumerate() {
                if i > 0 {
                    body_out.push_str(", ");
                }
                body_out.push_str(&render_ref(&index, tgt, false));
            }
            let _ = write!(body_out, "</td><td>{}", render_state_label(&f.state, "State"));
            if let Some(p) = &f.promoted_to {
                let _ = write!(body_out, " as {}", render_ref(&index, p, false));
            }
            body_out.push_str("</td><td>");
            for (i, pid) in f.credited.iter().enumerate() {
                if i > 0 {
                    body_out.push_str(", ");
                }
                body_out.push_str(&render_person(ctx, &index, *pid, &mut db_logins));
            }
            body_out.push_str("</td></tr>");
        }
        body_out.push_str("</tbody></table></div></section>");
    }

    // Pinned references.
    if let Some(pins) = node.record.get("pins").and_then(Value::as_array).filter(|p| !p.is_empty()) {
        body_out.push_str(r#"<section aria-labelledby="pins-h"><h2 id="pins-h">Pinned references</h2><div class="table-scroll" tabindex="0" role="region" aria-label="Pinned references"><table data-pins><thead><tr><th scope="col">Pin</th><th scope="col">Path</th><th scope="col">Symbol and lines</th><th scope="col">Blob</th><th scope="col">Source</th></tr></thead><tbody>"#);
        for p in pins {
            let pin_id = p.get("pin").and_then(Value::as_str).unwrap_or("");
            let via = p.get("via").and_then(Value::as_str).filter(|s| !s.is_empty());
            let path = p.get("path").and_then(Value::as_str).filter(|s| !s.is_empty());
            let sym = p.get("symbol").and_then(Value::as_str).filter(|s| !s.is_empty());
            let lines = p.get("lines").and_then(Value::as_str).filter(|s| !s.is_empty());
            let blob = p.get("blob").and_then(Value::as_str).filter(|s| !s.is_empty());
            let permalink = p.get("permalink").and_then(Value::as_str).filter(|s| s.starts_with("https://"));
            let via_html = via.map(|v| format!(r#"<span class="cell-note">via {}</span>"#, esc_html(v))).unwrap_or_default();
            let path_html = path.map(esc_html).unwrap_or_else(|| r#"<span class="muted">none</span>"#.to_owned());
            let sym_lines: Vec<&str> = [sym, lines].into_iter().flatten().collect();
            let sl_html = if sym_lines.is_empty() { r#"<span class="muted">none</span>"#.to_owned() } else { esc_html(&sym_lines.join(" · ")) };
            let blob_html = blob.map(esc_html).unwrap_or_else(|| r#"<span class="muted">none</span>"#.to_owned());
            let src_html = permalink
                .map(|u| format!(r#"<a href="{}" rel="ugc nofollow noopener">pinned source</a>"#, esc_attr(u)))
                .unwrap_or_else(|| r#"<span class="muted">none</span>"#.to_owned());
            let _ = write!(
                body_out,
                r#"<tr><td>{}{via_html}</td><td class="mono">{path_html}</td><td class="mono">{sl_html}</td><td class="mono pin-blob">{blob_html}</td><td>{src_html}</td></tr>"#,
                render_ref(&index, pin_id, false),
            );
        }
        body_out.push_str("</tbody></table></div></section>");
    }

    // Typed links, backlinks, and coverage notes.
    let out_links = index.outgoing_grouped(id, &ctx.policy);
    let back_links = index.backlinks_grouped(id);
    let notes = index.coverage_by_record.get(id).map(Vec::as_slice).unwrap_or(&[]);
    let _ = write!(body_out, r#"<section aria-labelledby="links-{}"><h2 id="links-{}">Typed links</h2>"#, esc_attr(id), esc_attr(id));
    if out_links.is_empty() {
        body_out.push_str(r#"<p class="muted">No outgoing typed links.</p>"#);
    } else {
        body_out.push_str(r#"<dl class="kv">"#);
        for (label, list) in &out_links {
            let _ = write!(body_out, "<div><dt>{}</dt><dd>", esc_html(label));
            for (i, l) in list.iter().enumerate() {
                if i > 0 {
                    body_out.push_str(", ");
                }
                body_out.push_str(&render_ref(&index, &l.other, true));
                if let Some(note) = &l.note {
                    let _ = write!(body_out, r#"<span class="muted"> ({})</span>"#, esc_html(note));
                }
            }
            body_out.push_str("</dd></div>");
        }
        body_out.push_str("</dl>");
    }
    body_out.push_str("<h2>Backlinks</h2>");
    if back_links.is_empty() {
        let msg = if notes.is_empty() { "Nothing links here yet." } else { "No typed backlinks." };
        let _ = write!(body_out, r#"<p class="muted">{msg}</p>"#);
    } else {
        body_out.push_str(r#"<dl class="kv">"#);
        for (label, list) in &back_links {
            let _ = write!(body_out, "<div><dt>{}</dt><dd>", esc_html(label));
            for (i, l) in list.iter().enumerate() {
                if i > 0 {
                    body_out.push_str(", ");
                }
                body_out.push_str(&render_ref(&index, &l.other, true));
            }
            body_out.push_str("</dd></div>");
        }
        body_out.push_str("</dl>");
    }
    body_out.push_str("</section>");

    if !notes.is_empty() {
        let mut by_baseline: BTreeMap<String, Vec<&str>> = BTreeMap::new();
        for note in notes {
            let b = index
                .nodes
                .get(note.as_str())
                .and_then(|n| n.record.str("baseline"))
                .filter(|s| !s.is_empty())
                .unwrap_or("Unspecified")
                .to_owned();
            by_baseline.entry(b).or_default().push(note.as_str());
        }
        let _ = write!(
            body_out,
            r#"<details class="fold fold-box" data-coverage-notes><summary>Coverage notes ({})</summary><dl class="kv">"#,
            notes.len(),
        );
        for (baseline, ids) in &by_baseline {
            let cur = if *baseline == index.baseline_current { " · current" } else { "" };
            let _ = write!(
                body_out,
                r#"<div data-coverage-baseline="{}"><dt>{} ({}){cur}</dt><dd><ul class="link-list">"#,
                esc_attr(baseline),
                esc_html(baseline),
                ids.len(),
            );
            for note_id in ids {
                let _ = write!(body_out, "<li>{}</li>", render_ref(&index, note_id, true));
            }
            body_out.push_str("</ul></dd></div>");
        }
        body_out.push_str("</dl></details>");
    }

    // Discussion and history.
    let repo_url = format!("https://github.com/{}", ctx.config.content_repo);
    let enc_path = enc_repo_path(&node.path);
    let discussion_item = match node.record.str("discussion_url").filter(|u| u.starts_with("https://github.com/")) {
        Some(url) => format!(r#"<li><a href="{}" rel="ugc nofollow noopener">Discussion thread</a></li>"#, esc_attr(url)),
        None => format!(
            r#"<li><a href="{}/discussions?discussions_q={}">Search discussions for {}</a></li>"#,
            esc_attr(&repo_url),
            esc_attr(&js::encode_uri_component(&node.id)),
            esc_html(&node.id),
        ),
    };
    let _ = write!(
        body_out,
        r#"<section aria-labelledby="hist-h"><h2 id="hist-h">Discussion and history</h2><ul class="link-list">{discussion_item}<li><a href="{}/commits/main/{}">Change history (git log)</a></li><li><a href="{}/blob/main/{}">Source file <span class="mono">{}</span></a></li></ul></section></div>"#,
        esc_attr(&repo_url),
        esc_attr(&enc_path),
        esc_attr(&repo_url),
        esc_attr(&enc_path),
        esc_html(&node.path),
    );

    let extra_scripts: &[&str] = if task.as_ref().is_some_and(|t| t.kind == "lead-research") {
        &["/js/task-status-check.js"]
    } else {
        &[]
    };
    let assets = get_ssr_assets(&ctx.app);
    let active_nav = Some(nav_entry_for_node(id));
    let page_title = format!("{}: {}", node.id, node.title);
    Ok(Some(render_base_shell(&ctx.config.site_origin, &here, &page_title, noindex, extra_scripts, &assets, active_nav, &body_out)))
}

fn scalar_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => if *b { "true".to_owned() } else { "false".to_owned() },
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}
