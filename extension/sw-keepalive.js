// Keeps the MV3 service worker alive while a download is running.
//
// Chrome stops an idle extension service worker after 30 seconds without an extension event or
// extension API call. Pending fetch() bodies and pending replies from the offscreen document do not
// count. A long segment fetch, merge or conversion therefore lost its worker mid-download: no file
// was saved (or the in-memory job was gone when the offscreen document reported back) and the trial
// hold was released as worker_recovery on the next worker start. Calling a cheap extension API on a
// timer resets the idle timer. Same mechanism as vimeo-downloader/sw-keepalive.js (4.0.15).
//
// Busy means any of: work wrapped in during() still pending, an offscreen job begun with beginJob()
// that has neither ended nor gone quiet for jobStaleMs, or the app's own isBusy() check. The timer
// stops itself at the first tick that finds nothing busy, so an idle worker can stop as usual.
export const KEEPALIVE_INTERVAL_MS = 20_000;
// An offscreen job that has reported nothing for this long is treated as gone (its document crashed
// or its completion message was lost), so a lost job cannot keep the worker alive forever.
export const KEEPALIVE_JOB_STALE_MS = 15 * 60_000;

export function createServiceWorkerKeepAlive({
  isBusy,
  ping = () => globalThis.chrome?.runtime?.getPlatformInfo?.(),
  intervalMs = KEEPALIVE_INTERVAL_MS,
  jobStaleMs = KEEPALIVE_JOB_STALE_MS,
  now = () => Date.now(),
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (h) => clearInterval(h),
} = {}) {
  let handle = null;
  let held = 0;
  const jobs = new Map(); // job id -> last activity (ms)
  const safePing = () => {
    try {
      const result = ping();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) { /* best effort */ }
  };
  const liveJobs = () => {
    const t = now();
    for (const [id, seen] of jobs) if (t - seen >= jobStaleMs) jobs.delete(id);
    return jobs.size;
  };
  const busy = () => {
    if (held > 0 || liveJobs() > 0) return true;
    try { return !!isBusy?.(); } catch (_) { return false; }
  };
  const stop = () => {
    if (handle !== null) clearIntervalFn(handle);
    handle = null;
  };
  const tick = () => {
    if (!busy()) { stop(); return; }
    safePing();
  };
  const start = () => {
    if (handle !== null) return;
    safePing();
    handle = setIntervalFn(tick, intervalMs);
  };
  const key = (id) => (id === undefined || id === null || id === '' ? null : String(id));
  return {
    start,
    stop,
    isRunning: () => handle !== null,
    // Keeps the worker alive until work() settles; returns work()'s result.
    async during(work) {
      held += 1;
      start();
      try {
        return await work();
      } finally {
        held = Math.max(0, held - 1);
      }
    },
    beginJob(id) {
      const k = key(id);
      if (k === null) return;
      jobs.set(k, now());
      start();
    },
    // Progress from a job: refreshes it, and adopts a job this worker did not begin (for example
    // one already running when a previous worker instance stopped).
    touchJob(id) {
      const k = key(id);
      if (k === null) return;
      jobs.set(k, now());
      start();
    },
    endJob(id) {
      const k = key(id);
      if (k !== null) jobs.delete(k);
    },
    activeJobCount: () => liveJobs(),
  };
}
