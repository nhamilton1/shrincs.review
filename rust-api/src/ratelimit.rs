//! In-memory token buckets (01 §6.4, policy/rates.yaml). Keys are numeric IDs or keyed hashes of addresses (REQ-1318).
use crate::util::{ApiError, Category, Res};
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Copy)]
struct Bucket {
    tokens: f64,
    at: f64,
    /// When the bucket is back to its fresh state; past this it is indistinguishable from a missing bucket.
    idle_at: f64,
    /// Order of the last write: the lowest is the least recently used.
    used: u64,
}

/// Sweep idle buckets every this many writes, so the map tracks recent traffic instead of growing to a threshold.
const SWEEP_EVERY: u64 = 1_000;
/// Hard upper bound on resident buckets to prevent memory exhaustion under distributed/IPv6 floods.
const MAX_BUCKETS: usize = 50_000;

#[derive(Default)]
pub struct RateLimiter {
    buckets: HashMap<String, Bucket>,
    order: BTreeMap<u64, String>,
    writes: u64,
}

impl RateLimiter {
    /// Take one token from a bucket of `capacity` refilled at `per_ms` tokens per millisecond. Fails with rate-limited.
    pub fn take(&mut self, key: &str, capacity: f64, per_ms: f64, now: i64, reason: &str) -> Res {
        let now = now as f64;
        let tokens = self.available(key, capacity, per_ms, now);
        let left = if tokens < 1.0 { tokens } else { tokens - 1.0 };
        self.put(key, left, now, now + (capacity - left) / per_ms);
        if tokens < 1.0 {
            return Err(ApiError::new(Category::RateLimited, reason).retry(((1.0 - tokens) / per_ms / 1000.0).ceil().max(1.0)).into());
        }
        Ok(())
    }

    fn available(&self, key: &str, capacity: f64, per_ms: f64, now: f64) -> f64 {
        self.buckets.get(key).map_or(capacity, |b| capacity.min(b.tokens + (now - b.at) * per_ms))
    }

    /// Whether `take` would succeed right now, without spending a token or creating the bucket.
    pub fn peek(&self, key: &str, capacity: f64, per_ms: f64, now: i64) -> bool {
        self.available(key, capacity, per_ms, now as f64) >= 1.0
    }

    /// Minimum interval between calls (next-task 1 per 10 s).
    pub fn interval(&mut self, key: &str, ms: f64, now: i64, reason: &str) -> Res {
        let now = now as f64;
        if let Some(b) = self.buckets.get(key).filter(|b| now - b.at < ms) {
            return Err(ApiError::new(Category::RateLimited, reason).retry(((ms - (now - b.at)) / 1000.0).ceil().max(1.0)).into());
        }
        self.put(key, 0.0, now, now + ms);
        Ok(())
    }

    fn put(&mut self, key: &str, tokens: f64, at: f64, idle_at: f64) {
        self.writes += 1;
        if let Some(old) = self.buckets.insert(key.to_owned(), Bucket { tokens, at, idle_at, used: self.writes }) {
            self.order.remove(&old.used);
        }
        self.order.insert(self.writes, key.to_owned());
        if self.writes.is_multiple_of(SWEEP_EVERY) || self.buckets.len() > MAX_BUCKETS {
            self.buckets.retain(|_, b| at < b.idle_at);
            self.order.retain(|used, key| self.buckets.get(key).is_some_and(|b| b.used == *used));
        }
        while self.buckets.len() > MAX_BUCKETS {
            let Some((_, oldest)) = self.order.pop_first() else { break };
            self.buckets.remove(&oldest);
        }
    }
}

/// An allowance of working time, for callers whose calls cost very different amounts (anonymous MCP searches scan the
/// whole corpus). Each call is charged the time it took, and the allowance refills at `share` milliseconds per
/// millisecond: a caller can keep the server busy for at most that share of the time, after a burst of `capacity`
/// milliseconds.
#[derive(Clone, Copy, Default)]
pub struct WorkBudget {
    left: Option<f64>,
    at: f64,
}

impl WorkBudget {
    fn available(&self, capacity: f64, share: f64, now: f64) -> f64 {
        self.left.map_or(capacity, |left| capacity.min(left + (now - self.at).max(0.0) * share))
    }
    /// Seconds until a call is allowed again; 0 when one is allowed now.
    pub fn retry_after(&self, capacity: f64, share: f64, now: f64) -> f64 {
        let left = self.available(capacity, share, now);
        if left > 0.0 { 0.0 } else { ((1.0 - left) / share / 1000.0).ceil().max(1.0) }
    }
    /// Charge `ms` of work that has just finished. The allowance may go below zero: the next calls wait it out.
    pub fn charge(&mut self, ms: f64, capacity: f64, share: f64, now: f64) {
        self.left = Some(self.available(capacity, share, now) - ms.max(0.0));
        self.at = now;
    }
    /// When this budget is back at full capacity, past which it is indistinguishable from a missing one.
    fn idle_at(&self, capacity: f64, share: f64, now: f64) -> f64 {
        match self.left {
            Some(left) if share > 0.0 => now + ((capacity - left) / share).max(0.0),
            Some(_) => f64::INFINITY,
            None => now,
        }
    }
}

/// Bounded per-address `WorkBudget`s for anonymous MCP calls. Idle entries are swept and the map is capped, so a
/// caller rotating addresses cannot grow it without bound.
#[derive(Default)]
pub struct WorkBudgets {
    budgets: HashMap<String, BudgetedWork>,
    order: BTreeMap<u64, String>,
    writes: u64,
}

#[derive(Clone, Copy)]
struct BudgetedWork {
    budget: WorkBudget,
    idle_at: f64,
    used: u64,
}

impl WorkBudgets {
    /// Seconds until `key` may make a call; 0 when one is allowed now. A missing or idle entry has its full burst.
    pub fn retry_after(&self, key: &str, capacity: f64, share: f64, now: f64) -> f64 {
        match self.budgets.get(key).filter(|b| now < b.idle_at) {
            Some(b) => b.budget.retry_after(capacity, share, now),
            None => WorkBudget::default().retry_after(capacity, share, now),
        }
    }

    /// Charge `ms` of work to `key`. `max_entries` and `idle_ms` bound the map: entries past their idle time are
    /// swept, and beyond the cap the least recently used entry is evicted.
    pub fn charge(&mut self, key: &str, ms: f64, capacity: f64, share: f64, now: f64, max_entries: usize, idle_ms: f64) {
        let max_entries = max_entries.max(1);
        self.writes += 1;
        let mut budget = self.budgets.get(key).filter(|b| now < b.idle_at).map_or_else(WorkBudget::default, |b| b.budget);
        budget.charge(ms, capacity, share, now);
        let idle_at = budget.idle_at(capacity, share, now).max(now + idle_ms);
        if let Some(old) = self.budgets.insert(key.to_owned(), BudgetedWork { budget, idle_at, used: self.writes }) {
            self.order.remove(&old.used);
        }
        self.order.insert(self.writes, key.to_owned());
        if self.writes.is_multiple_of(SWEEP_EVERY) || self.budgets.len() > max_entries {
            self.budgets.retain(|_, b| now < b.idle_at);
            self.order.retain(|used, key| self.budgets.get(key).is_some_and(|b| b.used == *used));
        }
        while self.budgets.len() > max_entries {
            let Some((_, oldest)) = self.order.pop_first() else { break };
            self.budgets.remove(&oldest);
        }
    }

    /// Number of bounded per-address entries kept.
    pub fn len(&self) -> usize {
        self.budgets.len()
    }
    pub fn is_empty(&self) -> bool {
        self.budgets.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets() {
        let mut l = RateLimiter::default();
        assert!(l.take("a", 2.0, 0.001, 0, "x").is_ok() && l.take("a", 2.0, 0.001, 0, "x").is_ok());
        assert!(!l.peek("a", 2.0, 0.001, 0) && l.take("a", 2.0, 0.001, 0, "x").is_err());
        assert!(l.take("a", 2.0, 0.001, 1000, "x").is_ok());
        assert!(l.interval("b", 1000.0, 0, "x").is_ok() && l.interval("b", 1000.0, 999, "x").is_err() && l.interval("b", 1000.0, 1000, "x").is_ok());
        for i in 0..MAX_BUCKETS as i64 + 10 {
            l.take(&i.to_string(), 2.0, 1e-9, 2000, "x").unwrap();
        }
        assert_eq!((l.buckets.len(), l.order.len()), (MAX_BUCKETS, MAX_BUCKETS));
    }

    #[test]
    fn work_budgets_are_per_address_recover_and_stay_bounded() {
        let (capacity, share) = (10_000.0, 0.5);
        let mut budgets = WorkBudgets::default();
        assert!(budgets.is_empty());
        assert_eq!(budgets.retry_after("a", capacity, share, 0.0), 0.0);
        budgets.charge("a", 20_000.0, capacity, share, 0.0, 4, 60_000.0);
        assert_eq!(budgets.len(), 1);
        assert!(budgets.retry_after("a", capacity, share, 1.0) > 0.0);
        // Another address keeps its own full allowance.
        assert_eq!(budgets.retry_after("b", capacity, share, 1.0), 0.0);
        // `a` refills at `share` ms of work per ms: -10_000 ms takes 20_000 ms to reach zero and any more to be positive.
        assert!(budgets.retry_after("a", capacity, share, 19_999.0) > 0.0);
        assert_eq!(budgets.retry_after("a", capacity, share, 20_001.0), 0.0);

        // A rotating set of addresses cannot grow the map past its cap; the least recently used entries are evicted.
        for i in 0..20 {
            budgets.charge(&format!("k{i}"), capacity + 1_000.0, capacity, share, 0.0, 4, 60_000.0);
            assert!(budgets.len() <= 4);
        }
        assert_eq!(budgets.len(), 4);
        assert_eq!(budgets.retry_after("k0", capacity, share, 0.0), 0.0);
        assert!(budgets.retry_after("k19", capacity, share, 0.0) > 0.0);

        // Past `idle_ms` entries are swept when the map next sweeps.
        for i in 0..20 {
            budgets.charge(&format!("x{i}"), capacity + 1_000.0, capacity, share, 10_000.0, 4, 1_000.0);
        }
        assert_eq!(budgets.len(), 4);
        assert_eq!(budgets.retry_after("k19", capacity, share, 10_000.0), 0.0);
        assert!(budgets.retry_after("x19", capacity, share, 10_000.0) > 0.0);
        let mut ttl = WorkBudgets::default();
        ttl.charge("stale", capacity + 1_000.0, capacity, share, 0.0, 2, 1_000.0);
        ttl.charge("fresh1", capacity + 1_000.0, capacity, share, 30_000.0, 2, 1_000.0);
        assert_eq!(ttl.len(), 2);
        ttl.charge("fresh2", capacity + 1_000.0, capacity, share, 30_000.0, 2, 1_000.0);
        assert_eq!(ttl.len(), 2);
        assert!(ttl.retry_after("fresh1", capacity, share, 30_000.0) > 0.0);
        assert_eq!(ttl.retry_after("stale", capacity, share, 30_000.0), 0.0);
    }
}
