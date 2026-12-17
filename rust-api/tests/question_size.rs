//! #55978: MCP question composition aligns its submit-ready text with QUESTION_MAX,
//! while duplicate_check keeps its longer search-only question input.
mod common;
use common::api::Api;
use serde_json::{Value, json};
use shrincs_api::{js, questions::QUESTION_MAX};
use std::sync::atomic::{AtomicU32, Ordering};

static CALLS: AtomicU32 = AtomicU32::new(0);

fn mcp(api: &Api, method: &str, params: Value) -> Value {
    let n = CALLS.fetch_add(1, Ordering::Relaxed);
    let address = format!("10.9.{}.{}", n >> 8 & 255, n & 255);
    let body = js::stringify(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }));
    let reply = api.send(
        "POST",
        "/api/v1/mcp",
        &[
            ("x-forwarded-for", address.as_str()),
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("mcp-protocol-version", "2025-06-18"),
        ],
        &body,
    );
    assert_eq!(reply.status, 200);
    js::parse(&js::from_utf8(&reply.body)).unwrap()
}

fn call(api: &Api, name: &str, arguments: Value) -> Value {
    mcp(api, "tools/call", json!({ "name": name, "arguments": arguments }))
}

fn text(out: &Value) -> &str {
    out["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("no result text: {out}"))
}

fn error_message(out: &Value) -> &str {
    out["error"]["message"]
        .as_str()
        .unwrap_or_else(|| panic!("no error: {out}"))
}

#[test]
fn question_size_schemas_align_submit_text_and_retain_search_only_length() {
    let api = Api::new();
    let listed = mcp(&api, "tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    let field = |tool: &str, field: &str| -> &Value {
        let t = tools
            .iter()
            .find(|t| t["name"] == tool)
            .unwrap_or_else(|| panic!("missing tool {tool}"));
        &t["inputSchema"]["properties"][field]
    };

    let max_length = |tool: &str, name: &str| field(tool, name)["maxLength"].as_u64();
    assert_eq!(max_length("draft_question", "text"), Some(QUESTION_MAX as u64));
    assert_eq!(max_length("ask_question", "question"), Some(QUESTION_MAX as u64));
    assert_eq!(max_length("ask_question", "why"), Some(QUESTION_MAX as u64));
    assert_eq!(max_length("ask_question", "title"), Some(200));
    // duplicate_check is search-only and keeps its longer question input.
    assert_eq!(max_length("duplicate_check", "question"), Some(2000));

    // The schema limits are enforced by js::len, i.e. in UTF-16 code units (astral characters = 2),
    // not Unicode scalar values or bytes; the descriptions say so where agents compose questions.
    for (tool, name) in [
        ("draft_question", "text"),
        ("ask_question", "question"),
        ("ask_question", "why"),
        ("duplicate_check", "question"),
    ] {
        let description = field(tool, name)["description"].as_str().unwrap_or("");
        assert!(
            description.contains("UTF-16 code units"),
            "{tool}.{name} should explain its limit in UTF-16 code units: {description}"
        );
    }
    assert!(
        field("duplicate_check", "question")["description"]
            .as_str()
            .unwrap_or("")
            .contains("Search-only"),
        "duplicate_check.question should stay documented as search-only"
    );
}

#[test]
fn question_size_draft_boundaries_unicode_and_search_only_input() {
    let api = Api::new();

    let at_cap = "a".repeat(QUESTION_MAX);
    let ok = call(&api, "draft_question", json!({ "text": at_cap }));
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["as_asked"].as_str(), Some(at_cap.as_str()));

    let over = call(&api, "draft_question", json!({ "text": "a".repeat(QUESTION_MAX + 1) }));
    assert!(
        error_message(&over).contains("text: must be at most 1000 characters"),
        "{over}"
    );

    // The server counts UTF-16 code units (js::len), not UTF-8 bytes or Unicode scalar values:
    // 1000 accented BMP characters are 2000 bytes but 1000 code units, so they are accepted.
    let accents = "é".repeat(QUESTION_MAX);
    let ok = call(&api, "draft_question", json!({ "text": accents }));
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["as_asked"].as_str(), Some(accents.as_str()));

    // An astral character is two UTF-16 code units even though it is one Unicode character:
    // 500 emoji are at the 1000-unit cap (and are 2000 UTF-8 bytes), and one more unit is over it.
    let emoji_ok = "😀".repeat(QUESTION_MAX / 2);
    let ok = call(&api, "draft_question", json!({ "text": emoji_ok }));
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["as_asked"].as_str(), Some(emoji_ok.as_str()));
    let emoji_over = format!("{}a", "😀".repeat(QUESTION_MAX / 2));
    let over = call(&api, "draft_question", json!({ "text": emoji_over }));
    assert!(
        error_message(&over).contains("text: must be at most 1000 characters"),
        "{over}"
    );

    // A surrogate pair straddling the 1000-unit boundary is counted as two units and rejected.
    let split_at = format!("{}😀", "a".repeat(QUESTION_MAX - 2));
    let ok = call(&api, "draft_question", json!({ "text": split_at }));
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["as_asked"].as_str(), Some(split_at.as_str()));
    let split_over = format!("{}😀", "a".repeat(QUESTION_MAX - 1));
    let over = call(&api, "draft_question", json!({ "text": split_over }));
    assert!(
        error_message(&over).contains("text: must be at most 1000 characters"),
        "{over}"
    );

    // The submitted ask_question text follows the same UTF-16 boundary.
    let ok = call(
        &api,
        "ask_question",
        json!({ "title": "Counter reuse after restore", "question": accents }),
    );
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["submitted"], false);
    assert_eq!(draft["draft"]["question"].as_str(), Some(accents.as_str()));
    let ok = call(
        &api,
        "ask_question",
        json!({ "title": "Counter reuse after restore", "question": emoji_ok }),
    );
    let draft = js::parse(text(&ok)).unwrap();
    assert_eq!(draft["submitted"], false);
    assert_eq!(draft["draft"]["question"].as_str(), Some(emoji_ok.as_str()));
    let over = call(
        &api,
        "ask_question",
        json!({ "title": "Counter reuse after restore", "question": "a".repeat(QUESTION_MAX + 1) }),
    );
    assert!(
        error_message(&over).contains("question: must be at most 1000 characters"),
        "{over}"
    );
    let over = call(
        &api,
        "ask_question",
        json!({ "title": "Counter reuse after restore", "question": split_over }),
    );
    assert!(
        error_message(&over).contains("question: must be at most 1000 characters"),
        "{over}"
    );

    // duplicate_check remains search-only and accepts a longer draft question (also Unicode).
    let search_only = "é".repeat(1500);
    let ok = call(
        &api,
        "duplicate_check",
        json!({ "title": "Does the signer keep its counter?", "question": search_only }),
    );
    let found = js::parse(text(&ok)).unwrap();
    assert!(found["duplicate"].is_boolean(), "{found}");
    let ok = call(
        &api,
        "duplicate_check",
        json!({ "title": "Does the signer keep its counter?", "question": "é".repeat(2000) }),
    );
    assert!(ok.get("result").is_some(), "{ok}");
    let over = call(
        &api,
        "duplicate_check",
        json!({ "title": "Does the signer keep its counter?", "question": "a".repeat(2001) }),
    );
    assert!(
        error_message(&over).contains("question: must be at most 2000 characters"),
        "{over}"
    );
}

fn ask_prompt(api: &Api, question: &str) -> String {
    let out = mcp(
        api,
        "prompts/get",
        json!({ "name": "ask-question", "arguments": { "question": question } }),
    );
    assert!(out.get("result").is_some(), "{out}");
    out["result"]["messages"][0]["content"]["text"].as_str().unwrap().to_owned()
}

fn prompt_draft_as_asked(prompt: &str) -> String {
    let marker = "draft_question result for the question as asked (JSON):\n";
    let (_, body) = prompt.split_once(marker).unwrap_or_else(|| panic!("no draft result: {prompt}"));
    let value = js::parse(body).unwrap();
    value["as_asked"].as_str().unwrap().to_owned()
}

#[test]
fn question_size_ask_prompt_shortens_visibly_without_splitting_surrogate_pair() {
    let api = Api::new();

    // 999 ASCII + emoji (2 units) + tail = 1005 units. A blind cut at 1000 would split the emoji,
    // so the prompt drops the pair and visibly reports the shortening.
    let straddling = format!("{}😀tail", "a".repeat(999));
    let prompt = ask_prompt(&api, &straddling);
    assert!(
        prompt.contains(
            "The question as given was 1005 UTF-16 code units (an astral character counts as 2); it has been shortened to the first 999 UTF-16 code units to fit the 1000-unit submission limit."
        ),
        "{prompt}"
    );
    assert!(!prompt.contains("\\ud83d"), "{prompt}");
    assert_eq!(prompt_draft_as_asked(&prompt), "a".repeat(999));

    // 998 ASCII + emoji + tail = 1004 units: the whole pair fits at the 1000-unit cut.
    let exact_emoji = format!("{}😀tail", "a".repeat(998));
    let prompt = ask_prompt(&api, &exact_emoji);
    assert!(prompt.contains("has been shortened to the first 1000 UTF-16 code units"), "{prompt}");
    let expected = format!("{}😀", "a".repeat(998));
    assert_eq!(prompt_draft_as_asked(&prompt), expected);

    // At the cap there is no shortening notice.
    let full = "a".repeat(QUESTION_MAX);
    let prompt = ask_prompt(&api, &full);
    assert!(!prompt.contains("shortened to the first"), "{prompt}");
    assert_eq!(prompt_draft_as_asked(&prompt), full);
}
