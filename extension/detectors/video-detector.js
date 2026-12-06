/**
 * Video Detector Coordinator
 * 
 * Coordinates all platform-specific detectors and provides a unified interface
 * for detecting videos across all supported platforms.
 */

import { findLoomEmbed, findAllLoomEmbeds, isLoomDomain } from './loom-detector.js';
import { findVimeoEmbed, extractVimeoPageInfo, isVimeoDomain, extractVimeoEmbedInfo } from './vimeo-detector.js';
import { findYouTubeEmbed, extractYouTubePageInfo, isYouTubeDomain } from './youtube-detector.js';
import { findWistiaEmbed, isWistiaDomain } from './wistia-detector.js';
import { findSkoolNativeVideo, findAllSkoolNativeVideos, isSkoolDomain } from './skool-detector-working.js';
import { refreshSkoolPageData, findSkoolLessonEmbed, describeSkoolLessonVideo } from './skool-detector.js';

/**
 * After a Skool client-side lesson change, load the current lesson's page data before any
 * detector reads it (the inline __NEXT_DATA__ still describes the first-loaded lesson).
 */
export async function prepareSkoolPageData() {
  if (!isSkoolDomain()) return "skipped";
  try {
    return await refreshSkoolPageData();
  } catch (_) {
    return "unavailable";
  }
}

/**
 * The selected Skool lesson's Wistia/YouTube video from current page data (refreshed after a
 * client-side navigation). Skool creates the vendor iframe only after play, so this is how
 * the lesson is identified before playback.
 * @param {string} [platform] "Wistia" or "YouTube"
 */
export async function detectSkoolLessonEmbed(platform) {
  if (!isSkoolDomain()) return null;
  await prepareSkoolPageData();
  return findSkoolLessonEmbed(platform);
}

/**
 * Whether the selected Skool lesson has a video and which kind of player hosts it, from
 * current page data. Lets the popup explain a lesson whose video was not detected.
 */
export async function detectSkoolLessonVideoKind() {
  if (!isSkoolDomain()) return null;
  await prepareSkoolPageData();
  return describeSkoolLessonVideo();
}

/**
 * Detect videos using all available platform detectors
 * @returns {Object|null} Video information with platform details or null
 */
export function detectVideo() {
  console.log("🔍 Starting unified video detection...");
  
  const currentUrl = window.location.href;
  console.log("🔍 Current URL:", currentUrl);

  // Third-party sites - look for embeds only (not native content)
  if (!isLoomDomain() && !isVimeoDomain() && !isYouTubeDomain() && 
      !isWistiaDomain() && !isSkoolDomain()) {
    console.log("🔍 Third-party site - checking for embeds only");
    
    // Check for embeds in priority order
    const loomEmbed = findLoomEmbed();
    if (loomEmbed) {
      console.log("✅ Found Loom embed on third-party site");
      return { ...loomEmbed, platform: "Loom" };
    }

    const vimeoEmbed = findVimeoEmbed();
    if (vimeoEmbed) {
      console.log("✅ Found Vimeo embed on third-party site");
      return { ...vimeoEmbed, platform: "Vimeo" };
    }

    const youtubeEmbed = findYouTubeEmbed();
    if (youtubeEmbed) {
      console.log("✅ Found YouTube embed on third-party site");
      return { ...youtubeEmbed, platform: "YouTube" };
    }

    const wistiaEmbed = findWistiaEmbed();
    if (wistiaEmbed) {
      console.log("✅ Found Wistia embed on third-party site");
      return { ...wistiaEmbed, platform: "Wistia" };
    }

    console.log("❌ No video embeds found on third-party site");
    return null;
  }

  // Platform-specific sites - check embeds first, then native content
  
  // Loom domain
  if (isLoomDomain()) {
    console.log("🔍 On Loom domain - checking for content");
    const loomEmbed = findLoomEmbed();
    if (loomEmbed) return { ...loomEmbed, platform: "Loom" };
  }

  // Vimeo domain
  if (isVimeoDomain()) {
    console.log("🔍 On Vimeo domain - checking for content");
    const vimeoInfo = extractVimeoPageInfo();
    if (vimeoInfo) return { ...vimeoInfo, platform: "Vimeo" };
    
    const vimeoEmbed = findVimeoEmbed();
    if (vimeoEmbed) return { ...vimeoEmbed, platform: "Vimeo" };
  }

  // YouTube domain
  if (isYouTubeDomain()) {
    console.log("🔍 On YouTube domain - checking for content");
    const youtubeInfo = extractYouTubePageInfo();
    if (youtubeInfo) return { ...youtubeInfo, platform: "YouTube" };
  }

  // Wistia domain
  if (isWistiaDomain()) {
    console.log("🔍 On Wistia domain - checking for content");
    const wistiaEmbed = findWistiaEmbed();
    if (wistiaEmbed) return { ...wistiaEmbed, platform: "Wistia" };
  }

  // Skool domain - comprehensive check
  if (isSkoolDomain()) {
    console.log("🔍 On Skool domain - checking for native and embedded content");
    
    // First check for Skool native videos
    const skoolInfo = findSkoolNativeVideo();
    if (skoolInfo) {
      console.log("✅ Found video on Skool page, detected platform:", skoolInfo.platform);
      return skoolInfo;
    }

    // Then check for embeds of other platforms
    const loomEmbed = findLoomEmbed();
    if (loomEmbed) {
      console.log("✅ Found Loom embed on Skool page");
      return { ...loomEmbed, platform: "Loom", embeddedIn: "Skool" };
    }

    const vimeoEmbed = findVimeoEmbed();
    if (vimeoEmbed) {
      console.log("✅ Found Vimeo embed on Skool page");
      return { ...vimeoEmbed, platform: "Vimeo", embeddedIn: "Skool" };
    }

    const youtubeEmbed = findYouTubeEmbed();
    if (youtubeEmbed) {
      console.log("✅ Found YouTube embed on Skool page");
      return { ...youtubeEmbed, platform: "YouTube", embeddedIn: "Skool" };
    }

    const wistiaEmbed = findWistiaEmbed();
    if (wistiaEmbed) {
      console.log("✅ Found Wistia embed on Skool page");
      return { ...wistiaEmbed, platform: "Wistia", embeddedIn: "Skool" };
    }
  }

  console.log("❌ No videos detected on any platform");
  return null;
}

/**
 * Detect all videos on the page across all platforms
 * @returns {Array} Array of all videos found
 */
export function detectAllVideos() {
  console.log("🔍 Starting detection of all videos on page...");
  
  const allVideos = [];

  // Loom videos
  try {
    const loomVideos = findAllLoomEmbeds();
    allVideos.push(...loomVideos.map(video => ({ ...video, platform: "Loom" })));
  } catch (error) {
    console.warn("Error detecting Loom videos:", error);
  }

  // Vimeo videos (single embed detection for now)
  try {
    const vimeoEmbed = findVimeoEmbed();
    if (vimeoEmbed) {
      allVideos.push({ ...vimeoEmbed, platform: "Vimeo" });
    }
  } catch (error) {
    console.warn("Error detecting Vimeo videos:", error);
  }

  // YouTube videos (single embed detection for now)  
  try {
    const youtubeEmbed = findYouTubeEmbed();
    if (youtubeEmbed) {
      allVideos.push({ ...youtubeEmbed, platform: "YouTube" });
    }
  } catch (error) {
    console.warn("Error detecting YouTube videos:", error);
  }

  // Wistia videos (single embed detection for now)
  try {
    const wistiaEmbed = findWistiaEmbed();
    if (wistiaEmbed) {
      allVideos.push({ ...wistiaEmbed, platform: "Wistia" });
    }
  } catch (error) {
    console.warn("Error detecting Wistia videos:", error);
  }

  // Skool videos
  try {
    const skoolVideos = findAllSkoolNativeVideos();
    allVideos.push(...skoolVideos);
  } catch (error) {
    console.warn("Error detecting Skool videos:", error);
  }

  console.log(`✅ Found ${allVideos.length} total videos across all platforms`);
  return allVideos;
}

/**
 * Enhanced detection for specific platforms with additional processing
 * @param {string} platform - Platform to detect ('loom', 'vimeo', etc.)
 * @returns {Promise<Object|null>} Enhanced video information
 */
export async function detectVideoWithEnhancements(platform) {
  let videoInfo = null;
  await prepareSkoolPageData();

  // Handle undefined or null platform parameter
  if (!platform || typeof platform !== 'string') {
    platform = '';
  }

  switch (platform.toLowerCase()) {
    case 'loom':
      videoInfo = findLoomEmbed();
      break;
    case 'vimeo':
      videoInfo = findVimeoEmbed();
      if (videoInfo) {
        // Enhance with oEmbed data
        videoInfo = await extractVimeoEmbedInfo(videoInfo);
      }
      break;
    case 'youtube':
      videoInfo = findYouTubeEmbed();
      break;
    case 'wistia':
      videoInfo = findWistiaEmbed();
      break;
    case 'skool':
      videoInfo = findSkoolNativeVideo();
      break;
    default:
      // Auto-detect
      videoInfo = detectVideo();
      if (videoInfo && videoInfo.platform === 'Vimeo') {
        videoInfo = await extractVimeoEmbedInfo(videoInfo);
      }
  }

  return videoInfo;
}

/**
 * Check what platforms are available on current page
 * @returns {Object} Object with boolean flags for each platform
 */
export function getPlatformAvailability() {
  return {
    loom: isLoomDomain() || !!findLoomEmbed(),
    vimeo: isVimeoDomain() || !!findVimeoEmbed(),
    youtube: isYouTubeDomain() || !!findYouTubeEmbed(),
    wistia: isWistiaDomain() || !!findWistiaEmbed(),
    skool: isSkoolDomain() || !!findSkoolNativeVideo(),
  };
}

/**
 * Get current domain type
 * @returns {string} Domain type ('loom', 'vimeo', 'youtube', 'wistia', 'skool', 'third-party')
 */
export function getCurrentDomainType() {
  if (isLoomDomain()) return 'loom';
  if (isVimeoDomain()) return 'vimeo';
  if (isYouTubeDomain()) return 'youtube';
  if (isWistiaDomain()) return 'wistia';
  if (isSkoolDomain()) return 'skool';
  return 'third-party';
}