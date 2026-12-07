import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  Eye,
  Film,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Video,
  X,
} from "lucide-react";
import { vodApi } from "../api/client";
import { TaskQueuePanel } from "./TaskQueuePanel";
import { ChatRenderInspector } from "./chatRenderer/ChatRenderInspector";
import { formatBytes } from "../utils/formatters";
import type {
  ActiveTask,
  ChatPreviewResponse,
  ChatRenderArchiveItem,
  ChatRenderCapabilities,
  ChatRenderConfig,
  ChatRenderFolderGroup,
  CompositorAnchor,
  CompositorLayoutSettings,
  Config,
  Status,
} from "../types";

interface ChatRendererViewProps {
  config: Config | null;
  status: Status | null;
  pendingTaskActions: Record<string, string>;
  isDismissingCompleted: boolean;
  isTogglingQueuePause: boolean;
  onOpenFolder: (folderPath?: string) => void;
  onToggleQueuePause: () => void;
  onPauseTask: (taskId: string) => void;
  onResumeTask: (taskId: string) => void;
  onTaskAction: (taskId: string, action: string) => void;
  onConfirmCancelRender: (task: ActiveTask) => void;
  onDismissCompletedTasks: () => void;
  onRefreshStatus: () => Promise<void>;
  onRefreshConfig: () => Promise<void>;
  onShowToast: (text: string, type?: "success" | "info" | "error", title?: string) => void;
}

interface BatchOverrideItem {
  item: ChatRenderArchiveItem;
  width: number;
  height: number;
}

const FALLBACK_CHAT_RENDER: ChatRenderConfig = {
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
};

function formatSecondsHms(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "00:00:00";
  const whole = Math.floor(sec);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseTrimInputToSec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?s?$/i.test(trimmed)) {
    const n = parseFloat(trimmed.replace(/s$/i, ""));
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = trimmed.split(":").map((p) => parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function resolveOverlayLayoutForGame(
  config: Config | null,
  gameName?: string
): CompositorLayoutSettings {
  const fallback: CompositorLayoutSettings = {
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
  };
  const comp = config?.compositor;
  if (!comp) return fallback;
  if (gameName && Array.isArray(comp.gameProfiles)) {
    const clean = gameName.replace(/\s+Part\s+\d+$/i, "").trim().toLowerCase();
    const match = comp.gameProfiles.find(
      (p) => p.gameName.trim().toLowerCase() === clean
    );
    if (match) {
      return { ...fallback, ...comp.defaultLayout, ...match };
    }
  }
  return { ...fallback, ...(comp.defaultLayout || {}) };
}

function computeOverlayCssPosition(
  anchor: CompositorAnchor,
  vodW: number,
  vodH: number,
  chatW: number,
  chatH: number,
  heightPercent: number,
  offsetX: number,
  offsetY: number
): React.CSSProperties {
  const clampedPct = Math.max(15, Math.min(100, heightPercent || 65));
  const targetH = vodH * (clampedPct / 100);
  const targetW = chatH > 0 ? targetH * (chatW / chatH) : targetH * 0.44;
  const widthPct = Math.min(100, (targetW / Math.max(1, vodW)) * 100);
  const heightCssPct = Math.min(100, (targetH / Math.max(1, vodH)) * 100);
  const offXPct = (offsetX / Math.max(1, vodW)) * 100;
  const offYPct = (offsetY / Math.max(1, vodH)) * 100;

  let leftPct = 0;
  let topPct = 0;
  switch (anchor) {
    case "top-left":
      leftPct = offXPct;
      topPct = offYPct;
      break;
    case "top-right":
      leftPct = 100 - widthPct - offXPct;
      topPct = offYPct;
      break;
    case "bottom-left":
      leftPct = offXPct;
      topPct = 100 - heightCssPct - offYPct;
      break;
    case "bottom-right":
      leftPct = 100 - widthPct - offXPct;
      topPct = 100 - heightCssPct - offYPct;
      break;
    case "center-left":
      leftPct = offXPct;
      topPct = (100 - heightCssPct) / 2 + offYPct;
      break;
    case "center-right":
      leftPct = 100 - widthPct - offXPct;
      topPct = (100 - heightCssPct) / 2 + offYPct;
      break;
    default:
      leftPct = offXPct;
      topPct = offYPct;
      break;
  }

  return {
    position: "absolute",
    left: `${leftPct}%`,
    top: `${topPct}%`,
    width: `${widthPct}%`,
    height: `${heightCssPct}%`,
  };
}

export const ChatRendererView: React.FC<ChatRendererViewProps> = ({
  config,
  status,
  pendingTaskActions,
  isDismissingCompleted,
  isTogglingQueuePause,
  onOpenFolder,
  onToggleQueuePause,
  onPauseTask,
  onResumeTask,
  onTaskAction,
  onConfirmCancelRender,
  onDismissCompletedTasks,
  onRefreshStatus,
  onRefreshConfig,
  onShowToast,
}) => {
  const globalDefaults: ChatRenderConfig = useMemo(
    () => ({ ...FALLBACK_CHAT_RENDER, ...(config?.chatRender || {}) }),
    [config?.chatRender]
  );

  // Studio draft overrides
  const [draft, setDraft] = useState<ChatRenderConfig>(globalDefaults);
  const hasInitializedDraftRef = useRef(false);
  useEffect(() => {
    if (!hasInitializedDraftRef.current && config?.chatRender) {
      setDraft({ ...FALLBACK_CHAT_RENDER, ...config.chatRender });
      hasInitializedDraftRef.current = true;
    }
  }, [config?.chatRender]);

  // CLI Capabilities
  const [capabilities, setCapabilities] = useState<ChatRenderCapabilities | null>(null);
  const [isProbingCaps, setIsProbingCaps] = useState(false);

  // Archive Scanner & Selection
  const [folders, setFolders] = useState<ChatRenderFolderGroup[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [useSampleChat, setUseSampleChat] = useState(false);
  const [selectedArchive, setSelectedArchive] = useState<ChatRenderArchiveItem | null>(null);
  const [batchMap, setBatchMap] = useState<Record<string, BatchOverrideItem>>({});
  const [showCustomPath, setShowCustomPath] = useState(false);
  const [customPathInput, setCustomPathInput] = useState("");
  const [isInspectingPath, setIsInspectingPath] = useState(false);

  // Job-level controls
  const [autoComposite, setAutoComposite] = useState<boolean>(
    Boolean(config?.compositor?.autoComposite)
  );
  const [syncOffsetOverride, setSyncOffsetOverride] = useState<string>("");
  const [trimStartText, setTrimStartText] = useState<string>("");
  const [trimEndText, setTrimEndText] = useState<string>("");
  const [customOutputName, setCustomOutputName] = useState<string>("");
  const [isQueuingBatch, setIsQueuingBatch] = useState(false);
  const [isSavingDefaults, setIsSavingDefaults] = useState(false);
  const [isSavingGameProfile, setIsSavingGameProfile] = useState(false);

  // Preview Controls & State
  const previewClientIdRef = useRef<string>(
    `studio_${Math.random().toString(36).slice(2, 10)}`
  );
  const previewAbortRef = useRef<AbortController | null>(null);
  const [previewMode, setPreviewMode] = useState<"image" | "video">("image");
  const [previewDurationSec, setPreviewDurationSec] = useState<number>(5);
  const [positionMode, setPositionMode] = useState<"auto" | "percent" | "timestamp">("auto");
  const [positionPercent, setPositionPercent] = useState<number>(25);
  const [positionTimestamp, setPositionTimestamp] = useState<string>("00:05:00");
  const [overlayOnVodFrame, setOverlayOnVodFrame] = useState<boolean>(true);
  const [overlayAnchor, setOverlayAnchor] = useState<CompositorAnchor>("top-right");
  const [overlayHeightPct, setOverlayHeightPct] = useState<number>(65);
  const [overlayOpacity, setOverlayOpacity] = useState<number>(1);
  const [overlayOffsetX, setOverlayOffsetX] = useState<number>(0);
  const [overlayOffsetY, setOverlayOffsetY] = useState<number>(0);
  const [autoPreviewOnEdit, setAutoPreviewOnEdit] = useState<boolean>(false);
  const [showCliCommand, setShowCliCommand] = useState<boolean>(false);

  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<ChatPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const probeCapabilities = useCallback(async (refresh = false) => {
    setIsProbingCaps(true);
    try {
      const caps = await vodApi.getChatRenderCapabilities(refresh);
      setCapabilities(caps);
    } catch {
      setCapabilities(null);
    } finally {
      setIsProbingCaps(false);
    }
  }, []);

  const scanArchives = useCallback(async () => {
    setIsScanning(true);
    try {
      const res = await vodApi.scanChatRenderArchives();
      setFolders(res.folders || []);
      // Auto-select the most recent file if nothing is selected yet
      setSelectedArchive((prev) => {
        if (prev) return prev;
        const first = res.folders?.[0]?.items?.[0] || null;
        if (first) {
          setDraft((d) => ({
            ...d,
            width: first.recommendedWidth || d.width,
            height: first.recommendedHeight || d.height,
          }));
        }
        return first;
      });
    } catch (err: any) {
      onShowToast(err?.message || "Failed to scan chat archives", "error", "Chat Renderer");
    } finally {
      setIsScanning(false);
    }
  }, [onShowToast]);

  useEffect(() => {
    void probeCapabilities(false);
    void scanArchives();
  }, [probeCapabilities, scanArchives]);

  // Sync overlay layout preview parameters whenever the selected archive's game changes
  useEffect(() => {
    const layout = resolveOverlayLayoutForGame(config, selectedArchive?.gameName);
    setOverlayAnchor(layout.anchor);
    setOverlayHeightPct(layout.heightPercent || 65);
    setOverlayOpacity(layout.opacity ?? 1);
    setOverlayOffsetX(layout.offsetX || 0);
    setOverlayOffsetY(layout.offsetY || 0);
  }, [config, selectedArchive?.gameName]);

  // Cancel any in-flight preview if unmounting
  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
      void vodApi.cancelChatPreview(previewClientIdRef.current).catch(() => {});
    };
  }, []);

  const handleSelectArchive = (item: ChatRenderArchiveItem) => {
    setUseSampleChat(false);
    setSelectedArchive(item);
    setSyncOffsetOverride("");
    setTrimStartText("");
    setTrimEndText("");
    setCustomOutputName("");
    setDraft((prev) => ({
      ...prev,
      width: item.recommendedWidth || globalDefaults.width,
      height: item.recommendedHeight || globalDefaults.height,
    }));
  };

  const toggleBatchSelection = (item: ChatRenderArchiveItem) => {
    setBatchMap((prev) => {
      const copy = { ...prev };
      if (copy[item.chatJsonPath]) {
        delete copy[item.chatJsonPath];
      } else {
        copy[item.chatJsonPath] = {
          item,
          width: item.recommendedWidth || draft.width || 350,
          height: item.recommendedHeight || draft.height || 800,
        };
      }
      return copy;
    });
  };

  const batchItems = useMemo(() => Object.values(batchMap), [batchMap]);
  const isBatchMultiFile = batchItems.length > 1;

  const effectiveQueueItems: BatchOverrideItem[] = useMemo(() => {
    if (batchItems.length > 0) return batchItems;
    if (selectedArchive && !useSampleChat) {
      return [
        {
          item: selectedArchive,
          width: Number(draft.width) || selectedArchive.recommendedWidth || 350,
          height: Number(draft.height) || selectedArchive.recommendedHeight || 800,
        },
      ];
    }
    return [];
  }, [batchItems, selectedArchive, useSampleChat, draft.width, draft.height]);

  const filteredFolders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return folders;
    return folders
      .map((f) => {
        const folderMatch = f.name.toLowerCase().includes(q);
        const matchingItems = folderMatch
          ? f.items
          : f.items.filter(
              (it) =>
                it.chatJsonFilename.toLowerCase().includes(q) ||
                it.channelLogin.toLowerCase().includes(q) ||
                (it.gameName || "").toLowerCase().includes(q)
            );
        return { ...f, items: matchingItems };
      })
      .filter((f) => f.items.length > 0);
  }, [folders, searchQuery]);

  const handleLoadCustomPath = async () => {
    const cleaned = customPathInput.trim();
    if (!cleaned) return;
    setIsInspectingPath(true);
    try {
      const { item } = await vodApi.inspectChatRenderArchive(cleaned);
      handleSelectArchive(item);
      setBatchMap((prev) => ({
        ...prev,
        [item.chatJsonPath]: {
          item,
          width: item.recommendedWidth || draft.width || 350,
          height: item.recommendedHeight || draft.height || 800,
        },
      }));
      setShowCustomPath(false);
      setCustomPathInput("");
      onShowToast(`Loaded ${item.chatJsonFilename}`, "success", "Chat Renderer");
    } catch (err: any) {
      onShowToast(err?.message || "Failed to load chat JSON file", "error", "Chat Renderer");
    } finally {
      setIsInspectingPath(false);
    }
  };

  const canOverlayVodFrame = Boolean(!useSampleChat && selectedArchive?.pairedVideoPath);
  const effectiveIncludeVodFrame = Boolean(overlayOnVodFrame && canOverlayVodFrame);

  const runPreview = useCallback(async () => {
    if (capabilities && !capabilities.supportsChatPreview) {
      setPreviewError(
        `Your configured CLI binary (${capabilities.tdPath}) does not support "chatpreview". Update ChatRenderCLI to enable live previews.`
      );
      return;
    }
    if (!useSampleChat && !selectedArchive) {
      setPreviewError("Select a chat JSON archive or switch to Built-in Sample Chat to preview.");
      return;
    }

    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;

    setIsPreviewLoading(true);
    setPreviewError(null);

    const atParam =
      positionMode === "auto"
        ? "auto"
        : positionMode === "percent"
        ? `${Math.max(0, Math.min(100, positionPercent))}%`
        : positionTimestamp.trim() || "auto";

    const parsedSync =
      syncOffsetOverride.trim() !== "" && Number.isFinite(Number(syncOffsetOverride))
        ? Number(syncOffsetOverride)
        : null;
    const parsedTrimStart = parseTrimInputToSec(trimStartText);
    const parsedTrimEnd = parseTrimInputToSec(trimEndText);

    try {
      const result = await vodApi.generateChatPreview(
        {
          previewClientId: previewClientIdRef.current,
          mode: previewMode,
          useSampleChat,
          chatJsonPath: useSampleChat ? undefined : selectedArchive?.chatJsonPath,
          pairedVideoPath: effectiveIncludeVodFrame
            ? selectedArchive?.pairedVideoPath
            : undefined,
          includeVodFrame: effectiveIncludeVodFrame,
          at: atParam,
          durationSec: previewMode === "video" ? previewDurationSec : undefined,
          rawAlpha: effectiveIncludeVodFrame,
          chatRenderOverrides: draft,
          trimStartSec: useSampleChat ? null : parsedTrimStart,
          trimEndSec: useSampleChat ? null : parsedTrimEnd,
          syncOffsetOverride: useSampleChat ? null : parsedSync,
        },
        controller.signal
      );
      if (!controller.signal.aborted) {
        setPreviewResult(result);
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || err?.status === 499) {
        return;
      }
      setPreviewError(err?.message || "Failed to generate preview.");
    } finally {
      if (previewAbortRef.current === controller) {
        setIsPreviewLoading(false);
      }
    }
  }, [
    capabilities,
    useSampleChat,
    selectedArchive,
    positionMode,
    positionPercent,
    positionTimestamp,
    syncOffsetOverride,
    trimStartText,
    trimEndText,
    previewMode,
    previewDurationSec,
    effectiveIncludeVodFrame,
    draft,
  ]);

  const handleCancelPreview = async () => {
    previewAbortRef.current?.abort();
    setIsPreviewLoading(false);
    try {
      await vodApi.cancelChatPreview(previewClientIdRef.current);
    } catch {}
  };

  // Optional debounced auto-preview when editing styles in static PNG mode
  const autoPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!autoPreviewOnEdit || previewMode !== "image") return;
    if (capabilities && !capabilities.supportsChatPreview) return;
    if (!useSampleChat && !selectedArchive) return;

    if (autoPreviewTimerRef.current) clearTimeout(autoPreviewTimerRef.current);
    autoPreviewTimerRef.current = setTimeout(() => {
      void runPreview();
    }, 550);

    return () => {
      if (autoPreviewTimerRef.current) clearTimeout(autoPreviewTimerRef.current);
    };
  }, [autoPreviewOnEdit, previewMode, draft, useSampleChat, selectedArchive?.id, effectiveIncludeVodFrame]);

  const handleUpdateDraft = (patch: Partial<ChatRenderConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const handleResetToDefaults = () => {
    setDraft({
      ...globalDefaults,
      width: selectedArchive?.recommendedWidth || globalDefaults.width,
      height: selectedArchive?.recommendedHeight || globalDefaults.height,
    });
    setSyncOffsetOverride("");
    setTrimStartText("");
    setTrimEndText("");
    setCustomOutputName("");
    onShowToast("Reset studio overrides to global defaults.", "info", "Chat Renderer");
  };

  const handleSaveToGlobalDefaults = async () => {
    if (!config || isSavingDefaults) return;
    setIsSavingDefaults(true);
    try {
      await vodApi.saveConfig({
        ...config,
        chatRender: {
          ...globalDefaults,
          ...draft,
          gameProfiles: config.chatRender?.gameProfiles || [],
        },
      });
      await onRefreshConfig();
      onShowToast(
        "Saved current studio settings to global Chat Render defaults.",
        "success",
        "Chat Renderer"
      );
    } catch (err: any) {
      onShowToast(
        err?.message || "Failed to save global defaults",
        "error",
        "Chat Renderer"
      );
    } finally {
      setIsSavingDefaults(false);
    }
  };

  const handleSaveGameProfile = async () => {
    const gameName = selectedArchive?.gameName?.trim();
    if (!gameName || isSavingGameProfile) return;
    setIsSavingGameProfile(true);
    try {
      const w = parseInt(String(draft.width), 10) || 350;
      const h = parseInt(String(draft.height), 10) || 800;
      await vodApi.saveGameProfile({ gameName, width: w, height: h });
      await onRefreshConfig();
      await scanArchives();
      onShowToast(
        `Saved ${w}×${h} resolution profile for "${gameName}".`,
        "success",
        "Game Profile"
      );
    } catch (err: any) {
      onShowToast(err?.message || "Failed to save game profile", "error", "Game Profile");
    } finally {
      setIsSavingGameProfile(false);
    }
  };

  const handleQueueBatchRender = async () => {
    if (effectiveQueueItems.length === 0 || isQueuingBatch) return;

    const parsedTrimStart = parseTrimInputToSec(trimStartText);
    const parsedTrimEnd = parseTrimInputToSec(trimEndText);
    if (
      parsedTrimStart !== null &&
      parsedTrimEnd !== null &&
      parsedTrimEnd <= parsedTrimStart
    ) {
      onShowToast("Trim end must be greater than trim start.", "error", "Chat Renderer");
      return;
    }

    const parsedSync =
      syncOffsetOverride.trim() !== "" && Number.isFinite(Number(syncOffsetOverride))
        ? Number(syncOffsetOverride)
        : null;

    setIsQueuingBatch(true);
    try {
      const res = await vodApi.startChatRenderBatch({
        items: effectiveQueueItems.map((entry) => ({
          filePath: entry.item.chatJsonPath,
          width: entry.width,
          height: entry.height,
          trimStartSec: effectiveQueueItems.length === 1 ? parsedTrimStart : null,
          trimEndSec: effectiveQueueItems.length === 1 ? parsedTrimEnd : null,
          customOutputName:
            effectiveQueueItems.length === 1 && customOutputName.trim()
              ? customOutputName.trim()
              : undefined,
        })),
        chatRenderOverrides: draft,
        syncOffsetOverride: parsedSync,
        autoComposite,
      });

      onShowToast(
        res.message || `Queued ${res.queuedCount} chat render job(s).`,
        "success",
        "Chat Renderer"
      );
      setBatchMap({});
      await onRefreshStatus();
    } catch (err: any) {
      onShowToast(err?.message || "Failed to queue chat render", "error", "Chat Renderer");
    } finally {
      setIsQueuingBatch(false);
    }
  };

  const overlayCss = useMemo(() => {
    if (!previewResult?.vodFrameDataUrl) return undefined;
    return computeOverlayCssPosition(
      overlayAnchor,
      previewResult.vodFrameWidth || 1920,
      previewResult.vodFrameHeight || 1080,
      previewResult.width,
      previewResult.height,
      overlayHeightPct,
      overlayOffsetX,
      overlayOffsetY
    );
  }, [
    previewResult,
    overlayAnchor,
    overlayHeightPct,
    overlayOffsetX,
    overlayOffsetY,
  ]);

  const queueLabel =
    effectiveQueueItems.length === 0
      ? "Select Chat Archive"
      : effectiveQueueItems.length === 1
      ? "Queue Chat Render"
      : `Queue ${effectiveQueueItems.length} Renders`;

  const pairedCountInQueue = effectiveQueueItems.filter((x) => Boolean(x.item.pairedVideoPath)).length;

  return (
    <motion.div
      key="chat_renderer"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      className="space-y-5"
    >
      {/* Studio Top Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-3xl font-bold text-white tracking-tight">
            Chat Renderer
          </h2>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-gray-400 mt-0.5">
            <span>Visual preview studio and batch chat rendering</span>
            {capabilities && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className={`font-mono text-xs ${
                    capabilities.supportsChatPreview
                      ? "text-emerald-400"
                      : "text-amber-400"
                  }`}
                >
                  {capabilities.binaryExists
                    ? capabilities.supportsChatPreview
                      ? "chatpreview ready"
                      : "chatpreview unavailable on current CLI"
                    : "CLI binary not found"}
                </span>
                <button
                  type="button"
                  onClick={() => probeCapabilities(true)}
                  disabled={isProbingCaps}
                  className="inline-flex items-center text-gray-500 hover:text-gray-200 transition-colors cursor-pointer"
                  title="Re-probe configured ChatRenderCLI binary"
                >
                  <RefreshCw className={`w-3 h-3 ${isProbingCaps ? "animate-spin" : ""}`} />
                </button>
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={handleQueueBatchRender}
          disabled={effectiveQueueItems.length === 0 || isQueuingBatch}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
        >
          <Play className="w-4 h-4 fill-current" />
          <span>{isQueuingBatch ? "Queueing..." : queueLabel}</span>
        </button>
      </div>

      {/* Main Two-Column Studio Split */}
      <div className="grid grid-cols-1 xl:grid-cols-[360px_1fr] gap-5 items-start">
        {/* Left Column: Source Browser & Batch Queue */}
        <aside className="rounded-xl border border-white/[0.08] bg-[#111113] flex flex-col overflow-hidden">
          {/* Source Mode Switch */}
          <div className="p-3.5 border-b border-white/[0.07] space-y-3">
            <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[#0b0b0d] border border-white/[0.06]">
              <button
                type="button"
                onClick={() => setUseSampleChat(false)}
                className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  !useSampleChat
                    ? "bg-purple-600/20 text-purple-200 border border-purple-500/30"
                    : "text-gray-400 hover:text-white border border-transparent"
                }`}
              >
                Recorded Archives
              </button>
              <button
                type="button"
                onClick={() => setUseSampleChat(true)}
                className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  useSampleChat
                    ? "bg-purple-600/20 text-purple-200 border border-purple-500/30"
                    : "text-gray-400 hover:text-white border border-transparent"
                }`}
              >
                Sample Chat
              </button>
            </div>

            {useSampleChat ? (
              <div className="rounded-lg bg-[#0c0c0e] border border-white/[0.07] p-3 text-xs text-gray-400 space-y-1">
                <p className="font-semibold text-gray-200">Built-in Sample Chat Mode</p>
                <p className="leading-relaxed">
                  Uses ChatRenderCLI&apos;s self-contained ~48s synthetic chat stream with badges,
                  emotes, replies, subs, moderation, and sticky overlays—no archive file required.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-3.5 h-3.5 text-gray-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter folders, channels, games..."
                      className="w-full bg-[#0c0c0e] border border-white/10 rounded-lg pl-8 pr-2.5 py-1.5 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-purple-500/60"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={scanArchives}
                    disabled={isScanning}
                    className="p-1.5 rounded-lg bg-[#0c0c0e] border border-white/10 text-gray-400 hover:text-white hover:border-white/20 transition-colors cursor-pointer shrink-0"
                    title="Rescan downloads directory"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isScanning ? "animate-spin" : ""}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCustomPath((v) => !v)}
                    className={`p-1.5 rounded-lg border transition-colors cursor-pointer shrink-0 ${
                      showCustomPath
                        ? "bg-purple-600/20 border-purple-500/40 text-purple-300"
                        : "bg-[#0c0c0e] border-white/10 text-gray-400 hover:text-white hover:border-white/20"
                    }`}
                    title="Load external .json file by path"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {showCustomPath && (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={customPathInput}
                      onChange={(e) => setCustomPathInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleLoadCustomPath();
                      }}
                      placeholder="Full path to chat .json..."
                      className="flex-1 min-w-0 bg-[#0c0c0e] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white placeholder-gray-500 focus:outline-none focus:border-purple-500/60"
                    />
                    <button
                      type="button"
                      onClick={handleLoadCustomPath}
                      disabled={!customPathInput.trim() || isInspectingPath}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      {isInspectingPath ? "..." : "Load"}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Folder & Archive List */}
          {!useSampleChat && (
            <div className="max-h-[420px] overflow-y-auto divide-y divide-white/[0.06]">
              {isScanning && folders.length === 0 ? (
                <div className="p-6 text-center text-xs text-gray-500">
                  Scanning recorded chat archives...
                </div>
              ) : filteredFolders.length === 0 ? (
                <div className="p-6 text-center space-y-1.5">
                  <p className="text-xs font-medium text-gray-300">No chat archives found</p>
                  <p className="text-xs text-gray-500">
                    Record a stream, download a VOD chat, or switch to Sample Chat to test styling.
                  </p>
                </div>
              ) : (
                filteredFolders.map((folder) => {
                  const isCollapsed = Boolean(collapsedFolders[folder.folderPath]);
                  return (
                    <div key={folder.folderPath} className="bg-[#111113]">
                      <div className="px-3.5 py-2 flex items-center justify-between gap-2 bg-[#0e0e10] hover:bg-white/[0.02] transition-colors">
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedFolders((prev) => ({
                              ...prev,
                              [folder.folderPath]: !prev[folder.folderPath],
                            }))
                          }
                          className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          ) : (
                            <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          )}
                          <Folder className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                          <span className="text-xs font-semibold text-gray-200 truncate">
                            {folder.name}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenFolder(folder.folderPath)}
                          className="p-1 text-gray-500 hover:text-gray-200 transition-colors cursor-pointer shrink-0"
                          title="Open folder in file explorer"
                        >
                          <FolderOpen className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {!isCollapsed && (
                        <div className="divide-y divide-white/[0.04]">
                          {folder.items.map((item) => {
                            const isSelected = selectedArchive?.id === item.id;
                            const isChecked = Boolean(batchMap[item.chatJsonPath]);
                            return (
                              <div
                                key={item.id}
                                className={`px-3.5 py-2.5 flex items-start gap-2.5 transition-colors ${
                                  isSelected
                                    ? "bg-purple-600/12"
                                    : "hover:bg-white/[0.03]"
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => toggleBatchSelection(item)}
                                  aria-label={`Include ${item.chatJsonFilename} in batch queue`}
                                  className="mt-0.5 w-3.5 h-3.5 rounded border-white/20 bg-[#0b0b0d] accent-purple-500 shrink-0 cursor-pointer"
                                />
                                <button
                                  type="button"
                                  onClick={() => handleSelectArchive(item)}
                                  className="min-w-0 flex-1 text-left cursor-pointer space-y-0.5"
                                >
                                  <div className="text-xs font-medium text-white truncate">
                                    {item.chatJsonFilename}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-1.5 text-[11px] font-mono tabular-nums text-gray-400">
                                    <span>{item.isHevc ? "HEVC" : "H.264"}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{formatBytes(item.fileSizeBytes)}</span>
                                    {item.estimatedDurationSec ? (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span>{formatSecondsHms(item.estimatedDurationSec)}</span>
                                      </>
                                    ) : null}
                                    {item.pairedVideoFilename && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-emerald-400">Paired MP4</span>
                                      </>
                                    )}
                                    {item.existingRenderedFilename && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span className="text-purple-300">Rendered</span>
                                      </>
                                    )}
                                  </div>
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Batch Queue & Auto-Composite Footer */}
          <div className="p-3.5 border-t border-white/[0.08] bg-[#0d0d0f] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-gray-200">
                Render Queue ({effectiveQueueItems.length})
              </span>
              {batchItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => setBatchMap({})}
                  className="text-[11px] text-gray-400 hover:text-white transition-colors cursor-pointer"
                >
                  Clear batch
                </button>
              )}
            </div>

            {effectiveQueueItems.length > 0 ? (
              <div className="max-h-40 overflow-y-auto space-y-1.5">
                {effectiveQueueItems.map((entry) => {
                  const isInBatch = Boolean(batchMap[entry.item.chatJsonPath]);
                  return (
                    <div
                      key={entry.item.chatJsonPath}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#141416] border border-white/[0.07]"
                    >
                      <span className="text-xs text-gray-200 truncate min-w-0 flex-1">
                        {entry.item.chatJsonFilename}
                      </span>
                      <div className="flex items-center gap-1 shrink-0 font-mono tabular-nums text-[11px]">
                        <input
                          type="number"
                          min={100}
                          max={7680}
                          step={2}
                          value={entry.width}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10) || 350;
                            if (isInBatch) {
                              setBatchMap((prev) => ({
                                ...prev,
                                [entry.item.chatJsonPath]: {
                                  ...prev[entry.item.chatJsonPath],
                                  width: val,
                                },
                              }));
                            } else {
                              handleUpdateDraft({ width: val });
                            }
                          }}
                          className="w-14 bg-[#0b0b0d] border border-white/10 rounded px-1.5 py-0.5 text-white text-right focus:outline-none focus:border-purple-500/60"
                          aria-label="Render width"
                        />
                        <span className="text-gray-500">×</span>
                        <input
                          type="number"
                          min={100}
                          max={7680}
                          step={2}
                          value={entry.height}
                          onChange={(e) => {
                            const val = parseInt(e.target.value, 10) || 800;
                            if (isInBatch) {
                              setBatchMap((prev) => ({
                                ...prev,
                                [entry.item.chatJsonPath]: {
                                  ...prev[entry.item.chatJsonPath],
                                  height: val,
                                },
                              }));
                            } else {
                              handleUpdateDraft({ height: val });
                            }
                          }}
                          className="w-14 bg-[#0b0b0d] border border-white/10 rounded px-1.5 py-0.5 text-white text-right focus:outline-none focus:border-purple-500/60"
                          aria-label="Render height"
                        />
                        {isInBatch && (
                          <button
                            type="button"
                            onClick={() => toggleBatchSelection(entry.item)}
                            className="p-0.5 text-gray-500 hover:text-white cursor-pointer"
                            title="Remove from batch"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-gray-500">
                Check multiple files to batch render, or select an archive above.
              </p>
            )}

            {/* Auto-Composite Handoff Toggle */}
            <label className="flex items-start justify-between gap-3 pt-2 border-t border-white/[0.06] cursor-pointer">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-gray-200 flex items-center gap-1.5">
                  <Clapperboard className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                  <span>Auto-Composite After Render</span>
                </div>
                <p className="text-[11px] text-gray-500 mt-0.5 leading-snug">
                  {pairedCountInQueue > 0
                    ? `${pairedCountInQueue}/${effectiveQueueItems.length} queued file(s) have a paired gameplay video.`
                    : "Automatically hands off rendered chat to the GPU Compositor when a paired video exists."}
                </p>
              </div>
              <input
                type="checkbox"
                checked={autoComposite}
                onChange={(e) => setAutoComposite(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
              />
            </label>
          </div>
        </aside>

        {/* Right Column: Live Preview Stage + Override Inspector */}
        <div className="space-y-5 min-w-0">
          {/* Live Preview Stage */}
          <section className="rounded-xl border border-white/[0.08] bg-[#111113] overflow-hidden">
            {/* Preview Toolbar */}
            <div className="px-4 py-3 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-2.5 bg-[#0e0e10]">
              <div className="flex flex-wrap items-center gap-2">
                {/* Mode Segmented Switch */}
                <div className="inline-flex items-center p-0.5 rounded-lg bg-[#09090b] border border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => setPreviewMode("image")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      previewMode === "image"
                        ? "bg-purple-600/25 text-white"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>Static PNG</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode("video")}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      previewMode === "video"
                        ? "bg-purple-600/25 text-white"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    <Video className="w-3.5 h-3.5" />
                    <span>Video Clip</span>
                  </button>
                </div>

                {previewMode === "video" && (
                  <select
                    value={previewDurationSec}
                    onChange={(e) => setPreviewDurationSec(parseInt(e.target.value, 10) || 5)}
                    aria-label="Preview clip duration"
                    className="bg-[#09090b] border border-white/10 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-purple-500/60 cursor-pointer"
                  >
                    <option value={3}>3s</option>
                    <option value={5}>5s</option>
                    <option value={10}>10s</option>
                    <option value={15}>15s</option>
                  </select>
                )}

                {/* Position Selector */}
                <div className="inline-flex items-center p-0.5 rounded-lg bg-[#09090b] border border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => setPositionMode("auto")}
                    className={`px-2 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      positionMode === "auto"
                        ? "bg-white/10 text-white"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    Smart Auto
                  </button>
                  <button
                    type="button"
                    onClick={() => setPositionMode("percent")}
                    className={`px-2 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      positionMode === "percent"
                        ? "bg-white/10 text-white"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    %
                  </button>
                  <button
                    type="button"
                    onClick={() => setPositionMode("timestamp")}
                    className={`px-2 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      positionMode === "timestamp"
                        ? "bg-white/10 text-white"
                        : "text-gray-400 hover:text-gray-200"
                    }`}
                  >
                    Time
                  </button>
                </div>

                {positionMode === "percent" && (
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={positionPercent}
                      onChange={(e) => setPositionPercent(parseInt(e.target.value, 10))}
                      className="w-24 accent-purple-500 cursor-pointer"
                    />
                    <span className="text-xs font-mono tabular-nums text-gray-300 w-9">
                      {positionPercent}%
                    </span>
                  </div>
                )}

                {positionMode === "timestamp" && (
                  <input
                    type="text"
                    value={positionTimestamp}
                    onChange={(e) => setPositionTimestamp(e.target.value)}
                    placeholder="00:12:30"
                    className="w-24 bg-[#09090b] border border-white/10 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-purple-500/60"
                  />
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* VOD Frame Overlay Toggle */}
                <label
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors ${
                    canOverlayVodFrame
                      ? effectiveIncludeVodFrame
                        ? "bg-purple-600/15 border-purple-500/35 text-purple-200 cursor-pointer"
                        : "bg-[#09090b] border-white/10 text-gray-300 hover:border-white/20 cursor-pointer"
                      : "bg-[#09090b] border-white/5 text-gray-600 cursor-not-allowed"
                  }`}
                  title={
                    canOverlayVodFrame
                      ? "Composite raw-alpha chat preview over the matching gameplay video frame"
                      : "Requires a recorded archive with a paired gameplay .mp4/.ts"
                  }
                >
                  <input
                    type="checkbox"
                    checked={effectiveIncludeVodFrame}
                    disabled={!canOverlayVodFrame}
                    onChange={(e) => setOverlayOnVodFrame(e.target.checked)}
                    className="w-3.5 h-3.5 accent-purple-500"
                  />
                  <Film className="w-3.5 h-3.5" />
                  <span className="whitespace-nowrap">VOD Frame</span>
                </label>

                {/* Auto-Preview on Edit (Static PNG only) */}
                {previewMode === "image" && (
                  <label
                    className="inline-flex items-center gap-1.5 text-xs text-gray-400 hover:text-gray-200 cursor-pointer select-none whitespace-nowrap"
                    title="Automatically refresh static PNG preview ~550ms after changing style overrides"
                  >
                    <input
                      type="checkbox"
                      checked={autoPreviewOnEdit}
                      onChange={(e) => setAutoPreviewOnEdit(e.target.checked)}
                      className="w-3.5 h-3.5 accent-purple-500"
                    />
                    <span>Auto</span>
                  </label>
                )}

                {isPreviewLoading ? (
                  <button
                    type="button"
                    onClick={handleCancelPreview}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600/20 hover:bg-red-600/30 text-red-200 border border-red-500/35 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>Cancel</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={runPreview}
                    disabled={Boolean(capabilities && !capabilities.supportsChatPreview)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Render Preview</span>
                  </button>
                )}
              </div>
            </div>

            {/* Optional VOD Overlay Layout Quick Strip */}
            {effectiveIncludeVodFrame && (
              <div className="px-4 py-2 border-b border-white/[0.06] bg-[#0b0b0d] flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                <span className="text-gray-400 font-medium">Overlay Placement</span>
                <div className="flex items-center gap-1.5">
                  <span className="text-gray-500">Anchor</span>
                  <select
                    value={overlayAnchor}
                    onChange={(e) => setOverlayAnchor(e.target.value as CompositorAnchor)}
                    className="bg-[#141416] border border-white/10 rounded px-2 py-0.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                  >
                    <option value="top-left">Top Left</option>
                    <option value="top-right">Top Right</option>
                    <option value="center-left">Mid Left</option>
                    <option value="center-right">Mid Right</option>
                    <option value="bottom-left">Bottom Left</option>
                    <option value="bottom-right">Bottom Right</option>
                  </select>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-gray-500">Height</span>
                  <input
                    type="range"
                    min={20}
                    max={100}
                    value={overlayHeightPct}
                    onChange={(e) => setOverlayHeightPct(parseInt(e.target.value, 10))}
                    className="w-20 accent-purple-500 cursor-pointer"
                  />
                  <span className="font-mono tabular-nums text-gray-300 w-8">
                    {overlayHeightPct}%
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-gray-500">Opacity</span>
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.05}
                    value={overlayOpacity}
                    onChange={(e) => setOverlayOpacity(parseFloat(e.target.value))}
                    className="w-16 accent-purple-500 cursor-pointer"
                  />
                  <span className="font-mono tabular-nums text-gray-300 w-8">
                    {Math.round(overlayOpacity * 100)}%
                  </span>
                </div>
              </div>
            )}

            {/* Preview Viewport Canvas */}
            <div
              className="relative min-h-[380px] max-h-[540px] flex items-center justify-center p-4 overflow-hidden select-none"
              style={{
                backgroundColor: "#09090b",
                backgroundImage:
                  "linear-gradient(45deg, #16161a 25%, transparent 25%), linear-gradient(-45deg, #16161a 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #16161a 75%), linear-gradient(-45deg, transparent 75%, #16161a 75%)",
                backgroundSize: "20px 20px",
                backgroundPosition: "0 0, 0 10px, 10px -10px, -10px 0px",
              }}
            >
              {/* Unsupported CLI Notice */}
              {capabilities && !capabilities.supportsChatPreview && !previewResult ? (
                <div className="max-w-md rounded-xl border border-amber-500/30 bg-[#111113]/95 p-5 text-center space-y-2.5">
                  <AlertTriangle className="w-6 h-6 text-amber-400 mx-auto" />
                  <h4 className="text-sm font-semibold text-white">
                    Live Preview Requires Updated ChatRenderCLI
                  </h4>
                  <p className="text-xs text-gray-400 leading-relaxed">
                    The configured binary does not advertise the <code className="text-gray-200">chatpreview</code>{" "}
                    command. You can still customize every override below and queue full batch renders normally.
                  </p>
                  <button
                    type="button"
                    onClick={() => probeCapabilities(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Re-Probe CLI Binary</span>
                  </button>
                </div>
              ) : previewResult ? (
                <div
                  className={`relative flex items-center justify-center w-full h-full transition-opacity duration-150 ${
                    isPreviewLoading ? "opacity-45" : "opacity-100"
                  }`}
                >
                  {previewResult.vodFrameDataUrl && effectiveIncludeVodFrame ? (
                    <div
                      className="relative max-w-full max-h-[500px] rounded-lg overflow-hidden border border-white/15 bg-black shadow-2xl"
                      style={{
                        aspectRatio: `${previewResult.vodFrameWidth || 16} / ${
                          previewResult.vodFrameHeight || 9
                        }`,
                      }}
                    >
                      <img
                        src={previewResult.vodFrameDataUrl}
                        alt="Paired VOD gameplay frame"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-contain block"
                      />
                      <div
                        style={{
                          ...overlayCss,
                          opacity: overlayOpacity,
                          pointerEvents: previewResult.mediaType === "video" ? "auto" : "none",
                        }}
                      >
                        {previewResult.mediaType === "video" ? (
                          <video
                            key={previewResult.previewId}
                            src={previewResult.mediaUrl}
                            autoPlay
                            loop
                            muted
                            controls
                            playsInline
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <img
                            key={previewResult.previewId}
                            src={previewResult.mediaUrl}
                            alt="Rendered chat overlay preview"
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-contain"
                          />
                        )}
                      </div>
                    </div>
                  ) : previewResult.mediaType === "video" ? (
                    <video
                      key={previewResult.previewId}
                      src={previewResult.mediaUrl}
                      autoPlay
                      loop
                      muted
                      controls
                      playsInline
                      className="max-h-[500px] max-w-full rounded-lg border border-white/15 shadow-2xl"
                    />
                  ) : (
                    <img
                      key={previewResult.previewId}
                      src={previewResult.mediaUrl}
                      alt="Rendered chat preview snapshot"
                      referrerPolicy="no-referrer"
                      className="max-h-[500px] max-w-full rounded-lg border border-white/15 shadow-2xl"
                    />
                  )}
                </div>
              ) : (
                <div className="max-w-sm rounded-xl border border-white/10 bg-[#111113]/95 p-6 text-center space-y-3">
                  <div className="w-10 h-10 rounded-lg bg-purple-600/15 border border-purple-500/25 flex items-center justify-center mx-auto">
                    <Eye className="w-5 h-5 text-purple-400" />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-sm font-semibold text-white">
                      {useSampleChat
                        ? "Preview Built-in Sample Chat"
                        : selectedArchive
                        ? `Ready to Preview ${selectedArchive.chatJsonFilename}`
                        : "Select an Archive or Sample Chat"}
                    </h4>
                    <p className="text-xs text-gray-400 leading-relaxed">
                      Generate a 1–2s static PNG snapshot or 5s video clip to inspect fonts,
                      colors, overlays, and alpha transparency before queueing a full render.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={runPreview}
                    disabled={isPreviewLoading || (!useSampleChat && !selectedArchive)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-40"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Generate Preview</span>
                  </button>
                </div>
              )}

              {/* Non-blocking Loading Shimmer */}
              {isPreviewLoading && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <div className="pointer-events-auto flex items-center gap-2.5 px-4 py-2.5 rounded-lg bg-[#111113]/95 border border-purple-500/35 shadow-xl text-xs text-white">
                    <RefreshCw className="w-4 h-4 text-purple-400 animate-spin" />
                    <span>
                      {previewMode === "video"
                        ? `Rendering ${previewDurationSec}s preview clip...`
                        : "Rendering preview frame..."}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Error Banner */}
            {previewError && (
              <div className="px-4 py-2.5 bg-red-950/35 border-t border-red-500/30 flex items-center justify-between gap-3 text-xs text-red-200">
                <div className="flex items-center gap-2 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                  <span className="truncate">{previewError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewError(null)}
                  className="text-red-300 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Structured [PREVIEW] Metadata Footer */}
            <div className="px-4 py-2.5 border-t border-white/[0.07] bg-[#0d0d0f] flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-gray-400">
              {previewResult ? (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-gray-200">
                    {formatSecondsHms(previewResult.metadata.start)}
                    {previewResult.metadata.total > 0
                      ? ` / ${formatSecondsHms(previewResult.metadata.total)}`
                      : ""}
                  </span>
                  {previewResult.metadata.total > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{previewResult.metadata.percent.toFixed(1)}%</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>
                    {previewResult.width}×{previewResult.height}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {previewResult.metadata.source === "dummy" ? "Sample Chat" : "Archive"}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{previewResult.metadata.alpha ? "Raw Alpha" : "Opaque"}</span>
                  {previewResult.vodFrameDataUrl && effectiveIncludeVodFrame && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-emerald-400">
                        VOD Frame @ {formatSecondsHms(previewResult.vodFrameTimestampSec)}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{(previewResult.elapsedMs / 1000).toFixed(2)}s</span>
                </div>
              ) : (
                <span>
                  Canvas {draft.width}×{draft.height} · {String(draft.codec || "h264").toUpperCase()}{" "}
                  · {draft.framerate || 60} fps
                </span>
              )}

              {previewResult?.cliCommand && (
                <button
                  type="button"
                  onClick={() => setShowCliCommand((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-gray-400 hover:text-white transition-colors cursor-pointer"
                >
                  <Terminal className="w-3 h-3" />
                  <span>{showCliCommand ? "Hide CLI" : "Inspect CLI"}</span>
                </button>
              )}
            </div>

            {showCliCommand && previewResult?.cliCommand && (
              <div className="px-4 py-2.5 border-t border-white/[0.06] bg-[#08080a] text-[11px] font-mono text-gray-400 break-all">
                {previewResult.cliCommand}
              </div>
            )}
          </section>

          {/* Full 4-Tab Override Inspector */}
          <ChatRenderInspector
            draft={draft}
            globalDefaults={globalDefaults}
            detectedGameName={selectedArchive?.gameName}
            detectedIsHevc={selectedArchive?.isHevc}
            autoSyncOffsetSec={selectedArchive?.effectiveSyncOffsetSec}
            syncOffsetOverride={syncOffsetOverride}
            trimStartText={trimStartText}
            trimEndText={trimEndText}
            customOutputName={customOutputName}
            isBatchMultiFile={isBatchMultiFile}
            useSampleChat={useSampleChat}
            isSavingDefaults={isSavingDefaults}
            isSavingGameProfile={isSavingGameProfile}
            onUpdateDraft={handleUpdateDraft}
            onChangeSyncOffsetOverride={setSyncOffsetOverride}
            onChangeTrimStartText={setTrimStartText}
            onChangeTrimEndText={setTrimEndText}
            onChangeCustomOutputName={setCustomOutputName}
            onResetToDefaults={handleResetToDefaults}
            onSaveToGlobalDefaults={handleSaveToGlobalDefaults}
            onSaveGameProfile={handleSaveGameProfile}
          />
        </div>
      </div>

      {/* Live Processing Queue */}
      <TaskQueuePanel
        activeTasks={status?.activeTasks || []}
        processingQueuePaused={Boolean(status?.processingQueuePaused)}
        queuedHeavyJobsCount={status?.queuedHeavyJobsCount || 0}
        pendingTaskActions={pendingTaskActions}
        isDismissingCompleted={isDismissingCompleted}
        isTogglingQueuePause={isTogglingQueuePause}
        onToggleQueuePause={onToggleQueuePause}
        onPauseTask={onPauseTask}
        onResumeTask={onResumeTask}
        onTaskAction={onTaskAction}
        onConfirmCancelRender={onConfirmCancelRender}
        onDismissCompleted={onDismissCompletedTasks}
      />
    </motion.div>
  );
};
