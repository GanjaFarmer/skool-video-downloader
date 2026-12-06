# Skool Video Downloader (Chromium MV3 Extension)

Save individual classroom videos from Skool communities straight to your computer as standalone `.mp4` files—processed locally inside your browser without uploading media to external servers.

| Resource | Link |
| --- | --- |
| Chrome Web Store | [Install from Chrome Web Store](https://chromewebstore.google.com/detail/skool-video-downloader-by/adjbknblejbhfmcefnhgkdboanoboimj) |
| Official App Page | [apps.serp.co/skool-video-downloader](https://apps.serp.co/skool-video-downloader) |
| Current Release | `v4.0.31` (Manifest V3) |
| Support & Docs | [help.serp.store](https://help.serp.store/en/) |

> **Free trial included:** New accounts can save 3 videos free (no credit card required) to confirm compatibility with their Skool classrooms before upgrading.

---

## What It Detects on Skool

Skool communities host classroom videos across several different backends depending on how the creator uploaded them. This extension ships dedicated detectors and handlers for each player layout:

- **Native Skool / Bunny CDN streams** (`stream.video.skool.com`, `*.video.skool.com`, `*.b-cdn.net`)
- **Vimeo embeds** (`vimeo.com`, `player.vimeo.com`, `*.vimeocdn.com`), including domain-restricted embeds played inside a Skool classroom
- **Loom recordings** (`loom.com`, `*.loomcdn.com`)
- **Wistia players** (`wistia.com`, `wistia.net`, `fast.wistia.net`)
- **Embedded YouTube lessons** (`youtube.com`, `youtu.be`, `*.googlevideo.com`)

Adaptive HLS and DASH playlists are fetched with your active browser session and remuxed locally into standard MP4 files via an offscreen document powered by Mediabunny.

*Need to archive an entire multi-module Skool classroom in one pass instead of lesson-by-lesson? See [Skool Bulk Downloader](https://apps.serp.co/skool-bulk-downloader).*

---

## Installation

### Option 1 — Chrome Web Store (Recommended)

Install the signed store build directly in Chrome, Brave, Edge, Opera, Vivaldi, or Arc:

1. Open the [Chrome Web Store listing](https://chromewebstore.google.com/detail/skool-video-downloader-by/adjbknblejbhfmcefnhgkdboanoboimj).
2. Click **Add to Chrome** and pin the extension to your browser toolbar.
3. Open any Skool classroom lesson you have access to, sign in through the extension popup, and click **Download**.

### Option 2 — Load Unpacked From This Repository

Every file needed to run the Manifest V3 extension lives inside [`extension/`](./extension).

```bash
git clone https://github.com/GanjaFarmer/skool-video-downloader.git
cd skool-video-downloader
```

1. Navigate to `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
2. Toggle **Developer mode** on in the top-right corner.
3. Click **Load unpacked** and select the `extension/` directory from this repository.

To verify `manifest.json` references and build a local Chromium `.zip` bundle:

```bash
node scripts/package-extension.mjs
```

The archive is written to `dist/skool-video-downloader-v4.0.31-chromium.zip`.

---

## How the MV3 Pipeline Works

1. **Content-script detection (`content-enhanced-modular.js` + `detectors/`)**  
   On matching Skool and embedded-player frames, modular detectors (`skool-detector.js`, `vimeo-detector.js`, `loom-detector.js`, `wistia-detector.js`, `youtube-detector.js`) inspect active players and surface available resolutions in both the popup and the in-page download manager overlay.
2. **Service-worker coordination (`background-enhanced.js` + `handlers/`)**  
   When you start a download, the MV3 service worker routes the request to the matching provider handler, manages authentication/trial status (`auth.js`, `trial-reservation.js`), and keeps long transfers alive (`sw-keepalive.js`).
3. **Local MP4 remuxing (`offscreen-faststream.html` + `modules/serp-stream-engine/`)**  
   Segmented HLS and DASH streams are assembled inside a Chrome Offscreen Document using SERP Stream Engine 1.1.0 and [Mediabunny](https://mediabunny.dev/) 1.66.0, buffered through IndexedDB (`indexed-db.js`) for large lessons, and written to your Downloads folder via `chrome.downloads`.

No video files ever pass through a third-party conversion server.

---

## Repository Structure

```text
.
├── extension/                       # Load-unpacked Manifest V3 extension root
│   ├── manifest.json                # MV3 manifest (v4.0.31)
│   ├── background-enhanced.js       # Service worker & download coordinator
│   ├── content-enhanced-modular.js  # Classroom & player content script
│   ├── popup.html / popup-enhanced.js
│   ├── offscreen-faststream.html    # Local HLS/DASH remux worker host
│   ├── detectors/                   # Per-provider stream & DOM detectors
│   ├── handlers/                    # Per-provider download & header handlers
│   ├── download-manager/            # In-page progress queue UI
│   ├── auth/                        # Email OTP sign-in & entitlement sync
│   └── modules/                     # HLS/DASH adapters & Mediabunny (MPL-2.0)
├── scripts/
│   └── package-extension.mjs        # Validates manifest & builds Chromium zip
├── CHANGELOG.md
└── LICENSE
```

---

## Permissions Explained

| Permission | Why It Is Required |
| --- | --- |
| `downloads` | Saves completed MP4 files to your browser's default Downloads folder. |
| `activeTab`, `tabs`, `scripting` | Detects active video players on the current Skool classroom tab and injects the progress UI. |
| `storage` | Stores sign-in tokens, extension preferences, and download history locally. |
| `offscreen` | Runs local HLS/DASH-to-MP4 remuxing without blocking the browser tab or hitting service-worker memory limits. |
| `cookies` | Preserves your existing authenticated session when fetching private classroom streams you already have permission to view. |
| `declarativeNetRequestWithHostAccess` | Attaches required `Referer` / `Origin` headers for domain-restricted Vimeo, Wistia, and Skool CDN requests. |

Host permissions are restricted strictly to Skool, its supported video CDNs (Vimeo, Loom, Wistia, YouTube, Bunny, CloudFront), and SERP authentication/update endpoints.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| **No video detected on a lesson page** | Press **Play** on the video for 2–3 seconds so the player initializes its manifest, then reopen the extension popup. |
| **Signed-out prompt appears when clicking Download** | Click **Sign In** in the popup to request a one-time email code and activate your free trial or active plan. |
| **Download stalls near 100% on a long webinar** | Keep the browser open while the offscreen document finishes remuxing the MP4 container; large 1080p lessons can take 10–30 seconds after segment download completes. |
| **Brave shields or ad blockers interfere with Vimeo/Wistia embeds** | Temporarily lower Shields for `skool.com` if CDN playlist requests are blocked by tracker filters. |

For account or billing help, visit [help.serp.store](https://help.serp.store/en/).

---

## License & Third-Party Notices

- SERP extension files are provided under the [SERP Apps Source-Available Distribution License](./LICENSE).
- Bundled **Mediabunny 1.66.0** is licensed separately under **MPL-2.0**; see [`extension/modules/serp-stream-engine/THIRD_PARTY_NOTICES.txt`](./extension/modules/serp-stream-engine/THIRD_PARTY_NOTICES.txt).
- Use this tool responsibly and only with content you are authorized to access and retain for personal offline study.
