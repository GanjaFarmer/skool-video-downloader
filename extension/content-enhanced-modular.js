// =================================================================================================
//
//        UNIFIED CONTENT SCRIPT - MULTI-PLATFORM VIDEO DETECTOR (MODULAR)
//
// =================================================================================================

const SKOOL_CONTROL_EVENTS = {
  cancel: 'skoolDownloader:cancelDownload',
  clear: 'skoolDownloader:clearCompleted',
  cancelAll: 'skoolDownloader:cancelAll'
};

const PANEL_SUPPORTED_HOSTS = [
  'skool.com',
  'loom.com',
  'vimeo.com',
  'youtube.com',
  'youtu.be',
  'wistia.com',
  'wistia.net'
];

function isSupportedPanelHostname(hostname) {
  const value = String(hostname || '').toLowerCase();
  return PANEL_SUPPORTED_HOSTS.some((host) => value === host || value.endsWith(`.${host}`));
}

function isTopLevelFrame() {
  try {
    return window.top === window.self;
  } catch (_) {
    return false;
  }
}

let controlEventsRegistered = false;

function requestDownloadCancel(downloadId) {
  if (!downloadId) {
    console.warn('⚠️ cancel event received without a downloadId');
    return false;
  }

  let handled = false;

  if (window.globalDownloadManager && typeof window.globalDownloadManager.cancelDownload === 'function') {
    try {
      window.globalDownloadManager.cancelDownload(downloadId);
      handled = true;
    } catch (error) {
      console.error('❌ Download manager cancel failed:', error);
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    try {
      chrome.runtime
        .sendMessage({ action: 'cancelDownload', downloadId })
        .catch((error) => {
          console.error('❌ Cancel request failed:', error);
        });
      handled = true;
    } catch (error) {
      console.error('❌ Chrome runtime error:', error);
    }
  }

  return handled;
}

function requestClearCompletedDownloads() {
  let handled = false;

  if (window.globalDownloadManager && typeof window.globalDownloadManager.clearCompletedDownloads === 'function') {
    try {
      window.globalDownloadManager.clearCompletedDownloads();
      handled = true;
    } catch (error) {
      console.error('❌ Failed to clear completed downloads via manager:', error);
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    try {
      chrome.runtime
        .sendMessage({ action: 'clearCompletedDownloads' })
        .catch((error) => {
          console.error('❌ clearCompletedDownloads request failed:', error);
        });
      handled = true;
    } catch (error) {
      console.error('❌ Chrome runtime error:', error);
    }
  }

  return handled;
}

function requestCancelAllDownloads() {
  let handled = false;

  if (window.globalDownloadManager && typeof window.globalDownloadManager.cancelAllDownloads === 'function') {
    try {
      window.globalDownloadManager.cancelAllDownloads();
      handled = true;
    } catch (error) {
      console.error('❌ Download manager cancelAll failed:', error);
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    try {
      chrome.runtime
        .sendMessage({ action: 'cancelAllDownloads' })
        .catch((error) => {
          console.error('❌ Cancel all request failed:', error);
        });
      handled = true;
    } catch (error) {
      console.error('❌ Chrome runtime error:', error);
    }
  }

  return handled;
}

function ensureControlEventsRegistered() {
  if (controlEventsRegistered) {
    return;
  }

  try {
    document.addEventListener(SKOOL_CONTROL_EVENTS.cancel, (event) => {
      try {
        requestDownloadCancel(event?.detail?.downloadId);
      } catch (error) {
        console.error('❌ Failed to process cancel event:', error);
      }
    });

    document.addEventListener(SKOOL_CONTROL_EVENTS.clear, () => {
      try {
        requestClearCompletedDownloads();
      } catch (error) {
        console.error('❌ Failed to process clear event:', error);
      }
    });

    document.addEventListener(SKOOL_CONTROL_EVENTS.cancelAll, () => {
      try {
        requestCancelAllDownloads();
      } catch (error) {
        console.error('❌ Failed to process cancel-all event:', error);
      }
    });

    controlEventsRegistered = true;
  } catch (error) {
    console.error('❌ Failed to register control event listeners:', error);
  }
}



ensureControlEventsRegistered();

// Prevent multiple executions
if (window.embeddedVideoDetectorLoaded) {
} else {
  window.embeddedVideoDetectorLoaded = true;

  // =================================================================================
  // MODULAR DETECTOR IMPORTS
  // =================================================================================
  let videoDetector;
  
  // Dynamic import to load the video detector modules
  const loadVideoDetectors = async () => {
    try {
      // Use the chrome extension URL format for proper module loading
      const moduleUrl = chrome.runtime.getURL('detectors/video-detector.js');
      const module = await import(moduleUrl);
      videoDetector = module;
      console.log('📹 Video detector modules loaded successfully');
    } catch (error) {
      console.error('❌ Failed to load video detector modules:', error);
      throw error;
    }
  };

  // Initialize video detectors
  loadVideoDetectors().catch(error => {
    console.error('❌ Failed to initialize video detectors:', error);
  });

  // =================================================================================
  // INDEXEDDB HELPER (for Content Script) - Updated to match offscreen storage
  // =================================================================================
  const DB_NAME = "LoomDownloaderDB";
  const STORE_NAME = "fileStore";
  const DB_VERSION = 1;

  function openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };

      request.onsuccess = (event) => {
        resolve(event.target.result);
      };

      request.onerror = (event) => {
        reject(event.target.error);
      };
    });
  }

  async function setSegment(key, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const request = store.put(value, key);

      // Wait for the entire transaction to complete, not just the request
      transaction.oncomplete = () => {
        resolve(true);
      };

      transaction.onerror = (event) => {
        reject(event.target.error);
      };

      request.onerror = (event) => {
        reject(event.target.error);
      };
    });
  }

  async function getSegment(key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const store = transaction.objectStore(STORE_NAME);
      const request = store.get(key);
      request.onsuccess = (event) => resolve(event.target.result);
      request.onerror = (event) => reject(event.target.error);
    });
  }

  async function verifyAllSegments(downloadId, totalSegments) {
    console.error(
      `🔍🔍 VERIFY FUNCTION CALLED: ${totalSegments} segments, downloadId: ${downloadId}`
    );

    for (let i = 0; i < totalSegments; i++) {
      const segmentKey = `skool_segment_${downloadId}_${i}`;

      // Add detailed logging for first few segments
      if (i < 5) {
        console.error(`🔍 Checking segment ${i} with key: ${segmentKey}`);
      }

      const segmentData = await getSegment(segmentKey);

      if (!segmentData) {
        console.error(
          `❌ MISSING SEGMENT ${i}: key=${segmentKey}, data=${segmentData}`
        );
        throw new Error(
          `Segment ${i} not found in storage after download (key: ${segmentKey})`
        );
      }

      // Add detailed logging for first few segments
      if (i < 5) {
        console.error(
          `✅ Segment ${i} found: ${segmentData ? "YES" : "NO"}, size: ${
            segmentData ? segmentData.byteLength || segmentData.length : "N/A"
          }`
        );
      }
    }

    console.error(`✅ All ${totalSegments} segments verified successfully!`);
    return true;
  }

  // =================================================================================
  // VIDEO DETECTION WRAPPER FUNCTIONS
  // =================================================================================

  /**
   * Find the first available video using modular detectors
   */
  async function findFirstAvailableVideo() {
    // Wait for video detectors to be loaded
    if (!videoDetector) {
      await loadVideoDetectors();
    }

    try {
      console.log("🔍 Using modular video detection...");
      const detectedVideo = await videoDetector.detectVideoWithEnhancements();
      
      if (detectedVideo) {
        console.log("✅ Found video using modular detectors:", detectedVideo.platform);
        return detectedVideo;
      }
    } catch (error) {
      console.error("❌ Error in modular video detection:", error);
    }

    console.log("❌ No videos found");
    return null;
  }

  /**
   * Platform-specific detection wrapper functions
   */
  const findLoomEmbed = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('loom');
  };

  const findAllLoomEmbeds = async () => {
    if (!videoDetector) await loadVideoDetectors();
    await videoDetector.prepareSkoolPageData?.();
    const allVideos = await videoDetector.detectAllVideos();
    return allVideos.filter(video => video.platform === 'Loom');
  };

  const findVimeoEmbed = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('vimeo');
  };

  const extractVimeoPageInfo = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('vimeo');
  };

  const findYouTubeEmbed = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('youtube');
  };

  const extractYouTubePageInfo = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('youtube');
  };

  const findWistiaEmbed = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('wistia');
  };

  const findSkoolNativeVideo = async () => {
    if (!videoDetector) await loadVideoDetectors();
    return await videoDetector.detectVideoWithEnhancements('skool');
  };

  const findAllSkoolNativeVideos = async () => {
    if (!videoDetector) await loadVideoDetectors();
    await videoDetector.prepareSkoolPageData?.();
    const allVideos = await videoDetector.detectAllVideos();
    return allVideos.filter(video => video.platform === 'Skool');
  };

  // =================================================================================
  // THUMBNAIL FETCHING (FROM CONTENT SCRIPT - NO CORS ISSUES)
  // =================================================================================

  /**
   * Fetches thumbnail from content script context to avoid CORS issues
   * @param {string} url - The thumbnail URL to fetch
   * @returns {Object} Result object with success/failure info and dataUrl
   */
  async function fetchThumbnailFromContentScript(url) {
    try {
      console.log("🖼️ Content Script: Fetching thumbnail from:", url);

      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const blob = await response.blob();
      const reader = new FileReader();

      return new Promise((resolve, reject) => {
        reader.onload = () => {
          console.log("✅ Content script thumbnail fetch successful");
          resolve({
            success: true,
            dataUrl: reader.result,
          });
        };

        reader.onerror = () => {
          console.error("❌ Content script thumbnail fetch failed: FileReader error");
          reject({
            success: false,
            error: "Failed to read thumbnail blob",
          });
        };

        reader.readAsDataURL(blob);
      });
    } catch (error) {
      console.error("❌ Content script thumbnail fetch failed:", error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  // =================================================================================
  // SKOOL VIDEO DIRECT DOWNLOAD (AUTHENTICATED CONTENT SCRIPT APPROACH)
  // =================================================================================

  // Global state for tracking active downloads
  const activeSkoolDownloads = new Map();

  class ConcurrencyLimiter {
    constructor(maxConcurrent = 20) {
      this.maxConcurrent = maxConcurrent;
      this.running = 0;
      this.queue = [];
    }

    async add(task) {
      return new Promise((resolve, reject) => {
        this.queue.push({
          task,
          resolve,
          reject,
        });
        this.process();
      });
    }

    async process() {
      if (this.running >= this.maxConcurrent || this.queue.length === 0) {
        return;
      }

      this.running++;
      const { task, resolve, reject } = this.queue.shift();

      try {
        const result = await task();
        resolve(result);
      } catch (error) {
        reject(error);
      } finally {
        this.running--;
        this.process();
      }
    }
  }

  // Create concurrency limiter for segment downloads
  const downloadLimiter = new ConcurrencyLimiter(20);

  // Universal authenticated fetch function
  async function authenticatedFetch(url, options = {}) {
    const urlObj = new URL(url);
    // Use the full page URL as referrer to satisfy strict hotlink checks
    const referrer = location.href;
    const baseInit = {
      method: options.method || 'GET',
      // IMPORTANT: avoid adding non-safelisted headers to prevent CORS preflight
      headers: options.headers || undefined,
      body: options.body,
      mode: 'cors',
      cache: 'no-store',
      referrer,
      referrerPolicy: 'strict-origin-when-cross-origin',
      signal: options.signal
    };

    const tryOnce = async (creds) => {
      const init = { ...baseInit, credentials: creds };
      console.log(`🔗 Fetching ${urlObj.hostname} with credentials=${creds}`);
      const resp = await fetch(url, init);
      return resp;
    };

    try {
      // First attempt: minimal CORS footprint (no cookies)
      let response = await tryOnce('omit');
      if (!response.ok) {
        console.warn(`⚠️ First fetch not OK (${response.status}). Retrying with credentials: include`);
        // Retry with cookies included (some streams require auth cookies)
        response = await tryOnce('include');
      }
      if (!response.ok) {
        console.error('❌ Fetch failed after retries:', response.status, response.statusText);
        throw new Error(`Fetch failed: ${response.status} ${response.statusText}`);
      }
      return response;
    } catch (err) {
      // Handle network/CORS rejections (TypeError: Failed to fetch)
      console.warn('⚠️ Fetch threw before response (likely CORS). Retrying with credentials: include');
      try {
        const resp2 = await tryOnce('include');
        if (!resp2.ok) {
          console.error('❌ Fetch with credentials still failed:', resp2.status, resp2.statusText);
          throw new Error(`Fetch failed (with credentials): ${resp2.status} ${resp2.statusText}`);
        }
        return resp2;
      } catch (finalErr) {
        console.error('❌ authenticatedFetch final error:', finalErr);
        throw finalErr;
      }
    }
  }

  async function downloadSkoolVideoFromContentScript(m3u8Url, fileName) {
    console.log("🎬 Starting Skool video download:", { m3u8Url: m3u8Url.substring(0, 100) + "...", fileName });
    
    const downloadId = `skool_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    console.log("📥 Download ID:", downloadId);
    
    const abortController = new AbortController();
    activeSkoolDownloads.set(downloadId, {
      status: 'starting',
      progress: 0,
      fileName: fileName,
      startTime: Date.now(),
      abortController
    });

    try {
      // Show download progress immediately
      chrome.runtime.sendMessage({
        type: "showDownloadProgress",
        downloadId: downloadId,
        filename: fileName,
        downloaded: 0,
        total: 0,
        progress: 0,
        status: "Starting download..."
      });

      // Step 1: Fetch and parse the M3U8 manifest
      console.log("📋 Step 1: Fetching M3U8 manifest...");
      const manifestResponse = await authenticatedFetch(m3u8Url, { signal: abortController.signal });
      const manifestText = await manifestResponse.text();
      console.log("✅ Manifest fetched successfully");
      console.log("📋 Manifest preview:", manifestText.substring(0, 200) + "...");

      // Parse segment URLs from manifest
      const segmentLines = manifestText.split('\n').filter(line => 
        line && !line.startsWith('#') && line.trim().length > 0
      );
      
      if (segmentLines.length === 0) {
        throw new Error("No video segments found in M3U8 manifest");
      }

      console.log(`📊 Found ${segmentLines.length} video segments`);
      const totalSegments = segmentLines.length;

      // Update progress
      chrome.runtime.sendMessage({
        type: "showDownloadProgress", 
        downloadId: downloadId,
        filename: fileName,
        downloaded: 0,
        total: totalSegments,
        progress: 0,
        status: `Found ${totalSegments} segments`
      });

      // Step 2: Download all segments
      console.log("🎬 Step 2: Downloading video segments...");
      let completedSegments = 0;

      const segmentPromises = segmentLines.map((segmentUrl, index) => {
        return downloadLimiter.add(async () => {
          try {
            // Make segment URL absolute if needed
            const fullSegmentUrl = segmentUrl.startsWith('http') ? 
              segmentUrl : 
              new URL(segmentUrl, m3u8Url).href;

            const segmentResponse = await authenticatedFetch(fullSegmentUrl, { signal: abortController.signal });
            const segmentData = await segmentResponse.arrayBuffer();
            
            // Store segment in IndexedDB
            const segmentKey = `skool_segment_${downloadId}_${index}`;
            await setSegment(segmentKey, segmentData);
            
            completedSegments++;
            const progress = Math.round((completedSegments / totalSegments) * 100);
            
            console.log(`✅ Segment ${index + 1}/${totalSegments} downloaded (${progress}%)`);
            
            // Update progress
            chrome.runtime.sendMessage({
              type: "showDownloadProgress",
              downloadId: downloadId,
              filename: fileName,
              downloaded: completedSegments,
              total: totalSegments,
              progress: progress,
              status: `Downloaded ${completedSegments}/${totalSegments} segments`
            });

            return segmentData;
          } catch (error) {
            console.error(`❌ Failed to download segment ${index}:`, error);
            throw error;
          }
        });
      });

      // Wait for all segments to download
      await Promise.all(segmentPromises);
      
      // if aborted, subsequent fetches would have thrown; no extra check needed

      console.log("✅ All segments downloaded successfully");

      // Step 3: Verify all segments are in storage
      console.log("🔍 Step 3: Verifying all segments...");
      await verifyAllSegments(downloadId, totalSegments);

      // Step 4: Combine segments and trigger download
      console.log("🔗 Step 4: Combining segments and triggering download...");
      
      const allSegments = [];
      for (let i = 0; i < totalSegments; i++) {
        const segmentKey = `skool_segment_${downloadId}_${i}`;
        const segmentData = await getSegment(segmentKey);
        if (segmentData) {
          allSegments.push(new Uint8Array(segmentData));
        }
      }

      // Combine all segments into one file
      const totalLength = allSegments.reduce((sum, segment) => sum + segment.length, 0);
      const combinedVideo = new Uint8Array(totalLength);
      let offset = 0;
      
      for (const segment of allSegments) {
        combinedVideo.set(segment, offset);
        offset += segment.length;
      }

      console.log(`📁 Combined video file size: ${(combinedVideo.length / 1024 / 1024).toFixed(2)} MB`);

      // Create blob and download
      const videoBlob = new Blob([combinedVideo], { type: 'video/mp4' });
      const downloadUrl = URL.createObjectURL(videoBlob);

      // Create download link and click it
      const downloadLink = document.createElement('a');
      downloadLink.href = downloadUrl;
      downloadLink.download = fileName || 'skool_video.mp4';
      document.body.appendChild(downloadLink);
      downloadLink.click();
      document.body.removeChild(downloadLink);

      // Clean up object URL
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 60000);

      // Clean up segments from storage
      console.log("🧹 Cleaning up temporary segments...");
      for (let i = 0; i < totalSegments; i++) {
        const segmentKey = `skool_segment_${downloadId}_${i}`;
        try {
          const db = await openDB();
          const transaction = db.transaction(STORE_NAME, "readwrite");
          const store = transaction.objectStore(STORE_NAME);
          store.delete(segmentKey);
        } catch (error) {
          console.warn(`Warning: Could not clean up segment ${i}:`, error);
        }
      }

      // Update final progress
      chrome.runtime.sendMessage({
        type: "showDownloadProgress",
        downloadId: downloadId,
        filename: fileName,
        downloaded: totalSegments,
        total: totalSegments,
        progress: 100,
        status: "Download completed!"
      });

      activeSkoolDownloads.delete(downloadId);
      console.log("🎉 Skool video download completed successfully!");

    } catch (error) {
      console.error("❌ Skool video download failed:", error);
      
      // Update progress to show cancellation or error
      const statusMsg = (error && error.name === 'AbortError') ? 'Download cancelled' : `Download failed: ${error.message}`;
      chrome.runtime.sendMessage({
        type: "showDownloadProgress",
        downloadId: downloadId,
        filename: fileName,
        downloaded: 0,
        total: 0,
        progress: 0,
        status: statusMsg
      });

      activeSkoolDownloads.delete(downloadId);
      throw error;
    }
  }

  // =================================================================================
  // DOWNLOAD MANAGER INTEGRATION
  // =================================================================================
  let downloadManager, compatLayer;
  let createModularDownloadManager, createCompatibilityLayer;
  
  // Dynamic import to load the download manager integration helper
  const loadDownloadManager = async () => {
    try {
      // Use the chrome extension URL format for proper module loading
      const moduleUrl = chrome.runtime.getURL('download-manager/integration-helper.js');
      const module = await import(moduleUrl);
      createModularDownloadManager = module.createModularDownloadManager;
      createCompatibilityLayer = module.createCompatibilityLayer;
      console.log('📥 Download manager integration helper loaded successfully');
    } catch (error) {
      console.error('❌ Failed to load download manager integration helper:', error);
      throw error;
    }
  };

  const initializeDownloadManager = async () => {
    if (downloadManager && compatLayer) return { downloadManager, compatLayer };

    try {
      await loadDownloadManager();
      // Create the modular download manager with integration helper
      downloadManager = createModularDownloadManager();
      // Create compatibility layer for existing API
      compatLayer = createCompatibilityLayer(downloadManager);
      console.log('📥 Skool download manager initialized with compatibility layer');
      return { downloadManager, compatLayer };
    } catch (error) {
      console.error('❌ Failed to initialize download manager:', error);
      throw error;
    }
  };

  // Global variables for compatibility (inside execution guard)
  let activeDownloads, downloadManagerPanel, isDownloadManagerCollapsed;
  let showDownloadManager, hideDownloadManager, toggleDownloadManager;
  let showDownloadProgress, hideDownloadProgress;
  let updateDownloadManagerHeader;

  // Setup compatibility layer after initialization
  const setupCompatibilityLayer = async () => {
    // Return early if already set up
    if (showDownloadProgress && window.globalDownloadManager && document.getElementById('skool-download-manager')) {
      console.log('📥 Download manager compatibility layer already set up');
      return { downloadManager: window.globalDownloadManager, compatLayer: { showDownloadProgress } };
    }
    
    // If we have a global download manager but not the compatibility layer, just set it up
    if (window.globalDownloadManager && !showDownloadProgress) {
      console.log('📥 Global download manager exists, setting up compatibility layer only');
      downloadManager = window.globalDownloadManager;
      compatLayer = createCompatibilityLayer(downloadManager);
    } else {
      // Create new download manager if none exists
      const result = await initializeDownloadManager();
      downloadManager = result.downloadManager;
      compatLayer = result.compatLayer;
    }
    
    // Set global download manager for window functions to use
    window.globalDownloadManager = downloadManager;
    
    // Assign all compatibility functions and variables
    activeDownloads = compatLayer.activeDownloads;
    downloadManagerPanel = compatLayer.downloadManagerPanel;
    isDownloadManagerCollapsed = compatLayer.isDownloadManagerCollapsed;
    
    // Assign compatibility functions (local variables)
    showDownloadManager = compatLayer.showDownloadManager;
    hideDownloadManager = compatLayer.hideDownloadManager;
    toggleDownloadManager = compatLayer.toggleDownloadManager;
    showDownloadProgress = compatLayer.showDownloadProgress;
    hideDownloadProgress = compatLayer.hideDownloadProgress;
    updateDownloadManagerHeader = compatLayer.updateDownloadManagerHeader;
    
    // Log that compatibility layer is ready
    console.log('✅ Compatibility layer loaded - modular download manager ready');
    console.log('✅ Updated window functions with download manager instance');
  };

  // Domain guard: only manage the download panel on supported provider pages
  const __isSupportedPanelDomain = (() => {
    try { return isSupportedPanelHostname(window.location.hostname); } catch (_) { return false; }
  })();
  const __isTopLevelPanelFrame = __isSupportedPanelDomain && isTopLevelFrame();

  // If we're NOT on a supported domain, proactively hide/remove any stray panels and skip initialization
  if (!__isTopLevelPanelFrame) {
    setTimeout(() => {
      const panel = document.getElementById('skool-download-manager');
      if (panel) {
        try { panel.remove(); console.log('🧹 Removed stray download manager panel outside top frame'); } catch (_) {}
      }
    }, 0);
  } else {
    // Clean up any duplicate panels before initializing (supported domains only)
    setTimeout(() => {
      const panels = document.querySelectorAll('#skool-download-manager');
      if (panels.length > 1) {
        console.log(`🧹 Found ${panels.length} duplicate download manager panels during startup, removing extras`);
        for (let i = 1; i < panels.length; i++) {
          panels[i].remove();
          console.log(`🧹 Removed duplicate startup panel ${i}`);
        }
      }
    }, 1000);

    // Auto-initialize the download manager when the script loads (supported domains only)
    setupCompatibilityLayer().catch(error => {
      console.error('❌ Failed to auto-initialize download manager:', error);
    });
  }

  // =================================================================================
  // DYNAMIC CONTENT DETECTION
  // =================================================================================

  function checkForNewVideos() {
    // Tag the result with the URL it was detected for; drop it if the page moved on
    // (client-side lesson change) while detection was running.
    const detectedForUrl = window.location.href;
    findFirstAvailableVideo().then((videoInfo) => {
      if (window.location.href !== detectedForUrl) return;
      if (videoInfo) {
        console.log(
          `🎬 Detected ${videoInfo.platform} video:`,
          videoInfo.title
        );
        try {
          // Send message to background script with video details
          chrome.runtime.sendMessage({
            type: "videoDetected",
            videoInfo: videoInfo,
            url: detectedForUrl,
            title: document.title,
            timestamp: Date.now(),
          });
        } catch (error) {
          console.error("❌ Failed to send video detection message:", error);
        }
      }
    }).catch((error) => {
      console.error("❌ Error in video detection:", error);
    });
  }

  // Initial check
  setTimeout(() => {
    console.log("🔍 Performing initial video detection...");
    checkForNewVideos();
  }, 1000);

  // Check for new videos when DOM changes
  const observer = new MutationObserver((mutations) => {
    let shouldCheck = false;
    mutations.forEach((mutation) => {
      if (mutation.type === "childList" && mutation.addedNodes.length > 0) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            // Check for video-related elements
            if (
              node.tagName === "VIDEO" ||
              node.tagName === "IFRAME" ||
              node.querySelector &&
              (node.querySelector("video") || node.querySelector("iframe"))
            ) {
              shouldCheck = true;
              break;
            }
          }
        }
      }
    });

    if (shouldCheck) {
      console.log("🔄 DOM change detected, rechecking for videos...");
      setTimeout(checkForNewVideos, 500);
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  // Skool (and other SPA sites) change lessons through the history API without reloading.
  // Content scripts cannot see the page's pushState calls, so watch the URL: on a change,
  // tell the background to drop the previous page's detection and detect again promptly.
  let lastSeenHref = window.location.href;
  const handlePossibleUrlChange = () => {
    const href = window.location.href;
    if (href === lastSeenHref) return;
    lastSeenHref = href;
    console.log("🔄 Page URL changed without reload, re-detecting video...");
    try {
      chrome.runtime.sendMessage({ type: "pageUrlChanged", url: href }).catch?.(() => {});
    } catch (_) {}
    setTimeout(checkForNewVideos, 300);
    setTimeout(checkForNewVideos, 2500);
  };
  if (__isTopLevelPanelFrame) {
    window.addEventListener("popstate", handlePossibleUrlChange);
    setInterval(handlePossibleUrlChange, 500);
  }

  // =================================================================================
  // MESSAGE HANDLING
  // =================================================================================

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // Support both request.action (legacy) and request.type (new)
    const messageType = request.action || request.type;
    console.log("📨 Content Script: Received message:", messageType);

    (async () => {
      try {
        switch (messageType) {
          case "detectVideo":
            const videoInfo = await findFirstAvailableVideo();
            if (videoInfo) {
              console.log("✅ Video detected:", videoInfo.platform);
              sendResponse({ success: true, videoInfo: videoInfo });
            } else {
              console.log("❌ No video detected");
              sendResponse({ success: false, error: "No video found" });
            }
            break;

          // IMPORTANT: Do not handle downloadVideo in content script.
          // The background script manages all downloads to avoid large in-memory buffers.
          // Intentionally no-op here so background routing handles the request.
          case "downloadVideo":
            return; // let background listener handle this action exclusively

          case "showDownloadProgress":
            console.log("📥 Content Script: Received showDownloadProgress request:", request);

            if (!__isTopLevelPanelFrame) {
              sendResponse({ success: true, ignored: true, reason: "non-top-frame" });
              return true;
            }
            
            // Ensure download manager is initialized before using it
            try {
              await setupCompatibilityLayer();
              // Do NOT force expansion on every progress tick; expansion is handled
              // once on download start via the manager's 'downloadAdded' event.
              
              // Show download progress in side panel
              if (showDownloadProgress) {
                await showDownloadProgress(
                  request.downloadId,
                  request.filename,
                  request.downloaded,
                  request.total,
                  request.progress,
                  request.status
                );
              } else {
                console.warn("⚠️ showDownloadProgress function not available after initialization");
              }
              
              sendResponse({ success: true });
            } catch (error) {
              console.error("❌ Failed to initialize download manager for showDownloadProgress:", error);
              sendResponse({ success: false, error: "Failed to initialize download manager" });
            }
            return true;

          case "findLoomEmbed":
            const loomEmbed = await findLoomEmbed();
            sendResponse(loomEmbed);
            break;

          case "findVimeoEmbed":
            const vimeoEmbed = await findVimeoEmbed();
            sendResponse(vimeoEmbed);
            break;

          case "findSkoolNativeVideo":
            const skoolNativeVideo = await findSkoolNativeVideo();
            if (skoolNativeVideo) {
              sendResponse({ success: true, embedInfo: skoolNativeVideo });
            } else {
              sendResponse({ success: false, embedInfo: null });
            }
            break;

          case "cancelDownload":
            console.log("🚫 Content Script: Received cancel download request:", request.downloadId);
            if (activeSkoolDownloads.has(request.downloadId)) {
              try {
                const d = activeSkoolDownloads.get(request.downloadId);
                d?.abortController?.abort();
              } catch (_) {}
              activeSkoolDownloads.delete(request.downloadId);
            }
            sendResponse({ success: true });
            break;

          case "extractSkoolVideoInfo":
            console.log("🔍 Content Script: Extracting Skool video info");
            try {
              const skoolVideo = await findSkoolNativeVideo();
              if (skoolVideo) {
                console.log("✅ Found Skool video info:", skoolVideo);
                sendResponse({ success: true, videoInfo: skoolVideo });
              } else {
                console.log("❌ No Skool video found");
                sendResponse({ success: false, error: "No Skool video found" });
              }
            } catch (error) {
              console.error("❌ Error extracting Skool video info:", error);
              sendResponse({ success: false, error: error.message });
            }
            break;

          case "getVideoInfo":
            const videoInfoResult = await findFirstAvailableVideo();
            sendResponse({
              success: !!videoInfoResult,
              videoInfo: videoInfoResult,
              data: videoInfoResult,
            });
            break;

          case "getAllLoomEmbeds":
            const allLoomEmbeds = await findAllLoomEmbeds();
            sendResponse({
              success: true,
              data: allLoomEmbeds,
            });
            break;

          case "findYouTubeEmbed":
            const youtubeEmbed = await findYouTubeEmbed();
            sendResponse(youtubeEmbed);
            break;

          case "findWistiaEmbed":
            const wistiaEmbed = await findWistiaEmbed();
            sendResponse(wistiaEmbed);
            break;

          case "findSkoolLessonEmbed": {
            // Wistia/YouTube lessons render a thumbnail until play; read the selected
            // lesson's video link from current page data instead of waiting for the iframe.
            if (!videoDetector) await loadVideoDetectors();
            const lessonEmbed = await videoDetector.detectSkoolLessonEmbed?.(request.platform);
            sendResponse({ success: !!lessonEmbed, embedInfo: lessonEmbed || null });
            break;
          }

          case "describeSkoolLessonVideo": {
            if (!videoDetector) await loadVideoDetectors();
            const lesson = await videoDetector.detectSkoolLessonVideoKind?.();
            sendResponse({ success: !!lesson, lesson: lesson || null });
            break;
          }

          case "getAllSkoolNativeVideos":
            const allSkoolNativeVideos = await findAllSkoolNativeVideos();
            sendResponse(allSkoolNativeVideos);
            break;

          case "fetchThumbnail":
            console.log("🖼️ Content Script: Received fetchThumbnail request for:", request.url);
            fetchThumbnailFromContentScript(request.url)
              .then((result) => {
                console.log("🖼️ Content Script: Sending thumbnail response:", result.success ? "SUCCESS" : "FAILED");
                sendResponse(result);
              })
              .catch((error) => {
                console.error("❌ Content Script: Thumbnail fetch failed:", error);
                sendResponse({
                  success: false,
                  error: error.message || error,
                });
              });
            return true; // Keep message channel open for async response

          case "proxyAuthenticatedRequest":
            console.log("🔗 Content Script: Received proxyAuthenticatedRequest for:", request.url?.substring(0, 100) + "...");
            authenticatedFetch(request.url, request.options)
              .then(async (response) => {
                const status = response.status;
                const statusText = response.statusText;
                let arrayBuffer = new ArrayBuffer(0);
                try { arrayBuffer = await response.arrayBuffer(); } catch (_) {}
                const size = arrayBuffer.byteLength || 0;
                // Extension messages are JSON, so an ArrayBuffer would arrive as {}. Send base64, as Circle does.
                const bytes = new Uint8Array(arrayBuffer);
                let binary = '';
                for (let index = 0; index < bytes.length; index += 0x8000) {
                  binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
                }
                const base64Data = btoa(binary);
                if (!response.ok) {
                  console.warn("⚠️ Content Script: Proxied request non-OK:", status, statusText, "size:", size);
                  sendResponse({
                    success: false,
                    status,
                    statusText,
                    dataType: 'base64',
                    data: base64Data,
                    byteLength: size,
                    error: `HTTP ${status} ${statusText}`
                  });
                  return;
                }
                console.log("✅ Content Script: Proxied request OK:", status, statusText, "size:", size);
                // Include a type hint so the background can branch efficiently
                sendResponse({
                  success: true,
                  dataType: 'base64',
                  data: base64Data,
                  byteLength: size,
                  status,
                  statusText
                });
              })
              .catch((error) => {
                console.error("❌ Content Script: Proxied request failed:", error);
                sendResponse({
                  success: false,
                  error: error.message || error,
                });
              });
            return true; // Keep message channel open for async response

          default:
            console.log("❓ Unknown message type:", messageType);
            sendResponse({ success: false, error: "Unknown message type" });
        }
      } catch (error) {
        console.error("❌ Error handling message:", error);
        sendResponse({ success: false, error: error.message });
      }
    })();

    return true; // Keep message channel open for async response
  });

  // =================================================================================
  // DOWNLOAD STATUS SYNC
  // =================================================================================

  const isSupportedPanelPage = __isTopLevelPanelFrame;
  if (isSupportedPanelPage) {
    console.log("🎓 [Content] Requesting current download status to sync download manager across tabs");
    
    // Add a small delay to ensure background script is ready
    setTimeout(() => {
      chrome.runtime.sendMessage({
        action: "getQueueStatus"
      }, (response) => {
        if (response && response.activeDownloads && response.activeDownloads.length > 0) {
          console.log(`📊 [Content] Found ${response.activeDownloads.length} active downloads to sync`);
          
          // Ensure download manager is initialized before syncing downloads
          setupCompatibilityLayer().then(() => {
            response.activeDownloads.forEach(async (download) => {
              if (showDownloadProgress) {
                await showDownloadProgress(
                  download.id,
                  download.filename || download.title || "Active Download",
                  download.downloaded || 0,
                  download.total || 0,
                  download.percentage ?? download.progress ?? 0,
                  download.status
                );
              }
            });
          }).catch(error => {
            console.error("❌ Failed to initialize download manager for cross-tab sync:", error);
          });
        } else {
          console.log("📊 [Content] No active downloads found or response structure issue");
        }
      });
    }, 2000);

    // Keep panel in sync when tab becomes visible again (e.g., after tab switch)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
      try {
        chrome.runtime.sendMessage({ action: 'getQueueStatus' }, (response) => {
            if (!response || !response.success) return;
            setupCompatibilityLayer().then(async () => {
              // Diff-based sync to remove stale items and update/add current ones
              try {
                const mgr = window.globalDownloadManager;
                if (mgr) {
                  const current = mgr.getAllDownloads();
                  const currentIds = new Set(Array.from(current.keys()));
                  const live = Array.isArray(response.activeDownloads) ? response.activeDownloads : [];
                  const liveIds = new Set(live.map(d => d.id));

                  // Remove stale items not present anymore
                  for (const id of currentIds) {
                    if (!liveIds.has(id)) {
                      mgr.removeDownloadItem(id);
                    }
                  }

                  // Upsert all live items
                  if (showDownloadProgress) {
                    for (const d of live) {
                      await showDownloadProgress(
                        d.id,
                        d.filename || d.title || 'Active Download',
                        d.downloaded || 0,
                        d.total || 0,
                        d.percentage ?? d.progress ?? 0,
                        d.status
                      );
                    }
                  }
                }
              } catch (e) {}
            }).catch(() => {});
          });
        } catch (_) {}
      }
    });

    // Optional: react to background state changes via storage to keep cross-tab UI fresh
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        // Avoid duplicating updates: the download manager state already listens to storage changes
        // Enable this push bridge only if explicitly requested
        if (typeof window !== 'undefined' && window.__dm_enable_storage_push === true) {
          if (area !== 'local' || !changes.downloadManagerGlobalState) return;
          const newState = changes.downloadManagerGlobalState.newValue;
          if (!newState || !newState.downloads) return;
          setupCompatibilityLayer().then(async () => {
            if (!showDownloadProgress) return;
            for (const id of Object.keys(newState.downloads)) {
              const d = newState.downloads[id];
              await showDownloadProgress(
                d.id || id,
                d.filename || 'Download',
                d.downloaded || 0,
                d.total || 0,
                d.progress || 0,
                d.status || ''
              );
            }
          }).catch(() => {});
        }
      });
    } catch (_) {}
  }

  console.log("✅ Content script loaded successfully with modular detectors");

} // End of main execution block

// Lightweight bridge: allow background to trigger content-script Skool download as fallback
try {
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || !request.action) return;
    if (request.action === 'startSkoolContentDownload') {
      (async () => {
        try {
          await downloadSkoolVideoFromContentScript(request.m3u8Url, request.fileName);
          sendResponse({ success: true });
        } catch (e) {
          sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    }
  });
} catch (_) {}
