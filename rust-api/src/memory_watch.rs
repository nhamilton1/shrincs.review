//! What the process's memory did around its heavy jobs: for `service.memory_detail` in the live status, and for the next process
//! after an out-of-memory kill (the trail file).
//!
//! The memory cgroup killed the API at its `MemoryMax=24G` eight times on 2026-12-21..23, each time with the anonymous resident
//! memory near 26 GB. A steady 17 GB grows by several GB for a minute or two when heavy jobs (content sync, export, snapshot, atlas
//! and corpus builds) run, and a kill needs some of them at once. This records which ones ran, and how high the memory went.
//!
//! Only the server starts the watch (`start`): replay and the in-process tests never see its fields.
use crate::{aws::system_now, context::App, js, util::Ms};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Weak, atomic::{AtomicU64, Ordering}},
    time::Duration,
};

const SAMPLE_EVERY: Duration = Duration::from_secs(1);
/// Ten minutes of one-second samples: longer than any heavy job (a content sync takes up to about two minutes).
const SAMPLES_KEPT: usize = 600;
/// Finished heavy jobs shown, newest first. `prepare` alone ends one every 30 s, and an import records its phases too.
const JOBS_KEPT: usize = 48;
/// Samples between two writes of the trail file.
const TRAIL_EVERY: u64 = 5;
const MB: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Sample {
    at: Ms,
    rss_mb: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Finished {
    job: &'static str,
    started: Ms,
    ms: u64,
    rss_start_mb: u32,
    rss_end_mb: u32,
    /// The highest resident memory sampled while it ran, its own start and end included.
    rss_max_mb: u32,
}

struct Running {
    id: u64,
    job: &'static str,
    started: Ms,
    rss_start_mb: u32,
}

pub struct MemoryWatch {
    samples: Mutex<VecDeque<Sample>>,
    finished: Mutex<VecDeque<Finished>>,
    running: Mutex<Vec<Running>>,
    next_id: AtomicU64,
    /// The service's cgroup v2 directory (`/sys/fs/cgroup/system.slice/shrincs-api.service`), when it has memory files.
    cgroup: Option<PathBuf>,
    /// Where the trail is written for the next process.
    trail: Option<PathBuf>,
    /// The trail the previous process left: what ran, and how high the memory was, just before it ended.
    previous: Option<Value>,
}

/// The kernel's view of this process, in kB (`/proc/self/status`). Zeros where it is not Linux.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct ProcMemory {
    rss_kb: u64,
    /// `VmHWM`: the highest resident memory since the process started.
    peak_kb: u64,
    anon_kb: u64,
    file_kb: u64,
}

impl ProcMemory {
    fn read() -> ProcMemory {
        std::fs::read_to_string("/proc/self/status").map(|s| ProcMemory::parse(&s)).unwrap_or_default()
    }

    fn parse(status: &str) -> ProcMemory {
        let field = |name: &str| status.lines().find_map(|l| l.strip_prefix(name)?.trim().strip_suffix(" kB")?.parse::<u64>().ok()).unwrap_or(0);
        ProcMemory { rss_kb: field("VmRSS:"), peak_kb: field("VmHWM:"), anon_kb: field("RssAnon:"), file_kb: field("RssFile:") }
    }
}

fn mb_of_kb(kb: u64) -> u32 {
    u32::try_from(kb / 1024).unwrap_or(u32::MAX)
}

fn current_rss_mb() -> u32 {
    mb_of_kb(ProcMemory::read().rss_kb)
}

/// The cgroup v2 directory of this process, from `/proc/self/cgroup` (`0::/system.slice/shrincs-api.service`).
fn own_cgroup() -> Option<PathBuf> {
    let line = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    let path = line.lines().find_map(|l| l.strip_prefix("0::"))?.trim();
    let dir = Path::new("/sys/fs/cgroup").join(path.trim_start_matches('/'));
    dir.join("memory.current").is_file().then_some(dir)
}

/// `memory.current`, `memory.peak` and `memory.max` in MB, and the counters of `memory.events` (`max`, `oom`, `oom_kill`, ...).
fn cgroup_json(dir: &Path) -> Value {
    let read = |name: &str| std::fs::read_to_string(dir.join(name)).ok();
    let mb = |name: &str| read(name).and_then(|v| v.trim().parse::<u64>().ok()).map(|b| b / MB);
    let events: serde_json::Map<String, Value> = read("memory.events")
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once(' ').and_then(|(k, v)| Some((k.to_owned(), Value::from(v.trim().parse::<u64>().ok()?)))))
        .collect();
    // "max" when the cgroup has no limit.
    let max_mb = read("memory.max").and_then(|v| v.trim().parse::<u64>().ok()).map(|b| b / MB);
    json!({ "current_mb": mb("memory.current"), "peak_mb": mb("memory.peak"), "max_mb": max_mb, "events": events })
}

/// Starts the watch for `app`: a sampler thread, and a trail file beside the database. Once per process; later calls do nothing.
pub fn start(app: &App, trail: Option<PathBuf>) {
    let previous = trail.as_deref().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let watch = Arc::new(MemoryWatch::new(own_cgroup(), trail, previous));
    if app.memory_watch.set(watch.clone()).is_err() {
        return;
    }
    let weak = Arc::downgrade(&watch);
    drop(watch);
    // Ends when the app, and with it the watch, is gone. Without a thread there are no samples, and jobs record their own ends.
    let _ = std::thread::Builder::new().name("memory-watch".into()).spawn(move || sample_until_gone(&weak));
}

fn sample_until_gone(weak: &Weak<MemoryWatch>) {
    for n in 1u64.. {
        std::thread::sleep(SAMPLE_EVERY);
        let Some(watch) = weak.upgrade() else { return };
        watch.push_sample(Sample { at: system_now(), rss_mb: current_rss_mb() });
        if n % TRAIL_EVERY == 0 {
            watch.write_trail();
        }
    }
}

impl MemoryWatch {
    fn new(cgroup: Option<PathBuf>, trail: Option<PathBuf>, previous: Option<Value>) -> MemoryWatch {
        MemoryWatch {
            samples: Mutex::new(VecDeque::with_capacity(SAMPLES_KEPT)),
            finished: Mutex::new(VecDeque::with_capacity(JOBS_KEPT)),
            running: Mutex::default(),
            next_id: AtomicU64::new(0),
            cgroup,
            trail,
            previous,
        }
    }

    fn push_sample(&self, s: Sample) {
        let mut samples = self.samples.lock();
        if samples.len() == SAMPLES_KEPT {
            samples.pop_front();
        }
        samples.push_back(s);
    }

    /// The highest sample at or after `since`.
    fn max_since(&self, since: Ms) -> Option<u32> {
        self.samples.lock().iter().rev().take_while(|s| s.at >= since).map(|s| s.rss_mb).max()
    }

    fn begin(&self, job: &'static str, started: Ms, rss_start_mb: u32) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.running.lock().push(Running { id, job, started, rss_start_mb });
        id
    }

    fn end(&self, id: u64, now: Ms, rss_end_mb: u32) {
        let running = {
            let mut all = self.running.lock();
            let at = all.iter().position(|r| r.id == id);
            at.map(|i| all.swap_remove(i))
        };
        let Some(r) = running else { return };
        let rss_max_mb = self.max_since(r.started).unwrap_or(0).max(r.rss_start_mb).max(rss_end_mb);
        let done = Finished { job: r.job, started: r.started, ms: u64::try_from(now - r.started).unwrap_or(0), rss_start_mb: r.rss_start_mb, rss_end_mb, rss_max_mb };
        let mut finished = self.finished.lock();
        if finished.len() == JOBS_KEPT {
            finished.pop_back();
        }
        finished.push_front(done);
    }

    /// Everything but `previous_run`, which the trail must not nest.
    fn snapshot(&self, now: Ms, proc: ProcMemory) -> Value {
        let windows = {
            let samples = self.samples.lock();
            let max_within = |secs: i64| samples.iter().rev().take_while(|s| s.at >= now - secs * 1000).map(|s| s.rss_mb).max();
            [max_within(60), max_within(300), max_within(600)]
        };
        let running: Vec<Value> = self
            .running
            .lock()
            .iter()
            .map(|r| json!({ "job": r.job, "since": js::iso(r.started), "rss_start_mb": r.rss_start_mb }))
            .collect();
        let recent: Vec<Value> = self
            .finished
            .lock()
            .iter()
            .map(|f| json!({ "job": f.job, "at": js::iso(f.started), "ms": f.ms, "rss_start_mb": f.rss_start_mb, "rss_end_mb": f.rss_end_mb, "rss_max_mb": f.rss_max_mb }))
            .collect();
        json!({
            "at": js::iso(now),
            "rss_mb": mb_of_kb(proc.rss_kb),
            "peak_rss_mb": mb_of_kb(proc.peak_kb),
            "anon_mb": mb_of_kb(proc.anon_kb),
            "file_mb": mb_of_kb(proc.file_kb),
            "rss_max_1m_mb": windows[0],
            "rss_max_5m_mb": windows[1],
            "rss_max_10m_mb": windows[2],
            "cgroup": self.cgroup.as_deref().map(cgroup_json),
            "running": running,
            "recent": recent,
        })
    }

    /// Written to a temporary file and renamed, so that a kill mid-write leaves the last whole trail.
    fn write_trail(&self) {
        let Some(path) = &self.trail else { return };
        let body = js::stringify(&self.snapshot(system_now(), ProcMemory::read()));
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, body).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// `service.memory_detail` of the live status. None unless the server started the watch.
pub fn status(app: &App) -> Option<Value> {
    let watch = app.memory_watch.get()?;
    let mut out = watch.snapshot(system_now(), ProcMemory::read());
    if let Some(previous) = &watch.previous {
        out["previous_run"] = previous.clone();
    }
    Some(out)
}

/// Records one heavy job from its start to its drop. Does nothing when the watch is not started.
#[must_use = "the job is recorded until the guard is dropped"]
pub struct HeavyJob {
    watch: Option<(Arc<MemoryWatch>, u64)>,
}

impl HeavyJob {
    pub(crate) fn start(watch: Option<&Arc<MemoryWatch>>, job: &'static str) -> HeavyJob {
        HeavyJob { watch: watch.map(|w| (w.clone(), w.begin(job, system_now(), current_rss_mb()))) }
    }
}

impl Drop for HeavyJob {
    fn drop(&mut self) {
        if let Some((watch, id)) = self.watch.take() {
            watch.end(id, system_now(), current_rss_mb());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_status_fields_are_read_in_kb() {
        let status = "Name:\tshrincs-api\nVmHWM:\t26544436 kB\nVmRSS:\t17342000 kB\nRssAnon:\t17000000 kB\nRssFile:\t  342000 kB\n";
        assert_eq!(ProcMemory::parse(status), ProcMemory { rss_kb: 17_342_000, peak_kb: 26_544_436, anon_kb: 17_000_000, file_kb: 342_000 });
        assert_eq!(ProcMemory::parse("garbage"), ProcMemory::default());
    }

    #[test]
    fn a_job_records_the_highest_sample_while_it_ran_and_jobs_are_kept_newest_first() {
        let w = MemoryWatch::new(None, None, None);
        w.push_sample(Sample { at: 900, rss_mb: 30_000 }); // before the job: not its own
        let id = w.begin("content-sync", 1_000, 17_000);
        for (at, rss_mb) in [(1_000, 17_100), (2_000, 21_600), (3_000, 18_000)] {
            w.push_sample(Sample { at, rss_mb });
        }
        let running = w.snapshot(3_500, ProcMemory::default());
        assert_eq!(running["running"][0]["job"], "content-sync");
        w.end(id, 4_000, 17_500);
        let other = w.begin("export", 4_000, 17_500);
        w.end(other, 5_000, 17_600);
        let s = w.snapshot(5_000, ProcMemory::default());
        assert!(s["running"].as_array().unwrap().is_empty());
        assert_eq!(s["recent"][0]["job"], "export");
        assert_eq!(s["recent"][1], json!({ "job": "content-sync", "at": js::iso(1_000), "ms": 3_000, "rss_start_mb": 17_000, "rss_end_mb": 17_500, "rss_max_mb": 21_600 }));
        assert_eq!(s["rss_max_1m_mb"], 30_000);
    }

    #[test]
    fn samples_and_jobs_stay_bounded() {
        let w = MemoryWatch::new(None, None, None);
        for at in 0..(SAMPLES_KEPT as Ms + 50) {
            w.push_sample(Sample { at, rss_mb: 1 });
        }
        for n in 0..(JOBS_KEPT + 5) {
            let id = w.begin("job", n as Ms, 1);
            w.end(id, n as Ms + 1, 1);
        }
        assert_eq!((w.samples.lock().len(), w.finished.lock().len()), (SAMPLES_KEPT, JOBS_KEPT));
        assert_eq!(w.samples.lock().front().unwrap().at, 50);
    }

    #[test]
    fn the_trail_is_written_whole_without_the_previous_run() {
        let dir = std::env::temp_dir().join(format!("shrincs-memory-watch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("memory-trail.json");
        let w = MemoryWatch::new(None, Some(path.clone()), None);
        let _running = w.begin("export", system_now(), 17_000);
        w.write_trail();
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written["running"][0]["job"], "export");
        assert!(written.get("previous_run").is_none() && !path.with_extension("json.tmp").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
