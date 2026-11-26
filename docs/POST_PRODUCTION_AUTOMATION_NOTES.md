# Post-Production & YouTube Publishing Automation — Investigation Notes

> **Status:** Pinned for future planning (post-`VOD Browser` implementation)
> **Context:** Investigation into automating the second half of the Twitch-to-YouTube VOD workflow—taking a stitched gameplay `.mp4` and a rendered chat `.mp4` (`ChatRenderCLI`), compositing them into a finished video without a manual NLE (Premiere / DaVinci / Vegas), and publishing to YouTube.

---

## 1. Workflow Scope & Separation of Concerns

VOD Automator currently automates **Phase 1 (Acquisition & Preparation)**:
1. Source-quality HLS/CMAF live or VOD capture (`1080p60 H.264` / `1440p60 HEVC`).
2. Enriched `v2.0-extended` chat + overlay capture and slicing (`0.0s`-normalized `.json`).
3. Rendered chat video generation via `ChatRenderCLI` (with per-game `Width × Height` resolution profiles).

The pinned future scope covers **Phase 2 ( Headless Compositing )** and **Phase 3 ( YouTube Publishing )**, which should remain loosely coupled so either stage can be used independently or chained automatically.

```text
┌───────────────────────────┐     ┌───────────────────────────────┐     ┌──────────────────────────────┐
│ Phase 1 (Existing v6.0.0) │     │ Phase 2: Headless Compositor  │     │ Phase 3: YouTube Publisher   │
│                           │     │                               │     │                              │
│ • gameplay.mp4            │────▶│ FFmpeg filter_complex + GPU   │────▶│ Resumable Upload + Templated │
│ • rendered_chat.mp4       │     │ (NVENC / QSV / AMF)           │     │ Metadata / Studio Draft      │
│ • Broadcast Titles.txt    │     │ -c:a copy (lossless audio)    │     │                              │
└───────────────────────────┘     └───────────────────────────────┘     └──────────────────────────────┘
```

---

## 2. Stage A: Headless Video Compositing (Replacing the NLE)

### Technical Mechanism
Standard non-linear editors (Premiere, DaVinci Resolve, Vegas) perform two tasks when combining a full-segment VOD with rendered chat:
1. Spatial layer compositing (overlay or side-by-side canvas layout).
2. Hardware H.264 / HEVC encoding.

Both operations map directly to a single-pass **FFmpeg `filter_complex` pipeline** backed by GPU hardware encoders (`h264_nvenc` / `hevc_nvenc` on NVIDIA, `h264_amf` / `hevc_amf` on AMD, `h264_qsv` / `hevc_qsv` on Intel), while copying the broadcast audio track untouched (`-c:a copy`).

### Candidate Layout Modes to Consider Later
1. **Overlay (Picture-in-Picture) Mode**:
   - Positions `rendered_chat.mp4` at `(X, Y)` coordinates (or anchor corner + margin) on top of gameplay.
   - **Alpha Transparency Support**: When `ChatRenderCLI` renders with `--generate-mask` (or transparent background), FFmpeg's `alphamerge` + `overlay` filters composite crisp floating text and emotes over gameplay without an opaque box, or apply a configurable background opacity.
2. **Side-by-Side / Canvas Layout Mode**:
   - Targets a fixed output canvas (e.g., `1920×1080` or `2560×1440`) where gameplay is scaled/fitted on the left and the rendered chat column occupies the remaining width on the right—preserving 100% of the gameplay frame.
   - Pairs naturally with VOD Automator's existing **per-game Chat Render resolution profiles** (e.g., 16:9 modern games vs. 4:3 retro games).

### Key Engineering Guardrails
- **Dedicated GPU Encode Worker Queue**: Unlike remuxing (`-c copy`, I/O bound, finishes in seconds), compositing a multi-hour 60fps VOD takes several minutes even at `5×–12×` GPU real-time speed (`300–600+ fps`). It must run on a separate single-concurrency background worker queue so live stream segment capture and game-switch remuxing are never delayed.
- **Hardware Encoder Probing**: Auto-detect available hardware encoders (`ffmpeg -encoders` + test encode probe) with configurable quality targets (`CQ / QP`, preset, output resolution) and software `libx264` fallback.
- **Disk Space Headroom**: Pre-check free disk space before starting a multi-gigabyte composite output, with optional cleanup of intermediate `rendered_*.mp4` after verification.

---

## 3. Stage B: Automated YouTube Uploading & Policy Constraints

### Technical Capabilities
- **Resumable Chunked Uploads**: Supports up to **256 GB / 12 hours** per video (on phone-verified YouTube channels) with automatic byte-offset resume on transient network drops.
- **Templated Metadata**: Auto-generate video title (`{Channel}`, `{Game}`, `{Date}`, `{Part}`), description (incorporating `Broadcast Titles.txt` and Twitch VOD attribution), tags, playlist assignment, and visibility (`Private` / `Unlisted` / `Scheduled` / `Public`).
- **API Quota**: Under Google's updated YouTube Data API v3 structure, `videos.insert` uses its own dedicated **100 uploads/day** bucket rather than exhausting the 10,000-unit general read quota.

### Critical Constraint: YouTube's "Unverified API Project = Locked Private" Policy
Any video uploaded via the official YouTube Data API v3 (`videos.insert`) from an **unverified** Google Cloud project created after July 28, 2020 is automatically flagged by YouTube as **`Locked Private` (Terms of Service — Unverified API Service)**.
- **Crucial detail**: YouTube Studio greys out the visibility selector on `Locked Private` videos—you **cannot** manually switch them to `Public` or `Unlisted` in the browser afterward unless the GCP project passes Google's compliance audit.

### Three Candidate Implementation Paths to Choose Between Later

| Approach | Summary | Pros | Trade-offs |
| :--- | :--- | :--- | :--- |
| **Path 1: Official YouTube Data API v3 + Audited GCP Project** | Native OAuth2 + `videos.insert` resumable upload using a personal Google Cloud project submitted through Google's free **YouTube API Services Compliance Audit** (or a legacy pre-July-2020 GCP project). | Official API stability, clean headless Windows Service execution, native playlist/scheduling support, zero browser UI fragility. | One-time Google compliance review form + demo video required before uploads can go `Public` / `Unlisted`. |
| **Path 2: Persistent Browser Studio Uploader (`Playwright`)** | Automates `studio.youtube.com` inside a dedicated, logged-in local Chromium profile. | Zero GCP setup, **never triggers `Locked Private`**, supports Studio-only controls (monetization toggles, end-screens). | Depends on YouTube Studio DOM selectors (may require occasional selector updates if YouTube changes its upload modal). |
| **Path 3: Headless Compositor + Ready-to-Publish Sidecar (`Stage A Only`)** | Automates 100% of GPU video+chat compositing locally and writes a formatted `*.youtube.txt` metadata sidecar (title, description, chapters, tags) next to the final `.mp4`. | Zero YouTube policy/account risk, zero maintenance, still removes ~90% of manual editing/rendering time. | Requires a quick manual drag-and-drop into `studio.youtube.com` in the browser. |

---

## 4. Open Questions to Revisit When Unpinning
1. **Primary Layout Style**: Do your YouTube VODs use **Overlay Chat** (transparent or boxed over gameplay), **Side-by-Side Canvas**, or **per-game switching** between the two?
2. **GPU Hardware**: Which GPU vendor (`NVIDIA NVENC`, `AMD AMF`, `Intel QSV`) runs on the host machine, and what target resolution/bitrate (`1080p60` vs `1440p60` for YouTube's `vp9`/`av1` transcode tier) do you export today?
3. **Preferred YouTube Path**: Path 1 (Audited Official API), Path 2 (Playwright Studio Drafts), or Path 3 (Local Auto-Composite + Metadata Sidecar first, Uploader later)?
