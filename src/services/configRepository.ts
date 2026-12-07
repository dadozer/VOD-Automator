import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type {
  ChannelMetadataCounter,
  CompositorAnchor,
  CompositorConfig,
  CompositorEncoder,
  CompositorGameProfile,
  CompositorLayoutMode,
  CompositorLayoutSettings,
  CompositorLookaheadLevel,
  CompositorMultipassMode,
  CompositorRateControl,
  CompositorResolutionMode,
  CompositorScaleMode,
  CompositorSplitEncodeMode,
  Config,
  LogVerbosity,
} from "../types";

export function normalizeLogVerbosity(raw: unknown): LogVerbosity {
  if (raw === "minimal" || raw === "standard" || raw === "verbose" || raw === "debug") {
    return raw;
  }
  return "minimal";
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function findProjectRoot(): string {
  let curr = __dirname;
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(curr, "package.json")) || fs.existsSync(path.join(curr, "config.json"))) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return process.cwd();
}

export const PROJECT_ROOT = findProjectRoot();
export const CONFIG_FILE = path.join(PROJECT_ROOT, "config.json");
export const CONFIG_BAK_FILE = path.join(PROJECT_ROOT, "config.json.bak");

export const DEFAULT_TWITCH_BROWSER_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
export const LEGACY_TWITCH_BROWSER_CLIENT_ID = "kimne78kx3ncx6brs4h587w9fpb";

export function cleanChannelName(channel: string): string {
  if (!channel) return "";
  let cleaned = channel.toLowerCase().trim().replace(/^@/, "");
  try {
    const urlString = cleaned.startsWith("http") ? cleaned : `https://${cleaned}`;
    const url = new URL(urlString);
    if (url.hostname.includes("twitch.tv")) {
      cleaned = url.pathname.split("/").filter(Boolean)[0] || cleaned;
    }
  } catch {}
  cleaned = cleaned
    .replace(/^(https?:\/\/)?(www\.)?twitch\.tv\//, "")
    .split("?")[0]
    .replace(/\/$/, "")
    .replace(/[^a-z0-9_]/g, "");
  return cleaned.trim();
}

export function normalizeConfigSavePath(inputPath: unknown): string {
  if (!inputPath || typeof inputPath !== "string") {
    return "downloads";
  }
  const p = inputPath.trim();
  if (!p || p === "." || p === "./" || p === ".\\") {
    return "downloads";
  }

  // Self-heal legacy hardcoded NewDownloader directory
  if (p.toLowerCase().includes("newdownloader")) {
    return "downloads";
  }

  // Disallow escaping upward with ..
  if (p.includes("..")) {
    return "downloads";
  }

  if (path.isAbsolute(p)) {
    const rel = path.relative(PROJECT_ROOT, p);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel || "downloads";
    }
    if (!fs.existsSync(p) && path.basename(p).toLowerCase() === "downloads") {
      return "downloads";
    }
    if (path.basename(p).toLowerCase() === "downloads") {
      return "downloads";
    }
  }

  return p.replace(/^[./\\]+/, "");
}

export function resolveSavePathFromRoot(configuredPath?: string): string {
  const norm = normalizeConfigSavePath(configuredPath);
  return path.resolve(PROJECT_ROOT, norm);
}

export function normalizeConfigExportPath(inputPath: unknown): string {
  if (!inputPath || typeof inputPath !== "string") {
    return "exports";
  }
  const p = inputPath.trim().replace(/^["']|["']$/g, "");
  if (!p || p === "." || p === "./" || p === ".\\") {
    return "exports";
  }
  // Disallow parent directory traversal
  if (p.includes("..")) {
    return "exports";
  }
  if (path.isAbsolute(p)) {
    const rel = path.relative(PROJECT_ROOT, p);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel || "exports";
    }
    return p;
  }
  return p.replace(/^[./\\]+/, "") || "exports";
}

export function resolveExportPathFromRoot(configuredPath?: string): string {
  const norm = normalizeConfigExportPath(configuredPath);
  return path.isAbsolute(norm) ? path.normalize(norm) : path.resolve(PROJECT_ROOT, norm);
}

export function resolveTdExecutablePath(configuredTdPath?: string): string {
  const raw = configuredTdPath?.trim();
  if (raw) {
    const candidate = path.isAbsolute(raw) ? raw : path.resolve(PROJECT_ROOT, raw);
    if (fs.existsSync(candidate)) return candidate;
    const dir = path.dirname(candidate);
    const altChatRender = path.join(dir, process.platform === "win32" ? "ChatRenderCLI.exe" : "ChatRenderCLI");
    if (fs.existsSync(altChatRender)) return altChatRender;
  }

  const isWin = process.platform === "win32";
  const binNames = isWin
    ? ["ChatRenderCLI.exe", "TwitchDownloaderCLI.exe"]
    : ["ChatRenderCLI", "TwitchDownloaderCLI"];
  const searchDirs = [
    path.join(PROJECT_ROOT, "TwitchDownloader"),
    path.join(PROJECT_ROOT, "ChatRenderCLI"),
    PROJECT_ROOT,
    path.join(PROJECT_ROOT, "bin"),
    "C:\\TwitchDownloader",
    "C:\\ChatRenderCLI",
  ];
  for (const dir of searchDirs) {
    for (const bin of binNames) {
      const cand = path.join(dir, bin);
      if (fs.existsSync(cand)) return cand;
    }
  }
  if (raw && !path.isAbsolute(raw)) {
    return path.resolve(PROJECT_ROOT, raw);
  }
  return raw || "C:\\TwitchDownloader\\TwitchDownloaderCLI.exe";
}

export const defaultConfig: Config = {
  browserClientId: DEFAULT_TWITCH_BROWSER_CLIENT_ID,
  browserOAuthToken: "",
  channels: [],
  savePath: "downloads",
  notifyOnStart: true,
  notifyOnEnd: true,
  isMonitoring: false,
  autoStartMonitoring: false,
  autoRenderChat: false,
  channelAutoRender: {},
  channelAutoComposite: {},
  channelCaptureModes: {},
  gameSwitchBufferMins: 5,
  offlineGracePeriodMins: 5,
  longGameAutospliceEnabled: true,
  longGameAutospliceTriggerHours: 9,
  longGameAutospliceCutHours: 8,
  preStreamChatEnabled: true,
  preStreamChatDynamicLookback: true,
  preStreamChatMaxMessages: 45,
  preStreamChatLookbackMins: 60,
  logVerbosity: "minimal",
  tdPath: "C:\\TwitchDownloader\\TwitchDownloaderCLI.exe",
  chatRender: {
    syncOffset: -2.5,
    syncOffsetHevc: -7.5,
    width: 350,
    height: 800,
    gameProfiles: [],
    backgroundColor: "#111111",
    altBackgroundColor: "#191919",
    alternateBackgrounds: false,
    messageColor: "#ffffff",
    highlightUsers: "",
    highlightUserColor: "#C8FF0059",
    font: "Inter",
    fontSize: 24,
    messageFontStyle: "normal",
    usernameFontStyle: "bold",
    scaleUsername: 1.0,
    outline: false,
    outlineSize: 4,
    framerate: 60,
    updateRate: 0,
    jobs: 0,
    imageCacheMb: 256,
    generateMask: false,
    bttv: true,
    ffz: true,
    stv: true,
    giphy: true,
    gifMaxHeightPercent: 33,
    allowUnlistedEmotes: true,
    badges: true,
    subMessages: true,
    dispersion: "smart",
    offline: false,
    avatars: false,
    readableColors: true,
    sharpening: false,
    emojiVendor: "notocolor",
    scaleEmote: 1.0,
    scaleBadge: 1.0,
    scaleEmoji: 1.0,
    scaleAvatar: 1.0,
    scaleVertical: 0.5,
    scaleSidePadding: 1.0,
    scaleSectionHeight: 1.0,
    scaleWordSpace: 1.0,
    scaleEmoteSpace: 1.0,
    scaleHighlightStroke: 1.0,
    scaleHighlightIndent: 1.0,
    ignoreUsers: "",
    bannedWords: "",
    format: "mp4",
    codec: "h264",
    badgeFilter: 0,
    autoCompensateClockDrift: true,
    predictionMode: "StickyTop",
    pollMode: "StickyTop",
    pinnedChatMode: "StickyTop",
    hypeTrainMode: "ChatScroll",
    moderationMode: "Strikethrough",
    moderationNotices: true,
    clearAll: false,
    roomstateNotices: true,
    replies: true,
    firstChatter: true,
    announcements: true,
    raids: true,
    channelPoints: true,
    hypeChat: true,
    powerUps: true,
    sharedChatBadge: true,
  },
  compositor: {
    exportPath: "exports",
    encoder: "hevc_nvenc",
    rateControl: "vbr",
    bitrateMbps: 20,
    maxBitrateMbps: 28,
    cqLevel: 16,
    preset: "p6",
    resolutionMode: "match_source",
    useHwDecode: true,
    useSplitFrameEncode: true,
    splitEncodeMode: "3",
    nvencMultipass: "fullres",
    nvenc10Bit: true,
    nvencLookahead: 32,
    nvencLookaheadLevel: "2",
    nvencAqStrength: 10,
    nvencBFrames: 2,
    nvencMaxQp: 20,
    fastStart: true,
    autoComposite: false,
    autoDeleteInputs: false,
    serializeWithChatRender: true,
    maxConcurrentJobs: 1,
    defaultLayout: {
      layoutMode: "overlay",
      anchor: "top-right",
      offsetX: 0,
      offsetY: 0,
      scaleMode: "height_percent",
      heightPercent: 65,
      scalePercent: 100,
      opacity: 1,
      chatSyncOffsetSec: 0,
      sideBySideChatSide: "right",
      sideBySideGameFit: "fit",
      sideBySideBgColor: "#000000",
    },
    gameProfiles: [],
    enableYoutubeMetadata: true,
    writeMetadataSidecar: true,
    titleTemplate:
      "{CustomTitle} - {Streamer} Stream {StreamNumber} ({GameLabel} Stream {GameStreamNumber})",
    descriptionTemplate: [
      "{YoutubeTitle}",
      "",
      "Streamed live on {Date} by {Streamer} (https://www.twitch.tv/{Channel})",
      "Category: {Game}",
      "{VodLine}",
      "{BroadcastTitlesSection}",
    ].join("\n"),
    defaultTags: "twitch, vod, full stream, chat replay",
    channelCounters: {},
  },
};

export const VALID_COMPOSITOR_ENCODERS: CompositorEncoder[] = [
  "hevc_nvenc",
  "av1_nvenc",
  "h264_nvenc",
  "hevc_amf",
  "h264_amf",
  "hevc_qsv",
  "h264_qsv",
  "libx265",
  "libx264",
];

const VALID_LAYOUT_MODES: CompositorLayoutMode[] = ["overlay", "side_by_side"];
const VALID_ANCHORS: CompositorAnchor[] = [
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
  "center-left",
  "center-right",
  "custom",
];
const VALID_SCALE_MODES: CompositorScaleMode[] = ["height_percent", "native", "scale_percent"];
const VALID_RESOLUTION_MODES: CompositorResolutionMode[] = [
  "match_source",
  "force_1440p",
  "force_1080p",
];
const VALID_RATE_CONTROLS: CompositorRateControl[] = ["vbr", "cq"];
const VALID_MULTIPASS_MODES: CompositorMultipassMode[] = ["disabled", "qres", "fullres"];
const VALID_LOOKAHEAD_LEVELS: CompositorLookaheadLevel[] = ["auto", "0", "1", "2", "3"];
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

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" ? val : parseFloat(String(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeCompositorLayout(
  raw: Partial<CompositorLayoutSettings> | undefined | null,
  fallback?: CompositorLayoutSettings
): CompositorLayoutSettings {
  const base = fallback || defaultConfig.compositor!.defaultLayout;
  const r = raw || {};
  const bg = typeof r.sideBySideBgColor === "string" && /^#[0-9a-fA-F]{6}$/.test(r.sideBySideBgColor.trim())
    ? r.sideBySideBgColor.trim()
    : base.sideBySideBgColor;

  return {
    layoutMode: VALID_LAYOUT_MODES.includes(r.layoutMode as CompositorLayoutMode)
      ? (r.layoutMode as CompositorLayoutMode)
      : base.layoutMode,
    anchor: VALID_ANCHORS.includes(r.anchor as CompositorAnchor)
      ? (r.anchor as CompositorAnchor)
      : base.anchor,
    offsetX: Math.round(clampNum(r.offsetX, base.offsetX, -3840, 3840)),
    offsetY: Math.round(clampNum(r.offsetY, base.offsetY, -2160, 2160)),
    scaleMode: VALID_SCALE_MODES.includes(r.scaleMode as CompositorScaleMode)
      ? (r.scaleMode as CompositorScaleMode)
      : base.scaleMode,
    heightPercent: Math.round(clampNum(r.heightPercent, base.heightPercent, 15, 100) * 10) / 10,
    scalePercent: Math.round(clampNum(r.scalePercent, base.scalePercent, 10, 300) * 10) / 10,
    opacity: Math.round(clampNum(r.opacity, base.opacity, 0.1, 1) * 100) / 100,
    chatSyncOffsetSec: Math.round(clampNum(r.chatSyncOffsetSec, base.chatSyncOffsetSec, -120, 120) * 100) / 100,
    sideBySideChatSide: r.sideBySideChatSide === "left" ? "left" : "right",
    sideBySideGameFit: r.sideBySideGameFit === "fill" ? "fill" : "fit",
    sideBySideBgColor: bg,
  };
}

export function sanitizeCompositorConfig(raw: Partial<CompositorConfig> | undefined | null): CompositorConfig {
  const def = defaultConfig.compositor!;
  const r = raw || {};
  const defaultLayout = sanitizeCompositorLayout(r.defaultLayout, def.defaultLayout);

  const dedupedProfiles = new Map<string, CompositorGameProfile>();
  if (Array.isArray(r.gameProfiles)) {
    for (const item of r.gameProfiles) {
      if (!item || typeof item.gameName !== "string") continue;
      const cleanName = item.gameName.trim();
      if (!cleanName) continue;
      dedupedProfiles.set(cleanName.toLowerCase(), {
        gameName: cleanName,
        ...sanitizeCompositorLayout(item, defaultLayout),
      });
    }
  }

  const sanitizedCounters: Record<string, ChannelMetadataCounter> = {};
  if (r.channelCounters && typeof r.channelCounters === "object") {
    for (const [key, entry] of Object.entries(r.channelCounters)) {
      const cleanedLogin = cleanChannelName(entry?.channelLogin || key);
      if (!cleanedLogin) continue;
      const gamesMap: Record<string, { displayName: string; nextStreamNumber: number }> = {};
      if (entry?.games && typeof entry.games === "object") {
        for (const [gKey, gVal] of Object.entries(entry.games)) {
          const slug = normalizeGameSlug(gKey || gVal?.displayName || "");
          if (!slug) continue;
          gamesMap[slug] = {
            displayName: (gVal?.displayName || gKey || "").trim() || slug,
            nextStreamNumber: Math.max(1, Math.round(clampNum(gVal?.nextStreamNumber, 1, 1, 999999))),
          };
        }
      }
      const lastBroadcastNum =
        typeof entry?.lastBroadcastStreamNumber === "number" &&
        Number.isFinite(entry.lastBroadcastStreamNumber) &&
        entry.lastBroadcastStreamNumber >= 1
          ? Math.floor(entry.lastBroadcastStreamNumber)
          : undefined;
      sanitizedCounters[cleanedLogin] = {
        channelLogin: cleanedLogin,
        displayName: (entry?.displayName || cleanedLogin).trim(),
        nextStreamNumber: Math.max(1, Math.round(clampNum(entry?.nextStreamNumber, 1, 1, 999999))),
        ...(typeof entry?.lastBroadcastFolder === "string" && entry.lastBroadcastFolder.trim()
          ? { lastBroadcastFolder: entry.lastBroadcastFolder.trim() }
          : {}),
        ...(lastBroadcastNum !== undefined ? { lastBroadcastStreamNumber: lastBroadcastNum } : {}),
        games: gamesMap,
      };
    }
  }

  const bitrateMbps = Math.round(clampNum(r.bitrateMbps, def.bitrateMbps, 2, 120) * 10) / 10;
  const maxBitrateMbps = Math.round(
    clampNum(r.maxBitrateMbps, Math.max(def.maxBitrateMbps, bitrateMbps), bitrateMbps, 200) * 10
  ) / 10;

  return {
    exportPath: normalizeConfigExportPath(r.exportPath),
    encoder: VALID_COMPOSITOR_ENCODERS.includes(r.encoder as CompositorEncoder)
      ? (r.encoder as CompositorEncoder)
      : def.encoder,
    rateControl: VALID_RATE_CONTROLS.includes(r.rateControl as CompositorRateControl)
      ? (r.rateControl as CompositorRateControl)
      : def.rateControl,
    bitrateMbps,
    maxBitrateMbps,
    cqLevel: Math.round(clampNum(r.cqLevel, def.cqLevel, 10, 42)),
    preset: typeof r.preset === "string" && VALID_PRESETS.has(r.preset) ? r.preset : def.preset,
    resolutionMode: VALID_RESOLUTION_MODES.includes(r.resolutionMode as CompositorResolutionMode)
      ? (r.resolutionMode as CompositorResolutionMode)
      : def.resolutionMode,
    useHwDecode: typeof r.useHwDecode === "boolean" ? r.useHwDecode : def.useHwDecode,
    useSplitFrameEncode:
      typeof r.useSplitFrameEncode === "boolean" ? r.useSplitFrameEncode : def.useSplitFrameEncode,
    splitEncodeMode:
      r.splitEncodeMode === "3" ||
      r.splitEncodeMode === "2" ||
      r.splitEncodeMode === "forced" ||
      r.splitEncodeMode === "auto"
        ? (r.splitEncodeMode as CompositorSplitEncodeMode)
        : def.splitEncodeMode || "3",
    nvencMultipass: VALID_MULTIPASS_MODES.includes(r.nvencMultipass as CompositorMultipassMode)
      ? (r.nvencMultipass as CompositorMultipassMode)
      : def.nvencMultipass || "fullres",
    nvenc10Bit:
      typeof r.nvenc10Bit === "boolean" ? r.nvenc10Bit : def.nvenc10Bit !== false,
    nvencLookahead: Math.round(clampNum(r.nvencLookahead, def.nvencLookahead ?? 32, 0, 32)),
    nvencLookaheadLevel: VALID_LOOKAHEAD_LEVELS.includes(
      r.nvencLookaheadLevel as CompositorLookaheadLevel
    )
      ? (r.nvencLookaheadLevel as CompositorLookaheadLevel)
      : def.nvencLookaheadLevel || "2",
    nvencAqStrength: Math.round(clampNum(r.nvencAqStrength, def.nvencAqStrength ?? 10, 1, 15)),
    nvencBFrames: Math.round(clampNum(r.nvencBFrames, def.nvencBFrames ?? 2, 0, 4)),
    nvencMaxQp: (() => {
      const raw = typeof r.nvencMaxQp === "number" ? r.nvencMaxQp : parseFloat(String(r.nvencMaxQp));
      if (!Number.isFinite(raw)) return def.nvencMaxQp ?? 20;
      if (raw <= 0) return 0;
      return Math.round(Math.max(12, Math.min(42, raw)));
    })(),
    fastStart: typeof r.fastStart === "boolean" ? r.fastStart : def.fastStart !== false,
    autoComposite: typeof r.autoComposite === "boolean" ? r.autoComposite : Boolean(def.autoComposite),
    autoDeleteInputs:
      typeof r.autoDeleteInputs === "boolean" ? r.autoDeleteInputs : Boolean(def.autoDeleteInputs),
    serializeWithChatRender:
      typeof r.serializeWithChatRender === "boolean"
        ? r.serializeWithChatRender
        : def.serializeWithChatRender !== false,
    maxConcurrentJobs: Math.round(clampNum(r.maxConcurrentJobs, def.maxConcurrentJobs, 1, 3)),
    defaultLayout,
    gameProfiles: Array.from(dedupedProfiles.values()),
    enableYoutubeMetadata:
      typeof r.enableYoutubeMetadata === "boolean"
        ? r.enableYoutubeMetadata
        : def.enableYoutubeMetadata,
    writeMetadataSidecar:
      typeof r.writeMetadataSidecar === "boolean"
        ? r.writeMetadataSidecar
        : def.writeMetadataSidecar,
    titleTemplate:
      typeof r.titleTemplate === "string" && r.titleTemplate.trim()
        ? r.titleTemplate.trim()
        : def.titleTemplate,
    descriptionTemplate:
      typeof r.descriptionTemplate === "string" ? r.descriptionTemplate : def.descriptionTemplate,
    defaultTags: typeof r.defaultTags === "string" ? r.defaultTags : def.defaultTags,
    channelCounters: sanitizedCounters,
  };
}

export function resolveCompositorProfileForGame(
  config: Config,
  gameName?: string | null
): { layout: CompositorLayoutSettings; matchedProfile?: string; isCustomProfile: boolean } {
  const comp = sanitizeCompositorConfig(config.compositor);
  const profiles = comp.gameProfiles;
  const rawGame = (gameName || "").trim();
  if (!rawGame || profiles.length === 0) {
    return { layout: { ...comp.defaultLayout }, isCustomProfile: false };
  }

  const strippedGame = rawGame
    .replace(/\s+Part\s+\d+$/i, "")
    .replace(/\s*\(Part\s+\d+[^)]*\)$/i, "")
    .trim();

  const exact = profiles.find((p) => p.gameName.trim().toLowerCase() === rawGame.toLowerCase());
  if (exact) {
    const { gameName: matched, ...layout } = exact;
    return { layout, matchedProfile: matched, isCustomProfile: true };
  }

  if (strippedGame && strippedGame.toLowerCase() !== rawGame.toLowerCase()) {
    const strippedMatch = profiles.find(
      (p) => p.gameName.trim().toLowerCase() === strippedGame.toLowerCase()
    );
    if (strippedMatch) {
      const { gameName: matched, ...layout } = strippedMatch;
      return { layout, matchedProfile: matched, isCustomProfile: true };
    }
  }

  const targetSlug = normalizeGameSlug(rawGame);
  if (targetSlug) {
    const slugMatch = profiles.find((p) => normalizeGameSlug(p.gameName) === targetSlug);
    if (slugMatch) {
      const { gameName: matched, ...layout } = slugMatch;
      return { layout, matchedProfile: matched, isCustomProfile: true };
    }
  }

  return { layout: { ...comp.defaultLayout }, isCustomProfile: false };
}

export function normalizeGameSlug(name: string): string {
  return (name || "")
    .trim()
    .replace(/\s+Part\s+\d+$/i, "")
    .replace(/\s*\(Part\s+\d+[^)]*\)$/i, "")
    .replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

export function resolveChatRenderDimensionsForGame(
  config: Config,
  gameName?: string | null,
  filename?: string | null
): { width: number; height: number; matchedProfile?: string; isCustomProfile: boolean } {
  const defaultW = config.chatRender?.width || 350;
  const defaultH = config.chatRender?.height || 800;
  const profiles = Array.isArray(config.chatRender?.gameProfiles)
    ? config.chatRender!.gameProfiles!
    : [];

  if (profiles.length === 0) {
    return { width: defaultW, height: defaultH, isCustomProfile: false };
  }

  const rawGame = (gameName || "").trim();
  const strippedGame = rawGame
    .replace(/\s+Part\s+\d+$/i, "")
    .replace(/\s*\(Part\s+\d+[^)]*\)$/i, "")
    .trim();

  if (rawGame) {
    const exactMatch = profiles.find(
      (p) => p.gameName && p.gameName.trim().toLowerCase() === rawGame.toLowerCase()
    );
    if (exactMatch && exactMatch.width >= 100 && exactMatch.height >= 100) {
      return {
        width: exactMatch.width,
        height: exactMatch.height,
        matchedProfile: exactMatch.gameName.trim(),
        isCustomProfile: true,
      };
    }

    if (strippedGame && strippedGame.toLowerCase() !== rawGame.toLowerCase()) {
      const strippedMatch = profiles.find(
        (p) => p.gameName && p.gameName.trim().toLowerCase() === strippedGame.toLowerCase()
      );
      if (strippedMatch && strippedMatch.width >= 100 && strippedMatch.height >= 100) {
        return {
          width: strippedMatch.width,
          height: strippedMatch.height,
          matchedProfile: strippedMatch.gameName.trim(),
          isCustomProfile: true,
        };
      }
    }

    const targetSlug = normalizeGameSlug(rawGame);
    if (targetSlug) {
      const slugMatch = profiles.find(
        (p) => p.gameName && normalizeGameSlug(p.gameName) === targetSlug
      );
      if (slugMatch && slugMatch.width >= 100 && slugMatch.height >= 100) {
        return {
          width: slugMatch.width,
          height: slugMatch.height,
          matchedProfile: slugMatch.gameName.trim(),
          isCustomProfile: true,
        };
      }
    }
  }

  if (filename) {
    const base = path.basename(filename).replace(/\.json$/i, "").toLowerCase();
    const candidateSlug = base
      .replace(/^\d+_/, "")
      .replace(/^clip_/, "")
      .replace(/_vod_backfill.*$/, "")
      .replace(/_extension_\d{4}-\d{2}-\d{2}.*$/, "")
      .replace(/_\d+(?:\.\d+)?m_\d{4}-\d{2}-\d{2}.*$/, "")
      .replace(/_\d{4}-\d{2}-\d{2}.*$/, "")
      .replace(/_part_\d+$/, "")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "");

    if (candidateSlug) {
      const fileMatch = profiles.find(
        (p) => p.gameName && normalizeGameSlug(p.gameName) === candidateSlug
      );
      if (fileMatch && fileMatch.width >= 100 && fileMatch.height >= 100) {
        return {
          width: fileMatch.width,
          height: fileMatch.height,
          matchedProfile: fileMatch.gameName.trim(),
          isCustomProfile: true,
        };
      }
    }
  }

  return { width: defaultW, height: defaultH, isCustomProfile: false };
}

export function resolveChatRenderDimensionsForChatFile(
  config: Config,
  chatFilePath: string,
  fallbackGameName?: string | null
): { width: number; height: number; gameName: string; matchedProfile?: string; isCustomProfile: boolean } {
  let detectedGame = (fallbackGameName || "").trim();
  const filename = path.basename(chatFilePath);

  const headerFallbackPath = chatFilePath
    ? path.join(path.dirname(chatFilePath), `session_chat_header_${filename}`)
    : "";
  const probeTarget =
    chatFilePath && fs.existsSync(chatFilePath)
      ? chatFilePath
      : headerFallbackPath && fs.existsSync(headerFallbackPath)
      ? headerFallbackPath
      : "";

  if (probeTarget) {
    try {
      const fd = fs.openSync(probeTarget, "r");
      try {
        const buf = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
        const head = buf.toString("utf8", 0, bytesRead);
        const gameMatch = head.match(/"game"\s*:\s*"([^"]*)"/);
        if (gameMatch && gameMatch[1] && gameMatch[1].trim()) {
          detectedGame = gameMatch[1].trim();
        }
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    } catch {}
  }

  const res = resolveChatRenderDimensionsForGame(config, detectedGame, filename);
  return {
    ...res,
    gameName: detectedGame || res.matchedProfile || "",
  };
}

export async function saveConfigToDiskAtomic(config: Config): Promise<Config> {
  const normalizedConfig: Config = {
    ...config,
    savePath: normalizeConfigSavePath(config.savePath),
    compositor: sanitizeCompositorConfig(config.compositor),
  };
  const configStr = JSON.stringify(normalizedConfig, null, 2);
  const tempFile = `${CONFIG_FILE}.tmp`;
  try {
    await fs.promises.writeFile(tempFile, configStr, "utf-8");
    await fs.promises.rename(tempFile, CONFIG_FILE);
    await fs.promises.writeFile(CONFIG_BAK_FILE, configStr, "utf-8").catch(() => {});
    return normalizedConfig;
  } catch (err) {
    console.error("Failed to save config.json atomically", err);
    if (fs.existsSync(tempFile)) {
      await fs.promises.unlink(tempFile).catch(() => {});
    }
    throw err;
  }
}

export function loadConfigFromDisk(): Config {
  const configCandidatePaths = [
    CONFIG_FILE,
    CONFIG_BAK_FILE,
    path.join(process.cwd(), "config.json"),
    path.join(process.cwd(), "config.json.bak"),
  ];

  for (const candidate of configCandidatePaths) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const raw = fs.readFileSync(candidate, "utf-8").trim();
      if (!raw) continue;

      const configData = JSON.parse(raw);
      if (configData.browserClientId === LEGACY_TWITCH_BROWSER_CLIENT_ID) {
        configData.browserClientId = DEFAULT_TWITCH_BROWSER_CLIENT_ID;
      }
      const rawSavePath = configData.savePath;
      configData.savePath = normalizeConfigSavePath(configData.savePath);
      const merged: Config = {
        ...defaultConfig,
        ...configData,
        chatRender: {
          ...defaultConfig.chatRender!,
          ...(configData.chatRender || {}),
        },
        compositor: sanitizeCompositorConfig(configData.compositor),
      };

      if (merged.chatRender) {
        if (merged.chatRender.syncOffset === 0 || merged.chatRender.syncOffset === undefined) {
          merged.chatRender.syncOffset = -2.5;
        }
        if (merged.chatRender.syncOffsetHevc === undefined || merged.chatRender.syncOffsetHevc === 0) {
          merged.chatRender.syncOffsetHevc = -7.5;
        }
        if (merged.chatRender.giphy === undefined) {
          merged.chatRender.giphy = true;
        }
        if (merged.chatRender.dispersion === true) {
          merged.chatRender.dispersion = "on";
        } else if (merged.chatRender.dispersion === false) {
          merged.chatRender.dispersion = "off";
        } else if (
          merged.chatRender.dispersion !== "on" &&
          merged.chatRender.dispersion !== "off" &&
          merged.chatRender.dispersion !== "smart"
        ) {
          merged.chatRender.dispersion = "smart";
        }
        if (!Array.isArray(merged.chatRender.gameProfiles)) {
          merged.chatRender.gameProfiles = [];
        }
      }

      if (!merged.channelCaptureModes || typeof merged.channelCaptureModes !== "object") {
        merged.channelCaptureModes = {};
      }

      if (typeof merged.preStreamChatEnabled !== "boolean") {
        merged.preStreamChatEnabled = true;
      }
      if (typeof merged.preStreamChatDynamicLookback !== "boolean") {
        merged.preStreamChatDynamicLookback = true;
      }
      const rawMaxPreStream = parseInt(String(merged.preStreamChatMaxMessages ?? 45), 10);
      merged.preStreamChatMaxMessages = Number.isFinite(rawMaxPreStream)
        ? Math.max(5, Math.min(150, rawMaxPreStream))
        : 45;
      const rawLookbackMins = parseInt(String(merged.preStreamChatLookbackMins ?? 60), 10);
      merged.preStreamChatLookbackMins = Number.isFinite(rawLookbackMins)
        ? Math.max(5, Math.min(10080, rawLookbackMins))
        : 60;
      merged.logVerbosity = normalizeLogVerbosity(merged.logVerbosity);

      if (
        candidate !== CONFIG_FILE ||
        (typeof rawSavePath === "string" && rawSavePath.toLowerCase().includes("newdownloader")) ||
        rawSavePath !== configData.savePath
      ) {
        try {
          fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), "utf-8");
          console.log(
            `[Config] Healed and synced configuration from ${candidate} to ${CONFIG_FILE} (savePath: "${merged.savePath}")`
          );
        } catch {}
      }

      return merged;
    } catch (err) {
      console.error(`Failed to parse config from ${candidate}`, err);
    }
  }

  return {
    ...defaultConfig,
    chatRender: { ...defaultConfig.chatRender! },
    compositor: sanitizeCompositorConfig(defaultConfig.compositor),
  };
}
