import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  AlertCircle,
  Check,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { vodApi } from "../api/client";
import type {
  CompositorConfig,
  CompositorEncoderProbeResult,
  CompositorLayoutSettings,
  Config,
} from "../types";
import {
  SETTINGS_SECTIONS,
  SettingsSectionId,
  matchesSearch,
} from "./settings/SettingsPrimitives";
import {
  CaptureSlicingSection,
  ConnectionsStorageSection,
} from "./settings/ConnectionsCaptureSections";
import {
  ChatAppearanceSection,
  ChatRenderingSection,
} from "./settings/RenderStyleSections";
import {
  CompositorExportSection,
  ToolsMaintenanceSection,
} from "./settings/CompositorToolsSections";

export type SettingsSubTab = SettingsSectionId;

const SECTION_SEARCH_INDEX: Record<SettingsSectionId, string[]> = {
  connections: [
    "twitch account channels default channels browser oauth token auth-token authentication login cookie",
    "storage locations recording save path downloads global export folder compositor exports youtube sidecar",
    "advanced oauth guide how to get token browser client id renderer binary path ChatRenderCLI TwitchDownloaderCLI tdPath exe",
  ],
  capture: [
    "automation pipeline defaults auto start monitoring launch auto render chat segments auto composite video chat",
    "game slicing continuity switch buffer minutes reconnect grace period extended stream single game autosplice trigger threshold splice cut point marathon",
    "pre-stream chat seeding frame 0:00 waiting room live divider dynamic window fill max pre-stream messages lookback window age minutes",
  ],
  render_engine: [
    "video dimensions encoding default width height framerate fps file format mp4 webm mov mkv codec vp9 prores h264 hevc vp8 update rate seconds",
    "per-game resolution profiles override width height game category profile",
    "timeline sync smoothing chat sync h264 1080p hevc 1440p offset dispersion message smoothing auto-compensate clock drift pdt subathon",
    "advanced parallel pipeline memory jobs -j --jobs image gif cache budget mb generate separate alpha mask --generate-mask sub-pixel text sharpening --sharpening offline mode --offline ChatRenderCLI",
  ],
  chat_style: [
    "colors typography background color alt background message highlight user color hex alpha font family size outline username style emoji vendor notocolor twemoji readable colors alternate backgrounds --outline",
    "live broadcast overlays enriched chat events predictions polls pinned chat hype train --prediction-mode --poll-mode --pinned-chat-mode --hype-train-mode sub resub gift replies first chatter announcements raids channel points hype chat bits power ups shared chat badge",
    "emotes badges avatars giphy gifs 7tv bttv ffz unlisted max gif height chat badge filter bitmask --badge-filter broadcaster moderator vip subscriber predictions noaudio novideo prime gaming",
    "moderation roomstate user filtering highlight users ignore users banned words strikethrough replacedeleted hide clearmsg clear-all moderation-notices roomstate-notices",
    "advanced fine-grained layout element scaling scale username emote badge emoji avatar vertical side padding section height word space emote space highlight stroke indent --scale",
  ],
  compositor: [
    "encoding concurrency defaults video encoder hevc_nvenc av1_nvenc h264_nvenc amf qsv libx265 libx264 output resolution match source 1440p 1080p rate control vbr cq crf target bitrate max bitrate mbps encoder preset p4 p5 p6 p7 max concurrent gpu jobs",
    "pipeline behavior mp4 faststart -movflags +faststart serialize chat render gpu compositor auto-delete source gameplay rendered chat videos verified composite",
    "default chat placement per-game compositor profiles overlay side by side anchor top right bottom left height percent margins offset x y",
    "youtube title metadata sidecar .youtube.txt template description default tags stream counter placeholders",
    "advanced gpu hardware acceleration diagnostics nvdec decode multi-nvenc split-frame encoding split strips ffmpeg hardware encoder capabilities probe vp9 alpha",
  ],
  tools: [
    "manual chat render test pipeline json standalone render tool",
    "folder video recovery scan stitch uncompiled raw segment files interrupted session tool",
    "emergency reset reboot program abort ffmpeg stitches chat renders clear task queue maintenance",
  ],
};

interface SettingsViewProps {
  config: Config | null;
  channelsInput: string;
  isConfigDirty: boolean;
  isSavingConfig: boolean;
  saveStatusMessage: { type: "success" | "error"; text: string } | null;
  isResetting: boolean;
  onChannelsInputChange: (raw: string) => void;
  onUpdateDraftConfig: (next: Config) => void;
  onSaveConfig: (e: React.FormEvent) => void;
  onDiscardChanges: () => void;
  onOpenFolder: (folderPath?: string) => void;
  onOpenRecoverFolderModal: () => void;
  onOpenChatRendererTab: () => void;
  onRequestReboot: () => void;
  onShowToast: (text: string, type?: "success" | "info" | "error", title?: string) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  config,
  channelsInput,
  isConfigDirty,
  isSavingConfig,
  saveStatusMessage,
  isResetting,
  onChannelsInputChange,
  onUpdateDraftConfig,
  onSaveConfig,
  onDiscardChanges,
  onOpenFolder,
  onOpenRecoverFolderModal,
  onOpenChatRendererTab,
  onRequestReboot,
  onShowToast,
}) => {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>("connections");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [openDrawers, setOpenDrawers] = useState<Record<string, boolean>>({});
  const [encoderProbe, setEncoderProbe] = useState<CompositorEncoderProbeResult | null>(null);
  const [isProbingEncoders, setIsProbingEncoders] = useState<boolean>(false);

  const formRef = useRef<HTMLFormElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const isSearching = searchQuery.trim().length > 0;

  const sectionMatchCounts = useMemo(() => {
    const counts: Record<SettingsSectionId, number> = {
      connections: 0,
      capture: 0,
      render_engine: 0,
      chat_style: 0,
      compositor: 0,
      tools: 0,
    };
    if (!isSearching) return counts;
    (Object.keys(SECTION_SEARCH_INDEX) as SettingsSectionId[]).forEach((secId) => {
      counts[secId] = SECTION_SEARCH_INDEX[secId].filter((keywords) =>
        matchesSearch(searchQuery, keywords)
      ).length;
    });
    return counts;
  }, [isSearching, searchQuery]);

  const totalSearchMatches = useMemo(() => {
    if (!isSearching) return 0;
    return (Object.values(sectionMatchCounts) as number[]).reduce((sum, n) => sum + n, 0);
  }, [isSearching, sectionMatchCounts]);

  const shouldProbeHardware =
    activeSection === "compositor" ||
    Boolean(openDrawers.compositor_hw) ||
    (isSearching && sectionMatchCounts.compositor > 0);

  useEffect(() => {
    if (!shouldProbeHardware || encoderProbe || isProbingEncoders) return;
    setIsProbingEncoders(true);
    vodApi
      .probeCompositorEncoders(false)
      .then((res) => setEncoderProbe(res))
      .catch(() => {})
      .finally(() => setIsProbingEncoders(false));
  }, [shouldProbeHardware, encoderProbe, isProbingEncoders]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (isConfigDirty && !isSavingConfig) {
          formRef.current?.requestSubmit();
        }
        return;
      }
      if (e.key === "Escape" && searchQuery.trim().length > 0) {
        setSearchQuery("");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isConfigDirty, isSavingConfig, searchQuery]);

  if (!config) return null;

  const cr = (config.chatRender || {}) as Record<string, any>;
  const comp: CompositorConfig = config.compositor || {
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
    descriptionTemplate: "",
    defaultTags: "twitch, vod, full stream, chat replay",
    channelCounters: {},
  };

  const updateChatRenderField = (patch: Record<string, any>) => {
    onUpdateDraftConfig({
      ...config,
      chatRender: {
        ...(config.chatRender || {}),
        ...patch,
      } as any,
    });
  };

  const updateCompositorField = (patch: Partial<CompositorConfig>) => {
    onUpdateDraftConfig({
      ...config,
      compositor: {
        ...comp,
        ...patch,
      },
    });
  };

  const updateCompositorDefaultLayout = (patch: Partial<CompositorLayoutSettings>) => {
    updateCompositorField({
      defaultLayout: {
        ...comp.defaultLayout,
        ...patch,
      },
    });
  };

  const handleToggleDrawer = (key: string) => {
    setOpenDrawers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSetDrawerOpen = (key: string, open: boolean) => {
    setOpenDrawers((prev) => ({ ...prev, [key]: open }));
  };

  const handleRefreshEncoderProbe = () => {
    setIsProbingEncoders(true);
    vodApi
      .probeCompositorEncoders(true)
      .then((res) => {
        setEncoderProbe(res);
        onShowToast("Refreshed FFmpeg hardware encoder capabilities.", "success");
      })
      .catch(() => {
        onShowToast("Failed to probe FFmpeg hardware encoders.", "error");
      })
      .finally(() => setIsProbingEncoders(false));
  };

  const handleSelectSection = (secId: SettingsSectionId) => {
    setActiveSection(secId);
    if (isSearching) {
      setSearchQuery("");
    }
  };

  const activeMeta =
    SETTINGS_SECTIONS.find((sec) => sec.id === activeSection) || SETTINGS_SECTIONS[0];

  return (
    <motion.div
      key="settings"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      transition={{ duration: 0.2 }}
      className="space-y-6 pb-8"
    >
      {/* Workspace Header + Instant Search */}
      <header className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div>
          <h2 className="text-2xl font-bold text-white tracking-tight">Settings</h2>
          <p className="text-sm text-gray-400 mt-1">
            Configure channels, capture automation, chat rendering, and GPU compositing.
          </p>
        </div>

        <div className="relative w-full sm:w-80 shrink-0">
          <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings, flags, or categories..."
            aria-label="Search settings"
            className="w-full bg-[#111113] border border-white/10 rounded-lg pl-9 pr-14 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-purple-500/60 focus-visible:ring-1 focus-visible:ring-purple-500/40 transition-colors"
          />
          {isSearching ? (
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                searchInputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs text-gray-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : (
            <span className="hidden sm:inline-block absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-mono text-gray-600 select-none pointer-events-none">
              Filter
            </span>
          )}
        </div>
      </header>

      {/* Two-Column Settings Workspace */}
      <div className="flex flex-col lg:flex-row gap-6 items-start">
        {/* Left Category Rail (horizontal strip on narrow screens, sticky vertical rail on desktop) */}
        <nav
          aria-label="Settings categories"
          className="w-full lg:w-56 shrink-0 lg:sticky lg:top-6"
        >
          <div className="flex flex-row lg:flex-col gap-1 overflow-x-auto lg:overflow-visible pb-1 lg:pb-0">
            {SETTINGS_SECTIONS.map((sec) => {
              const Icon = sec.icon;
              const isSelected = !isSearching && activeSection === sec.id;
              const matchCount = sectionMatchCounts[sec.id];
              const isDimmedInSearch = isSearching && matchCount === 0;

              return (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => handleSelectSection(sec.id)}
                  className={`group flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-left transition-colors shrink-0 lg:shrink lg:w-full cursor-pointer border ${
                    isSelected
                      ? "bg-purple-600/12 text-white border-purple-500/25"
                      : isDimmedInSearch
                      ? "bg-transparent text-gray-600 border-transparent hover:bg-white/[0.03] hover:text-gray-400"
                      : "bg-transparent text-gray-400 border-transparent hover:bg-white/[0.04] hover:text-gray-200"
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 shrink-0 transition-colors ${
                      isSelected
                        ? "text-purple-400"
                        : isDimmedInSearch
                        ? "text-gray-600"
                        : "text-gray-500 group-hover:text-gray-300"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium leading-tight truncate">
                      {sec.label}
                    </div>
                    <div
                      className={`hidden lg:block text-[11px] truncate mt-0.5 ${
                        isSelected ? "text-purple-300/75" : "text-gray-500"
                      }`}
                    >
                      {sec.subtitle}
                    </div>
                  </div>
                  {isSearching && matchCount > 0 && (
                    <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 shrink-0">
                      {matchCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>

        {/* Right Content Pane + Sticky Save Bar */}
        <div className="flex-1 min-w-0 w-full">
          <form ref={formRef} onSubmit={onSaveConfig} className="space-y-4">
            {/* Active Section Header or Search Results Header */}
            {isSearching ? (
              <div className="flex items-center justify-between gap-3 px-1 pb-1">
                <p className="text-xs text-gray-400">
                  {totalSearchMatches > 0 ? (
                    <>
                      Showing{" "}
                      <span className="font-mono tabular-nums font-semibold text-white">
                        {totalSearchMatches}
                      </span>{" "}
                      matching {totalSearchMatches === 1 ? "group" : "groups"} for{" "}
                      <span className="text-purple-300 font-medium">
                        &ldquo;{searchQuery.trim()}&rdquo;
                      </span>
                    </>
                  ) : (
                    <>
                      No settings match{" "}
                      <span className="text-gray-200 font-medium">
                        &ldquo;{searchQuery.trim()}&rdquo;
                      </span>
                    </>
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="text-xs font-medium text-purple-400 hover:text-purple-300 transition-colors cursor-pointer"
                >
                  Clear search
                </button>
              </div>
            ) : (
              <div className="px-0.5 pb-1">
                <h3 className="text-lg font-semibold text-white tracking-tight">
                  {activeMeta.label}
                </h3>
                <p className="text-xs text-gray-400 mt-0.5">{activeMeta.subtitle}</p>
              </div>
            )}

            {/* Empty Search State */}
            {isSearching && totalSearchMatches === 0 && (
              <div className="rounded-xl border border-white/[0.08] bg-[#111113] p-10 text-center space-y-3">
                <Search className="w-7 h-7 text-gray-600 mx-auto" />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-gray-200">
                    No matching settings found
                  </p>
                  <p className="text-xs text-gray-500">
                    Try searching for terms like{" "}
                    <span className="font-mono text-gray-400">nvenc</span>,{" "}
                    <span className="font-mono text-gray-400">badge</span>,{" "}
                    <span className="font-mono text-gray-400">oauth</span>, or{" "}
                    <span className="font-mono text-gray-400">buffer</span>.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-white/10 hover:bg-white/15 text-white border border-white/10 transition-colors cursor-pointer"
                >
                  Clear search
                </button>
              </div>
            )}

            {/* Section 1: Connections & Storage */}
            {(isSearching || activeSection === "connections") && (
              <ConnectionsStorageSection
                config={config}
                comp={comp}
                channelsInput={channelsInput}
                searchQuery={searchQuery}
                isSearching={isSearching}
                openDrawers={openDrawers}
                onToggleDrawer={handleToggleDrawer}
                onSetDrawerOpen={handleSetDrawerOpen}
                onChannelsInputChange={onChannelsInputChange}
                onUpdateDraftConfig={onUpdateDraftConfig}
                onUpdateCompositorField={updateCompositorField}
                onOpenFolder={onOpenFolder}
                onShowToast={onShowToast}
              />
            )}

            {/* Section 2: Capture & Slicing */}
            {(isSearching || activeSection === "capture") && (
              <CaptureSlicingSection
                config={config}
                comp={comp}
                searchQuery={searchQuery}
                isSearching={isSearching}
                onUpdateDraftConfig={onUpdateDraftConfig}
              />
            )}

            {/* Section 3: Chat Rendering */}
            {(isSearching || activeSection === "render_engine") && (
              <ChatRenderingSection
                cr={cr}
                searchQuery={searchQuery}
                isSearching={isSearching}
                openDrawers={openDrawers}
                onToggleDrawer={handleToggleDrawer}
                onUpdateChatRenderField={updateChatRenderField}
                onShowToast={onShowToast}
              />
            )}

            {/* Section 4: Chat Appearance */}
            {(isSearching || activeSection === "chat_style") && (
              <ChatAppearanceSection
                config={config}
                cr={cr}
                searchQuery={searchQuery}
                isSearching={isSearching}
                openDrawers={openDrawers}
                onToggleDrawer={handleToggleDrawer}
                onUpdateChatRenderField={updateChatRenderField}
              />
            )}

            {/* Section 5: Compositor & Export */}
            {(isSearching || activeSection === "compositor") && (
              <CompositorExportSection
                comp={comp}
                encoderProbe={encoderProbe}
                isProbingEncoders={isProbingEncoders}
                searchQuery={searchQuery}
                isSearching={isSearching}
                openDrawers={openDrawers}
                onToggleDrawer={handleToggleDrawer}
                onUpdateCompositorField={updateCompositorField}
                onUpdateCompositorDefaultLayout={updateCompositorDefaultLayout}
                onRefreshEncoderProbe={handleRefreshEncoderProbe}
                onJumpToStorage={() => handleSelectSection("connections")}
                onShowToast={onShowToast}
              />
            )}

            {/* Section 6: Tools & Maintenance */}
            {(isSearching || activeSection === "tools") && (
              <ToolsMaintenanceSection
                isResetting={isResetting}
                searchQuery={searchQuery}
                isSearching={isSearching}
                onOpenChatRendererTab={onOpenChatRendererTab}
                onOpenRecoverFolderModal={onOpenRecoverFolderModal}
                onRequestReboot={onRequestReboot}
              />
            )}

            {/* Sticky Save / Discard Bar */}
            {(isConfigDirty || saveStatusMessage) && (
              <div className="sticky bottom-4 z-30 pt-2">
                <div
                  className={`rounded-xl border px-4 py-3 shadow-2xl shadow-black/60 backdrop-blur-md flex flex-wrap items-center justify-between gap-3 ${
                    isConfigDirty
                      ? "bg-[#16161a]/95 border-amber-500/35"
                      : saveStatusMessage?.type === "error"
                      ? "bg-[#1a1214]/95 border-red-500/35"
                      : "bg-[#121916]/95 border-emerald-500/35"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    {isConfigDirty ? (
                      <>
                        <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0" />
                        <span className="text-sm font-medium text-amber-200">
                          You have unsaved configuration changes
                        </span>
                        <span className="hidden sm:inline text-xs font-mono text-gray-500">
                          (Ctrl+S)
                        </span>
                      </>
                    ) : saveStatusMessage?.type === "error" ? (
                      <>
                        <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                        <span className="text-sm font-medium text-red-300">
                          {saveStatusMessage.text}
                        </span>
                      </>
                    ) : (
                      <>
                        <Check className="w-4 h-4 text-emerald-400 shrink-0" />
                        <span className="text-sm font-medium text-emerald-300">
                          {saveStatusMessage?.text}
                        </span>
                      </>
                    )}
                  </div>

                  {isConfigDirty && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={onDiscardChanges}
                        disabled={isSavingConfig}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Discard
                      </button>
                      <button
                        type="submit"
                        disabled={isSavingConfig}
                        className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 text-white shadow-lg shadow-purple-500/20 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        {isSavingConfig ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        {isSavingConfig ? "Saving..." : "Save Configuration"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </form>
        </div>
      </div>
    </motion.div>
  );
};
