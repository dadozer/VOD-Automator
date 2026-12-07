import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  Sliders,
  X,
} from "lucide-react";
import { vodApi } from "../api/client";
import { cleanChannel, resolveClientGameProfile } from "../utils/formatters";
import type {
  ActiveTask,
  CaptureMode,
  Config,
  Status,
  VodArchiveType,
  VodCatalogItem,
  VodCatalogResponse,
  VodDownloadSliceInput,
} from "../types";

interface VodBrowserViewProps {
  config: Config | null;
  status: Status | null;
  pendingTaskActions: Record<string, string>;
  onOpenFolder: (folderPath?: string) => void;
  onOpenQuickGameProfile: (gameName: string) => void;
  onTaskAction: (taskId: string, action: string) => void;
  onConfirmCancelRender: (task: ActiveTask) => void;
  onRefreshStatus: () => Promise<void>;
  onShowToast: (
    text: string,
    type?: "success" | "info" | "error",
    title?: string
  ) => void;
}

type DownloadScope = "full" | "chapters" | "range";

function formatHms(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    s
  ).padStart(2, "0")}`;
}

function formatReadableDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function parseTimestampToSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Support 1h02m30s shorthand as well as HH:MM:SS / MM:SS / SS
  const hmsTextMatch = trimmed.match(
    /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/i
  );
  if (
    hmsTextMatch &&
    (hmsTextMatch[1] !== undefined ||
      hmsTextMatch[2] !== undefined ||
      hmsTextMatch[3] !== undefined)
  ) {
    const h = parseInt(hmsTextMatch[1] || "0", 10);
    const m = parseInt(hmsTextMatch[2] || "0", 10);
    const s = parseInt(hmsTextMatch[3] || "0", 10);
    return h * 3600 + m * 60 + s;
  }

  const parts = trimmed.split(":").map((p) => p.trim());
  if (parts.some((p) => !/^\d+$/.test(p))) return null;
  if (parts.length === 3) {
    const [h, m, s] = parts.map((n) => parseInt(n, 10));
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }
  if (parts.length === 2) {
    const [m, s] = parts.map((n) => parseInt(n, 10));
    if (s >= 60) return null;
    return m * 60 + s;
  }
  if (parts.length === 1) {
    return parseInt(parts[0], 10);
  }
  return null;
}

function formatBroadcastDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, {
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return iso;
  }
}

export const VodBrowserView: React.FC<VodBrowserViewProps> = ({
  config,
  status,
  pendingTaskActions,
  onOpenFolder,
  onOpenQuickGameProfile,
  onTaskAction,
  onConfirmCancelRender,
  onRefreshStatus,
  onShowToast,
}) => {
  // Quick-select monitored channels from config + active runtime monitor list
  const quickChannels = useMemo(() => {
    const combined = [
      ...(config?.channels || []),
      ...(status?.monitoredChannels || []),
    ]
      .map(cleanChannel)
      .filter(Boolean);
    return Array.from(new Set(combined));
  }, [config?.channels, status?.monitoredChannels]);

  const liveChannelSet = useMemo(() => {
    const set = new Set<string>();
    for (const s of status?.activeSessions || []) {
      const cleaned = cleanChannel(s.channel);
      if (cleaned) set.add(cleaned);
    }
    return set;
  }, [status?.activeSessions]);

  const [searchInput, setSearchInput] = useState<string>("");
  const [activeQuery, setActiveQuery] = useState<string>("");
  const [archiveType, setArchiveType] = useState<VodArchiveType>("ARCHIVE");
  const [catalog, setCatalog] = useState<VodCatalogResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [failedThumbnails, setFailedThumbnails] = useState<Record<string, boolean>>({});

  // Expanded VOD download configuration drawer state
  const [expandedVodId, setExpandedVodId] = useState<string | null>(null);
  const [scope, setScope] = useState<DownloadScope>("full");
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([]);
  const [applyChapterBuffer, setApplyChapterBuffer] = useState<boolean>(false);
  const [rangeStartInput, setRangeStartInput] = useState<string>("00:00:00");
  const [rangeEndInput, setRangeEndInput] = useState<string>("00:30:00");
  const [captureMode, setCaptureMode] = useState<CaptureMode>("both");
  const [autoRenderChat, setAutoRenderChat] = useState<boolean>(false);
  const [autoComposite, setAutoComposite] = useState<boolean>(false);
  const [submittingVodId, setSubmittingVodId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const hydratedChapterVodsRef = useRef<Set<string>>(new Set());

  const executeCatalogFetch = useCallback(
    async (queryToRun: string, targetType: VodArchiveType, cursor?: string) => {
      const trimmed = queryToRun.trim();
      if (!trimmed) return;

      if (!cursor) {
        if (abortRef.current) {
          abortRef.current.abort();
        }
        const controller = new AbortController();
        abortRef.current = controller;
        setIsLoading(true);
        setErrorMsg(null);

        try {
          const res = await vodApi.queryVodCatalog(
            {
              query: trimmed,
              type: targetType,
              limit: 12,
            },
            controller.signal
          );
          setCatalog(res);
          setActiveQuery(trimmed);
          setExpandedVodId((prev) =>
            res.items.length === 1
              ? res.items[0].vodId
              : res.items.some((item) => item.vodId === prev)
              ? prev
              : null
          );
          if (res.items.length === 1) {
            initializeDrawerForVod(res.items[0]);
          }
        } catch (err: any) {
          if (err?.name === "AbortError") return;
          setErrorMsg(err?.message || "Failed to fetch VODs.");
          setCatalog(null);
        } finally {
          if (abortRef.current === controller) {
            setIsLoading(false);
          }
        }
      } else {
        setIsLoadingMore(true);
        try {
          const res = await vodApi.queryVodCatalog({
            query: trimmed,
            type: targetType,
            limit: 12,
            after: cursor,
          });
          setCatalog((prev) =>
            prev
              ? {
                  ...res,
                  items: [
                    ...prev.items,
                    ...res.items.filter(
                      (nextItem) =>
                        !prev.items.some((existing) => existing.vodId === nextItem.vodId)
                    ),
                  ],
                }
              : res
          );
        } catch (err: any) {
          onShowToast(
            err?.message || "Failed to load additional VODs.",
            "error",
            "VOD Browser"
          );
        } finally {
          setIsLoadingMore(false);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onShowToast]
  );

  const initializeDrawerForVod = useCallback(
    (vod: VodCatalogItem) => {
      const chClean = cleanChannel(vod.channelLogin);
      const preferredCapture: CaptureMode =
        config?.channelCaptureModes?.[chClean] || "both";
      const preferredAutoRender =
        config?.channelAutoRender?.[chClean] ?? config?.autoRenderChat ?? false;
      const preferredAutoComposite =
        preferredCapture === "both" &&
        Boolean(preferredAutoRender) &&
        Boolean(config?.channelAutoComposite?.[chClean] ?? config?.compositor?.autoComposite ?? false);

      setScope("full");
      setSelectedChapterIds(vod.chapters.map((c) => c.id));
      setApplyChapterBuffer(false);
      setRangeStartInput("00:00:00");
      setRangeEndInput(formatHms(Math.min(vod.lengthSeconds, 1800) || vod.lengthSeconds));
      setCaptureMode(preferredCapture);
      setAutoRenderChat(Boolean(preferredAutoRender));
      setAutoComposite(preferredAutoComposite);
    },
    [config]
  );

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleSelectQuickChannel = (channel: string) => {
    setSearchInput(channel);
    executeCatalogFetch(channel, archiveType);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchInput.trim()) return;
    executeCatalogFetch(searchInput.trim(), archiveType);
  };

  const handleArchiveTypeChange = (nextType: VodArchiveType) => {
    setArchiveType(nextType);
    const targetQuery = activeQuery || searchInput.trim();
    if (targetQuery && catalog?.mode !== "single_vod") {
      executeCatalogFetch(targetQuery, nextType);
    }
  };

  const toggleExpandVod = (vod: VodCatalogItem) => {
    if (expandedVodId === vod.vodId) {
      setExpandedVodId(null);
      return;
    }
    setExpandedVodId(vod.vodId);
    initializeDrawerForVod(vod);

    // If inline chapter markers were omitted on a paginated page (e.g., Twitch moments sub-service error),
    // lazily hydrate chapters from the single-VOD endpoint when opening the configuration drawer.
    if (
      vod.chapters.length === 0 &&
      !hydratedChapterVodsRef.current.has(vod.vodId)
    ) {
      hydratedChapterVodsRef.current.add(vod.vodId);
      vodApi
        .getVodDetails(vod.vodId)
        .then((detailed) => {
          if (detailed.chapters.length > 0) {
            setCatalog((prev) =>
              prev
                ? {
                    ...prev,
                    items: prev.items.map((item) =>
                      item.vodId === detailed.vodId
                        ? { ...item, chapters: detailed.chapters }
                        : item
                    ),
                  }
                : prev
            );
            setSelectedChapterIds((prevIds) =>
              prevIds.length === 0
                ? detailed.chapters.map((c) => c.id)
                : prevIds
            );
          }
        })
        .catch(() => {
          // Non-fatal: single-game VODs simply stay in Full VOD / Custom Range mode
        });
    }
  };

  const toggleChapterSelection = (chapterId: string) => {
    setSelectedChapterIds((prev) =>
      prev.includes(chapterId)
        ? prev.filter((id) => id !== chapterId)
        : [...prev, chapterId]
    );
  };

  const handleStartVodDownload = async (vod: VodCatalogItem) => {
    if (submittingVodId) return;

    let slicesPayload: VodDownloadSliceInput[] | undefined;

    if (scope === "chapters") {
      const chosenChapters = vod.chapters.filter((c) =>
        selectedChapterIds.includes(c.id)
      );
      if (chosenChapters.length === 0) {
        onShowToast(
          "Select at least one game chapter to download.",
          "error",
          "VOD Browser"
        );
        return;
      }
      slicesPayload = chosenChapters.map((c) => {
        const resolved = resolveClientGameProfile(config, c.gameName);
        return {
          label: c.gameName,
          gameName: c.gameName,
          startOffsetSec: c.startOffsetSec,
          endOffsetSec: c.startOffsetSec + c.durationSec,
          renderWidth: resolved.width,
          renderHeight: resolved.height,
        };
      });
    } else if (scope === "range") {
      const startSec = parseTimestampToSeconds(rangeStartInput);
      const endSec = parseTimestampToSeconds(rangeEndInput);
      if (startSec === null || endSec === null) {
        onShowToast(
          "Enter valid start and end timestamps (HH:MM:SS or MM:SS).",
          "error",
          "VOD Browser"
        );
        return;
      }
      if (startSec < 0 || endSec <= startSec || endSec > vod.lengthSeconds) {
        onShowToast(
          `Range must be between 00:00:00 and ${formatHms(vod.lengthSeconds)}.`,
          "error",
          "VOD Browser"
        );
        return;
      }
      const resolved = resolveClientGameProfile(config, vod.primaryGame);
      slicesPayload = [
        {
          label: vod.primaryGame,
          gameName: vod.primaryGame,
          startOffsetSec: startSec,
          endOffsetSec: endSec,
          renderWidth: resolved.width,
          renderHeight: resolved.height,
        },
      ];
    }

    const primaryProfile = resolveClientGameProfile(config, vod.primaryGame);

    setSubmittingVodId(vod.vodId);
    try {
      const res = await vodApi.startVodDownload({
        vodId: vod.vodId,
        channelLogin: vod.channelLogin,
        scope,
        captureMode,
        autoRenderChat: captureMode !== "video_only" && autoRenderChat,
        autoComposite: captureMode === "both" && autoRenderChat && autoComposite,
        applyChapterBuffer: scope === "chapters" ? applyChapterBuffer : false,
        slices: slicesPayload,
        renderWidth: primaryProfile.width,
        renderHeight: primaryProfile.height,
      });

      onShowToast(
        `Queued ${
          res.sliceCount === 1 ? "VOD download" : `${res.sliceCount} VOD chapters`
        } for @${vod.channelLogin} (v${vod.vodId}).`,
        "success",
        "VOD Browser"
      );
      setExpandedVodId(null);
      await onRefreshStatus();
    } catch (err: any) {
      onShowToast(
        err?.message || "Failed to start VOD download.",
        "error",
        "VOD Browser"
      );
    } finally {
      setSubmittingVodId(null);
    }
  };

  // Relevant background tasks initiated from VOD Browser (downloads, stitches, and renders in _v<id> folders)
  const vodBrowserTasks = useMemo(() => {
    const allTasks = status?.activeTasks || [];
    return allTasks.filter(
      (t) =>
        t.id.startsWith("vod_browser_") ||
        (t.id.startsWith("stitch_vod_") && Boolean(t.folderPath?.match(/_v\d+$/i))) ||
        (t.id.startsWith("render_") && Boolean(t.folderPath?.match(/_v\d+$/i))) ||
        (t.id.startsWith("composite_") && Boolean(t.folderPath?.match(/_v\d+$/i)))
    );
  }, [status?.activeTasks]);

  const bufferMins = config?.gameSwitchBufferMins ?? 5;

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">
            VOD Browser
          </h2>
          <p className="text-sm text-gray-400 mt-0.5">
            Browse channel archives or paste a Twitch VOD link to capture source video, chat, and rendered overlays on demand.
          </p>
        </div>
        {catalog?.channelLogin && (
          <button
            type="button"
            onClick={() => executeCatalogFetch(activeQuery, archiveType)}
            disabled={isLoading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#161618] hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
            <span>Refresh List</span>
          </button>
        )}
      </div>

      {/* Search & Monitored Channel Quick-Select Surface */}
      <div className="bg-[#111111] border border-white/5 rounded-xl p-5 space-y-4">
        {quickChannels.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-gray-400 mr-1">
              Monitored Channels:
            </span>
            {quickChannels.map((ch) => {
              const isSelected =
                catalog?.mode === "channel" &&
                cleanChannel(catalog.channelLogin) === ch;
              const isLiveNow = liveChannelSet.has(ch);
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => handleSelectQuickChannel(ch)}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    isSelected
                      ? "bg-purple-600 text-white border border-purple-500"
                      : "bg-[#161618] text-gray-300 hover:text-white hover:bg-white/10 border border-white/10"
                  }`}
                >
                  <span>@{ch}</span>
                  {isLiveNow && (
                    <span className="text-[11px] font-normal text-emerald-300">
                      · Live
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <form
          onSubmit={handleSearchSubmit}
          className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5"
        >
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-gray-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Enter channel handle (e.g. northernlion) or Twitch VOD URL / ID..."
              className="w-full bg-[#161618] border border-white/10 focus:border-purple-500 rounded-lg pl-10 pr-9 py-2.5 text-sm text-white placeholder-gray-500 outline-none transition-colors"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput("")}
                title="Clear input"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 p-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={isLoading || !searchInput.trim()}
            className="px-5 py-2.5 rounded-lg text-sm font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 flex items-center justify-center gap-2"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Search className="w-4 h-4" />
            )}
            <span>Browse VODs</span>
          </button>
        </form>

        {/* Segmented Type Filter (when browsing a channel) */}
        {(!catalog || catalog.mode === "channel") && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-white/5">
            <div className="inline-flex items-center gap-1 p-1 bg-[#161618] rounded-lg border border-white/5">
              {(
                [
                  { id: "ARCHIVE", label: "Past Broadcasts" },
                  { id: "HIGHLIGHT", label: "Highlights" },
                  { id: "UPLOAD", label: "Uploads" },
                ] as { id: VodArchiveType; label: string }[]
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleArchiveTypeChange(tab.id)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    archiveType === tab.id
                      ? "bg-purple-600 text-white"
                      : "text-gray-400 hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {catalog && (
              <div className="text-xs text-gray-400 font-mono tabular-nums">
                @{catalog.channelLogin} · {catalog.items.length} loaded
                {catalog.isChannelLive ? " · Channel currently live" : ""}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Active VOD Browser Jobs Strip */}
      {vodBrowserTasks.length > 0 && (
        <div className="bg-[#111111] border border-white/5 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-300">
              Active & Recent VOD Browser Downloads ({vodBrowserTasks.length})
            </h3>
          </div>
          <div className="divide-y divide-white/5">
            {vodBrowserTasks.map((task) => {
              const isBusy = Boolean(pendingTaskActions[task.id]);
              return (
                <div
                  key={task.id}
                  className="py-2.5 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-semibold text-white">
                      {task.status === "running" && (
                        <Loader2 className="w-3.5 h-3.5 text-purple-400 animate-spin shrink-0" />
                      )}
                      <span className="truncate">{task.name}</span>
                      <span className="text-xs font-normal text-gray-400">
                        ·{" "}
                        {task.status === "running"
                          ? "In progress"
                          : task.status === "success"
                          ? "Completed"
                          : task.status}
                      </span>
                    </div>
                    <p className="text-xs text-gray-400 font-mono tabular-nums mt-0.5 truncate">
                      {task.progressText}
                    </p>
                  </div>

                  {task.actions && task.actions.length > 0 && (
                    <div className="flex items-center gap-2 shrink-0">
                      {task.actions.map((act) => {
                        const isCancelRender =
                          act.value === "cancel_render" ||
                          (act.value === "cancel" &&
                            (task.id.startsWith("render_") || Boolean(task.activeRenderTaskId)));
                        return (
                          <button
                            key={act.value}
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              if (isCancelRender) {
                                onConfirmCancelRender(task);
                              } else {
                                onTaskAction(task.id, act.value);
                              }
                            }}
                            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                              act.value === "render_chat"
                                ? "bg-purple-600 hover:bg-purple-500 text-white"
                                : act.value === "cancel" || act.value === "cancel_render"
                                ? "bg-red-500/10 hover:bg-red-500/20 text-red-300 border border-red-500/20"
                                : "bg-[#161618] hover:bg-white/10 text-gray-200 border border-white/10"
                            }`}
                          >
                            {act.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Error State */}
      {errorMsg && (
        <div className="bg-[#111111] border border-red-500/25 rounded-xl p-4 flex items-start gap-3 text-sm text-red-300">
          <AlertCircle className="w-4.5 h-4.5 text-red-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold text-red-200">Unable to load VODs</p>
            <p className="text-xs text-red-300/90 mt-0.5">{errorMsg}</p>
          </div>
        </div>
      )}

      {/* Skeleton Loading State */}
      {isLoading && (
        <div className="space-y-3">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="bg-[#111111] border border-white/5 rounded-xl p-4 flex flex-col sm:flex-row gap-4 animate-pulse"
            >
              <div className="w-full sm:w-52 aspect-video bg-white/5 rounded-lg shrink-0" />
              <div className="flex-1 space-y-2.5 py-1">
                <div className="h-4 bg-white/10 rounded w-3/4" />
                <div className="h-3 bg-white/5 rounded w-1/2" />
                <div className="h-3 bg-white/5 rounded w-1/3" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Initial Zero State */}
      {!isLoading && !errorMsg && !catalog && (
        <div className="bg-[#111111] border border-white/5 rounded-xl p-10 text-center space-y-3">
          <Film className="w-8 h-8 text-gray-500 mx-auto" />
          <div className="space-y-1 max-w-md mx-auto">
            <h3 className="text-base font-semibold text-white">
              Search a Twitch Channel or VOD Link
            </h3>
            <p className="text-xs text-gray-400 leading-relaxed">
              {quickChannels.length > 0
                ? "Select one of your monitored channels above or enter any Twitch handle or direct video URL to inspect available VODs."
                : "Enter any Twitch channel handle (e.g. northernlion) or paste a direct twitch.tv/videos/... URL above to browse VODs and chapters."}
            </p>
          </div>
        </div>
      )}

      {/* Empty Channel VOD List */}
      {!isLoading && !errorMsg && catalog && catalog.items.length === 0 && (
        <div className="bg-[#111111] border border-white/5 rounded-xl p-10 text-center space-y-2">
          <Film className="w-7 h-7 text-gray-500 mx-auto" />
          <h3 className="text-sm font-semibold text-white">
            No {archiveType === "HIGHLIGHT" ? "highlights" : archiveType === "UPLOAD" ? "uploads" : "past broadcasts"} found for @{catalog.channelLogin}
          </h3>
          <p className="text-xs text-gray-400 max-w-md mx-auto">
            This channel either has no published videos in this category or has VOD archiving disabled on Twitch.
          </p>
        </div>
      )}

      {/* Populated VOD Catalog */}
      {!isLoading && catalog && catalog.items.length > 0 && (
        <div className="space-y-3">
          {catalog.items.map((vod) => {
            const isExpanded = expandedVodId === vod.vodId;
            const thumbFailed = Boolean(failedThumbnails[vod.vodId]);
            const resolvedPrimaryProfile = resolveClientGameProfile(
              config,
              vod.primaryGame
            );
            const isSubmittingThis = submittingVodId === vod.vodId;

            // Validate custom timestamp range if scope === 'range'
            const parsedStartSec =
              isExpanded && scope === "range"
                ? parseTimestampToSeconds(rangeStartInput)
                : 0;
            const parsedEndSec =
              isExpanded && scope === "range"
                ? parseTimestampToSeconds(rangeEndInput)
                : vod.lengthSeconds;
            const rangeInvalid =
              isExpanded &&
              scope === "range" &&
              (parsedStartSec === null ||
                parsedEndSec === null ||
                parsedStartSec < 0 ||
                parsedEndSec <= parsedStartSec ||
                parsedEndSec > vod.lengthSeconds);

            const distinctChapterGames = Array.from(
              new Set(vod.chapters.map((c) => c.gameName).filter(Boolean))
            );

            return (
              <div
                key={vod.vodId}
                className={`bg-[#111111] rounded-xl border transition-colors ${
                  isExpanded
                    ? "border-purple-500/40"
                    : "border-white/5 hover:border-white/10"
                }`}
              >
                {/* Card Summary Row */}
                <div className="p-4 flex flex-col md:flex-row gap-4">
                  {/* 16:9 Thumbnail with Zero-Broken-Image Fallback */}
                  <div className="relative w-full md:w-56 aspect-video rounded-lg overflow-hidden bg-[#18181b] shrink-0">
                    {vod.thumbnailUrl && !thumbFailed ? (
                      <img
                        src={vod.thumbnailUrl}
                        alt={vod.title}
                        referrerPolicy="no-referrer"
                        loading="lazy"
                        onError={() =>
                          setFailedThumbnails((prev) => ({
                            ...prev,
                            [vod.vodId]: true,
                          }))
                        }
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#18181b] to-[#121215] text-gray-500 px-3 text-center">
                        <Film className="w-6 h-6 mb-1 text-gray-600" />
                        <span className="text-[11px] font-mono text-gray-400 truncate max-w-full">
                          v{vod.vodId}
                        </span>
                      </div>
                    )}
                    <div className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/85 via-black/40 to-transparent pointer-events-none" />
                    <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/80 text-white text-xs font-mono tabular-nums">
                      {formatHms(vod.lengthSeconds)}
                    </span>
                    {vod.isLiveInProgress && (
                      <span className="absolute top-2 left-2 px-2 py-0.5 rounded bg-amber-500/90 text-black text-[11px] font-bold">
                        {vod.isActivelyRecording ? "Recording Live" : "Live In Progress"}
                      </span>
                    )}
                  </div>

                  {/* Metadata & Actions */}
                  <div className="flex-1 min-w-0 flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="text-sm font-semibold text-purple-300 tabular-nums leading-tight">
                            {formatBroadcastDate(vod.createdAt)}
                          </div>
                          <h3 className="text-base font-semibold text-white leading-snug line-clamp-2">
                            {vod.title}
                          </h3>
                        </div>
                        <a
                          href={`https://www.twitch.tv/videos/${vod.vodId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="View VOD on Twitch"
                          className="text-gray-500 hover:text-gray-300 p-1 shrink-0 transition-colors"
                        >
                          <ExternalLink className="w-4 h-4" />
                        </a>
                      </div>

                      {/* Clean unboxed inline metadata with middle-dot separators */}
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-400">
                        <span className="text-gray-300">{vod.primaryGame}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {vod.viewCount.toLocaleString()} views
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums text-gray-500">
                          v{vod.vodId}
                        </span>
                      </div>

                      {/* Multi-game chapters summary line */}
                      {distinctChapterGames.length > 1 && (
                        <p className="text-xs text-gray-400 truncate">
                          <span className="text-gray-500">
                            {vod.chapters.length} chapters:
                          </span>{" "}
                          {distinctChapterGames.join(" · ")}
                        </p>
                      )}

                      {/* Status Notices (Live-in-progress / Subscriber restriction / Local Folder Match) */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5 text-xs">
                        {vod.localMatch.exists && (
                          <span className="text-emerald-400 font-medium">
                            Saved Locally ({vod.localMatch.mp4Count} MP4,{" "}
                            {vod.localMatch.jsonCount} Chat JSON)
                          </span>
                        )}
                        {vod.isActivelyRecording && (
                          <span className="text-amber-300">
                            Currently being captured by Livestream Monitor
                          </span>
                        )}
                        {vod.restrictionType && (
                          <span className="text-amber-300">
                            Restricted ({vod.restrictionType} — requires OAuth token)
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Row Bottom Buttons */}
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                      {vod.localMatch.exists && vod.localMatch.folderPath && (
                        <button
                          type="button"
                          onClick={() => onOpenFolder(vod.localMatch.folderPath)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#161618] hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <FolderOpen className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Open Local Folder</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => toggleExpandVod(vod)}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                          isExpanded
                            ? "bg-white/10 text-white border border-white/15"
                            : "bg-purple-600 hover:bg-purple-500 text-white"
                        }`}
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{isExpanded ? "Close Options" : "Configure Download"}</span>
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Inline Download Configuration Drawer */}
                {isExpanded && (
                  <div className="border-t border-white/5 bg-[#0d0d0f] px-5 py-4 rounded-b-xl space-y-4">
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      {/* Left Column: Scope Selection */}
                      <div className="space-y-2.5">
                        <label className="block text-xs font-semibold text-gray-300">
                          Download Scope
                        </label>
                        <div className="inline-flex items-center gap-1 p-1 bg-[#161618] rounded-lg border border-white/5">
                          <button
                            type="button"
                            onClick={() => setScope("full")}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                              scope === "full"
                                ? "bg-purple-600 text-white"
                                : "text-gray-400 hover:text-white"
                            }`}
                          >
                            Full VOD ({formatReadableDuration(vod.lengthSeconds)})
                          </button>
                          {vod.chapters.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setScope("chapters")}
                              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                                scope === "chapters"
                                  ? "bg-purple-600 text-white"
                                  : "text-gray-400 hover:text-white"
                              }`}
                            >
                              Game Chapters ({vod.chapters.length})
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setScope("range")}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                              scope === "range"
                                ? "bg-purple-600 text-white"
                                : "text-gray-400 hover:text-white"
                            }`}
                          >
                            Custom Timestamps
                          </button>
                        </div>

                        {/* Chapters Multi-Select List */}
                        {scope === "chapters" && vod.chapters.length > 0 && (
                          <div className="space-y-2 pt-1">
                            <div className="flex items-center justify-between text-xs text-gray-400">
                              <span>
                                Select chapters to export as standalone files ({selectedChapterIds.length}/{vod.chapters.length}):
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedChapterIds(vod.chapters.map((c) => c.id))
                                  }
                                  className="text-purple-400 hover:text-purple-300 cursor-pointer"
                                >
                                  Select All
                                </button>
                                <span>·</span>
                                <button
                                  type="button"
                                  onClick={() => setSelectedChapterIds([])}
                                  className="text-gray-400 hover:text-white cursor-pointer"
                                >
                                  Clear
                                </button>
                              </div>
                            </div>

                            <div className="max-h-52 overflow-y-auto divide-y divide-white/5 border border-white/10 rounded-lg bg-[#141416]">
                              {vod.chapters.map((ch) => {
                                const checked = selectedChapterIds.includes(ch.id);
                                const chProfile = resolveClientGameProfile(
                                  config,
                                  ch.gameName
                                );
                                return (
                                  <div
                                    key={ch.id}
                                    className="px-3 py-2 flex items-center justify-between gap-3 hover:bg-white/[0.03]"
                                  >
                                    <label className="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                                      <button
                                        type="button"
                                        onClick={() => toggleChapterSelection(ch.id)}
                                        className={`w-4 h-4 rounded flex items-center justify-center border transition-colors shrink-0 cursor-pointer ${
                                          checked
                                            ? "bg-purple-600 border-purple-500 text-white"
                                            : "bg-black/40 border-white/20 text-transparent"
                                        }`}
                                      >
                                        <Check className="w-3 h-3" />
                                      </button>
                                      <span className="font-mono tabular-nums text-xs text-gray-400 shrink-0">
                                        {formatHms(ch.startOffsetSec)}
                                      </span>
                                      <span className="text-xs font-medium text-white truncate">
                                        {ch.gameName}
                                      </span>
                                      <span className="text-xs text-gray-500 font-mono tabular-nums shrink-0">
                                        ({formatReadableDuration(ch.durationSec)})
                                      </span>
                                    </label>

                                    {captureMode !== "video_only" && (
                                      <button
                                        type="button"
                                        onClick={() => onOpenQuickGameProfile(ch.gameName)}
                                        title="Customize ChatRenderCLI resolution for this game"
                                        className="text-[11px] font-mono tabular-nums text-gray-400 hover:text-purple-300 shrink-0 cursor-pointer"
                                      >
                                        {chProfile.width}×{chProfile.height}
                                        {chProfile.isCustomProfile ? " ★" : ""}
                                      </button>
                                    )}
                                  </div>
                                );
                              })}
                            </div>

                            <label className="inline-flex items-center gap-2 text-xs text-gray-300 cursor-pointer pt-0.5">
                              <input
                                type="checkbox"
                                checked={applyChapterBuffer}
                                onChange={(e) => setApplyChapterBuffer(e.target.checked)}
                                className="rounded border-white/20 bg-[#161618] text-purple-600 focus:ring-purple-500"
                              />
                              <span>
                                Include {bufferMins}m leading/trailing game-switch buffer on chapter edges
                              </span>
                            </label>
                          </div>
                        )}

                        {/* Custom Start / End Timestamp Inputs */}
                        {scope === "range" && (
                          <div className="space-y-2 pt-1">
                            <div className="grid grid-cols-2 gap-3">
                              <div>
                                <label className="block text-[11px] text-gray-400 mb-1">
                                  Start Timestamp (HH:MM:SS)
                                </label>
                                <input
                                  type="text"
                                  value={rangeStartInput}
                                  onChange={(e) => setRangeStartInput(e.target.value)}
                                  placeholder="00:00:00"
                                  className="w-full bg-[#161618] border border-white/10 focus:border-purple-500 rounded-lg px-3 py-1.5 text-xs font-mono tabular-nums text-white outline-none"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] text-gray-400 mb-1">
                                  End Timestamp (Max {formatHms(vod.lengthSeconds)})
                                </label>
                                <input
                                  type="text"
                                  value={rangeEndInput}
                                  onChange={(e) => setRangeEndInput(e.target.value)}
                                  placeholder={formatHms(vod.lengthSeconds)}
                                  className="w-full bg-[#161618] border border-white/10 focus:border-purple-500 rounded-lg px-3 py-1.5 text-xs font-mono tabular-nums text-white outline-none"
                                />
                              </div>
                            </div>
                            {rangeInvalid ? (
                              <p className="text-xs text-red-400">
                                Enter a valid window within 00:00:00 – {formatHms(vod.lengthSeconds)}.
                              </p>
                            ) : (
                              <p className="text-xs text-gray-400 font-mono tabular-nums">
                                Selected clip length:{" "}
                                {formatReadableDuration(
                                  (parsedEndSec || 0) - (parsedStartSec || 0)
                                )}
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Right Column: Capture Mode & Chat Render Settings */}
                      <div className="space-y-3">
                        <div className="space-y-2">
                          <label className="block text-xs font-semibold text-gray-300">
                            Capture Mode
                          </label>
                          <div className="inline-flex items-center gap-1 p-1 bg-[#161618] rounded-lg border border-white/5">
                            {(
                              [
                                { id: "video_only", label: "Video Only" },
                                { id: "both", label: "Video + Chat" },
                                { id: "chat_only", label: "Chat Only" },
                              ] as { id: CaptureMode; label: string }[]
                            ).map((m) => (
                              <button
                                key={m.id}
                                type="button"
                                onClick={() => setCaptureMode(m.id)}
                                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                                  captureMode === m.id
                                    ? "bg-purple-600 text-white"
                                    : "text-gray-400 hover:text-white"
                                }`}
                              >
                                {m.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {captureMode !== "video_only" && (
                          <div className="pt-1 space-y-2">
                            <label className="flex items-center gap-2.5 text-xs text-gray-200 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={autoRenderChat}
                                onChange={(e) => {
                                  const nextRender = e.target.checked;
                                  setAutoRenderChat(nextRender);
                                  if (!nextRender) setAutoComposite(false);
                                }}
                                className="rounded border-white/20 bg-[#161618] text-purple-600 focus:ring-purple-500"
                              />
                              <span className="font-semibold">
                                Auto-Render Chat Video after Download
                              </span>
                            </label>

                            {captureMode === "both" && (
                              <label className="flex items-center gap-2.5 text-xs text-gray-200 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={autoRenderChat && autoComposite}
                                  onChange={(e) => {
                                    const nextComp = e.target.checked;
                                    setAutoComposite(nextComp);
                                    if (nextComp) setAutoRenderChat(true);
                                  }}
                                  className="rounded border-white/20 bg-[#161618] text-purple-600 focus:ring-purple-500"
                                />
                                <span className="font-semibold">
                                  Auto-Composite Video + Chat after Chat Render
                                </span>
                              </label>
                            )}

                            <div className="flex items-center gap-2 text-xs text-gray-400">
                              <span>
                                Render dimensions:{" "}
                                <strong className="font-mono tabular-nums text-gray-200">
                                  {resolvedPrimaryProfile.width}×
                                  {resolvedPrimaryProfile.height}
                                </strong>
                                {resolvedPrimaryProfile.isCustomProfile
                                  ? ` (${resolvedPrimaryProfile.matchedProfile} profile)`
                                  : " (default)"}
                              </span>
                              <button
                                type="button"
                                onClick={() => onOpenQuickGameProfile(vod.primaryGame)}
                                className="inline-flex items-center gap-1 text-purple-400 hover:text-purple-300 font-medium cursor-pointer whitespace-nowrap shrink-0"
                              >
                                <Sliders className="w-3 h-3" />
                                <span>Edit Game Profile</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Drawer Footer */}
                    <div className="pt-3 border-t border-white/5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <p className="text-xs text-gray-500 font-mono truncate">
                        Target folder: {vod.channelLogin}_
                        {(vod.createdAt || "").split("T")[0]}_v{vod.vodId}
                      </p>

                      <div className="flex items-center justify-end gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setExpandedVodId(null)}
                          className="px-3.5 py-2 rounded-lg text-xs font-semibold text-gray-300 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={
                            isSubmittingThis ||
                            rangeInvalid ||
                            (scope === "chapters" && selectedChapterIds.length === 0)
                          }
                          onClick={() => handleStartVodDownload(vod)}
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          {isSubmittingThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {scope === "chapters"
                              ? `Start Download (${selectedChapterIds.length} ${
                                  selectedChapterIds.length === 1 ? "Chapter" : "Chapters"
                                })`
                              : scope === "range"
                              ? "Start Clip Download"
                              : "Start Full VOD Download"}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {/* Pagination Footer */}
          {catalog.hasNextPage && catalog.nextCursor && (
            <div className="pt-2 flex justify-center">
              <button
                type="button"
                disabled={isLoadingMore}
                onClick={() =>
                  executeCatalogFetch(activeQuery, archiveType, catalog.nextCursor!)
                }
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg text-xs font-semibold bg-[#161618] hover:bg-white/10 text-gray-200 border border-white/10 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {isLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Load Older VODs</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
