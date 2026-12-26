//! An answer that is being made, for the requests that wait for it: in the server as tasks, without a thread and without a
//! connection; elsewhere on their own thread.
use crate::{context::Ctx, util::Res};
use parking_lot::Mutex;
use std::{future::Future, pin::pin, sync::{Arc, OnceLock}, task::{Context, Wake, Waker}, thread::Thread};
use tokio::sync::Semaphore;

pub struct Latch(Semaphore);
impl Default for Latch {
    fn default() -> Latch {
        Latch(Semaphore::const_new(0))
    }
}

impl Latch {
    /// The answer is there, or will never come.
    pub fn open(&self) {
        self.0.close();
    }
    pub async fn wait(&self) {
        let _ = self.0.acquire().await; // Nobody adds a permit: it ends when the semaphore is closed.
    }
    pub fn block(&self) {
        struct Parked(Thread);
        impl Wake for Parked {
            fn wake(self: Arc<Self>) {
                self.0.unpark();
            }
        }
        let waker = Waker::from(Arc::new(Parked(std::thread::current())));
        let mut wait = pin!(self.wait());
        while wait.as_mut().poll(&mut Context::from_waker(&waker)).is_pending() {
            std::thread::park();
        }
    }
}

/// Called with the name of what is being made, before that. For tests that make it slow.
#[derive(Default)]
pub struct MakingHook(pub OnceLock<Box<dyn Fn(&'static str) + Send + Sync>>);

/// Something kept that one request makes while the others wait outside (`Ctx::wait_for`). A lock that is held meanwhile would keep
/// the reader and the thread of each of them.
#[derive(Default)]
pub struct OneMaker(Mutex<Option<Arc<Latch>>>);
impl OneMaker {
    /// What `kept` finds, or what `make` makes and keeps.
    pub fn get<T>(&self, ctx: &Ctx, name: &'static str, kept: impl Fn() -> Option<T>, make: impl FnOnce() -> Res<T>) -> Res<T> {
        self.get_in(ctx, name, false, kept, make)
    }

    /// `get` for something that takes GB to make (the MCP corpus, the knowledge atlas): a request that waited too long for another
    /// to make it is told to come again (`still-building`) instead of making its own. Each such request made one beside the first:
    /// seven corpus builds at once after an import took the API past its memory limit (2026-12-26, 19 kills in three days).
    pub fn get_once<T>(&self, ctx: &Ctx, name: &'static str, kept: impl Fn() -> Option<T>, make: impl FnOnce() -> Res<T>) -> Res<T> {
        self.get_in(ctx, name, true, kept, make)
    }

    fn get_in<T>(&self, ctx: &Ctx, name: &'static str, once: bool, kept: impl Fn() -> Option<T>, make: impl FnOnce() -> Res<T>) -> Res<T> {
        struct Making<'a>(&'a OneMaker);
        impl Drop for Making<'_> {
            fn drop(&mut self) {
                if let Some(latch) = self.0.0.lock().take() {
                    latch.open();
                }
            }
        }
        let _making = loop {
            if let Some(hit) = kept() {
                return Ok(hit);
            }
            let running = {
                let mut making = self.0.lock();
                let running = making.clone();
                if running.is_none() {
                    *making = Some(Arc::default());
                }
                running
            };
            // After a wait that was too long it makes its own, or with `once` comes again later.
            match running {
                Some(latch) if !ctx.waited_out => ctx.wait_for(latch)?,
                Some(_) if once => return Err(crate::app::still_building().into()),
                Some(_) => break None,
                None => break Some(Making(self)),
            }
        };
        // Somebody may have finished between the two looks.
        if let Some(hit) = kept() {
            return Ok(hit);
        }
        if let Some(hook) = ctx.app.state.get(MakingHook::default).0.get() {
            hook(name);
        }
        make()
    }
}
