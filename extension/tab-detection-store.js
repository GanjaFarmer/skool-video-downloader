// Per-tab video detection, kept by the service worker (Bug 2, conv_b7b6d44d, 2026-11-04).
//
// The popup used to start from nothing every time it opened, so a detection was lost as soon as
// the popup closed, and on Skool (a single-page app) the popup could show the lesson the tab was
// first loaded on. Each entry here belongs to one tab AND one page URL (fragment ignored):
// - the popup remembers what it displayed, so reopening it on the same page is immediate;
// - the content script reports Skool native detections it made on its own;
// - any URL change in the tab (history API navigation included) drops the entry, so a previous
//   lesson can never be served for a new one.
// Entries live in chrome.storage.session (survives service-worker restarts, cleared with the
// browser session) and are removed when the tab closes.

const KEY_PREFIX = "tabDetection:";
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function pageKey(href) {
  try {
    const u = new URL(String(href));
    u.hash = "";
    return u.toString();
  } catch (_) {
    return String(href || "");
  }
}

// Only plain data survives (DOM elements and functions arrive as {} or are dropped).
function plainVideoInfo(videoInfo) {
  if (!videoInfo || typeof videoInfo !== "object") return null;
  try {
    const copy = JSON.parse(JSON.stringify(videoInfo));
    delete copy.element;
    return copy;
  } catch (_) {
    return null;
  }
}

export function createTabDetectionStore({ storage, now = () => Date.now() } = {}) {
  const memory = new Map(); // tabId -> entry (fallback when storage.session is unavailable)
  const keyOf = (tabId) => `${KEY_PREFIX}${tabId}`;

  async function read(tabId) {
    if (storage) {
      try {
        const data = await storage.get(keyOf(tabId));
        return data?.[keyOf(tabId)] || null;
      } catch (_) {}
    }
    return memory.get(tabId) || null;
  }

  async function write(tabId, entry) {
    memory.set(tabId, entry);
    if (storage) {
      try {
        await storage.set({ [keyOf(tabId)]: entry });
      } catch (_) {}
    }
  }

  async function forget(tabId) {
    memory.delete(tabId);
    if (storage) {
      try {
        await storage.remove(keyOf(tabId));
      } catch (_) {}
    }
  }

  return {
    async remember(tabId, url, videoInfo, source) {
      if (tabId == null || !url) return false;
      const info = plainVideoInfo(videoInfo);
      if (!info) return false;
      await write(tabId, { url: pageKey(url), videoInfo: info, source: source || "unknown", at: now() });
      return true;
    },
    /** The detection for this tab, only if it was made for the given page URL. */
    async lookup(tabId, url) {
      if (tabId == null || !url) return null;
      const entry = await read(tabId);
      if (!entry) return null;
      if (entry.url !== pageKey(url) || now() - (entry.at || 0) > MAX_AGE_MS) return null;
      return entry;
    },
    /** The tab now shows `url`: drop a detection made for any other page. */
    async pageChanged(tabId, url) {
      if (tabId == null) return;
      const entry = await read(tabId);
      if (entry && entry.url !== pageKey(url)) await forget(tabId);
    },
    forget,
  };
}
