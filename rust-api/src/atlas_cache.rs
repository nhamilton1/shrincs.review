//! Shared single-flight `KnowledgeAtlas` cache for lease work packets and digest replenishment.
//!
//! Holds only a `Weak<RepoContent>` so content-sync publication never pins an old checkout in memory,
//! and drops replaced atlases strictly outside locks.
use crate::{
    checker::{
        knowledge_web::{BuildAtlasOptions, KnowledgeAtlas, build_knowledge_atlas},
        model::RepoContent,
        policy::Policy,
    },
    context::{App, Ctx},
    latch::OneMaker,
    mcp::corpus::{DesignationVersion, designation_version},
    tasks::{derive_ctx, memoized_reads},
    util::Res,
};
use parking_lot::Mutex;
use std::sync::{Arc, Weak};

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct AtlasStamp {
    designations: DesignationVersion,
    promoted_count: i64,
    promoted_latest: String,
}

fn atlas_stamp(ctx: &Ctx) -> Res<AtlasStamp> {
    let designations = designation_version(ctx)?;
    let (promoted_count, promoted_latest) = ctx
        .db
        .get::<(i64, String)>(
            "SELECT COUNT(*), COALESCE(MAX(COALESCE(promoted_at, decided_at, created_at)), '') FROM misalignments WHERE state = 'promoted'",
            [],
        )?
        .unwrap_or((0, String::new()));
    Ok(AtlasStamp { designations, promoted_count, promoted_latest })
}

struct Entry {
    repo: Weak<RepoContent>,
    policy: Arc<Policy>,
    stamp: AtlasStamp,
    /// Stamped lazily on first `get_lease_atlas` read so digest-first-then-lease sequences preserve exact lease timestamps.
    built_at: Option<String>,
    atlas: Arc<KnowledgeAtlas>,
}

fn atlas_policy_eq(a: &Arc<Policy>, b: &Arc<Policy>) -> bool {
    Arc::ptr_eq(a, b)
        || (a.at(&["strata"]) == b.at(&["strata"])
            && a.at(&["quorum"]) == b.at(&["quorum"])
            && a.at(&["tiers"]) == b.at(&["tiers"])
            && a.at(&["points"]) == b.at(&["points"]))
}

impl Entry {
    fn matches(&self, repo: &Arc<RepoContent>, policy: &Arc<Policy>, stamp: &AtlasStamp) -> bool {
        self.repo.strong_count() > 0
            && std::ptr::eq(self.repo.as_ptr(), Arc::as_ptr(repo))
            && atlas_policy_eq(&self.policy, policy)
            && self.stamp == *stamp
    }
}

#[derive(Default)]
struct SharedAtlasCache {
    last: Mutex<Option<Entry>>,
    maker: OneMaker,
}

/// Whether the shared cache already holds an up-to-date atlas for `(repo, ctx.policy, stamp)`.
pub(crate) fn ready(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<bool> {
    let stamp = atlas_stamp(ctx)?;
    let cache = ctx.app.state.get(SharedAtlasCache::default);
    let kept = cache.last.lock();
    Ok(kept.as_ref().is_some_and(|e| e.matches(repo, &ctx.policy, &stamp)))
}

/// Return the shared `KnowledgeAtlas`, building it single-flight via `OneMaker` on a miss.
pub(crate) fn get_atlas(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<Arc<KnowledgeAtlas>> {
    let stamp = atlas_stamp(ctx)?;
    let cache = ctx.app.state.get(SharedAtlasCache::default);
    let kept = || {
        cache
            .last
            .lock()
            .as_ref()
            .filter(|e| e.matches(repo, &ctx.policy, &stamp))
            .map(|e| e.atlas.clone())
    };
    cache.maker.get_once(ctx, "knowledge-atlas", kept, || {
        let _job = ctx.app.heavy_job("knowledge-atlas");
        let dctx = memoized_reads(derive_ctx(ctx, Some(repo))?);
        let atlas = Arc::new(build_knowledge_atlas(
            repo,
            BuildAtlasOptions { policy: Some(ctx.policy.clone()), dctx: Some(&dctx), ..Default::default() },
        )?);
        let old = cache.last.lock().replace(Entry {
            repo: Arc::downgrade(repo),
            policy: ctx.policy.clone(),
            stamp: stamp.clone(),
            built_at: None,
            atlas: atlas.clone(),
        });
        drop(old);
        Ok(atlas)
    })
}

/// Return the shared `KnowledgeAtlas` and its lazily-assigned lease `built_at` ISO timestamp.
pub(crate) fn get_lease_atlas(ctx: &Ctx, repo: &Arc<RepoContent>) -> Res<(Arc<KnowledgeAtlas>, String)> {
    let atlas = get_atlas(ctx, repo)?;
    let cache = ctx.app.state.get(SharedAtlasCache::default);
    let built_at = {
        let mut guard = cache.last.lock();
        if let Some(entry) = guard.as_mut().filter(|e| Arc::ptr_eq(&e.atlas, &atlas)) {
            entry.built_at.get_or_insert_with(|| ctx.now_iso()).clone()
        } else {
            ctx.now_iso()
        }
    };
    Ok((atlas, built_at))
}

/// Store a pre-built atlas into the shared cache if needed, dropping any replaced entry outside the lock.
pub(crate) fn store_atlas(ctx: &Ctx, repo: &Arc<RepoContent>, atlas: Arc<KnowledgeAtlas>) -> Res {
    let stamp = atlas_stamp(ctx)?;
    let cache = ctx.app.state.get(SharedAtlasCache::default);
    let old = cache.last.lock().replace(Entry {
        repo: Arc::downgrade(repo),
        policy: ctx.policy.clone(),
        stamp,
        built_at: None,
        atlas,
    });
    drop(old);
    Ok(())
}

/// Drop any cached `KnowledgeAtlas` whose `RepoContent` no longer matches `app.content`, strictly outside both locks.
pub fn drop_stale_atlas(app: &App) {
    let Some(cache) = app.state.peek::<SharedAtlasCache>() else { return };
    let current_ptr = app.content.read().repo.as_ref().map(Arc::as_ptr);
    let stale = {
        let mut guard = cache.last.lock();
        let is_stale = guard
            .as_ref()
            .is_some_and(|e| e.repo.strong_count() == 0 || current_ptr != Some(e.repo.as_ptr()));
        if is_stale { guard.take() } else { None }
    };
    drop(stale);
}
