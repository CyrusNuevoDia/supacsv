//! Zero-dependency persistent scoped worker pool.
//!
//! Lazily spawns daemon worker threads parked on an atomic epoch + condvar
//! with a lock-free spin fast path so back-to-back dispatches (two-pass
//! encoding and streaming batches) avoid mutex contention and syscalls.
//! Idle worker threads exit cleanly after 10 seconds and respawn on demand.
//!
//! Safety guarantees:
//! - Fork-safe: checks `std::process::id()` on every dispatch and respawns
//!   a fresh pool in forked children without touching inherited locks.
//! - Panic-safe: catches worker panics via `catch_unwind` and re-raises on
//!   the calling thread after all workers finish.
//! - Free-threaded safe: concurrent callers serialize via `try_lock`; if the
//!   pool is busy, the caller executes inline without blocking or deadlocking.

#[cfg(not(target_arch = "wasm32"))]
mod threaded {
    use std::any::Any;
    use std::cell::UnsafeCell;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread;
    use std::time::Duration;

    const IDLE_TIMEOUT: Duration = Duration::from_secs(10);
    const WORKER_SPIN_ITERS: u32 = 2048;
    const CALLER_SPIN_ITERS: u32 = 2048;

    #[derive(Clone, Copy)]
    struct Job {
        func: fn(*const (), usize),
        data: *const (),
    }

    pub(super) struct WorkerSlot {
        pub(super) alive: AtomicBool,
        epoch: AtomicUsize,
    }

    struct Shared {
        remaining: AtomicUsize,
        sleeping: AtomicUsize,
        caller_waiting: AtomicBool,
        // Written only by the caller while holding `POOL` and with `remaining == 0`
        // (before bumping active workers' per-slot `epoch` with SeqCst); read only by
        // workers whose own `slot.epoch` was bumped for this dispatch.
        job: UnsafeCell<Option<Job>>,
        panic: Mutex<Option<Box<dyn Any + Send>>>,
        wake_lock: Mutex<()>,
        wake: Condvar,
        done_lock: Mutex<()>,
        done: Condvar,
    }

    // Safety: `job` access is strictly synchronized by each active worker's
    // `slot.epoch` Release/Acquire handshake and the `remaining == 0` completion barrier.
    unsafe impl Sync for Shared {}
    unsafe impl Send for Shared {}

    pub(super) struct Pool {
        pid: u32,
        pub(super) workers: Vec<Arc<WorkerSlot>>,
        shared: Arc<Shared>,
        idle_timeout: Duration,
    }

    impl Pool {
        pub(super) fn new(pid: u32, idle_timeout: Duration) -> Self {
            Self {
                pid,
                workers: Vec::new(),
                shared: Arc::new(Shared {
                    remaining: AtomicUsize::new(0),
                    sleeping: AtomicUsize::new(0),
                    caller_waiting: AtomicBool::new(false),
                    job: UnsafeCell::new(None),
                    panic: Mutex::new(None),
                    wake_lock: Mutex::new(()),
                    wake: Condvar::new(),
                    done_lock: Mutex::new(()),
                    done: Condvar::new(),
                }),
                idle_timeout,
            }
        }

        /// Ensure worker slots `1..=needed` have live threads, respawning any that
        /// exited after `idle_timeout`. Returns the contiguous live prefix count.
        fn ensure_workers(&mut self, needed: usize) -> usize {
            let mut live = 0usize;
            for idx in 0..needed {
                if let Some(slot) = self.workers.get(idx)
                    && slot.alive.load(Ordering::Acquire)
                {
                    live += 1;
                    continue;
                }
                let worker_id = idx + 1;
                let slot = Arc::new(WorkerSlot {
                    alive: AtomicBool::new(true),
                    epoch: AtomicUsize::new(0),
                });
                let shared = Arc::clone(&self.shared);
                let slot_clone = Arc::clone(&slot);
                let timeout = self.idle_timeout;
                let res = thread::Builder::new()
                    .name(format!("supacsv-w{worker_id}"))
                    .spawn(move || worker_loop(worker_id, timeout, slot_clone, shared));
                if res.is_ok() {
                    if idx < self.workers.len() {
                        self.workers[idx] = slot;
                    } else {
                        self.workers.push(slot);
                    }
                    live += 1;
                } else {
                    break;
                }
            }
            live
        }
    }

    fn worker_loop(
        worker_id: usize,
        idle_timeout: Duration,
        slot: Arc<WorkerSlot>,
        shared: Arc<Shared>,
    ) {
        let mut seen_epoch = 0usize;
        loop {
            let mut epoch = slot.epoch.load(Ordering::Acquire);
            if epoch == seen_epoch {
                for _ in 0..WORKER_SPIN_ITERS {
                    std::hint::spin_loop();
                    epoch = slot.epoch.load(Ordering::Acquire);
                    if epoch != seen_epoch {
                        break;
                    }
                }
            }
            if epoch == seen_epoch {
                shared.sleeping.fetch_add(1, Ordering::SeqCst);
                let mut guard = match shared.wake_lock.lock() {
                    Ok(g) => g,
                    Err(e) => e.into_inner(),
                };
                loop {
                    epoch = slot.epoch.load(Ordering::SeqCst);
                    if epoch != seen_epoch {
                        break;
                    }
                    let (next_guard, wait_res) = match shared.wake.wait_timeout(guard, idle_timeout)
                    {
                        Ok(r) => r,
                        Err(e) => e.into_inner(),
                    };
                    guard = next_guard;
                    epoch = slot.epoch.load(Ordering::SeqCst);
                    if epoch != seen_epoch {
                        break;
                    }
                    if wait_res.timed_out() {
                        // Mark dead while still holding `wake_lock` and BEFORE
                        // decrementing `sleeping`, so a concurrent dispatcher sees
                        // `alive == false` and respawns this slot cleanly.
                        slot.alive.store(false, Ordering::Release);
                        shared.sleeping.fetch_sub(1, Ordering::SeqCst);
                        return;
                    }
                }
                drop(guard);
                shared.sleeping.fetch_sub(1, Ordering::Relaxed);
            }
            seen_epoch = epoch;

            // Safety: caller wrote `job` before bumping this worker's `slot.epoch`
            // with SeqCst and will not overwrite it until `remaining` reaches 0.
            let job = unsafe { *shared.job.get() };
            if let Some(job) = job {
                let res = catch_unwind(AssertUnwindSafe(|| {
                    (job.func)(job.data, worker_id);
                }));
                if let Err(payload) = res {
                    let mut guard = match shared.panic.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    if guard.is_none() {
                        *guard = Some(payload);
                    }
                }
                if shared.remaining.fetch_sub(1, Ordering::SeqCst) == 1
                    && shared.caller_waiting.load(Ordering::SeqCst)
                {
                    let _guard = shared.done_lock.lock();
                    shared.done.notify_one();
                }
            }
        }
    }

    static POOL: Mutex<Option<Pool>> = Mutex::new(None);

    pub(super) fn dispatch_on_pool<F: Fn(usize) + Sync>(pool: &mut Pool, count: usize, f: F) {
        fn trampoline<F: Fn(usize) + Sync>(data: *const (), idx: usize) {
            let f = unsafe { &*data.cast::<F>() };
            f(idx);
        }

        let worker_tasks = count - 1;
        let active_workers: usize;
        let dispatched: usize;
        let shared = Arc::clone(&pool.shared);

        // If any workers are currently parked on `wait_timeout`, hold `wake_lock`
        // across `ensure_workers` + job publication + `notify_all` so no worker can
        // time out and exit between the liveness check and its slot epoch bump.
        if shared.sleeping.load(Ordering::SeqCst) > 0 {
            let wake_guard = match shared.wake_lock.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            active_workers = pool.ensure_workers(worker_tasks);
            if active_workers == 0 {
                drop(wake_guard);
                for i in 0..count {
                    f(i);
                }
                return;
            }
            dispatched = active_workers + 1;
            let job = Job {
                func: trampoline::<F>,
                data: (&raw const f).cast::<()>(),
            };
            // Safety: no workers are active (`remaining == 0`) while `POOL` is held.
            unsafe {
                *shared.job.get() = Some(job);
            }
            shared.remaining.store(active_workers, Ordering::Relaxed);
            for slot in &pool.workers[..active_workers] {
                slot.epoch.fetch_add(1, Ordering::SeqCst);
            }
            shared.wake.notify_all();
            drop(wake_guard);
        } else {
            // Hot spin fast path: no workers are in `wait_timeout`, and any
            // previously-exited worker already stored `alive = false` before
            // decrementing `sleeping`.
            active_workers = pool.ensure_workers(worker_tasks);
            if active_workers == 0 {
                for i in 0..count {
                    f(i);
                }
                return;
            }
            dispatched = active_workers + 1;
            let job = Job {
                func: trampoline::<F>,
                data: (&raw const f).cast::<()>(),
            };
            unsafe {
                *shared.job.get() = Some(job);
            }
            shared.remaining.store(active_workers, Ordering::Relaxed);
            for slot in &pool.workers[..active_workers] {
                slot.epoch.fetch_add(1, Ordering::SeqCst);
            }
            if shared.sleeping.load(Ordering::SeqCst) > 0 {
                let _guard = shared.wake_lock.lock();
                shared.wake.notify_all();
            }
        }

        // Run task 0 (and any overflow tasks if thread spawn was partial) on the caller thread.
        let caller_res = catch_unwind(AssertUnwindSafe(|| {
            f(0);
            for extra in dispatched..count {
                f(extra);
            }
        }));

        // Wait for all active workers to finish before releasing `f`'s stack frame.
        if shared.remaining.load(Ordering::Acquire) != 0 {
            for _ in 0..CALLER_SPIN_ITERS {
                std::hint::spin_loop();
                if shared.remaining.load(Ordering::Acquire) == 0 {
                    break;
                }
            }
            if shared.remaining.load(Ordering::Acquire) != 0 {
                shared.caller_waiting.store(true, Ordering::SeqCst);
                let mut guard = match shared.done_lock.lock() {
                    Ok(g) => g,
                    Err(e) => e.into_inner(),
                };
                while shared.remaining.load(Ordering::SeqCst) != 0 {
                    guard = match shared.done.wait(guard) {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                }
                drop(guard);
                shared.caller_waiting.store(false, Ordering::Relaxed);
            }
        }

        let worker_panic = {
            let mut guard = match shared.panic.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            guard.take()
        };

        if let Err(payload) = caller_res {
            std::panic::resume_unwind(payload);
        }
        if let Some(payload) = worker_panic {
            std::panic::resume_unwind(payload);
        }
    }

    pub(super) fn run_indexed<F: Fn(usize) + Sync>(count: usize, f: F) {
        if count == 0 {
            return;
        }
        if count == 1 {
            f(0);
            return;
        }

        let Ok(mut pool_guard) = POOL.try_lock() else {
            for i in 0..count {
                f(i);
            }
            return;
        };

        let pid = std::process::id();
        let pool = match &mut *pool_guard {
            Some(p) if p.pid == pid => p,
            slot => {
                // In a forked child, leak the old Arc<Shared> so we never drop/lock
                // potentially torn parent mutexes.
                if let Some(old) = slot.take() {
                    std::mem::forget(old.shared);
                }
                slot.insert(Pool::new(pid, IDLE_TIMEOUT))
            }
        };

        dispatch_on_pool(pool, count, f);
    }
}

/// Execute `f(0), f(1), ..., f(count - 1)` in parallel on the persistent pool,
/// with task `0` executed on the calling thread.
///
/// Falls back to inline execution if `count <= 1`, on `wasm32`, or if another
/// thread is currently using the pool (e.g., concurrent calls under free-threaded Python).
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(crate) fn run_indexed<F: Fn(usize) + Sync>(count: usize, f: F) {
    #[cfg(target_arch = "wasm32")]
    {
        for i in 0..count {
            f(i);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        threaded::run_indexed(count, f);
    }
}

/// Execute `f(i, &mut items[i])` in parallel for each element of `items`.
pub(crate) fn run_mut_slice<T: Send, F: Fn(usize, &mut T) + Sync>(items: &mut [T], f: F) {
    #[cfg(target_arch = "wasm32")]
    {
        for (i, item) in items.iter_mut().enumerate() {
            f(i, item);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        struct SyncMutPtr<T>(*mut T);
        unsafe impl<T: Send> Sync for SyncMutPtr<T> {}

        let len = items.len();
        let base = SyncMutPtr(items.as_mut_ptr());
        let base_ref = &base;
        run_indexed(len, |i| {
            let item = unsafe { &mut *base_ref.0.add(i) };
            f(i, item);
        });
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::threaded::{Pool, dispatch_on_pool};
    use super::*;
    use std::panic::catch_unwind;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn pool_runs_indexed_and_mut_slice() {
        let mut out = vec![0usize; 10];
        run_mut_slice(&mut out, |i, slot| {
            *slot = i * i + 1;
        });
        assert_eq!(out, (0..10).map(|i| i * i + 1).collect::<Vec<_>>());
    }

    #[test]
    fn pool_propagates_worker_panic() {
        let res = catch_unwind(|| {
            run_indexed(4, |i| {
                if i == 2 {
                    panic!("worker boom");
                }
            });
        });
        assert!(res.is_err());

        // Pool remains healthy after a worker panic.
        let mut out = vec![0usize; 4];
        run_mut_slice(&mut out, |i, slot| *slot = i + 10);
        assert_eq!(out, vec![10, 11, 12, 13]);
    }

    #[test]
    fn pool_idle_teardown_and_respawn() {
        let mut pool = Pool::new(std::process::id(), Duration::from_millis(25));
        let sum = AtomicUsize::new(0);
        dispatch_on_pool(&mut pool, 4, |i| {
            sum.fetch_add(i + 1, Ordering::Relaxed);
        });
        assert_eq!(sum.load(Ordering::Relaxed), 10);
        assert!(pool.workers.iter().all(|s| s.alive.load(Ordering::Acquire)));

        // Wait past idle timeout so all 3 workers exit cleanly.
        thread::sleep(Duration::from_millis(80));
        assert!(
            pool.workers
                .iter()
                .all(|s| !s.alive.load(Ordering::Acquire))
        );

        // Next dispatch transparently respawns workers and completes cleanly.
        sum.store(0, Ordering::Relaxed);
        dispatch_on_pool(&mut pool, 4, |i| {
            sum.fetch_add((i + 1) * 2, Ordering::Relaxed);
        });
        assert_eq!(sum.load(Ordering::Relaxed), 20);
        assert!(pool.workers.iter().all(|s| s.alive.load(Ordering::Acquire)));
    }

    #[test]
    fn pool_alternating_worker_counts_never_races() {
        let mut pool = Pool::new(std::process::id(), Duration::from_secs(10));
        for round in 0..2000usize {
            let count = if round % 2 == 0 { 15 } else { 3 };
            let sum = AtomicUsize::new(0);
            dispatch_on_pool(&mut pool, count, |i| {
                sum.fetch_add(i + 1, Ordering::Relaxed);
            });
            assert_eq!(sum.load(Ordering::Relaxed), count * (count + 1) / 2);
        }
    }
}
