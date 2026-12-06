// =================================================================================
// SKOOL HANDLER
// =================================================================================
import '../logger.js';
import { processingBandPercent, waitForOffscreenResponse } from '../utils/offscreen-response.js';

export const SEGMENT_MAX_RETRIES = 3;
export const SEGMENT_RETRY_DELAYS_MS = [1000, 2000, 4000];
export const SEGMENT_CONCURRENCY = 12;
export const SEGMENT_PROGRESS_INTERVAL_MS = 1000;
export const ACCESS_DENIED_MESSAGE = 'Skool did not provide access to this video. Reload the lesson page and try again.';

// Retry policy for one segment request. `status` is the HTTP status, or null/undefined when no HTTP
// response arrived (network error, content-script failure). Only transport failures, 408, 429 and 5xx
// can succeed on a later attempt. Every other status (400, 401, 403, 404, 410, ...) fails at once.
export function isRetryableSegmentStatus(status) {
  if (status === undefined || status === null || status === '') return true;
  const code = Number(status);
  if (!Number.isFinite(code)) return true;
  return code === 408 || code === 429 || (code >= 500 && code <= 599);
}

// User-facing message for a segment that is not going to succeed.
export function segmentFailureMessage(status, segmentIndex) {
  const code = Number(status);
  if (code === 401 || code === 403) return ACCESS_DENIED_MESSAGE;
  if (code === 404 || code === 410) {
    return `Skool's video server no longer has segment ${segmentIndex} (HTTP ${code}). Reload the lesson page and try again.`;
  }
  if (Number.isFinite(code) && isRetryableSegmentStatus(code)) {
    return `Skool's video server kept failing on segment ${segmentIndex} (HTTP ${code}) after ${SEGMENT_MAX_RETRIES} retries. Try again later.`;
  }
  if (Number.isFinite(code)) return `Skool's video server rejected segment ${segmentIndex} (HTTP ${code}).`;
  return `Segment ${segmentIndex} could not be downloaded after ${SEGMENT_MAX_RETRIES} retries (network error). Check your connection and try again.`;
}

// Maps finished segments onto the 0-85% downloading band. Processing owns 85-99% (see
// processingBandPercent in utils/offscreen-response.js).
export function segmentDownloadPercent(done, total) {
  if (!total) return 0;
  return Math.min(85, Math.round((done / total) * 85));
}

// Decides when a segment-progress update reaches the popup: the first completed segment, then at most
// one update per interval, and always the last segment.
export function createSegmentProgressThrottle({ total, intervalMs = SEGMENT_PROGRESS_INTERVAL_MS, now = () => Date.now() }) {
  let lastSentAt = null;
  return {
    shouldReport(done) {
      if (!(done >= 1)) return false;
      const t = now();
      if (done >= total || lastSentAt === null || t - lastSentAt >= intervalMs) {
        lastSentAt = t;
        return true;
      }
      return false;
    },
  };
}

function httpStatusError(status) {
  const error = new Error(`HTTP ${status}`);
  error.httpStatus = status;
  return error;
}

function cancelledError() {
  const error = new Error('Download cancelled by user');
  error.cancelled = true;
  return error;
}

function audioRenditionError(detail) {
  return new Error(
    `Could not load the audio track for this video (${detail}). Nothing was saved, so you do not get a video without sound. Reload the lesson page and try again.`
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function proxyResponseText(response) {
  if (response.dataType === 'arrayBuffer' && response.data) {
    try {
      return new TextDecoder().decode(new Uint8Array(response.data));
    } catch (_) {
      return '';
    }
  }
  return response.data;
}

function decodeManifestText(text) {
  const value = typeof text === 'string' ? text : '';
  if (value.startsWith('#EXTM3U')) return value;
  try {
    return atob(value);
  } catch (_) {
    return value;
  }
}

// Sends a processing request to the offscreen document. The result arrives as a separate
// MERGE_SEGMENTS_RESPONSE message, so a sendMessage channel that closes without a reply is expected.
function sendToOffscreen(message) {
  return Promise.resolve(chrome.runtime.sendMessage(message)).catch((error) => {
    if (/message port closed/i.test(String(error?.message || error))) return undefined;
    throw error;
  });
}

try {
  if (globalThis.sLogger) {
    globalThis.__SKOOL_LOG_FILE__ = globalThis.__SKOOL_LOG_FILE__ || 'skool-downloader/log.txt';
    globalThis.sLogger.setPrefix('SKOOL-HANDLER');
    try { globalThis.sLogger.file.header('skool-handler start'); } catch (_) {}
  }
} catch (_) {}

function logMemory(tag = 'mem') {
  try {
    const m = (typeof performance !== 'undefined' && performance.memory) ? performance.memory : null;
    if (m) {
      console.log(`🧠 ${tag}: used=${m.usedJSHeapSize} total=${m.totalJSHeapSize} limit=${m.jsHeapSizeLimit}`);
    }
  } catch (_) {}
}

export class SkoolHandler {
  constructor(utils) {
    this.utils = utils;
  }

  /**
   * Safely returns the current download ID associated with this handler
   */
  getCurrentDownloadId() {
    return this.utils && this.utils.currentDownloadId
      ? this.utils.currentDownloadId
      : null;
  }

  /**
   * Download a Skool video with progress tracking
   * @param {Object} videoInfo - Video information 
   * @param {string|null} downloadId - Download ID from queue system
   */
  async downloadVideo(videoInfo, downloadId = null) {
    console.log(`🎓 Starting background Skool download for: "${videoInfo.title}"`, {
      id: downloadId || this.utils?.currentDownloadId || null,
      source: videoInfo?.source || 'unknown',
    });
    logMemory('downloadVideo:start');

    // Use provided downloadId or get from utils (queue system should always provide this now)
    const actualDownloadId = downloadId || this.utils.currentDownloadId;
    if (!actualDownloadId) {
      throw new Error('No download ID available - queue system error');
    }
    console.log(`🎓 Using download ID: ${actualDownloadId}`);

    const globalState = this.utils.getGlobalState();
    this.utils.setGlobalState({
      // Don't reset downloadCancelled flag here - let cancellation system manage it
      activeDownloads: globalState.activeDownloads + 1,
    });

    try {
      const fileName = this.utils.sanitizeFileName(videoInfo.title) + ".mp4";

      // Get authenticated M3U8 URL from content script
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (!tab) throw new Error("No active tab found to extract video info.");

      this.utils.sendProgressToPopup(0, "Extracting authenticated video URLs...", "", actualDownloadId);

      // Get authenticated URLs from content script (detection only)
      const response = await chrome.tabs.sendMessage(tab.id, {
        action: "extractSkoolVideoInfo",
        videoInfo: videoInfo,
      });

      if (!response || !response.success) {
        throw new Error(
          response?.error || "Failed to extract authenticated video URLs."
        );
      }

      const authenticatedVideoInfo = response.videoInfo;
      
      // Verify we have an authenticated M3U8 URL
      if (!authenticatedVideoInfo.m3u8Url) {
        throw new Error("No authenticated M3U8 URL found");
      }

      if (!authenticatedVideoInfo.m3u8Url.includes('token=')) {
        console.warn('⚠️ M3U8 URL may not be properly authenticated - proceeding anyway');
      }

      console.log('✅ Found authenticated M3U8 URL (not logged: it carries an access token)');
      console.log('🔍 Auth context received:');
      console.log('  - Origin:', authenticatedVideoInfo.authContext?.origin);
      console.log('  - Referrer:', authenticatedVideoInfo.authContext?.referrer);
      console.log('  - Cookies available:', !!authenticatedVideoInfo.authContext?.cookies);
      
      // Download using hybrid approach: proxy for manifest, direct for segments
      console.log('🚀 Starting hybrid download (proxy manifest, direct segments)...');
      await this.downloadSegmentsDirect(authenticatedVideoInfo.m3u8Url, fileName, authenticatedVideoInfo.authContext, tab.id, actualDownloadId);
      logMemory('downloadVideo:afterDirect');
      
    } catch (error) {
      console.error("❌ Skool background download failed:", error?.stack || error);
      
      // Check if this was a cancellation rather than an actual error
      if (error.message.includes('cancelled by user')) {
        console.log('🚫 Download was cancelled, sending cancellation notification');
        this.utils.sendDownloadCancelled('Skool download cancelled');
      } else {
        this.utils.sendDownloadError(`Skool Download Failed: ${error.message}`);
      }
      
      const globalState = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: Math.max(0, globalState.activeDownloads - 1),
      });
      throw error;
    }
  }

  async downloadSegmentsDirect(m3u8Url, fileName, authContext, tabId, downloadId = null) {
    console.log('🎓 Attempting background download - background fetch for manifest and segments', {
      fileName,
      tabId,
      hasAuth: !!authContext,
    });
    logMemory('segmentsDirect:start');

    // Use provided download ID or get from current context
    const actualDownloadId = downloadId || this.getCurrentDownloadId();
    console.log(`🎓 Using download ID for direct download: ${actualDownloadId}`);

    try {
      // First try background fetch (DNR sets Origin/Referer). Fall back to proxy if blocked
      console.log('🔍 Fetching M3U8 manifest via background fetch...');
      let manifestText;
      try {
        manifestText = await this.backgroundFetchText(m3u8Url);
        console.log(`✅ Background manifest fetch ok (${manifestText.length} characters)`);
      } catch (bgErr) {
        console.warn('⚠️ Background manifest fetch failed, falling back to proxy:', bgErr?.message || bgErr);
        const manifestResponse = await this.makeProxiedRequest(tabId, m3u8Url);
        console.log('📥 Proxy manifest response:', {
          success: manifestResponse?.success,
          status: manifestResponse?.status,
          statusText: manifestResponse?.statusText,
          dataType: manifestResponse?.dataType,
          dataBytes: manifestResponse?.data ? (manifestResponse.data.byteLength || manifestResponse.data.length || 0) : 0,
        });
        if (!manifestResponse?.success) {
          throw new Error(`Failed to fetch M3U8 manifest via proxy: ${manifestResponse?.status || 'Unknown error'} - ${manifestResponse?.error || manifestResponse?.statusText}`);
        }
        manifestText = proxyResponseText(manifestResponse);
      }
      manifestText = decodeManifestText(manifestText);

      let plan;
      try {
        const result = this.parseM3U8Manifest(manifestText, m3u8Url);
        plan = {
          segments: result.segments,
          audioSegments: result.audioSegments,
          totalDuration: result.totalDuration,
          processingOptions: {
            manifestContent: manifestText,
            streamFormat: /#EXT-X-MAP:/.test(manifestText) ? 'fmp4' : 'ts',
            sourceUrl: m3u8Url,
          },
        };
      } catch (error) {
        if (error.message !== 'MASTER_PLAYLIST_DETECTED') throw error;
        plan = await this.resolveMasterPlaylist(manifestText, m3u8Url, tabId);
      }

      const totalSegments = plan.segments.length + plan.audioSegments.length;
      console.log(`🎓 Found ${plan.segments.length} video segments and ${plan.audioSegments.length} audio segments via direct method`);

      if (totalSegments === 0) {
        console.warn('⚠️ No segments parsed from manifest. Attempting content-script fallback download...');
        await this.triggerContentScriptFallback(tabId, m3u8Url, fileName);
        return; // Fallback will manage progress and completion
      }

      await this.downloadSegmentsWithFallback(actualDownloadId, plan, fileName, tabId);
    } catch (error) {
      console.error('❌ Direct segment download failed:', error);
      throw error;
    }
  }

  // Master playlist: pick the best video rendition and its audio rendition, then fetch both manifests.
  async resolveMasterPlaylist(masterText, masterUrl, tabId) {
    console.log('🎓 Master playlist detected, fetching best stream manifest...');
    const { videoUrl: bestStreamUrl, audioUrl: bestAudioUrl } = this.extractBestStreamFromMaster(masterText, masterUrl);

    let streamManifestText;
    try {
      streamManifestText = await this.backgroundFetchText(bestStreamUrl);
      console.log('✅ Background stream manifest ok');
    } catch (bgErr) {
      console.warn('⚠️ Background stream manifest fetch failed, falling back to proxy:', bgErr?.message || bgErr);
      const streamManifestResponse = await this.makeProxiedRequest(tabId, bestStreamUrl);
      console.log('📥 Proxy stream manifest response:', {
        success: streamManifestResponse?.success,
        status: streamManifestResponse?.status,
        statusText: streamManifestResponse?.statusText,
        dataType: streamManifestResponse?.dataType,
        dataBytes: streamManifestResponse?.data ? (streamManifestResponse.data.byteLength || streamManifestResponse.data.length || 0) : 0,
      });
      if (!streamManifestResponse?.success) {
        throw new Error(`Failed to fetch stream manifest: ${streamManifestResponse?.status || 'Unknown error'} - ${streamManifestResponse?.error || streamManifestResponse?.statusText}`);
      }
      streamManifestText = proxyResponseText(streamManifestResponse);
    }
    streamManifestText = decodeManifestText(streamManifestText);

    const videoParse = this.parseM3U8Manifest(streamManifestText, bestStreamUrl);
    // A declared audio rendition must load; otherwise the result would be a silent video.
    const audioSegments = bestAudioUrl ? await this.fetchAudioRenditionSegments(bestAudioUrl, tabId) : [];

    return {
      segments: videoParse.segments,
      audioSegments,
      totalDuration: videoParse.totalDuration,
      processingOptions: {
        manifestContent: streamManifestText,
        streamFormat: /#EXT-X-MAP:/.test(streamManifestText) ? 'fmp4' : 'ts',
        sourceUrl: bestStreamUrl,
      },
    };
  }

  // Loads the separate audio rendition (background first, then proxy). Throws instead of returning
  // nothing, because a missing rendition would otherwise be saved as a video with no sound.
  async fetchAudioRenditionSegments(audioUrl, tabId) {
    let audioManifestText;
    try {
      audioManifestText = await this.backgroundFetchText(audioUrl);
      console.log('✅ Background audio manifest ok');
    } catch (bgErr) {
      console.warn('⚠️ Background audio manifest fetch failed, falling back to proxy:', bgErr?.message || bgErr);
      const audioResp = await this.makeProxiedRequest(tabId, audioUrl);
      if (!audioResp?.success) {
        throw audioRenditionError(`proxy returned ${audioResp?.status || 'no response'}`);
      }
      audioManifestText = proxyResponseText(audioResp);
    }
    const audioParse = this.parseM3U8Manifest(decodeManifestText(audioManifestText), audioUrl, { forceAudio: true });
    if (audioParse.audioSegments.length === 0) {
      throw audioRenditionError('the audio playlist lists no segments');
    }
    console.log(`✅ Audio rendition loaded: ${audioParse.audioSegments.length} segments`);
    return audioParse.audioSegments;
  }

  // Background pass first. If it fails, its workers have already stopped (runSegmentPool awaits them),
  // and the proxy pass fetches only the segments the background pass did not store.
  async downloadSegmentsWithFallback(downloadId, plan, fileName, tabId) {
    const storedIndexes = new Set();
    try {
      await this.downloadAllSegmentsInBackground(
        downloadId,
        plan.segments,
        plan.audioSegments,
        fileName,
        plan.totalDuration,
        plan.processingOptions,
        storedIndexes
      );
      console.log('✅ Background segment download completed successfully');
    } catch (segErr) {
      // Offscreen processing already reported its own error, and a cancelled download must not restart.
      if (segErr?.offscreenProcessing || segErr?.cancelled) throw segErr;
      console.warn(
        `⚠️ Background segment download failed (${storedIndexes.size} segments already stored), retrying the rest via proxy:`,
        segErr?.message || segErr
      );
      await this.downloadAllSegmentsViaProxy(
        downloadId,
        plan.segments,
        plan.audioSegments,
        fileName,
        plan.totalDuration,
        tabId,
        plan.processingOptions,
        storedIndexes
      );
      console.log('✅ Proxy segment download completed successfully');
    }
  }

  async triggerContentScriptFallback(tabId, m3u8Url, fileName) {
    try {
      console.log('🛟 Fallback: Starting content-script managed Skool download');
      const response = await chrome.tabs.sendMessage(tabId, {
        action: 'startSkoolContentDownload',
        m3u8Url,
        fileName,
      });
      if (!response || !response.success) {
        throw new Error(response?.error || 'Content-script fallback failed to start');
      }
      console.log('✅ Fallback started successfully');
    } catch (e) {
      console.error('❌ Fallback content-script download failed to initialize:', e);
      throw e;
    }
  }

  async downloadSegmentWithRetry(segment, tabId, downloadId, attempt = 0) {
    const segmentStartTime = Date.now();

    try {
      // Check if download was cancelled before starting/retrying
      if (this.utils.getGlobalState().downloadCancelled) {
        throw cancelledError();
      }

      // Use content script proxy for authenticated request
      const response = await this.makeProxiedRequest(tabId, segment.url);
      if (!response?.success) {
        const failure = new Error(`Segment ${segment.index} failed via proxy: ${response?.status || 'Unknown'} - ${response?.error || response?.statusText}`);
        failure.httpStatus = response?.status;
        throw failure;
      }

      // Prefer direct ArrayBuffer from content script; fall back to base64 decoding
      let arrayBuffer;
      if (response.dataType === 'arrayBuffer' && response.data) {
        arrayBuffer = response.data;
      } else if (typeof response.data === 'string') {
        // Base64 -> ArrayBuffer (more efficient conversion than manual loop)
        const bstr = atob(response.data);
        const len = bstr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = bstr.charCodeAt(i);
        arrayBuffer = bytes.buffer;
      } else {
        throw new Error('Invalid proxy response format');
      }

      // Store RAW ArrayBuffer data (not wrapped in object)
      const segmentKey = `skool_segment_${downloadId}_${segment.index}`;
      await this.utils.set(segmentKey, arrayBuffer);

      const segmentDuration = Date.now() - segmentStartTime;
      if (segment.index % 10 === 0 || attempt > 0) {
        const speedKbps = (arrayBuffer.byteLength / 1024) / (segmentDuration / 1000);
        console.log(`✅ ${segment.type} segment ${segment.index} downloaded (${arrayBuffer.byteLength} bytes, ${speedKbps.toFixed(1)} KB/s)${attempt > 0 ? ` after ${attempt} retries` : ''}`);
      }

      return { success: true, size: arrayBuffer.byteLength, duration: segmentDuration };
    } catch (error) {
      return this.retrySegmentOrFail(error, segment, attempt, null, (next) =>
        this.downloadSegmentWithRetry(segment, tabId, downloadId, next));
    }
  }

  // Shared retry policy for both segment paths: only transient failures are retried (see
  // isRetryableSegmentStatus). Anything else fails at once with one user-facing error.
  async retrySegmentOrFail(error, segment, attempt, signal, retry) {
    if (error?.cancelled) throw error;
    if (signal?.aborted) {
      throw new Error(`Segment ${segment.index} stopped because another segment failed`);
    }

    const status = error?.httpStatus;
    if (!isRetryableSegmentStatus(status) || attempt >= SEGMENT_MAX_RETRIES) {
      console.error(`❌ Segment ${segment.index} failed after ${attempt + 1} attempt(s) (HTTP ${status ?? 'none'}): ${error?.message}`);
      const failure = new Error(segmentFailureMessage(status, segment.index));
      failure.httpStatus = status ?? null;
      throw failure;
    }

    console.log(`🔄 Retrying segment ${segment.index}, attempt ${attempt + 2}/${SEGMENT_MAX_RETRIES + 1} (${error?.message})`);
    await delay(SEGMENT_RETRY_DELAYS_MS[attempt]);
    return retry(attempt + 1);
  }

  // Runs segments through a bounded worker pool. The first failure aborts the shared signal so the
  // other workers take no new segments, and this call waits for every worker to settle before it
  // throws. No segment write can therefore land after the caller has moved on.
  async runSegmentPool(pendingSegments, { fetchSegment, onSegmentDone }) {
    const controller = new AbortController();
    let cursor = 0;
    let firstError = null;

    const worker = async () => {
      while (!controller.signal.aborted && cursor < pendingSegments.length) {
        const segment = pendingSegments[cursor++];
        const result = await fetchSegment(segment, controller.signal);
        onSegmentDone(segment, result);
        if (this.utils.getGlobalState().downloadCancelled) {
          throw cancelledError();
        }
      }
    };

    const workerCount = Math.min(SEGMENT_CONCURRENCY, pendingSegments.length);
    const runs = Array.from({ length: workerCount }, () =>
      worker().catch((error) => {
        if (!firstError) firstError = error;
        controller.abort();
      }));

    await Promise.allSettled(runs);
    if (firstError) throw firstError;
  }

  reportSegmentProgress(downloadId, done, total, bytesDone, startTime, throttle) {
    if (!throttle.shouldReport(done)) return;
    const elapsedSec = Math.max(0.001, (Date.now() - startTime) / 1000);
    const speedKbps = bytesDone / 1024 / elapsedSec;
    this.utils.sendProgressToPopup(
      segmentDownloadPercent(done, total),
      `Downloaded ${done}/${total} segments`,
      `${speedKbps.toFixed(1)} KB/s avg`,
      downloadId
    );
  }

  async downloadAllSegmentsViaProxy(downloadId, segments, audioSegments, fileName, totalDuration, tabId, processingOptions = {}, storedIndexes = new Set()) {
    const totalSegments = segments.length + audioSegments.length;

    // Combine all segments for processing - video segments first, then audio segments
    const allSegments = [
      ...segments.map((seg, idx) => ({ ...seg, index: idx, type: 'video', originalIndex: idx })),
      ...audioSegments.map((seg, idx) => ({ ...seg, index: segments.length + idx, type: 'audio', originalIndex: idx }))
    ];
    // Segments the background pass already stored are not fetched again.
    const pending = allSegments.filter((seg) => !storedIndexes.has(seg.index));

    console.log(`🎓 Starting proxy download of ${pending.length} of ${totalSegments} segments (${storedIndexes.size} already stored)`);

    const startTime = Date.now();
    let bytesDone = 0;
    const throttle = createSegmentProgressThrottle({ total: totalSegments });

    await this.runSegmentPool(pending, {
      fetchSegment: (seg) => this.downloadSegmentWithRetry(seg, tabId, downloadId),
      onSegmentDone: (seg, result) => {
        storedIndexes.add(seg.index);
        bytesDone += result?.size || 0;
        this.reportSegmentProgress(downloadId, storedIndexes.size, totalSegments, bytesDone, startTime, throttle);
      },
    });

    console.log(`✅ All ${totalSegments} segments downloaded successfully via proxy method`);

    // Process segments in offscreen
    this.utils.sendProgressToPopup(85, "Processing segments...", "", downloadId);
    await this.processSegmentsInOffscreen(
      downloadId,
      fileName,
      totalSegments,
      totalDuration,
      segments.length,
      audioSegments.length,
      processingOptions
    );
  }

  // Background fetch helpers (rely on DNR Origin/Referer)
  async backgroundFetchText(url) {
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      cache: 'no-cache'
    });
    if (!resp.ok) {
      throw httpStatusError(resp.status);
    }
    return await resp.text();
  }

  async backgroundFetchArrayBuffer(url, signal = null) {
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      cache: 'no-cache',
      signal: signal || undefined,
    });
    if (!resp.ok) {
      throw httpStatusError(resp.status);
    }
    return await resp.arrayBuffer();
  }

  async downloadSegmentWithRetryBackground(segment, downloadId, attempt = 0, signal = null) {
    const segmentStartTime = Date.now();

    try {
      if (this.utils.getGlobalState().downloadCancelled) {
        throw cancelledError();
      }

      const arrayBuffer = await this.backgroundFetchArrayBuffer(segment.url, signal);

      const segmentKey = `skool_segment_${downloadId}_${segment.index}`;
      await this.utils.set(segmentKey, arrayBuffer);

      const segmentDuration = Date.now() - segmentStartTime;
      if (segment.index % 10 === 0 || attempt > 0) {
        const speedKbps = (arrayBuffer.byteLength / 1024) / (segmentDuration / 1000);
        console.log(`✅ (BG) ${segment.type} seg ${segment.index} (${arrayBuffer.byteLength} bytes, ${speedKbps.toFixed(1)} KB/s)${attempt > 0 ? ` after ${attempt} retries` : ''}`);
      }

      return { success: true, size: arrayBuffer.byteLength, duration: segmentDuration };
    } catch (error) {
      return this.retrySegmentOrFail(error, segment, attempt, signal, (next) =>
        this.downloadSegmentWithRetryBackground(segment, downloadId, next, signal));
    }
  }

  async downloadAllSegmentsInBackground(downloadId, segments, audioSegments, fileName, totalDuration, processingOptions = {}, storedIndexes = new Set()) {
    const totalSegments = segments.length + audioSegments.length;
    const allSegments = [
      ...segments.map((seg, idx) => ({ ...seg, index: idx, type: 'video', originalIndex: idx })),
      ...audioSegments.map((seg, idx) => ({ ...seg, index: segments.length + idx, type: 'audio', originalIndex: idx }))
    ];
    const pending = allSegments.filter((seg) => !storedIndexes.has(seg.index));

    console.log(`🎓 (BG) Starting background download of ${pending.length} of ${totalSegments} segments`);

    const startTime = Date.now();
    let bytesDone = 0;
    const throttle = createSegmentProgressThrottle({ total: totalSegments });

    await this.runSegmentPool(pending, {
      fetchSegment: (seg, signal) => this.downloadSegmentWithRetryBackground(seg, downloadId, 0, signal),
      onSegmentDone: (seg, result) => {
        storedIndexes.add(seg.index);
        bytesDone += result?.size || 0;
        this.reportSegmentProgress(downloadId, storedIndexes.size, totalSegments, bytesDone, startTime, throttle);
      },
    });

    console.log(`✅ (BG) All ${totalSegments} segments downloaded successfully`);
    this.utils.sendProgressToPopup(85, 'Processing segments...', '', downloadId);
    await this.processSegmentsInOffscreen(
      downloadId,
      fileName,
      totalSegments,
      totalDuration,
      segments.length,
      audioSegments.length,
      processingOptions
    );
  }


  async downloadSegmentsViaProxy(m3u8Url, fileName, tabId, downloadId = null) {
    // Use provided download ID or get from current context
    const actualDownloadId = downloadId || this.getCurrentDownloadId();
    console.log(`🎓 Using download ID for proxy download: ${actualDownloadId}`);
    
    try {
      // Fetch M3U8 manifest via content script proxy for proper authentication
      console.log('🎓 Fetching M3U8 manifest via content script proxy...');
      console.log('🔍 M3U8 URL for debugging:', m3u8Url);
      console.log('🔍 URL includes token:', m3u8Url.includes('token='));
      
      this.utils.sendProgressToPopup(0, "Fetching video manifest via proxy...", "", actualDownloadId);
      
      console.log('🔗 Using content script proxy for authenticated request');
      
      const manifestResponse = await this.makeProxiedRequest(tabId, m3u8Url);
      
      if (!manifestResponse.success) {
        throw new Error(`Failed to fetch M3U8 manifest via proxy: ${manifestResponse.status || 'Unknown error'} - ${manifestResponse.error || manifestResponse.statusText}`);
      }
      
      let manifestText;
      if (manifestResponse.dataType === 'arrayBuffer' && manifestResponse.data) {
        try {
          manifestText = new TextDecoder().decode(new Uint8Array(manifestResponse.data));
        } catch (_) {
          manifestText = '';
        }
      } else {
        manifestText = manifestResponse.data;
      }
      console.log('🎓 Manifest fetched successfully, parsing segments...');
      console.log('🔍 First 200 chars of manifest:', manifestText.substring(0, 200));
      
      // Check if manifest is base64 encoded and decode if needed
      if (!manifestText.startsWith('#EXTM3U')) {
        try {
          manifestText = atob(manifestText);
          console.log('🔍 Decoded base64 manifest, first 200 chars:', manifestText.substring(0, 200));
        } catch (e) {
          console.warn('⚠️ Failed to decode manifest as base64, using as-is');
        }
      }
      
      // Parse manifest and get segments
      let segments, totalDuration, audioSegments;
      
      try {
        const result = this.parseM3U8Manifest(manifestText, m3u8Url);
        segments = result.segments;
        totalDuration = result.totalDuration;
        audioSegments = result.audioSegments;
      } catch (error) {
        if (error.message === 'MASTER_PLAYLIST_DETECTED') {
          console.log('🎓 Master playlist detected, fetching best stream manifest...');

          // Extract the best stream URL and audio URL
          const { videoUrl: bestStreamUrl, audioUrl: bestAudioUrl } = this.extractBestStreamFromMaster(manifestText, m3u8Url);
          console.log('🎯 Best stream selection', { bestStreamUrl: String(bestStreamUrl||'').slice(0,120), bestAudioUrl: String(bestAudioUrl||'').slice(0,120) });

          // Fetch the individual video stream manifest
          console.log('🔍 Fetching individual stream manifest:', bestStreamUrl.substring(0, 100) + '...');
          const streamManifestResponse = await this.makeProxiedRequest(tabId, bestStreamUrl);

          if (!streamManifestResponse.success) {
            throw new Error(`Failed to fetch stream manifest: ${streamManifestResponse.status || 'Unknown error'} - ${streamManifestResponse.error}`);
          }
          console.log('🔎 Stream manifest fetched', { length: (streamManifestText||'').length });

          let streamManifestText;
          if (streamManifestResponse.dataType === 'arrayBuffer' && streamManifestResponse.data) {
            try {
              streamManifestText = new TextDecoder().decode(new Uint8Array(streamManifestResponse.data));
            } catch (_) {
              streamManifestText = '';
            }
          } else {
            streamManifestText = streamManifestResponse.data;
          }

          if (!streamManifestText.startsWith('#EXTM3U')) {
            try {
              streamManifestText = atob(streamManifestText);
              console.log('🔍 Decoded base64 stream manifest, first 200 chars:', streamManifestText.substring(0, 200));
            } catch (e) {
              console.warn('⚠️ Failed to decode stream manifest as base64, using as-is');
            }
          }

          // Parse video manifest
          const videoParse = this.parseM3U8Manifest(streamManifestText, bestStreamUrl);
          segments = videoParse.segments;
          totalDuration = videoParse.totalDuration;
          audioSegments = [];

          // Fetch and parse audio manifest if present
          if (bestAudioUrl) {
            const audioResp = await this.makeProxiedRequest(tabId, bestAudioUrl);
            if (!audioResp.success) {
              console.warn('⚠️ Failed to fetch audio manifest via proxy:', audioResp?.error || audioResp?.statusText);
            } else {
              let audioManifestText;
              if (audioResp.dataType === 'arrayBuffer' && audioResp.data) {
                try { audioManifestText = new TextDecoder().decode(new Uint8Array(audioResp.data)); } catch { audioManifestText = ''; }
              } else { audioManifestText = audioResp.data; }
              if (!audioManifestText.startsWith('#EXTM3U')) {
                try { audioManifestText = atob(audioManifestText); } catch { /* ignore */ }
              }
              const audioParse = this.parseM3U8Manifest(audioManifestText, bestAudioUrl, { forceAudio: true });
              audioSegments = audioParse.audioSegments;
            }
          }

          // Processing hints for the offscreen worker
          const processingOptions = {
            manifestContent: streamManifestText,
            streamFormat: /#EXT-X-MAP:/.test(streamManifestText) ? 'fmp4' : 'ts',
            sourceUrl: bestStreamUrl,
          };

          // Start download including audio if present
          await this.downloadAllSegmentsViaProxy(actualDownloadId, segments, audioSegments, fileName, totalDuration, tabId, processingOptions);
          return; // handled
        } else {
          throw error;
        }
      }
      
      const totalSegments = segments.length + audioSegments.length;
      
      console.log(`🎓 Found ${segments.length} video segments and ${audioSegments.length} audio segments`);
      
      if (totalSegments === 0) {
        throw new Error('No segments found in manifest');
      }
      
      this.utils.sendProgressToPopup(0, `Found ${totalSegments} segments, starting download...`, "", actualDownloadId);
      
      // Download all segments with concurrency control via proxy
      await this.downloadAllSegmentsViaProxy(actualDownloadId, segments, audioSegments, fileName, totalDuration, tabId, {
        manifestContent: manifestText,
        streamFormat: /#EXT-X-MAP:/.test(manifestText) ? 'fmp4' : 'ts',
        sourceUrl: m3u8Url,
      });
      
    } catch (error) {
      console.error('❌ Background segment download failed:', error);
      throw error;
    }
  }

  async makeProxiedRequest(tabId, url, options = {}) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, {
        action: "proxyAuthenticatedRequest",
        url: url,
        options: options
      });
      
      return response;
    } catch (error) {
      console.error('🔗 Proxied request error:', error);
      return {
        success: false,
        error: error.message
      };
    }
  }


  extractBestStreamFromMaster(manifestText, baseUrl) {
    console.log('🎓 Extracting best stream from master playlist...');

    const lines = manifestText.split('\n');
    const streams = [];
    const audioGroups = new Map(); // groupId -> [{ uri, isDefault, name, lang }]

    // First, collect audio groups
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-MEDIA:') && line.includes('TYPE=AUDIO')) {
        const gid = (line.match(/GROUP-ID="([^"]+)"/) || [])[1];
        const uri = (line.match(/URI="([^"]+)"/) || [])[1];
        const isDefault = /DEFAULT=YES/.test(line);
        const name = (line.match(/NAME="([^"]+)"/) || [])[1] || null;
        const lang = (line.match(/LANGUAGE="([^"]+)"/) || [])[1] || null;
        if (gid && uri) {
          const abs = uri.startsWith('http') ? uri : new URL(uri, baseUrl).toString();
          const list = audioGroups.get(gid) || [];
          list.push({ uri: abs, isDefault, name, lang });
          audioGroups.set(gid, list);
        }
      }
    }

    // Then, collect video streams with their AUDIO group ref
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        console.log('🔍 Stream info:', line);

        const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/);
        const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1]) : 0;

        const resolutionMatch = line.match(/RESOLUTION=(\d+x\d+)/);
        const resolution = resolutionMatch ? resolutionMatch[1] : null;

        const audioGroupId = (line.match(/AUDIO="([^"]+)"/) || [])[1] || null;

        if (i + 1 < lines.length) {
          const urlLine = lines[i + 1].trim();
          if (urlLine && !urlLine.startsWith('#')) {
            const absoluteStreamUrl = urlLine.startsWith('http')
              ? urlLine
              : new URL(urlLine, baseUrl).toString();

            // Resolve default audio URL for this stream's group
            let audioUrl = null;
            if (audioGroupId && audioGroups.has(audioGroupId)) {
              const groupList = audioGroups.get(audioGroupId);
              const preferred = groupList.find(a => a.isDefault) || groupList[0];
              audioUrl = preferred?.uri || null;
            }

            streams.push({
              url: absoluteStreamUrl,
              bandwidth,
              resolution,
              audioGroupId,
              audioUrl,
            });

            console.log('🔍 Found stream:', { bandwidth, resolution, audioGroupId, hasAudioUrl: !!audioUrl });
          }
        }
      }
    }

    if (streams.length === 0) {
      throw new Error('No streams found in master playlist');
    }

    // Select best stream (highest bandwidth/quality)
    const bestStream = streams.reduce((best, current) =>
      current.bandwidth > best.bandwidth ? current : best
    );

    console.log('🔍 Selected best stream:', {
      bandwidth: bestStream.bandwidth,
      resolution: bestStream.resolution,
      audioGroupId: bestStream.audioGroupId,
      hasAudioUrl: !!bestStream.audioUrl,
    });

    return { videoUrl: bestStream.url, audioUrl: bestStream.audioUrl, audioGroupId: bestStream.audioGroupId };
  }

  parseM3U8Manifest(manifestText, baseUrl, options = {}) {
    console.log('🎓 Parsing M3U8 with token-authenticated segments...');
    console.log('🔍 Manifest:', manifestText.split('\n').length, 'lines (content not logged)');
    
    // Extract token from manifest URL to apply to segments
    const tokenMatch = baseUrl.match(/[?&]token=([^&]+)/);
    const token = tokenMatch ? tokenMatch[1] : null;
    console.log('🔍 Extracted token from manifest URL:', token ? 'Present' : 'Missing');
    
    const lines = manifestText.split('\n');
    const segments = [];
    const audioSegments = [];
    let totalDuration = 0;
    let currentDuration = 0;
    const forceAudio = !!options.forceAudio;
    let initSegmentUrl = null;
    
    // Check if this is a master playlist with multiple streams
    const isMasterPlaylist = manifestText.includes('#EXT-X-STREAM-INF');
    console.log('🔍 Is master playlist (contains multiple streams):', isMasterPlaylist ? 'YES' : 'NO');
    
    if (isMasterPlaylist) {
      console.log('🔍 Found master playlist - need to fetch individual stream manifest');
      throw new Error('MASTER_PLAYLIST_DETECTED');
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      // Capture init segment for fMP4 streams
      if (line.startsWith('#EXT-X-MAP:')) {
        const uriMatch = line.match(/URI="([^"]+)"/);
        if (uriMatch && uriMatch[1]) {
          const mapUri = uriMatch[1];
          initSegmentUrl = mapUri.startsWith('http') ? mapUri : new URL(mapUri, baseUrl).toString();
        }
        continue;
      }
      
      // Extract duration from EXTINF
      if (line.startsWith('#EXTINF:')) {
        const durationMatch = line.match(/#EXTINF:([0-9.]+)/);
        if (durationMatch) {
          currentDuration = parseFloat(durationMatch[1]);
        }
      }
      
      // Process segment URLs
      if (line && !line.startsWith('#')) {
        // Check if original URL already has authentication parameters
        const hasAuth = line.includes('cdn=') || line.includes('signature=') || line.includes('expires=');
        
        // Each segment URL inherits authentication from the manifest URL
        let segmentUrl;
        if (line.startsWith('http')) {
          segmentUrl = line;
        } else {
          segmentUrl = new URL(line, baseUrl).toString();
        }
        
        
        // Only append token if the URL doesn't already have authentication
        if (token && !segmentUrl.includes('token=') && !hasAuth) {
          const separator = segmentUrl.includes('?') ? '&' : '?';
          // Extract video ID from baseUrl for CMCD parameter
          const videoIdMatch = baseUrl.match(/\/([^\/]+)\.m3u8/);
          const videoId = videoIdMatch ? videoIdMatch[1] : 'unknown';
          const sessionId = Date.now().toString(16) + '-' + Math.random().toString(16).slice(2, 8);
          const cmcd = `cid%3D%22${videoId}%22%2Csid%3D%22${sessionId}%22`;
          
          segmentUrl = `${segmentUrl}${separator}token=${token}&CMCD=${cmcd}`;
        } else if (hasAuth) {
          }
        
        const segment = {
          url: segmentUrl,
          duration: currentDuration || 10,
        };

        if (forceAudio) {
          audioSegments.push(segment);
        } else {
          segments.push(segment);
        }
        
        totalDuration += currentDuration || 10;
        currentDuration = 0;
      }
    }

    // If we have an init segment URL, prepend it to the appropriate list
    if (initSegmentUrl) {
      const initSeg = { url: initSegmentUrl, duration: 0, isInit: true };
      if (forceAudio) {
        audioSegments.unshift(initSeg);
      } else {
        segments.unshift(initSeg);
      }
    }

    console.log(`🎓 Parsed ${segments.length} video segments and ${audioSegments.length} audio segments (total duration: ${totalDuration}s)`);

    return { 
      segments, 
      totalDuration,
      audioSegments
    };
  }

  async processSegmentsInOffscreen(downloadId, fileName, totalSegments, totalDuration, videoCount, audioCount, options = {}) {
    console.log(`🎓 Starting offscreen processing for: ${fileName}`);

    try {
      const segmentsKey = `skool_segment_${downloadId}`;

      // Queue the processing task to run sequentially (like Vimeo/Loom)
      await this.utils.queueOffscreenProcessing(async () => {
        const separateAv = audioCount > 0;
        const message = separateAv
          ? {
              type: 'MERGE_SEPARATE_AV_FASTSTREAM',
              requestId: downloadId,
              segmentsKey: segmentsKey,
              fileName: fileName,
              totalSegments: totalSegments,
              videoCount: videoCount,
              audioCount: audioCount,
              totalDuration: totalDuration,
              isDashStream: false,
              streamFormat: options.streamFormat || 'ts',
              sourceUrl: options.sourceUrl || null,
              manifestContent: options.manifestContent || null,
            }
          : {
              type: 'MERGE_SEGMENTS_FASTSTREAM',
              requestId: downloadId,
              segmentsKey: segmentsKey,
              fileName: fileName,
              totalSegments: totalSegments,
              totalDuration: totalDuration,
              streamFormat: options.streamFormat || 'ts',
              sourceUrl: options.sourceUrl || null,
              manifestContent: options.manifestContent || null,
            };
        if (separateAv) {
          console.log(`🎓 🎵 Using separate A/V processing: ${videoCount} video + ${audioCount} audio segments`);
        } else {
          console.log(`🎓 📹 Using single-stream processing: ${videoCount} video segments`);
        }

        // No fixed timer: the offscreen heartbeats while it muxes, and the wait ends only on its result.
        let lastPercent = processingBandPercent(0);
        const response = await waitForOffscreenResponse({
          requestId: downloadId,
          send: () => sendToOffscreen(message),
          onProgress: (progress) => {
            if (typeof progress.percent === 'number') lastPercent = processingBandPercent(progress.percent);
            this.utils.sendProgressToPopup(lastPercent, progress.stage || 'Processing segments...', '', downloadId);
          },
        });

        if (response && response.success) {
          console.log(separateAv ? '✅ Offscreen A/V processing completed' : '✅ Offscreen segments processing completed');

          // Send final 100% progress update
          this.utils.sendProgressToPopup(100, "Download complete! Check your downloads folder.", "", downloadId);

          // Send completion notification to properly update UI and decrement active downloads
          chrome.runtime.sendMessage({
            type: "DOWNLOAD_COMPLETE_NOTIFICATION",
            fileName: fileName,
          });
        } else {
          throw new Error(separateAv ? "Offscreen A/V processing failed" : "Offscreen segments processing failed");
        }
      }); // End of queueOffscreenProcessing

      console.log('🎓 Offscreen processing completed');

    } catch (error) {
      console.error('❌ Failed to start offscreen processing:', error);
      this.utils.sendDownloadError(`Processing failed: ${error.message}`);
      error.offscreenProcessing = true; // reported already; the caller must not re-run processing
      throw error;
    }
  }

  async storeSegment(request, sender, sendResponse) {
    try {
      const {
        segmentKey,
        segmentData,
        downloadId,
        segmentIndex,
        totalSegments,
      } = request;

      // Import IndexedDB utilities
      const DB_NAME = "LoomDownloaderDB";
      const STORE_NAME = "fileStore";
      const DB_VERSION = 1;

      const openDB = () => {
        return new Promise((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME);
            }
          };
          request.onsuccess = (event) => resolve(event.target.result);
          request.onerror = (event) => reject(event.target.error);
        });
      };

      const db = await openDB();
      await new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);

        let segmentUint8Array;
        if (segmentData instanceof Uint8Array) {
          segmentUint8Array = segmentData;
          request.segmentData = null;
        } else if (segmentData instanceof ArrayBuffer) {
          segmentUint8Array = new Uint8Array(segmentData);
          request.segmentData = null;
        } else if (Array.isArray(segmentData)) {
          segmentUint8Array = new Uint8Array(segmentData);
          segmentData.length = 0;
          request.segmentData = null;
        } else if (typeof segmentData === "object" && segmentData !== null) {
          const values = Object.values(segmentData);
          segmentUint8Array = new Uint8Array(values);
          Object.keys(segmentData).forEach((key) => delete segmentData[key]);
          request.segmentData = null;
        } else {
          throw new Error(`Invalid segment data type: ${typeof segmentData}`);
        }

        const putRequest = store.put(segmentUint8Array, segmentKey);

        transaction.oncomplete = () => resolve();
        transaction.onerror = (event) => reject(event.target.error);
        putRequest.onerror = (event) => reject(event.target.error);
      });

      // Force garbage collection every 25 segments
      if (segmentIndex % 25 === 0 && typeof globalThis.gc === "function") {
        globalThis.gc();
      }

      // Log progress every 50 segments
      if (segmentIndex % 50 === 0 && segmentIndex > 0) {
        console.log(
          `✅ Stored ${
            segmentIndex + 1
          }/${totalSegments} segments in extension IndexedDB`
        );
      }

      if (sendResponse) {
        sendResponse({ success: true });
      }
    } catch (error) {
      console.error(
        `❌ Failed to store segment ${request.segmentIndex}:`,
        error
      );
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  handleProgress(request, sender, sendResponse) {
    this.utils.sendProgressToPopup(request.progress * 0.8, request.status, "", request.downloadId || this.getCurrentDownloadId());
    if (sendResponse) {
      sendResponse({ success: true });
    }
  }

  async handleReadyForProcessing(request, sender, sendResponse) {
    try {
      console.log(
        "🎓 All segments in IndexedDB. Starting merge process in offscreen document."
      );
      console.log(`🎓 📊 BACKGROUND RECEIVED: totalDuration = ${request.totalDuration ? request.totalDuration.toFixed(2) + 's' : 'undefined/null'}`);
      this.utils.sendProgressToPopup(
        80,
        "Segments downloaded. Verifying segments..."
      );

      const segmentsKey = `skool_segment_${request.downloadId}`;
      console.log(
        `✅ Content script verified all ${request.totalSegments} segments. Proceeding with merge...`
      );
      this.utils.sendProgressToPopup(85, "Starting merge process...", "", request.downloadId || this.getCurrentDownloadId());

      await this.utils.safeCreateOffscreenDocument();

      console.log(`🎓 📊 SENDING TO OFFSCREEN: totalDuration = ${request.totalDuration ? request.totalDuration.toFixed(2) + 's' : 'undefined/null'}`);
      
      // Check if we have separate audio/video tracks
      if (request.hasAudio && request.videoSegments && request.audioSegments) {
        console.log(`🎓 🎵 Using separate A/V processing: ${request.videoSegments} video + ${request.audioSegments} audio segments`);
        chrome.runtime.sendMessage({
          type: "MERGE_SEPARATE_AV_FASTSTREAM",
          requestId: request.downloadId,
          segmentsKey: segmentsKey,
          fileName: request.fileName,
          totalSegments: request.totalSegments,
          videoCount: request.videoSegments,
          audioCount: request.audioSegments,
          totalDuration: request.totalDuration,
          isDashStream: false, // Skool uses HLS, not DASH
          streamFormat: 'hls',
        });
      } else {
        // Legacy single-stream processing
        chrome.runtime.sendMessage({
          type: "MERGE_SEGMENTS_FASTSTREAM",
          requestId: request.downloadId,
          segmentsKey: segmentsKey,
          fileName: request.fileName,
          totalSegments: request.totalSegments,
          totalDuration: request.totalDuration,
        });
      }

      if (sendResponse) {
        sendResponse({ success: true });
      }
    } catch (error) {
      console.error("❌ Failed to start offscreen processing:", error);
      this.utils.sendDownloadError(`Merge failed: ${error.message}`);
      const globalState = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: Math.max(0, globalState.activeDownloads - 1),
      });
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  handleDownloadFailed(request, sender, sendResponse) {
    console.error(
      "❌ Content script reported a download failure:",
      request.error
    );
    this.utils.sendDownloadError(request.error);
    const globalState = this.utils.getGlobalState();
    this.utils.setGlobalState({
      activeDownloads: Math.max(0, globalState.activeDownloads - 1),
    });
    if (sendResponse) {
      sendResponse({ success: true });
    }
  }

  async initStreamingDownload(request, sender, sendResponse) {
    try {
      console.log(
        `🎓 Background Script: 🌊 INIT STREAMING DOWNLOAD for ${request.fileName}`
      );

      const {
        sessionId,
        fileName,
        totalSegments,
        manifestContent,
        renditionContent,
      } = request;

      const sessionData = {
        sessionId,
        fileName,
        totalSegments,
        manifestContent,
        renditionContent,
        receivedSegments: 0,
        segments: {},
        startTime: Date.now(),
        status: "receiving",
      };

      await this.utils.set(`skool_stream_${sessionId}`, sessionData);

      console.log(
        `🎓 Background Script: ✅ Streaming session initialized: ${sessionId}`
      );
      if (sendResponse) {
        sendResponse({ success: true, sessionId });
      }
    } catch (error) {
      console.error("❌ Error initializing streaming download:", error);
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  async streamSegmentBatch(request, sender, sendResponse) {
    try {
      const { sessionId, batchNumber, batchData, isLastBatch } = request;

      console.log(
        `🎓 Background Script: 📦 Receiving batch ${batchNumber} with ${batchData.length} segments (last: ${isLastBatch})`
      );

      const sessionKey = `skool_stream_${sessionId}`;
      const sessionData = await this.utils.get(sessionKey);

      if (!sessionData) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      batchData.forEach((segment, index) => {
        const segmentIndex = (batchNumber - 1) * 10 + index;
        sessionData.segments[segmentIndex] = segment;
      });

      sessionData.receivedSegments += batchData.length;

      const progress =
        (sessionData.receivedSegments / sessionData.totalSegments) * 100;
      this.utils.sendProgressToPopup(
        progress,
        `Streaming: ${sessionData.receivedSegments}/${sessionData.totalSegments} segments`,
        "",
        `skool_stream_${sessionId}` // Use unique downloadId for streaming
      );

      await this.utils.set(sessionKey, sessionData);

      console.log(
        `🎓 Background Script: ✅ Batch ${batchNumber} stored. Progress: ${sessionData.receivedSegments}/${sessionData.totalSegments}`
      );

      if (sendResponse) {
        sendResponse({
          success: true,
          receivedSegments: sessionData.receivedSegments,
        });
      }
    } catch (error) {
      console.error("❌ Error processing segment batch:", error);
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  async finalizeStreamingDownload(request, sender, sendResponse) {
    try {
      const { sessionId } = request;

      console.log(
        `🎓 Background Script: 🏁 FINALIZING STREAMING DOWNLOAD for session ${sessionId}`
      );

      const sessionKey = `skool_stream_${sessionId}`;
      const sessionData = await this.utils.get(sessionKey);

      if (!sessionData) {
        throw new Error(`Session not found: ${sessionId}`);
      }

      if (sessionData.receivedSegments !== sessionData.totalSegments) {
        throw new Error(
          `Missing segments: received ${sessionData.receivedSegments}, expected ${sessionData.totalSegments}`
        );
      }

      console.log(
        `🎓 Background Script: 📦 Assembling ${sessionData.receivedSegments} segments into ${sessionData.fileName}`
      );

      const segmentsArray = [];
      for (let i = 0; i < sessionData.totalSegments; i++) {
        if (!sessionData.segments[i]) {
          throw new Error(`Missing segment at index ${i}`);
        }
        segmentsArray.push(sessionData.segments[i]);
      }

      const globalState = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: globalState.activeDownloads + 1,
      });

      await this.utils.safeCreateOffscreenDocument();

      await this.assembleAndSaveSkoolVideo(
        segmentsArray,
        sessionData.fileName,
        sessionData.manifestContent,
        sessionData.renditionContent
      );

      await this.utils.remove(sessionKey);

      console.log(
        `🎓 Background Script: ✅ Streaming download completed: ${sessionData.fileName}`
      );
      // Don't send download complete here - let the actual Chrome download completion handle it
      console.log(
        "📥 Skool streaming processing completed, awaiting Chrome download completion"
      );

      if (sendResponse) {
        sendResponse({ success: true });
      }
    } catch (error) {
      console.error("❌ Error finalizing streaming download:", error);
      this.utils.sendDownloadError(
        `Streaming download failed: ${error.message}`
      );
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    } finally {
      const globalState = this.utils.getGlobalState();
      if (globalState.activeDownloads > 0) {
        this.utils.setGlobalState({
          activeDownloads: globalState.activeDownloads - 1,
        });
      }
      // Don't close offscreen here - let the Chrome download completion handle it
      console.log(
        `📊 Skool handler finished, activeDownloads: ${globalState.activeDownloads}, keeping offscreen open for Chrome download`
      );
    }
  }

  async abortStreamingDownload(request, sender, sendResponse) {
    try {
      const { sessionId } = request;

      console.log(
        `🎓 Background Script: ❌ ABORTING STREAMING DOWNLOAD for session ${sessionId}`
      );

      const sessionKey = `skool_stream_${sessionId}`;
      await this.utils.remove(sessionKey);

      console.log(
        `🎓 Background Script: ✅ Streaming download session aborted and cleaned up: ${sessionId}`
      );

      if (sendResponse) {
        sendResponse({ success: true });
      }
    } catch (error) {
      console.error("❌ Error aborting streaming download:", error);
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  async assembleAndSaveSkoolVideo(segments, fileName) {
    try {
      console.log('🧩 assembleAndSaveSkoolVideo:start', { segs: segments?.length ?? 0, fileName });
      logMemory('assemble:start');
      segments.sort((a, b) => a.index - b.index);

      const totalSize = segments.reduce(
        (sum, segment) => sum + segment.size,
        0
      );
      console.log(
        `🎓 Assembling ${segments.length} segments, total size: ${totalSize} bytes`
      );

      segments.forEach((segment, idx) => {
        console.log(
          `🎓 Segment ${idx + 1}: index=${segment.index}, size=${
            segment.size
          } bytes`
        );
      });

      const videoData = new Uint8Array(totalSize);
      logMemory('assemble:after-alloc');
      let offset = 0;

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const segmentData = new Uint8Array(segment.data);
        videoData.set(segmentData, offset);
        offset += segment.size;

        console.log(
          `🎓 Assembled segment ${i + 1}/${
            segments.length
          }, offset: ${offset}, total progress: ${offset}/${totalSize} bytes`
        );

        const progress = Math.round(80 + (i / segments.length) * 15);
        this.utils.sendProgressToPopup(
          progress,
          `Assembling segment ${i + 1}/${segments.length}...`
        );
      }

      console.log(
        `🎓 Video assembly complete, final size: ${videoData.byteLength} bytes`
      );

      const videoBlob = new Blob([videoData], { type: "video/mp4" });
      console.log(`🎓 Created video blob, size: ${videoBlob.size} bytes`);
      logMemory('assemble:after-blob');

      this.utils.sendProgressToPopup(95, "Converting to download format...", "", this.getCurrentDownloadId());

      const arrayBuffer = await videoBlob.arrayBuffer();
      logMemory('assemble:after-arrayBuffer');
      const uint8Array = new Uint8Array(arrayBuffer);

      console.log(
        `🎓 Converting ${uint8Array.length} bytes to base64 data URL...`
      );

      let base64String = "";
      const chunkSize = 8192;

      for (let i = 0; i < uint8Array.length; i += chunkSize) {
        const chunk = uint8Array.slice(i, i + chunkSize);
        base64String += btoa(String.fromCharCode.apply(null, chunk));

        if (i % (chunkSize * 10) === 0) {
          const progress = Math.round((i / uint8Array.length) * 100);
          console.log(
            `🎓 Base64 conversion progress: ${progress}% (${i}/${uint8Array.length} bytes)`
          );
          this.utils.sendProgressToPopup(
            95 + progress * 0.03,
            `Converting to download format... ${progress}%`
          );
        }
      }

      const dataUrl = `data:video/mp4;base64,${base64String}`;
      console.log(`🎓 Data URL created successfully`);

      this.utils.sendProgressToPopup(98, "Saving video file...", "", this.getCurrentDownloadId());

      try {
        const downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename: fileName,
          saveAs: true,
        });

        console.log(`🎓 Video download initiated with ID: ${downloadId} for file: ${fileName}`);
        
        // Link the Chrome file to this download so completion (and the trial hold) is tracked. A
        // runtime.sendMessage from the worker never reaches the worker's own listener.
        this.utils.addActiveDownloadId?.(downloadId, actualDownloadId);
        
        console.log(`🎓 Download ${downloadId} registered for completion tracking`);
        
        // Send final progress update - download is now complete and handed off to browser
        this.utils.sendProgressToPopup(100, "Download complete! Check your downloads folder.", "", downloadId);
        
        // Send completion notification to properly update UI and decrement active downloads
        chrome.runtime.sendMessage({
          type: "DOWNLOAD_COMPLETE_NOTIFICATION",
          fileName: fileName,
        });
      } catch (downloadError) {
        console.error(`🎓 Download failed:`, downloadError);
        throw new Error(
          `Download failed: ${downloadError.message} (size: ${uint8Array.length} bytes, dataURL: ${dataUrl.length} chars)`
        );
      }

      console.log(`🎓 Video saved as: ${fileName}`);
    } catch (error) {
      console.error("🎓 Failed to assemble video:", error?.stack || error);
      throw new Error(`Failed to assemble video: ${error.message}`);
    }
  }

  async downloadDASH(request, sender, sendResponse) {
    try {
      const { dashUrl, fileName, isEmbedSplit, downloadId } = request;
      console.log(`🎓 Starting DASH download for: ${fileName}`);
      console.log(`📄 DASH URL: ${dashUrl}`);

      this.utils.sendProgressToPopup(0, "Fetching DASH manifest...", "", downloadId);

      const manifestResponse = await fetch(dashUrl);
      if (!manifestResponse.ok) {
        throw new Error(
          `Failed to fetch DASH manifest: ${manifestResponse.status}`
        );
      }

      const manifestText = await manifestResponse.text();
      console.log(`📄 DASH Manifest length: ${manifestText.length} characters`);

      this.utils.sendProgressToPopup(5, "Parsing DASH manifest...", "", downloadId);

      const adaptationSets = this.parseXML(manifestText);
      console.log(`🎬 Found ${adaptationSets.length} adaptation sets`);

      if (!adaptationSets.length) {
        throw new Error("No adaptation sets found in DASH manifest");
      }

      const dashUrl_obj = new URL(dashUrl);
      const baseUrl = `${dashUrl_obj.protocol}//${
        dashUrl_obj.host
      }${dashUrl_obj.pathname.substring(
        0,
        dashUrl_obj.pathname.lastIndexOf("/") + 1
      )}`;
      const query = dashUrl_obj.search;

      console.log(`🌐 Base URL: ${baseUrl}`);
      console.log(`🔍 Query: ${query}`);

      let audioSegments = [];
      let videoSegments = [];

      this.utils.sendProgressToPopup(0, "Extracting segments...", "", downloadId);

      for (const adaptationSet of adaptationSets) {
        console.log(
          `🎭 Processing ${adaptationSet.contentType} adaptation set with ${adaptationSet.representations.length} representations`
        );

        const bestRepresentation = adaptationSet.representations.reduce(
          (best, current) =>
            current.bandwidth > best.bandwidth ? current : best
        );

        console.log(
          `👑 Selected best ${adaptationSet.contentType} representation: ${bestRepresentation.bandwidth} bps`
        );

        const segments = this.extractSegments(
          bestRepresentation,
          baseUrl,
          query
        );
        console.log(
          `📦 Extracted ${segments.length} ${adaptationSet.contentType} segments`
        );

        if (adaptationSet.contentType === "audio") {
          audioSegments = segments;
        } else if (adaptationSet.contentType === "video") {
          videoSegments = segments;
        }
      }

      console.log(`🎵 Audio segments: ${audioSegments.length}`);
      console.log(`🎬 Video segments: ${videoSegments.length}`);

      if (audioSegments.length === 0 && videoSegments.length === 0) {
        throw new Error("No segments found in DASH manifest");
      }

      this.utils.sendProgressToPopup(15, "Starting segment downloads...", "", downloadId);

      await this.downloadDASHSegments(
        audioSegments,
        videoSegments,
        fileName,
        isEmbedSplit,
        downloadId
      );

      if (sendResponse) {
        sendResponse({ success: true });
      }
    } catch (error) {
      console.error("❌ DASH download failed:", error);
      this.utils.sendDownloadError(`DASH Download Failed: ${error.message}`);
      const globalState = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: Math.max(0, globalState.activeDownloads - 1),
      });
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  parseXML(xmlString) {
    const adaptationSetRegex =
      /<AdaptationSet[^>]*?contentType="(audio|video)"[^>]*?>(.*?)<\/AdaptationSet>/gs;
    const matches = [...xmlString.matchAll(adaptationSetRegex)];

    const adaptationSets = matches.map((match) => {
      const contentType = match[1];
      const content = match[2];

      const representationRegex =
        /<Representation[^>]*?bandwidth="(\d+)"[^>]*?>(.*?)<\/Representation>/gs;
      const representationMatches = [...content.matchAll(representationRegex)];

      const representations = representationMatches.map((repMatch) => ({
        bandwidth: parseInt(repMatch[1], 10),
        innerHTML: repMatch[2],
      }));

      return {
        contentType,
        representations,
      };
    });

    console.log(`📋 Parsed ${adaptationSets.length} adaptation sets:`);
    adaptationSets.forEach((as, i) => {
      console.log(
        `   ${i + 1}. ${as.contentType}: ${
          as.representations.length
        } representations`
      );
      as.representations.forEach((rep, j) => {
        console.log(`      ${j + 1}. Bandwidth: ${rep.bandwidth}`);
      });
    });

    return adaptationSets;
  }

  extractSegments(representation, baseUrl, query) {
    const segments = [];

    const segmentTemplateRegex =
      /<SegmentTemplate[^>]*initialization="([^"]+)"[^>]*media="([^"]+)"(?:[^>]*startNumber="(\d+)")?/;
    const templateMatch = segmentTemplateRegex.exec(representation.innerHTML);

    if (templateMatch) {
      const initialization = templateMatch[1];
      const media = templateMatch[2];
      const startNumber = templateMatch[3] ? parseInt(templateMatch[3], 10) : 1;

      console.log(
        `🔧 Template - Init: ${initialization}, Media: ${media}, Start: ${startNumber}`
      );

      const initUrl = new URL(initialization, baseUrl);
      initUrl.search = query;
      segments.push({ uri: initUrl.href });
      console.log(`🚀 Init segment: ${initUrl.href}`);

      const segmentTimelineRegex =
        /<SegmentTimeline[^>]*>(.*?)<\/SegmentTimeline>/s;
      const timelineMatch =
        representation.innerHTML.match(segmentTimelineRegex);

      if (timelineMatch) {
        const timelineContent = timelineMatch[1];
        const sTagRegex = /<S\s*([^>]*)\/>/g;
        const sTagMatches = [...timelineContent.matchAll(sTagRegex)];

        console.log(`⏰ Found ${sTagMatches.length} timeline entries`);

        let segmentIndex = startNumber;
        for (const sMatch of sTagMatches) {
          const attrs = sMatch[1] || "";
          const rMatch = attrs.match(/r="(\d+)"/);
          const repeatCount = rMatch ? parseInt(rMatch[1], 10) : 0;

          let segmentUrl = new URL(
            media.replace(/\$Number\$/, segmentIndex),
            baseUrl
          );
          segmentUrl.search = query;
          segments.push({ uri: segmentUrl.href });
          segmentIndex++;

          for (let i = 0; i < repeatCount; i++) {
            segmentUrl = new URL(
              media.replace(/\$Number\$/, segmentIndex),
              baseUrl
            );
            segmentUrl.search = query;
            segments.push({ uri: segmentUrl.href });
            segmentIndex++;
          }
        }
      }
    } else {
      console.log("📦 Using SegmentURL fallback");
      const segmentRegex = /<SegmentURL[^>]*media="([^"]+)"/g;
      let match;
      while ((match = segmentRegex.exec(representation.innerHTML)) !== null) {
        const segmentUrl = new URL(match[1], baseUrl);
        segmentUrl.search = query;
        segments.push({ uri: segmentUrl.href });
      }
    }

    console.log(`📦 Extracted ${segments.length} segments`);
    return segments;
  }

  async downloadDASHSegments(
    audioSegments,
    videoSegments,
    fileName,
    isEmbedSplit = false,
    downloadId
  ) {
    console.log(
      `🔽 Downloading DASH segments using FastStream approach - Audio: ${audioSegments.length}, Video: ${videoSegments.length}`
    );

    const globalState = this.utils.getGlobalState();
    this.utils.setGlobalState({
      // Don't reset downloadCancelled flag here - let cancellation system manage it
      activeDownloads: globalState.activeDownloads + 1,
    });

    try {
      // Combine all segments for download
      const allSegments = [];

      // Add audio segments with type identifier
      audioSegments.forEach((segment, index) => {
        allSegments.push({
          ...segment,
          segmentType: "audio",
          segmentIndex: index,
        });
      });

      // Add video segments with type identifier
      videoSegments.forEach((segment, index) => {
        allSegments.push({
          ...segment,
          segmentType: "video",
          segmentIndex: index,
        });
      });

      console.log(`📦 Total segments to download: ${allSegments.length}`);

      if (allSegments.length === 0) {
        throw new Error("No segments to download");
      }

      this.utils.sendProgressToPopup(75, "Preparing segment processor...", "", downloadId);
      await this.utils.safeCreateOffscreenDocument();

      const requestId = this.utils.uuidv4();
      const segmentsKey = `skool_dash_segments_${requestId}`;

      // Download segments in batches and store in IndexedDB
      await this.downloadSegmentBatches(allSegments, segmentsKey, downloadId);

      const currentGlobalState = this.utils.getGlobalState();
      if (currentGlobalState.downloadCancelled) {
        console.log("⏹️ Download cancelled, aborting processing");
        return;
      }

      this.utils.sendProgressToPopup(85, "Processing DASH segments...", "", downloadId);

      // Send to offscreen for processing
      const response = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          chrome.runtime.onMessage.removeListener(responseListener);
          reject(new Error("Offscreen processing timeout"));
        }, 300000);

        const responseListener = (message) => {
          if (
            message.type === "MERGE_SEGMENTS_RESPONSE" &&
            message.requestId === requestId
          ) {
            clearTimeout(timeout);
            chrome.runtime.onMessage.removeListener(responseListener);
            if (message.success) {
              resolve(message);
            } else {
              reject(
                new Error(
                  message.error?.message || "Offscreen processing failed"
                )
              );
            }
          }
        };

        chrome.runtime.onMessage.addListener(responseListener);

        chrome.runtime.sendMessage({
          type: "MERGE_SEGMENTS_FASTSTREAM",
          requestId,
          segmentsKey,
          fileName,
          totalSegments: allSegments.length,
          segmentTypes: {
            audioCount: audioSegments.length,
            videoCount: videoSegments.length,
          },
          isDashStream: true,
          isEmbedSplit,
        });
      });

      if (response && response.success) {
        console.log("✅ Offscreen DASH processing completed");
        
        // Send final 100% progress update  
        this.utils.sendProgressToPopup(100, "Download complete! Check your downloads folder.", "", downloadId);
        
        // Send completion notification to properly update UI and decrement active downloads
        chrome.runtime.sendMessage({
          type: "DOWNLOAD_COMPLETE_NOTIFICATION",
          fileName: fileName,
        });
        
        // Don't send download complete here - let the actual Chrome download completion handle it
        console.log(
          "📥 Skool DASH processing completed, awaiting Chrome download completion"
        );
      } else {
        throw new Error("Offscreen DASH processing failed");
      }
    } catch (error) {
      console.error("❌ DASH segments download failed:", error);
      this.utils.sendDownloadError(`DASH Download Failed: ${error.message}`);
      throw error;
    } finally {
      const currentGlobalState = this.utils.getGlobalState();
      this.utils.setGlobalState({
        activeDownloads: Math.max(0, currentGlobalState.activeDownloads - 1),
      });
      // Don't close offscreen here - let the Chrome download completion handle it
      console.log(
        `📊 Skool DASH handler finished, activeDownloads: ${currentGlobalState.activeDownloads}, keeping offscreen open for Chrome download`
      );
    }
  }

  async downloadSegmentBatches(segments, segmentsKey, downloadId) {
    const batchSize = 25; // Increased from 10 to 25 for better DASH performance 
    let completedSegments = 0;

    for (let i = 0; i < segments.length; i += batchSize) {
      logMemory(`segmentBatches:batch-start:${Math.floor(i / batchSize) + 1}`);
      const currentGlobalState = this.utils.getGlobalState();
      if (currentGlobalState.downloadCancelled) {
        console.log("⏹️ Segment download cancelled by user");
        return;
      }

      const batch = segments.slice(i, i + batchSize);
      const batchNumber = Math.floor(i / batchSize) + 1;
      const totalBatches = Math.ceil(segments.length / batchSize);
      
      console.log(
        `📦 Downloading concurrent DASH batch ${batchNumber}/${totalBatches} (${batch.length} segments)`
      );

      const batchStartTime = Date.now();
      const batchPromises = batch.map(async (segment, batchIndex) => {
        const segmentNumber = i + batchIndex;
        const segmentStartTime = Date.now();

        try {
          const response = await fetch(segment.uri);
          if (!response.ok) {
            throw new Error(
              `Segment ${segmentNumber + 1} download failed: ${response.status}`
            );
          }

          const arrayBuffer = await response.arrayBuffer();
          const segmentDuration = Date.now() - segmentStartTime;
          const speedKbps = (arrayBuffer.byteLength / 1024) / (segmentDuration / 1000);
          
          console.log(
            `✅ ${segment.segmentType} segment ${segmentNumber + 1}/${
              segments.length
            } downloaded (${arrayBuffer.byteLength} bytes, ${speedKbps.toFixed(1)} KB/s)`
          );

          // Inspect container signature to mark init segments and mime types
          const header = new Uint8Array(arrayBuffer.slice(0, Math.min(4096, arrayBuffer.byteLength)));
          const asciiWindow = (() => {
            try { return Array.from(header).map(b => (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.').join(''); } catch (_) { return ''; }
          })();
          const containsAscii = (s) => asciiWindow.indexOf(s) !== -1;
          const hasFtyp = containsAscii('ftyp');
          const hasMoov = containsAscii('moov');
          const hasMoof = containsAscii('moof');
          const isEbml = header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
          const detectedContainer = isEbml ? 'webm' : (hasFtyp || hasMoov || hasMoof ? 'mp4' : 'unknown');
          const isInitSegment = detectedContainer === 'mp4' ? (hasFtyp || hasMoov) : (detectedContainer === 'webm' ? true : false);
          const mimeType = `${segment.segmentType}/${detectedContainer === 'webm' ? 'webm' : 'mp4'}`;

          // Store in IndexedDB with enriched segment metadata
          const segmentKey = `${segmentsKey}_${segmentNumber}`;
          await this.utils.set(segmentKey, {
            data: arrayBuffer,
            segmentType: segment.segmentType,
            segmentIndex: segment.segmentIndex,
            globalIndex: segmentNumber,
            isInitSegment,
            mimeType,
          });

          return { success: true, size: arrayBuffer.byteLength, duration: segmentDuration };
        } catch (error) {
          console.error(`❌ Segment ${segmentNumber + 1} failed:`, error);
          throw error;
        }
      });

      const batchResults = await Promise.all(batchPromises);
      logMemory(`segmentBatches:batch-end:${batchNumber}`);
      const batchDuration = Date.now() - batchStartTime;
      
      // Calculate DASH batch performance metrics
      const batchSize_bytes = batchResults.reduce((sum, result) => sum + (result.size || 0), 0);
      const avgSpeedKbps = (batchSize_bytes / 1024) / (batchDuration / 1000);

      completedSegments += batch.length;
      const progress = (completedSegments / segments.length) * 75;
      this.utils.sendProgressToPopup(
        Math.min(progress, 80),
        `Downloaded ${completedSegments}/${segments.length} DASH segments (${avgSpeedKbps.toFixed(1)} KB/s avg)`,
        `${avgSpeedKbps.toFixed(1)} KB/s avg`,
        downloadId
      );
      
      console.log(`📦 DASH batch ${batchNumber} completed: ${batch.length} segments, ${(batchSize_bytes/1024/1024).toFixed(2)} MB, avg ${avgSpeedKbps.toFixed(1)} KB/s`);

      // Garbage collection
      if (i % (batchSize * 4) === 0 && typeof globalThis.gc === "function") {
        console.log("🗑️ Running garbage collection");
        globalThis.gc();
      }
    }

    console.log(
      `✅ All ${segments.length} DASH segments downloaded and stored`
    );
  }

  async mergeAudioVideo(audioData, videoData, fileName, isEmbedSplit, downloadId) {
    try {
      if (audioData.length === 0 && videoData.length === 0) {
        throw new Error("No data to merge");
      }

      if (audioData.length === 0) {
        console.log("📹 Video-only DASH stream");
        const videoBlob = this.concatenateSegments(videoData);
        await this.saveBlob(videoBlob, fileName, downloadId);
        return;
      }

      if (videoData.length === 0) {
        console.log("🎵 Audio-only DASH stream");
        const audioBlob = this.concatenateSegments(audioData);
        const audioFileName = fileName.replace(".mp4", ".m4a");
        await this.saveBlob(audioBlob, audioFileName, downloadId);
        return;
      }

      console.log(
        "⚠️ DASH streams with separate audio and video cannot be properly merged in this mode"
      );
      console.log("🔄 Saving separate audio and video files instead");

      const audioBlob = this.concatenateSegments(audioData);
      const videoBlob = this.concatenateSegments(videoData);

      console.log(`🎵 Audio blob size: ${audioBlob.size} bytes`);
      console.log(`📹 Video blob size: ${videoBlob.size} bytes`);

      // Save separate files since combined merging isn't available in this mode
      if (isEmbedSplit) {
        const audioFileName = fileName.replace(".mp4", "_audio.m4a");
        const videoFileName = fileName.replace(".mp4", "_video.mp4");

        await Promise.all([
          this.saveBlob(audioBlob, audioFileName, downloadId),
          this.saveBlob(videoBlob, videoFileName, downloadId),
        ]);

        console.log(
          `✅ Saved separate files: ${audioFileName} and ${videoFileName}`
        );
      } else {
        await this.saveBlob(videoBlob, fileName, downloadId);
        const audioFileName = fileName.replace(".mp4", "_audio.m4a");
        await this.saveBlob(audioBlob, audioFileName, downloadId);

        console.log(
          `✅ Saved separate files: ${fileName} and ${audioFileName}`
        );
      }
    } catch (error) {
      console.error("❌ Merge failed:", error);
      throw error;
    }
  }

  concatenateSegments(segments) {
    if (!segments || segments.length === 0) {
      throw new Error("No segments to concatenate");
    }

    const totalSize = segments.reduce(
      (sum, segment) => sum + segment.byteLength,
      0
    );
    const concatenated = new Uint8Array(totalSize);

    let offset = 0;
    for (const segment of segments) {
      concatenated.set(segment, offset);
      offset += segment.byteLength;
    }

    return new Blob([concatenated]);
  }

  async saveBlob(blob, fileName, originalDownloadId = null) {
    try {
      // Route progress to the original download ID if known
      const routeId = originalDownloadId || this.getCurrentDownloadId();
      this.utils.sendProgressToPopup(95, "Saving file...", "", routeId);
      console.log('💾 saveBlob:start', { fileName, size: blob?.size || 0, routeId });
      logMemory('saveBlob:start');

      const arrayBuffer = await blob.arrayBuffer();
      logMemory('saveBlob:after-arrayBuffer');
      const uint8Array = new Uint8Array(arrayBuffer);

      let base64String = "";
      const chunkSize = 8192;

      for (let i = 0; i < uint8Array.length; i += chunkSize) {
        const chunk = uint8Array.slice(i, i + chunkSize);
        base64String += btoa(String.fromCharCode.apply(null, chunk));

        if (i % (chunkSize * 10) === 0) {
          const progress = Math.round((i / uint8Array.length) * 100);
          this.utils.sendProgressToPopup(
            95 + progress * 0.03,
            `Converting... ${progress}%`
          );
          logMemory(`saveBlob:base64-progress:${progress}%`);
        }
      }

      const dataUrl = `data:video/mp4;base64,${base64String}`;

      const chromeDownloadId = await chrome.downloads.download({
        url: dataUrl,
        filename: fileName,
        saveAs: true,
      });

      console.log(`✅ File download initiated with ID: ${chromeDownloadId} for file: ${fileName}`);
      logMemory('saveBlob:download-dispatched');
      
      // Link the Chrome file to this download so completion (and the trial hold) is tracked. A
      // runtime.sendMessage from the worker never reaches the worker's own listener.
      this.utils.addActiveDownloadId?.(chromeDownloadId, originalDownloadId || this.getCurrentDownloadId());
      
      console.log(`✅ Download ${chromeDownloadId} registered for completion tracking`);
      
      // Send final progress update - download is now complete and handed off to browser
      const progressDownloadId = originalDownloadId || `dash_${fileName}`;
      this.utils.sendProgressToPopup(100, "Download complete! Check your downloads folder.", "", progressDownloadId);
      
      // Send completion notification to properly update UI and decrement active downloads
      chrome.runtime.sendMessage({
        type: "DOWNLOAD_COMPLETE_NOTIFICATION",
        fileName: fileName,
      });
    } catch (error) {
      console.error("❌ Save failed:", error?.stack || error);
      throw error;
    }
  }

  async findVideo(request, sender, sendResponse) {
    try {
      const tab = request?.tabId
        ? await chrome.tabs.get(request.tabId).catch(() => null)
        : (await chrome.tabs.query({
            active: true,
            currentWindow: true,
          }))?.[0];

      // Use content script messaging instead of executeScript to get updated platform detection
      const response = await chrome.tabs.sendMessage(tab.id, {
        action: "findSkoolNativeVideo",
      });

      const skoolVideo = response?.success ? response.embedInfo : null;
      console.log("🎓 Skool native video result:", skoolVideo);

      if (skoolVideo) {
        // Ensure thumbnail information is properly preserved in response
        const videoResponse = {
          ...skoolVideo,
          thumbnail: skoolVideo.thumbnail || null,
        };

        console.log(
          `🎓 Skool video found with thumbnail: ${
            videoResponse.thumbnail ? "Available" : "Not available"
          }`
        );

        if (sendResponse) {
          sendResponse({
            success: true,
            embedInfo: videoResponse,
            videoInfo: videoResponse,
          });
        }
      } else {
        if (sendResponse) {
          sendResponse({
            success: false,
            error: "No Skool native video found on this page.",
          });
        }
      }
    } catch (error) {
      console.error("❌ Error in findSkoolNativeVideo:", error);
      if (sendResponse) {
        sendResponse({ success: false, error: error.message });
      }
    }
  }

  async getAllVideos(request, sender, sendResponse) {
    try {
      const tab = request?.tabId
        ? await chrome.tabs.get(request.tabId).catch(() => null)
        : (await chrome.tabs.query({
            active: true,
            currentWindow: true,
          }))?.[0];

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          if (typeof findAllSkoolNativeVideos === "function") {
            return findAllSkoolNativeVideos();
          } else {
            console.error("findAllSkoolNativeVideos function not available");
            return [];
          }
        },
      });

      const allSkoolVideos = results?.[0]?.result || [];

      // Ensure thumbnail information is properly preserved for all videos
      const videosWithThumbnails = allSkoolVideos.map((video) => ({
        ...video,
        thumbnail: video.thumbnail || null,
      }));

      console.log("🎓 All Skool native videos result:", videosWithThumbnails);
      console.log(
        `🎓 Found ${videosWithThumbnails.length} videos, ${
          videosWithThumbnails.filter((v) => v.thumbnail).length
        } with thumbnails`
      );

      if (sendResponse) {
        sendResponse({
          success: true,
          embeds: videosWithThumbnails,
          videoInfo:
            videosWithThumbnails.length > 0 ? videosWithThumbnails[0] : null,
        });
      }
    } catch (error) {
      console.error("❌ Error in getAllSkoolNativeVideos:", error);
      if (sendResponse) {
        sendResponse({ success: false, error: error.message, embeds: [] });
      }
    }
  }
}
