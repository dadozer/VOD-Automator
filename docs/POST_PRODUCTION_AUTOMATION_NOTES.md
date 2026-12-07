# Post-Production & YouTube Publishing Automation — Architecture Notes

> **Status:** **Phase 2 Fully Automated (`v6.4.0` – `v6.10.2`)** (Manual Compositor Studio in `v6.3.0`; End-to-End Auto-Composite Pipeline, Load Management & Verified Cleanup in `v6.4.0`; Chat Renderer Studio + `chatpreview` batch handoff in `v6.10.0`; Zero-Copy 10-Bit CUDA & Advanced NVENC Fast-Motion Tuning in `v6.10.2`) · Phase 3 (Automated YouTube Uploading) pinned for future planning
> **Context:** Automating the second half of the Twitch-to-YouTube VOD workflow—taking a stitched gameplay `.mp4` and a rendered chat `.webm`/`.mp4` (`ChatRenderCLI`), compositing them automatically into a finished video without a manual NLE (Premiere / DaVinci / Vegas), optionally cleaning up verified intermediate videos to save NVMe space, generating a YouTube metadata sidecar, and optionally publishing to YouTube in Phase 3.

---

## 1. Workflow Scope & Separation of Concerns

VOD Automator automates **Phase 1 (Acquisition & Preparation)** and **Phase 2 (Headless Automated Compositing + Verified Cleanup + Metadata Sidecar)**:
1. Source-quality HLS/CMAF live or VOD capture (`1080p60 H.264` / `1440p60 HEVC`) with intermediate stitching (`-c copy`, no `-movflags +faststart` rewrite on intermediate fMP4s to reduce NVMe write amplification).
2. Enriched `v2.0-extended` chat + overlay capture and slicing (`0.0s`-normalized `.json`).
3. Rendered chat video generation via `ChatRenderCLI` (with per-game `Width × Height` resolution profiles, including VP9 with alpha `.webm`).
4. **Phase 2 (`v6.3.0` → `v6.4.0`)**: Dedicated **Video Compositor** workspace + automated GPU worker queue (`src/services/compositor.ts`), coordinated with Chat Rendering via `src/services/heavyJobCoordinator.ts`, real-frame FFmpeg preview, per-game overlay/side-by-side placement profiles, frame-locked trimming, untrimmed duration clamping, verified source-video auto-deletion with live task-card overrides, global export folder, and `.youtube.txt` metadata sidecar generation.

```text
┌───────────────────────────┐     ┌─────────────────────────────────────┐     ┌──────────────────────────────┐
│ Phase 1 (Automated)       │     │ Phase 2 (Automated in v6.4.0)       │     │ Phase 3 (Future)             │
│                           │     │                                     │     │                              │
│ • gameplay.mp4 (-c copy)  │────▶│ heavyJobCoordinator + FFmpeg GPU    │────▶│ Resumable Upload + Templated │
│ • rendered_chat.webm/.mp4 │     │ (NVENC HEVC/AV1 / AMF / QSV)        │     │ Metadata / Studio Draft      │
│ • Broadcast Titles.txt    │     │ -c:a copy + verified input cleanup  │     │                              │
│                           │     │ + [Name] - [MMDD]-[Seg] - [Game]    │     │                              │
│                           │     │ + .youtube.txt sidecar              │     │                              │
└───────────────────────────┘     └─────────────────────────────────────┘     └──────────────────────────────┘
```

---

## 2. Phase 2 Implemented Architecture (`v6.3.0` – `v6.10.2`)

### Technical Mechanism & Decisions Locked In
- **VP9 Alpha Preservation**: Automatically forces `-c:v libvpx-vp9` as an input decoder option before `-i rendered_*.webm` so FFmpeg retains full `yuva420p` alpha transparency, while also supporting `--generate-mask` `.mp4` companion files via `alphamerge`.
- **Two Layout Modes + Per-Game Profiles**:
  1. **Transparent Overlay (Default)**: Anchor presets (`Top-Left`, `Top-Right`, `Center-Left`, `Center-Right`, `Bottom-Left`, `Bottom-Right`, `Custom X/Y`), pixel margins, `% of Video Height` scaling (e.g. `65%` = `936px` / `70%` = `1008px` on `1440p`, preserving 1:1 native pixels when matched and scaling proportionally on `1080p`), opacity, and fine-tune sync offset (`±s`). Saved per-game in `config.compositor.gameProfiles`.
  2. **Side-by-Side Canvas**: Optional left/right chat column with gameplay `fit` (letterbox) or `fill` (center-crop) and solid canvas background behind transparent chat.
- **Real-Frame Preview, Frame-Locked Trimming & Untrimmed Tail Clamping**:
  - Single-frame FFmpeg JPEG preview (`POST /api/compositor/preview`) using the exact filter graph + optional Start/End trim applied cleanly to both gameplay and chat inputs.
  - Because `ChatRenderCLI` pads `--ending` (`-e`) strictly at the tail (`Math.ceil(probedVideoDuration) + 1`), untrimmed compositor exports explicitly pass `-t <gameplayDuration>` so any 1–2s trailing chat padding is cleanly truncated at the end without shifting chat sync at the start.
- **Zero-Copy 10-Bit CUDA Encoding, Advanced NVENC Motion Quality & Multi-NVENC Split-Frame (`v6.10.2`)**:
  - Defaults: **`hevc_nvenc`**, **Match Source** resolution (with optional `Force 1440p60` / `Force 1080p60`), **Preset `p6`**, **10-bit HEVC (`-profile:v main10`, `p010le`)**, **`-multipass fullres`**, **`-rc-lookahead 32`**, **`-lookahead_level 2`** (auto-probed for RTX 40/50 Ada/Blackwell), **`-spatial-aq 1 -temporal-aq 1 -aq-strength 10`**, **`-bf 2 -b_ref_mode middle`**, **`-qmax 20`** (clamped `>= cq` in CQ mode), **`-tag:v hvc1`**, **`-c:a copy`**, NVDEC zero-copy CUDA decode + `overlay_cuda` + `scale_cuda=format=p010le`, and **Max Concurrent Jobs = `1`** (configurable `1–3`).
  - A one-click **Apply High-Motion Sweet Spot** button (`CQ 14`, `p6`, `10-bit`, `fullres`, `LA 32`, `Level 2`, `AQ 10`, `2 B-frames`, `Max QP 20`) is available in both **Settings → Compositor & Export → Advanced: NVENC Quality Tuning & GPU Hardware** and **Video Compositor → Per-Job Overrides**.
  - Auto-probes FFmpeg for `hevc_nvenc`, `av1_nvenc`, `h264_nvenc`, AMD AMF, Intel QSV, `libvpx-vp9`, `overlay_cuda`/`scale_cuda`, `-split_encode_mode` (`3`, `2`, `forced`, `auto`, `off`), `-multipass`, `-lookahead_level`, and 10-bit HEVC (`p010le`/`main10`). On driver/FFmpeg rejection, the compositor steps cleanly down (`-lookahead_level` → 10-bit `p010le` → quality extras / split-frame strips) **on the same `cuda_overlay` zero-copy pipeline** before ever downgrading to `nvdec_cpu_overlay` or `cpu_decode`.
  - **MP4 Faststart (`config.compositor.fastStart`, default `true`)**: Relocates the MP4 `moov` atom to the front for mid-upload YouTube processing, reporting an explicit `Finalizing MP4 (moving index to front)...` phase in the Task Queue during the post-encode disk rewrite. Can be disabled globally or per-job to skip the final rewrite on long 10+ hour exports.
- **End-to-End Automated Pipeline (`v6.4.0` – `v6.10.0`)**:
  - **Coupled Triggers**: Per-channel **Auto-composite** checkbox on Livestream Monitor cards (Live & Offline, active in `Video + Chat` mode), global default in **Settings → Capture & Slicing** (`config.compositor.autoComposite`), per-download checkbox in **VOD Browser**, and per-batch toggle in **Chat Renderer Studio (`v6.10.0`)**. Enabling Auto-composite automatically enables Auto-render chat; disabling Auto-render chat disables Auto-composite.
  - **Heavy Job Serialization & Segment-Complete Priority (`src/services/heavyJobCoordinator.ts`)**: Fast `-c copy` stitching remains independent, while CPU-heavy Chat Rendering and GPU-heavy Compositing are serialized by default (`config.compositor.serializeWithChatRender: true`, toggleable in Settings). Multi-segment render batches automatically split into 1 segment per render job when Auto-Composite is active, and ready Compositor jobs preempt queued Chat Renders so **Segment A finishes compositing before Segment B begins rendering chat**.
  - **Verified Source-Input Auto-Deletion (`config.compositor.autoDeleteInputs`, default `false`)**: Applies to all automatic and manual composition jobs (including VOD backfills; defaults OFF on trimmed clip exports for safety). After FFmpeg exits, `compositor.ts` verifies the exported `.mp4` exists, is ≥ 64 KB, and matches the target duration via `ffprobe` before unlinking the gameplay `.mp4`, `rendered_*.webm`/`.mp4`, and optional `_mask` file—always preserving raw chat `.json` archives. Running and queued composite task cards expose a live **Auto-delete inputs** switch (`POST /api/tasks/:taskId/action` with `toggle_auto_delete`) to override deletion mid-job.
- **Standardized Export Filenames, Decimal Stream Numbers & YouTube Sidecar**:
  - Export filenames follow **`[Broadcaster] - [MMDD]-[Segment] - [Game].mp4`** (paired with `.youtube.txt`) in the global export folder (`config.compositor.exportPath`, default `exports/`), decoupled from the templated YouTube title.
  - Supports `{CustomTitle} - {Streamer} Stream {StreamNumber} ({GameLabel} Stream {GameStreamNumber})` in `.youtube.txt` with persistent per-channel and per-game counters (`config.compositor.channelCounters`).
  - Tracks `lastBroadcastFolder` and `lastBroadcastStreamNumber` per channel: single-segment broadcasts emit plain integer stream numbers (`100`), while multi-segment broadcasts from the same folder emit decimal numbers (`100.1`, `100.2`, ...) without double-incrementing `nextStreamNumber`, while incrementing each per-game counter by `+1` per segment.

---

## 3. Phase 3 (Pinned): Automated YouTube Uploading & Policy Constraints

### Technical Capabilities
- **Resumable Chunked Uploads**: Supports up to **256 GB / 12 hours** per video (on phone-verified YouTube channels) with automatic byte-offset resume on transient network drops.
- **Templated Metadata**: Auto-generate video title, description, tags, playlist assignment, and visibility (`Private` / `Unlisted` / `Scheduled` / `Public`).
- **API Quota**: Under Google's updated YouTube Data API v3 structure, `videos.insert` uses its own dedicated **100 uploads/day** bucket rather than exhausting the 10,000-unit general read quota.

### Critical Constraint: YouTube's "Unverified API Project = Locked Private" Policy
Any video uploaded via the official YouTube Data API v3 (`videos.insert`) from an **unverified** Google Cloud project created after July 28, 2020 is automatically flagged by YouTube as **`Locked Private` (Terms of Service — Unverified API Service)**.
- **Crucial detail**: YouTube Studio greys out the visibility selector on `Locked Private` videos—you **cannot** manually switch them to `Public` or `Unlisted` in the browser afterward unless the GCP project passes Google's compliance audit.

### Candidate Phase 3 Paths
| Approach | Summary | Pros | Trade-offs |
| :--- | :--- | :--- | :--- |
| **Path 1: Official YouTube Data API v3 + Audited GCP Project** | Native OAuth2 + `videos.insert` resumable upload using a personal Google Cloud project submitted through Google's free **YouTube API Services Compliance Audit**. | Official API stability, clean headless Windows Service execution, native playlist/scheduling support. | One-time Google compliance review form + demo video required before uploads can go `Public` / `Unlisted`. |
| **Path 2: Persistent Browser Studio Uploader (`Playwright`)** | Automates `studio.youtube.com` inside a dedicated, logged-in local Chromium profile. | Zero GCP setup, **never triggers `Locked Private`**, supports Studio-only controls. | Depends on YouTube Studio DOM selectors. |
| **Path 3: Local Auto-Composite + Sidecar (Active in `v6.4.0`)** | Automates GPU video+chat compositing locally with verified input cleanup and writes `[Broadcaster] - [MMDD]-[Seg] - [Game].youtube.txt` alongside the clean `.mp4` in the global export folder. | Zero YouTube policy/account risk, zero maintenance. | Manual drag-and-drop into `studio.youtube.com`. |
