import fs from "fs";
import path from "path";
import axios from "axios";
import checkDiskSpace from "check-disk-space";
import { Parser } from "m3u8-parser";
import type {
  CaptureMode,
  VodArchiveType,
  VodCatalogItem,
  VodCatalogResponse,
  VodChapterMoment,
  VodDownloadRequest,
  VodLocalMatch,
} from "../types";
import {
  state,
  addLog,
  updateTask,
  removeTask,
  cleanChannelName,
  PROJECT_ROOT,
  getResolvedSavePath,
  getChatRenderDimensionsForGame,
} from "./state";
import {
  twitchAxios,
  requestWithBackoff,
  fetchChannelVodCatalog,
  fetchSingleVodById,
  getSourceMediaPlaylistUrl,
  inspectMp4InitBuffer,
} from "./twitch";
import { fetchThirdPartyEmotes } from "./emotes";
import { downloadTargetVodChatSlice, startChatRenderMultiple } from "./chat";
import { updateSessionManifest } from "./sessionManifest";
import { enqueueCompilationJob } from "./video";

const DISK_WARNING_THRESHOLD_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB
const DISK_CRITICAL_THRESHOLD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

const cancelledVodBrowserTasks = new Set<string>();

export function cancelVodBrowserTask(taskId: string): boolean {
  const task = state.activeTasks[taskId];
  if (!task) return false;
  cancelledVodBrowserTasks.add(taskId);
  task.cancelled = true;
  updateTask(
    taskId,
    task.name || "VOD Download",
    "Cancelling VOD download...",
    "cancelled",
    false,
    [{ label: "Dismiss", value: "dismiss" }]
  );
  addLog(`[VOD Browser] User requested cancellation for task ${taskId}.`);
  return true;
}

export function parseVodQueryInput(
  rawInput: string
): { kind: "vod"; vodId: string } | { kind: "channel"; channelLogin: string } | null {
  const raw = (rawInput || "").trim();
  if (!raw) return null;

  // 1. Direct numeric ID or v-prefixed numeric ID (e.g. "2935030557" or "v2935030557")
  const bareVodMatch = raw.match(/^v?(\d{7,15})$/i);
  if (bareVodMatch) {
    return { kind: "vod", vodId: bareVodMatch[1] };
  }

  // 2. Twitch video URL (e.g. https://www.twitch.tv/videos/2935030557?t=01h02m)
  const urlVodMatch = raw.match(/twitch\.tv\/videos\/(\d{6,15})/i);
  if (urlVodMatch) {
    return { kind: "vod", vodId: urlVodMatch[1] };
  }

  // 3. Channel handle or channel URL
  const cleaned = cleanChannelName(raw);
  if (!cleaned) return null;
  return { kind: "channel", channelLogin: cleaned };
}

function formatOffsetLabel(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}h${String(m).padStart(2, "0")}m${String(s).padStart(2, "0")}s`;
  }
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function sanitizeFileSlug(raw: string, fallback = "vod"): string {
  const slug = (raw || "")
    .trim()
    .replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
  return slug || fallback;
}

interface LocalSaveFolderEntry {
  folderName: string;
  folderPath: string;
  mp4Count: number;
  jsonCount: number;
}

async function scanLocalSaveFolders(): Promise<LocalSaveFolderEntry[]> {
  try {
    const baseSavePath = getResolvedSavePath();
    if (!fs.existsSync(baseSavePath)) return [];
    const entries = await fs.promises.readdir(baseSavePath, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory());

    const results = await Promise.all(
      dirs.map(async (d): Promise<LocalSaveFolderEntry | null> => {
        const fullPath = path.join(baseSavePath, d.name);
        try {
          const files = await fs.promises.readdir(fullPath);
          const mp4Count = files.filter(
            (f) => f.endsWith(".mp4") && f !== "init.mp4" && f !== "vod_init.mp4"
          ).length;
          const jsonCount = files.filter(
            (f) =>
              f.endsWith(".json") &&
              !f.startsWith("session_") &&
              !f.includes("_backup_")
          ).length;
          return {
            folderName: d.name,
            folderPath: fullPath,
            mp4Count,
            jsonCount,
          };
        } catch {
          return null;
        }
      })
    );

    return results.filter((r): r is LocalSaveFolderEntry => r !== null);
  } catch {
    return [];
  }
}

function resolveLocalMatchForVod(
  vodId: string,
  broadcastId: string | undefined,
  folders: LocalSaveFolderEntry[]
): VodLocalMatch {
  const cleanVodId = String(vodId).trim().replace(/^v/i, "");
  const cleanBroadcastId = broadcastId ? String(broadcastId).trim() : "";

  for (const folder of folders) {
    const lower = folder.folderName.toLowerCase();
    const matchesVodId =
      lower.endsWith(`_v${cleanVodId}`) || lower.includes(`_v${cleanVodId}_`);
    const matchesBroadcastId =
      Boolean(cleanBroadcastId) &&
      (lower.endsWith(`_${cleanBroadcastId}`) ||
        lower.includes(`_${cleanBroadcastId}_`));

    if ((matchesVodId || matchesBroadcastId) && (folder.mp4Count > 0 || folder.jsonCount > 0)) {
      return {
        exists: true,
        folderPath: folder.folderPath,
        folderName: folder.folderName,
        mp4Count: folder.mp4Count,
        jsonCount: folder.jsonCount,
      };
    }
  }

  return {
    exists: false,
    mp4Count: 0,
    jsonCount: 0,
  };
}

function mapMomentEdgesToChapters(
  momentEdges: any[],
  totalLengthSec: number,
  fallbackGame: string
): VodChapterMoment[] {
  if (!Array.isArray(momentEdges) || momentEdges.length === 0) {
    return [];
  }

  return momentEdges.map((edge: any, index: number) => {
    const node = edge?.node || {};
    const startOffsetSec = Math.max(
      0,
      Math.floor(Number(node.positionMilliseconds || 0) / 1000)
    );
    const rawDurationSec = Math.floor(Number(node.durationMilliseconds || 0) / 1000);
    const nextNode = momentEdges[index + 1]?.node;
    const nextStartSec = nextNode
      ? Math.max(startOffsetSec, Math.floor(Number(nextNode.positionMilliseconds || 0) / 1000))
      : totalLengthSec;
    const durationSec =
      rawDurationSec > 0
        ? rawDurationSec
        : Math.max(0, nextStartSec - startOffsetSec);
    const gameName =
      node.details?.game?.displayName ||
      node.description ||
      fallbackGame ||
      `Chapter ${index + 1}`;

    return {
      id: String(node.id || `chapter_${index}`),
      gameName,
      startOffsetSec,
      durationSec,
    };
  });
}

function mapVideoNodeToCatalogItem(
  node: any,
  ownerInfo: {
    id: string;
    login: string;
    displayName: string;
    liveStreamId?: string;
  },
  localFolders: LocalSaveFolderEntry[]
): VodCatalogItem {
  const vodId = String(node.id || "");
  const broadcastId = node.broadcast?.id ? String(node.broadcast.id) : undefined;
  const lengthSeconds = Math.max(0, Number(node.lengthSeconds || 0));
  const primaryGame = node.game?.name || "Just Chatting";
  const archiveTypeRaw = String(node.broadcastType || "ARCHIVE").toUpperCase();
  const archiveType: VodArchiveType =
    archiveTypeRaw === "HIGHLIGHT" || archiveTypeRaw === "UPLOAD"
      ? (archiveTypeRaw as VodArchiveType)
      : "ARCHIVE";

  const activeSession = Object.values(state.activeDownloadSessions || {}).find(
    (s) => cleanChannelName(s.channel) === cleanChannelName(ownerInfo.login)
  );
  const isActivelyRecording = Boolean(
    activeSession && broadcastId && String(activeSession.streamId) === broadcastId
  );
  const isLiveInProgress =
    String(node.status || "").toUpperCase() === "RECORDING" ||
    Boolean(ownerInfo.liveStreamId && broadcastId && ownerInfo.liveStreamId === broadcastId) ||
    isActivelyRecording;

  const chapters = mapMomentEdgesToChapters(
    node.moments?.edges || [],
    lengthSeconds,
    primaryGame
  );

  return {
    vodId,
    broadcastId,
    channelLogin: ownerInfo.login,
    channelDisplayName: ownerInfo.displayName || ownerInfo.login,
    streamerId: String(ownerInfo.id || ""),
    title: node.title || `VOD ${vodId}`,
    createdAt: node.createdAt || new Date().toISOString(),
    lengthSeconds,
    viewCount: Math.max(0, Number(node.viewCount || 0)),
    thumbnailUrl: node.previewThumbnailURL || "",
    archiveType,
    primaryGame,
    restrictionType: node.resourceRestriction?.type || null,
    isLiveInProgress,
    isActivelyRecording,
    localMatch: resolveLocalMatchForVod(vodId, broadcastId, localFolders),
    chapters,
  };
}

export async function queryVodBrowserCatalog(params: {
  query: string;
  archiveType?: VodArchiveType;
  limit?: number;
  after?: string;
}): Promise<VodCatalogResponse> {
  const parsed = parseVodQueryInput(params.query);
  if (!parsed) {
    throw new Error("Enter a valid Twitch channel handle or VOD URL / ID.");
  }

  const archiveType: VodArchiveType =
    params.archiveType === "HIGHLIGHT" || params.archiveType === "UPLOAD"
      ? params.archiveType
      : "ARCHIVE";
  const localFolders = await scanLocalSaveFolders();

  if (parsed.kind === "vod") {
    const res = await fetchSingleVodById(parsed.vodId);
    const videoNode = res.data?.data?.video;
    if (!videoNode) {
      throw new Error(
        `VOD v${parsed.vodId} was not found on Twitch (it may have expired or been deleted).`
      );
    }
    const owner = videoNode.owner || {};
    const ownerLogin = cleanChannelName(owner.login || "unknown");
    const liveStreamId = owner.stream?.id ? String(owner.stream.id) : undefined;
    const item = mapVideoNodeToCatalogItem(
      videoNode,
      {
        id: String(owner.id || ""),
        login: ownerLogin,
        displayName: owner.displayName || ownerLogin,
        liveStreamId,
      },
      localFolders
    );

    return {
      mode: "single_vod",
      channelLogin: ownerLogin,
      channelDisplayName: owner.displayName || ownerLogin,
      streamerId: String(owner.id || ""),
      isChannelLive: Boolean(liveStreamId),
      liveStreamId,
      archiveType: item.archiveType,
      items: [item],
      nextCursor: null,
      hasNextPage: false,
    };
  }

  const res = await fetchChannelVodCatalog({
    channelLogin: parsed.channelLogin,
    archiveType,
    limit: params.limit || 12,
    after: params.after,
  });

  const userNode = res.data?.data?.user;
  if (!userNode) {
    throw new Error(`Twitch channel "@${parsed.channelLogin}" was not found.`);
  }

  if (!userNode.videos) {
    const gqlErrMsg = Array.isArray(res.data?.errors) && res.data.errors.length > 0
      ? res.data.errors[0]?.message
      : null;
    throw new Error(
      gqlErrMsg
        ? `Twitch returned an error while loading VODs (${gqlErrMsg}). Please try again.`
        : `Twitch did not return VOD list data for @${parsed.channelLogin}. Please try again.`
    );
  }

  const liveStreamId = userNode.stream?.id ? String(userNode.stream.id) : undefined;
  const edges: any[] = userNode.videos?.edges || [];
  const items = edges
    .filter((edge) => edge?.node?.id)
    .map((edge) =>
      mapVideoNodeToCatalogItem(
        edge.node,
        {
          id: String(userNode.id || ""),
          login: cleanChannelName(userNode.login || parsed.channelLogin),
          displayName: userNode.displayName || parsed.channelLogin,
          liveStreamId,
        },
        localFolders
      )
    );

  const lastEdge = edges.length > 0 ? edges[edges.length - 1] : null;
  const hasNextPage = Boolean(userNode.videos?.pageInfo?.hasNextPage && lastEdge?.cursor);

  return {
    mode: "channel",
    channelLogin: cleanChannelName(userNode.login || parsed.channelLogin),
    channelDisplayName: userNode.displayName || parsed.channelLogin,
    streamerId: String(userNode.id || ""),
    isChannelLive: Boolean(liveStreamId),
    liveStreamId,
    archiveType,
    items,
    nextCursor: hasNextPage ? String(lastEdge.cursor) : null,
    hasNextPage,
  };
}

export async function getSingleVodCatalogItem(vodId: string): Promise<VodCatalogItem> {
  const cleanId = String(vodId).trim().replace(/^v/i, "");
  const [res, localFolders] = await Promise.all([
    fetchSingleVodById(cleanId),
    scanLocalSaveFolders(),
  ]);
  const videoNode = res.data?.data?.video;
  if (!videoNode) {
    throw new Error(`VOD v${cleanId} was not found on Twitch.`);
  }
  const owner = videoNode.owner || {};
  const ownerLogin = cleanChannelName(owner.login || "unknown");
  const liveStreamId = owner.stream?.id ? String(owner.stream.id) : undefined;
  return mapVideoNodeToCatalogItem(
    videoNode,
    {
      id: String(owner.id || ""),
      login: ownerLogin,
      displayName: owner.displayName || ownerLogin,
      liveStreamId,
    },
    localFolders
  );
}

async function queryFreeDiskBytes(targetPath: string): Promise<number | null> {
  try {
    const checkPath = fs.existsSync(targetPath) ? targetPath : getResolvedSavePath();
    const target = fs.existsSync(checkPath) ? checkPath : PROJECT_ROOT;
    const diskPromise = checkDiskSpace(target);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Timeout querying disk space")), 2500)
    );
    const res = await Promise.race([diskPromise, timeoutPromise]);
    if (res && typeof res.free === "number") {
      return res.free;
    }
  } catch {
    try {
      if (typeof (fs.promises as any).statfs === "function") {
        const checkPath = fs.existsSync(targetPath) ? targetPath : PROJECT_ROOT;
        const stats = await (fs.promises as any).statfs(checkPath);
        if (stats && typeof stats.bavail === "number" && typeof stats.bsize === "number") {
          return stats.bavail * stats.bsize;
        }
      }
    } catch {}
  }
  return null;
}

async function downloadVodSegmentWithRetry(url: string, timeoutMs = 12000, retries = 3) {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await axios.get(url, { responseType: "arraybuffer", timeout: timeoutMs });
    } catch (err: any) {
      lastErr = err;
      const status = err.response?.status;
      const isRetryable =
        !status ||
        status === 429 ||
        status === 403 ||
        status === 404 ||
        (status >= 500 && status < 600) ||
        err.code === "ECONNABORTED" ||
        err.code === "ETIMEDOUT" ||
        err.code === "ECONNRESET";
      if (attempt < retries && isRetryable) {
        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

interface NormalizedVodSlice {
  index: number;
  label: string;
  gameName: string;
  requestedStartSec: number;
  requestedEndSec: number;
  outputBaseName: string;
  renderWidth?: number;
  renderHeight?: number;
}

export async function startVodBrowserDownload(req: VodDownloadRequest): Promise<{
  success: boolean;
  taskId: string;
  folderPath: string;
  sliceCount: number;
}> {
  const cleanVodId = String(req.vodId || "").trim().replace(/^v/i, "");
  if (!/^\d+$/.test(cleanVodId)) {
    throw new Error("Invalid Twitch VOD ID.");
  }

  const validCaptureModes: CaptureMode[] = ["both", "video_only", "chat_only"];
  const captureMode: CaptureMode = validCaptureModes.includes(req.captureMode)
    ? req.captureMode
    : "both";

  const baseSavePath = getResolvedSavePath();
  const freeBytes = await queryFreeDiskBytes(baseSavePath);
  if (freeBytes !== null && captureMode !== "chat_only") {
    const freeGb = (freeBytes / (1024 * 1024 * 1024)).toFixed(2);
    if (freeBytes < DISK_CRITICAL_THRESHOLD_BYTES) {
      throw new Error(
        `Insufficient disk space (${freeGb} GB free, minimum 5 GB required for VOD video download).`
      );
    }
    if (freeBytes < DISK_WARNING_THRESHOLD_BYTES) {
      addLog(
        `[Storage Safety] WARNING: Low free disk space (${freeGb} GB remaining) before starting VOD Browser download for v${cleanVodId}.`
      );
    }
  }

  const vodItem = await getSingleVodCatalogItem(cleanVodId);
  const channelLogin = cleanChannelName(vodItem.channelLogin || req.channelLogin || "channel");
  const vodDateStr = (vodItem.createdAt || new Date().toISOString()).split("T")[0];
  const folderName = `${channelLogin}_${vodDateStr}_v${cleanVodId}`;
  const folderPath = path.join(baseSavePath, folderName);

  await fs.promises.mkdir(folderPath, { recursive: true });

  const totalLen = Math.max(1, vodItem.lengthSeconds || 1);
  const bufferSec = req.applyChapterBuffer
    ? Math.max(0, (state.config.gameSwitchBufferMins ?? 5) * 60)
    : 0;

  const normalizedSlices: NormalizedVodSlice[] = [];

  if (req.scope === "chapters" && Array.isArray(req.slices) && req.slices.length > 0) {
    req.slices.forEach((sl, idx) => {
      const rawStart = Math.max(0, Math.floor(Number(sl.startOffsetSec || 0)));
      const rawEnd =
        sl.endOffsetSec !== undefined && Number(sl.endOffsetSec) > rawStart
          ? Math.min(totalLen, Math.ceil(Number(sl.endOffsetSec)))
          : totalLen;
      const bufferedStart = Math.max(0, rawStart - bufferSec);
      const bufferedEnd = Math.min(totalLen, rawEnd + bufferSec);
      const gameName = (sl.gameName || vodItem.primaryGame || "Gameplay").trim();
      const gameSlug = sanitizeFileSlug(gameName, "segment");
      const outputBaseName = `${idx + 1}_${gameSlug}_${vodDateStr}`;

      normalizedSlices.push({
        index: idx + 1,
        label: gameName,
        gameName,
        requestedStartSec: bufferedStart,
        requestedEndSec: Math.max(bufferedStart + 1, bufferedEnd),
        outputBaseName,
        renderWidth: sl.renderWidth || req.renderWidth,
        renderHeight: sl.renderHeight || req.renderHeight,
      });
    });
  } else if (req.scope === "range" && Array.isArray(req.slices) && req.slices.length > 0) {
    const sl = req.slices[0];
    const startSec = Math.max(0, Math.floor(Number(sl.startOffsetSec || 0)));
    const endSec =
      sl.endOffsetSec !== undefined && Number(sl.endOffsetSec) > startSec
        ? Math.min(totalLen, Math.ceil(Number(sl.endOffsetSec)))
        : totalLen;
    if (endSec <= startSec) {
      throw new Error("Custom end timestamp must be greater than start timestamp.");
    }
    const gameName = (sl.gameName || vodItem.primaryGame || "Clip").trim();
    const gameSlug = sanitizeFileSlug(gameName, "clip");
    const rangeTag = `${formatOffsetLabel(startSec)}_${formatOffsetLabel(endSec)}`;
    const outputBaseName = `clip_${gameSlug}_${rangeTag}_${vodDateStr}`;

    normalizedSlices.push({
      index: 1,
      label: `${gameName} (${formatOffsetLabel(startSec)}–${formatOffsetLabel(endSec)})`,
      gameName,
      requestedStartSec: startSec,
      requestedEndSec: endSec,
      outputBaseName,
      renderWidth: sl.renderWidth || req.renderWidth,
      renderHeight: sl.renderHeight || req.renderHeight,
    });
  } else {
    const gameName = (vodItem.primaryGame || "Broadcast").trim();
    const gameSlug = sanitizeFileSlug(gameName, "vod");
    const outputBaseName = `1_${gameSlug}_${vodDateStr}`;
    normalizedSlices.push({
      index: 1,
      label: gameName,
      gameName,
      requestedStartSec: 0,
      requestedEndSec: totalLen,
      outputBaseName,
      renderWidth: req.renderWidth,
      renderHeight: req.renderHeight,
    });
  }

  // Persist Broadcast Titles & chapter reference note in the VOD folder
  try {
    const titlesPath = path.join(folderPath, "Broadcast Titles.txt");
    const chapterLines =
      vodItem.chapters.length > 0
        ? [
            "",
            "Chapters:",
            ...vodItem.chapters.map(
              (c) => `  [${formatOffsetLabel(c.startOffsetSec)}] ${c.gameName}`
            ),
          ]
        : [];
    const headerNote = [
      `Channel: @${channelLogin} (${vodItem.channelDisplayName})`,
      `VOD ID: v${cleanVodId} (https://www.twitch.tv/videos/${cleanVodId})`,
      `Broadcast Date: ${vodItem.createdAt}`,
      `Title: ${vodItem.title}`,
      `Primary Category: ${vodItem.primaryGame}`,
      ...chapterLines,
      "",
    ].join("\n");
    await fs.promises.writeFile(titlesPath, headerNote, "utf8");
  } catch {}

  const taskId = `vod_browser_${cleanVodId}_${Date.now()}`;
  const modeDesc =
    captureMode === "video_only"
      ? "Video Only"
      : captureMode === "chat_only"
      ? "Chat Only"
      : "Video + Chat";

  updateTask(
    taskId,
    `VOD Download (@${channelLogin} · v${cleanVodId})`,
    `Initializing ${modeDesc} download (${normalizedSlices.length} ${
      normalizedSlices.length === 1 ? "item" : "chapters"
    })...`,
    "running",
    false,
    [
      { label: "Open Folder", value: "open_folder" },
      { label: "Cancel", value: "cancel" },
    ]
  );
  if (state.activeTasks[taskId]) {
    state.activeTasks[taskId].folderPath = folderPath;
    state.activeTasks[taskId].channelLogin = channelLogin;
    state.activeTasks[taskId].vodId = cleanVodId;
    state.activeTasks[taskId].captureMode = captureMode;
    state.activeTasks[taskId].gameName = normalizedSlices[0]?.gameName || vodItem.primaryGame;
  }

  addLog(
    `[VOD Browser] Queued ${modeDesc} download for @${channelLogin} VOD v${cleanVodId} ("${vodItem.title}") -> ${folderPath}`
  );

  const isCancelled = () =>
    cancelledVodBrowserTasks.has(taskId) ||
    !state.activeTasks[taskId] ||
    Boolean(state.activeTasks[taskId]?.cancelled);

  // Execute full download + compilation pipeline asynchronously
  (async () => {
    try {
      // Fast-path: Chat Only mode skips HLS playlist & segment fetching completely
      if (captureMode === "chat_only") {
        let preloadedEmotes: any[] = [];
        if (vodItem.streamerId) {
          try {
            preloadedEmotes = await fetchThirdPartyEmotes(vodItem.streamerId);
          } catch {}
        }

        const generatedChatFiles: {
          filename: string;
          width: number;
          height: number;
          gameName: string;
        }[] = [];

        for (let sIdx = 0; sIdx < normalizedSlices.length; sIdx++) {
          if (isCancelled()) throw new Error("Cancelled by user");
          const slice = normalizedSlices[sIdx];
          const chatFilename = `${slice.outputBaseName}.json`;
          const chatOutPath = path.join(folderPath, chatFilename);

          updateTask(
            taskId,
            `VOD Chat (@${channelLogin} · ${slice.label})`,
            `Slice ${sIdx + 1}/${normalizedSlices.length}: Fetching VOD chat messages...`,
            "running",
            false,
            [
              { label: "Open Folder", value: "open_folder" },
              { label: "Cancel", value: "cancel" },
            ]
          );

          await downloadTargetVodChatSlice({
            vodId: cleanVodId,
            channelLogin,
            streamerId: vodItem.streamerId,
            vodTitle: vodItem.title,
            vodCreatedAt: vodItem.createdAt,
            vodTotalLengthSec: totalLen,
            gameName: slice.gameName,
            outputFilePath: chatOutPath,
            startOffsetSec: slice.requestedStartSec,
            endOffsetSec: slice.requestedEndSec,
            targetDurationSec: Math.max(1, slice.requestedEndSec - slice.requestedStartSec),
            preloadedThirdPartyEmotes: preloadedEmotes,
            isCancelled,
            onProgress: (msgCount, curOffset) => {
              if (!isCancelled()) {
                updateTask(
                  taskId,
                  `VOD Chat (@${channelLogin} · ${slice.label})`,
                  `Slice ${sIdx + 1}/${normalizedSlices.length}: Downloaded ${msgCount.toLocaleString()} messages (at ${formatOffsetLabel(
                    curOffset
                  )})...`,
                  "running",
                  false,
                  [
                    { label: "Open Folder", value: "open_folder" },
                    { label: "Cancel", value: "cancel" },
                  ]
                );
              }
            },
          });

          const resolvedDim = getChatRenderDimensionsForGame(slice.gameName, chatFilename);
          generatedChatFiles.push({
            filename: chatFilename,
            width: slice.renderWidth || resolvedDim.width,
            height: slice.renderHeight || resolvedDim.height,
            gameName: slice.gameName,
          });
        }

        await updateSessionManifest(folderPath, {
          channelLogin,
          twitchId: parseInt(vodItem.streamerId, 10) || 0,
          streamId: `v${cleanVodId}`,
          title: vodItem.title,
          streamCreatedAtMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          videoStartTimeMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          initialJoinOffsetSec: 0,
          captureMode: "chat_only",
        });

        updateTask(
          taskId,
          `VOD Chat Complete (@${channelLogin})`,
          `Saved ${generatedChatFiles.length} chat ${
            generatedChatFiles.length === 1 ? "archive" : "archives"
          } to ${folderName}.`,
          "success",
          false,
          [
            { label: "Render Chat", value: "render_chat" },
            { label: "Open Folder", value: "open_folder" },
            { label: "Close", value: "dismiss" },
          ]
        );
        if (state.activeTasks[taskId]) {
          state.activeTasks[taskId].folderPath = folderPath;
          state.activeTasks[taskId].channelLogin = channelLogin;
          state.activeTasks[taskId].captureMode = "chat_only";
        }

        if (req.autoRenderChat && generatedChatFiles.length > 0) {
          startChatRenderMultiple(
            channelLogin,
            folderPath,
            generatedChatFiles.map((f) => ({
              filename: f.filename,
              width: f.width,
              height: f.height,
            }))
          ).catch((err) => {
            addLog(`[VOD Browser Auto-Render Error] ${err.message}`);
          });
        }
        return;
      }

      // Video + Chat or Video Only: Resolve highest-quality VOD playlist (including CloudFront 1440p60 HEVC upgrade)
      let mediaPlaylistUrl: string;
      try {
        mediaPlaylistUrl = await getSourceMediaPlaylistUrl({
          vodId: cleanVodId,
          isLive: false,
        });
      } catch (playlistErr: any) {
        if (vodItem.restrictionType) {
          throw new Error(
            `VOD v${cleanVodId} is restricted (${vodItem.restrictionType}). Configure a subscribed Browser OAuth Token in Settings to access it.`
          );
        }
        throw playlistErr;
      }

      const mediaResponse = await requestWithBackoff(() => twitchAxios.get(mediaPlaylistUrl), {
        description: `VOD media playlist for v${cleanVodId}`,
      });
      const mediaParser = new Parser();
      mediaParser.push(mediaResponse.data);
      mediaParser.end();

      const segments: any[] = mediaParser.manifest.segments || [];
      if (segments.length === 0) {
        throw new Error(`VOD v${cleanVodId} media playlist contained 0 segments.`);
      }

      const baseUrl = mediaPlaylistUrl.substring(0, mediaPlaylistUrl.lastIndexOf("/") + 1);
      const avgVodSegDur =
        segments.reduce((acc: number, s: any) => acc + (s.duration || 2.0), 0) / segments.length;

      // Save isolated vod_init.mp4 & authoritative session_manifest.json (Rule 10 & Rule 11)
      const rawVodMapMatch =
        typeof mediaResponse.data === "string"
          ? mediaResponse.data.match(/EXT-X-MAP:URI="([^"]+)"/)
          : null;
      const vodMapUri = rawVodMapMatch
        ? rawVodMapMatch[1]
        : segments[0]?.map?.uri || (mediaParser.manifest as any).map?.uri;

      if (vodMapUri) {
        const vodInitFilePath = path.join(folderPath, "vod_init.mp4");
        const initUrl = vodMapUri.startsWith("http") ? vodMapUri : baseUrl + vodMapUri;
        const initRes = await axios.get(initUrl, { responseType: "arraybuffer", timeout: 10000 });
        const initBuf = Buffer.from(initRes.data);
        await fs.promises.writeFile(vodInitFilePath, initBuf);
        const info = inspectMp4InitBuffer(initBuf);
        await updateSessionManifest(folderPath, {
          channelLogin,
          twitchId: parseInt(vodItem.streamerId, 10) || 0,
          streamId: `v${cleanVodId}`,
          title: vodItem.title,
          streamCreatedAtMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          videoStartTimeMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          initialJoinOffsetSec: 0,
          captureMode,
          vodTrack: {
            vodId: cleanVodId,
            container: "fmp4",
            codec: info.codec || null,
            width: info.width,
            height: info.height,
            initFilename: "vod_init.mp4",
            avgSegmentDurationSec: avgVodSegDur,
            updatedAtMs: Date.now(),
          },
        });
      } else {
        await updateSessionManifest(folderPath, {
          channelLogin,
          twitchId: parseInt(vodItem.streamerId, 10) || 0,
          streamId: `v${cleanVodId}`,
          title: vodItem.title,
          streamCreatedAtMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          videoStartTimeMs: new Date(vodItem.createdAt).getTime() || Date.now(),
          initialJoinOffsetSec: 0,
          captureMode,
          vodTrack: {
            vodId: cleanVodId,
            container: "ts",
            initFilename: null,
            avgSegmentDurationSec: avgVodSegDur,
            updatedAtMs: Date.now(),
          },
        });
      }

      // Preload 3rd-party emotes once for the channel across all slices
      let preloadedEmotes: any[] = [];
      if (captureMode === "both" && vodItem.streamerId) {
        try {
          preloadedEmotes = await fetchThirdPartyEmotes(vodItem.streamerId);
        } catch {}
      }

      // Precompute cumulative segment start times from true #EXTINF durations (Rule 9)
      const segStartOffsets: number[] = new Array(segments.length);
      let runningSec = 0;
      for (let i = 0; i < segments.length; i++) {
        segStartOffsets[i] = runningSec;
        runningSec += Number(segments[i].duration || avgVodSegDur || 2.0);
      }

      const failedSegmentsFile = path.join(folderPath, "failed_segments.txt");
      const concurrency = 6;

      for (let sIdx = 0; sIdx < normalizedSlices.length; sIdx++) {
        if (isCancelled()) throw new Error("Cancelled by user");
        const slice = normalizedSlices[sIdx];

        let startIdx = 0;
        if (slice.requestedStartSec > 0) {
          for (let i = 0; i < segments.length; i++) {
            const segEnd = segStartOffsets[i] + Number(segments[i].duration || avgVodSegDur);
            if (segEnd > slice.requestedStartSec) {
              startIdx = i;
              break;
            }
          }
        }

        let endExclusiveIdx = segments.length;
        if (slice.requestedEndSec < runningSec) {
          for (let i = startIdx; i < segments.length; i++) {
            const segEnd = segStartOffsets[i] + Number(segments[i].duration || avgVodSegDur);
            if (segEnd >= slice.requestedEndSec) {
              endExclusiveIdx = Math.min(segments.length, i + 1);
              break;
            }
          }
        }

        const targetSegments = segments.slice(startIdx, endExclusiveIdx);
        if (targetSegments.length === 0) {
          continue;
        }

        // Anchor chat slice start/end to exact keyframe segment boundaries so chat & video align to the millisecond
        const actualSliceStartSec = segStartOffsets[startIdx];
        const actualSliceDurationSec = targetSegments.reduce(
          (sum: number, s: any) => sum + Number(s.duration || avgVodSegDur),
          0
        );
        const actualSliceEndSec = actualSliceStartSec + actualSliceDurationSec;

        let chatMessagesDownloaded = 0;
        const chatFilename = `${slice.outputBaseName}.json`;
        const chatOutPath = path.join(folderPath, chatFilename);

        const chatPromise =
          captureMode === "both"
            ? downloadTargetVodChatSlice({
                vodId: cleanVodId,
                channelLogin,
                streamerId: vodItem.streamerId,
                vodTitle: vodItem.title,
                vodCreatedAt: vodItem.createdAt,
                vodTotalLengthSec: Math.max(totalLen, Math.ceil(runningSec)),
                gameName: slice.gameName,
                outputFilePath: chatOutPath,
                startOffsetSec: actualSliceStartSec,
                endOffsetSec: actualSliceEndSec,
                targetDurationSec: Math.max(1, Math.round(actualSliceDurationSec)),
                preloadedThirdPartyEmotes: preloadedEmotes,
                isCancelled,
                onProgress: (count) => {
                  chatMessagesDownloaded = count;
                },
              })
            : Promise.resolve(null);

        let downloadedChunks = 0;
        const downloadedChunkNames: string[] = [];

        try {
          for (let i = 0; i < targetSegments.length; i += concurrency) {
            if (isCancelled()) {
              throw new Error("Cancelled by user");
            }

            const batch = targetSegments.slice(i, i + concurrency);
            await Promise.all(
              batch.map(async (seg: any, bIdx: number) => {
                const seqNum = startIdx + i + bIdx;
                const segUrl = seg.uri.startsWith("http") ? seg.uri : baseUrl + seg.uri;
                const fileName = `vod_seq_${String(seqNum).padStart(8, "0")}.ts`;
                const filePath = path.join(folderPath, fileName);

                try {
                  const segRes = await downloadVodSegmentWithRetry(segUrl, 12000, 3);
                  await fs.promises.writeFile(filePath, Buffer.from(segRes.data));
                  downloadedChunks++;
                  downloadedChunkNames.push(fileName);
                } catch (err: any) {
                  const relTs = formatOffsetLabel((seqNum - startIdx) * avgVodSegDur);
                  await fs.promises
                    .appendFile(
                      failedSegmentsFile,
                      `Seq: vod_${seqNum} - Slice: "${slice.label}" - Timestamp: ${relTs} - Failed: ${err.message}\n`
                    )
                    .catch(() => {});
                  addLog(
                    `[VOD Browser] Failed segment vod_${seqNum} in v${cleanVodId}: ${err.message}`
                  );
                }
              })
            );

            const pct = Math.min(100, Math.round(((i + batch.length) / targetSegments.length) * 100));
            const slicePrefix =
              normalizedSlices.length > 1
                ? `Chapter ${sIdx + 1}/${normalizedSlices.length} (${slice.label}) · `
                : "";
            const chatSuffix =
              captureMode === "both" && chatMessagesDownloaded > 0
                ? ` · ${chatMessagesDownloaded.toLocaleString()} chat msgs`
                : "";

            if (!isCancelled()) {
              updateTask(
                taskId,
                `Downloading VOD (@${channelLogin} · ${slice.label})`,
                `${slicePrefix}${downloadedChunks}/${targetSegments.length} segments (${pct}%)${chatSuffix}`,
                "running",
                false,
                [
                  { label: "Open Folder", value: "open_folder" },
                  { label: "Cancel", value: "cancel" },
                ]
              );
            }
          }

          if (captureMode === "both") {
            updateTask(
              taskId,
              `Finalizing VOD Chat (@${channelLogin} · ${slice.label})`,
              `Video segments ready. Finishing chat & emote embedding...`,
              "running",
              false,
              [
                { label: "Open Folder", value: "open_folder" },
                { label: "Cancel", value: "cancel" },
              ]
            );
            await chatPromise;
          }
        } catch (sliceErr: any) {
          // Clean up partial chunks on cancellation
          if (isCancelled()) {
            for (const fn of downloadedChunkNames) {
              await fs.promises.unlink(path.join(folderPath, fn)).catch(() => {});
            }
          }
          throw sliceErr;
        }

        // Dispatch typed compilation job for this slice
        const stitchTaskId =
          normalizedSlices.length === 1
            ? taskId
            : `stitch_vod_${cleanVodId}_p${sIdx + 1}_${Date.now()}`;

        if (stitchTaskId !== taskId) {
          updateTask(
            stitchTaskId,
            `Stitching VOD (${slice.label})`,
            `Remuxing ${downloadedChunks} segments into MP4...`,
            "running",
            false
          );
          if (state.activeTasks[stitchTaskId]) {
            state.activeTasks[stitchTaskId].folderPath = folderPath;
            state.activeTasks[stitchTaskId].channelLogin = channelLogin;
            state.activeTasks[stitchTaskId].gameName = slice.gameName;
            state.activeTasks[stitchTaskId].captureMode = captureMode;
          }
        } else {
          updateTask(
            taskId,
            `Stitching VOD (@${channelLogin} · ${slice.label})`,
            `Remuxing ${downloadedChunks} segments into MP4...`,
            "running",
            false
          );
        }

        const resolvedDim = getChatRenderDimensionsForGame(slice.gameName, chatFilename);
        const customDimensions =
          slice.renderWidth && slice.renderHeight
            ? { width: slice.renderWidth, height: slice.renderHeight }
            : { width: resolvedDim.width, height: resolvedDim.height };

        await enqueueCompilationJob({
          kind: "vod_backfill",
          taskId: stitchTaskId,
          preserveTaskOnSuccess: true,
          folderPath,
          channelLogin,
          vodId: cleanVodId,
          vodStartOffsetSec: actualSliceStartSec,
          vodAvgSegmentDuration: avgVodSegDur,
          gameName: slice.gameName,
          customOutputBaseName: slice.outputBaseName,
          customChunkRange: {
            startIdx,
            endIdx: endExclusiveIdx - 1,
          },
          chatFilePath: captureMode === "both" ? chatOutPath : undefined,
          captureMode,
          autoRenderOverride: req.autoRenderChat,
          customRenderDimensions: customDimensions,
        });

        updateTask(
          stitchTaskId,
          `VOD Complete (@${channelLogin} · ${slice.label})`,
          `Saved ${slice.outputBaseName}.mp4${captureMode === "both" ? " + paired chat JSON" : ""}.`,
          "success",
          false,
          [
            ...(captureMode !== "video_only" ? [{ label: "Render Chat", value: "render_chat" }] : []),
            { label: "Open Folder", value: "open_folder" },
            { label: "Close", value: "dismiss" },
          ]
        );
        if (state.activeTasks[stitchTaskId]) {
          state.activeTasks[stitchTaskId].folderPath = folderPath;
          state.activeTasks[stitchTaskId].channelLogin = channelLogin;
          state.activeTasks[stitchTaskId].gameName = slice.gameName;
          state.activeTasks[stitchTaskId].captureMode = captureMode;
        }
      }

      if (normalizedSlices.length > 1) {
        removeTask(taskId);
      }
      addLog(
        `[VOD Browser] Completed all ${normalizedSlices.length} download slice(s) for @${channelLogin} VOD v${cleanVodId}.`
      );
    } catch (err: any) {
      if (isCancelled() || String(err?.message || "").includes("Cancelled")) {
        addLog(`[VOD Browser] Download cancelled for @${channelLogin} VOD v${cleanVodId}.`);
        removeTask(taskId);
      } else {
        addLog(
          `[VOD Browser Error] Download failed for @${channelLogin} VOD v${cleanVodId}: ${err.message}`
        );
        updateTask(
          taskId,
          `VOD Download Failed (@${channelLogin})`,
          err.message || "Unexpected download error",
          "error",
          true,
          [
            { label: "Open Folder", value: "open_folder" },
            { label: "Close", value: "dismiss" },
          ]
        );
      }
    } finally {
      cancelledVodBrowserTasks.delete(taskId);
    }
  })();

  return {
    success: true,
    taskId,
    folderPath,
    sliceCount: normalizedSlices.length,
  };
}
