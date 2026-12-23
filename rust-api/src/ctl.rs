//! `shrincs-api ctl`: what an operator and the timers of the API host do with the database while the server runs. `shrincs-admin`
//! runs it as the service user, with /etc/shrincs/api.env only: no secrets and no addresses, so nothing here calls out.
//!
//! ```text
//! ctl control <action> --reason <text> [--operator <name>] [--body <json>] [key=value ...]     operator controls (ADR 0030)
//! ctl controls                                                                                 the listing (private)
//! ctl auto-review status|backfill|retry|confirm|clear|prover-verified ...                      automatic AI review (ADR 0035)
//! ctl patron-bot mint-session --id <id> --login <login> --reason <text>                        patron bot session (ADR 5101)
//! ctl export [--dir <path>]                                                                    the public data, as files
//! ctl check                                                                                    whether the server can start here
//! ```
//!
//! **Beside a running server:** every command is one short transaction under `BEGIN IMMEDIATE`, as a request is, and waits up to 5 s
//! for the writer. The export reads on a read-only connection and holds nobody up. No command creates a database or migrates one:
//! only the server does that, so a timer that runs in the middle of an upgrade cannot change the schema under the old server.
use crate::{
    api_config::{self, Env}, autoreview::{auto_review_enabled, auto_review_status, backfill, clear_designation, confirm_designation, prover_verified, retry_failed}, checker::loader::{self, read_content},
    contentsync::boot_content_root, context::{ApiConfig, ApiSecrets, App, CallError, Content, Ctx, DiskLoader, Flags, Outbound}, db::{Db, open_existing, open_reader, require_schema, schema_version}, js, migrations::MIGRATIONS,
    ops::{is_operator, list_controls, operator_control}, people::record_throughput_changes, server::System, snapshot::export_data, util::{Error, Object},
};
use serde_json::{Value, json};
use std::{path::{Path, PathBuf}, sync::Arc};

type Out = Result<Value, String>;

const USAGE: &str = "usage: shrincs-api ctl control <action> --reason <text> [key=value ...] | controls | auto-review <subcommand> | patron-bot mint-session --id <id> --login <login> --reason <text> | export [--dir <path>] | check";
const AUTO_REVIEW_USAGE: &str = "usage: auto-review status | backfill [--kind finding|object] [--dry-run] | retry [--object <ID>] [--dry-run] | confirm <ID> --reason <text> | clear <ID> --reason <text> | prover-verified <FND> --evidence <text>";
const PATRON_BOT_USAGE: &str = "usage: patron-bot mint-session --id <id> --login <login> --reason <text>";

struct Nobody;
impl Outbound for Nobody {
    fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> {
        Err(CallError::NotPorted("an operator command calls nobody"))
    }
}

fn shown(e: Error) -> String {
    match e { Error::Api(e) => e.message(), Error::Internal(text) => text, Error::NotPorted(what) => format!("not ported: {what}") }
}

fn required<'a>(env: &'a Env, name: &str) -> Result<&'a str, String> {
    env.get(name).map(String::as_str).filter(|v| !v.is_empty()).ok_or_else(|| format!("missing {name} in the environment (/etc/shrincs/api.env)"))
}

/// The API as a command sees it: the content that the server boots from, its limits and its review gate, without its clients. A
/// command can settle the ledger: with older content or without the gate it would post entries that the server takes back.
pub fn app(env: &Env, whole_repo: bool) -> Result<Arc<App>, String> {
    let release = std::path::absolute(required(env, "CONTENT_ROOT")?).map_err(|_| "invalid environment variable CONTENT_ROOT")?;
    let state_dir = env.get("CONTENT_STATE_DIR").map_or("/var/lib/shrincs/content", String::as_str);
    let root = if env.get("CONTENT_SYNC").is_some_and(|s| s == "0") { release } else { boot_content_root(&release, Path::new(state_dir)).root };
    let file = read_content(&root, "config/project.json").map_err(|_| "cannot read config/project.json")?;
    let project = js::parse(&js::from_utf8(&file)).ok_or("invalid config/project.json")?;
    let value = |name: &str, key: &str| env.get(name).cloned().or_else(|| project.get(key)?.as_str().map(str::to_owned));
    let needed = |name: &str, key: &str| value(name, key).ok_or_else(|| format!("invalid config/project.json: {key}"));
    let site_origin = needed("SITE_ORIGIN", "siteOrigin")?;
    let quota = env.get("JOB_QUOTA_PER_DAY").map_or(5.0, |v| js::to_number(v));
    if quota.fract() != 0.0 || !(0.0..=9_007_199_254_740_991.0).contains(&quota) {
        return Err("invalid environment variable JOB_QUOTA_PER_DAY".into());
    }
    let config = ApiConfig {
        api_base: env.get("API_BASE").cloned().unwrap_or_else(|| format!("{site_origin}/api/v1")), site_origin, protocol_version: needed("PROTOCOL_VERSION", "protocolVersion")?,
        content_repo: needed("CONTENT_REPO", "contentRepo")?, minisign_pubkey: value("MINISIGN_PUBKEY", "minisignPubkey"), job_quota_per_day: quota as i64, ..ApiConfig::default()
    };
    let content = Content {
        policy: loader::load_policy(&root)?.into(), governance: loader::load_governance(&root)?.into(), repo: if whole_repo { Some(loader::load_repo(&root)?.into()) } else { None },
        repo_root: root.to_string_lossy().into(),
    };
    let flags = Flags { auto_review_gate: auto_review_enabled(&|k| env.get(k).cloned()).is_some(), started_at: js::iso(crate::aws::system_now()), ..Flags::default() };
    // Nothing that an operator does needs a secret.
    let unused = || "a-command-has-no-secrets".to_owned();
    let secrets = ApiSecrets { internal_hmac_key: unused(), address_hash_key: unused(), bot_request_key: unused(), ..ApiSecrets::default() };
    Ok(Arc::new(App::new(Box::new(System { fixed_now: None }), Box::new(Nobody), Box::new(DiskLoader), config, secrets, flags, content)))
}

/// Runs `work` on the database of the server. The connection is closed afterwards, also after an error.
fn with_database(env: &Env, whole_repo: bool, work: impl FnOnce(&Ctx, &str) -> crate::util::Res<Value>) -> Out {
    let path = required(env, "DB_PATH")?;
    let app = app(env, whole_repo)?;
    let db = open_existing(Path::new(path)).map_err(shown)?;
    let out = work(&app.ctx(Db::hold(&db)), &request_id()).map_err(shown);
    // The server keeps sets read from leases, pull requests and submissions; after a command it reads them again (also after an
    // error: part of the work may be written).
    crate::links::note_external_write(&Db::hold(&db)).map_err(shown)?;
    out
}

/// `op-<a random UUID>`.
fn request_id() -> String {
    let mut b = [0; 16];
    getrandom::fill(&mut b).expect("random source");
    (b[6], b[8]) = (b[6] & 0x0f | 0x40, b[8] & 0x3f | 0x80);
    let hex = crate::util::hex(&b);
    format!("op-{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// The actor and the body of `POST /api/v1/admin/control`. A value that is JSON (a number, a list, true) is used as such, anything
/// else is a string. `--body` gives the whole body; flags and pairs override its fields.
pub fn parse_control_args(args: &[String]) -> Result<(String, Object), String> {
    let (mut body, mut actor, mut pairs) = (Object::new(), "operator:ssm".to_owned(), Vec::<(String, Value)>::new());
    let mut args = args.iter();
    while let Some(a) = args.next() {
        let mut next = || args.next().ok_or(format!("{a} needs a value"));
        match a.as_str() {
            "--reason" => pairs.push(("reason".into(), next()?.as_str().into())),
            "--operator" => actor = format!("operator:{}", next()?),
            "--body" => match js::parse(next()?) { Some(Value::Object(o)) => body = o, _ => return Err("--body must be a JSON object".into()) },
            _ if a.starts_with("--") => return Err(format!("unknown flag {a}")),
            _ => match a.split_once('=') {
                Some((k, raw)) => {
                    if k.is_empty() || !k.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
                        return Err(format!("bad key {k}"));
                    }
                    pairs.push((k.into(), js::parse(raw).unwrap_or_else(|| raw.into())));
                }
                None if !body.contains_key("action") && !pairs.iter().any(|p| p.0 == "action") => pairs.push(("action".into(), a.as_str().into())),
                None => return Err(format!("unexpected argument {a}")),
            },
        }
    }
    body.extend(pairs);
    if is_operator(&actor) { Ok((actor, body)) } else { Err("--operator: lower-case letters, digits and dashes".into()) }
}

fn auto_review(env: &Env, args: &[String]) -> Out {
    let (sub, rest) = args.split_first().map_or(("", args), |(s, rest)| (s.as_str(), rest));
    let flag = |name: &str| rest.iter().position(|a| a == name).and_then(|i| rest.get(i + 1)).map(String::as_str);
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let operator = flag("--operator").unwrap_or("ssm");
    if operator.len() > 39 || operator.starts_with('-') || operator.is_empty() || !operator.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') {
        return Err("--operator must be a short lowercase name".into());
    }
    let actor = format!("operator:{operator}");
    let id = rest.first().map(String::as_str).filter(|id| !id.is_empty() && !id.starts_with("--"));
    // The finding or object, and the text that has to go with it.
    let about = |usage: &str, name: &str, missing: &str| -> Result<(String, String), String> {
        let id = id.ok_or_else(|| format!("auto-review {sub} {usage}"))?;
        Ok((id.to_owned(), flag(name).filter(|t| !t.is_empty()).ok_or(missing)?.to_owned()))
    };
    match sub {
        "status" => with_database(env, true, |ctx, _| auto_review_status(ctx, Some(&|k| env.get(k).cloned()))),
        "retry" => {
            let object = flag("--object");
            if rest.iter().any(|a| a == "--object") && object.is_none_or(|o| o.is_empty() || o.starts_with("--")) {
                return Err("--object <ID>".into());
            }
            with_database(env, true, |ctx, rid| retry_failed(ctx, object, dry_run, &actor, rid))
        }
        "backfill" => {
            let kind = flag("--kind");
            if kind.is_some_and(|k| k != "finding" && k != "object") {
                return Err("--kind must be finding or object".into());
            }
            with_database(env, true, |ctx, rid| backfill(ctx, kind, dry_run, &actor, rid))
        }
        "confirm" | "clear" => {
            let (id, reason) = about("<ID> --reason <text>", "--reason", "--reason is required")?;
            with_database(env, true, |ctx, rid| if sub == "confirm" { confirm_designation(ctx, &id, &actor, &reason, rid) } else { clear_designation(ctx, &id, &actor, &reason, rid) })
        }
        "prover-verified" => {
            let (id, evidence) = about("<FND-…> --evidence <text>", "--evidence", "--evidence is required (proof development, compiling CI run, verifier verdict)")?;
            with_database(env, true, |ctx, rid| prover_verified(ctx, &id, &actor, &evidence, rid))
        }
        _ => Err(AUTO_REVIEW_USAGE.into()),
    }
}

/// Writes the public data as the server's own `EXPORT_DIR` job does: one state of the database, read beside the requests. A
/// throughput change that it finds missing in the audit log is written after it, and is in the next export.
fn export(env: &Env, args: &[String]) -> Out {
    let dir = match args {
        [] => env.get("EXPORT_DIR").map_or("/var/lib/shrincs/export", String::as_str),
        [flag, dir] if flag == "--dir" => dir,
        _ => return Err(USAGE.into()),
    };
    let path = PathBuf::from(required(env, "DB_PATH")?);
    let app = app(env, false)?;
    let reader = open_reader(&path).map_err(shown)?;
    require_schema(&reader).map_err(shown)?;
    let ctx = app.ctx(Db::hold_reader(&reader)).deferring_throughput_audit(crate::aws::system_now());
    let out = export_data(&ctx, Path::new(dir), 1000).map_err(shown)?;
    let people = ctx.deferred_throughput();
    drop(ctx);
    if !people.is_empty() {
        let writer = open_existing(&path).map_err(shown)?;
        record_throughput_changes(&app.ctx(Db::hold(&writer)), &people).map_err(shown)?;
        crate::links::note_external_write(&Db::hold(&writer)).map_err(shown)?;
    }
    Ok(json!({ "manifest": out["manifest"], "files": out["files"].as_array().map_or(0, Vec::len) }))
}

/// What `install.sh` asks before it touches the running server: this program runs on this host, and takes its settings and content.
/// It reads everything that the server reads before it listens, and writes nothing.
fn check(env: &Env) -> Out {
    let s = api_config::check(env)?;
    loader::load_rules(&s.repo_root)?;
    loader::load_repo(&s.repo_root)?;
    let own = MIGRATIONS.len() as i64;
    let database = if s.db_path.exists() { Some(schema_version(&open_reader(&s.db_path).map_err(shown)?).map_err(shown)?) } else { None };
    let note = match database {
        Some(v) if v > own => Some("the database was migrated by a newer release: this one leaves it as it is"),
        Some(v) if v < own => Some("the server migrates the database when it starts"),
        _ => None,
    };
    Ok(json!({ "ok": true, "content": s.boot.source, "content_sha": s.boot.sha, "schema": own, "database_schema": database, "note": note }))
}

fn patron_bot(env: &Env, args: &[String]) -> Out {
    let (sub, rest) = args.split_first().map_or(("", args), |(s, rest)| (s.as_str(), rest));
    if sub != "mint-session" {
        return Err(PATRON_BOT_USAGE.into());
    }
    let (mut raw_id, mut login, mut reason) = (None::<String>, None::<String>, None::<String>);
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        let mut next = || it.next().ok_or_else(|| format!("{a} needs a value"));
        match a.as_str() {
            "--id" => raw_id = Some(next()?.clone()),
            "--login" => login = Some(next()?.clone()),
            "--reason" => reason = Some(next()?.clone()),
            _ if a.starts_with("--") => return Err(format!("unknown flag {a}")),
            _ => return Err(format!("unexpected argument {a}")),
        }
    }
    let raw_id = raw_id.ok_or("--id is required")?;
    let id = raw_id.trim().parse::<i64>().ok().filter(|&n| n > 0).ok_or("invalid-input: --id must be a positive integer")?;
    let login = login.ok_or("--login is required")?;
    if !crate::auth::is_valid_github_account_login(js::trim(&login)) {
        return Err("invalid-input: --login must be a valid GitHub login (optional [bot] suffix)".into());
    }
    let reason = reason.filter(|r| !js::trim(r).is_empty()).ok_or("--reason is required")?;
    with_database(env, false, |ctx, rid| crate::auth::mint_patron_bot_session(ctx, id, &login, &reason, rid))
}

pub fn run(args: &[String], env: &Env) -> Out {
    let (command, rest) = args.split_first().map_or(("", args), |(c, rest)| (c.as_str(), rest));
    match command {
        "control" => {
            let (actor, body) = parse_control_args(rest)?;
            with_database(env, false, |ctx, rid| operator_control(ctx, &actor, &body, rid))
        }
        "controls" => with_database(env, false, |ctx, _| list_controls(ctx)),
        "auto-review" => auto_review(env, rest),
        "patron-bot" => patron_bot(env, rest),
        "export" => export(env, rest),
        "check" => check(env),
        _ => Err(USAGE.into()),
    }
}

/// Prints the answer as JSON, or the reason on the error output. Gives the exit code.
pub fn main(args: &[String], env: &Env) -> i32 {
    match run(args, env) {
        Ok(v) => {
            crate::server::print(&js::to_utf8(&js::stringify_indented(&v, 2)));
            0
        }
        Err(e) => {
            eprintln!("shrincs-api ctl: {}", js::to_utf8(&e));
            1
        }
    }
}
