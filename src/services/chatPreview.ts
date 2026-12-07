import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import {
  addLog,
  cleanChannelName,
  getChatRenderDimensionsForChatFile,
  getLogVerbosity,
  getResolvedSavePath,
  resolveTdPath,
  state,
} from "./state";
import { PROJECT_ROOT } from "./configRepository";
import {
  ensureFfmpeg,
  formatCommandForLog,
  probeMediaInfo,
} from "./ffmpeg";
import {
  forceKillProcessTree,
  probeCliChatPreviewSupport,
  probeCliIpcControlSupport,
} from "./processControl";
import { isSessionHevcOrFmp4FromManifest } from "./sessionManifest";
import {
  applySyncOffsetToComments,
  applySyncOffsetToEvents,
  getEffectiveRenderSyncOffsetSec,
  normalizeTwitchDownloaderSchema,
} from "./chatCompiler";
import {
  hasVodChatMessages,
  repairChatJsonFile,
  sanitizeChatJsonForRendering,
} from "./chat";
import {
  buildChatRenderCliArgs,
  clampEvenDimension,
  hasTransparentBackground,
} from "./chatRenderArgs";
import type {
  ChatPreviewMetadata,
  ChatPreviewRequest,
  ChatPreviewResponse,
  ChatRenderArchiveItem,
  ChatRenderCapabilities,
  ChatRenderConfig,
  ChatRenderFolderGroup,
  ChatRenderFolderScanResult,
} from "../types";

const PREVIEW_TEMP_DIR = path.join(os.tmpdir(), "vod-automator-chat-previews");
const PREVIEW_MAX_ARTIFACTS = 32;
const PREVIEW_TTL_MS = 20 * 60 * 1000;
const ALLOWED_CHAT_JSON_EXTS = new Set([".json"]);
const ALLOWED_VIDEO_EXTS = new Set([".mp4", ".mkv", ".mov", ".ts"]);
const RENDERED_CHAT_VIDEO_EXTS = [".webm", ".mp4", ".mov", ".mkv"];

interface PreviewArtifactRecord {
  id: string;
  filePath: string;
  mimeType: string;
  createdAtMs: number;
}

interface ActivePreviewRun {
  clientId: string;
  runId: string;
  child: ChildProcess;
  ipcSupported: boolean;
  cancelled: boolean;
  cancel: () => void;
}

const previewArtifacts = new Map<string, PreviewArtifactRecord>();
const activePreviewRuns = new Map<string, ActivePreviewRun>();

function ensurePreviewTempDir(): void {
  try {
    if (!fs.existsSync(PREVIEW_TEMP_DIR)) {
      fs.mkdirSync(PREVIEW_TEMP_DIR, { recursive: true });
    }
  } catch {}
}

/**
 * Clean up stale files in the dedicated managed preview temp directory on module load.
 */
function purgeStaleTempDirOnStartup(): void {
  try {
    ensurePreviewTempDir();
    const entries = fs.readdirSync(PREVIEW_TEMP_DIR);
    const now = Date.now();
    for (const entry of entries) {
      const full = path.join(PREVIEW_TEMP_DIR, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > PREVIEW_TTL_MS) {
          fs.unlinkSync(full);
        }
      } catch {}
    }
  } catch {}
}

purgeStaleTempDirOnStartup();

function prunePreviewArtifacts(): void {
  const now = Date.now();
  const entries = Array.from(previewArtifacts.values()).sort(
    (a, b) => a.createdAtMs - b.createdAtMs
  );

  for (const item of entries) {
    const expired = now - item.createdAtMs > PREVIEW_TTL_MS;
    const overLimit = previewArtifacts.size > PREVIEW_MAX_ARTIFACTS;
    if (expired || overLimit) {
      previewArtifacts.delete(item.id);
      fs.promises.unlink(item.filePath).catch(() => {});
    }
  }
}

function registerPreviewArtifact(filePath: string, mimeType: string): string {
  const id = crypto.randomBytes(16).toString("hex");
  previewArtifacts.set(id, {
    id,
    filePath: path.resolve(filePath),
    mimeType,
    createdAtMs: Date.now(),
  });
  prunePreviewArtifacts();
  return id;
}

export function getPreviewArtifactById(
  previewId: string
): { filePath: string; mimeType: string; sizeBytes: number } | null {
  if (!previewId || !/^[a-f0-9]{32}$/.test(previewId)) {
    return null;
  }
  const rec = previewArtifacts.get(previewId);
  if (!rec) return null;

  const baseDir = path.resolve(PREVIEW_TEMP_DIR);
  const resolved = path.resolve(rec.filePath);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size <= 0) return null;
    return { filePath: resolved, mimeType: rec.mimeType, sizeBytes: st.size };
  } catch {
    previewArtifacts.delete(previewId);
    return null;
  }
}

export function validateExistingFilePath(
  rawPath: unknown,
  allowedExts: Set<string>,
  label: string
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error(`${label} path is required.`);
  }
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  const baseSavePath = getResolvedSavePath();
  let resolved = path.isAbsolute(cleaned)
    ? path.normalize(cleaned)
    : path.resolve(baseSavePath, cleaned);

  if (!fs.existsSync(resolved) && !path.isAbsolute(cleaned)) {
    const fromRoot = path.resolve(PROJECT_ROOT, cleaned);
    if (fs.existsSync(fromRoot)) {
      resolved = fromRoot;
    }
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} not found: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new Error(`${label} is not a file: ${resolved}`);
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!allowedExts.has(ext)) {
    throw new Error(`${label} has unsupported file extension (${ext}).`);
  }
  return resolved;
}

export async function probeChatRenderCapabilities(
  forceRefresh = false
): Promise<ChatRenderCapabilities> {
  const tdPath = resolveTdPath(state.config?.tdPath);
  const binaryExists = Boolean(tdPath && fs.existsSync(tdPath));
  if (!binaryExists) {
    return {
      tdPath,
      binaryExists: false,
      supportsChatPreview: false,
      supportsIpcControl: false,
      probedAtMs: Date.now(),
    };
  }

  const [supportsChatPreview, supportsIpcControl] = await Promise.all([
    probeCliChatPreviewSupport(tdPath, forceRefresh),
    probeCliIpcControlSupport(tdPath, forceRefresh),
  ]);

  return {
    tdPath,
    binaryExists: true,
    supportsChatPreview,
    supportsIpcControl,
    probedAtMs: Date.now(),
  };
}

/**
 * Reads just the first 4 KB of a chat JSON file to quickly extract header fields
 * (`streamer.name`, `video.length`, `video.end`, `video.title`) without loading
 * 80+ MB comment arrays into memory during folder scans.
 */
async function readChatJsonHeaderSummary(filePath: string): Promise<{
  streamerName?: string;
  videoLengthSec?: number;
}> {
  try {
    const fd = await fs.promises.open(filePath, "r");
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await fd.read(buf, 0, 4096, 0);
      if (bytesRead <= 0) return {};
      const head = buf.slice(0, bytesRead).toString("utf8");
      const streamerMatch = head.match(/"streamer"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"/i);
      const videoBlockMatch = head.match(/"video"\s*:\s*\{([^}]*)\}/i);
      let videoLengthSec: number | undefined;
      if (videoBlockMatch && videoBlockMatch[1]) {
        const lenMatch = videoBlockMatch[1].match(/"length"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
        const endMatch = videoBlockMatch[1].match(/"end"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
        const parsed = lenMatch
          ? parseFloat(lenMatch[1])
          : endMatch
          ? parseFloat(endMatch[1])
          : NaN;
        if (Number.isFinite(parsed) && parsed > 0) {
          videoLengthSec = parsed;
        }
      }
      return {
        streamerName: streamerMatch?.[1] || undefined,
        videoLengthSec,
      };
    } finally {
      await fd.close().catch(() => {});
    }
  } catch {
    return {};
  }
}

function detectFolderHevcHeuristic(folderPath: string, chatJsonFilename: string): boolean {
  const isVodChatTarget = /vod_chat|vod_backfill|vod_broadcast/i.test(chatJsonFilename);
  const manifestHevc = isSessionHevcOrFmp4FromManifest(folderPath, isVodChatTarget);
  if (manifestHevc !== null) return manifestHevc;

  const targetInit = path.join(folderPath, isVodChatTarget ? "vod_init.mp4" : "init.mp4");
  try {
    if (fs.existsSync(targetInit) && fs.statSync(targetInit).size > 100) {
      return true;
    }
  } catch {}
  return false;
}

function inferChannelFromFolderName(folderName: string): string {
  const m = folderName.match(/^([a-zA-Z0-9_]+?)_\d{4}-\d{2}-\d{2}/);
  if (m && m[1]) return cleanChannelName(m[1]);
  return "";
}

async function buildArchiveItem(
  folderPath: string,
  folderName: string,
  chatJsonFilename: string,
  dirFilesSet: Set<string>,
  dirFilesList: string[]
): Promise<ChatRenderArchiveItem | null> {
  const chatJsonPath = path.join(folderPath, chatJsonFilename);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(chatJsonPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  const baseName = chatJsonFilename.replace(/\.json$/i, "");
  const header = await readChatJsonHeaderSummary(chatJsonPath);
  const profile = getChatRenderDimensionsForChatFile(chatJsonPath);
  const isHevc = detectFolderHevcHeuristic(folderPath, chatJsonFilename);
  const effectiveSyncOffsetSec = getEffectiveRenderSyncOffsetSec(isHevc);

  // Paired gameplay video (.mp4 or .ts)
  let pairedVideoFilename: string | undefined;
  let pairedVideoPath: string | undefined;
  if (dirFilesSet.has(`${baseName}.mp4`)) {
    pairedVideoFilename = `${baseName}.mp4`;
    pairedVideoPath = path.join(folderPath, pairedVideoFilename);
  } else if (dirFilesSet.has(`${baseName}.ts`)) {
    pairedVideoFilename = `${baseName}.ts`;
    pairedVideoPath = path.join(folderPath, pairedVideoFilename);
  }

  // Existing rendered chat video (`rendered_<baseName>.<ext>`)
  let existingRenderedFilename: string | undefined;
  let existingRenderedPath: string | undefined;
  for (const ext of RENDERED_CHAT_VIDEO_EXTS) {
    const candidate = `rendered_${baseName}${ext}`;
    if (dirFilesSet.has(candidate)) {
      existingRenderedFilename = candidate;
      existingRenderedPath = path.join(folderPath, candidate);
      break;
    }
  }
  if (!existingRenderedFilename) {
    const lowerPrefix = `rendered_${baseName}.`.toLowerCase();
    const match = dirFilesList.find(
      (f) => f.toLowerCase().startsWith(lowerPrefix) && !f.toLowerCase().includes("_mask.")
    );
    if (match) {
      existingRenderedFilename = match;
      existingRenderedPath = path.join(folderPath, match);
    }
  }

  const channelLogin =
    cleanChannelName(header.streamerName || "") ||
    inferChannelFromFolderName(folderName) ||
    "manual";

  return {
    id: `${folderPath}::${chatJsonFilename}`,
    folderPath,
    folderName,
    chatJsonFilename,
    chatJsonPath,
    channelLogin,
    gameName: profile.gameName || undefined,
    matchedProfile: profile.matchedProfile || undefined,
    isCustomProfile: profile.isCustomProfile,
    recommendedWidth: profile.width,
    recommendedHeight: profile.height,
    fileSizeBytes: st.size,
    estimatedDurationSec: header.videoLengthSec,
    pairedVideoFilename,
    pairedVideoPath,
    isHevc,
    effectiveSyncOffsetSec,
    existingRenderedFilename,
    existingRenderedPath,
    updatedAtMs: st.mtimeMs,
  };
}

export async function scanChatRenderArchives(
  folderFilter?: string
): Promise<ChatRenderFolderScanResult> {
  const baseSavePath = getResolvedSavePath();
  if (!fs.existsSync(baseSavePath)) {
    return { baseSavePath, folders: [], totalFiles: 0 };
  }

  let targetDirs: { name: string; fullPath: string; mtimeMs: number }[] = [];

  if (folderFilter && folderFilter.trim()) {
    const cleaned = folderFilter.trim().replace(/^["']|["']$/g, "");
    const resolved = path.isAbsolute(cleaned)
      ? path.normalize(cleaned)
      : path.resolve(baseSavePath, cleaned);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      targetDirs = [
        {
          name: path.basename(resolved),
          fullPath: resolved,
          mtimeMs: fs.statSync(resolved).mtimeMs,
        },
      ];
    }
  } else {
    const entries = await fs.promises.readdir(baseSavePath, { withFileTypes: true });
    const dirStats = await Promise.all(
      entries
        .filter((e) => e.isDirectory())
        .map(async (dir) => {
          const fullPath = path.join(baseSavePath, dir.name);
          try {
            const st = await fs.promises.stat(fullPath);
            return { name: dir.name, fullPath, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
    );
    targetDirs = dirStats
      .filter((d): d is NonNullable<typeof d> => d !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 60);
  }

  const folders: ChatRenderFolderGroup[] = [];
  let totalFiles = 0;

  for (const dir of targetDirs) {
    let dirFilesList: string[] = [];
    try {
      const entries = await fs.promises.readdir(dir.fullPath, { withFileTypes: true });
      dirFilesList = entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      continue;
    }

    const dirFilesSet = new Set(dirFilesList);
    const jsonFiles = dirFilesList
      .filter(
        (f) =>
          f.toLowerCase().endsWith(".json") &&
          !f.startsWith("session_") &&
          !f.startsWith("temp_render_") &&
          !f.includes("_backup_") &&
          f !== "broadcast_metadata.json" &&
          f !== "chat_session_header.json"
      )
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    if (jsonFiles.length === 0) continue;

    const built = await Promise.all(
      jsonFiles.map((fn) =>
        buildArchiveItem(dir.fullPath, dir.name, fn, dirFilesSet, dirFilesList)
      )
    );
    const items = built.filter((x): x is ChatRenderArchiveItem => x !== null);
    if (items.length === 0) continue;

    totalFiles += items.length;
    folders.push({
      name: dir.name,
      folderPath: dir.fullPath,
      updatedAtMs: dir.mtimeMs,
      items,
    });
  }

  return { baseSavePath, folders, totalFiles };
}

export async function inspectSingleChatArchive(
  rawFilePath: string
): Promise<ChatRenderArchiveItem> {
  const resolved = validateExistingFilePath(rawFilePath, ALLOWED_CHAT_JSON_EXTS, "Chat JSON file");
  const folderPath = path.dirname(resolved);
  const folderName = path.basename(folderPath);
  const chatJsonFilename = path.basename(resolved);
  let dirFilesList: string[] = [];
  try {
    const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
    dirFilesList = entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch {}
  const item = await buildArchiveItem(
    folderPath,
    folderName,
    chatJsonFilename,
    new Set(dirFilesList),
    dirFilesList
  );
  if (!item) {
    throw new Error(`Could not inspect chat archive: ${resolved}`);
  }
  return item;
}

/**
 * Parses `ChatRenderCLI chatpreview`'s structured stdout metadata line:
 * `[PREVIEW] type=video start=1500.000 end=1505.000 duration=5.000 percent=25.00 total=6000.000 alpha=true checkerboard=false source=file`
 */
export function parseChatPreviewMetadataLine(
  output: string,
  fallbackType: "image" | "video",
  fallbackSource: "file" | "dummy",
  fallbackRawAlpha: boolean
): ChatPreviewMetadata {
  const lines = output.split(/\r?\n/);
  let previewLine = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf("[PREVIEW]");
    if (idx !== -1) {
      previewLine = lines[i].slice(idx + "[PREVIEW]".length).trim();
      break;
    }
  }

  const kv: Record<string, string> = {};
  if (previewLine) {
    const tokenRegex = /([a-zA-Z0-9_-]+)=([^\s]+)/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRegex.exec(previewLine)) !== null) {
      kv[m[1].toLowerCase()] = m[2];
    }
  }

  const num = (key: string, def = 0): number => {
    const parsed = parseFloat(kv[key] ?? "");
    return Number.isFinite(parsed) ? parsed : def;
  };
  const bool = (key: string, def = false): boolean => {
    const raw = (kv[key] ?? "").toLowerCase();
    if (raw === "true") return true;
    if (raw === "false") return false;
    return def;
  };

  const type: "image" | "video" =
    kv.type === "video" || kv.type === "image" ? kv.type : fallbackType;
  const source: "file" | "dummy" =
    kv.source === "dummy" || kv.source === "file" ? kv.source : fallbackSource;

  return {
    type,
    start: num("start", 0),
    end: num("end", 0),
    duration: num("duration", 0),
    percent: num("percent", 0),
    total: num("total", 0),
    alpha: bool("alpha", fallbackRawAlpha),
    checkerboard: bool("checkerboard", !fallbackRawAlpha),
    source,
  };
}

export function cancelChatPreview(previewClientId: string): boolean {
  const key = (previewClientId || "default").trim();
  const active = activePreviewRuns.get(key);
  if (!active) return false;
  active.cancel();
  return true;
}

export function abortAllChatPreviewProcesses(): void {
  for (const run of activePreviewRuns.values()) {
    try {
      run.cancel();
    } catch {}
  }
  activePreviewRuns.clear();
}

async function extractVodFrameAtTimestamp(
  videoPath: string,
  timestampSec: number,
  tdPath: string
): Promise<{
  imageDataUrl: string;
  width: number;
  height: number;
  timestampSec: number;
} | null> {
  try {
    const [ffmpegPath, videoMeta] = await Promise.all([
      ensureFfmpeg(tdPath),
      probeMediaInfo(videoPath, tdPath),
    ]);

    const maxDur = Math.max(0, (videoMeta.durationSec || 0) - 0.1);
    const clampedTs =
      maxDur > 0 ? Math.max(0, Math.min(maxDur, timestampSec)) : Math.max(0, timestampSec);

    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      clampedTs.toFixed(3),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=min(1280\\,iw):-2:flags=bilinear",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-q:v",
      "4",
      "pipe:1",
    ];

    const jpegBuf = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(ffmpegPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        reject(new Error("VOD frame extraction timed out"));
      }, 15_000);

      proc.stdout?.on("data", (d: Buffer) => chunks.push(d));
      proc.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        if (code === 0 && buf.length > 100) {
          resolve(buf);
        } else {
          reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}`));
        }
      });
    });

    return {
      imageDataUrl: `data:image/jpeg;base64,${jpegBuf.toString("base64")}`,
      width: videoMeta.width || 1920,
      height: videoMeta.height || 1080,
      timestampSec: clampedTs,
    };
  } catch (err: any) {
    addLog(`[Chat Preview] Paired VOD frame extraction skipped: ${err?.message || err}`, "debug");
    return null;
  }
}

export async function generateChatPreview(
  req: ChatPreviewRequest
): Promise<ChatPreviewResponse> {
  const startWallMs = Date.now();
  const clientKey = String(req.previewClientId || "default").slice(0, 64);

  // Single-flight: cleanly cancel any previous in-flight preview for this client
  const existingRun = activePreviewRuns.get(clientKey);
  if (existingRun) {
    existingRun.cancel();
  }

  const tdPath = resolveTdPath(state.config?.tdPath);
  if (!tdPath || !fs.existsSync(tdPath)) {
    throw new Error(
      `ChatRenderCLI executable not found at "${tdPath}". Configure the executable path in Settings.`
    );
  }

  const supportsPreview = await probeCliChatPreviewSupport(tdPath);
  if (!supportsPreview) {
    throw new Error(
      `Configured CLI (${path.basename(tdPath)}) does not support the "chatpreview" subcommand. Update ChatRenderCLI to enable live previews.`
    );
  }

  const supportsIpc = await probeCliIpcControlSupport(tdPath);
  const mode: "image" | "video" = req.mode === "video" ? "video" : "image";
  const useSampleChat = Boolean(req.useSampleChat) || !req.chatJsonPath?.trim();
  const mergedConfig: Partial<ChatRenderConfig> = {
    ...(state.config?.chatRender || {}),
    ...(req.chatRenderOverrides || {}),
  };

  const width = clampEvenDimension(mergedConfig.width, 350);
  const height = clampEvenDimension(mergedConfig.height, 800);
  const rawAlpha = Boolean(req.rawAlpha || req.includeVodFrame);

  ensurePreviewTempDir();
  const runId = crypto.randomBytes(8).toString("hex");
  let tempInputJsonPath: string | null = null;
  let effectiveInputPath: string | null = null;
  let containsVodChat = false;
  let streamerName: string | undefined;
  let channelLogin: string | undefined;
  let resolvedPairedVideoPath: string | null = null;

  if (!useSampleChat && req.chatJsonPath) {
    const validatedJson = validateExistingFilePath(
      req.chatJsonPath,
      ALLOWED_CHAT_JSON_EXTS,
      "Chat JSON file"
    );
    effectiveInputPath = validatedJson;
    const folderPath = path.dirname(validatedJson);
    const chatFilename = path.basename(validatedJson);
    channelLogin = inferChannelFromFolderName(path.basename(folderPath)) || undefined;

    await repairChatJsonFile(validatedJson);

    const isHevc = detectFolderHevcHeuristic(folderPath, chatFilename);
    const effectiveSync =
      req.syncOffsetOverride !== undefined &&
      req.syncOffsetOverride !== null &&
      Number.isFinite(Number(req.syncOffsetOverride))
        ? Number(req.syncOffsetOverride)
        : getEffectiveRenderSyncOffsetSec(isHevc);

    let parsedChat: any = null;
    try {
      const raw = await fs.promises.readFile(validatedJson, "utf8");
      parsedChat = JSON.parse(raw);
      streamerName = parsedChat?.streamer?.name || undefined;
      containsVodChat = hasVodChatMessages(chatFilename, parsedChat);
    } catch {}

    if (effectiveSync !== 0 && parsedChat && Array.isArray(parsedChat.comments)) {
      const cloned = JSON.parse(JSON.stringify(parsedChat));
      cloned.comments = applySyncOffsetToComments(
        cloned.comments,
        effectiveSync,
        state.config?.preStreamChatMaxMessages ?? 45
      );
      cloned.events = applySyncOffsetToEvents(
        Array.isArray(cloned.events) ? cloned.events : [],
        effectiveSync
      );
      const normalized = normalizeTwitchDownloaderSchema(cloned);
      tempInputJsonPath = path.join(PREVIEW_TEMP_DIR, `preview_in_${runId}.json`);
      await fs.promises.writeFile(tempInputJsonPath, JSON.stringify(normalized), "utf8");
      effectiveInputPath = tempInputJsonPath;
    } else {
      await sanitizeChatJsonForRendering(validatedJson);
    }

    if (req.includeVodFrame) {
      if (req.pairedVideoPath && req.pairedVideoPath.trim()) {
        try {
          resolvedPairedVideoPath = validateExistingFilePath(
            req.pairedVideoPath,
            ALLOWED_VIDEO_EXTS,
            "Paired gameplay video"
          );
        } catch {}
      } else {
        const stem = chatFilename.replace(/\.json$/i, "");
        for (const ext of [".mp4", ".ts"]) {
          const cand = path.join(folderPath, `${stem}${ext}`);
          if (fs.existsSync(cand)) {
            resolvedPairedVideoPath = cand;
            break;
          }
        }
      }
    }
  }

  // Choose output extension & MIME type
  const wantsAlphaVideo = mode === "video" && (rawAlpha || hasTransparentBackground(mergedConfig));
  const outExt = mode === "image" ? "png" : wantsAlphaVideo ? "webm" : "mp4";
  const mimeType =
    mode === "image"
      ? "image/png"
      : wantsAlphaVideo
      ? "video/webm"
      : "video/mp4";
  const outputPath = path.join(PREVIEW_TEMP_DIR, `preview_out_${runId}.${outExt}`);

  const ffmpegPath = mode === "video" ? await ensureFfmpeg(tdPath) : undefined;

  // Validate `--at` token safely
  const rawAt = typeof req.at === "string" ? req.at.trim() : "";
  const safeAt =
    rawAt && /^(auto|\d+(?:\.\d+)?%|\d+(?:\.\d+)?(?:ms|s|m|h)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?|\d+h\d+m\d+s|\d+m\d+s)$/i.test(rawAt)
      ? rawAt
      : "auto";

  const built = buildChatRenderCliArgs({
    subcommand: "chatpreview",
    inputPath: effectiveInputPath,
    outputPath,
    width,
    height,
    config: mergedConfig,
    ffmpegPath,
    containsVodChat,
    isDebugLogLevel: getLogVerbosity() === "debug",
    channelLogin,
    streamerName,
    monitoredChannels: state.config?.channels,
    trimStartSec: useSampleChat ? null : req.trimStartSec,
    trimEndSec: useSampleChat ? null : req.trimEndSec,
    previewMode: mode,
    previewAt: safeAt,
    previewDurationSec: mode === "video" ? Math.max(1, Math.min(15, Number(req.durationSec) || 5)) : undefined,
    previewRawAlpha: rawAlpha,
    previewImageQuality: req.imageQuality,
    previewUseBrowserCodec: mode === "video",
  });

  const finalArgs = [
    ...built.baseArgs,
    ...built.extendedArgs,
    ...(supportsIpc ? ["--ipc-control"] : []),
  ];

  const cliCommand = formatCommandForLog(tdPath, finalArgs);
  addLog(`[Chat Preview] Running: ${cliCommand}`, "debug");

  try {
    const { stdout, stderr, exitCode, wasCancelled } = await new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      wasCancelled: boolean;
    }>((resolve, reject) => {
      const tdDir = path.dirname(tdPath);
      const child = spawn(tdPath, finalArgs, {
        cwd: tdDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      let settled = false;

      const runRecord: ActivePreviewRun = {
        clientId: clientKey,
        runId,
        child,
        ipcSupported: supportsIpc,
        cancelled: false,
        cancel: () => {
          if (runRecord.cancelled) return;
          runRecord.cancelled = true;
          try {
            if (supportsIpc && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
              child.stdin.write("CANCEL\n");
            } else if (process.platform === "win32" && child.pid) {
              void forceKillProcessTree(child.pid);
            } else {
              child.kill("SIGINT");
            }
          } catch {}
          setTimeout(() => {
            try {
              if (child.exitCode === null) {
                if (child.pid && process.platform === "win32") {
                  void forceKillProcessTree(child.pid);
                } else {
                  child.kill("SIGKILL");
                }
              }
            } catch {}
          }, supportsIpc ? 2000 : 800);
        },
      };
      activePreviewRuns.set(clientKey, runRecord);

      const timeoutMs = mode === "video" ? 90_000 : 45_000;
      const timer = setTimeout(() => {
        runRecord.cancel();
        if (!settled) {
          settled = true;
          reject(new Error(`Chat preview timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }
      }, timeoutMs);

      child.stdout?.on("data", (d: Buffer) => {
        stdoutBuf += d.toString();
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderrBuf += d.toString();
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        if (activePreviewRuns.get(clientKey)?.runId === runId) {
          activePreviewRuns.delete(clientKey);
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (activePreviewRuns.get(clientKey)?.runId === runId) {
          activePreviewRuns.delete(clientKey);
        }
        if (!settled) {
          settled = true;
          resolve({
            stdout: stdoutBuf,
            stderr: stderrBuf,
            exitCode: code,
            wasCancelled: runRecord.cancelled || code === 130,
          });
        }
      });
    });

    if (wasCancelled) {
      fs.promises.unlink(outputPath).catch(() => {});
      const err: any = new Error("Preview cancelled.");
      err.code = "PREVIEW_CANCELLED";
      throw err;
    }

    if (exitCode !== 0 || !fs.existsSync(outputPath) || fs.statSync(outputPath).size <= 0) {
      fs.promises.unlink(outputPath).catch(() => {});
      const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-6).join(" ").trim();
      throw new Error(detail || `ChatRenderCLI chatpreview exited with code ${exitCode}`);
    }

    const combinedOutput = `${stdout}\n${stderr}`;
    const metadata = parseChatPreviewMetadataLine(
      combinedOutput,
      mode,
      useSampleChat ? "dummy" : "file",
      rawAlpha
    );

    const previewId = registerPreviewArtifact(outputPath, mimeType);
    const mediaUrl = `/api/chat-render/preview-media/${previewId}`;

    let vodFrameDataUrl: string | undefined;
    let vodFrameWidth: number | undefined;
    let vodFrameHeight: number | undefined;
    let vodFrameTimestampSec: number | undefined;

    if (req.includeVodFrame && resolvedPairedVideoPath) {
      const extracted = await extractVodFrameAtTimestamp(
        resolvedPairedVideoPath,
        metadata.start,
        tdPath
      );
      if (extracted) {
        vodFrameDataUrl = extracted.imageDataUrl;
        vodFrameWidth = extracted.width;
        vodFrameHeight = extracted.height;
        vodFrameTimestampSec = extracted.timestampSec;
      }
    }

    return {
      previewId,
      mediaUrl,
      mediaType: mode,
      mimeType,
      width: built.width,
      height: built.height,
      metadata,
      vodFrameDataUrl,
      vodFrameWidth,
      vodFrameHeight,
      vodFrameTimestampSec,
      elapsedMs: Date.now() - startWallMs,
      cliCommand,
    };
  } finally {
    if (tempInputJsonPath) {
      fs.promises.unlink(tempInputJsonPath).catch(() => {});
    }
  }
}
