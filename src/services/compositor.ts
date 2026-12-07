import fs from "fs";
import path from "path";
import os from "os";
import { spawn, ChildProcess } from "child_process";
import checkDiskSpace from "check-disk-space";
import {
  state,
  addLog,
  getLogVerbosity,
  updateTask,
  updatePipelineStage,
  removeTask,
  cleanChannelName,
  normalizeGameSlug,
  getResolvedSavePath,
  getResolvedExportPath,
  getCompositorProfileForGame,
  sanitizeCompositorConfig,
  sanitizeCompositorLayout,
  saveConfigAtomic,
  formatLocalDateYYYYMMDD,
} from "./state";
import { VALID_COMPOSITOR_ENCODERS } from "./configRepository";
import { ensureFfmpeg, probeMediaInfo, probeCompositorEncoders, formatCommandForLog } from "./ffmpeg";
import { emitTasksDelta } from "./eventBus";
import {
  registerCompositorCoordinator,
  registerAutoCompositeHandler,
  isChatRenderBlockingCompositor,
  isProcessingQueuePaused,
  setProcessingQueuePaused,
  notifyHeavyJobIdle,
  type AutoCompositeSegmentRequest,
} from "./heavyJobCoordinator";
import {
  suspendProcessByPid,
  resumeProcessByPid,
  forceKillProcessTree,
} from "./processControl";
import { refreshPowerGuard } from "./powerGuard";
import type {
  CompositorEncoder,
  CompositorFolderScanResult,
  CompositorJobRequest,
  CompositorLayoutSettings,
  CompositorMediaMetadata,
  CompositorMediaPair,
  CompositorMetadataPayload,
  CompositorPreviewRequest,
  CompositorPreviewResponse,
  CompositorResolutionMode,
} from "../types";

const ALLOWED_VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".ts"]);
const ALLOWED_CHAT_EXTS = new Set([".webm", ".mp4", ".mkv", ".mov"]);
const VALID_PRESETS = new Set([
  "p1",
  "p2",
  "p3",
  "p4",
  "p5",
  "p6",
  "p7",
  "ultrafast",
  "superfast",
  "veryfast",
  "faster",
  "fast",
  "medium",
  "slow",
  "speed",
  "balanced",
  "quality",
]);

interface QueuedCompositeJob {
  taskId: string;
  pipelineTaskId?: string;
  req: CompositorJobRequest;
  outputVideoPath: string;
  outputSidecarPath?: string;
  deleteInputsAfterComposite: boolean;
}

interface ActiveCompositeController {
  taskId: string;
  job: QueuedCompositeJob;
  child: ChildProcess;
  isPaused: boolean;
  isFinalizing: boolean;
  pausedAtMs: number | null;
  totalPausedMs: number;
  lastDetail: string;
  lastPercent: number | null;
  onResumed?: () => void;
}

const compositeQueue: QueuedCompositeJob[] = [];
const activeCompositeProcesses = new Map<string, ChildProcess>();
const activeCompositeControllers = new Map<string, ActiveCompositeController>();
const compositeJobsByTaskId = new Map<string, QueuedCompositeJob>();
const cancelledCompositeTasks = new Set<string>();

function toEven(n: number, min = 2): number {
  const rounded = Math.max(min, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function formatDurationShort(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0s";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function formatSizeShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

/**
 * Validates that an input media path exists, is a regular file, has no null bytes,
 * and matches the allowed media container extension allowlist.
 */
export function validateMediaFilePath(
  rawPath: unknown,
  allowedExts: Set<string>,
  label = "Media file"
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error(`${label} path is required.`);
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid ${label.toLowerCase()} path.`);
  }
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  const resolved = path.resolve(cleaned);
  const ext = path.extname(resolved).toLowerCase();
  if (!allowedExts.has(ext)) {
    throw new Error(`Unsupported ${label.toLowerCase()} extension "${ext || "none"}".`);
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`${label} not found: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`${label} is not a regular file: ${resolved}`);
  }
  return resolved;
}

/**
 * Sanitizes a YouTube title or custom name into a clean, Windows- and POSIX-safe filename stem.
 */
export function sanitizeExportFilename(rawName: string): string {
  const cleaned = (rawName || "")
    .replace(/\.mp4$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 180)
    .trim();

  if (!cleaned || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `composited_vod_${Date.now()}`;
  }
  return cleaned;
}

/**
 * Extracts the 1-based stream segment number from a recording base filename
 * (e.g. `2_elden_ring_2026-12-01` -> 2, `game_vod_backfill_part1_2026-12-01` -> 1).
 */
export function extractSegmentNumberFromBase(baseName: string): number {
  const leadMatch = (baseName || "").match(/^(\d+)_/);
  if (leadMatch) {
    const n = parseInt(leadMatch[1], 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  const partMatch = (baseName || "").match(/_part_?(\d+)(?:_|$)/i);
  if (partMatch) {
    const n = parseInt(partMatch[1], 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return 1;
}

/**
 * Formats a YYYY-MM-DD stream date string into MMDD (e.g. `2026-12-01` -> `1201`).
 */
export function formatStreamDateMmdd(streamDate?: string): string {
  const m = (streamDate || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[2]}${m[3]}`;
  const now = new Date();
  return `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * Builds the default compositor export filename stem:
 * `[broadcaster name] - [MMDD date]-[stream segment number] - [game name]`
 */
export function buildDefaultCompositeExportName(params: {
  broadcasterName?: string;
  streamDate?: string;
  segmentNumber?: number;
  gameName?: string;
}): string {
  const broadcaster = (params.broadcasterName || "").trim() || "Streamer";
  const mmdd = formatStreamDateMmdd(params.streamDate);
  const segNum =
    typeof params.segmentNumber === "number" &&
    Number.isFinite(params.segmentNumber) &&
    params.segmentNumber >= 1
      ? Math.floor(params.segmentNumber)
      : 1;
  const game = (params.gameName || "").trim() || "Gameplay";
  return sanitizeExportFilename(`${broadcaster} - ${mmdd}-${segNum} - ${game}`);
}

function resolveConfinedUniqueOutputPath(
  exportDir: string,
  baseName: string,
  ext: string
): string {
  const normalizedDir = path.resolve(exportDir);
  const safeBase = sanitizeExportFilename(baseName);

  const ensureConfined = (candidatePath: string): string => {
    const resolved = path.resolve(candidatePath);
    const prefix = normalizedDir.endsWith(path.sep) ? normalizedDir : `${normalizedDir}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
      throw new Error("Resolved export path escapes the configured export directory.");
    }
    return resolved;
  };

  let candidate = ensureConfined(path.join(normalizedDir, `${safeBase}${ext}`));
  if (!fs.existsSync(candidate)) return candidate;

  for (let i = 2; i <= 999; i++) {
    candidate = ensureConfined(path.join(normalizedDir, `${safeBase} (${i})${ext}`));
    if (!fs.existsSync(candidate)) return candidate;
  }
  return ensureConfined(path.join(normalizedDir, `${safeBase}_${Date.now()}${ext}`));
}

function readChatJsonHeaderMeta(jsonPath: string): {
  gameName?: string;
  streamerName?: string;
  streamDate?: string;
  vodId?: string;
} {
  try {
    const fd = fs.openSync(jsonPath, "r");
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
      const head = buf.toString("utf8", 0, bytesRead);
      const gameMatch = head.match(/"game"\s*:\s*"([^"]*)"/);
      const streamerMatch = head.match(/"streamer"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]*)"/);
      const createdMatch = head.match(/"created_at"\s*:\s*"([^"]*)"/);
      const vodIdMatch = head.match(/"video"\s*:\s*\{[^}]*"id"\s*:\s*"?(\d+)"?/);
      return {
        gameName: gameMatch?.[1]?.trim() || undefined,
        streamerName: streamerMatch?.[1]?.trim() || undefined,
        streamDate: createdMatch?.[1] ? formatLocalDateYYYYMMDD(createdMatch[1]) : undefined,
        vodId: vodIdMatch?.[1]?.trim() || undefined,
      };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  } catch {
    return {};
  }
}

function readBroadcastTitlesFile(folderPath: string): {
  titles: string[];
  chaptersText?: string;
  vodId?: string;
  streamDate?: string;
  channelDisplayName?: string;
} {
  const titlesPath = path.join(folderPath, "Broadcast Titles.txt");
  if (!fs.existsSync(titlesPath)) return { titles: [] };
  try {
    const raw = fs.readFileSync(titlesPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const titles: string[] = [];
    let vodId: string | undefined;
    let streamDate: string | undefined;
    let channelDisplayName: string | undefined;
    let inChapters = false;
    const chapterLines: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (/^chapters:$/i.test(trimmed)) {
        inChapters = true;
        continue;
      }
      if (inChapters) {
        chapterLines.push(trimmed);
        continue;
      }

      const chanMatch = trimmed.match(/^Channel:\s*@?[a-zA-Z0-9_]+\s*\(([^)]+)\)/i);
      if (chanMatch) {
        channelDisplayName = chanMatch[1].trim();
        continue;
      }
      const vodMatch = trimmed.match(/^VOD ID:\s*v?(\d+)/i);
      if (vodMatch) {
        vodId = vodMatch[1];
        continue;
      }
      const dateMatch = trimmed.match(/^Broadcast Date:\s*(\d{4}-\d{2}-\d{2})/i);
      if (dateMatch) {
        streamDate = dateMatch[1];
        continue;
      }
      const isValidTitle = (candidate: string): boolean => {
        const lower = candidate.trim().toLowerCase();
        return Boolean(lower && lower !== "null" && lower !== "undefined" && lower !== "none");
      };

      const singleTitleMatch = trimmed.match(/^Title:\s*(.+)$/i);
      if (singleTitleMatch) {
        const t = singleTitleMatch[1].trim();
        if (isValidTitle(t) && !titles.includes(t)) titles.push(t);
        continue;
      }
      if (/^Primary Category:/i.test(trimmed)) continue;

      // Live stream format: [12:34:56 PM] Stream Title Here
      const tsTitle = trimmed.replace(/^\[[^\]]+\]\s*/, "").trim();
      if (isValidTitle(tsTitle) && !titles.includes(tsTitle)) {
        titles.push(tsTitle);
      }
    }

    return {
      titles,
      chaptersText: chapterLines.length > 0 ? chapterLines.join("\n") : undefined,
      vodId,
      streamDate,
      channelDisplayName,
    };
  } catch {
    return { titles: [] };
  }
}

function inferGameNameFromBase(baseName: string): string {
  const cleaned = baseName
    .replace(/^\d+_/, "")
    .replace(/^clip_/, "")
    .replace(/_vod_backfill.*$/i, "")
    .replace(/_extension_\d{4}-\d{2}-\d{2}.*$/i, "")
    .replace(/_\d+(?:\.\d+)?m_\d{4}-\d{2}-\d{2}.*$/i, "")
    .replace(/_\d{4}-\d{2}-\d{2}.*$/i, "")
    .replace(/_part_\d+$/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "Just Chatting";
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}

function parseFolderIdentity(folderName: string): {
  channelLogin: string;
  streamDate?: string;
} {
  const m = folderName.match(/^([a-zA-Z0-9_]+)_(\d{4}-\d{2}-\d{2})/);
  if (m) {
    return { channelLogin: cleanChannelName(m[1]), streamDate: m[2] };
  }
  const vodM = folderName.match(/^([a-zA-Z0-9_]+)_vod_/i);
  if (vodM) {
    return { channelLogin: cleanChannelName(vodM[1]) };
  }
  return { channelLogin: "" };
}

function countBroadcastSegmentsInFolder(
  folderPath: string,
  fileNames: string[],
  channelLogin?: string
): number {
  const stems = new Set<string>();
  const segmentNums = new Set<number>();
  for (const fn of fileNames) {
    const lower = fn.toLowerCase();
    if (
      lower === "init.mp4" ||
      lower === "vod_init.mp4" ||
      lower.startsWith("seq_") ||
      lower.startsWith("vod_seq_") ||
      lower.startsWith("temp_") ||
      lower.startsWith("rendered_") ||
      lower.startsWith("chat.") ||
      lower.endsWith("_chat.json")
    ) {
      continue;
    }
    const ext = path.extname(lower);
    if (ext === ".mp4" || ext === ".mkv" || ext === ".mov" || ext === ".json") {
      const stem = fn.slice(0, fn.length - ext.length);
      if (!stem || stem.toLowerCase() === "session_manifest" || stem.toLowerCase().endsWith(".comments")) {
        continue;
      }
      stems.add(stem.toLowerCase());
      const lead = stem.match(/^(\d+)_/);
      if (lead) {
        const n = parseInt(lead[1], 10);
        if (Number.isFinite(n) && n >= 1) segmentNums.add(n);
      }
    }
  }

  let count = Math.max(stems.size, segmentNums.size);

  // If this folder belongs to an active live session, include its tracked game segments
  const normalizedFolder = path.resolve(folderPath).toLowerCase();
  const matchingSession = Object.values(state.activeDownloadSessions || {}).find((s) => {
    if (!s?.folderPath) return false;
    if (path.resolve(s.folderPath).toLowerCase() === normalizedFolder) return true;
    return Boolean(channelLogin && cleanChannelName(s.channel) === cleanChannelName(channelLogin) && path.basename(s.folderPath) === path.basename(folderPath));
  });
  if (matchingSession && Array.isArray(matchingSession.games)) {
    count = Math.max(count, matchingSession.games.length);
  }

  return Math.max(1, count);
}

function scanSingleFolderForPairs(
  folderPath: string,
  existingExports: Map<string, string>
): CompositorMediaPair[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const fileNames = entries.filter((e) => e.isFile()).map((e) => e.name);
  const lowerMap = new Map<string, string>();
  for (const fn of fileNames) {
    lowerMap.set(fn.toLowerCase(), fn);
  }

  const renderedChatFiles = fileNames.filter((fn) => {
    const lower = fn.toLowerCase();
    if (!lower.startsWith("rendered_")) return false;
    if (lower.includes("_mask.")) return false;
    const ext = path.extname(lower);
    return ALLOWED_CHAT_EXTS.has(ext);
  });

  if (renderedChatFiles.length === 0) return [];

  const folderName = path.basename(folderPath);
  const folderIdent = parseFolderIdentity(folderName);
  const btMeta = readBroadcastTitlesFile(folderPath);
  const segmentCountInFolder = countBroadcastSegmentsInFolder(
    folderPath,
    fileNames,
    folderIdent.channelLogin
  );
  const pairs: CompositorMediaPair[] = [];

  for (const chatFilename of renderedChatFiles) {
    const chatExt = path.extname(chatFilename);
    const baseName = chatFilename.slice("rendered_".length, chatFilename.length - chatExt.length);
    if (!baseName) continue;

    // Locate paired gameplay video
    let videoFilename: string | undefined;
    for (const vExt of [".mp4", ".mkv", ".mov", ".ts"]) {
      const match = lowerMap.get(`${baseName}${vExt}`.toLowerCase());
      if (match) {
        videoFilename = match;
        break;
      }
    }
    if (!videoFilename) continue;

    const videoPath = path.join(folderPath, videoFilename);
    const chatPath = path.join(folderPath, chatFilename);

    let videoStat: fs.Stats;
    let chatStat: fs.Stats;
    try {
      videoStat = fs.statSync(videoPath);
      chatStat = fs.statSync(chatPath);
      if (videoStat.size < 1024 || chatStat.size < 1024) continue;
    } catch {
      continue;
    }

    // Companion mask file (if ChatRenderCLI used --generate-mask)
    let maskPath: string | undefined;
    for (const mExt of [".mp4", ".webm", ".mkv"]) {
      const mFile = lowerMap.get(`rendered_${baseName}_mask${mExt}`.toLowerCase());
      if (mFile) {
        maskPath = path.join(folderPath, mFile);
        break;
      }
    }

    // Companion JSON chat file for exact game/streamer/date metadata
    const jsonFile = lowerMap.get(`${baseName}.json`.toLowerCase());
    const jsonPath = jsonFile ? path.join(folderPath, jsonFile) : undefined;
    const jsonMeta = jsonPath ? readChatJsonHeaderMeta(jsonPath) : {};

    const channelLogin = cleanChannelName(
      folderIdent.channelLogin || jsonMeta.streamerName || ""
    );
    const gameName = jsonMeta.gameName || inferGameNameFromBase(baseName);
    const streamDate =
      folderIdent.streamDate ||
      btMeta.streamDate ||
      jsonMeta.streamDate ||
      baseName.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ||
      formatLocalDateYYYYMMDD(videoStat.mtimeMs);

    const profileRes = getCompositorProfileForGame(gameName);
    const compCfg = sanitizeCompositorConfig(state.config?.compositor);
    const chanCounter = channelLogin ? compCfg.channelCounters[channelLogin] : undefined;
    const streamerDisplayName = btMeta.channelDisplayName || jsonMeta.streamerName || undefined;
    const broadcasterForFilename =
      chanCounter?.displayName || streamerDisplayName || channelLogin || "Streamer";
    const segmentNumber = extractSegmentNumberFromBase(baseName);
    const defaultExportName = buildDefaultCompositeExportName({
      broadcasterName: broadcasterForFilename,
      streamDate,
      segmentNumber,
      gameName,
    });
    const existingExportPath =
      existingExports.get(defaultExportName.toLowerCase()) ||
      existingExports.get(baseName.toLowerCase());

    pairs.push({
      id: `${folderPath}::${baseName}`,
      folderPath,
      folderName,
      baseName,
      videoPath,
      videoFilename,
      videoSizeBytes: videoStat.size,
      chatPath,
      chatFilename,
      chatFormat: chatExt.replace(/^\./, "").toLowerCase(),
      chatSizeBytes: chatStat.size,
      maskPath,
      jsonPath,
      channelLogin,
      streamerDisplayName,
      gameName,
      streamDate,
      segmentNumber,
      segmentCountInFolder: Math.max(segmentCountInFolder, segmentNumber),
      defaultExportName,
      vodId: btMeta.vodId || jsonMeta.vodId,
      broadcastTitles: btMeta.titles,
      chaptersText: btMeta.chaptersText,
      updatedAt: Math.max(videoStat.mtimeMs, chatStat.mtimeMs),
      matchedProfile: profileRes.isCustomProfile ? profileRes.matchedProfile : undefined,
      existingExportPath,
    });
  }

  return pairs;
}

/**
 * Scans the recording directory (or a specific custom folder) for ready gameplay + rendered chat pairs.
 */
export function scanCompositorFolders(customFolderPath?: string): CompositorFolderScanResult {
  const exportPath = getResolvedExportPath();
  const existingExports = new Map<string, string>();
  try {
    if (fs.existsSync(exportPath)) {
      for (const entry of fs.readdirSync(exportPath, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith(".mp4")) {
          const stem = entry.name.replace(/\.mp4$/i, "").toLowerCase();
          existingExports.set(stem, path.join(exportPath, entry.name));
        }
      }
    }
  } catch {}

  const pairs: CompositorMediaPair[] = [];
  let foldersScanned = 0;

  if (customFolderPath && customFolderPath.trim()) {
    const cleaned = customFolderPath.trim().replace(/^["']|["']$/g, "");
    if (cleaned.includes("\0")) {
      throw new Error("Invalid folder path.");
    }
    const resolved = path.resolve(cleaned);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Folder not found: ${resolved}`);
    }
    foldersScanned = 1;
    pairs.push(...scanSingleFolderForPairs(resolved, existingExports));
  } else {
    const baseSavePath = getResolvedSavePath();
    if (fs.existsSync(baseSavePath)) {
      foldersScanned++;
      pairs.push(...scanSingleFolderForPairs(baseSavePath, existingExports));
      try {
        const subEntries = fs.readdirSync(baseSavePath, { withFileTypes: true });
        for (const entry of subEntries) {
          if (!entry.isDirectory()) continue;
          const subPath = path.join(baseSavePath, entry.name);
          foldersScanned++;
          pairs.push(...scanSingleFolderForPairs(subPath, existingExports));
        }
      } catch {}
    }
  }

  pairs.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    exportPath,
    pairs,
    foldersScanned,
  };
}

export interface ComputedCompositeGeometry {
  outputWidth: number;
  outputHeight: number;
  chatTargetWidth: number;
  chatTargetHeight: number;
  overlayX: number;
  overlayY: number;
  gameAreaWidth: number;
  needsVideoScale: boolean;
  needsChatScale: boolean;
}

export function computeCompositeGeometry(
  videoMeta: CompositorMediaMetadata,
  chatMeta: CompositorMediaMetadata,
  resolutionMode: CompositorResolutionMode,
  layout: CompositorLayoutSettings
): ComputedCompositeGeometry {
  const srcW = toEven(videoMeta.width || 1920);
  const srcH = toEven(videoMeta.height || 1080);
  const chatW = toEven(chatMeta.width || 640);
  const chatH = toEven(chatMeta.height || 936);

  let outputWidth = srcW;
  let outputHeight = srcH;
  if (resolutionMode === "force_1440p") {
    outputWidth = 2560;
    outputHeight = 1440;
  } else if (resolutionMode === "force_1080p") {
    outputWidth = 1920;
    outputHeight = 1080;
  }

  const needsVideoScale = outputWidth !== srcW || outputHeight !== srcH;

  if (layout.layoutMode === "side_by_side") {
    const aspect = chatW / Math.max(1, chatH);
    const maxChatW = toEven(Math.round(outputWidth * 0.42));
    const idealChatW = toEven(Math.round(outputHeight * aspect));
    const chatTargetWidth = Math.max(160, Math.min(maxChatW, idealChatW));
    const chatTargetHeight = outputHeight;
    const gameAreaWidth = toEven(outputWidth - chatTargetWidth);
    const overlayX = layout.sideBySideChatSide === "left" ? 0 : gameAreaWidth;
    return {
      outputWidth,
      outputHeight,
      chatTargetWidth,
      chatTargetHeight,
      overlayX,
      overlayY: 0,
      gameAreaWidth,
      needsVideoScale: true,
      needsChatScale: chatTargetWidth !== chatW || chatTargetHeight !== chatH,
    };
  }

  // Overlay mode
  let chatTargetWidth = chatW;
  let chatTargetHeight = chatH;

  if (layout.scaleMode === "height_percent") {
    const pct = Math.max(15, Math.min(100, layout.heightPercent || 65)) / 100;
    chatTargetHeight = toEven(Math.round(outputHeight * pct));
    // If within 2px of native chat height, preserve 1:1 native pixels (e.g. 640x936 at 65% of 1440p)
    if (Math.abs(chatTargetHeight - chatH) <= 2) {
      chatTargetHeight = chatH;
      chatTargetWidth = chatW;
    } else {
      chatTargetWidth = toEven(Math.round(chatTargetHeight * (chatW / Math.max(1, chatH))));
    }
  } else if (layout.scaleMode === "scale_percent") {
    const pct = Math.max(10, Math.min(300, layout.scalePercent || 100)) / 100;
    if (Math.abs(pct - 1) <= 0.005) {
      chatTargetWidth = chatW;
      chatTargetHeight = chatH;
    } else {
      chatTargetWidth = toEven(Math.round(chatW * pct));
      chatTargetHeight = toEven(Math.round(chatH * pct));
    }
  }

  // Ensure overlay chat doesn't exceed canvas bounds unreasonably
  if (chatTargetHeight > outputHeight) {
    chatTargetHeight = outputHeight;
    chatTargetWidth = toEven(Math.round(chatTargetHeight * (chatW / Math.max(1, chatH))));
  }
  if (chatTargetWidth > outputWidth) {
    chatTargetWidth = outputWidth;
    chatTargetHeight = toEven(Math.round(chatTargetWidth * (chatH / Math.max(1, chatW))));
  }

  let overlayX = layout.offsetX;
  let overlayY = layout.offsetY;

  switch (layout.anchor) {
    case "top-left":
      overlayX = layout.offsetX;
      overlayY = layout.offsetY;
      break;
    case "top-right":
      overlayX = outputWidth - chatTargetWidth - layout.offsetX;
      overlayY = layout.offsetY;
      break;
    case "bottom-left":
      overlayX = layout.offsetX;
      overlayY = outputHeight - chatTargetHeight - layout.offsetY;
      break;
    case "bottom-right":
      overlayX = outputWidth - chatTargetWidth - layout.offsetX;
      overlayY = outputHeight - chatTargetHeight - layout.offsetY;
      break;
    case "center-left":
      overlayX = layout.offsetX;
      overlayY = Math.round((outputHeight - chatTargetHeight) / 2) + layout.offsetY;
      break;
    case "center-right":
      overlayX = outputWidth - chatTargetWidth - layout.offsetX;
      overlayY = Math.round((outputHeight - chatTargetHeight) / 2) + layout.offsetY;
      break;
    case "custom":
    default:
      overlayX = layout.offsetX;
      overlayY = layout.offsetY;
      break;
  }

  return {
    outputWidth,
    outputHeight,
    chatTargetWidth,
    chatTargetHeight,
    overlayX: Math.round(overlayX),
    overlayY: Math.round(overlayY),
    gameAreaWidth: outputWidth,
    needsVideoScale,
    needsChatScale: chatTargetWidth !== chatW || chatTargetHeight !== chatH,
  };
}

function shouldUseVp9AlphaDecoder(chatPath: string, chatMeta: CompositorMediaMetadata): boolean {
  const lower = chatPath.toLowerCase();
  return chatMeta.videoCodec === "vp9" || lower.endsWith(".webm");
}

function buildFilterComplex(
  videoMeta: CompositorMediaMetadata,
  chatMeta: CompositorMediaMetadata,
  geom: ComputedCompositeGeometry,
  layout: CompositorLayoutSettings,
  hasMask: boolean,
  outputPixFmt = "yuv420p"
): string {
  const filters: string[] = [];
  const bgColor = /^#[0-9a-fA-F]{6}$/.test(layout.sideBySideBgColor)
    ? `0x${layout.sideBySideBgColor.slice(1)}`
    : "0x000000";

  if (layout.layoutMode === "side_by_side") {
    // Gameplay pane
    if (layout.sideBySideGameFit === "fill") {
      filters.push(
        `[0:v]scale=${geom.gameAreaWidth}:${geom.outputHeight}:force_original_aspect_ratio=increase:flags=lanczos,crop=${geom.gameAreaWidth}:${geom.outputHeight},setsar=1[gside]`
      );
    } else {
      filters.push(
        `[0:v]scale=${geom.gameAreaWidth}:${geom.outputHeight}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${geom.gameAreaWidth}:${geom.outputHeight}:(ow-iw)/2:(oh-ih)/2:color=${bgColor},setsar=1[gside]`
      );
    }

    // Chat pane (supports transparent VP9 alpha cleanly over solid bgColor)
    const chatChain: string[] = [
      `scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:force_original_aspect_ratio=decrease:flags=lanczos`,
      "setsar=1",
    ];
    if (hasMask) {
      filters.push(`[1:v]${chatChain.join(",")},format=rgba[chat_rgb]`);
      filters.push(
        `[2:v]scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=gray[mask_g]`
      );
      filters.push(`[chat_rgb][mask_g]alphamerge[chat_scaled]`);
    } else {
      filters.push(`[1:v]${chatChain.join(",")}[chat_scaled]`);
    }

    const fpsVal = Math.max(15, Math.min(120, Math.round(videoMeta.fps || 60)));
    filters.push(
      `color=c=${bgColor}:s=${geom.chatTargetWidth}x${geom.outputHeight}:r=${fpsVal}[chatbg]`
    );
    filters.push(
      `[chatbg][chat_scaled]overlay=(W-w)/2:(H-h)/2:format=auto:eof_action=pass:shortest=1[cside]`
    );

    const stackInputs = layout.sideBySideChatSide === "left" ? "[cside][gside]" : "[gside][cside]";
    filters.push(`${stackInputs}hstack=inputs=2,format=${outputPixFmt}[vout]`);
    return filters.join(";");
  }

  // Overlay mode
  if (geom.needsVideoScale) {
    filters.push(
      `[0:v]scale=${geom.outputWidth}:${geom.outputHeight}:flags=lanczos,setsar=1[bg]`
    );
  } else {
    filters.push(`[0:v]setsar=1[bg]`);
  }

  const chatSteps: string[] = [];
  if (geom.needsChatScale) {
    chatSteps.push(`scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:flags=lanczos`);
  }
  chatSteps.push("setsar=1");

  if (hasMask) {
    filters.push(`[1:v]${chatSteps.join(",")},format=rgba[chat_rgb]`);
    const maskSteps = geom.needsChatScale
      ? `scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:flags=lanczos,setsar=1,format=gray`
      : `setsar=1,format=gray`;
    filters.push(`[2:v]${maskSteps}[mask_g]`);
    if (layout.opacity < 0.995) {
      filters.push(
        `[chat_rgb][mask_g]alphamerge,format=rgba,colorchannelmixer=aa=${layout.opacity.toFixed(3)}[chat_ready]`
      );
    } else {
      filters.push(`[chat_rgb][mask_g]alphamerge[chat_ready]`);
    }
  } else if (layout.opacity < 0.995) {
    filters.push(
      `[1:v]${chatSteps.join(",")},format=rgba,colorchannelmixer=aa=${layout.opacity.toFixed(3)}[chat_ready]`
    );
  } else {
    filters.push(`[1:v]${chatSteps.join(",")}[chat_ready]`);
  }

  filters.push(
    `[bg][chat_ready]overlay=x=${geom.overlayX}:y=${geom.overlayY}:format=auto:eof_action=pass:shortest=0,format=${outputPixFmt}[vout]`
  );
  return filters.join(";");
}

/**
 * Zero-copy CUDA filtergraph for NVIDIA NVENC overlay mode:
 * - Gameplay video stays 100% in GPU VRAM from NVDEC -> (optional scale_cuda) -> overlay_cuda -> (optional p010le) -> NVENC.
 * - Only the smaller chat stream is decoded on CPU (for VP9 alpha) and uploaded to VRAM as yuva420p.
 * Eliminates the 1440p60 GPU -> CPU -> GPU PCIe round-trip and single-threaded CPU overlay bottleneck.
 */
function buildCudaOverlayFilterComplex(
  geom: ComputedCompositeGeometry,
  layout: CompositorLayoutSettings,
  hasMask: boolean,
  use10Bit = false
): string {
  const filters: string[] = [];

  // NVDEC outputs CUDA surfaces as nv12, whereas overlay_cuda requires main=yuv420p
  // to composite a yuva420p alpha overlay. scale_cuda converts nv12 -> yuv420p entirely in VRAM.
  if (geom.needsVideoScale) {
    filters.push(
      `[0:v]scale_cuda=${geom.outputWidth}:${geom.outputHeight}:format=yuv420p:interp_algo=lanczos,setsar=1[bg]`
    );
  } else {
    filters.push(`[0:v]scale_cuda=format=yuv420p,setsar=1[bg]`);
  }

  const chatSteps: string[] = [];
  if (geom.needsChatScale) {
    chatSteps.push(`scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:flags=lanczos`);
  }
  chatSteps.push("setsar=1");

  if (hasMask) {
    filters.push(`[1:v]${chatSteps.join(",")},format=rgba[chat_rgb]`);
    const maskSteps = geom.needsChatScale
      ? `scale=${geom.chatTargetWidth}:${geom.chatTargetHeight}:flags=lanczos,setsar=1,format=gray`
      : `setsar=1,format=gray`;
    filters.push(`[2:v]${maskSteps}[mask_g]`);
    if (layout.opacity < 0.995) {
      filters.push(
        `[chat_rgb][mask_g]alphamerge,format=rgba,colorchannelmixer=aa=${layout.opacity.toFixed(3)},format=yuva420p,hwupload_cuda[chat_ready]`
      );
    } else {
      filters.push(`[chat_rgb][mask_g]alphamerge,format=yuva420p,hwupload_cuda[chat_ready]`);
    }
  } else if (layout.opacity < 0.995) {
    filters.push(
      `[1:v]${chatSteps.join(",")},format=rgba,colorchannelmixer=aa=${layout.opacity.toFixed(3)},format=yuva420p,hwupload_cuda[chat_ready]`
    );
  } else {
    filters.push(`[1:v]${chatSteps.join(",")},format=yuva420p,hwupload_cuda[chat_ready]`);
  }

  const postOverlayConvert = use10Bit ? ",scale_cuda=format=p010le" : "";
  filters.push(
    `[bg][chat_ready]overlay_cuda=x=${geom.overlayX}:y=${geom.overlayY}:eof_action=pass:shortest=0${postOverlayConvert}[vout]`
  );
  return filters.join(";");
}

interface BuildEncoderOpts {
  isCudaFrames?: boolean;
  useNvencQualityExtras?: boolean;
  use10Bit?: boolean;
  useLookaheadLevel?: boolean;
  supportsMultipass?: boolean;
  supportsLookaheadLevel?: boolean;
}

function buildEncoderArgs(
  req: CompositorJobRequest,
  geom: ComputedCompositeGeometry,
  splitEncodeMode?: string,
  opts: BuildEncoderOpts = {}
): string[] {
  const compDefaults = sanitizeCompositorConfig(state.config?.compositor);
  const isCudaFrames = Boolean(opts.isCudaFrames);
  const useNvencQualityExtras = opts.useNvencQualityExtras !== false;
  const encoder: CompositorEncoder = VALID_COMPOSITOR_ENCODERS.includes(req.encoder)
    ? req.encoder
    : "hevc_nvenc";
  const preset = VALID_PRESETS.has(req.preset) ? req.preset : "p6";
  const bitrateMbps = Math.max(2, Math.min(120, Number(req.bitrateMbps) || 20));
  const maxBitrateMbps = Math.max(bitrateMbps, Math.min(200, Number(req.maxBitrateMbps) || 28));
  const bufsizeMbps = Math.round(maxBitrateMbps * 1.5);
  const cq = Math.max(10, Math.min(42, Math.round(Number(req.cqLevel) || 16)));
  const use10Bit =
    Boolean(opts.use10Bit) &&
    (encoder === "hevc_nvenc" || encoder === "av1_nvenc" || encoder === "libx265");

  const args: string[] = ["-c:v", encoder];

  if (encoder.endsWith("_nvenc")) {
    const nvPreset = /^p[1-7]$/.test(preset) ? preset : "p6";
    args.push("-preset", nvPreset, "-tune", "hq");

    if (use10Bit && encoder === "hevc_nvenc") {
      args.push("-profile:v", "main10");
    }

    if (req.rateControl === "cq") {
      // Uncapped constant-quality VBR so high-motion scenes can spike freely without maxrate throttling
      args.push("-rc", "vbr", "-cq", String(cq), "-b:v", "0");
    } else {
      args.push(
        "-rc",
        "vbr",
        "-b:v",
        `${bitrateMbps}M`,
        "-maxrate",
        `${maxBitrateMbps}M`,
        "-bufsize",
        `${bufsizeMbps}M`
      );
    }

    // Optional Max QP ceiling to stop fast-motion B-frames from jumping into high QP blockiness
    const rawMaxQp =
      req.nvencMaxQp !== undefined ? Number(req.nvencMaxQp) : Number(compDefaults.nvencMaxQp ?? 20);
    if (useNvencQualityExtras && Number.isFinite(rawMaxQp) && rawMaxQp > 0) {
      const clampedMaxQp = Math.round(Math.max(12, Math.min(42, rawMaxQp)));
      const effectiveMaxQp = req.rateControl === "cq" ? Math.max(cq, clampedMaxQp) : clampedMaxQp;
      args.push("-qmax", String(effectiveMaxQp));
    }

    // Explicit multipass mode (fullres gives best fast-motion allocation)
    const rawMultipass = req.nvencMultipass || compDefaults.nvencMultipass || "fullres";
    const multipassMode =
      rawMultipass === "disabled" || rawMultipass === "qres" || rawMultipass === "fullres"
        ? rawMultipass
        : "fullres";
    if (useNvencQualityExtras && opts.supportsMultipass !== false) {
      args.push("-multipass", multipassMode);
    }

    const rawAqStrength =
      req.nvencAqStrength !== undefined
        ? Number(req.nvencAqStrength)
        : Number(compDefaults.nvencAqStrength ?? 10);
    const aqStrength = Number.isFinite(rawAqStrength)
      ? Math.round(Math.max(1, Math.min(15, rawAqStrength)))
      : 10;
    args.push("-spatial-aq", "1", "-temporal-aq", "1");
    if (useNvencQualityExtras) {
      args.push("-aq-strength", String(aqStrength));

      const rawBFrames =
        req.nvencBFrames !== undefined
          ? Number(req.nvencBFrames)
          : Number(compDefaults.nvencBFrames ?? 2);
      const bFrames = Number.isFinite(rawBFrames)
        ? Math.round(Math.max(0, Math.min(4, rawBFrames)))
        : 2;
      args.push("-bf", String(bFrames));
      if (bFrames >= 2) {
        args.push("-b_ref_mode", "middle");
      }

      const rawLookahead =
        req.nvencLookahead !== undefined
          ? Number(req.nvencLookahead)
          : Number(compDefaults.nvencLookahead ?? 32);
      const lookahead = Number.isFinite(rawLookahead)
        ? Math.round(Math.max(0, Math.min(32, rawLookahead)))
        : 32;
      if (lookahead > 0) {
        args.push("-rc-lookahead", String(lookahead));
        const rawLaLevel = req.nvencLookaheadLevel || compDefaults.nvencLookaheadLevel || "2";
        if (
          opts.useLookaheadLevel &&
          opts.supportsLookaheadLevel &&
          (rawLaLevel === "0" || rawLaLevel === "1" || rawLaLevel === "2" || rawLaLevel === "3")
        ) {
          args.push("-lookahead_level", rawLaLevel);
        }
      }
    }

    // Multi-NVENC Split-Frame Encoding on 1440p+ HEVC / AV1 (e.g. RTX 5090 3x NVENC).
    // NVIDIA's "auto" mode only enables SFE at 4K+ (2160p); use "auto_forced" so 1440p engages all NVENC chips.
    if (
      req.useSplitFrameEncode &&
      splitEncodeMode &&
      (encoder === "hevc_nvenc" || encoder === "av1_nvenc") &&
      geom.outputHeight >= 1440
    ) {
      args.push("-split_encode_mode", splitEncodeMode);
    }

    if (encoder === "hevc_nvenc") {
      args.push("-tag:v", "hvc1");
    }
  } else if (encoder.endsWith("_amf")) {
    const amfQuality = ["speed", "balanced", "quality"].includes(preset) ? preset : "quality";
    args.push("-quality", amfQuality);
    if (req.rateControl === "cq") {
      args.push("-rc", "cqp", "-qp_i", String(cq), "-qp_p", String(cq));
    } else {
      args.push("-rc", "vbr_peak", "-b:v", `${bitrateMbps}M`, "-maxrate", `${maxBitrateMbps}M`);
    }
    if (encoder === "hevc_amf") args.push("-tag:v", "hvc1");
  } else if (encoder.endsWith("_qsv")) {
    const qsvPreset = ["veryfast", "faster", "fast", "medium", "slow"].includes(preset)
      ? preset
      : "medium";
    args.push("-preset", qsvPreset);
    if (req.rateControl === "cq") {
      args.push("-global_quality", String(cq));
    } else {
      args.push("-b:v", `${bitrateMbps}M`, "-maxrate", `${maxBitrateMbps}M`, "-bufsize", `${bufsizeMbps}M`);
    }
    if (encoder === "hevc_qsv") args.push("-tag:v", "hvc1");
  } else {
    // libx265 / libx264 CPU fallback
    const swPreset = ["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"].includes(
      preset
    )
      ? preset
      : "fast";
    args.push("-preset", swPreset);
    if (req.rateControl === "cq") {
      args.push("-crf", String(cq));
    } else {
      args.push("-b:v", `${bitrateMbps}M`, "-maxrate", `${maxBitrateMbps}M`, "-bufsize", `${bufsizeMbps}M`);
    }
    if (encoder === "libx265") args.push("-tag:v", "hvc1");
  }

  // When feeding hardware CUDA frames directly from overlay_cuda into NVENC,
  // omit -pix_fmt so FFmpeg does not force a GPU -> CPU hwdownload round-trip.
  if (!isCudaFrames) {
    if (use10Bit && (encoder === "hevc_nvenc" || encoder === "av1_nvenc")) {
      args.push("-pix_fmt", "p010le");
    } else if (use10Bit && encoder === "libx265") {
      args.push("-pix_fmt", "yuv420p10le");
    } else {
      args.push("-pix_fmt", "yuv420p");
    }
  }
  return args;
}

/**
 * Generates a single composited preview JPEG frame directly from FFmpeg stdout (no temp files).
 */
export async function generateCompositePreviewFrame(
  rawReq: CompositorPreviewRequest
): Promise<CompositorPreviewResponse> {
  const videoPath = validateMediaFilePath(rawReq.videoPath, ALLOWED_VIDEO_EXTS, "Gameplay video");
  const chatPath = validateMediaFilePath(rawReq.chatPath, ALLOWED_CHAT_EXTS, "Rendered chat video");
  const maskPath = rawReq.maskPath
    ? validateMediaFilePath(rawReq.maskPath, ALLOWED_CHAT_EXTS, "Chat mask video")
    : undefined;

  const layout = sanitizeCompositorLayout(rawReq.layout);
  const tdPath = state.config?.tdPath || "";
  const [ffmpegPath, videoMeta, chatMeta] = await Promise.all([
    ensureFfmpeg(tdPath),
    probeMediaInfo(videoPath, tdPath),
    probeMediaInfo(chatPath, tdPath),
  ]);

  const maxDur = Math.max(0, (videoMeta.durationSec || 60) - 0.5);
  const timestampSec = Math.max(0, Math.min(maxDur, Number(rawReq.timestampSec) || 0));
  const chatTimestampSec = Math.max(0, timestampSec - (layout.chatSyncOffsetSec || 0));

  const geom = computeCompositeGeometry(videoMeta, chatMeta, rawReq.resolutionMode || "match_source", layout);
  const useVp9Alpha = shouldUseVp9AlphaDecoder(chatPath, chatMeta);
  const filterComplex = buildFilterComplex(videoMeta, chatMeta, geom, layout, Boolean(maskPath));

  const args: string[] = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    timestampSec.toFixed(3),
    "-i",
    videoPath,
  ];

  if (useVp9Alpha) {
    args.push("-c:v", "libvpx-vp9");
  }
  args.push("-ss", chatTimestampSec.toFixed(3), "-i", chatPath);

  if (maskPath) {
    args.push("-ss", chatTimestampSec.toFixed(3), "-i", maskPath);
  }

  // Downscale preview slightly if 1440p+ for snappy UI response (~0.4s) while keeping exact composition
  const previewScale = geom.outputWidth > 1280 ? ",scale=1280:-2:flags=bilinear" : "";
  const previewFilter = filterComplex.replace(/\[vout\]$/, `${previewScale}[vout]`);

  args.push(
    "-filter_complex",
    previewFilter,
    "-map",
    "[vout]",
    "-frames:v",
    "1",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-q:v",
    "4",
    "pipe:1"
  );

  const previewCommandStr = formatCommandForLog(ffmpegPath, args);
  addLog(`[FFmpeg Cmd] [Compositor Preview] ${previewCommandStr}`);

  const jpegBuffer = await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpegPath, args);
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      reject(new Error("Preview frame generation timed out after 20s."));
    }, 20000);

    proc.stdout?.on("data", (d: Buffer) => chunks.push(d));
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (code === 0 && buf.length > 100) {
        resolve(buf);
      } else {
        reject(new Error(stderr.trim() || `FFmpeg preview exited with code ${code}`));
      }
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  return {
    imageDataUrl: `data:image/jpeg;base64,${jpegBuffer.toString("base64")}`,
    timestampSec,
    outputWidth: geom.outputWidth,
    outputHeight: geom.outputHeight,
    chatRenderedWidth: geom.chatTargetWidth,
    chatRenderedHeight: geom.chatTargetHeight,
    overlayX: geom.overlayX,
    overlayY: geom.overlayY,
    videoDurationSec: videoMeta.durationSec || 0,
    usedVp9AlphaDecoder: useVp9Alpha,
    ffmpegCommand: previewCommandStr,
  };
}

function buildMetadataSidecarText(
  meta: CompositorMetadataPayload,
  outputVideoPath: string,
  req: CompositorJobRequest
): string {
  const lines = [
    "=== YOUTUBE UPLOAD METADATA ===",
    `Export File: ${path.basename(outputVideoPath)}`,
    `Generated: ${new Date().toISOString()}`,
    `Encoder: ${req.encoder}${
      req.nvenc10Bit && (req.encoder === "hevc_nvenc" || req.encoder === "av1_nvenc" || req.encoder === "libx265")
        ? " 10-bit"
        : ""
    } (${req.rateControl === "cq" ? `CQ ${req.cqLevel}` : `${req.bitrateMbps}M VBR`}, ${req.preset})`,
    "",
    "--- TITLE ---",
    meta.youtubeTitle.trim(),
    "",
    "--- DESCRIPTION ---",
    meta.description.trim(),
    "",
    "--- TAGS ---",
    meta.tags.trim(),
    "",
  ];
  return lines.join("\n");
}

function buildYoutubeTitleFromTemplateServer(
  template: string,
  fields: {
    customTitle: string;
    streamer: string;
    streamNumber: string;
    gameLabel: string;
    gameStreamNumber: string;
    date: string;
  }
): string {
  const fallbackTpl =
    "{CustomTitle} - {Streamer} Stream {StreamNumber} ({GameLabel} Stream {GameStreamNumber})";
  const tpl = template?.trim() || fallbackTpl;
  const custom = fields.customTitle.trim() || fields.gameLabel.trim() || "Stream VOD";
  const streamer = fields.streamer.trim() || "Streamer";
  const game = fields.gameLabel.trim() || "Gameplay";
  const streamNum = fields.streamNumber.trim() || "1";
  const gameNum = fields.gameStreamNumber.trim() || "1";

  return tpl
    .replace(/\{CustomTitle\}/gi, custom)
    .replace(/\{Streamer\}/gi, streamer)
    .replace(/\{StreamNumber\}/gi, streamNum)
    .replace(/\{GameLabel\}/gi, game)
    .replace(/\{Game\}/gi, game)
    .replace(/\{GameStreamNumber\}/gi, gameNum)
    .replace(/\{Date\}/gi, fields.date || "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildDescriptionFromTemplateServer(
  template: string,
  fields: {
    youtubeTitle: string;
    streamer: string;
    channel: string;
    game: string;
    date: string;
    vodId?: string;
    broadcastTitles: string[];
    chaptersText?: string;
  }
): string {
  const vodLine = fields.vodId
    ? `Original Twitch VOD: https://www.twitch.tv/videos/${fields.vodId}`
    : "";
  const titlesParts: string[] = [];
  if (fields.broadcastTitles.length > 0) {
    titlesParts.push("Broadcast Titles:", ...fields.broadcastTitles.map((t) => `- ${t}`));
  }
  if (fields.chaptersText) {
    titlesParts.push("", "Chapters:", fields.chaptersText);
  }
  const broadcastTitlesSection = titlesParts.join("\n");

  return (template || "")
    .replace(/\{YoutubeTitle\}/gi, fields.youtubeTitle)
    .replace(/\{Streamer\}/gi, fields.streamer)
    .replace(/\{Channel\}/gi, fields.channel)
    .replace(/\{Game\}/gi, fields.game)
    .replace(/\{Date\}/gi, fields.date)
    .replace(/\{VodLine\}/gi, vodLine)
    .replace(/\{BroadcastTitlesSection\}/gi, broadcastTitlesSection)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function applyCounterIncrementIfRequested(
  meta?: CompositorMetadataPayload,
  broadcastFolderName?: string
): Promise<void> {
  if (!meta) return;
  const channelLogin = cleanChannelName(meta.channelLogin || meta.streamerName || "");
  if (!channelLogin) return;

  const comp = sanitizeCompositorConfig(state.config.compositor);
  const existing = comp.channelCounters[channelLogin] || {
    channelLogin,
    displayName: meta.streamerName.trim() || channelLogin,
    nextStreamNumber: 1,
    games: {},
  };

  // Supports both integer stream numbers ("100") and multi-segment decimals ("100.1", "100.2")
  const rawStreamStr = String(meta.streamNumber ?? "").trim();
  const baseStreamMatch = rawStreamStr.match(/^(\d+)/);
  const parsedBaseStreamNum = baseStreamMatch ? parseInt(baseStreamMatch[1], 10) : NaN;
  const parsedGameNum = parseInt(String(meta.gameStreamNumber), 10);
  const gameSlug = normalizeGameSlug(meta.gameKey || meta.gameLabel || "");
  const cleanBroadcastKey = (broadcastFolderName || "").trim();

  existing.displayName = meta.streamerName.trim() || existing.displayName;
  if (Number.isFinite(parsedBaseStreamNum) && parsedBaseStreamNum >= 1) {
    if (meta.incrementCounters) {
      if (cleanBroadcastKey && existing.lastBroadcastFolder === cleanBroadcastKey) {
        // Additional segment from the same broadcast: preserve broadcast stream number, do not double-increment
        existing.lastBroadcastStreamNumber = parsedBaseStreamNum;
        existing.nextStreamNumber = Math.max(existing.nextStreamNumber, parsedBaseStreamNum + 1);
      } else {
        // First segment of a new broadcast (or unspecified folder): lock this broadcast number and advance nextStreamNumber
        if (cleanBroadcastKey) {
          existing.lastBroadcastFolder = cleanBroadcastKey;
          existing.lastBroadcastStreamNumber = parsedBaseStreamNum;
        }
        existing.nextStreamNumber = parsedBaseStreamNum + 1;
      }
    } else {
      existing.nextStreamNumber = parsedBaseStreamNum;
    }
  }

  if (gameSlug) {
    const prevGame = existing.games[gameSlug];
    existing.games[gameSlug] = {
      displayName: meta.gameLabel.trim() || prevGame?.displayName || gameSlug,
      nextStreamNumber:
        Number.isFinite(parsedGameNum) && parsedGameNum >= 1
          ? meta.incrementCounters
            ? parsedGameNum + 1
            : parsedGameNum
          : prevGame?.nextStreamNumber || 1,
    };
  }

  comp.channelCounters[channelLogin] = existing;
  await saveConfigAtomic({
    ...state.config,
    compositor: comp,
  });
}

function getCompositePipelineId(job: QueuedCompositeJob): string | undefined {
  return job.pipelineTaskId && state.activeTasks[job.pipelineTaskId]?.pipelineStages
    ? job.pipelineTaskId
    : undefined;
}

interface CompositeTaskStatusPatch {
  status?: "running" | "paused";
  canPause?: boolean;
  pauseDisabledReason?: string | null;
  pauseTransition?: "pausing" | "resuming" | null;
  pausedAt?: number | null;
}

function pushCompositeRunningUpdate(
  job: QueuedCompositeJob,
  detail: string,
  percent: number | null = null,
  patch?: CompositeTaskStatusPatch
) {
  const status = patch?.status ?? "running";
  const pipelineId = getCompositePipelineId(job);
  if (pipelineId) {
    updatePipelineStage(
      pipelineId,
      "composite",
      { status, detail, percent },
      {
        status,
        actionRequired: false,
        actions: [{ label: "Cancel", value: "cancel" }],
        activeCompositeTaskId: job.taskId,
        autoDeleteInputs: job.deleteInputsAfterComposite,
        canPause: patch?.canPause,
        pauseDisabledReason: patch?.pauseDisabledReason,
        pauseTransition: patch?.pauseTransition,
        pausedAt: patch?.pausedAt,
      }
    );
    return;
  }
  const displayName = path.basename(job.outputVideoPath);
  updateTask(job.taskId, `Compositing: ${displayName}`, detail, status, false, [
    { label: "Cancel", value: "cancel" },
  ]);
  const task = state.activeTasks[job.taskId];
  if (task) {
    task.autoDeleteInputs = job.deleteInputsAfterComposite;
    if (patch?.canPause !== undefined) task.canPause = patch.canPause;
    if (patch?.pauseDisabledReason !== undefined) {
      if (patch.pauseDisabledReason === null) delete task.pauseDisabledReason;
      else task.pauseDisabledReason = patch.pauseDisabledReason;
    }
    if (patch?.pauseTransition !== undefined) {
      if (patch.pauseTransition === null) delete task.pauseTransition;
      else task.pauseTransition = patch.pauseTransition;
    }
    if (patch?.pausedAt !== undefined) {
      if (patch.pausedAt === null) delete task.pausedAt;
      else task.pausedAt = patch.pausedAt;
    }
    emitTasksDelta(() => Object.values(state.activeTasks), true);
  }
}

function markCompositeCancelled(job: QueuedCompositeJob) {
  const pipelineId = getCompositePipelineId(job);
  if (pipelineId) {
    updatePipelineStage(
      pipelineId,
      "composite",
      { status: "cancelled", detail: "Cancelled by user", percent: null },
      {
        status: "cancelled",
        actionRequired: false,
        activeCompositeTaskId: null,
        autoDeleteInputs: null,
        canPause: false,
        pauseDisabledReason: null,
        pauseTransition: null,
        pausedAt: null,
        actions: [{ label: "Open Folder", value: "open_folder" }],
      }
    );
  } else {
    removeTask(job.taskId);
  }
}

function refreshQueuedCompositeLabels() {
  const queuePaused = isProcessingQueuePaused();
  const waitingOnChatRender = isChatRenderBlockingCompositor();
  compositeQueue.forEach((job, idx) => {
    const detail = queuePaused
      ? `Paused in queue (Position #${idx + 1})`
      : waitingOnChatRender
      ? `Waiting for Chat Renderer (Position #${idx + 1})...`
      : `Queued for GPU Compositor (Position #${idx + 1} in line)...`;
    const patch: CompositeTaskStatusPatch = {
      status: queuePaused ? "paused" : "running",
      canPause: false,
      pauseDisabledReason: null,
      pauseTransition: null,
      pausedAt: queuePaused ? Date.now() : null,
    };
    const pipelineId = getCompositePipelineId(job);
    if (pipelineId) {
      pushCompositeRunningUpdate(job, detail, null, patch);
      return;
    }
    const t = state.activeTasks[job.taskId];
    if (t && (t.status === "running" || t.status === "paused")) {
      pushCompositeRunningUpdate(job, detail, null, patch);
    }
  });
}

function findActiveCompositeController(taskId: string): ActiveCompositeController | undefined {
  const direct = activeCompositeControllers.get(taskId);
  if (direct) return direct;
  for (const ctrl of activeCompositeControllers.values()) {
    if (ctrl.job.pipelineTaskId === taskId) return ctrl;
  }
  return undefined;
}

function findQueuedCompositeJob(taskId: string): QueuedCompositeJob | undefined {
  return compositeQueue.find((j) => j.taskId === taskId || j.pipelineTaskId === taskId);
}

export async function pauseCompositeTask(
  taskId: string
): Promise<{ ok: boolean; error?: string }> {
  const ctrl = findActiveCompositeController(taskId);
  if (!ctrl) {
    const queued = findQueuedCompositeJob(taskId);
    if (queued) {
      setProcessingQueuePaused(true);
      return { ok: true };
    }
    return { ok: false, error: "Composite task is not currently active." };
  }
  if (ctrl.isFinalizing) {
    return {
      ok: false,
      error: "Cannot pause during MP4 finalization (+faststart). Wait for the file write to finish.",
    };
  }
  if (ctrl.isPaused) {
    return { ok: true };
  }
  if (!ctrl.child.pid) {
    return { ok: false, error: "FFmpeg process PID is unavailable." };
  }

  const displayName = path.basename(ctrl.job.outputVideoPath);
  pushCompositeRunningUpdate(ctrl.job, `Pausing... · ${ctrl.lastDetail || "Encoding"}`, ctrl.lastPercent, {
    status: "running",
    canPause: true,
    pauseDisabledReason: null,
    pauseTransition: "pausing",
  });

  const suspendRes = await suspendProcessByPid(ctrl.child.pid);
  if (!suspendRes.ok) {
    pushCompositeRunningUpdate(ctrl.job, ctrl.lastDetail || "Encoding frames...", ctrl.lastPercent, {
      status: "running",
      canPause: !ctrl.isFinalizing,
      pauseDisabledReason: ctrl.isFinalizing
        ? "Cannot pause during MP4 finalization (+faststart)"
        : null,
      pauseTransition: null,
    });
    return { ok: false, error: suspendRes.error || "Failed to suspend FFmpeg process." };
  }

  // Guard against a race where finalizing started while Win32 suspend was executing
  if (!activeCompositeControllers.has(ctrl.taskId) || cancelledCompositeTasks.has(ctrl.taskId)) {
    return { ok: false, error: "Composite job already exited or was cancelled." };
  }
  if (ctrl.isFinalizing) {
    await resumeProcessByPid(ctrl.child.pid);
    return {
      ok: false,
      error: "Composite entered MP4 finalization (+faststart); resumed immediately to protect file integrity.",
    };
  }

  ctrl.isPaused = true;
  ctrl.pausedAtMs = Date.now();

  // Hold remaining queued heavy jobs so CPU/GPU stay idle while paused
  setProcessingQueuePaused(true, { silentLog: true });

  const cleanDetail = ctrl.lastDetail.replace(/^Paused\s*\([^)]*\)\s*·\s*/i, "");
  pushCompositeRunningUpdate(
    ctrl.job,
    cleanDetail ? `Paused (0% GPU/CPU) · ${cleanDetail}` : "Paused (0% GPU/CPU)",
    ctrl.lastPercent,
    {
      status: "paused",
      canPause: true,
      pauseDisabledReason: null,
      pauseTransition: null,
      pausedAt: ctrl.pausedAtMs,
    }
  );

  addLog(
    `[Compositor] Paused ${displayName} (PID ${ctrl.child.pid} suspended; queued processing held).`
  );
  refreshPowerGuard();
  return { ok: true };
}

export async function resumeCompositeTask(
  taskId: string,
  options?: { unpauseQueue?: boolean }
): Promise<{ ok: boolean; error?: string }> {
  const ctrl = findActiveCompositeController(taskId);
  if (!ctrl) {
    const queued = findQueuedCompositeJob(taskId);
    if (queued) {
      setProcessingQueuePaused(false, { resumePausedActiveJobs: true });
      return { ok: true };
    }
    return { ok: false, error: "Composite task is not currently active." };
  }

  if (!ctrl.isPaused) {
    if (options?.unpauseQueue !== false && isProcessingQueuePaused()) {
      setProcessingQueuePaused(false, { resumePausedActiveJobs: false, silentLog: true });
    }
    return { ok: true };
  }

  if (!ctrl.child.pid) {
    return { ok: false, error: "FFmpeg process PID is unavailable." };
  }

  const displayName = path.basename(ctrl.job.outputVideoPath);
  pushCompositeRunningUpdate(ctrl.job, "Resuming GPU composite...", ctrl.lastPercent, {
    status: "paused",
    canPause: true,
    pauseDisabledReason: null,
    pauseTransition: "resuming",
    pausedAt: ctrl.pausedAtMs,
  });

  const resumeRes = await resumeProcessByPid(ctrl.child.pid);
  if (!resumeRes.ok) {
    pushCompositeRunningUpdate(
      ctrl.job,
      ctrl.lastDetail ? `Paused (0% GPU/CPU) · ${ctrl.lastDetail}` : "Paused (0% GPU/CPU)",
      ctrl.lastPercent,
      {
        status: "paused",
        canPause: true,
        pauseDisabledReason: null,
        pauseTransition: null,
        pausedAt: ctrl.pausedAtMs,
      }
    );
    return { ok: false, error: resumeRes.error || "Failed to resume FFmpeg process." };
  }

  if (ctrl.pausedAtMs) {
    ctrl.totalPausedMs += Math.max(0, Date.now() - ctrl.pausedAtMs);
    ctrl.pausedAtMs = null;
  }
  ctrl.isPaused = false;
  ctrl.onResumed?.();

  pushCompositeRunningUpdate(ctrl.job, ctrl.lastDetail || "Resuming GPU composite...", ctrl.lastPercent, {
    status: "running",
    canPause: !ctrl.isFinalizing,
    pauseDisabledReason: ctrl.isFinalizing
      ? "Cannot pause during MP4 finalization (+faststart)"
      : null,
    pauseTransition: null,
    pausedAt: null,
  });

  addLog(`[Compositor] Resumed ${displayName} (PID ${ctrl.child.pid}).`);

  if (options?.unpauseQueue !== false && isProcessingQueuePaused()) {
    setProcessingQueuePaused(false, { resumePausedActiveJobs: false, silentLog: true });
  }
  refreshPowerGuard();
  return { ok: true };
}

export async function resumeAllPausedComposites(): Promise<number> {
  const pausedIds = Array.from(activeCompositeControllers.values())
    .filter((c) => c.isPaused)
    .map((c) => c.taskId);
  let resumedCount = 0;
  for (const id of pausedIds) {
    const res = await resumeCompositeTask(id, { unpauseQueue: false });
    if (res.ok) resumedCount++;
  }
  return resumedCount;
}

function getMaxConcurrentJobs(): number {
  const configured = state.config?.compositor?.maxConcurrentJobs ?? 1;
  return Math.max(1, Math.min(3, Math.round(configured)));
}

export function pumpCompositeQueue() {
  if (isProcessingQueuePaused() || isChatRenderBlockingCompositor()) {
    refreshQueuedCompositeLabels();
    return;
  }
  const maxConcurrent = getMaxConcurrentJobs();
  while (activeCompositeProcesses.size < maxConcurrent && compositeQueue.length > 0) {
    if (isProcessingQueuePaused() || isChatRenderBlockingCompositor()) break;
    const next = compositeQueue.shift();
    if (!next) break;
    refreshQueuedCompositeLabels();
    runCompositeJob(next).catch((err) => {
      addLog(`[Compositor] Unhandled job error (${next.taskId}): ${err?.message || err}`);
    });
  }
}

export function toggleCompositeAutoDelete(taskId: string): boolean | null {
  const job =
    compositeJobsByTaskId.get(taskId) ||
    Array.from(compositeJobsByTaskId.values()).find((j) => j.pipelineTaskId === taskId);
  if (!job) return null;
  job.deleteInputsAfterComposite = !job.deleteInputsAfterComposite;
  const uiId = getCompositePipelineId(job) || job.taskId;
  if (state.activeTasks[uiId]) {
    state.activeTasks[uiId].autoDeleteInputs = job.deleteInputsAfterComposite;
  }
  const displayName = path.basename(job.outputVideoPath);
  addLog(
    `[Compositor] Auto-delete source inputs ${
      job.deleteInputsAfterComposite ? "enabled" : "disabled"
    } for ${displayName}.`
  );
  emitTasksDelta(() => Object.values(state.activeTasks), true);
  return job.deleteInputsAfterComposite;
}

async function runCompositeJob(job: QueuedCompositeJob): Promise<void> {
  const { taskId, req, outputVideoPath, outputSidecarPath } = job;
  const exportDir = path.dirname(outputVideoPath);
  const displayName = path.basename(outputVideoPath);

  if (cancelledCompositeTasks.has(taskId) || state.activeTasks[taskId]?.cancelled) {
    cancelledCompositeTasks.delete(taskId);
    markCompositeCancelled(job);
    pumpCompositeQueue();
    return;
  }

  // Reserve concurrency slot immediately with a placeholder entry until ChildProcess spawns
  activeCompositeProcesses.set(taskId, null as unknown as ChildProcess);

  try {
    await fs.promises.mkdir(exportDir, { recursive: true });

    // Pre-flight disk space check on export drive
    try {
      const disk = await checkDiskSpace(exportDir);
      if (disk && typeof disk.free === "number" && disk.free < 2 * 1024 * 1024 * 1024) {
        throw new Error(
          `Low disk space in export folder (${formatSizeShort(disk.free)} free). Free up at least 2 GB before compositing.`
        );
      }
    } catch (diskErr: any) {
      if (diskErr?.message?.includes("Low disk space")) {
        throw diskErr;
      }
    }

    pushCompositeRunningUpdate(job, "Probing media streams & GPU...", null);

    const tdPath = state.config?.tdPath || "";
    const [ffmpegPath, encoderProbe, videoMeta, chatMeta] = await Promise.all([
      ensureFfmpeg(tdPath),
      probeCompositorEncoders(tdPath),
      probeMediaInfo(req.videoPath, tdPath),
      probeMediaInfo(req.chatPath, tdPath),
    ]);

    const layout = sanitizeCompositorLayout(req.layout);
    const geom = computeCompositeGeometry(videoMeta, chatMeta, req.resolutionMode || "match_source", layout);
    const useVp9Alpha = shouldUseVp9AlphaDecoder(req.chatPath, chatMeta);
    const hasMask = Boolean(req.maskPath);

    const videoDuration = videoMeta.durationSec || 0;
    const trimStart =
      typeof req.trimStartSec === "number" && Number.isFinite(req.trimStartSec) && req.trimStartSec > 0
        ? Math.min(req.trimStartSec, Math.max(0, videoDuration - 1))
        : 0;
    const trimEnd =
      typeof req.trimEndSec === "number" &&
      Number.isFinite(req.trimEndSec) &&
      req.trimEndSec > trimStart
        ? videoDuration > 0
          ? Math.min(req.trimEndSec, videoDuration)
          : req.trimEndSec
        : videoDuration;
    const targetDuration = trimEnd > trimStart ? trimEnd - trimStart : videoDuration;

    const compDefaults = sanitizeCompositorConfig(state.config?.compositor);
    const wants10Bit =
      Boolean(req.nvenc10Bit !== undefined ? req.nvenc10Bit : compDefaults.nvenc10Bit !== false) &&
      ((req.encoder === "hevc_nvenc" && encoderProbe.supportsHevc10Bit !== false) ||
        req.encoder === "av1_nvenc" ||
        req.encoder === "libx265");

    const maxConcurrent = getMaxConcurrentJobs();
    const cpuCount = Math.max(4, os.cpus().length || 8);
    // Only bound per-job CPU threads when multiple compositor jobs are actually running/queued,
    // so single-job runs never throttle libvpx-vp9 alpha decoding below full NVENC throughput.
    const activeOrQueuedJobs = activeCompositeProcesses.size + compositeQueue.length;
    const effectiveConcurrency = Math.min(maxConcurrent, Math.max(1, activeOrQueuedJobs));
    const perJobThreads =
      effectiveConcurrency > 1 ? Math.max(4, Math.floor(cpuCount / effectiveConcurrency)) : 0;

    type CompositeExecMode = "cuda_overlay" | "nvdec_cpu_overlay" | "cpu_decode";
    const splitTokens = encoderProbe.splitEncodeTokens || {
      three: "3",
      two: "2",
      forced: encoderProbe.preferredSplitEncodeMode || "forced",
      auto: "auto",
    };

    const requestedSplitPref =
      req.splitEncodeMode || state.config?.compositor?.splitEncodeMode || "3";

    const splitCandidateChain: Array<string | undefined> = [];
    if (
      req.useSplitFrameEncode &&
      encoderProbe.supportsSplitFrameEncode &&
      (req.encoder === "hevc_nvenc" || req.encoder === "av1_nvenc") &&
      geom.outputHeight >= 1440
    ) {
      const pushUnique = (val: string | undefined) => {
        if (!splitCandidateChain.includes(val)) splitCandidateChain.push(val);
      };
      if (requestedSplitPref === "3") {
        pushUnique(splitTokens.three || "3");
        pushUnique(splitTokens.forced || "forced");
      } else if (requestedSplitPref === "2") {
        pushUnique(splitTokens.two || "2");
        pushUnique(splitTokens.forced || "forced");
      } else if (requestedSplitPref === "forced") {
        pushUnique(splitTokens.forced || "forced");
      } else {
        pushUnique(splitTokens.auto || "auto");
      }
      pushUnique(undefined);
    } else {
      splitCandidateChain.push(undefined);
    }

    interface CompositePassResult {
      ok: boolean;
      stderr: string;
      code: number | null;
      elapsedSec: number;
      encodeElapsedSec: number;
      finalizeElapsedSec: number;
      avgFps: number;
      lastSpeed: string;
    }

    const useFastStart =
      typeof req.fastStart === "boolean"
        ? req.fastStart
        : state.config?.compositor?.fastStart !== false;

    const executePass = (
      mode: CompositeExecMode,
      splitEncodeToken?: string,
      useNvencQualityExtras = true,
      use10Bit = false,
      useLookaheadLevel = true
    ): Promise<CompositePassResult> => {
      return new Promise((resolve) => {
        const isCudaOverlay = mode === "cuda_overlay";
        const useNvdec = mode === "cuda_overlay" || mode === "nvdec_cpu_overlay";
        const cpuPixFmt =
          use10Bit && (req.encoder === "hevc_nvenc" || req.encoder === "av1_nvenc")
            ? "p010le"
            : use10Bit && req.encoder === "libx265"
            ? "yuv420p10le"
            : "yuv420p";
        const activeFilterComplex = isCudaOverlay
          ? buildCudaOverlayFilterComplex(geom, layout, hasMask, use10Bit)
          : buildFilterComplex(videoMeta, chatMeta, geom, layout, hasMask, cpuPixFmt);
        const encoderArgs = buildEncoderArgs(req, geom, splitEncodeToken, {
          isCudaFrames: isCudaOverlay,
          useNvencQualityExtras,
          use10Bit,
          useLookaheadLevel,
          supportsMultipass: encoderProbe.supportsMultipass,
          supportsLookaheadLevel: encoderProbe.supportsLookaheadLevel,
        });

        const isDebugLogs = getLogVerbosity() === "debug";
        const args: string[] = [
          "-y",
          "-hide_banner",
          "-loglevel",
          isDebugLogs ? "info" : "warning",
          "-progress",
          "pipe:1",
          "-nostats",
        ];

        if (isCudaOverlay) {
          args.push("-init_hw_device", "cuda=cu:0", "-filter_hw_device", "cu");
        }

        if (perJobThreads > 0) {
          args.push("-filter_complex_threads", String(perJobThreads));
        }

        // Input 0: Gameplay video (zero-copy NVDEC -> VRAM in cuda_overlay mode)
        if (useNvdec && req.encoder.endsWith("_nvenc")) {
          if (isCudaOverlay) {
            args.push("-hwaccel", "cuda", "-hwaccel_device", "cu", "-hwaccel_output_format", "cuda");
          } else {
            args.push("-hwaccel", "cuda");
          }
        }
        if (trimStart > 0) {
          args.push("-ss", trimStart.toFixed(3));
        }
        args.push("-i", req.videoPath);

        // Input 1: Rendered chat (explicit libvpx-vp9 for VP9 alpha)
        const syncOffset = layout.chatSyncOffsetSec || 0;
        const rawChatSeek = trimStart - syncOffset;
        if (rawChatSeek < 0) {
          args.push("-itsoffset", Math.abs(rawChatSeek).toFixed(3));
        }
        if (perJobThreads > 0) {
          args.push("-threads", String(perJobThreads));
        }
        if (useVp9Alpha) {
          args.push("-c:v", "libvpx-vp9");
        }
        if (rawChatSeek > 0) {
          args.push("-ss", rawChatSeek.toFixed(3));
        }
        args.push("-i", req.chatPath);

        // Input 2: Optional mask file (--generate-mask)
        if (req.maskPath) {
          if (rawChatSeek < 0) {
            args.push("-itsoffset", Math.abs(rawChatSeek).toFixed(3));
          }
          if (rawChatSeek > 0) {
            args.push("-ss", rawChatSeek.toFixed(3));
          }
          args.push("-i", req.maskPath);
        }

        args.push(
          "-filter_complex",
          activeFilterComplex,
          "-map",
          "[vout]",
          "-map",
          "0:a?"
        );

        // Always clamp output duration to targetDuration (gameplay VOD length on untrimmed exports,
        // or exact trim span on trimmed exports) so +1–2s trailing chat rounding padding is cleanly truncated at the tail.
        if (targetDuration > 0) {
          args.push("-t", targetDuration.toFixed(3));
        }

        args.push(...encoderArgs, "-c:a", "copy");
        if (useFastStart) {
          args.push("-movflags", "+faststart");
        }
        args.push(outputVideoPath);

        const pipelineLabel = isCudaOverlay
          ? "CUDA Zero-Copy (NVDEC + overlay_cuda)"
          : useNvdec && req.encoder.endsWith("_nvenc")
          ? "NVDEC + CPU Overlay"
          : "CPU Decode + CPU Overlay";

        const fullCmdStr = formatCommandForLog(ffmpegPath, args);
        addLog(
          `[Compositor] Starting ${displayName} (${geom.outputWidth}x${geom.outputHeight}, ${req.encoder}${
            use10Bit ? " 10-bit" : ""
          }, ${useVp9Alpha ? "VP9-Alpha" : hasMask ? "Mask-Alpha" : "Standard"}, ${pipelineLabel}${
            useFastStart ? ", +faststart" : ", faststart off"
          })...`
        );
        addLog(`[FFmpeg Cmd] [Compositor] ${fullCmdStr}`);

        const child = spawn(ffmpegPath, args);
        activeCompositeProcesses.set(taskId, child);

        let stderrBuf = "";
        let progressBuf = "";
        let lastUiUpdateMs = 0;
        let currentFps = 0;
        let currentSpeed = "";
        let currentOutTimeSec = 0;
        let lastOutTimeSec = -1;
        let currentSizeBytes = 0;
        const startWallMs = Date.now();
        let lastProgressAdvanceMs = startWallMs;
        let finalizeStartWallMs = 0;
        let progressEnded = false;
        let loggedFinalizing = false;

        const controller: ActiveCompositeController = {
          taskId,
          job,
          child,
          isPaused: false,
          isFinalizing: false,
          pausedAtMs: null,
          totalPausedMs: 0,
          lastDetail: "Encoding frames...",
          lastPercent: null,
          onResumed: () => {
            lastProgressAdvanceMs = Date.now();
          },
        };
        activeCompositeControllers.set(taskId, controller);

        const getCurrentPausedMs = (nowMs: number = Date.now()): number =>
          controller.totalPausedMs +
          (controller.isPaused && controller.pausedAtMs
            ? Math.max(0, nowMs - controller.pausedAtMs)
            : 0);

        pushCompositeRunningUpdate(job, "Starting GPU compositor...", 0, {
          status: "running",
          canPause: Boolean(child.pid),
          pauseDisabledReason: null,
          pauseTransition: null,
          pausedAt: null,
        });

        const enterFinalizing = (anchorMs: number) => {
          controller.isFinalizing = true;
          if (!finalizeStartWallMs) {
            finalizeStartWallMs = anchorMs;
            if (!loggedFinalizing) {
              loggedFinalizing = true;
              const encSec = Math.max(0, (anchorMs - startWallMs - getCurrentPausedMs(anchorMs)) / 1000);
              addLog(
                `[Compositor] Encoding finished for ${displayName} in ${formatDurationShort(encSec)}; finalizing MP4${
                  useFastStart ? " (+faststart moov relocation)" : ""
                }...`
              );
            }
          }
        };

        const pushFinalizingStatus = (nowMs: number) => {
          if (cancelledCompositeTasks.has(taskId) || !finalizeStartWallMs) return;
          const finSec = Math.max(0, (nowMs - finalizeStartWallMs) / 1000);
          const totalElapsedSec = Math.max(
            0,
            (nowMs - startWallMs - getCurrentPausedMs(nowMs)) / 1000
          );
          const finParts: string[] = [
            "100%",
            useFastStart
              ? `Finalizing MP4 (faststart rewrite · ${formatDurationShort(finSec)})`
              : `Finalizing MP4 (${formatDurationShort(finSec)})`,
          ];
          if (totalElapsedSec >= 1) finParts.push(`Elapsed ${formatDurationShort(totalElapsedSec)}`);
          if (currentSizeBytes > 0) finParts.push(formatSizeShort(currentSizeBytes));
          const finDetail = finParts.join(" · ");
          controller.lastDetail = finDetail;
          controller.lastPercent = 100;
          pushCompositeRunningUpdate(job, finDetail, 100, {
            status: "running",
            canPause: false,
            pauseDisabledReason: "Cannot pause during MP4 finalization (+faststart)",
            pauseTransition: null,
            pausedAt: null,
          });
        };

        // FFmpeg emits no -progress updates during av_write_trailer / +faststart file relocation.
        // Detect when frame encoding stops advancing at the end of the timeline and show a live finalizing phase.
        const finalizingTicker = setInterval(() => {
          if (controller.isPaused || cancelledCompositeTasks.has(taskId)) return;
          const now = Date.now();
          if (!finalizeStartWallMs && targetDuration > 0 && currentOutTimeSec > 0) {
            const nearEndByPct =
              currentOutTimeSec / targetDuration >= 0.995 && now - lastProgressAdvanceMs >= 3000;
            const nearEndBySec =
              currentOutTimeSec >= Math.max(0, targetDuration - 2) &&
              now - lastProgressAdvanceMs >= 2500;
            if (nearEndByPct || nearEndBySec) {
              enterFinalizing(lastProgressAdvanceMs);
            }
          }
          if (finalizeStartWallMs > 0) {
            pushFinalizingStatus(now);
          }
        }, 1000);

        child.stdout?.on("data", (chunk: Buffer) => {
          progressBuf += chunk.toString();
          const lines = progressBuf.split(/\r?\n/);
          progressBuf = lines.pop() || "";

          for (const line of lines) {
            const eq = line.indexOf("=");
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const val = line.slice(eq + 1).trim();

            if (key === "fps") {
              const f = parseFloat(val);
              if (Number.isFinite(f)) currentFps = Math.round(f);
            } else if (key === "speed") {
              currentSpeed = val;
            } else if (key === "out_time_us" || key === "out_time_ms") {
              const us = parseInt(val, 10);
              if (Number.isFinite(us) && us >= 0) {
                const nextSec = us / 1_000_000;
                if (nextSec > lastOutTimeSec + 0.01) {
                  lastOutTimeSec = nextSec;
                  lastProgressAdvanceMs = Date.now();
                  // If encoding resumed after a brief stall before progress=end, clear tentative finalizing state
                  if (!progressEnded && finalizeStartWallMs > 0) {
                    finalizeStartWallMs = 0;
                    controller.isFinalizing = false;
                  }
                }
                currentOutTimeSec = nextSec;
              }
            } else if (key === "total_size") {
              const sz = parseInt(val, 10);
              if (Number.isFinite(sz) && sz > 0) currentSizeBytes = sz;
            } else if (key === "progress") {
              const now = Date.now();
              if (val === "end") {
                progressEnded = true;
                enterFinalizing(now);
                pushFinalizingStatus(now);
                continue;
              }
              if (
                !controller.isPaused &&
                !finalizeStartWallMs &&
                now - lastUiUpdateMs >= 800 &&
                !cancelledCompositeTasks.has(taskId)
              ) {
                lastUiUpdateMs = now;
                const pct =
                  targetDuration > 0
                    ? Math.min(99.9, Math.max(0, (currentOutTimeSec / targetDuration) * 100))
                    : 0;
                const speedNum = parseFloat(currentSpeed.replace(/x$/i, ""));
                const etaSec =
                  targetDuration > 0 && Number.isFinite(speedNum) && speedNum > 0.05
                    ? Math.max(0, (targetDuration - currentOutTimeSec) / speedNum)
                    : 0;

                const elapsedSec = Math.max(
                  0,
                  (now - startWallMs - getCurrentPausedMs(now)) / 1000
                );
                const parts: string[] = [];
                if (targetDuration > 0) parts.push(`${pct.toFixed(1)}%`);
                if (currentFps > 0) parts.push(`${currentFps} fps`);
                if (currentSpeed && currentSpeed !== "N/A") parts.push(currentSpeed);
                if (elapsedSec >= 1) parts.push(`Elapsed ${formatDurationShort(elapsedSec)}`);
                if (etaSec > 0) parts.push(`ETA ${formatDurationShort(etaSec)}`);
                if (currentSizeBytes > 0) parts.push(formatSizeShort(currentSizeBytes));

                const detailStr = parts.length > 0 ? parts.join(" · ") : "Encoding frames...";
                controller.lastDetail = detailStr;
                controller.lastPercent = targetDuration > 0 ? pct : null;

                pushCompositeRunningUpdate(job, detailStr, targetDuration > 0 ? pct : null, {
                  status: "running",
                  canPause: Boolean(child.pid),
                  pauseDisabledReason: null,
                  pauseTransition: null,
                  pausedAt: null,
                });
              }
            }
          }
        });

        child.stderr?.on("data", (d: Buffer) => {
          stderrBuf += d.toString();
          if (stderrBuf.length > 16000) {
            stderrBuf = stderrBuf.slice(-16000);
          }
        });

        child.on("close", (code) => {
          clearInterval(finalizingTicker);
          const nowMs = Date.now();
          const pausedMs = getCurrentPausedMs(nowMs);
          activeCompositeControllers.delete(taskId);
          const elapsedSec = Math.max(0, (nowMs - startWallMs - pausedMs) / 1000);
          const encodeElapsedSec =
            finalizeStartWallMs > 0
              ? Math.max(0.1, (finalizeStartWallMs - startWallMs - pausedMs) / 1000)
              : elapsedSec;
          const finalizeElapsedSec =
            finalizeStartWallMs > 0 ? Math.max(0, elapsedSec - encodeElapsedSec) : 0;

          if (stderrBuf.trim()) {
            if (code !== 0) {
              addLog(`[Compositor FFmpeg Output] ${stderrBuf.trim()}`);
            } else {
              addLog(`[Compositor Debug] ${stderrBuf.trim()}`, "debug");
            }
          }
          const speedDenominatorSec = finalizeElapsedSec >= 5 ? encodeElapsedSec : elapsedSec;
          const effectiveSpeedStr =
            targetDuration > 0 && speedDenominatorSec > 0.5
              ? `${(targetDuration / speedDenominatorSec).toFixed(1)}x`
              : currentSpeed || "";
          const effectiveAvgFps =
            currentFps > 0
              ? currentFps
              : targetDuration > 0 && speedDenominatorSec > 0.5 && videoMeta.fps > 0
              ? Math.round((targetDuration / speedDenominatorSec) * videoMeta.fps)
              : 0;
          if (code === 0) {
            const breakdownNote =
              finalizeElapsedSec >= 5
                ? ` (encode ${formatDurationShort(encodeElapsedSec)}, ${
                    useFastStart ? "faststart" : "finalize"
                  } ${formatDurationShort(finalizeElapsedSec)})`
                : "";
            addLog(
              `[Compositor] Finished ${displayName} in ${formatDurationShort(elapsedSec)}${breakdownNote} (avg/last ${effectiveAvgFps} fps, ${effectiveSpeedStr || "N/A"}).`
            );
          }
          resolve({
            ok: code === 0,
            stderr: stderrBuf.trim(),
            code,
            elapsedSec,
            encodeElapsedSec,
            finalizeElapsedSec,
            avgFps: effectiveAvgFps,
            lastSpeed: effectiveSpeedStr,
          });
        });

        child.on("error", (err) => {
          clearInterval(finalizingTicker);
          const nowMs = Date.now();
          const pausedMs = getCurrentPausedMs(nowMs);
          activeCompositeControllers.delete(taskId);
          const elapsedSec = Math.max(0, (nowMs - startWallMs - pausedMs) / 1000);
          resolve({
            ok: false,
            stderr: err.message,
            code: -1,
            elapsedSec,
            encodeElapsedSec: elapsedSec,
            finalizeElapsedSec: 0,
            avgFps: 0,
            lastSpeed: "",
          });
        });
      });
    };

    const wantsHwDecode = Boolean(req.useHwDecode && req.encoder.endsWith("_nvenc"));
    const canUseCudaOverlay =
      wantsHwDecode &&
      Boolean(encoderProbe.supportsOverlayCuda) &&
      Boolean(encoderProbe.supportsScaleCuda) &&
      layout.layoutMode === "overlay";

    let activeMode: CompositeExecMode = canUseCudaOverlay
      ? "cuda_overlay"
      : wantsHwDecode
      ? "nvdec_cpu_overlay"
      : "cpu_decode";

    let splitChainIdx = 0;
    let activeSplitToken = splitCandidateChain[splitChainIdx];
    let activeQualityExtras = true;
    let active10Bit = wants10Bit;
    let activeLookaheadLevel = Boolean(encoderProbe.supportsLookaheadLevel);
    let result = await executePass(
      activeMode,
      activeSplitToken,
      activeQualityExtras,
      active10Bit,
      activeLookaheadLevel
    );

    const isLookaheadLevelRejection = (stderr: string) =>
      /lookahead_level|Unrecognized option.*lookahead_level|Invalid.*lookahead_level/i.test(stderr);

    // If the GPU/driver rejects -lookahead_level (e.g. pre-Ada card or older driver), drop only -lookahead_level and keep all other quality settings
    if (
      !result.ok &&
      activeLookaheadLevel &&
      req.encoder.endsWith("_nvenc") &&
      !cancelledCompositeTasks.has(taskId) &&
      (isLookaheadLevelRejection(result.stderr) ||
        /NV_ENC_ERR_UNSUPPORTED_PARAM|NV_ENC_ERR_INVALID_PARAM|InitializeEncoder failed/i.test(
          result.stderr
        ))
    ) {
      activeLookaheadLevel = false;
      addLog(
        `[Compositor] NVENC rejected -lookahead_level for ${displayName}. Retrying without lookahead_level...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    const is10BitRejection = (stderr: string) =>
      /p010le|yuv420p10|main10|10-?bit|Unsupported input format|Unsupported pixel format|Impossible to convert between the formats|10 bit encode not supported/i.test(
        stderr
      );

    // If 10-bit surface conversion or main10 profile is rejected, step down cleanly to 8-bit while keeping CUDA zero-copy intact
    if (
      !result.ok &&
      active10Bit &&
      !cancelledCompositeTasks.has(taskId) &&
      is10BitRejection(result.stderr)
    ) {
      active10Bit = false;
      addLog(
        `[Compositor] 10-bit encode/format was rejected for ${displayName}. Falling back to 8-bit yuv420p on the same pipeline...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    const isNvencQualityExtrasRejection = (stderr: string) =>
      /b_ref_mode|B frames as references|lookahead|rc-lookahead|multiple reference frames|does not support B|multipass|aq-strength|qmax/i.test(
        stderr
      );

    // If the GPU/driver explicitly rejects B-frame pyramid, multipass, AQ strength, or lookahead, retry cleanly without them while preserving split-frame encoding
    if (
      !result.ok &&
      activeQualityExtras &&
      req.encoder.endsWith("_nvenc") &&
      !cancelledCompositeTasks.has(taskId) &&
      isNvencQualityExtrasRejection(result.stderr)
    ) {
      activeQualityExtras = false;
      addLog(
        `[Compositor] NVENC rejected advanced quality flags for ${displayName}. Retrying with standard NVENC flags...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    // Fallback tier 0: if a higher strip count or forced split-frame mode is rejected by the GPU/driver
    // (e.g. 2-NVENC card rejecting 3 strips, or 1-NVENC card rejecting forced), step cleanly down the
    // split-encode chain (e.g. 3 -> forced -> off) on the SAME CUDA zero-copy pipeline before downgrading overlay_cuda.
    const isSplitEncodeRejection = (stderr: string) =>
      /split_encode|NV_ENC_ERR_UNSUPPORTED_PARAM|NV_ENC_ERR_INVALID_PARAM|InitializeEncoder failed|does not support split|Error while opening encoder|No capable devices/i.test(
        stderr
      );

    while (
      !result.ok &&
      activeSplitToken !== undefined &&
      splitChainIdx + 1 < splitCandidateChain.length &&
      !cancelledCompositeTasks.has(taskId) &&
      isSplitEncodeRejection(result.stderr)
    ) {
      const prevToken = activeSplitToken;
      splitChainIdx++;
      activeSplitToken = splitCandidateChain[splitChainIdx];
      addLog(
        `[Compositor] Split-frame mode "${prevToken}" was rejected by NVENC for ${displayName}. Retrying with ${
          activeSplitToken ? `split-frame "${activeSplitToken}"` : "standard single-engine NVENC"
        }...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    // Fallback tier 0b: if NVENC still rejects encoder params after stepping down split-frame, retry without quality extras
    if (
      !result.ok &&
      activeQualityExtras &&
      req.encoder.endsWith("_nvenc") &&
      !cancelledCompositeTasks.has(taskId) &&
      isSplitEncodeRejection(result.stderr)
    ) {
      activeQualityExtras = false;
      addLog(
        `[Compositor] NVENC rejected encoder parameters for ${displayName}. Retrying without advanced NVENC quality extras...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    // Fallback tier 0c: if CUDA zero-copy failed while 10-bit scale_cuda=format=p010le was active, retry CUDA zero-copy in 8-bit before leaving VRAM
    if (
      !result.ok &&
      activeMode === "cuda_overlay" &&
      active10Bit &&
      !cancelledCompositeTasks.has(taskId)
    ) {
      active10Bit = false;
      addLog(
        `[Compositor] CUDA zero-copy 10-bit surface failed for ${displayName}. Retrying CUDA zero-copy in 8-bit...`
      );
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    // Fallback tier 1: if CUDA zero-copy overlay_cuda fails (e.g. older FFmpeg without yuva420p CUDA support), retry with NVDEC + CPU overlay
    if (!result.ok && activeMode === "cuda_overlay" && !cancelledCompositeTasks.has(taskId)) {
      addLog(
        `[Compositor] CUDA zero-copy overlay_cuda failed for ${displayName} (${result.stderr.split("\n").slice(-1)[0] || "unknown"}). Retrying with NVDEC + CPU overlay...`
      );
      pushCompositeRunningUpdate(job, "Retrying with NVDEC + CPU overlay...", null);
      activeMode = "nvdec_cpu_overlay";
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    // Fallback tier 2: if NVDEC hardware decode fails on an incompatible stream, retry with full CPU decode + GPU encode
    if (!result.ok && activeMode === "nvdec_cpu_overlay" && !cancelledCompositeTasks.has(taskId)) {
      addLog(
        `[Compositor] NVDEC hardware decode failed for ${displayName} (${result.stderr.split("\n").slice(-1)[0] || "unknown"}). Retrying with CPU decode + GPU encode...`
      );
      pushCompositeRunningUpdate(job, "Retrying without NVDEC hardware decode...", null);
      activeMode = "cpu_decode";
      result = await executePass(
        activeMode,
        activeSplitToken,
        activeQualityExtras,
        active10Bit,
        activeLookaheadLevel
      );
    }

    if (cancelledCompositeTasks.has(taskId) || state.activeTasks[taskId]?.cancelled) {
      cancelledCompositeTasks.delete(taskId);
      try {
        if (fs.existsSync(outputVideoPath)) await fs.promises.unlink(outputVideoPath);
      } catch {}
      addLog(`[Compositor] Cancelled composite job: ${displayName}`);
      markCompositeCancelled(job);
      return;
    }

    if (!result.ok) {
      try {
        if (fs.existsSync(outputVideoPath) && fs.statSync(outputVideoPath).size < 1024 * 64) {
          await fs.promises.unlink(outputVideoPath);
        }
      } catch {}
      const shortErr =
        result.stderr
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .slice(-2)
          .join(" | ") || `FFmpeg exited with code ${result.code}`;
      addLog(`[Compositor] Failed ${displayName}: ${shortErr}`);
      const pipelineId = getCompositePipelineId(job);
      if (pipelineId) {
        updatePipelineStage(
          pipelineId,
          "composite",
          { status: "error", detail: shortErr, percent: null },
          {
            status: "error",
            actionRequired: true,
            activeCompositeTaskId: null,
            autoDeleteInputs: null,
            actions: [{ label: "Open Folder", value: "open_folder" }],
          }
        );
      } else {
        updateTask(taskId, `Composite Failed: ${displayName}`, shortErr, "error", true, [
          { label: "Close", value: "dismiss" },
        ]);
      }
      return;
    }

    // Write YouTube metadata sidecar (.youtube.txt) next to the finished MP4
    let sidecarWritten = false;
    if (req.metadata?.writeSidecar && outputSidecarPath) {
      try {
        const sidecarBody = buildMetadataSidecarText(req.metadata, outputVideoPath, req);
        await fs.promises.writeFile(outputSidecarPath, sidecarBody, "utf8");
        sidecarWritten = true;
      } catch (scErr: any) {
        addLog(`[Compositor] Warning: failed to write metadata sidecar: ${scErr?.message || scErr}`);
      }
    }

    let finalSize = 0;
    try {
      finalSize = (await fs.promises.stat(outputVideoPath)).size;
    } catch {}

    // Safe verified auto-deletion of source input videos (never deletes chat .json or folder metadata)
    let deletedInputsCount = 0;
    if (job.deleteInputsAfterComposite) {
      try {
        if (!fs.existsSync(outputVideoPath) || finalSize < 64 * 1024) {
          addLog(
            `[Compositor] Skipped auto-delete for ${displayName}: output file verification failed (missing or too small).`
          );
        } else {
          const outMeta = await probeMediaInfo(outputVideoPath, tdPath);
          const toleranceSec = Math.max(5, targetDuration * 0.02);
          const durationValid =
            outMeta.durationSec > 0 &&
            (targetDuration <= 0 || Math.abs(outMeta.durationSec - targetDuration) <= toleranceSec);

          if (!durationValid) {
            addLog(
              `[Compositor] Skipped auto-delete for ${displayName}: output duration ${outMeta.durationSec.toFixed(
                1
              )}s did not match target ${targetDuration.toFixed(1)}s.`
            );
          } else {
            const resolvedOut = path.resolve(outputVideoPath).toLowerCase();
            const candidates = [req.videoPath, req.chatPath, req.maskPath].filter(
              (p): p is string => Boolean(p && path.resolve(p).toLowerCase() !== resolvedOut)
            );
            const deletedNames: string[] = [];
            for (const srcPath of candidates) {
              try {
                if (fs.existsSync(srcPath)) {
                  await fs.promises.unlink(srcPath);
                  deletedNames.push(path.basename(srcPath));
                  deletedInputsCount++;
                }
              } catch (delErr: any) {
                addLog(
                  `[Compositor] Warning: could not auto-delete ${path.basename(srcPath)}: ${
                    delErr?.message || delErr
                  }`
                );
              }
            }
            if (deletedNames.length > 0) {
              addLog(
                `[Compositor] Verified ${displayName} (${outMeta.durationSec.toFixed(
                  1
                )}s) and auto-deleted source input video(s): ${deletedNames.join(", ")}.`
              );
            }
          }
        }
      } catch (verifyErr: any) {
        addLog(
          `[Compositor] Skipped auto-delete for ${displayName} due to verification error: ${
            verifyErr?.message || verifyErr
          }`
        );
      }
    }

    const summaryParts: string[] = [
      formatSizeShort(finalSize),
      `${geom.outputWidth}×${geom.outputHeight} ${req.encoder}`,
    ];
    if (result.elapsedSec > 0) {
      if (result.finalizeElapsedSec >= 5) {
        summaryParts.push(
          `${formatDurationShort(result.elapsedSec)} (${formatDurationShort(result.finalizeElapsedSec)} ${
            useFastStart ? "faststart" : "finalize"
          })`
        );
      } else {
        summaryParts.push(formatDurationShort(result.elapsedSec));
      }
    }
    if (result.avgFps > 0 && result.lastSpeed && result.lastSpeed !== "N/A") {
      summaryParts.push(`${result.avgFps} fps (${result.lastSpeed})`);
    } else if (result.lastSpeed && result.lastSpeed !== "N/A") {
      summaryParts.push(result.lastSpeed);
    }
    if (sidecarWritten) {
      summaryParts.push("+ .youtube.txt");
    }
    if (deletedInputsCount > 0) {
      summaryParts.push(`Cleaned ${deletedInputsCount} source${deletedInputsCount === 1 ? "" : "s"}`);
    }
    const summary = summaryParts.join(" · ");

    const pipelineId = getCompositePipelineId(job);
    if (pipelineId) {
      const fallbackDurationPatch =
        !state.activeTasks[pipelineId]?.segmentDurationSec && targetDuration > 0
          ? { segmentDurationSec: targetDuration }
          : {};
      updatePipelineStage(
        pipelineId,
        "composite",
        { status: "success", detail: summary, percent: 100 },
        {
          status: "success",
          actionRequired: false,
          exportFolderPath: exportDir,
          activeCompositeTaskId: null,
          autoDeleteInputs: null,
          ...fallbackDurationPatch,
          actions: [{ label: "Open Folder", value: "open_folder" }],
        }
      );
    } else {
      updateTask(taskId, `Composited: ${displayName}`, summary, "success", false, [
        { label: "Open Folder", value: "open_folder" },
      ]);
      if (state.activeTasks[taskId]) {
        state.activeTasks[taskId].folderPath = exportDir;
        state.activeTasks[taskId].exportFolderPath = exportDir;
        state.activeTasks[taskId].channelLogin = req.channelLogin;
        state.activeTasks[taskId].gameName = req.gameName;
        if (targetDuration > 0) {
          state.activeTasks[taskId].segmentDurationSec = targetDuration;
        }
        delete state.activeTasks[taskId].autoDeleteInputs;
      }
    }
  } catch (err: any) {
    addLog(`[Compositor] Error for ${displayName}: ${err?.message || err}`);
    const pipelineId = getCompositePipelineId(job);
    if (pipelineId) {
      updatePipelineStage(
        pipelineId,
        "composite",
        { status: "error", detail: err?.message || "Unexpected compositor error", percent: null },
        {
          status: "error",
          actionRequired: true,
          activeCompositeTaskId: null,
          autoDeleteInputs: null,
          actions: [{ label: "Open Folder", value: "open_folder" }],
        }
      );
    } else {
      updateTask(
        taskId,
        `Composite Failed: ${displayName}`,
        err?.message || "Unexpected compositor error",
        "error",
        true,
        [{ label: "Close", value: "dismiss" }]
      );
      if (state.activeTasks[taskId]) {
        delete state.activeTasks[taskId].autoDeleteInputs;
      }
    }
  } finally {
    activeCompositeProcesses.delete(taskId);
    activeCompositeControllers.delete(taskId);
    compositeJobsByTaskId.delete(taskId);
    notifyHeavyJobIdle();
    refreshPowerGuard();
  }
}

/**
 * Validates and queues a new headless composite export job into the dedicated GPU worker queue.
 */
export async function enqueueCompositeJob(rawReq: CompositorJobRequest): Promise<{
  taskId: string;
  outputVideoPath: string;
  outputSidecarPath?: string;
  exportDir: string;
}> {
  const videoPath = validateMediaFilePath(rawReq.videoPath, ALLOWED_VIDEO_EXTS, "Gameplay video");
  const chatPath = validateMediaFilePath(rawReq.chatPath, ALLOWED_CHAT_EXTS, "Rendered chat video");
  const maskPath = rawReq.maskPath
    ? validateMediaFilePath(rawReq.maskPath, ALLOWED_CHAT_EXTS, "Chat mask video")
    : undefined;

  const exportDir = getResolvedExportPath();
  await fs.promises.mkdir(exportDir, { recursive: true });

  const videoBaseStem = path.basename(videoPath, path.extname(videoPath));
  const fallbackStem = buildDefaultCompositeExportName({
    broadcasterName: rawReq.metadata?.streamerName || rawReq.channelLogin,
    streamDate: videoBaseStem.match(/(\d{4}-\d{2}-\d{2})/)?.[1],
    segmentNumber: extractSegmentNumberFromBase(videoBaseStem),
    gameName: rawReq.gameName || inferGameNameFromBase(videoBaseStem),
  });
  const requestedStem = rawReq.outputName?.trim() || fallbackStem;

  const outputVideoPath = resolveConfinedUniqueOutputPath(exportDir, requestedStem, ".mp4");
  const outputSidecarPath = rawReq.metadata?.writeSidecar
    ? outputVideoPath.replace(/\.mp4$/i, ".youtube.txt")
    : undefined;

  const compCfg = sanitizeCompositorConfig(state.config?.compositor);
  const isTrimmedJob =
    (typeof rawReq.trimStartSec === "number" && rawReq.trimStartSec > 0) ||
    (typeof rawReq.trimEndSec === "number" && rawReq.trimEndSec > 0);
  const deleteInputsAfterComposite =
    typeof rawReq.deleteInputsAfterComposite === "boolean"
      ? rawReq.deleteInputsAfterComposite
      : isTrimmedJob
      ? false
      : Boolean(compCfg.autoDeleteInputs);

  const broadcastFolderName =
    rawReq.broadcastFolderName?.trim() ||
    (rawReq.folderPath ? path.basename(rawReq.folderPath) : path.basename(path.dirname(videoPath)));

  const taskId = `composite_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const sanitizedReq: CompositorJobRequest = {
    ...rawReq,
    videoPath,
    chatPath,
    maskPath,
    broadcastFolderName,
    deleteInputsAfterComposite,
    outputName: path.basename(outputVideoPath, ".mp4"),
    layout: sanitizeCompositorLayout(rawReq.layout),
  };

  if (sanitizedReq.metadata) {
    await applyCounterIncrementIfRequested(sanitizedReq.metadata, broadcastFolderName).catch((err) => {
      addLog(`[Compositor] Failed to update stream counters: ${err?.message || err}`);
    });
  }

  const queuePaused = isProcessingQueuePaused();
  const waitingOnChat = isChatRenderBlockingCompositor();
  const initialStatus: "running" | "paused" = queuePaused ? "paused" : "running";
  const initialProgress = queuePaused
    ? `Paused in queue (Position #${compositeQueue.length + 1})`
    : waitingOnChat
    ? `Waiting for Chat Renderer (Position #${compositeQueue.length + 1})...`
    : activeCompositeProcesses.size >= getMaxConcurrentJobs()
    ? `Queued for GPU Compositor (Position #${compositeQueue.length + 1} in line)...`
    : "Starting GPU compositor...";

  const pipelineTaskId =
    rawReq.pipelineTaskId && state.activeTasks[rawReq.pipelineTaskId]?.pipelineStages
      ? rawReq.pipelineTaskId
      : undefined;

  const queuedJob: QueuedCompositeJob = {
    taskId,
    pipelineTaskId,
    req: sanitizedReq,
    outputVideoPath,
    outputSidecarPath,
    deleteInputsAfterComposite,
  };

  if (pipelineTaskId) {
    pushCompositeRunningUpdate(queuedJob, initialProgress, null, {
      status: initialStatus,
      canPause: false,
      pauseDisabledReason: null,
      pauseTransition: null,
      pausedAt: queuePaused ? Date.now() : null,
    });
  } else {
    updateTask(taskId, `Compositing: ${path.basename(outputVideoPath)}`, initialProgress, initialStatus, false, [
      { label: "Cancel", value: "cancel" },
    ]);

    if (state.activeTasks[taskId]) {
      state.activeTasks[taskId].folderPath = exportDir;
      state.activeTasks[taskId].exportFolderPath = exportDir;
      state.activeTasks[taskId].channelLogin = sanitizedReq.channelLogin;
      state.activeTasks[taskId].gameName = sanitizedReq.gameName;
      state.activeTasks[taskId].autoDeleteInputs = deleteInputsAfterComposite;
      state.activeTasks[taskId].canPause = false;
      if (queuePaused) {
        state.activeTasks[taskId].pausedAt = Date.now();
      }
    }
  }

  compositeJobsByTaskId.set(taskId, queuedJob);
  compositeQueue.push(queuedJob);

  pumpCompositeQueue();

  return {
    taskId,
    outputVideoPath,
    outputSidecarPath,
    exportDir,
  };
}

/**
 * Automatically queues a GPU composite job for a freshly rendered chat video segment
 * when auto-composite is enabled for the channel/global config or job override.
 */
export async function enqueueAutoCompositeForRenderedSegment(
  req: AutoCompositeSegmentRequest
): Promise<boolean> {
  const cleanedChannel = cleanChannelName(req.channelLogin || "");
  const compCfg = sanitizeCompositorConfig(state.config?.compositor);

  // Determine whether auto-composite is active for this segment
  const matchingSession = Object.values(state.activeDownloadSessions || {}).find(
    (s) =>
      (s?.folderPath && path.resolve(s.folderPath).toLowerCase() === path.resolve(req.folderPath).toLowerCase()) ||
      (cleanedChannel && cleanChannelName(s.channel) === cleanedChannel)
  );
  const captureMode =
    matchingSession?.captureMode ||
    (cleanedChannel ? state.config?.channelCaptureModes?.[cleanedChannel] : undefined) ||
    "both";

  const shouldAutoComposite =
    req.autoCompositeOverride !== undefined
      ? Boolean(req.autoCompositeOverride)
      : matchingSession && typeof matchingSession.autoComposite === "boolean"
      ? matchingSession.autoComposite
      : cleanedChannel && typeof state.config?.channelAutoComposite?.[cleanedChannel] === "boolean"
      ? Boolean(state.config.channelAutoComposite[cleanedChannel])
      : Boolean(compCfg.autoComposite);

  if (!shouldAutoComposite) return false;
  if (captureMode === "chat_only" || captureMode === "video_only") {
    return false;
  }

  if (!req.renderedChatPath || !fs.existsSync(req.renderedChatPath)) {
    return false;
  }

  const chatExt = path.extname(req.renderedChatPath);
  const chatFilename = path.basename(req.renderedChatPath);
  const baseName = chatFilename.toLowerCase().startsWith("rendered_")
    ? chatFilename.slice("rendered_".length, chatFilename.length - chatExt.length)
    : path.basename(req.chatJsonFilename || "", path.extname(req.chatJsonFilename || ""));
  if (!baseName) return false;

  let fileNames: string[] = [];
  try {
    fileNames = fs.readdirSync(req.folderPath);
  } catch {
    return false;
  }
  const lowerMap = new Map<string, string>();
  for (const fn of fileNames) {
    lowerMap.set(fn.toLowerCase(), fn);
  }

  let videoFilename: string | undefined;
  for (const vExt of [".mp4", ".mkv", ".mov", ".ts"]) {
    const match = lowerMap.get(`${baseName}${vExt}`.toLowerCase());
    if (match) {
      videoFilename = match;
      break;
    }
  }
  if (!videoFilename) {
    addLog(`[Auto-Composite] Skipping ${baseName}: no paired gameplay video found in ${path.basename(req.folderPath)}.`);
    return false;
  }

  const videoPath = path.join(req.folderPath, videoFilename);
  try {
    const vStat = fs.statSync(videoPath);
    const cStat = fs.statSync(req.renderedChatPath);
    if (vStat.size < 1024 || cStat.size < 1024) return false;
  } catch {
    return false;
  }

  let maskPath: string | undefined;
  for (const mExt of [".mp4", ".webm", ".mkv"]) {
    const mFile = lowerMap.get(`rendered_${baseName}_mask${mExt}`.toLowerCase());
    if (mFile) {
      maskPath = path.join(req.folderPath, mFile);
      break;
    }
  }

  const folderName = path.basename(req.folderPath);
  const folderIdent = parseFolderIdentity(folderName);
  const btMeta = readBroadcastTitlesFile(req.folderPath);
  const jsonPath = path.join(req.folderPath, req.chatJsonFilename || `${baseName}.json`);
  const jsonMeta = fs.existsSync(jsonPath) ? readChatJsonHeaderMeta(jsonPath) : {};

  const channelLogin = cleanChannelName(cleanedChannel || folderIdent.channelLogin || jsonMeta.streamerName || "");
  const gameName = jsonMeta.gameName || inferGameNameFromBase(baseName);
  const streamDate =
    folderIdent.streamDate ||
    btMeta.streamDate ||
    jsonMeta.streamDate ||
    baseName.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ||
    formatLocalDateYYYYMMDD();

  const segmentNumber = extractSegmentNumberFromBase(baseName);
  const segmentCountInFolder = Math.max(
    countBroadcastSegmentsInFolder(req.folderPath, fileNames, channelLogin),
    segmentNumber
  );
  const isMultiSegment = segmentCountInFolder > 1 || segmentNumber > 1;

  const chanCounter = channelLogin ? compCfg.channelCounters[channelLogin] : undefined;
  const gameSlug = normalizeGameSlug(gameName);
  const gameCounter = gameSlug ? chanCounter?.games?.[gameSlug] : undefined;

  const streamerDisplayName =
    chanCounter?.displayName ||
    btMeta.channelDisplayName ||
    jsonMeta.streamerName ||
    channelLogin ||
    "Streamer";
  const resolvedGameLabel = gameCounter?.displayName || gameName;

  const outputStem = buildDefaultCompositeExportName({
    broadcasterName: streamerDisplayName,
    streamDate,
    segmentNumber,
    gameName,
  });

  // Resolve decimal stream number for multi-segment broadcasts (e.g. 100.1, 100.2)
  // and plain integer stream number (e.g. 100) for single-segment broadcasts.
  let metadataPayload: CompositorMetadataPayload | undefined;
  if (compCfg.enableYoutubeMetadata !== false) {
    const baseStreamNum =
      chanCounter?.lastBroadcastFolder === folderName && chanCounter.lastBroadcastStreamNumber
        ? chanCounter.lastBroadcastStreamNumber
        : chanCounter?.nextStreamNumber ?? 1;
    const formattedStreamNum = isMultiSegment ? `${baseStreamNum}.${segmentNumber}` : String(baseStreamNum);
    const resolvedGameNum = String(gameCounter?.nextStreamNumber ?? 1);
    const customTitle = btMeta.titles[0] || "";
    const youtubeTitle = buildYoutubeTitleFromTemplateServer(compCfg.titleTemplate, {
      customTitle,
      streamer: streamerDisplayName,
      streamNumber: formattedStreamNum,
      gameLabel: resolvedGameLabel,
      gameStreamNumber: resolvedGameNum,
      date: streamDate,
    });
    const description = buildDescriptionFromTemplateServer(compCfg.descriptionTemplate, {
      youtubeTitle,
      streamer: streamerDisplayName,
      channel: channelLogin || streamerDisplayName.toLowerCase().replace(/\s+/g, ""),
      game: resolvedGameLabel,
      date: streamDate,
      vodId: btMeta.vodId || jsonMeta.vodId,
      broadcastTitles: btMeta.titles,
      chaptersText: btMeta.chaptersText,
    });

    metadataPayload = {
      customTitle,
      streamerName: streamerDisplayName,
      streamNumber: formattedStreamNum,
      gameLabel: resolvedGameLabel,
      gameStreamNumber: resolvedGameNum,
      youtubeTitle,
      description,
      tags: compCfg.defaultTags || "twitch, vod, full stream, chat replay",
      writeSidecar: Boolean(compCfg.writeMetadataSidecar),
      incrementCounters: true,
      channelLogin,
      gameKey: gameSlug,
    };
  }

  const profileRes = getCompositorProfileForGame(gameName);
  addLog(
    `[Auto-Composite] Queueing GPU composite for ${outputStem}.mp4 (${
      profileRes.isCustomProfile ? `profile "${profileRes.matchedProfile}"` : "default layout"
    }${compCfg.autoDeleteInputs ? ", auto-delete inputs ON" : ""})...`
  );

  await enqueueCompositeJob({
    videoPath,
    chatPath: req.renderedChatPath,
    maskPath,
    folderPath: req.folderPath,
    broadcastFolderName: folderName,
    channelLogin,
    gameName,
    outputName: outputStem,
    resolutionMode: compCfg.resolutionMode,
    encoder: compCfg.encoder,
    rateControl: compCfg.rateControl,
    bitrateMbps: compCfg.bitrateMbps,
    maxBitrateMbps: compCfg.maxBitrateMbps,
    cqLevel: compCfg.cqLevel,
    preset: compCfg.preset,
    useHwDecode: compCfg.useHwDecode,
    useSplitFrameEncode: compCfg.useSplitFrameEncode,
    splitEncodeMode: compCfg.splitEncodeMode,
    nvencMultipass: compCfg.nvencMultipass,
    nvenc10Bit: compCfg.nvenc10Bit,
    nvencLookahead: compCfg.nvencLookahead,
    nvencLookaheadLevel: compCfg.nvencLookaheadLevel,
    nvencAqStrength: compCfg.nvencAqStrength,
    nvencBFrames: compCfg.nvencBFrames,
    nvencMaxQp: compCfg.nvencMaxQp,
    fastStart: compCfg.fastStart !== false,
    deleteInputsAfterComposite: Boolean(compCfg.autoDeleteInputs),
    pipelineTaskId: req.pipelineTaskId,
    layout: profileRes.layout,
    metadata: metadataPayload,
  });

  return true;
}

export function abortCompositeJob(taskId: string): boolean {
  const matchedJob =
    compositeJobsByTaskId.get(taskId) ||
    Array.from(compositeJobsByTaskId.values()).find((j) => j.pipelineTaskId === taskId);
  const resolvedJobId = matchedJob?.taskId || taskId;

  cancelledCompositeTasks.add(resolvedJobId);
  if (state.activeTasks[resolvedJobId]) {
    state.activeTasks[resolvedJobId].cancelled = true;
  }

  const qIdx = compositeQueue.findIndex((j) => j.taskId === resolvedJobId);
  if (qIdx !== -1) {
    const [removedJob] = compositeQueue.splice(qIdx, 1);
    compositeJobsByTaskId.delete(resolvedJobId);
    markCompositeCancelled(removedJob);
    refreshQueuedCompositeLabels();
    addLog(`[Compositor] Removed cancelled job ${resolvedJobId} from compositor queue.`);
    notifyHeavyJobIdle();
    return true;
  }

  const child = activeCompositeProcesses.get(resolvedJobId);
  const ctrl = activeCompositeControllers.get(resolvedJobId);
  activeCompositeControllers.delete(resolvedJobId);
  if (child) {
    try {
      if (ctrl?.isPaused && child.pid) {
        // Suspended Win32 processes ignore SIGTERM; force-terminate process tree directly
        void forceKillProcessTree(child.pid);
      } else {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (child.pid) {
              void forceKillProcessTree(child.pid);
            } else {
              child.kill("SIGKILL");
            }
          } catch {}
        }, 3000);
      }
    } catch {}
    refreshPowerGuard();
    return true;
  }
  if (matchedJob) {
    markCompositeCancelled(matchedJob);
    refreshPowerGuard();
    return true;
  }
  return false;
}

export function abortAllCompositeJobs(): void {
  for (const job of compositeQueue) {
    cancelledCompositeTasks.add(job.taskId);
    if (state.activeTasks[job.taskId]) {
      state.activeTasks[job.taskId].cancelled = true;
    }
    compositeJobsByTaskId.delete(job.taskId);
    markCompositeCancelled(job);
  }
  compositeQueue.length = 0;

  for (const [taskId, child] of activeCompositeProcesses.entries()) {
    cancelledCompositeTasks.add(taskId);
    if (state.activeTasks[taskId]) {
      state.activeTasks[taskId].cancelled = true;
    }
    const ctrl = activeCompositeControllers.get(taskId);
    activeCompositeControllers.delete(taskId);
    compositeJobsByTaskId.delete(taskId);
    if (child) {
      try {
        if (ctrl?.isPaused && child.pid) {
          void forceKillProcessTree(child.pid);
        } else {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              if (child.pid) {
                void forceKillProcessTree(child.pid);
              } else {
                child.kill("SIGKILL");
              }
            } catch {}
          }, 1000);
        }
      } catch {}
    }
  }
  activeCompositeProcesses.clear();
  activeCompositeControllers.clear();
  notifyHeavyJobIdle();
  refreshPowerGuard();
}

// Register coordinator hooks for serialized Chat Render <-> GPU Compositor scheduling
registerCompositorCoordinator({
  isBusy: () => activeCompositeProcesses.size > 0,
  hasPending: () => compositeQueue.length > 0,
  getQueuedCount: () => compositeQueue.length,
  pump: pumpCompositeQueue,
  refreshQueuedLabels: refreshQueuedCompositeLabels,
  resumePausedJobs: resumeAllPausedComposites,
});
registerAutoCompositeHandler(enqueueAutoCompositeForRenderedSegment);
