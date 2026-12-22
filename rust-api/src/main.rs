//! The API server. See server.rs, and api_config.rs for the environment.
#[global_allocator]
static ALLOC: mimalloc::MiMalloc = mimalloc::MiMalloc;

use shrincs_api::{api_config::{Env, load_api_config}, ctl, migrations::MIGRATIONS, server::{BLOCKING_THREADS, Parts, print, serve}};
use tokio::signal::unix::{SignalKind, signal};

/// The first SIGTERM or SIGINT. Later ones are handled too, so that they do not end the process in the middle of the shutdown.
fn signals() -> impl Future<Output = &'static str> + Send + 'static {
    let mut term = signal(SignalKind::terminate()).expect("signal handler");
    let mut int = signal(SignalKind::interrupt()).expect("signal handler");
    let (first, name) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut first = Some(first);
        loop {
            let name = tokio::select! { _ = term.recv() => "SIGTERM", _ = int.recv() => "SIGINT" };
            match first.take() {
                Some(f) => drop(f.send(name)),
                None if name == "SIGTERM" => print("ignoring duplicate SIGTERM during shutdown"),
                None => {}
            }
        }
    });
    async { name.await.unwrap_or("SIGTERM") }
}

/// What the program was built from: a digest of its sources, which scripts/package/rust-api.ts gives. The packager reads it from the
/// file and refuses a program of another checkout.
static SOURCE_MARK: &str = match option_env!("SHRINCS_API_SOURCE_MARK") { Some(mark) => mark, None => "shrincs-api:source=unknown;" };

/// How many database migrations this binary knows. The packager compares it with the checkout, and `shrincs-release back` with the
/// release before.
static MIGRATIONS_MARK: [u8; 27] = {
    let (mut mark, n) = (*b"shrincs-api:migrations=000;", MIGRATIONS.len());
    assert!(n < 1000);
    (mark[23], mark[24], mark[25]) = (b'0' + (n / 100) as u8, b'0' + (n / 10 % 10) as u8, b'0' + (n % 10) as u8);
    mark
};

/// Deeply nested JSON needs more than the default.
const STACK: usize = 16 << 20;

fn main() {
    // So that the linker keeps it.
    std::hint::black_box((&MIGRATIONS_MARK, &SOURCE_MARK));
    let env: Env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    let cpus = std::thread::available_parallelism().map_or(2, usize::from);
    let rayon_threads = env
        .get("RAYON_NUM_THREADS")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or_else(|| (cpus / 2).clamp(2, 4));
    let _ = rayon::ThreadPoolBuilder::new().num_threads(rayon_threads).stack_size(STACK).build_global();
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    match args.split_first() {
        None => {}
        Some((c, rest)) if c == "ctl" => {
            let rest = rest.to_vec();
            let code = std::thread::Builder::new().stack_size(STACK).spawn(move || ctl::main(&rest, &env)).expect("thread").join().unwrap_or(1);
            std::process::exit(code);
        }
        Some(_) => {
            eprintln!("usage: shrincs-api | shrincs-api ctl <command>");
            std::process::exit(2);
        }
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().thread_stack_size(STACK).max_blocking_threads(BLOCKING_THREADS).build().expect("runtime");
    let out = runtime.block_on(async {
        // First, so that a signal during the startup is seen.
        let signals = signals();
        serve(load_api_config(&env, &print)?, Parts::default(), signals).await
    });
    // At once: after a missed deadline, handlers may still use the database, and a commit that is cut is rolled back by SQLite.
    std::process::exit(match out {
        Ok(_) => 0,
        Err(e) => {
            eprintln!("task api failed to start: {e}");
            1
        }
    });
}
