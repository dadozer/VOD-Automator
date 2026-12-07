# VOD Automator

**VOD Automator** (`v6.10.2`) is a local, self-hosted Twitch livestream, chat, and GPU post-production appliance built with Node.js, TypeScript, and React. It monitors up to two Twitch channels simultaneously, includes an on-demand **VOD Browser** for downloading historical broadcasts, chapters, and chat from any channel, captures source-quality video segments (including **1440p60 HEVC / Enhanced Broadcasting CMAF** and **1080p60 H.264 MPEG-TS**) alongside full-spectrum IRCv3 + Twitch Hermes broadcast events (with 1st-party Twitch emotes, Twitch badges, BTTV, FFZ, 7TV, and Giphy emotes embedded directly for offline/archival rendering), pre-populates Frame `0:00` with waiting-room chat and a highlighted Go-Live divider at stream start, supports modular per-channel capture (`Video Only`, `Video + Chat`, or `Chat Only`), automatically slices broadcasts by game category, seamlessly heals recording gaps and late-join openings losslessly from live VODs via keyframe packet-size fingerprinting, includes a full **Chat Renderer Studio** with live PNG/video/VOD-overlay previews powered by `ChatRenderCLI chatpreview`, and automatically composites gameplay + rendered chat into ready-to-upload 10-bit/8-bit MP4 exports with paired `.youtube.txt` metadata sidecars using zero-copy CUDA GPU encoding.

---

## ✨ Key Features

- **Zero-Loss Live Video & Full-Spectrum Chat + Event Capture**
  - Polls Twitch Usher & GraphQL with automatic outage fallback and live-edge lock-on.
  - **Modular Per-Channel Capture (`Video Only` | `Video + Chat` | `Chat Only`):** Configure each monitored channel card prior to going live (or while monitoring is paused) to record video only, both video and chat, or chat only—while preserving automated game switch buffers, 8-hour marathon autosplicing, and 4-mode manual splicing in all modes (`Chat Only` slices execute on a dedicated fast-path without waiting behind active FFmpeg video remuxes).
  - **Dual-WebSocket Event Engine (`v2.0-extended` Schema, 100% Backwards-Compatible):**
    - **WebSocket 1 — Twitch IRCv3 (`wss://irc-ws.chat.twitch.tv:443`):** Captures enriched `PRIVMSG` (First-Time Chatter, Returning Chatter, Highlighted Messages, Threaded Replies, Bits/Cheers, Hype Chat, Gigantified Emotes, Shared Chat), `USERNOTICE` (Subscriptions, Resubs, Gift Subs, Community Mystery Gifts, Raids, Announcements, Watch Streaks), and Moderation (`CLEARCHAT`, `CLEARMSG`, `ROOMSTATE`).
    - **WebSocket 2 — Twitch Hermes Gateway (`wss://hermes.twitch.tv/v1`):** Captures real-time ~1s channel Predictions (`predictions-channel-v1`), Polls (`polls`), Pinned Chat Messages (`pinned-chat-updates-v1`), Channel Point Redemptions (`community-points-channel-v1`), Hype Trains (`hype-train-events-v1`), and Outgoing Raids (`raid`) with server `keepalive` watchdog monitoring, hitless `reconnect` URL migration, and active overlay state carry-over across game splices.
    - **Append-Only NDJSON Live Journals & Unified `ChatSliceCompiler`:** Streams live messages and overlay events into crash-safe `.comments.jsonl` and `.events.jsonl` journals with zero event-loop blocking during 10+ hour broadcasts, compiling clean zero-indexed `.json` archives on demand via `compileChatSlice()`.
    - **One-Shot Pre-Stream Chat Seeding at Frame `0:00` & Go-Live Divider:** Without monitoring offline chat 24/7, takes an on-demand paginated snapshot of recent waiting-room IRCv3 chat (`recent-messages.robotty.de` with Twitch GraphQL `recentChatMessages` supplementation) plus active pre-stream Predictions and Pinned Chat at go-live, dynamically expands further back through chat history on quiet channels to fill the render window, stamps every pre-stream message with a compact relative age prefix (e.g. `[-14m]`, `[-2h 15m]`), prunes pre-stream deleted/timed-out spam, and inserts an explicit `LIVE — Stream went live —` highlighted boundary line before live broadcast messages.
    - **Full `ChatRenderCLI` Integration & Legacy `TwitchDownloaderCLI` Compatibility:** Enriched `PRIVMSG` and `USERNOTICE` entries populate native `user_notice_params`, `bits_spent`, and `event_data` inside `comments[]`, while non-chat moderation and overlay updates reside in top-level `"events": [...]`. Supports all `ChatRenderCLI` flags (`--prediction-mode`, `--poll-mode`, `--pinned-chat-mode`, `--hype-train-mode`, `--moderation-mode`, `--jobs`, `--image-cache-mb`, `--highlight-users`, etc.) with automatic fallback if a legacy binary is used. Automatically includes the monitored channel's broadcaster login in `--highlight-users` when user highlighting is enabled. See [`docs/CHAT_EVENT_SCHEMA_SPEC.md`](docs/CHAT_EVENT_SCHEMA_SPEC.md) for the formal Renderer Integration Specification.

- **Twitch Enhanced Broadcasting (1440p60 HEVC / CMAF), Adaptive Polling & Session Manifests**
  - Automatically advertises `av1,h265,h264` capabilities to Twitch Usher and selects the highest pixel-area, framerate, and bitrate source stream.
  - **Adaptive 1440p/CMAF Live Polling:** Polls fMP4 / opaque-URL live playlists every `1300ms` (vs. `2000ms` for standard TS) with stepped transient error backoff (`1.0s → 1.8s → 3.5s → 6.0s`) to prevent brief ISP hiccups from rolling off Twitch's tight ~10-second 1440p playlist window.
  - Automatically upgrades CloudFront VOD backfills to `/chunked/index-dvr.m3u8` (1440p60 HEVC) even when unauthenticated tokens cap master manifests at 1080p60.
  - Persists authoritative `session_manifest.json` (container/codec track metadata) and append-only `segments.jsonl` (exact `#EXTINF` durations and `EXT-X-PROGRAM-DATE-TIME` anchors) per recording folder, strictly isolating live (`init.mp4`) and VOD (`vod_init.mp4`) CMAF initialization headers.
  - Uses local system dates (`YYYY-MM-DD`) for broadcast folders and exported filenames, and omits `-movflags +faststart` on intermediate stitched fMP4 segments to minimize NVMe write amplification.

- **Automated Game Category Slicing & Transition Buffering**
  - Detects game changes mid-broadcast, applies a configurable leading/trailing buffer (default: `5 minutes` on both sides), and automatically remuxes completed game segments in the background while live recording continues.
  - **Subathon / Extended Stream Autosplice:** Automatically splits single-game marathon broadcasts (e.g., at the 8-hour mark once a game hits 9 hours) with zero dropped frames.

- **3-Tab Live Manual Video Splice (5 Workflows)**
  - Organized into **Fix / Adjust**, **Split & Transition**, and **Clips** inside the Live Splice modal so every mid-stream edge case is one click away:
    1. **Prepend Previous Segment onto Current (`v6.8.0`):** Recover when a broadcaster started in the wrong Twitch category and switched late—absorbs unexported prior segments in memory, or losslessly prepends an already-exported dead segment onto the front of the current game (automatically cancelling any superseded render/composite jobs on the dead segment and cleaning up superseded files once the merged output is verified).
    2. **Append Extension to Previous Game:** Stitch extra post-switch footage onto the previous game segment and advance the current game's start boundary.
    3. **Split Game into New Part / Chapter:** Finalize the current segment immediately and start Part `N+1` with leading buffer preserved.
    4. **End Current Game & Await Next Category Switch:** Finalize and stitch the outgoing game immediately (with a configurable leading buffer override defaulting to `2x` buffer time) while recording upcoming footage into a pending segment (`[Previous Game] Part 2`) that automatically adopts the new game name once the broadcaster updates their Twitch category. Includes a **"Subsume entire current game into next category"** suboption to merge the entire current segment cleanly into the upcoming category without splitting.
    5. **Extract Standalone Highlight / Clip:** Non-destructively export the whole current game so far or the last `X` minutes without interrupting the master recording.

- **Seamless Live-Only VOD Gap Healing & Single-File Late-Join Merging (`v6.9.0`)**
  - **Lossless Keyframe Packet-Size Fingerprinting (`src/services/seamlessBridge.ts`):** Works across all resolutions and containers (1440p HEVC/H.264 CMAF, 1080p60 CMAF, classic MPEG-TS). Downloads only the minimal live VOD segments overlapping a gap or late-join seam, verifies 100% codec/profile/resolution/extradata/audio parity (`checkCodecParity`), matches byte-exact IDR keyframe `pkt_size` sequences (`findKeyframeSequenceMatch`), trims losslessly on exact keyframe boundaries, and re-probes the trimmed bridge before marking it ready—with zero re-encoding.
  - **Automatic Short-Gap Healing (`< 5m`) & Large-Gap Prompt (`≥ 5m`):** Brief network blips, restarts, or sleep gaps under 5 minutes auto-heal silently in the background while live (displayed via compact status badges on the live monitor card). Gaps of 5+ minutes show a 60-second prompt defaulting to **Seamless Live-VOD Patch** (preserving all pre-gap live footage, never deleting Live Part A). If encoder settings changed mid-gap so lossless parity fails, it safely falls back to live stitching with `gapAdjustments` chat timestamp compensation.
  - **Strict Live-Only Anti-Muting Protection:** Automatic VOD gap downloads run **only while the broadcast is actively online**. If the stream enters offline grace or stops before Twitch's live VOD publishes past the gap, pending auto-patches abort immediately so post-stream copyright-muted VOD audio is never downloaded automatically.
  - **Seamless Single-File Late-Join Recovery:** Preserves the 3-option mid-stream join prompt (**Full VOD**, **Current Game Only**, or **No Backfill**, with 60s AFK auto-select). Choosing Option 1 or Option 2 seamlessly prepends the missed opening onto the active live game into **one continuous `.mp4` + unified `.json`** (and on multi-game `Full VOD`, cleanly exports prior completed chapters as standalone game files while attaching the current chapter's opening onto live).
  - **OS Sleep Prevention & Wake Recovery (`src/services/powerGuard.ts`):** Keeps Windows awake during active recordings and automatically reconnects IRC/Hermes sockets, runs surgical VOD chat gap-fills, refreshes expired Usher playlists, and triggers seamless gap healing if OS sleep still occurs.

- **On-Demand `VOD Browser` (Replaces Standalone `TwitchDownloader` VOD Lookups)**
  - One-click quick-select buttons for monitored channels plus instant lookup for any Twitch channel handle (`Archives`, `Highlights`, `Uploads`) or direct Twitch VOD URL / ID.
  - Inspects multi-game VOD chapters inline, flags broadcasts that are currently live or already saved locally in `savePath`, and downloads **Full VODs**, **Selected Game Chapters**, or **Custom Timestamp Ranges** (`Video + Chat`, `Video Only`, or `Chat Only`) with optional **Auto-Render Chat** (using per-game resolution profiles) and **Auto-Composite Video + Chat** (in `Video + Chat` mode).

- **Chat Renderer Studio & Live `chatpreview` Engine (`v6.10.0`)**
  - **Dedicated Full-Tab Workspace (`Chat Renderer`):** Replaces the legacy monitor modal with a studio workspace featuring a recorded archive folder browser (with fast 4 KB header scanning, codec/HEVC tags, paired video & existing render badges, plus an external `.json` path loader), multi-file batch queue with per-file `Width × Height` overrides, and an **Auto-Composite** toggle to hand completed batch renders straight into the GPU Compositor.
  - **Live Multi-Mode Preview Canvas (`ChatRenderCLI chatpreview`):** Generate instant static **PNG snapshots** or **3–15s browser-playable video clips** (alpha WebM or ultrafast H.264 MP4) at `Smart Auto`, `%`, or exact timestamps—plus a zero-file **Sample Chat** mode for theme tuning before recording and a synced **VOD Frame Overlay** mode (`--raw-alpha` + FFmpeg frame extraction synced to the CLI's reported `[PREVIEW] start=` timestamp with live Compositor anchor/height/opacity controls). Supports auto-preview debouncing, single-flight cancellation (`--ipc-control` `CANCEL`), and a collapsible CLI command inspector.
  - **Full 4-Tab Override Inspector (`Canvas & Output`, `Typography & Colors`, `Emotes & Spacing`, `Overlays & Moderation`):** Override any `ChatRenderConfig` option, trim window (`-b`/`-e`), sync offset, or custom output filename for the current preview/batch via the shared `buildChatRenderCliArgs()` builder (1:1 parity with full renders) without mutating global settings—or save changes back via **Save to Global Defaults** or **Save Game Profile**.
  - **Per-Game Chat Render Resolution Profiles:** Configure custom `Width × Height` overrides for specific Twitch categories in **Settings → Chat Rendering**, inside the **Chat Renderer** tab, or by clicking the active game badge directly on a live broadcast card. Automatically applied by mid-stream, end-of-stream, VOD backfill, VOD Browser, and batch renders alongside codec-specific sync presets (`-2.5s` for H.264 1080p, `-7.5s` for HEVC 1440p) and long-broadcast clock drift compensation.

- **Automated & Headless GPU Video Compositor (`v6.4.0` – `v6.10.2`)**
  - **End-to-End Automated Compositing:** Enable **Auto-composite** per broadcaster directly on Livestream Monitor cards (coupled with **Auto-render chat**, active in `Video + Chat` mode), set a global default in **Settings → Capture & Slicing**, or toggle it per download in the **VOD Browser** or **Chat Renderer**. Whenever a segment finishes rendering chat, VOD Automator automatically queues GPU compositing using the matched per-game layout profile.
  - **Heavy Job Load Management & Segment-Complete Ordering:** Fast `-c copy` video stitching runs independently, while CPU-heavy Chat Rendering and GPU-heavy Compositing are serialized by default (`serializeWithChatRender`, configurable in **Settings → Compositor & Export**) with priority given to ready Compositor jobs. Multi-segment render batches automatically split per segment when Auto-Composite is active so **Segment A finishes compositing before Segment B begins chat rendering**, preventing CPU/RAM/NVMe contention and freeing disk space sooner.
  - **Verified Source-Input Auto-Deletion & Live Task-Card Override:** Enable **Auto-delete source gameplay & rendered chat videos after verified composite** in **Settings → Compositor & Export** (default OFF; applies to all automatic and manual jobs, including VOD backfills, while defaulting OFF on trimmed clip exports for safety). Before removing any source gameplay `.mp4`, `rendered_*.webm`/`.mp4`, or optional `_mask`, VOD Automator verifies the exported `.mp4` exists, exceeds minimum size, and matches expected duration via `ffprobe`—always preserving raw chat `.json` archives. Every running or queued composite task card includes a live **Auto-delete inputs** switch so you can override cleanup mid-job.
  - **Zero-Copy CUDA 10-Bit Encoding & Advanced NVENC Fast-Motion Tuning (`v6.10.2`):** Supports `hevc_nvenc`, `av1_nvenc`, `h264_nvenc`, AMD AMF, Intel QSV, and software fallback (`libx265`/`libx264`), with zero-copy NVDEC → `overlay_cuda` → `scale_cuda=format=p010le` **10-bit HEVC/AV1 (`main10`)** entirely in GPU VRAM, **Full-Res Multipass (`-multipass fullres`)**, **Lookahead (`-rc-lookahead 0–32`)**, auto-probed **Lookahead Level (`-lookahead_level 0–3` on RTX 40/50)**, **AQ Strength (`-aq-strength 1–15`)**, **B-Frames (`-bf 0–4`)**, **Max QP Cap (`-qmax`)**, Multi-NVENC Split-Frame Encoding (`3 Strips`, `2 Strips`, `Driver Forced`, `Driver Auto`), and a one-click **Apply High-Motion Sweet Spot** preset in both Settings and Per-Job Overrides—with tiered automatic fallback (dropping `lookahead_level`, then 10-bit, then split-frame/extras on CUDA before ever falling back to CPU overlay). Automatically preserves `yuva420p` alpha transparency on VP9 `.webm` chat videos (`-c:v libvpx-vp9`) and supports `--generate-mask` companion files via `alphamerge`.
  - **Layout Modes, Real-Frame Preview & Frame-Locked Trimming:** Choose **Transparent Overlay** (7 anchor presets + custom X/Y, `% of Video Height` / native / `%` scaling, opacity, and fine-tune sync offset) or **Side-by-Side Canvas** (`fit` or `fill` gameplay with solid chat backing), save per-game placement profiles, preview single rendered frames via FFmpeg before queueing, and optionally trim start/end timestamps. Untrimmed exports automatically clamp `-t` to the probed gameplay video duration so any 1–2s trailing chat render padding is cleanly trimmed off the tail without shifting sync.
  - **Configurable MP4 Faststart & Progress Reporting:** **MP4 Faststart** (`-movflags +faststart`, enabled by default) relocates the MP4 `moov` atom to the front so YouTube can begin processing mid-upload, while showing an explicit **`Finalizing MP4 (moving index to front)...`** progress state during the post-encode rewrite pass. Can be disabled globally in Settings or per-job to skip the final disk rewrite on multi-hour exports.
  - **Standardized Export Filenames & Decimal Stream Counters:** Exports save to your global `exportPath` (default `exports/`) as `[Broadcaster] - [MMDD]-[Segment] - [Game].mp4` alongside a paired `.youtube.txt` sidecar containing your templated YouTube title, description, and tags. Persistent per-channel and per-game counters automatically format single-segment broadcasts as plain integers (`100`) and multi-segment broadcasts from the same folder with decimal segment numbers (`100.1`, `100.2`, ...) while incrementing each per-game counter by `+1` per segment. See [`docs/POST_PRODUCTION_AUTOMATION_NOTES.md`](docs/POST_PRODUCTION_AUTOMATION_NOTES.md) for full Phase 2 architecture notes.

- **Unified Pipeline Cards, Pause/Resume Queue Controls & Storage Safety**
  - **Unified Multi-Stage Task Cards (`Remux → Chat Render → GPU Composite`):** Tracks each segment through its full lifecycle on one card, with cooperative **Pause / Resume** for individual active jobs or the entire heavy-job queue and full child process-tree teardown (`src/services/processControl.ts`) on cancellation or stall timeouts so no orphaned `ffmpeg.exe` processes remain.
  - Push-based **Server-Sent Events (`GET /api/events`)** stream instant live session state, gap-heal progress, task updates, and log entries to the React dashboard with automatic HTTP polling fallback if a reverse proxy buffers streams.
  - One-click `install.bat` compiles the production bundle (`dist/server.js`) and registers **VOD Automator** as a native Windows Service (`node-windows`) running on `http://localhost:3000`.
  - Pre-flight and periodic 5-minute disk space checks warn at `< 20 GB` free and gracefully finalize/seal recordings at `< 5 GB` free to prevent disk exhaustion.
  - Real-time **System Log** with configurable verbosity (`Minimal`, `Standard`, `Verbose`, `Debug`), keyword search, category filters (`Errors & Warnings`, `Video & Stitch`, `Chat & Render`), and one-click **Open Folder** actions across all completed tasks.

---

## 🛠️ Prerequisites

1. **Operating System:** Windows 10/11 (primary target for Windows Service, NVIDIA NVENC, & `ChatRenderCLI.exe` / `TwitchDownloaderCLI.exe`), macOS, or Linux.
2. **Node.js:** `v20+` (LTS recommended).
3. **ChatRenderCLI / TwitchDownloaderCLI & FFmpeg:**
   - Place `ChatRenderCLI.exe` (or `TwitchDownloaderCLI.exe`) in `C:\TwitchDownloader\`, `C:\ChatRenderCLI\`, or inside `./TwitchDownloader/` / `./ChatRenderCLI/` in the project root (or configure a custom path in **Settings → Render: Video & Output**).
   - If `ffmpeg` / `ffprobe` are not already in the same folder as the CLI binary or on your system `PATH`, VOD Automator will automatically invoke `<CLI> ffmpeg -d` on first stitch to download it.

---

## 🚀 Quick Start

### Option A: Windows Background Service (Recommended on Windows)
1. Clone or extract this repository to a permanent folder on your machine.
2. Right-click **`install.bat`** and select **Run as administrator** (or double-click—it will automatically request elevation).
3. `install.bat` will:
   - Back up any existing `config.json`,
   - Install npm dependencies and compile the frontend + backend bundle (`dist/server.js`),
   - Register and start the **`VOD Automator`** Windows background service.
4. Open **`http://localhost:3000`** in your browser.
5. To remove the Windows Service later, run **`uninstall.bat`**.

### Option B: Manual / Cross-Platform CLI Execution
```bash
# 1. Install dependencies
npm install

# 2. Build frontend & bundled server
npm run build

# 3. Start production server on http://localhost:3000
npm start
```
For local development:
```bash
npm run dev
```

---

## ⚙️ Configuration Guide

Open **`http://localhost:3000`** and navigate to the **Settings** tab (or copy `config.example.json` to `config.json`):

1. **Browser OAuth Token (Optional, Recommended for 1440p60 & Ad-Free Capture):**
   - Log into `twitch.tv` in your browser, open Developer Tools (`F12` → **Application** / **Storage** → **Cookies**), copy the 30-character value of the `auth-token` cookie, and paste it into **Settings → Connections & Storage → Browser OAuth Token**.
   - Updating `Browser OAuth Token` or `Browser Client ID` in Settings immediately refreshes active HLS media playlists (`refreshMediaPlaylist`) and active Hermes live overlay sockets (`refreshLiveChatAuth`). If a token ever expires (`HTTP 401/403`), VOD Automator logs a warning and seamlessly falls back to unauthenticated capture so recordings never stall.
2. **Monitored Channels (Up to 2 Concurrent Streams):**
   - Enter comma-separated Twitch handles in **Settings → Connections & Storage**, or click any paused `@channel` handle directly on the **Livestream Monitor** dashboard to edit it in place.
3. **Save Path & Export Path:**
   - **Save Path:** Defaults to `downloads` (anchored to `<project_root>/downloads`), or provide any absolute path (e.g., `D:\TwitchVODs`).
   - **Compositor Export Path:** Defaults to `exports` (anchored to `<project_root>/exports`), configurable in **Settings → Connections & Storage**.
4. **Game Switch Buffer & Reconnect Grace Period:**
   - **Game Switch Buffer (Default: `5 mins`):** Extra footage retained before and after a category change so game transitions are never cut abruptly.
   - **Reconnect Grace Period (Default: `5 mins`):** How long to wait during a brief streamer disconnect before automatically finalizing the broadcast.
5. **Automation & Quality Defaults:**
   - Configure **Auto-render chat** and **Auto-composite** defaults in **Settings → Capture & Slicing** (or toggle them per broadcaster on Livestream Monitor cards).
   - Configure GPU encoder, bitrate/CQ, preset (`p6` recommended), **Advanced NVENC Motion Quality** (10-bit HEVC/AV1, `fullres` multipass, lookahead, lookahead level, AQ strength, B-frames, Max QP cap, and the one-click **High-Motion Sweet Spot** preset), Multi-NVENC Split-Frame mode, **MP4 Faststart**, **Serialize Chat Render & GPU Compositor**, **Auto-delete source inputs**, default overlay/side-by-side placement, and YouTube `.youtube.txt` templates in **Settings → Compositor & Export**.

---

## 📂 Output Directory Structure

Raw recordings and intermediate chat renders are saved per broadcast under your configured `savePath`, while finished composited videos and `.youtube.txt` sidecars are written to your global `exportPath`:

```text
downloads/
└── <channel>_<YYYY-MM-DD>_<streamId>/
    ├── 1_<game_one>_<YYYY-MM-DD>.mp4                  # Stitched live video for Game 1 (includes any lossless gap bridges & late-join VOD head)
    ├── 1_<game_one>_<YYYY-MM-DD>.json                 # Paired, zero-indexed v2.0-extended chat JSON (always preserved)
    ├── rendered_1_<game_one>_<YYYY-MM-DD>.webm        # Rendered chat overlay video (auto-deleted after verified composite if enabled)
    ├── vod_1_<prior_chapter>_<YYYY-MM-DD>.mp4         # Standalone prior chapter (if multi-game Full VOD late-join was selected)
    ├── <game>_vod_backfill_<YYYY-MM-DD>.mp4           # Standalone fallback VOD backfill (only if late-join codec/keyframe parity failed)
    ├── clip_<game>_5m_<YYYY-MM-DD>_<HHMMSS>.mp4       # Non-destructive highlight clip (if extracted mid-stream)
    ├── session_manifest.json                          # Authoritative live & VOD codec/container track manifest
    ├── segments.jsonl                                 # Append-only HLS/CMAF segment ledger (#EXTINF durations & PDT)
    ├── Broadcast Titles.txt                           # Timestamped log of stream title changes
    └── failed_segments.txt                            # Diagnostic log of any expired or unrecoverable HLS segments

exports/
├── <Broadcaster> - <MMDD>-1 - <Game One>.mp4          # Final GPU-composited video (e.g., Streamer - 1201-1 - Elden Ring.mp4)
└── <Broadcaster> - <MMDD>-1 - <Game One>.youtube.txt  # Templated YouTube title (with Stream 100 or 100.1), description & tags
```
*(During live capture, chat messages and Hermes overlay events stream append-only to `.comments.jsonl` and `.events.jsonl` before sealing into final `.json` archives. Temporary `seq_*.ts`, `vod_seq_*.ts`, `gap_bridge_*.mp4`, and `latejoin_bridge_*.mp4` files are automatically cleaned up once their corresponding `.mp4` container is stitched and verified via `ffprobe`, while preserving any gap bridge still needed by the next game's leading buffer.)*

---

## 🏗️ Project Architecture

```text
├── server.ts                         # Express HTTP server, single-instance lock (app.lock), crash guards & Vite middleware
├── src/
│   ├── App.tsx                       # Root dashboard shell orchestrating views, modals & live SSE state
│   ├── types.ts                      # Shared TypeScript contracts (Config, CompilationJobSpec, CompositorJobRequest, etc.)
│   ├── api/
│   │   └── client.ts                 # Typed frontend REST API client for control, splice, render, compositor & config routes
│   ├── hooks/
│   │   └── useTelemetryStream.ts     # EventSource (/api/events) SSE hook with automatic HTTP polling fallback
│   ├── utils/
│   │   └── formatters.ts             # Shared formatting & game-profile matching utilities
│   ├── components/
│   │   ├── Sidebar.tsx               # Navigation rail, live SSE badge, disk health & workspace switching
│   │   ├── LivestreamMonitorView.tsx # Channel cards, inline handle editing, auto-render/auto-composite toggles & capture status
│   │   ├── VodBrowserView.tsx        # On-demand channel/URL VOD catalog, chapter/timestamp slicer & auto-composite downloads
│   │   ├── ChatRendererView.tsx      # Full-tab Chat Renderer Studio with archive browser, live PNG/video/VOD-overlay preview & batch queue
│   │   ├── chatRenderer/             # ChatRenderInspector (4-tab full styling/overlay/trim override inspector)
│   │   ├── CompositorView.tsx        # Video + Chat compositor studio, real-frame preview, NVENC motion quality overrides & YouTube metadata editor
│   │   ├── TaskQueuePanel.tsx        # Unified pipeline & task queue cards with pause/resume, live auto-delete override & cancel controls
│   │   ├── SettingsView.tsx          # Searchable 6-section Settings workspace (Connections, Capture, Chat Render/Style, Compositor, Tools)
│   │   ├── settings/                 # Modular Settings sections (ConnectionsCapture, ChatRender, CompositorTools & SettingsPrimitives)
│   │   ├── SystemLogView.tsx         # Real-time log viewer with verbosity selector, search & category filtering
│   │   └── modals/                   # SpliceModal, TaskRenderModal, QuickGameProfileModal, RecoverFolderModal & ConfirmModals
│   ├── routes/
│   │   └── api.ts                    # REST control + /api/vods/* + /api/chat-render/* + /api/compositor/* routes + GET /api/events SSE stream
│   └── services/
│       ├── download.ts               # Live monitoring loop, adaptive 1440p/CMAF polling, gap dispatch, game switch & manual splice coordinator
│       ├── seamlessBridge.ts         # Lossless live-only VOD gap healing, codec parity checks, IDR keyframe pkt_size fingerprinting & late-join bridging
│       ├── vodBackfill.ts            # Mid-stream & downtime VOD playlist backfill downloader with seamless overlap targeting & offline guards
│       ├── vodBrowser.ts             # Standalone VOD Browser catalog search, local folder matcher & multi-slice downloader
│       ├── video.ts                  # Typed CompilationJobSpec worker queue, fMP4/MPEG-TS remuxer, lossless bridge/prepend concat & chat_only fast-path
│       ├── chat.ts                   # Live IRCv3 WebSocket, append-only .jsonl journals, VOD chat GQL & ChatRenderCLI runner with per-job overrides
│       ├── chatRenderArgs.ts         # Shared pure CLI flag builder guaranteeing 1:1 flag parity between chatrender and chatpreview
│       ├── chatPreview.ts            # ChatRenderCLI chatpreview runner, archive header scanner, VOD frame extractor & managed preview media store
│       ├── compositor.ts             # Headless GPU FFmpeg compositor queue (10-bit zero-copy CUDA, NVENC tuning, fallbacks, verified cleanup & sidecars)
│       ├── heavyJobCoordinator.ts    # Zero-circular-dependency coordinator serializing Chat Render & GPU Compositor with segment-complete priority
│       ├── processControl.ts         # Cross-platform cooperative pause/resume, CLI capability probing (IPC / chatpreview) & process-tree teardown
│       ├── powerGuard.ts             # Windows sleep prevention (SetThreadExecutionState) & post-sleep OS wake recovery dispatcher
│       ├── preStreamChat.ts          # One-shot go-live waiting-room IRC/GQL snapshot, Frame 0:00 seed & Go-Live divider
│       ├── hermesClient.ts           # Twitch Hermes WebSocket client (wss://hermes.twitch.tv/v1) for 1s live overlays
│       ├── chatCompiler.ts           # Unified ChatSliceCompiler (offset normalization, clock drift scaling & overlay carry-over)
│       ├── sessionManifest.ts        # Authoritative session_manifest.json & append-only segments.jsonl ledger
│       ├── twitch.ts                 # Twitch GraphQL & Usher playlist resolution (1440p60 HEVC sorting & CloudFront VOD upgrade)
│       ├── emotes.ts                 # 1st-party Twitch, 7TV, BetterTTV, FrankerFaceZ & Giphy emote/badge embedding
│       ├── ffmpeg.ts                 # FFmpeg/FFprobe binary resolution, GPU encoder/10-bit/lookahead_level probing & container duration probing
│       ├── osExplorer.ts             # Native OS folder launcher & explorer integration
│       ├── configRepository.ts       # Atomic config.json persistence, legacy path self-healing & game/compositor profile resolution
│       ├── sessionRepository.ts      # Debounced state.json persistence, bridge state recovery & bounded log rotation (system.log)
│       ├── eventBus.ts               # Push telemetry broadcaster (snapshot, log, tasks, config, sessions) for SSE clients
│       └── state.ts                  # Unified state facade coordinating configRepository, sessionRepository & eventBus
├── docs/
│   ├── CHAT_EVENT_SCHEMA_SPEC.md     # Formal v2.0-extended JSON schema & C# System.Text.Json integration spec for ChatRenderCLI
│   ├── POST_PRODUCTION_AUTOMATION_NOTES.md # Phase 2 automated compositor architecture, 10-bit NVENC tuning & Phase 3 YouTube upload notes
│   └── td_readme.md                  # Upstream TwitchDownloaderCLI reference documentation
├── scripts/
│   ├── install-service.js            # Windows Service registration wrapper (node-windows -> dist/server.js)
│   └── uninstall-service.js          # Windows Service uninstaller
├── config.example.json               # Reference configuration template with current v6.10.2 defaults
├── install.bat                       # Elevated one-click Windows installer & updater
└── uninstall.bat                     # Elevated one-click Windows service uninstaller
```
