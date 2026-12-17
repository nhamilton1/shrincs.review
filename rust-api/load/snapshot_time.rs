// How long the snapshot takes: the first time, again after the changes of a busy minute, and with new content (the last round). Also
// whether it is what `build_snapshot` gives. It writes to DB: give it a copy.
//   cargo run --release --example snapshot_time -- DB CONTENT [THREADS] [ROUNDS]
#[global_allocator]
static ALLOC: mimalloc::MiMalloc = mimalloc::MiMalloc;
use serde_json::Value;
use shrincs_api::{checker::loader, context::{App, CallError, Content, DiskLoader, Host, Outbound}, db::{Db, open_db, open_reader}, js::{self, Utf8}, snapshot::build_snapshot, snapshot_build::{Beside, Kept, build}, snapshot_service::gzip};
use std::{io::Read, path::Path, sync::{Arc, atomic::{AtomicI64, Ordering::SeqCst}}, time::{Duration, Instant, SystemTime}};
static NOW: AtomicI64 = AtomicI64::new(0);
struct Fixed;
impl Host for Fixed { fn now(&self) -> i64 { NOW.load(SeqCst) } fn random(&self) -> f64 { 0.5 } fn random_bytes(&self, n: usize) -> Vec<u8> { (0..n as u64).map(|i| ((NOW.load(SeqCst) as u64 ^ i << 40).wrapping_mul(0x9e37_79b9_7f4a_7c15).rotate_left(23).wrapping_mul(0xbf58_476d_1ce4_e5b9) >> 56) as u8).collect() } }
struct Nothing;
impl Outbound for Nothing { fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { unreachable!() } }
fn rss() -> u64 { std::fs::read_to_string("/proc/self/status").unwrap().lines().find_map(|l| l.strip_prefix("VmRSS:")?.trim().split(' ').next()?.parse::<u64>().ok()).unwrap() / 1024 }
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (db, root) = (a[1].clone(), std::path::PathBuf::from(&a[2]));
    let number = |i: usize, d: usize| a.get(i).map_or(d, |n| n.parse().unwrap());
    let (threads, rounds) = (number(3, 4), number(4, 4));
    NOW.store(SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64, SeqCst);
    std::thread::Builder::new().stack_size(64 << 20).spawn(move || {
        let repo = loader::load_repo(&root).map_err(|e| format!("{e:?}")).unwrap();
        let content = Content { policy: loader::load_policy(&root).unwrap().into(), governance: loader::load_governance(&root).unwrap().into(), repo: Some(repo.into()), repo_root: root.to_string_lossy().into() };
        let app = Arc::new(App::new(Box::new(Fixed), Box::new(Nothing), Box::new(DiskLoader), Default::default(), Default::default(), Default::default(), content));
        let writer = open_db(Some(Path::new(&db))).unwrap();
        let reader = open_reader(Path::new(&db)).unwrap();
        let beside = Beside((1..threads).map(|_| open_reader(Path::new(&db)).unwrap()).collect());
        let mut kept = Kept::default();
        let ms = |d: Duration| d.as_secs_f64() * 1e3;
        for round in 1..=rounds {
            if round == rounds && round > 1 {
                println!("-- new content");
                let repo = loader::load_repo(&root).map_err(|e| format!("{e:?}")).unwrap();
                app.content.write().repo = Some(repo.into());
            }
            let now = NOW.load(SeqCst);
            let before = rss();
            let t = Instant::now();
            let built = build(&app, &|| Db::hold_reader(&reader), &beside, &mut kept, now, &|| {}).map_err(|_| "build").unwrap();
            let took = t.elapsed();
            let after = rss();
            let ctx = app.ctx(Db::hold_reader(&reader)).deferring_throughput_audit(now);
            let t = Instant::now();
            let v = build_snapshot(&ctx, 500, false).map_err(|_| "reference").unwrap();
            let want = js::stringify(&v).into_utf8();
            drop(v);
            let reference = t.elapsed();
            let t = Instant::now();
            let old = gzip(&want).map_err(|_| "gzip").unwrap().len();
            let zipped = t.elapsed();
            let raw = built.body.raw();
            let mut unzipped = vec![];
            flate2::read::GzDecoder::new(&*built.body.gzip).read_to_end(&mut unzipped).unwrap();
            let same = *raw == *want && unzipped == want;
            println!("== round {round}: {:.0} ms with {threads} threads; as before {:.0} ms ({:.0} + gzip {:.0}); {} bytes, compressed {} (before {old}), same: {same}, RSS {before} -> {after} MiB", ms(took), ms(reference + zipped), ms(reference), ms(zipped), raw.len(), built.body.gzip.len());
            if !same {
                let at = raw.iter().zip(want.iter()).position(|(a, b)| a != b).unwrap_or(raw.len().min(want.len()));
                println!("   at {at}:\n   {}\n   {}", String::from_utf8_lossy(&raw[at.saturating_sub(200)..(at + 100).min(raw.len())]), String::from_utf8_lossy(&want[at.saturating_sub(200)..(at + 100).min(want.len())]));
            }
            let mut times = built.times;
            times.sort_by_key(|t| std::cmp::Reverse(t.1));
            println!("   {}", times.iter().take(22).map(|(n, t)| format!("{n} {:.0}", ms(*t))).collect::<Vec<_>>().join(", "));
            drop(ctx);
            // The changes of a busy minute: 150 heartbeats, 60 released and 40 fulfilled leases, 40 tasks, 120 ledger entries.
            let w = Db::hold(&writer);
            let iso = js::iso(now + 30_000);
            w.tx(|| {
                w.run("UPDATE leases SET last_heartbeat_at = ?1 WHERE id IN (SELECT id FROM leases WHERE state = 'active' ORDER BY random() LIMIT 150)", [&iso])?;
                for (state, n) in [("released", 60), ("fulfilled", 40)] {
                    w.run(&format!("UPDATE leases SET state = '{state}', ended_at = ?1 WHERE id IN (SELECT id FROM leases WHERE state = 'active' ORDER BY random() LIMIT {n})"), [&iso])?;
                }
                w.run("UPDATE tasks SET flagged = 1 - flagged WHERE id IN (SELECT id FROM tasks ORDER BY random() LIMIT 40)", [])?;
                w.run("INSERT INTO ledger SELECT seq + 120, person, centipoints, event, subject, policy_version, ?1, agent, reverses, reversal_reason FROM ledger ORDER BY seq DESC LIMIT 120", [&iso]).map(drop)
            }).map_err(|_| "changes").unwrap();
            NOW.fetch_add(60_000, SeqCst);
        }
    }).unwrap().join().unwrap();
}
