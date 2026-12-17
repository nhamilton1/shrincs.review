//! Reproducible compiled timing benchmark for MCP search over a realistic synthetic corpus.
//! Run: CARGO_TARGET_DIR=... cargo test --release --locked --test mcp-search-benchmark -- --ignored --nocapture
mod common;
use common::Env;
use serde_json::json;
use shrincs_api::{
    checker::{loader::load_repo, model::RecordFile, text::tokens},
    db::Db,
    mcp::{corpus::corpus, tools::{ToolCaller, call_tool}},
};
use std::{hint::black_box, sync::Arc, time::Instant};

const ENTRIES: usize = 5_000;
const BODY_WORDS: usize = 180;
const ITERS: usize = 60;
const TOOL_ITERS: usize = 20;

fn stats(mut ms: Vec<f64>) -> String {
    ms.sort_by(|a, b| a.total_cmp(b));
    let pick = |p: f64| ms[((ms.len().saturating_sub(1)) as f64 * p).round() as usize];
    format!("min {:.3} ms, p50 {:.3} ms, p95 {:.3} ms, max {:.3} ms", ms[0], pick(0.5), pick(0.95), ms[ms.len() - 1])
}

#[test]
#[ignore = "timing benchmark; run explicitly in release with --ignored --nocapture"]
fn benchmark_mcp_search_latency() {
    let env = Env::new();
    let mut repo = load_repo(&common::fixture()).unwrap();
    let vocabulary = [
        "signer", "counter", "chain", "sum", "constant", "coord", "merkle", "witness", "script", "state", "wallet", "backup",
        "overflow", "window", "nonce", "signature", "key", "leaf", "root", "pre", "coord", "hash", "verify", "restore",
    ];
    let mut seed = 0x1234_5678u64;
    let mut next = || {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) as usize
    };
    for i in 0..ENTRIES {
        let mut body = String::with_capacity(BODY_WORDS * 8);
        for w in 0..BODY_WORDS {
            if w > 0 {
                body.push(' ');
            }
            body.push_str(vocabulary[next() % vocabulary.len()]);
        }
        // Only a few records name the exact symbols, as in the real corpus.
        if i == ENTRIES - 17 {
            body.push_str(" r_chain_pre_coord");
        }
        if i == ENTRIES - 43 {
            body.push_str(" WCP_CONSTANT_SUM");
        }
        let id = format!("COD-bench-{i:05}");
        repo.nodes.push(Arc::new(RecordFile {
            path: format!("graph/{id}.md"),
            data: json!({
                "id": id, "type": "code-location", "title": format!("{} {} benchmarks", vocabulary[next() % vocabulary.len()], vocabulary[next() % vocabulary.len()]),
                "summary": format!("{} {} notes", vocabulary[next() % vocabulary.len()], vocabulary[next() % vocabulary.len()]),
                "authors": [1], "created": "2026-12-01", "updated": "2026-12-01", "baseline": "R0", "targets": ["SPC-bench"],
            }),
            body,
        }));
    }
    env.app.content.write().repo = Some(Arc::new(repo));
    let ctx = env.app.ctx(Db::hold(&env.db));
    let corpus = corpus(&ctx).unwrap();
    let caller = ToolCaller::default();
    eprintln!("corpus entries: {}", corpus.len());

    for query in ["r_chain_pre_coord", "wcp_constant_sum", "chain sum counter", "FND-000001"] {
        let words = tokens(query);
        // Warm the word index and caches before timing.
        black_box(corpus.scores(&words, query).len());
        let mut core = Vec::with_capacity(ITERS);
        let mut hits = 0;
        for _ in 0..ITERS {
            let started = Instant::now();
            let found = corpus.scores(&words, query);
            core.push(started.elapsed().as_secs_f64() * 1000.0);
            hits = black_box(found.len());
        }
        let mut tool = Vec::with_capacity(TOOL_ITERS);
        for _ in 0..TOOL_ITERS {
            let started = Instant::now();
            let raw = call_tool(&ctx, "search", Some(&json!({ "query": query, "limit": 20 })), &caller).unwrap();
            tool.push(started.elapsed().as_secs_f64() * 1000.0);
            black_box(raw.len());
        }
        eprintln!("query {query:?} ({hits} hits): scores[{}]  call_tool[{}]", stats(core), stats(tool));
    }
}
