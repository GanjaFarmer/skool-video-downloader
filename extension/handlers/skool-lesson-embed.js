// Skool lessons whose video is hosted on Wistia or YouTube render a thumbnail with a play
// overlay; Skool creates the vendor iframe only after the user clicks play. The embed
// handlers below look for that iframe, so the popup found nothing before playback. When the
// DOM scan finds nothing on a Skool page, ask the content script for the selected lesson's
// video link from page data (refreshed for the current lesson after in-app navigation).

function isSkoolTabUrl(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase();
    return host === "skool.com" || host.endsWith(".skool.com");
  } catch (_) {
    return false;
  }
}

/**
 * @param {{ id?: number, url?: string }} tab
 * @param {"Wistia"|"YouTube"} platform
 * @param {{ sendMessage?: Function }} [deps]
 * @returns {Promise<Object|null>} the content script's lesson embed info, or null
 */
export async function requestSkoolLessonEmbed(tab, platform, deps = {}) {
  if (!tab || tab.id == null || !isSkoolTabUrl(tab.url)) return null;
  const sendMessage = deps.sendMessage || ((tabId, message) => chrome.tabs.sendMessage(tabId, message));
  try {
    const response = await sendMessage(tab.id, { action: "findSkoolLessonEmbed", platform });
    const info = response?.success ? response.embedInfo : null;
    if (!info || typeof info !== "object") return null;
    if (String(info.platform || "").toLowerCase() !== String(platform).toLowerCase()) return null;
    if (!info.id) return null;
    return info;
  } catch (_) {
    return null; // content script not ready / not injected: nothing detected
  }
}

/**
 * Whether the selected Skool lesson has its own video (from page data), so a YouTube link in
 * the lesson text is not mistaken for the lesson video.
 * @param {{ id?: number, url?: string }} tab
 * @param {{ sendMessage?: Function }} [deps]
 * @returns {Promise<{ hasVideo: boolean, provider?: string }|null>} null when unknown
 */
export async function requestSkoolLessonVideoKind(tab, deps = {}) {
  if (!tab || tab.id == null || !isSkoolTabUrl(tab.url)) return null;
  const sendMessage = deps.sendMessage || ((tabId, message) => chrome.tabs.sendMessage(tabId, message));
  try {
    const response = await sendMessage(tab.id, { action: "describeSkoolLessonVideo" });
    const lesson = response?.success ? response.lesson : null;
    return lesson && typeof lesson === "object" && typeof lesson.hasVideo === "boolean" ? lesson : null;
  } catch (_) {
    return null;
  }
}
