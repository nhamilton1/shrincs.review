//! The rules exist twice: in TypeScript in `checker/`, for the site, the gate, the Lambdas and the command line, and in Rust in
//! `src/checker/`, for the API. This gives both the same input and compares what they make of it, byte for byte.
//!
//! The scripts beside this file make the input under Bun, with the answers of TypeScript. A difference is printed with its input.
//!
//!     cargo test --release --test rules -- [NAME ...]       only these: cases content atlas schema ...
//!     SHRINCS_RULES_SHARD=generated                        restrict to content, cases or generated (all other parts)
//!     RULES_SEED=7 RULES_SCALE=10                           other random input, ten times as much
//!     SHRINCS_RULES_SLICE=1|0                               use the ~1.5k deterministic sample (default: 1; O(1) in CI)
//!     SHRINCS_FULL_REAL_REPO_TESTS=1                        run content and cases against the full checkout
//!     SHRINCS_RULES_REPO_ROOT=<path>                        explicit content root for content and cases
//!     BUN=<path>                                            another Bun than the one in PATH
mod atlas;
mod cases;
mod content;
mod follow_ups;
mod front_matter;
mod marks;
mod parse;
mod quotes;
mod schema;
mod scope;

use rayon::prelude::*;
use serde_json::Value;
use shrincs_api::js;
use std::{borrow::Cow, io::{BufRead, BufReader}, panic::{AssertUnwindSafe, catch_unwind}, path::{Path, PathBuf}, process::{Command, ExitCode}, time::Instant};

/// What is different in one line, if anything.
pub type Found = Option<String>;

/// Said of input that only one of the two YAML parsers takes. They are different libraries.
pub const PARSER: &str = "only one YAML parser takes it";

enum Compare {
    /// Each line alone.
    Line(fn(&Value) -> Found),
    /// Each line alone, after a first one that belongs to all.
    After(fn(&Value, &Value) -> Found),
    /// All lines at once.
    All(fn(&[Value]) -> Vec<String>),
}

struct Part {
    name: &'static str,
    count: usize,
    compare: Compare,
    /// The share of `PARSER` that is no difference of the rules: the generator damages YAML on purpose.
    parser: f64,
}

impl Part {
    /// Only content and cases read the whole checkout. All other parts share the sample.
    fn shard(&self) -> &'static str {
        match self.name {
            "content" | "cases" => self.name,
            _ => "generated",
        }
    }
}

/// `name`.ts, and how many random inputs it makes.
const PARTS: &[Part] = &[
    Part { name: "content", count: 0, compare: Compare::All(content::compare), parser: 0.0 },
    Part { name: "cases", count: 1_500, compare: Compare::After(cases::compare), parser: 0.0 },
    Part { name: "atlas", count: 400, compare: Compare::After(atlas::compare), parser: 0.0 },
    Part { name: "follow-ups", count: 20_000, compare: Compare::All(follow_ups::compare), parser: 0.0 },
    Part { name: "schema", count: 8_000, compare: Compare::Line(schema::compare), parser: 0.0 },
    Part { name: "marks", count: 4_000, compare: Compare::Line(marks::compare), parser: 0.0 },
    Part { name: "front-matter", count: 8_000, compare: Compare::Line(front_matter::compare), parser: 0.03 },
    Part { name: "parse", count: 20_000, compare: Compare::Line(parse::compare), parser: 0.0 },
    Part { name: "scope", count: 30_000, compare: Compare::After(scope::compare), parser: 0.0 },
    Part { name: "quotes", count: 10_000, compare: Compare::After(quotes::compare), parser: 0.0 },
];

/// The first place where two texts differ, with what is around it.
pub fn different(what: &str, ts: &str, rust: &str) -> Found {
    if ts == rust {
        return None;
    }
    let at = ts.bytes().zip(rust.bytes()).position(|(a, b)| a != b).unwrap_or(ts.len().min(rust.len()));
    let cut = |s: &str| String::from_utf8_lossy(&s.as_bytes()[at.saturating_sub(200).min(s.len())..(at + 200).min(s.len())]).into_owned();
    Some(format!("{what}\n    TypeScript  {}\n    Rust        {}", cut(ts), cut(rust)))
}

pub fn checkout() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
}

fn bun() -> Option<String> {
    let bun = std::env::var("BUN").unwrap_or_else(|_| "bun".into());
    Command::new(&bun).arg("--version").output().is_ok_and(|o| o.status.success()).then_some(bun)
}

/// Recursive copy of regular files and directories, without spawning a subprocess per record.
fn copy_tree(src: &Path, dst: &Path) {
    let Ok(meta) = std::fs::metadata(src) else { return };
    if meta.is_dir() {
        std::fs::create_dir_all(dst).unwrap();
        let mut entries: Vec<_> = std::fs::read_dir(src).unwrap().flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            copy_tree(&entry.path(), &dst.join(entry.file_name()));
        }
    } else if meta.is_file() {
        std::fs::copy(src, dst).unwrap();
    }
}

/// Some hundred records of every kind out of the content, so that rules parity stays O(1) with respect to live record count.
/// The first ones: they stay the same when records are added, so a merge of records does not change the random input.
fn sample(to: &Path) {
    const EACH: usize = 200;
    for dir in ["baseline", "governance", "policy", "config"] {
        let src = checkout().join(dir);
        if src.exists() {
            copy_tree(&src, &to.join(dir));
        }
    }
    for dir in [
        "findings", "findings/coverage", "graveyard", "tasks", "leads", "reviews", "decisions", "people", "web", "graph/concepts", "graph/spec", "graph/code", "graph/implementations", "graph/questions", "explainer", "proofs",
        "crosstest/adapters", "crosstest/vectors", "campaigns",
    ] {
        let source = checkout().join(dir);
        let Ok(entries) = std::fs::read_dir(&source) else { continue };
        let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().into_string().unwrap()).filter(|n| dir != "findings" || n.starts_with("FND-")).collect();
        names.sort();
        std::fs::create_dir_all(to.join(dir)).unwrap();
        for name in names.iter().take(EACH) {
            copy_tree(&source.join(name), &to.join(dir).join(name));
        }
    }
}

/// Content root for `content` and `cases`: defaults to the deterministic ~1.5k slice (`sample`) so CI stays O(1),
/// unless overridden by `SHRINCS_RULES_REPO_ROOT`, `SHRINCS_RULES_SLICE=0`, or `SHRINCS_FULL_REAL_REPO_TESTS=1`.
fn rules_content_root<'a>(sample: &'a Path) -> Cow<'a, Path> {
    if let Ok(custom) = std::env::var("SHRINCS_RULES_REPO_ROOT") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Cow::Owned(PathBuf::from(trimmed));
        }
    }
    let full = match std::env::var("SHRINCS_RULES_SLICE").as_deref() {
        Ok("0" | "false" | "off") => true,
        Ok("1" | "true" | "on") => false,
        _ => matches!(std::env::var("SHRINCS_FULL_REAL_REPO_TESTS").as_deref(), Ok("1" | "true")),
    };
    if full { Cow::Borrowed(checkout()) } else { Cow::Borrowed(sample) }
}

/// How many lines were compared, and what differs.
fn run(part: &Part, bun: &str, dir: &Path, sample: &Path) -> (usize, Vec<String>) {
    let (seed, scale) = (std::env::var("RULES_SEED").unwrap_or("1".into()), std::env::var("RULES_SCALE").map_or(1, |s| s.parse().expect("RULES_SCALE")));
    let count = part.count * scale;
    let out = if let Some(input) = std::env::var_os("SHRINCS_RULES_INPUT_DIR") {
        // ci-rust-tests.ts ran the same generator after cargo test --no-run.
        PathBuf::from(input).join(format!("{}-{count}-{seed}.jsonl", part.name))
    } else {
        let out = dir.join(format!("{}.jsonl", part.name));
        let script = checkout().join(format!("rust-api/tests/rules/{}.ts", part.name));
        let content = if part.shard() == "generated" { Cow::Borrowed(sample) } else { rules_content_root(sample) };
        let made = Command::new(bun).arg(script).arg(&out).arg(count.to_string()).arg(seed).arg(content.as_ref()).output().unwrap();
        if !made.status.success() {
            return (0, vec![format!("{}.ts failed:\n{}", part.name, String::from_utf8_lossy(&made.stderr))]);
        }
        out
    };
    let parse = |l: std::io::Result<Vec<u8>>| js::parse(&js::from_utf8(&l.unwrap())).expect("JSON");
    let mut lines = BufReader::new(std::fs::File::open(&out).unwrap()).split(b'\n');
    let number = |(i, found): (usize, Found)| found.map(|f| format!("line {}: {f}", i + 1));
    let caught = |f: &dyn Fn() -> Found| catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|p| Some(format!("Rust panics: {}", p.downcast_ref::<String>().map(String::as_str).or(p.downcast_ref::<&str>().copied()).unwrap_or("?"))));
    match part.compare {
        Compare::All(f) => { let all: Vec<Value> = lines.map(parse).collect(); (all.len(), f(&all)) }
        Compare::Line(f) => { let all: Vec<_> = lines.collect(); (all.len(), all.into_par_iter().enumerate().filter_map(|(i, l)| { let v = parse(l); number((i, caught(&|| f(&v)))) }).collect()) }
        Compare::After(f) => {
            let first = parse(lines.next().unwrap());
            let all: Vec<_> = lines.collect();
            (all.len(), all.into_par_iter().enumerate().filter_map(|(i, l)| { let v = parse(l); number((i + 1, caught(&|| f(&first, &v)))) }).collect())
        }
    }
}

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn main() -> ExitCode {
    let shard = std::env::var("SHRINCS_RULES_SHARD");
    let shard = match shard.as_deref() {
        Err(std::env::VarError::NotPresent) => None,
        Ok(s @ ("content" | "cases" | "generated")) => Some(s),
        _ => {
            eprintln!("SHRINCS_RULES_SHARD must be content, cases or generated when set");
            return ExitCode::FAILURE;
        }
    };
    let names: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
    let parts: Vec<&Part> = PARTS.iter().filter(|p| shard.is_none_or(|s| s == p.shard()))
        .filter(|p| names.is_empty() || names.iter().any(|n| n == p.name)).collect();
    if parts.is_empty() {
        // `cargo test NAME` for a test elsewhere.
        return ExitCode::SUCCESS;
    }
    let Some(bun) = bun() else {
        if std::env::var_os("CI").is_some() {
            eprintln!("the comparison of the rules needs Bun 1.4.5");
            return ExitCode::FAILURE;
        }
        println!("SKIPPED: the rules were not compared with checker/, because there is no Bun");
        return ExitCode::SUCCESS;
    };
    let started = Instant::now();
    rayon::ThreadPoolBuilder::new().stack_size(32 << 20).build_global().unwrap();
    std::panic::set_hook(Box::new(|p| if std::env::var_os("RUST_BACKTRACE").is_some() { eprintln!("{p}\n{}", std::backtrace::Backtrace::capture()) }));
    let temp = Temp(std::env::temp_dir().join(format!("shrincs-rules-{}", std::process::id())));
    let records = temp.0.join("content");
    std::fs::create_dir_all(&records).unwrap();
    let needs_sample = std::env::var_os("SHRINCS_RULES_INPUT_DIR").is_none()
        && parts.iter().any(|p| p.shard() == "generated" || rules_content_root(&records).as_ref() == records.as_path());
    if needs_sample {
        sample(&records);
    }
    // Each Bun process needs up to some GB for the whole content: two at a time.
    let next = std::sync::atomic::AtomicUsize::new(0);
    let failed = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|s| {
        for _ in 0..2 {
            s.spawn(|| while let Some(part) = parts.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                let t = Instant::now();
                let (n, found) = run(part, &bun, &temp.0, &records);
                let (odd, mut found): (Vec<String>, Vec<String>) = found.into_iter().partition(|f| f.contains(PARSER));
                if odd.len() as f64 > n as f64 * part.parser {
                    found.insert(0, format!("{PARSER}: {} times", odd.len()));
                    found.extend(odd);
                }
                let shown: Vec<String> = found.iter().take(3).map(|f| format!("\n  {}", f.replace('\n', "\n  "))).collect();
                println!("{:<13} {n:>7} compared, {} different, {:.1} s{}", part.name, found.len(), t.elapsed().as_secs_f64(), shown.concat());
                if !found.is_empty() || n == 0 {
                    failed.store(true, std::sync::atomic::Ordering::Relaxed);
                }
            });
        }
    });
    println!("rules: {:.0} s", started.elapsed().as_secs_f64());
    if failed.into_inner() {
        println!("checker/ and rust-api/src/checker/ no longer agree. Make the same change in both.");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
