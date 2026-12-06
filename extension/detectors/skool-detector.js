/**
 * Skool Video Detector
 * 
 * Detects and extracts Skool native video information from:
 * - Page props data (Next.js)
 * - Mux player elements
 * - Native video elements with blob sources
 * - Course structure data
 */

// =================================================================================
// SPA FRESHNESS (Bug 2, conv_b7b6d44d)
// Skool is a Next.js app. Moving to another lesson is a client-side navigation: the URL
// changes (history API) and the page fetches the new lesson's props, but the
// <script id="__NEXT_DATA__"> tag and other inline scripts keep describing the lesson the
// document was first loaded on. Reading them after a navigation returned the previous
// lesson's video (title, thumbnail, stream URL), so the popup showed and downloaded it.
// =================================================================================

/** URL without its fragment: the identity of a page's server-rendered data. */
export function pageDataKey(href) {
  try {
    const u = new URL(String(href));
    u.hash = "";
    return u.toString();
  } catch (_) {
    return String(href || "");
  }
}

/** The URL this document was loaded from (before any history.pushState). */
export function documentLoadUrl() {
  try {
    const entry = performance.getEntriesByType("navigation")[0];
    if (entry && entry.name) return entry.name;
  } catch (_) {}
  return null;
}

/**
 * True while inline page data (__NEXT_DATA__ and other scripts) still belongs to the current
 * URL, i.e. no client-side navigation has happened since the document loaded.
 */
export function isInitialPageDataCurrent(loadUrl = documentLoadUrl(), currentUrl = globalThis.location?.href) {
  if (!loadUrl || !currentUrl) return true; // cannot tell: keep the original behaviour
  return pageDataKey(loadUrl) === pageDataKey(currentUrl);
}

/** Parse the __NEXT_DATA__ JSON out of a server-rendered Skool HTML page. */
export function parseNextDataFromHtml(html) {
  const match = /<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ""));
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch (_) {
    return null;
  }
}

function mdParam(href) {
  try {
    return new URL(String(href)).searchParams.get("md");
  } catch (_) {
    return null;
  }
}

// Server-rendered data for the current URL after a client-side navigation.
let freshPageData = null; // { key, nextData|null }
let inflightRefresh = null; // { key, promise }

/**
 * Make sure page-data detection reads the current lesson. When the document was loaded for
 * another URL, fetch the current URL's server-rendered page (same origin, with the user's
 * session) and keep its __NEXT_DATA__. Results are cached per URL. If the fetch fails, the
 * page data for this URL is recorded as unavailable so detection falls back to the live DOM
 * instead of the stale lesson.
 * @returns {Promise<"initial"|"cached"|"fetched"|"unavailable">}
 */
export async function refreshSkoolPageData({
  fetchImpl = globalThis.fetch,
  currentUrl = globalThis.location?.href,
  loadUrl = documentLoadUrl(),
} = {}) {
  if (isInitialPageDataCurrent(loadUrl, currentUrl)) {
    freshPageData = null;
    return "initial";
  }
  const key = pageDataKey(currentUrl);
  if (freshPageData && freshPageData.key === key) {
    return freshPageData.nextData ? "cached" : "unavailable";
  }
  if (inflightRefresh && inflightRefresh.key === key) return inflightRefresh.promise;

  // Only classroom lessons carry a selected video in their page data; other Skool pages
  // (feed, posts, members) are not refetched and fall back to the live DOM.
  let isLesson = false;
  try {
    isLesson = /\/classroom\//.test(new URL(key).pathname);
  } catch (_) {}
  if (!isLesson) {
    freshPageData = { key, nextData: null };
    return "unavailable";
  }

  const promise = (async () => {
    let nextData = null;
    try {
      const res = await fetchImpl(key, {
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "text/html" },
      });
      if (res && res.ok) nextData = parseNextDataFromHtml(await res.text());
      // The page must describe the lesson in the URL, never another one.
      const wantMd = mdParam(key);
      const gotMd = nextData?.query?.md;
      if (wantMd && gotMd && gotMd !== wantMd) nextData = null;
    } catch (error) {
      console.warn("⚠️ Could not refresh Skool page data after navigation:", error?.message || error);
      nextData = null;
    }
    freshPageData = { key, nextData };
    return nextData ? "fetched" : "unavailable";
  })();
  inflightRefresh = { key, promise };
  try {
    return await promise;
  } finally {
    if (inflightRefresh && inflightRefresh.key === key) inflightRefresh = null;
  }
}

/** Test hook: forget refreshed page data. */
export function resetSkoolPageDataCache() {
  freshPageData = null;
  inflightRefresh = null;
}

// =================================================================================
// SELECTED LESSON EMBED LINK (Wistia / YouTube lessons, 2026-11-05)
// Skool renders a lesson whose video is hosted on Wistia or YouTube as a thumbnail with a
// play overlay. The vendor iframe is only created after the user clicks play, so DOM-based
// embed detection found nothing until then. The selected lesson's page data carries the
// vendor link (course.children[...].course.metadata.videoLink), so the lesson can be
// identified before playback. Only the selected module is used, never another lesson.
// =================================================================================

/** Page data (Next.js __NEXT_DATA__) that describes the current URL, or null. */
export function currentSkoolNextData() {
  try {
    if (!isInitialPageDataCurrent()) {
      const key = pageDataKey(globalThis.location?.href);
      return freshPageData && freshPageData.key === key ? freshPageData.nextData || null : null;
    }
    if (globalThis.window?.__NEXT_DATA__?.props) return globalThis.window.__NEXT_DATA__;
    const script = globalThis.document?.querySelector?.("script#__NEXT_DATA__");
    if (script && script.textContent) return JSON.parse(script.textContent);
  } catch (_) {}
  return null;
}

const WISTIA_ID_PATTERNS = [
  /wistia\.(?:com|net)\/(?:embed\/)?(?:medias|iframe)\/([a-z0-9]{10})(?![a-z0-9])/i,
  /wistia\.(?:com|net)\/.*[?&](?:wvideo|wmediaid|wvideoid)=([a-z0-9]{10})(?![a-z0-9])/i,
];
const YOUTUBE_ID_PATTERNS = [
  /youtu\.be\/([a-zA-Z0-9_-]{11})(?![a-zA-Z0-9_-])/,
  /youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/|v\/)([a-zA-Z0-9_-]{11})(?![a-zA-Z0-9_-])/,
];

/**
 * Classify a lesson video link. Returns { platform: "Wistia"|"YouTube", id, url } for the
 * embedded providers whose players Skool creates lazily, or null.
 */
export function classifyLessonVideoLink(link) {
  const value = typeof link === "string" ? link.trim() : "";
  if (!value) return null;
  let host = "";
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch (_) {
    return null;
  }
  if (/(^|\.)wistia\.(com|net)$/.test(host)) {
    for (const re of WISTIA_ID_PATTERNS) {
      const m = re.exec(value);
      if (m) return { platform: "Wistia", id: m[1], url: value };
    }
    return null;
  }
  if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(host)) {
    for (const re of YOUTUBE_ID_PATTERNS) {
      const m = re.exec(value);
      if (m) return { platform: "YouTube", id: m[1], url: `https://www.youtube.com/watch?v=${m[1]}` };
    }
  }
  return null;
}

/**
 * The selected lesson's metadata from page data that belongs to the current URL.
 * @returns {{ moduleId: string, metadata: object }|null}
 */
export function selectedSkoolLessonMetadata(nextData = currentSkoolNextData()) {
  const pageProps = nextData?.props?.pageProps;
  if (!pageProps) return null;
  const selectedModule = pageProps.selectedModule;
  const course = pageProps.course || pageProps.renderData?.course;
  if (!selectedModule || !Array.isArray(course?.children)) return null;
  // The URL's md (when present) must name the selected module.
  const md = nextData?.query?.md || mdParam(globalThis.location?.href);
  if (md && md !== selectedModule) return null;
  const found = findModuleInCourse(course.children, selectedModule);
  const metadata = found?.course?.metadata;
  return metadata && typeof metadata === "object" ? { moduleId: selectedModule, metadata } : null;
}

/**
 * The Wistia/YouTube video of the selected lesson, read from current page data.
 * @param {"Wistia"|"YouTube"} [platform] restrict to one provider
 * @returns {Object|null}
 */
export function findSkoolLessonEmbed(platform) {
  if (!isSkoolDomain()) return null;
  const lesson = selectedSkoolLessonMetadata();
  if (!lesson) return null;
  const link = classifyLessonVideoLink(lesson.metadata.videoLink);
  if (!link) return null;
  if (platform && link.platform.toLowerCase() !== String(platform).toLowerCase()) return null;
  const lenMs = Number(lesson.metadata.videoLenMs);
  return {
    platform: link.platform,
    id: link.id,
    videoId: link.id,
    url: link.url,
    videoLink: lesson.metadata.videoLink,
    title: lesson.metadata.title || null,
    thumbnail: lesson.metadata.videoThumbnail || null,
    duration: Number.isFinite(lenMs) && lenMs > 0 ? Math.round(lenMs / 1000) : null,
    moduleId: lesson.moduleId,
    source: "skool_lesson_data",
    embeddedIn: "Skool",
    pageUrl: globalThis.location?.href,
    pageTitle: globalThis.document?.title,
  };
}

/**
 * Whether the selected lesson has a video, and which kind of player hosts it. Used by the
 * popup to explain a lesson whose video was not detected (instead of the generic "navigate to
 * a video page" text). Provider names stay lowercase and generic on purpose.
 * @returns {{ hasVideo: boolean, provider?: "native"|"wistia"|"loom"|"vimeo"|"other" }|null}
 */
export function describeSkoolLessonVideo() {
  if (!isSkoolDomain()) return null;
  const lesson = selectedSkoolLessonMetadata();
  if (!lesson) return null;
  const metadata = lesson.metadata;
  const link = typeof metadata.videoLink === "string" ? metadata.videoLink.trim() : "";
  if (metadata.videoId) return { hasVideo: true, provider: "native" };
  if (!link) return { hasVideo: false };
  let host = "";
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch (_) {}
  const provider = /(^|\.)wistia\.(com|net)$/.test(host)
    ? "wistia"
    : /(^|\.)loom\.com$/.test(host)
      ? "loom"
      : /(^|\.)vimeo\.com$/.test(host)
        ? "vimeo"
        : "other";
  return { hasVideo: true, provider };
}

/**
 * True when current page data describes the selected lesson (so generic inline-script scans
 * for vendor links, which also match other lessons in the course outline, must not be used).
 */
export function hasSelectedSkoolLessonData() {
  return isSkoolDomain() && !!selectedSkoolLessonMetadata();
}

/**
 * Extract video data from Skool page props
 * @returns {Object|null} Video information from page props or null
 */
export function extractSkoolPagePropsData() {
  console.log("🔍 Extracting video data from Skool page props...");

  try {
    if (!isInitialPageDataCurrent()) {
      // After a client-side navigation the inline scripts describe the first-loaded
      // lesson. Only the data refreshed for the current URL may be used.
      const key = pageDataKey(globalThis.location?.href);
      if (freshPageData && freshPageData.key === key && freshPageData.nextData?.props) {
        console.log("✅ Using refreshed page data for the current lesson");
        return parseSkoolPropsForVideo(freshPageData.nextData.props);
      }
      console.log("⚠️ Page data belongs to a previous lesson and no fresh data is available");
      return null;
    }

    // Method 1: Check for __NEXT_DATA__ in window object
    if (window.__NEXT_DATA__ && window.__NEXT_DATA__.props) {
      console.log("✅ Found __NEXT_DATA__ in window object");
      const videoInfo = parseSkoolPropsForVideo(window.__NEXT_DATA__.props);
      if (videoInfo) return videoInfo;
    }

    // Method 2: Look for Next.js script tag with props data
    const nextDataScript = document.querySelector("script#__NEXT_DATA__");
    if (nextDataScript && nextDataScript.textContent) {
      console.log("✅ Found __NEXT_DATA__ script tag");
      try {
        const nextData = JSON.parse(nextDataScript.textContent);
        if (nextData.props) {
          const videoInfo = parseSkoolPropsForVideo(nextData.props);
          if (videoInfo) return videoInfo;
        }
      } catch (parseError) {}
    }

    // Method 3: Look for any script tag containing the props pattern
    const scriptTags = document.querySelectorAll("script");
    for (const script of scriptTags) {
      const content = script.textContent || script.innerHTML;
      if (
        content &&
        content.includes("videoStream") &&
        content.includes("videoLink")
      ) {
        console.log("✅ Found script with video data");
        try {
          // Try to extract JSON from the script content
          const jsonMatch = content.match(/\{[\s\S]*"videoStream"[\s\S]*\}/);
          if (jsonMatch) {
            const propsData = JSON.parse(jsonMatch[0]);
            const videoInfo = parseSkoolPropsForVideo({ props: propsData });
            if (videoInfo) return videoInfo;
          }
        } catch (parseError) {}
      }
    }

    console.log("❌ No Skool video props data found");
    return null;
  } catch (error) {
    console.error("❌ Error extracting Skool page props data:", error);
    return null;
  }
}

/**
 * Parse Skool props data structure to extract video information
 * @param {Object} props - The props object from Next.js data
 * @returns {Object|null} Parsed video info or null
 */
export function parseSkoolPropsForVideo(props) {
  console.log("🔍 Parsing props structure for video data...");

  try {
    // Navigate through the props structure to find video data
    const pageProps = props.pageProps;
    if (!pageProps) {
      console.log("❌ No pageProps found");
      return null;
    }

    // Current Skool classroom pages can provide the selected lesson as a
    // native Mux/Skool video in pageProps.video, while group metadata may
    // also contain unrelated landing-page Loom attachments. Prefer the
    // selected lesson video here so generic Loom scans do not grab stale
    // group-level videos.
    if (pageProps.video && pageProps.video.playbackId && pageProps.video.playbackToken) {
      const selectedModule = pageProps.selectedModule;
      const course = pageProps.course || pageProps.renderData?.course;
      const selectedCourseModule =
        selectedModule && course?.children
          ? findModuleInCourse(course.children, selectedModule)
          : null;
      const selectedMetadata = selectedCourseModule?.course?.metadata || {};
      const video = pageProps.video;
      const streamUrl = `https://stream.video.skool.com/${video.playbackId}.m3u8?token=${video.playbackToken}`;
      const thumbnail = video.thumbnailToken
        ? `https://image.video.skool.com/${video.playbackId}/thumbnail.webp?token=${video.thumbnailToken}`
        : null;

      console.log("✅ Found native Skool pageProps.video for selected lesson");
      return {
        id: video.id || selectedMetadata.videoId || selectedModule || video.playbackId,
        playbackId: video.playbackId,
        title: selectedMetadata.title || document.title || "Skool Video",
        videoStream: streamUrl,
        videoLink: streamUrl,
        thumbnail,
        duration: video.duration ? Math.round(Number(video.duration) / 1000) : null,
        source: "page_props_video",
      };
    }

    // Check for selectedModule in course structure
    const selectedModule = pageProps.selectedModule;
    const course = pageProps.course;

    if (selectedModule && course && course.children) {
      console.log("✅ Found course structure with selectedModule");

      // Find the selected module in the course children
      const videoModule = findModuleInCourse(course.children, selectedModule);

      if (videoModule && videoModule.course && videoModule.course.metadata) {
        const metadata = videoModule.course.metadata;

        if (metadata.videoStream || metadata.videoLink) {
          console.log("✅ Found video data in selected module");

          return {
            id: videoModule.course.id,
            title: metadata.title || document.title || "Skool Video",
            videoStream: metadata.videoStream,
            videoLink: metadata.videoLink,
            thumbnail: metadata.videoThumbnail,
            duration: metadata.videoLenMs
              ? Math.round(metadata.videoLenMs / 1000)
              : null,
          };
        }
      }
    }

    // Fallback: Look for any video data in the course structure
    if (course && course.children) {
      console.log("🔍 Searching all modules for video data...");

      const videoModule = findAnyVideoInCourse(course.children);
      if (videoModule && videoModule.course && videoModule.course.metadata) {
        const metadata = videoModule.course.metadata;

        if (metadata.videoStream || metadata.videoLink) {
          console.log("✅ Found video data in course modules");

          return {
            id: videoModule.course.id,
            title: metadata.title || document.title || "Skool Video",
            videoStream: metadata.videoStream,
            videoLink: metadata.videoLink,
            thumbnail: metadata.videoThumbnail,
            duration: metadata.videoLenMs
              ? Math.round(metadata.videoLenMs / 1000)
              : null,
          };
        }
      }
    }

    console.log("❌ No video data found in props structure");
    return null;
  } catch (error) {
    console.error("❌ Error parsing props for video:", error);
    return null;
  }
}

/**
 * Find a specific module by ID in course structure
 * @param {Array} children - Course children array
 * @param {string} moduleId - Module ID to find
 * @returns {Object|null} Found module or null
 */
function findModuleInCourse(children, moduleId) {
  for (const child of children) {
    if (child.course && child.course.id === moduleId) {
      return child;
    }

    if (child.children) {
      const found = findModuleInCourse(child.children, moduleId);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Find any module with video data in course structure
 * @param {Array} children - Course children array
 * @returns {Object|null} First module with video data or null
 */
function findAnyVideoInCourse(children) {
  for (const child of children) {
    if (child.course && child.course.metadata) {
      const metadata = child.course.metadata;
      if (metadata.videoStream || metadata.videoLink) {
        return child;
      }
    }

    if (child.children) {
      const found = findAnyVideoInCourse(child.children);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Finds Skool native videos with authenticated URLs
 * @returns {Object|null} First Skool native video found or null
 */
export function findSkoolNativeVideo() {
  console.log("🔍 Searching for Skool native videos...");

  // Only process if we're on a Skool domain
  if (!window.location.hostname.includes("skool.com")) {
    console.log("🔍 Not on Skool domain, skipping Skool detection");
    return null;
  }

  // Check for native video elements with blob sources or Mux player elements
  const videoElements = document.querySelectorAll('video[src^="blob:"]');
  const muxPlayerElements = document.querySelectorAll('mux-player');

  if (videoElements.length > 0 || muxPlayerElements.length > 0) {
    console.log(`✅ Found ${videoElements.length} blob video element(s) and ${muxPlayerElements.length} mux-player element(s)`);

    // Try to extract video info from page props data
    const pagePropsInfo = extractSkoolPagePropsData();

    if (pagePropsInfo) {
      console.log("✅ Found video info in page props data");
      console.log("🔍 DEBUG: pagePropsInfo.videoLink =", pagePropsInfo.videoLink);

      // Check if this is actually a different platform's video embedded in Skool
      let platform = null;
      let isSkoolNative = false;

      if (pagePropsInfo.videoLink) {
        console.log("🔍 DEBUG: Checking videoLink for platform detection:", pagePropsInfo.videoLink);

        if (pagePropsInfo.videoLink.includes("loom.com")) {
          console.log("🎬 DETECTED LOOM VIDEO EMBEDDED IN SKOOL:", pagePropsInfo.videoLink);
          console.log("🔍 DEBUG: Returning null - this should be handled by Loom detection, not Skool");
          return null; // This should be handled by Loom detection, not Skool
        } else if (pagePropsInfo.videoLink.includes("vimeo.com")) {
          console.log("🎬 DETECTED VIMEO VIDEO EMBEDDED IN SKOOL:", pagePropsInfo.videoLink);
          console.log("🔍 DEBUG: Returning null - this should be handled by Vimeo detection, not Skool");
          return null; // This should be handled by Vimeo detection, not Skool
        } else if (
          pagePropsInfo.videoLink.includes("youtube.com") ||
          pagePropsInfo.videoLink.includes("youtu.be")
        ) {
          console.log("🎬 DETECTED YOUTUBE VIDEO EMBEDDED IN SKOOL:", pagePropsInfo.videoLink);
          console.log("🔍 DEBUG: Returning null - this should be handled by YouTube detection, not Skool");
          return null; // This should be handled by YouTube detection, not Skool
        } else if (pagePropsInfo.videoLink.includes("wistia.com")) {
          console.log("🎬 DETECTED WISTIA VIDEO EMBEDDED IN SKOOL:", pagePropsInfo.videoLink);
          console.log("🔍 DEBUG: Returning null - this should be handled by Wistia detection, not Skool");
          return null; // This should be handled by Wistia detection, not Skool
        } else if (
          pagePropsInfo.videoLink.includes("skool.com") ||
          pagePropsInfo.videoLink.includes("video.skool.com")
        ) {
          platform = "Skool";
          isSkoolNative = true;
          console.log("🎓 DETECTED GENUINE SKOOL NATIVE VIDEO:", pagePropsInfo.videoLink);
        } else {
          console.log("🔍 DEBUG: videoLink doesn't match any known platforms, checking if truly Skool native");
          // Continue to check if it's truly a Skool native video
        }
      }

      // Verify this is truly a Skool native video
      const hasNativeVideoElement = 
        // Check blob video elements
        (videoElements.length > 0 &&
         Array.from(videoElements).some(v => 
           v.src && (v.src.startsWith("blob:") || v.src.includes("skool.com"))
         )) ||
        // Check mux-player elements
        (muxPlayerElements.length > 0 &&
         Array.from(muxPlayerElements).some(player => {
           const playbackId = player.getAttribute("playback-id");
           return playbackId && playbackId.length > 0;
         }));
      
      const hasValidVideoStream = pagePropsInfo.videoStream &&
        (pagePropsInfo.videoStream.includes("skool.com") ||
         pagePropsInfo.videoStream.includes("stream.video.skool.com") ||
         pagePropsInfo.videoStream.includes(".m3u8") ||
         pagePropsInfo.videoStream.includes(".mpd") ||
         // Also detect CDN-hosted streams (like Bunny CDN) when on Skool domain
         (window.location.hostname.includes('skool.com') && pagePropsInfo.videoStream.includes('b-cdn.net')));

      if (hasNativeVideoElement && hasValidVideoStream) {
        console.log("🎓 CONFIRMED SKOOL NATIVE VIDEO with proper native video sources");
        
        return {
          id: pagePropsInfo.id,
          playbackId: pagePropsInfo.id,
          title: pagePropsInfo.title,
          url: pagePropsInfo.videoLink || pagePropsInfo.videoStream,
          m3u8Url: pagePropsInfo.videoStream,
          thumbnail: pagePropsInfo.thumbnail,
          videoLink: pagePropsInfo.videoLink,
          element: videoElements[0] || muxPlayerElements[0],
          platform: platform || "Skool",
          source: "native_video_props",
          pageUrl: window.location.href,
          pageTitle: document.title,
          isSkoolNative: isSkoolNative || true,
          duration: pagePropsInfo.duration,
          authContext: {
            origin: location.origin,
            referrer: document.referrer || location.href,
            cookies: typeof document !== 'undefined' ? (document.cookie || '').length > 0 : false,
          },
        };
      } else {
        console.log("🔍 DEBUG: Insufficient evidence of Skool native video");
        console.log("🔍 DEBUG: hasNativeVideoElement =", hasNativeVideoElement);
        console.log("🔍 DEBUG: hasValidVideoStream =", hasValidVideoStream);
        console.log("🔍 DEBUG: videoElements found:", videoElements.length);
        console.log("🔍 DEBUG: muxPlayerElements found:", muxPlayerElements.length);
        Array.from(videoElements).forEach((el, idx) => {
          console.log(`🔍 DEBUG: Video Element ${idx}:`, {
            tagName: el.tagName,
            src: el.getAttribute('src')
          });
        });
        Array.from(muxPlayerElements).forEach((el, idx) => {
          console.log(`🔍 DEBUG: Mux Player ${idx}:`, {
            tagName: el.tagName,
            playbackId: el.getAttribute('playback-id'),
            customDomain: el.getAttribute('custom-domain')
          });
        });
        return null;
      }
    }

    // Fallback if no props data found but we have video elements on Skool domain
    console.log("⚠️ No page props data found, extracting from DOM as fallback");
    const videoElement = videoElements[0];
    const title = document.title || "Skool Video";

    // Try to find thumbnail
    let thumbnail = null;
    if (videoElement.poster) {
      thumbnail = videoElement.poster;
    }

    return {
      id: "skool-native-video",
      playbackId: "skool-native-video",
      title: title,
      url: window.location.href,
      element: videoElement,
      platform: "Skool",
      source: "native_video_fallback",
      pageUrl: window.location.href,
      pageTitle: document.title,
      isSkoolNative: true,
      thumbnail: thumbnail,
      authContext: {
        origin: location.origin,
        referrer: document.referrer || location.href,
        cookies: typeof document !== 'undefined' ? (document.cookie || '').length > 0 : false,
      },
    };
  }

  console.log("❌ No Skool native videos found");
  return null;
}

/**
 * Find all Skool native videos on the page
 * @returns {Array} Array of all Skool native videos found
 */
export function findAllSkoolNativeVideos() {
  const allVideos = [];
  
  // Look for mux-player elements (Skool's video player)
  const muxPlayers = document.querySelectorAll("mux-player");
  
  muxPlayers.forEach((muxPlayer) => {
    const playbackId = muxPlayer.getAttribute("playback-id");
    if (playbackId) {
      console.log("✅ Found Skool mux-player with playback ID:", playbackId);
      
      // Extract additional info
      let m3u8Url = null;
      let thumbnail = null;
      
      if (muxPlayer.getAttribute("src")) {
        m3u8Url = muxPlayer.getAttribute("src");
      } else {
        const customDomain = muxPlayer.getAttribute("custom-domain") || "stream.video.skool.com";
        m3u8Url = `https://${customDomain}/${playbackId}.m3u8`;
      }
      
      if (muxPlayer.getAttribute("poster")) {
        thumbnail = muxPlayer.getAttribute("poster");
      } else {
        const customDomain = muxPlayer.getAttribute("custom-domain") || "image.video.skool.com";
        thumbnail = `https://${customDomain}/${playbackId}/thumbnail.webp`;
      }
      
      const title = muxPlayer.getAttribute("title") || 
                   muxPlayer.getAttribute("metadata-video-title") ||
                   document.title ||
                   "Skool Video";
      
      allVideos.push({
        id: playbackId,
        playbackId: playbackId,
        title: title,
        m3u8Url: m3u8Url,
        thumbnail: thumbnail,
        element: muxPlayer,
        platform: "Skool",
        source: "mux_player",
        pageUrl: window.location.href,
        pageTitle: document.title,
        isSkoolNative: true,
      });
    }
  });
  
  // Also check for the main Skool native video
  const mainVideo = findSkoolNativeVideo();
  if (mainVideo && !allVideos.find(v => v.id === mainVideo.id)) {
    allVideos.push(mainVideo);
  }
  
  console.log(`✅ Found ${allVideos.length} Skool native videos total`);
  return allVideos;
}

/**
 * Check if current page is a Skool domain
 * @returns {boolean}
 */
export function isSkoolDomain() {
  return window.location.hostname.includes("skool.com");
}
