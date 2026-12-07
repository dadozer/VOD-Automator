import React, { useCallback, useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Copy,
  Eye,
  Film,
  Folder,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Sliders,
  Trash2,
} from "lucide-react";
import { vodApi } from "../api/client";
import { TaskQueuePanel } from "./TaskQueuePanel";
import { cleanChannel, formatBytes } from "../utils/formatters";
import type {
  ActiveTask,
  CompositorAnchor,
  CompositorEncoder,
  CompositorEncoderProbeResult,
  CompositorLayoutSettings,
  CompositorLookaheadLevel,
  CompositorMediaMetadata,
  CompositorMediaPair,
  CompositorMultipassMode,
  CompositorPreviewResponse,
  CompositorRateControl,
  CompositorResolutionMode,
  CompositorSplitEncodeMode,
  Config,
  Status,
} from "../types";

interface CompositorViewProps {
  config: Config | null;
  status: Status | null;
  initialFolderFilter?: string | null;
  pendingTaskActions: Record<string, string>;
  isDismissingCompleted: boolean;
  isTogglingQueuePause: boolean;
  onClearInitialFolderFilter: () => void;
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

const DEFAULT_LAYOUT: CompositorLayoutSettings = {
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

const ANCHOR_GRID: { id: CompositorAnchor; label: string }[] = [
  { id: "top-left", label: "Top Left" },
  { id: "top-right", label: "Top Right" },
  { id: "center-left", label: "Mid Left" },
  { id: "center-right", label: "Mid Right" },
  { id: "bottom-left", label: "Bot Left" },
  { id: "bottom-right", label: "Bot Right" },
];

function normalizeGameSlugClient(name: string): string {
  return (name || "")
    .trim()
    .replace(/\s+Part\s+\d+$/i, "")
    .replace(/\s*\(Part\s+\d+[^)]*\)$/i, "")
    .replace(/[^a-z0-9]/gi, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

function formatSecToHms(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00:00";
  const whole = Math.floor(sec);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function parseHmsToSec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = parseFloat(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = trimmed.split(":").map((p) => parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function sanitizeFilenameClient(raw: string): string {
  return (raw || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim()
    .slice(0, 180);
}

function extractSegmentNumberClient(baseName: string): number {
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

function formatStreamDateMmddClient(streamDate?: string): string {
  const m = (streamDate || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[2]}${m[3]}`;
  const now = new Date();
  return `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

function buildDefaultExportFilenameClient(
  pair: CompositorMediaPair | null,
  savedBroadcasterDisplayName?: string
): string {
  if (!pair) return "";
  if (pair.defaultExportName?.trim()) {
    return sanitizeFilenameClient(pair.defaultExportName);
  }
  const broadcaster =
    savedBroadcasterDisplayName?.trim() ||
    pair.streamerDisplayName?.trim() ||
    pair.channelLogin?.trim() ||
    "Streamer";
  const mmdd = formatStreamDateMmddClient(pair.streamDate);
  const segNum = pair.segmentNumber ?? extractSegmentNumberClient(pair.baseName);
  const game = pair.gameName?.trim() || "Gameplay";
  return sanitizeFilenameClient(`${broadcaster} - ${mmdd}-${segNum} - ${game}`);
}

function buildYoutubeTitleFromTemplate(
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

function buildDescriptionFromTemplate(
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

export const CompositorView: React.FC<CompositorViewProps> = ({
  config,
  status,
  initialFolderFilter,
  pendingTaskActions,
  isDismissingCompleted,
  isTogglingQueuePause,
  onClearInitialFolderFilter,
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
  const compCfg = config?.compositor;

  const [folderFilter, setFolderFilter] = useState<string>(initialFolderFilter || "");
  const [exportPath, setExportPath] = useState<string>(compCfg?.exportPath || "exports");
  const [pairs, setPairs] = useState<CompositorMediaPair[]>([]);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [selectedPairId, setSelectedPairId] = useState<string | null>(null);

  const [encoderProbe, setEncoderProbe] = useState<CompositorEncoderProbeResult | null>(null);

  // Selected media probe metadata
  const [videoMeta, setVideoMeta] = useState<CompositorMediaMetadata | null>(null);
  const [chatMeta, setChatMeta] = useState<CompositorMediaMetadata | null>(null);
  const [isProbingMedia, setIsProbingMedia] = useState<boolean>(false);

  // Layout & profile state
  const [layout, setLayout] = useState<CompositorLayoutSettings>(
    compCfg?.defaultLayout || DEFAULT_LAYOUT
  );
  const [matchedProfileName, setMatchedProfileName] = useState<string | null>(null);
  const [isSavingProfile, setIsSavingProfile] = useState<boolean>(false);

  // Preview stage state
  const [previewTimestampInput, setPreviewTimestampInput] = useState<string>("00:00:30");
  const [previewResult, setPreviewResult] = useState<CompositorPreviewResponse | null>(null);
  const [isRenderingPreview, setIsRenderingPreview] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [showPreviewFfmpegCmd, setShowPreviewFfmpegCmd] = useState<boolean>(false);

  // Trim state
  const [trimStartInput, setTrimStartInput] = useState<string>("");
  const [trimEndInput, setTrimEndInput] = useState<string>("");

  // Encode override state
  const [showEncodeOverrides, setShowEncodeOverrides] = useState<boolean>(false);
  const [encoder, setEncoder] = useState<CompositorEncoder>(compCfg?.encoder || "hevc_nvenc");
  const [resolutionMode, setResolutionMode] = useState<CompositorResolutionMode>(
    compCfg?.resolutionMode || "match_source"
  );
  const [rateControl, setRateControl] = useState<CompositorRateControl>(
    compCfg?.rateControl || "vbr"
  );
  const [bitrateMbps, setBitrateMbps] = useState<number>(compCfg?.bitrateMbps || 20);
  const [maxBitrateMbps, setMaxBitrateMbps] = useState<number>(compCfg?.maxBitrateMbps || 28);
  const [cqLevel, setCqLevel] = useState<number>(compCfg?.cqLevel || 16);
  const [preset, setPreset] = useState<string>(compCfg?.preset || "p6");
  const [useHwDecode, setUseHwDecode] = useState<boolean>(compCfg?.useHwDecode !== false);
  const [useSplitFrameEncode, setUseSplitFrameEncode] = useState<boolean>(
    compCfg?.useSplitFrameEncode !== false
  );
  const [splitEncodeMode, setSplitEncodeMode] = useState<CompositorSplitEncodeMode>(
    compCfg?.splitEncodeMode || "3"
  );
  const [nvencMultipass, setNvencMultipass] = useState<CompositorMultipassMode>(
    compCfg?.nvencMultipass || "fullres"
  );
  const [nvenc10Bit, setNvenc10Bit] = useState<boolean>(compCfg?.nvenc10Bit !== false);
  const [nvencLookahead, setNvencLookahead] = useState<number>(compCfg?.nvencLookahead ?? 32);
  const [nvencLookaheadLevel, setNvencLookaheadLevel] = useState<CompositorLookaheadLevel>(
    compCfg?.nvencLookaheadLevel || "2"
  );
  const [nvencAqStrength, setNvencAqStrength] = useState<number>(compCfg?.nvencAqStrength ?? 10);
  const [nvencBFrames, setNvencBFrames] = useState<number>(compCfg?.nvencBFrames ?? 2);
  const [nvencMaxQp, setNvencMaxQp] = useState<number>(compCfg?.nvencMaxQp ?? 20);
  const [fastStart, setFastStart] = useState<boolean>(compCfg?.fastStart !== false);
  const [deleteInputsAfterComposite, setDeleteInputsAfterComposite] = useState<boolean>(
    Boolean(compCfg?.autoDeleteInputs)
  );

  // YouTube title & metadata sidecar state
  const [youtubeMetadataEnabled, setYoutubeMetadataEnabled] = useState<boolean>(
    compCfg?.enableYoutubeMetadata !== false
  );
  const [customTitle, setCustomTitle] = useState<string>("");
  const [streamerName, setStreamerName] = useState<string>("");
  const [streamNumber, setStreamNumber] = useState<string>("1");
  const [gameLabel, setGameLabel] = useState<string>("");
  const [gameStreamNumber, setGameStreamNumber] = useState<string>("1");
  const [customOutputFilename, setCustomOutputFilename] = useState<string>("");
  const [isFilenameManuallyEdited, setIsFilenameManuallyEdited] = useState<boolean>(false);
  const [writeSidecar, setWriteSidecar] = useState<boolean>(
    compCfg?.writeMetadataSidecar !== false
  );
  const [incrementCounters, setIncrementCounters] = useState<boolean>(true);
  const [descriptionText, setDescriptionText] = useState<string>("");
  const [isDescriptionManuallyEdited, setIsDescriptionManuallyEdited] = useState<boolean>(false);
  const [tagsText, setTagsText] = useState<string>(compCfg?.defaultTags || "");
  const [showDescriptionEditor, setShowDescriptionEditor] = useState<boolean>(false);
  const [copiedField, setCopiedField] = useState<"title" | "desc" | "ffmpeg" | null>(null);

  const [isQueueing, setIsQueueing] = useState<boolean>(false);

  const selectedPair = useMemo(
    () => pairs.find((p) => p.id === selectedPairId) || null,
    [pairs, selectedPairId]
  );

  // Sync defaults from server config on load
  useEffect(() => {
    if (!compCfg) return;
    setEncoder(compCfg.encoder);
    setResolutionMode(compCfg.resolutionMode);
    setRateControl(compCfg.rateControl);
    setBitrateMbps(compCfg.bitrateMbps);
    setMaxBitrateMbps(compCfg.maxBitrateMbps);
    setCqLevel(compCfg.cqLevel);
    setPreset(compCfg.preset);
    setUseHwDecode(compCfg.useHwDecode);
    setUseSplitFrameEncode(compCfg.useSplitFrameEncode);
    setSplitEncodeMode(compCfg.splitEncodeMode || "3");
    setNvencMultipass(compCfg.nvencMultipass || "fullres");
    setNvenc10Bit(compCfg.nvenc10Bit !== false);
    setNvencLookahead(compCfg.nvencLookahead ?? 32);
    setNvencLookaheadLevel(compCfg.nvencLookaheadLevel || "2");
    setNvencAqStrength(compCfg.nvencAqStrength ?? 10);
    setNvencBFrames(compCfg.nvencBFrames ?? 2);
    setNvencMaxQp(compCfg.nvencMaxQp ?? 20);
    setFastStart(compCfg.fastStart !== false);
    setDeleteInputsAfterComposite(Boolean(compCfg.autoDeleteInputs));
    setYoutubeMetadataEnabled(compCfg.enableYoutubeMetadata !== false);
    setWriteSidecar(compCfg.writeMetadataSidecar);
    if (!tagsText && compCfg.defaultTags) {
      setTagsText(compCfg.defaultTags);
    }
  }, [compCfg]);

  // Safety guard: entering a trim range automatically unchecks auto-delete inputs
  // so partial clip exports don't accidentally delete the full source video.
  useEffect(() => {
    if (trimStartInput.trim() || trimEndInput.trim()) {
      setDeleteInputsAfterComposite(false);
    }
  }, [trimStartInput, trimEndInput]);

  // Probe available GPU encoders once
  useEffect(() => {
    vodApi
      .probeCompositorEncoders(false)
      .then((res) => setEncoderProbe(res))
      .catch(() => {});
  }, []);

  const loadPairs = useCallback(
    async (customFolder?: string) => {
      setIsScanning(true);
      setScanError(null);
      try {
        const res = await vodApi.scanCompositorPairs(customFolder?.trim() || undefined);
        setExportPath(res.exportPath);
        setPairs(res.pairs);
        setSelectedPairId((prev) => {
          if (prev && res.pairs.some((p) => p.id === prev)) return prev;
          return res.pairs[0]?.id || null;
        });
      } catch (err: any) {
        setScanError(err?.message || "Failed to scan recordings for rendered pairs.");
        setPairs([]);
        setSelectedPairId(null);
      } finally {
        setIsScanning(false);
      }
    },
    []
  );

  useEffect(() => {
    const targetFolder = initialFolderFilter || "";
    setFolderFilter(targetFolder);
    loadPairs(targetFolder || undefined);
  }, [initialFolderFilter, loadPairs]);

  // Resolve matching per-game layout profile & counters whenever selectedPair changes
  useEffect(() => {
    if (!selectedPair) {
      setVideoMeta(null);
      setChatMeta(null);
      setPreviewResult(null);
      setPreviewError(null);
      return;
    }

    // 1. Resolve per-game compositor profile
    const profiles = compCfg?.gameProfiles || [];
    const targetSlug = normalizeGameSlugClient(selectedPair.gameName);
    const matched =
      profiles.find(
        (p) => p.gameName.trim().toLowerCase() === selectedPair.gameName.trim().toLowerCase()
      ) || profiles.find((p) => normalizeGameSlugClient(p.gameName) === targetSlug);

    if (matched) {
      const { gameName: matchedName, ...matchedLayout } = matched;
      setLayout({ ...DEFAULT_LAYOUT, ...matchedLayout });
      setMatchedProfileName(matchedName);
    } else {
      setLayout({ ...(compCfg?.defaultLayout || DEFAULT_LAYOUT) });
      setMatchedProfileName(null);
    }

    // 2. Populate YouTube metadata counters for channel + game
    const chanKey = cleanChannel(selectedPair.channelLogin);
    const chanCounter = chanKey ? compCfg?.channelCounters?.[chanKey] : undefined;
    const gameCounter = targetSlug ? chanCounter?.games?.[targetSlug] : undefined;

    const resolvedStreamer =
      chanCounter?.displayName ||
      selectedPair.streamerDisplayName ||
      selectedPair.channelLogin ||
      "Streamer";
    const resolvedGameLabel = gameCounter?.displayName || selectedPair.gameName;
    const defaultCustom = selectedPair.broadcastTitles[0] || "";

    const sameBroadcastFolder =
      Boolean(chanCounter?.lastBroadcastFolder) &&
      chanCounter?.lastBroadcastFolder === selectedPair.folderName;
    const baseStreamNum = sameBroadcastFolder
      ? chanCounter?.lastBroadcastStreamNumber ?? chanCounter?.nextStreamNumber ?? 1
      : chanCounter?.nextStreamNumber ?? 1;
    const segCount = Math.max(
      selectedPair.segmentCountInFolder ?? 1,
      selectedPair.segmentNumber ?? 1
    );
    const resolvedStreamNumStr =
      segCount > 1 ? `${baseStreamNum}.${selectedPair.segmentNumber}` : String(baseStreamNum);

    setCustomTitle(defaultCustom);
    setStreamerName(resolvedStreamer);
    setStreamNumber(resolvedStreamNumStr);
    setGameLabel(resolvedGameLabel);
    setGameStreamNumber(String(gameCounter?.nextStreamNumber ?? 1));
    setDeleteInputsAfterComposite(Boolean(compCfg?.autoDeleteInputs));
    setIsFilenameManuallyEdited(false);
    setIsDescriptionManuallyEdited(false);
    setTagsText(compCfg?.defaultTags || "twitch, vod, full stream, chat replay");
    setTrimStartInput("");
    setTrimEndInput("");
    setPreviewResult(null);
    setPreviewError(null);

    // 3. Probe media dimensions/duration/codecs
    let cancelled = false;
    setIsProbingMedia(true);
    vodApi
      .probeCompositorMedia({
        videoPath: selectedPair.videoPath,
        chatPath: selectedPair.chatPath,
      })
      .then((res) => {
        if (cancelled) return;
        setVideoMeta(res.video);
        setChatMeta(res.chat);
        const suggestedPreviewSec =
          res.video.durationSec > 60
            ? Math.min(180, Math.round(res.video.durationSec * 0.15))
            : Math.round((res.video.durationSec || 10) * 0.3);
        setPreviewTimestampInput(formatSecToHms(suggestedPreviewSec));
      })
      .catch(() => {
        if (!cancelled) {
          setVideoMeta(null);
          setChatMeta(null);
        }
      })
      .finally(() => {
        if (!cancelled) setIsProbingMedia(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedPair, compCfg]);

  // Assembled YouTube title & description
  const assembledYoutubeTitle = useMemo(() => {
    return buildYoutubeTitleFromTemplate(
      compCfg?.titleTemplate ||
        "{CustomTitle} - {Streamer} Stream {StreamNumber} ({GameLabel} Stream {GameStreamNumber})",
      {
        customTitle,
        streamer: streamerName,
        streamNumber,
        gameLabel,
        gameStreamNumber,
        date: selectedPair?.streamDate || "",
      }
    );
  }, [
    compCfg?.titleTemplate,
    customTitle,
    streamerName,
    streamNumber,
    gameLabel,
    gameStreamNumber,
    selectedPair?.streamDate,
  ]);

  const defaultExportFilename = useMemo(() => {
    if (!selectedPair) return "";
    const chanKey = cleanChannel(selectedPair.channelLogin);
    const savedDisplayName = chanKey ? compCfg?.channelCounters?.[chanKey]?.displayName : undefined;
    return buildDefaultExportFilenameClient(selectedPair, savedDisplayName);
  }, [selectedPair, compCfg?.channelCounters]);

  useEffect(() => {
    if (!isFilenameManuallyEdited) {
      setCustomOutputFilename(defaultExportFilename);
    }
  }, [defaultExportFilename, isFilenameManuallyEdited]);

  useEffect(() => {
    if (!selectedPair || isDescriptionManuallyEdited) return;
    setDescriptionText(
      buildDescriptionFromTemplate(compCfg?.descriptionTemplate || "", {
        youtubeTitle: assembledYoutubeTitle,
        streamer: streamerName,
        channel: selectedPair.channelLogin || streamerName.toLowerCase().replace(/\s+/g, ""),
        game: gameLabel || selectedPair.gameName,
        date: selectedPair.streamDate || "",
        vodId: selectedPair.vodId,
        broadcastTitles: selectedPair.broadcastTitles,
        chaptersText: selectedPair.chaptersText,
      })
    );
  }, [
    selectedPair,
    assembledYoutubeTitle,
    streamerName,
    gameLabel,
    compCfg?.descriptionTemplate,
    isDescriptionManuallyEdited,
  ]);

  const handleGeneratePreview = async (overrideTimestampSec?: number) => {
    if (!selectedPair || isRenderingPreview) return;
    const parsedTs =
      overrideTimestampSec !== undefined
        ? overrideTimestampSec
        : parseHmsToSec(previewTimestampInput) ?? 30;
    if (overrideTimestampSec !== undefined) {
      setPreviewTimestampInput(formatSecToHms(overrideTimestampSec));
    }
    setIsRenderingPreview(true);
    setPreviewError(null);
    try {
      const res = await vodApi.previewCompositeFrame({
        videoPath: selectedPair.videoPath,
        chatPath: selectedPair.chatPath,
        maskPath: selectedPair.maskPath,
        timestampSec: parsedTs,
        resolutionMode,
        layout,
      });
      setPreviewResult(res);
    } catch (err: any) {
      setPreviewError(err?.message || "Failed to generate preview frame.");
    } finally {
      setIsRenderingPreview(false);
    }
  };

  const handleSaveGameProfile = async (remove = false) => {
    if (!selectedPair || isSavingProfile) return;
    const gameName = selectedPair.gameName.trim();
    if (!gameName) return;
    setIsSavingProfile(true);
    try {
      await vodApi.saveCompositorProfile({
        gameName,
        layout: remove ? undefined : layout,
        remove,
      });
      await onRefreshConfig();
      if (remove) {
        setMatchedProfileName(null);
        setLayout({ ...(compCfg?.defaultLayout || DEFAULT_LAYOUT) });
        onShowToast(`Removed custom compositor profile for "${gameName}".`, "info", "Game Profile");
      } else {
        setMatchedProfileName(gameName);
        onShowToast(`Saved compositor layout profile for "${gameName}".`, "success", "Game Profile");
      }
    } catch (err: any) {
      onShowToast(err?.message || "Failed to save compositor profile.", "error", "Game Profile");
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleOpenExportFolder = async () => {
    try {
      const res = await vodApi.openExportFolder();
      if (res?.success === false) {
        onShowToast(
          `Could not open Explorer (${res.error || "unavailable"}). Path: ${res.folderPath}`,
          "error",
          "Export Folder"
        );
      } else {
        onShowToast(`Opened export folder: ${res.folderPath}`, "info", "Export Folder");
      }
    } catch (err: any) {
      onShowToast(err?.message || "Failed to open export folder.", "error", "Export Folder");
    }
  };

  const handleCopyText = (field: "title" | "desc" | "ffmpeg", text: string) => {
    if (!navigator.clipboard) return;
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedField(field);
        setTimeout(() => setCopiedField(null), 1800);
      })
      .catch(() => {});
  };

  const trimStartSec = parseHmsToSec(trimStartInput);
  const trimEndSec = parseHmsToSec(trimEndInput);
  const effectiveExportDurationSec = useMemo(() => {
    const total = videoMeta?.durationSec || 0;
    const start = trimStartSec && trimStartSec > 0 ? trimStartSec : 0;
    const end = trimEndSec && trimEndSec > start ? (total > 0 ? Math.min(trimEndSec, total) : trimEndSec) : total;
    return Math.max(0, end - start);
  }, [videoMeta?.durationSec, trimStartSec, trimEndSec]);

  const handleStartComposite = async () => {
    if (!selectedPair || isQueueing) return;
    if (trimStartSec !== null && trimEndSec !== null && trimEndSec <= trimStartSec) {
      onShowToast("Trim End Time must be greater than Trim Start Time.", "error", "Trim Validation");
      return;
    }

    setIsQueueing(true);
    try {
      const finalStem =
        sanitizeFilenameClient(customOutputFilename) ||
        defaultExportFilename ||
        selectedPair.baseName;

      const res = await vodApi.startCompositeJob({
        videoPath: selectedPair.videoPath,
        chatPath: selectedPair.chatPath,
        maskPath: selectedPair.maskPath,
        folderPath: selectedPair.folderPath,
        channelLogin: selectedPair.channelLogin,
        gameName: selectedPair.gameName,
        outputName: finalStem,
        trimStartSec: trimStartSec !== null && trimStartSec > 0 ? trimStartSec : null,
        trimEndSec: trimEndSec !== null && trimEndSec > 0 ? trimEndSec : null,
        resolutionMode,
        encoder,
        rateControl,
        bitrateMbps,
        maxBitrateMbps,
        cqLevel,
        preset,
        useHwDecode,
        useSplitFrameEncode,
        splitEncodeMode,
        nvencMultipass,
        nvenc10Bit,
        nvencLookahead,
        nvencLookaheadLevel,
        nvencAqStrength,
        nvencBFrames,
        nvencMaxQp,
        fastStart,
        deleteInputsAfterComposite,
        broadcastFolderName: selectedPair.folderName,
        layout,
        metadata: youtubeMetadataEnabled
          ? {
              customTitle,
              streamerName,
              streamNumber,
              gameLabel,
              gameStreamNumber,
              youtubeTitle: assembledYoutubeTitle,
              description: descriptionText,
              tags: tagsText,
              writeSidecar,
              incrementCounters,
              channelLogin: selectedPair.channelLogin,
              gameKey: normalizeGameSlugClient(selectedPair.gameName),
            }
          : undefined,
      });

      onShowToast(
        `Queued composite export: ${res.outputVideoPath.split(/[\\/]/).pop()}`,
        "success",
        "Compositor Queue"
      );
      await Promise.all([onRefreshStatus(), onRefreshConfig()]);
    } catch (err: any) {
      onShowToast(err?.message || "Failed to queue composite job.", "error", "Compositor");
    } finally {
      setIsQueueing(false);
    }
  };

  const compositorTasks = useMemo(
    () =>
      (status?.activeTasks || []).filter(
        (t) =>
          t.id.startsWith("composite_") ||
          Boolean(t.activeCompositeTaskId) ||
          Boolean(
            t.pipelineStages?.some(
              (s) => s.key === "composite" && s.status !== "pending" && s.status !== "skipped"
            )
          )
      ),
    [status?.activeTasks]
  );

  const outputResolutionLabel = useMemo(() => {
    if (resolutionMode === "force_1440p") return "2560×1440";
    if (resolutionMode === "force_1080p") return "1920×1080";
    if (videoMeta?.width && videoMeta?.height) return `${videoMeta.width}×${videoMeta.height}`;
    return "Match Source";
  }, [resolutionMode, videoMeta]);

  return (
    <motion.div
      key="compositor"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      className="space-y-6"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-3xl font-bold text-white tracking-tight">Video Compositor</h2>
          <p className="text-sm text-gray-400 mt-0.5">
            Combine gameplay recordings with rendered VP9 alpha or side-by-side chat using GPU acceleration and optional YouTube metadata sidecars.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleOpenExportFolder}
            className="flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <FolderOpen className="w-4 h-4 text-purple-400" />
            <span>Open Export Folder</span>
          </button>
          <button
            type="button"
            onClick={() => loadPairs(folderFilter || undefined)}
            disabled={isScanning}
            className="flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 text-purple-400 ${isScanning ? "animate-spin" : ""}`} />
            <span>Rescan</span>
          </button>
        </div>
      </div>

      {/* Active / Recent Compositor Queue */}
      {compositorTasks.length > 0 && (
        <TaskQueuePanel
          activeTasks={compositorTasks}
          pendingTaskActions={pendingTaskActions}
          isDismissingCompleted={isDismissingCompleted}
          processingQueuePaused={Boolean(status?.processingQueuePaused)}
          queuedHeavyJobsCount={status?.queuedHeavyJobsCount || 0}
          isTogglingQueuePause={isTogglingQueuePause}
          onToggleQueuePause={onToggleQueuePause}
          onPauseTask={onPauseTask}
          onResumeTask={onResumeTask}
          onTaskAction={onTaskAction}
          onConfirmCancelRender={onConfirmCancelRender}
          onDismissCompleted={onDismissCompletedTasks}
        />
      )}

      {/* Folder Filter Bar */}
      <div className="bg-[#111113] border border-white/10 rounded-xl p-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        <div className="flex-1 flex items-center gap-2.5 min-w-0">
          <Folder className="w-4 h-4 text-gray-400 shrink-0" />
          <input
            type="text"
            value={folderFilter}
            onChange={(e) => setFolderFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                loadPairs(folderFilter || undefined);
              }
            }}
            placeholder="All recording folders (or paste a specific session folder path to scan)..."
            className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 font-mono focus:outline-none focus:border-purple-500/60"
          />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => loadPairs(folderFilter || undefined)}
            disabled={isScanning}
            className="px-3.5 py-2 rounded-lg text-sm font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Scan Folder
          </button>
          {folderFilter && (
            <button
              type="button"
              onClick={() => {
                setFolderFilter("");
                onClearInitialFolderFilter();
                loadPairs(undefined);
              }}
              className="px-3 py-2 rounded-lg text-sm font-medium text-gray-400 hover:text-white bg-white/5 hover:bg-white/10 border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              Show All
            </button>
          )}
        </div>
      </div>

      {scanError && (
        <div className="bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3 text-sm text-red-300">
          {scanError}
        </div>
      )}

      {/* Main 2-Column Studio Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* LEFT COLUMN: Source Pairs + Per-Game Layout Profile */}
        <div className="xl:col-span-5 space-y-6">
          {/* Discovered Media Pairs */}
          <section className="bg-[#111113] border border-white/10 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Film className="w-4 h-4 text-purple-400 shrink-0" />
                <h3 className="text-sm font-bold text-white tracking-tight">
                  Ready Video + Chat Pairs
                </h3>
              </div>
              <span className="text-xs font-mono tabular-nums text-gray-400">
                {pairs.length} {pairs.length === 1 ? "pair" : "pairs"}
              </span>
            </div>

            {isScanning && pairs.length === 0 ? (
              <div className="p-6 text-center text-sm text-gray-400 flex items-center justify-center gap-2">
                <RefreshCw className="w-4 h-4 animate-spin text-purple-400" />
                <span>Scanning recordings...</span>
              </div>
            ) : pairs.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <Clapperboard className="w-8 h-8 text-gray-600 mx-auto" />
                <p className="text-sm font-semibold text-gray-300">
                  No rendered video + chat pairs found
                </p>
                <p className="text-xs text-gray-500 leading-relaxed max-w-xs mx-auto">
                  Render a chat file first (producing <span className="font-mono text-gray-400">rendered_*.webm</span> or <span className="font-mono text-gray-400">.mp4</span> beside its gameplay <span className="font-mono text-gray-400">.mp4</span>), then click Rescan.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-white/5 max-h-[320px] overflow-y-auto">
                {pairs.map((pair) => {
                  const isSelected = pair.id === selectedPairId;
                  return (
                    <button
                      key={pair.id}
                      type="button"
                      onClick={() => setSelectedPairId(pair.id)}
                      className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                        isSelected
                          ? "bg-purple-600/15 text-white"
                          : "hover:bg-white/[0.03] text-gray-300"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold truncate text-white">
                          {pair.gameName}
                        </span>
                        <span className="text-xs font-mono tabular-nums text-gray-400 shrink-0">
                          {formatBytes(pair.videoSizeBytes)}
                        </span>
                      </div>
                      <div className="text-xs text-gray-400 mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono tabular-nums">
                        {pair.channelLogin && <span>@{pair.channelLogin}</span>}
                        {pair.channelLogin && <span aria-hidden="true">·</span>}
                        <span>{pair.streamDate || "Unknown date"}</span>
                        <span aria-hidden="true">·</span>
                        <span className="uppercase">{pair.chatFormat}</span>
                        {pair.maskPath && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-emerald-400">Mask</span>
                          </>
                        )}
                        {pair.matchedProfile && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-purple-400">Profile saved</span>
                          </>
                        )}
                      </div>
                      <div className="text-[11px] text-gray-500 font-mono truncate mt-0.5">
                        {pair.videoFilename}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* Per-Game Layout & Placement Profile */}
          {selectedPair && (
            <section className="bg-[#111113] border border-white/10 rounded-xl p-4 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white tracking-tight">
                    Layout &amp; Per-Game Placement
                  </h3>
                  <p className="text-xs text-gray-400 mt-0.5">
                    {matchedProfileName
                      ? `Loaded profile: ${matchedProfileName}`
                      : `Using global default for ${selectedPair.gameName}`}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleSaveGameProfile(false)}
                    disabled={isSavingProfile}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/30 transition-colors cursor-pointer whitespace-nowrap"
                    title={`Save this placement & scale for ${selectedPair.gameName}`}
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>Save Profile</span>
                  </button>
                  {matchedProfileName && (
                    <button
                      type="button"
                      onClick={() => handleSaveGameProfile(true)}
                      disabled={isSavingProfile}
                      className="p-1.5 rounded-lg text-gray-400 hover:text-red-300 bg-white/5 hover:bg-red-500/10 border border-white/10 transition-colors cursor-pointer"
                      title="Delete saved profile for this game"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Mode Segmented Toggle */}
              <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#161618] rounded-lg border border-white/5">
                <button
                  type="button"
                  onClick={() => setLayout((prev) => ({ ...prev, layoutMode: "overlay" }))}
                  className={`py-2 px-3 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    layout.layoutMode === "overlay"
                      ? "bg-purple-600 text-white"
                      : "text-gray-400 hover:text-white"
                  }`}
                >
                  Transparent Overlay
                </button>
                <button
                  type="button"
                  onClick={() => setLayout((prev) => ({ ...prev, layoutMode: "side_by_side" }))}
                  className={`py-2 px-3 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    layout.layoutMode === "side_by_side"
                      ? "bg-purple-600 text-white"
                      : "text-gray-400 hover:text-white"
                  }`}
                >
                  Side-by-Side Canvas
                </button>
              </div>

              {layout.layoutMode === "overlay" ? (
                <div className="space-y-4">
                  {/* Anchor Position Grid */}
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-semibold text-gray-300">
                        Anchor Position
                      </label>
                      <button
                        type="button"
                        onClick={() => setLayout((prev) => ({ ...prev, anchor: "custom" }))}
                        className={`text-xs font-medium cursor-pointer transition-colors ${
                          layout.anchor === "custom"
                            ? "text-purple-400 underline"
                            : "text-gray-400 hover:text-white"
                        }`}
                      >
                        Custom X / Y
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {ANCHOR_GRID.map((pos) => (
                        <button
                          key={pos.id}
                          type="button"
                          onClick={() => setLayout((prev) => ({ ...prev, anchor: pos.id }))}
                          className={`py-1.5 px-2.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                            layout.anchor === pos.id
                              ? "bg-purple-600/20 border-purple-500/50 text-purple-200"
                              : "bg-[#161618] border-white/5 text-gray-400 hover:text-white hover:border-white/15"
                          }`}
                        >
                          {pos.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* X / Y Offsets */}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        {layout.anchor === "custom" ? "X Position (px)" : "Horizontal Margin (px)"}
                      </label>
                      <input
                        type="number"
                        value={layout.offsetX}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            offsetX: parseInt(e.target.value, 10) || 0,
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        {layout.anchor === "custom" ? "Y Position (px)" : "Vertical Margin (px)"}
                      </label>
                      <input
                        type="number"
                        value={layout.offsetY}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            offsetY: parseInt(e.target.value, 10) || 0,
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                  </div>

                  {/* Scale Mode & Height % */}
                  <div className="space-y-2.5">
                    <label className="block text-xs font-semibold text-gray-300">
                      Chat Scaling
                    </label>
                    <select
                      value={layout.scaleMode}
                      onChange={(e) =>
                        setLayout((prev) => ({
                          ...prev,
                          scaleMode: e.target.value as CompositorLayoutSettings["scaleMode"],
                        }))
                      }
                      className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500/60"
                    >
                      <option value="height_percent">% of Video Height (Recommended — auto-adapts 1080p/1440p)</option>
                      <option value="native">Native 1:1 Pixels (No scaling)</option>
                      <option value="scale_percent">Custom Scale % of Chat Resolution</option>
                    </select>

                    {layout.scaleMode === "height_percent" && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            {[60, 65, 70, 75, 80].map((pct) => (
                              <button
                                key={pct}
                                type="button"
                                onClick={() =>
                                  setLayout((prev) => ({ ...prev, heightPercent: pct }))
                                }
                                className={`px-2 py-1 rounded text-xs font-mono tabular-nums border cursor-pointer transition-colors ${
                                  Math.abs(layout.heightPercent - pct) < 0.5
                                    ? "bg-purple-600/25 border-purple-500/50 text-purple-200"
                                    : "bg-[#161618] border-white/10 text-gray-400 hover:text-white"
                                }`}
                              >
                                {pct}%
                              </button>
                            ))}
                          </div>
                          <input
                            type="number"
                            min={15}
                            max={100}
                            step={1}
                            value={layout.heightPercent}
                            onChange={(e) =>
                              setLayout((prev) => ({
                                ...prev,
                                heightPercent: parseFloat(e.target.value) || 65,
                              }))
                            }
                            className="w-20 bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1 text-sm text-white font-mono tabular-nums text-right focus:outline-none focus:border-purple-500/60"
                          />
                        </div>
                        <p className="text-[11px] text-gray-500 font-mono tabular-nums">
                          65% of 1440p = 936px · 70% of 1440p = 1008px (keeps 1:1 native when matched)
                        </p>
                      </div>
                    )}

                    {layout.scaleMode === "scale_percent" && (
                      <div className="flex items-center gap-3">
                        <input
                          type="range"
                          min={25}
                          max={200}
                          step={5}
                          value={layout.scalePercent}
                          onChange={(e) =>
                            setLayout((prev) => ({
                              ...prev,
                              scalePercent: parseFloat(e.target.value) || 100,
                            }))
                          }
                          className="flex-1 accent-purple-500"
                        />
                        <span className="text-xs font-mono tabular-nums text-gray-300 w-12 text-right">
                          {layout.scalePercent}%
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Opacity & Fine-Tune Chat Sync */}
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Overlay Opacity ({Math.round(layout.opacity * 100)}%)
                      </label>
                      <input
                        type="range"
                        min={0.1}
                        max={1}
                        step={0.05}
                        value={layout.opacity}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            opacity: parseFloat(e.target.value) || 1,
                          }))
                        }
                        className="w-full accent-purple-500 mt-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Fine-Tune Sync (sec)
                      </label>
                      <input
                        type="number"
                        step={0.1}
                        value={layout.chatSyncOffsetSec}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            chatSyncOffsetSec: parseFloat(e.target.value) || 0,
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-3.5">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Chat Placement
                      </label>
                      <select
                        value={layout.sideBySideChatSide}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            sideBySideChatSide: e.target.value === "left" ? "left" : "right",
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500/60"
                      >
                        <option value="right">Right Column</option>
                        <option value="left">Left Column</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Gameplay Framing
                      </label>
                      <select
                        value={layout.sideBySideGameFit}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            sideBySideGameFit: e.target.value === "fill" ? "fill" : "fit",
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500/60"
                      >
                        <option value="fit">Fit (Preserve full frame)</option>
                        <option value="fill">Fill (Center crop)</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Canvas Background
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          value={layout.sideBySideBgColor}
                          onChange={(e) =>
                            setLayout((prev) => ({ ...prev, sideBySideBgColor: e.target.value }))
                          }
                          className="w-9 h-9 rounded bg-transparent border border-white/10 cursor-pointer"
                        />
                        <input
                          type="text"
                          value={layout.sideBySideBgColor}
                          onChange={(e) =>
                            setLayout((prev) => ({ ...prev, sideBySideBgColor: e.target.value }))
                          }
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-sm text-white font-mono focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">
                        Fine-Tune Sync (sec)
                      </label>
                      <input
                        type="number"
                        step={0.1}
                        value={layout.chatSyncOffsetSec}
                        onChange={(e) =>
                          setLayout((prev) => ({
                            ...prev,
                            chatSyncOffsetSec: parseFloat(e.target.value) || 0,
                          }))
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>

        {/* RIGHT COLUMN: Live Preview Stage, Trimming, YouTube Title/Sidecar & Launch */}
        <div className="xl:col-span-7 space-y-6">
          {!selectedPair ? (
            <div className="bg-[#111113] border border-white/10 rounded-xl p-10 text-center text-gray-400 text-sm">
              Select a video + chat pair on the left to preview layout placement, trim start/end, and queue a GPU composite export.
            </div>
          ) : (
            <>
              {/* Real-Frame Visual Preview & Trim Panel */}
              <section className="bg-[#111113] border border-white/10 rounded-xl overflow-hidden">
                <div className="px-4 py-3 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-white tracking-tight">
                      Real-Frame Composite Preview
                    </h3>
                    <div className="text-xs text-gray-400 font-mono tabular-nums mt-0.5 flex flex-wrap items-center gap-x-1.5">
                      {isProbingMedia ? (
                        <span>Probing stream dimensions...</span>
                      ) : videoMeta ? (
                        <>
                          <span>
                            VOD {videoMeta.width}×{videoMeta.height} @ {Math.round(videoMeta.fps)}fps ({videoMeta.videoCodec.toUpperCase()})
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>Length {formatSecToHms(videoMeta.durationSec)}</span>
                          {chatMeta && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>
                                Chat {chatMeta.width}×{chatMeta.height} ({chatMeta.videoCodec.toUpperCase()})
                              </span>
                            </>
                          )}
                        </>
                      ) : (
                        <span>Select a timestamp and click Preview Frame</span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleGeneratePreview()}
                    disabled={isRenderingPreview}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    {isRenderingPreview ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                    <span>{isRenderingPreview ? "Rendering Frame..." : "Preview Frame"}</span>
                  </button>
                </div>

                {/* 16:9 Stage */}
                <div className="p-4 space-y-3">
                  <div className="relative aspect-video w-full rounded-lg overflow-hidden bg-black border border-white/10 flex items-center justify-center">
                    {previewResult ? (
                      <img
                        src={previewResult.imageDataUrl}
                        alt={`Composite preview at ${formatSecToHms(previewResult.timestampSec)}`}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <div className="text-center px-6 space-y-2">
                        <Eye className="w-8 h-8 text-gray-600 mx-auto" />
                        <p className="text-sm text-gray-300 font-medium">
                          Click <span className="text-white font-semibold">Preview Frame</span> to render an exact FFmpeg composite frame
                        </p>
                        <p className="text-xs text-gray-500">
                          Uses the exact VP9 alpha decoder, anchor coordinates, and scale math as the final GPU encode.
                        </p>
                      </div>
                    )}
                    {isRenderingPreview && (
                      <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
                        <div className="flex items-center gap-2 text-sm text-white font-medium">
                          <RefreshCw className="w-4 h-4 animate-spin text-purple-400" />
                          <span>Compositing preview frame...</span>
                        </div>
                      </div>
                    )}
                  </div>

                  {previewError && (
                    <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2 font-mono">
                      {previewError}
                    </div>
                  )}

                  {previewResult && (
                    <div className="space-y-2">
                      <div className="text-xs text-gray-400 font-mono tabular-nums flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span>Output {previewResult.outputWidth}×{previewResult.outputHeight}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            Chat {previewResult.chatRenderedWidth}×{previewResult.chatRenderedHeight}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            Pos ({previewResult.overlayX}, {previewResult.overlayY})
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {previewResult.usedVp9AlphaDecoder ? "libvpx-vp9 alpha active" : "standard decode"}
                          </span>
                        </div>
                        {previewResult.ffmpegCommand && (
                          <button
                            type="button"
                            onClick={() => setShowPreviewFfmpegCmd((v) => !v)}
                            className="inline-flex items-center gap-1 text-[11px] font-sans font-semibold text-purple-400 hover:text-purple-300 cursor-pointer shrink-0"
                          >
                            <span>{showPreviewFfmpegCmd ? "Hide FFmpeg Cmd" : "Show FFmpeg Cmd"}</span>
                            {showPreviewFfmpegCmd ? (
                              <ChevronUp className="w-3 h-3" />
                            ) : (
                              <ChevronDown className="w-3 h-3" />
                            )}
                          </button>
                        )}
                      </div>
                      {showPreviewFfmpegCmd && previewResult.ffmpegCommand && (
                        <div className="bg-[#0d0d10] border border-white/10 rounded-lg p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-gray-400">
                              Preview FFmpeg Command (Full encode commands also logged to System Log)
                            </span>
                            <button
                              type="button"
                              onClick={() => handleCopyText("ffmpeg", previewResult.ffmpegCommand || "")}
                              className="inline-flex items-center gap-1 text-[11px] text-gray-300 hover:text-white cursor-pointer"
                            >
                              {copiedField === "ffmpeg" ? (
                                <Check className="w-3 h-3 text-emerald-400" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                              <span>{copiedField === "ffmpeg" ? "Copied" : "Copy"}</span>
                            </button>
                          </div>
                          <pre className="text-[11px] text-gray-300 font-mono whitespace-pre-wrap break-all select-text leading-relaxed">
                            {previewResult.ffmpegCommand}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Scrubber Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-gray-400 font-medium">Preview At</span>
                      <input
                        type="text"
                        value={previewTimestampInput}
                        onChange={(e) => setPreviewTimestampInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleGeneratePreview();
                          }
                        }}
                        placeholder="00:05:00"
                        className="w-24 bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {[
                        { label: "0:15", sec: 15 },
                        {
                          label: "25%",
                          sec: Math.round((videoMeta?.durationSec || 600) * 0.25),
                        },
                        {
                          label: "50%",
                          sec: Math.round((videoMeta?.durationSec || 600) * 0.5),
                        },
                        {
                          label: "75%",
                          sec: Math.round((videoMeta?.durationSec || 600) * 0.75),
                        },
                      ].map((jump) => (
                        <button
                          key={jump.label}
                          type="button"
                          onClick={() => handleGeneratePreview(jump.sec)}
                          disabled={isRenderingPreview}
                          className="px-2.5 py-1 rounded-md text-xs font-mono tabular-nums bg-[#161618] hover:bg-white/10 text-gray-300 border border-white/10 transition-colors cursor-pointer"
                        >
                          {jump.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Frame-Locked Trimming */}
                  <div className="pt-3 border-t border-white/10 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-200">
                        <Scissors className="w-3.5 h-3.5 text-purple-400" />
                        <span>Optional Trim (Frame-Locked Video + Chat)</span>
                      </div>
                      <span className="text-xs font-mono tabular-nums text-gray-400">
                        Export Length: {formatSecToHms(effectiveExportDurationSec)}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={trimStartInput}
                          onChange={(e) => setTrimStartInput(e.target.value)}
                          placeholder="Start (e.g. 00:02:15)"
                          className="flex-1 bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white font-mono tabular-nums placeholder-gray-500 focus:outline-none focus:border-purple-500/60"
                        />
                        <button
                          type="button"
                          onClick={() => handleGeneratePreview(trimStartSec ?? 0)}
                          disabled={isRenderingPreview}
                          className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          Check In
                        </button>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={trimEndInput}
                          onChange={(e) => setTrimEndInput(e.target.value)}
                          placeholder={
                            videoMeta?.durationSec
                              ? `End (max ${formatSecToHms(videoMeta.durationSec)})`
                              : "End (e.g. 03:45:00)"
                          }
                          className="flex-1 bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white font-mono tabular-nums placeholder-gray-500 focus:outline-none focus:border-purple-500/60"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            handleGeneratePreview(
                              trimEndSec ?? Math.max(0, (videoMeta?.durationSec || 60) - 2)
                            )
                          }
                          disabled={isRenderingPreview}
                          className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          Check Out
                        </button>
                      </div>
                    </div>

                    {(trimStartInput || trimEndInput) && (
                      <button
                        type="button"
                        onClick={() => {
                          setTrimStartInput("");
                          setTrimEndInput("");
                        }}
                        className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-white cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Clear trim bounds</span>
                      </button>
                    )}
                  </div>
                </div>
              </section>

              {/* Export Naming & Optional YouTube Metadata Sidecar */}
              <section className="bg-[#111113] border border-white/10 rounded-xl p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-bold text-white tracking-tight">
                      {youtubeMetadataEnabled
                        ? "Export Filename & YouTube Metadata"
                        : "Export Filename"}
                    </h3>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {youtubeMetadataEnabled
                        ? "MP4 export uses [Broadcaster] - [MMDD]-[Segment] - [Game]. Stream title and counters populate the .youtube.txt sidecar."
                        : "MP4 export uses [Broadcaster] - [MMDD]-[Segment] - [Game]. YouTube metadata sidecar is disabled."}
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    {youtubeMetadataEnabled && (
                      <button
                        type="button"
                        onClick={() => handleCopyText("title", assembledYoutubeTitle)}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {copiedField === "title" ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedField === "title" ? "Copied" : "Copy Title"}</span>
                      </button>
                    )}
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                      <span className="text-xs font-medium text-gray-400">YouTube Metadata</span>
                      <span className="relative inline-flex items-center">
                        <input
                          type="checkbox"
                          checked={youtubeMetadataEnabled}
                          onChange={(e) => setYoutubeMetadataEnabled(e.target.checked)}
                          className="sr-only peer"
                        />
                        <div className="w-9 h-5 bg-white/10 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-purple-600" />
                      </span>
                    </label>
                  </div>
                </div>

                {/* Export Filename (Always Decoupled from YouTube Title) */}
                <div className="bg-[#161618] border border-white/5 rounded-lg p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-gray-400">
                    <span>Export Filename (saved to {exportPath})</span>
                    {isFilenameManuallyEdited && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsFilenameManuallyEdited(false);
                          setCustomOutputFilename(defaultExportFilename);
                        }}
                        className="text-purple-400 hover:underline cursor-pointer"
                      >
                        Reset to default
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={customOutputFilename}
                      onChange={(e) => {
                        setIsFilenameManuallyEdited(true);
                        setCustomOutputFilename(e.target.value);
                      }}
                      placeholder={defaultExportFilename || selectedPair.baseName}
                      className="flex-1 bg-[#111113] border border-white/10 rounded-md px-2.5 py-1.5 text-xs text-gray-200 font-mono focus:outline-none focus:border-purple-500/60"
                    />
                    <span className="text-xs font-mono text-gray-500">.mp4</span>
                  </div>
                </div>

                {youtubeMetadataEnabled && (
                  <div className="space-y-4 pt-3 border-t border-white/10">
                    {/* Custom Title + Broadcast Titles.txt suggestions */}
                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium text-gray-400">
                        Stream Title (for .youtube.txt)
                      </label>
                      <input
                        type="text"
                        value={customTitle}
                        onChange={(e) => setCustomTitle(e.target.value)}
                        placeholder="e.g. In The Hyrule Shadows"
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-purple-500/60"
                      />
                      {selectedPair.broadcastTitles.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          <span className="text-[11px] text-gray-500">From Broadcast Titles:</span>
                          {selectedPair.broadcastTitles.slice(0, 4).map((t, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setCustomTitle(t)}
                              className="text-[11px] text-purple-300 hover:text-white bg-purple-500/10 hover:bg-purple-500/20 border border-purple-500/20 rounded px-2 py-0.5 truncate max-w-[260px] cursor-pointer"
                              title={t}
                            >
                              {t}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Streamer / Stream # / Game Label / Game Stream # */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="sm:col-span-1">
                        <label className="block text-xs font-medium text-gray-400 mb-1">Streamer</label>
                        <input
                          type="text"
                          value={streamerName}
                          onChange={(e) => setStreamerName(e.target.value)}
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-sm text-white focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                      <div className="sm:col-span-1">
                        <label className="block text-xs font-medium text-gray-400 mb-1">Stream #</label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={streamNumber}
                          onChange={(e) => setStreamNumber(e.target.value)}
                          placeholder="100 or 100.1"
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                      <div className="sm:col-span-1">
                        <label className="block text-xs font-medium text-gray-400 mb-1">Game Label</label>
                        <input
                          type="text"
                          value={gameLabel}
                          onChange={(e) => setGameLabel(e.target.value)}
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-sm text-white focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                      <div className="sm:col-span-1">
                        <label className="block text-xs font-medium text-gray-400 mb-1">Game #</label>
                        <input
                          type="number"
                          min={1}
                          value={gameStreamNumber}
                          onChange={(e) => setGameStreamNumber(e.target.value)}
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-sm text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                    </div>

                    {/* Assembled YouTube Title Preview (for .youtube.txt) */}
                    <div className="bg-[#161618] border border-white/5 rounded-lg p-3 space-y-1">
                      <div className="text-xs text-gray-400">
                        Assembled YouTube Title (written to .youtube.txt)
                      </div>
                      <div className="text-sm font-semibold text-white break-words">
                        {assembledYoutubeTitle}
                      </div>
                    </div>

                    {/* Options Row */}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-4">
                        <label className="inline-flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={writeSidecar}
                            onChange={(e) => setWriteSidecar(e.target.checked)}
                            className="rounded accent-purple-500"
                          />
                          <span>Write .youtube.txt sidecar</span>
                        </label>
                        <label className="inline-flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={incrementCounters}
                            onChange={(e) => setIncrementCounters(e.target.checked)}
                            className="rounded accent-purple-500"
                          />
                          <span>Increment Stream # &amp; Game # on queue</span>
                        </label>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowDescriptionEditor((v) => !v)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-purple-400 hover:text-purple-300 cursor-pointer"
                      >
                        <span>{showDescriptionEditor ? "Hide" : "Edit"} Description &amp; Tags</span>
                        {showDescriptionEditor ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>

                    {showDescriptionEditor && (
                      <div className="space-y-3 pt-2 border-t border-white/10">
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="text-xs font-medium text-gray-400">Description</label>
                            <button
                              type="button"
                              onClick={() => handleCopyText("desc", descriptionText)}
                              className="inline-flex items-center gap-1 text-xs text-gray-400 hover:text-white cursor-pointer"
                            >
                              {copiedField === "desc" ? (
                                <Check className="w-3 h-3 text-emerald-400" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                              <span>{copiedField === "desc" ? "Copied" : "Copy Description"}</span>
                            </button>
                          </div>
                          <textarea
                            rows={5}
                            value={descriptionText}
                            onChange={(e) => {
                              setIsDescriptionManuallyEdited(true);
                              setDescriptionText(e.target.value);
                            }}
                            className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-2 text-xs text-gray-200 font-mono focus:outline-none focus:border-purple-500/60"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-gray-400 mb-1">Tags</label>
                          <input
                            type="text"
                            value={tagsText}
                            onChange={(e) => setTagsText(e.target.value)}
                            className="w-full bg-[#161618] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-gray-200 font-mono focus:outline-none focus:border-purple-500/60"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Encode Summary & Queue Action Bar */}
              <section className="bg-[#111113] border border-white/10 rounded-xl p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <Sliders className="w-4 h-4 text-purple-400" />
                      <h3 className="text-sm font-bold text-white tracking-tight">
                        GPU Encode Pipeline
                      </h3>
                    </div>
                    <p className="text-xs text-gray-400 font-mono tabular-nums mt-1">
                      {encoder}
                      {nvenc10Bit &&
                      (encoder === "hevc_nvenc" || encoder === "av1_nvenc" || encoder === "libx265")
                        ? " 10-bit"
                        : ""}{" "}
                      · {outputResolutionLabel} ·{" "}
                      {rateControl === "cq" ? `CQ ${cqLevel}` : `${bitrateMbps}M VBR (max ${maxBitrateMbps}M)`}{" "}
                      · Preset {preset}
                      {encoder.endsWith("_nvenc")
                        ? ` · ${nvencMultipass} · LA ${nvencLookahead}${
                            nvencMaxQp > 0 ? ` · QMax ${nvencMaxQp}` : ""
                          }`
                        : ""}
                      {useSplitFrameEncode && (encoder === "hevc_nvenc" || encoder === "av1_nvenc")
                        ? ` · SFE ${splitEncodeMode === "3" ? "3-Strip" : splitEncodeMode === "2" ? "2-Strip" : splitEncodeMode === "forced" ? "Forced" : "Auto"}`
                        : ""}{" "}
                      · {fastStart ? "Faststart" : "No Faststart"} · Audio Copy
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowEncodeOverrides((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <span>{showEncodeOverrides ? "Hide Overrides" : "Per-Job Overrides"}</span>
                    {showEncodeOverrides ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>

                {showEncodeOverrides && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-3 border-t border-white/10">
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">Encoder</label>
                      <select
                        value={encoder}
                        onChange={(e) => setEncoder(e.target.value as CompositorEncoder)}
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                      >
                        {(encoderProbe?.encoders || [
                          { id: "hevc_nvenc", label: "NVIDIA NVENC HEVC", available: true },
                          { id: "av1_nvenc", label: "NVIDIA NVENC AV1", available: true },
                          { id: "h264_nvenc", label: "NVIDIA NVENC H.264", available: true },
                          { id: "libx265", label: "CPU HEVC (libx265)", available: true },
                          { id: "libx264", label: "CPU H.264 (libx264)", available: true },
                        ]).map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                            {opt.available === false ? " (Not detected)" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">Resolution</label>
                      <select
                        value={resolutionMode}
                        onChange={(e) =>
                          setResolutionMode(e.target.value as CompositorResolutionMode)
                        }
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                      >
                        <option value="match_source">Match Source VOD</option>
                        <option value="force_1440p">Force 2560×1440 (YouTube 1440p tier)</option>
                        <option value="force_1080p">Force 1920×1080</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">Rate Control</label>
                      <select
                        value={rateControl}
                        onChange={(e) => setRateControl(e.target.value as CompositorRateControl)}
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                      >
                        <option value="vbr">VBR Target Bitrate</option>
                        <option value="cq">Constant Quality (CQ / CRF)</option>
                      </select>
                    </div>
                    {rateControl === "vbr" ? (
                      <>
                        <div>
                          <label className="block text-xs font-medium text-gray-400 mb-1">
                            Target Bitrate (Mbps)
                          </label>
                          <input
                            type="number"
                            min={2}
                            max={120}
                            value={bitrateMbps}
                            onChange={(e) => setBitrateMbps(parseFloat(e.target.value) || 20)}
                            className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-gray-400 mb-1">
                            Max Bitrate (Mbps)
                          </label>
                          <input
                            type="number"
                            min={2}
                            max={200}
                            value={maxBitrateMbps}
                            onChange={(e) => setMaxBitrateMbps(parseFloat(e.target.value) || 28)}
                            className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                          />
                        </div>
                      </>
                    ) : (
                      <div>
                        <label className="block text-xs font-medium text-gray-400 mb-1">
                          CQ / CRF Level (lower = higher quality)
                        </label>
                        <input
                          type="number"
                          min={10}
                          max={42}
                          value={cqLevel}
                          onChange={(e) => setCqLevel(parseInt(e.target.value, 10) || 20)}
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                        />
                      </div>
                    )}
                    <div>
                      <label className="block text-xs font-medium text-gray-400 mb-1">Preset</label>
                      <select
                        value={preset}
                        onChange={(e) => setPreset(e.target.value)}
                        className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                      >
                        <option value="p4">p4 (Fast HQ)</option>
                        <option value="p5">p5 (Slow HQ)</option>
                        <option value="p6">p6 (Slower HQ — Recommended)</option>
                        <option value="p7">p7 (Max Quality)</option>
                        <option value="fast">fast (CPU / QSV)</option>
                        <option value="medium">medium (CPU / QSV)</option>
                      </select>
                    </div>
                    {(encoder === "hevc_nvenc" || encoder === "av1_nvenc") && (
                      <div>
                        <label className="block text-xs font-medium text-gray-400 mb-1">
                          Multi-NVENC Split-Frame
                        </label>
                        <select
                          value={useSplitFrameEncode ? splitEncodeMode : "off"}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v === "off") {
                              setUseSplitFrameEncode(false);
                            } else {
                              setUseSplitFrameEncode(true);
                              setSplitEncodeMode(v as CompositorSplitEncodeMode);
                            }
                          }}
                          className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                        >
                          <option value="3">3 Strips (RTX 5090 / 3× NVENC)</option>
                          <option value="2">2 Strips (2× NVENC)</option>
                          <option value="forced">Driver Forced (Auto strips)</option>
                          <option value="auto">Driver Auto (4K+ only)</option>
                          <option value="off">Disabled (Single NVENC)</option>
                        </select>
                      </div>
                    )}

                    {/* Advanced NVENC Fast-Motion Quality Controls */}
                    {encoder.endsWith("_nvenc") && (
                      <div className="sm:col-span-2 lg:col-span-3 pt-2.5 mt-1 border-t border-white/[0.08] space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-gray-200">
                            Advanced NVENC Motion Quality
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setRateControl("cq");
                              setCqLevel(14);
                              setPreset("p6");
                              setNvencMultipass("fullres");
                              setNvenc10Bit(true);
                              setNvencLookahead(32);
                              setNvencLookaheadLevel("2");
                              setNvencAqStrength(10);
                              setNvencBFrames(2);
                              setNvencMaxQp(20);
                              onShowToast(
                                "Applied High-Motion Sweet Spot overrides for this job.",
                                "info",
                                "Compositor"
                              );
                            }}
                            className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-200 border border-purple-500/35 transition-colors cursor-pointer"
                          >
                            Apply High-Motion Sweet Spot
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              Multipass (<code className="text-gray-500">-multipass</code>)
                            </label>
                            <select
                              value={nvencMultipass}
                              onChange={(e) =>
                                setNvencMultipass(e.target.value as CompositorMultipassMode)
                              }
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                            >
                              <option value="fullres">Full-Res 2-Pass (Recommended)</option>
                              <option value="qres">Quarter-Res 2-Pass</option>
                              <option value="disabled">Disabled (Single Pass)</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              Lookahead (<code className="text-gray-500">-rc-lookahead</code>)
                            </label>
                            <input
                              type="number"
                              min={0}
                              max={32}
                              value={nvencLookahead}
                              onChange={(e) => {
                                const parsed = parseInt(e.target.value, 10);
                                setNvencLookahead(Number.isFinite(parsed) ? parsed : 0);
                              }}
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                            />
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              Lookahead Level (<code className="text-gray-500">-lookahead_level</code>)
                            </label>
                            <select
                              value={nvencLookaheadLevel}
                              onChange={(e) =>
                                setNvencLookaheadLevel(e.target.value as CompositorLookaheadLevel)
                              }
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                            >
                              <option value="auto">Driver Auto</option>
                              <option value="0">Level 0 (Fastest)</option>
                              <option value="1">Level 1 (Balanced)</option>
                              <option value="2">Level 2 (Recommended)</option>
                              <option value="3">Level 3 (Max Accuracy)</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              AQ Strength (<code className="text-gray-500">-aq-strength</code>, 1–15)
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={15}
                              value={nvencAqStrength}
                              onChange={(e) => {
                                const parsed = parseInt(e.target.value, 10);
                                setNvencAqStrength(Number.isFinite(parsed) ? parsed : 10);
                              }}
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                            />
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              B-Frames (<code className="text-gray-500">-bf</code>)
                            </label>
                            <select
                              value={nvencBFrames}
                              onChange={(e) => setNvencBFrames(parseInt(e.target.value, 10))}
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white focus:outline-none focus:border-purple-500/60"
                            >
                              <option value={0}>0 (None)</option>
                              <option value={1}>1 B-frame</option>
                              <option value={2}>2 B-frames (Fast motion)</option>
                              <option value={3}>3 B-frames (Standard)</option>
                              <option value={4}>4 B-frames (Max)</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-gray-400 mb-1">
                              Max QP Cap (<code className="text-gray-500">-qmax</code>, 0 = off)
                            </label>
                            <input
                              type="number"
                              min={0}
                              max={42}
                              value={nvencMaxQp}
                              onChange={(e) => {
                                const parsed = parseInt(e.target.value, 10);
                                setNvencMaxQp(Number.isFinite(parsed) ? parsed : 0);
                              }}
                              className="w-full bg-[#161618] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-purple-500/60"
                            />
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="sm:col-span-2 lg:col-span-3 pt-1 space-y-2">
                      {(encoder === "hevc_nvenc" ||
                        encoder === "av1_nvenc" ||
                        encoder === "libx265") && (
                        <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={nvenc10Bit}
                            onChange={(e) => setNvenc10Bit(e.target.checked)}
                            className="rounded accent-purple-500"
                          />
                          <span>
                            10-bit Output (<code className="text-gray-400">main10 / p010le</code> — 4× internal precision in VRAM to reduce re-encoding blockiness &amp; banding; YouTube native)
                          </span>
                        </label>
                      )}
                      <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={fastStart}
                          onChange={(e) => setFastStart(e.target.checked)}
                          className="rounded accent-purple-500"
                        />
                        <span>
                          MP4 Faststart (<code className="text-gray-400">+faststart</code> — relocates index to front for mid-upload YouTube processing; disable to skip post-encode disk rewrite)
                        </span>
                      </label>
                      <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={deleteInputsAfterComposite}
                          onChange={(e) => setDeleteInputsAfterComposite(e.target.checked)}
                          className="rounded accent-amber-500"
                        />
                        <span>
                          Auto-delete source gameplay &amp; rendered chat videos after verified export{" "}
                          <span className="text-gray-500">(chat .json preserved; can also be toggled live in the task queue)</span>
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs text-gray-500">
                    {deleteInputsAfterComposite ? (
                      <>
                        Source video &amp; rendered chat in{" "}
                        <span className="font-mono text-amber-300">{selectedPair.folderName}</span>{" "}
                        will be deleted after verified output (chat <code className="text-gray-400">.json</code> preserved).
                      </>
                    ) : (
                      <>
                        Source files in <span className="font-mono text-gray-400">{selectedPair.folderName}</span> are preserved untouched. Full FFmpeg commands are logged in <span className="text-gray-400">System Log</span>.
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={handleStartComposite}
                    disabled={isQueueing}
                    className="flex items-center gap-2 px-5 py-2.5 rounded-lg text-sm font-bold bg-purple-600 hover:bg-purple-500 text-white shadow-md shadow-purple-900/30 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    {isQueueing ? (
                      <RefreshCw className="w-4 h-4 animate-spin" />
                    ) : (
                      <Play className="w-4 h-4 fill-current" />
                    )}
                    <span>{isQueueing ? "Queueing..." : "Queue Composite Export"}</span>
                  </button>
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </motion.div>
  );
};
