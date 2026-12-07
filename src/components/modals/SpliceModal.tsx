import React, { useEffect, useState } from "react";
import {
  ArrowRight,
  Check,
  Film,
  Layers,
  Scissors,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import type { ActiveSessionView, Config, SessionGame } from "../../types";
import { cleanChannel } from "../../utils/formatters";

export type SpliceActionType =
  | "append_previous"
  | "prepend_previous"
  | "extract_clip"
  | "split_new_part"
  | "await_next_game";

export type ClipScopeType = "whole_game" | "custom_duration";

type SpliceTabId = "fix_category" | "split_cut" | "extract_clip";

interface SpliceModalProps {
  channel: string | null;
  activeSession?: ActiveSessionView;
  config: Config | null;
  onClose: () => void;
  onExecute: (
    channel: string,
    action: SpliceActionType,
    scope: ClipScopeType,
    clipMinutes: number,
    leadingBufferMinutes: number,
    subsumeCurrentGame: boolean
  ) => void;
}

function formatSegmentDurationShort(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) return `${safe}s`;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export const SpliceModal: React.FC<SpliceModalProps> = ({
  channel,
  activeSession,
  config,
  onClose,
  onExecute,
}) => {
  const defaultBufMins = config?.gameSwitchBufferMins ?? 5;
  const [activeTab, setActiveTab] = useState<SpliceTabId>("split_cut");
  const [spliceAction, setSpliceAction] = useState<SpliceActionType>("split_new_part");
  const [clipScope, setClipScope] = useState<ClipScopeType>("custom_duration");
  const [clipMinutes, setClipMinutes] = useState<number>(5.0);
  const [awaitLeadingBufferInput, setAwaitLeadingBufferInput] = useState<string>(
    String(defaultBufMins * 2)
  );
  const [awaitSubsumeCurrent, setAwaitSubsumeCurrent] = useState<boolean>(false);

  const games: SessionGame[] = activeSession?.games || [];
  const currentGameIndex = Math.max(0, games.length - 1);
  const currentGame = games[currentGameIndex];

  // Most recent prior segment not yet merged into the current game
  let eligiblePrevIndex = -1;
  for (let idx = currentGameIndex - 1; idx >= 0; idx--) {
    if (!games[idx]?.mergedIntoNextGame) {
      eligiblePrevIndex = idx;
      break;
    }
  }
  const hasPrevious = games.length > 1;
  const hasEligiblePrepend = eligiblePrevIndex >= 0;
  const eligiblePrevGame = hasEligiblePrepend ? games[eligiblePrevIndex] : null;
  const immediatePrevGame = hasPrevious ? games[games.length - 2] : null;

  useEffect(() => {
    if (channel) {
      setAwaitLeadingBufferInput(String((config?.gameSwitchBufferMins ?? 5) * 2));
      if (hasEligiblePrepend) {
        setActiveTab("fix_category");
        setSpliceAction("prepend_previous");
        setAwaitSubsumeCurrent(false);
      } else {
        setActiveTab("split_cut");
        setSpliceAction("split_new_part");
        setAwaitSubsumeCurrent(false);
      }
    }
  }, [channel, config?.gameSwitchBufferMins, hasEligiblePrepend]);

  if (!channel) return null;

  const sessionCaptureMode =
    activeSession?.captureMode ||
    config?.channelCaptureModes?.[cleanChannel(channel)] ||
    "both";
  const isChatOnlyMode = sessionCaptureMode === "chat_only";
  const isVideoOnlyMode = sessionCaptureMode === "video_only";
  const mediaNoun = isChatOnlyMode
    ? "chat log"
    : isVideoOnlyMode
    ? "video"
    : "video and chat";

  const currentGameName =
    activeSession?.currentGame ||
    currentGame?.gameName ||
    "Current Game";
  const totalStreamSec = Math.max(0, activeSession?.videoDurationSeconds || 0);
  const currentGameDurationSec = Math.max(
    0,
    totalStreamSec - (currentGame?.startTimeOffset || 0)
  );
  const currentGameDurationMins = Math.max(0.1, currentGameDurationSec / 60).toFixed(1);

  const eligiblePrevDurationSec = (() => {
    if (!eligiblePrevGame || eligiblePrevIndex < 0) return 0;
    const nextSeg = games[eligiblePrevIndex + 1];
    const endSec = nextSeg ? nextSeg.startTimeOffset || totalStreamSec : totalStreamSec;
    return Math.max(0, endSec - (eligiblePrevGame.startTimeOffset || 0));
  })();

  const lastSegmentName = currentGame?.gameName || currentGameName;
  const partMatch = lastSegmentName.match(/^(.*?)\s+Part\s+(\d+)$/i);
  const fallbackNextName = partMatch
    ? `${partMatch[1]} Part ${parseInt(partMatch[2], 10) + 1}`
    : `${lastSegmentName} Part 2`;
  const parsedLeadMins = parseFloat(awaitLeadingBufferInput);
  const effectiveLeadMins =
    Number.isFinite(parsedLeadMins) && parsedLeadMins >= 0
      ? parsedLeadMins
      : defaultBufMins * 2;

  const handleSelectTab = (tab: SpliceTabId) => {
    setActiveTab(tab);
    if (tab === "fix_category") {
      if (hasEligiblePrepend) {
        setSpliceAction("prepend_previous");
        setAwaitSubsumeCurrent(false);
      } else {
        setSpliceAction("await_next_game");
        setAwaitSubsumeCurrent(true);
      }
    } else if (tab === "split_cut") {
      setSpliceAction("split_new_part");
      setAwaitSubsumeCurrent(false);
    } else {
      setSpliceAction("extract_clip");
      setAwaitSubsumeCurrent(false);
    }
  };

  const isExecuteDisabled =
    (spliceAction === "prepend_previous" && !hasEligiblePrepend) ||
    (spliceAction === "append_previous" && !hasPrevious);

  const executeButtonLabel = (() => {
    if (spliceAction === "prepend_previous") {
      return eligiblePrevGame?.isExported
        ? "Queue Lossless Prepend"
        : "Absorb into Current Game";
    }
    if (spliceAction === "await_next_game" && awaitSubsumeCurrent) {
      return "Await & Subsume";
    }
    if (spliceAction === "await_next_game") {
      return "End & Await Next";
    }
    if (spliceAction === "extract_clip") {
      return "Extract Clip";
    }
    if (spliceAction === "append_previous") {
      return "Export Extension";
    }
    return "Split Segment";
  })();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 overflow-y-auto">
      <div className="bg-[#141416] border border-purple-500/30 rounded-2xl w-full max-w-xl p-6 shadow-2xl space-y-4 my-8">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-500/10 border border-purple-500/25 flex items-center justify-center shrink-0">
              <Scissors className="w-5 h-5 text-purple-400" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white tracking-tight">
                Manual Stream Splice &amp; Clip
              </h3>
              <p className="text-xs text-purple-300 font-mono">
                @{channel} • Playing {currentGameName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Live Segment Timeline Strip */}
        {games.length > 0 && (
          <div className="p-3 rounded-xl bg-black/40 border border-white/10 space-y-2">
            <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-gray-400">
              <span className="flex items-center gap-1.5">
                <Layers className="w-3 h-3 text-purple-400" />
                Session Segment Timeline
              </span>
              <span className="font-mono tabular-nums text-gray-500">
                {games.length} {games.length === 1 ? "segment" : "segments"}
              </span>
            </div>
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {games.map((g, idx) => {
                const isLast = idx === games.length - 1;
                const nextG = games[idx + 1];
                const segEnd = nextG ? nextG.startTimeOffset || totalStreamSec : totalStreamSec;
                const segDur = Math.max(0, segEnd - (g.startTimeOffset || 0));
                const isMerged = Boolean(g.mergedIntoNextGame);
                const hasPrepends = Boolean(g.prependSources && g.prependSources.length > 0);
                return (
                  <React.Fragment key={`${idx}_${g.startChunk}_${g.gameName}`}>
                    {idx > 0 && (
                      <ArrowRight className="w-3.5 h-3.5 text-gray-600 shrink-0" />
                    )}
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border text-xs shrink-0 flex items-center gap-2 ${
                        isLast
                          ? "bg-purple-500/15 border-purple-500/40 text-white"
                          : isMerged
                          ? "bg-emerald-500/5 border-emerald-500/20 text-gray-400 opacity-75"
                          : "bg-white/[0.03] border-white/10 text-gray-300"
                      }`}
                    >
                      <span className="font-mono text-[10px] text-gray-500">
                        {idx + 1}.
                      </span>
                      <span
                        className={`font-medium max-w-[135px] truncate ${
                          isMerged ? "line-through text-gray-500" : ""
                        }`}
                        title={g.gameName}
                      >
                        {g.gameName}
                      </span>
                      <span className="text-[10px] font-mono tabular-nums text-gray-400">
                        {formatSegmentDurationShort(segDur)}
                      </span>
                      {isLast ? (
                        <span className="flex items-center gap-1 text-[10px] font-mono text-purple-300">
                          <span className="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" />
                          {hasPrepends ? "Rec + Prepend" : "Live"}
                        </span>
                      ) : isMerged ? (
                        <span className="text-[10px] font-mono text-emerald-400">
                          Merged
                        </span>
                      ) : g.isExported ? (
                        <span className="flex items-center gap-0.5 text-[10px] font-mono text-emerald-400">
                          <Check className="w-3 h-3" />
                          Exported
                        </span>
                      ) : (
                        <span className="text-[10px] font-mono text-amber-300">
                          Buffered
                        </span>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}
            </div>
          </div>
        )}

        {/* 3 Intent Tabs */}
        <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-black/40 border border-white/10">
          <button
            type="button"
            onClick={() => handleSelectTab("fix_category")}
            className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "fix_category"
                ? "bg-purple-600 text-white shadow-sm shadow-purple-500/30"
                : "text-gray-400 hover:text-white hover:bg-white/5"
            }`}
          >
            <Wrench className="w-3.5 h-3.5" />
            <span>Fix Category</span>
          </button>
          <button
            type="button"
            onClick={() => handleSelectTab("split_cut")}
            className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "split_cut"
                ? "bg-purple-600 text-white shadow-sm shadow-purple-500/30"
                : "text-gray-400 hover:text-white hover:bg-white/5"
            }`}
          >
            <Scissors className="w-3.5 h-3.5" />
            <span>Split / Cut</span>
          </button>
          <button
            type="button"
            onClick={() => handleSelectTab("extract_clip")}
            className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "extract_clip"
                ? "bg-purple-600 text-white shadow-sm shadow-purple-500/30"
                : "text-gray-400 hover:text-white hover:bg-white/5"
            }`}
          >
            <Film className="w-3.5 h-3.5" />
            <span>Extract Clip</span>
          </button>
        </div>

        {/* Tab 1: Fix Category */}
        {activeTab === "fix_category" && (
          <div className="space-y-2.5">
            {/* 1A: Prepend Previous onto Current */}
            <label
              className={`block p-3.5 rounded-xl border transition-all cursor-pointer ${
                !hasEligiblePrepend
                  ? "opacity-45 border-white/5 bg-white/[0.02] cursor-not-allowed"
                  : spliceAction === "prepend_previous"
                  ? "border-purple-500/70 bg-purple-950/25 shadow-sm shadow-purple-500/10"
                  : "border-white/10 bg-white/[0.03] hover:border-white/20"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="splice_action"
                  value="prepend_previous"
                  disabled={!hasEligiblePrepend}
                  checked={spliceAction === "prepend_previous"}
                  onChange={() => {
                    setSpliceAction("prepend_previous");
                    setAwaitSubsumeCurrent(false);
                  }}
                  className="mt-1 text-purple-600 focus:ring-0 cursor-pointer disabled:cursor-not-allowed"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      Prepend Previous Segment onto Current
                    </span>
                    {hasEligiblePrepend && eligiblePrevGame ? (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 truncate max-w-[175px]">
                        {eligiblePrevGame.gameName} (
                        {formatSegmentDurationShort(eligiblePrevDurationSec)})
                      </span>
                    ) : (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 text-gray-400 border border-white/10">
                        No prior segment
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                    Streamer started in the wrong category and switched late while you were
                    away.{" "}
                    {eligiblePrevGame?.isExported
                      ? `Losslessly joins the already-exported "${eligiblePrevGame.gameName}" ${
                          isChatOnlyMode ? "chat" : "MP4"
                        } onto the front of "${currentGameName}" with one unified timeline, cancelling any dead render/composite.`
                      : `Absorbs "${
                          eligiblePrevGame?.gameName || "the prior segment"
                        }" directly into "${currentGameName}" with zero extra disk work.`}
                  </p>
                </div>
              </div>
            </label>

            {/* 1B: Subsume Current into Next Category */}
            <label
              className={`block p-3.5 rounded-xl border transition-all cursor-pointer ${
                spliceAction === "await_next_game" && awaitSubsumeCurrent
                  ? "border-purple-500/70 bg-purple-950/25 shadow-sm shadow-purple-500/10"
                  : "border-white/10 bg-white/[0.03] hover:border-white/20"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="splice_action"
                  value="subsume_current"
                  checked={spliceAction === "await_next_game" && awaitSubsumeCurrent}
                  onChange={() => {
                    setSpliceAction("await_next_game");
                    setAwaitSubsumeCurrent(true);
                  }}
                  className="mt-1 text-purple-600 focus:ring-0 cursor-pointer"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      Subsume Current Segment into Next Category
                    </span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                      Hasn&apos;t switched yet
                    </span>
                  </div>
                  <p className="text-xs text-gray-400 mt-1 leading-relaxed tabular-nums">
                    Currently in the wrong category: keeps all ~{currentGameDurationMins}m of{" "}
                    <strong>{lastSegmentName}</strong> without splitting, and renames the whole
                    segment automatically when Twitch updates.
                  </p>
                </div>
              </div>
            </label>

            {/* 1C: Append Extension to Previous Game */}
            <label
              className={`block p-3.5 rounded-xl border transition-all cursor-pointer ${
                !hasPrevious
                  ? "opacity-45 border-white/5 bg-white/[0.02] cursor-not-allowed"
                  : spliceAction === "append_previous"
                  ? "border-purple-500/70 bg-purple-950/25 shadow-sm shadow-purple-500/10"
                  : "border-white/10 bg-white/[0.03] hover:border-white/20"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="splice_action"
                  value="append_previous"
                  disabled={!hasPrevious}
                  checked={spliceAction === "append_previous"}
                  onChange={() => {
                    setSpliceAction("append_previous");
                    setAwaitSubsumeCurrent(false);
                  }}
                  className="mt-1 text-purple-600 focus:ring-0 cursor-pointer disabled:cursor-not-allowed"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      Append Extension to Previous Game
                    </span>
                    {hasPrevious && immediatePrevGame ? (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30 truncate max-w-[155px]">
                        {immediatePrevGame.gameName}
                      </span>
                    ) : (
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 text-gray-400 border border-white/10">
                        Unavailable: 1st segment
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                    Switched category early while still finishing{" "}
                    <strong>{immediatePrevGame?.gameName || "the previous game"}</strong>.
                    Exports {mediaNoun} up to now as an extension file and shifts{" "}
                    <strong>{currentGameName}</strong>&apos;s start point to now.
                  </p>
                </div>
              </div>
            </label>
          </div>
        )}

        {/* Tab 2: Split / Cut */}
        {activeTab === "split_cut" && (
          <div className="space-y-2.5">
            {/* 2A: Split into New Part */}
            <label
              className={`block p-3.5 rounded-xl border transition-all cursor-pointer ${
                spliceAction === "split_new_part"
                  ? "border-purple-500/70 bg-purple-950/25 shadow-sm shadow-purple-500/10"
                  : "border-white/10 bg-white/[0.03] hover:border-white/20"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="splice_action"
                  value="split_new_part"
                  checked={spliceAction === "split_new_part"}
                  onChange={() => {
                    setSpliceAction("split_new_part");
                    setAwaitSubsumeCurrent(false);
                  }}
                  className="mt-1 text-purple-600 focus:ring-0 cursor-pointer"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      Split Game into New Part / Chapter
                    </span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      Part {games.length + 1}
                    </span>
                  </div>
                  <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                    Finalizes <strong>{currentGameName}</strong> now for{" "}
                    {isChatOnlyMode ? "chat slicing" : "stitching"} and immediately starts the
                    next part, preserving the transition buffer.
                  </p>
                </div>
              </div>
            </label>

            {/* 2B: End Current & Await Next Category */}
            <label
              className={`block p-3.5 rounded-xl border transition-all cursor-pointer ${
                spliceAction === "await_next_game" && !awaitSubsumeCurrent
                  ? "border-purple-500/70 bg-purple-950/25 shadow-sm shadow-purple-500/10"
                  : "border-white/10 bg-white/[0.03] hover:border-white/20"
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="radio"
                  name="splice_action"
                  value="await_next_game"
                  checked={spliceAction === "await_next_game" && !awaitSubsumeCurrent}
                  onChange={() => {
                    setSpliceAction("await_next_game");
                    setAwaitSubsumeCurrent(false);
                  }}
                  className="mt-1 text-purple-600 focus:ring-0 cursor-pointer"
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      End Current &amp; Await Next Category
                    </span>
                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                      Fallback: {fallbackNextName}
                    </span>
                  </div>
                  <p className="text-xs text-gray-400 mt-1 leading-relaxed">
                    Finalizes and {isChatOnlyMode ? "slices" : "stitches"}{" "}
                    <strong>{lastSegmentName}</strong> right now, starts a new pending segment,
                    and automatically renames it when Twitch switches categories.
                  </p>

                  {spliceAction === "await_next_game" && !awaitSubsumeCurrent && (
                    <div
                      className="mt-3 pt-3 border-t border-white/10 space-y-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-xs text-gray-300 font-medium">
                          Leading Buffer Override (min):
                        </span>
                        <input
                          type="number"
                          min="0"
                          max="120"
                          step="0.5"
                          value={awaitLeadingBufferInput}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setAwaitLeadingBufferInput(e.target.value)}
                          onBlur={(e) => {
                            const v = parseFloat(e.target.value);
                            const clamped = Number.isFinite(v)
                              ? Math.max(0, Math.min(120, v))
                              : defaultBufMins * 2;
                            setAwaitLeadingBufferInput(String(clamped));
                          }}
                          className="w-20 px-2 py-1 text-xs text-center rounded bg-black/40 border border-white/20 text-white font-mono tabular-nums focus:outline-none focus:border-purple-500"
                        />
                        <span className="text-[11px] text-gray-400 font-mono tabular-nums">
                          (Default: {defaultBufMins * 2}m
                          {!isChatOnlyMode
                            ? ` • ~${Math.round(effectiveLeadMins * 30)} chunks`
                            : ""}
                          )
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-400 leading-relaxed tabular-nums">
                        Retains the last <strong>{effectiveLeadMins}m</strong> before now as
                        leading {isChatOnlyMode ? "chat" : "footage"} for the incoming game.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </label>
          </div>
        )}

        {/* Tab 3: Extract Clip */}
        {activeTab === "extract_clip" && (
          <div className="p-4 rounded-xl border border-purple-500/40 bg-purple-950/15 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-blue-400" />
                <span className="text-sm font-semibold text-white">
                  Extract Standalone Highlight / Clip
                </span>
              </div>
              <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/30">
                Non-destructive
              </span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Exports a standalone {mediaNoun} clip right now. The live recording continues
              untouched without splitting the master game segment.
            </p>

            <div className="grid grid-cols-2 gap-2 text-xs">
              <label
                className={`flex items-center gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                  clipScope === "custom_duration"
                    ? "border-purple-500/60 bg-purple-500/10 text-white"
                    : "border-white/10 bg-black/30 text-gray-300 hover:border-white/20"
                }`}
              >
                <input
                  type="radio"
                  name="clip_scope"
                  value="custom_duration"
                  checked={clipScope === "custom_duration"}
                  onChange={() => setClipScope("custom_duration")}
                  className="text-purple-600 focus:ring-0"
                />
                <span className="font-medium">Last X minutes</span>
              </label>

              <label
                className={`flex items-center gap-2 p-2.5 rounded-lg border cursor-pointer transition-colors tabular-nums ${
                  clipScope === "whole_game"
                    ? "border-purple-500/60 bg-purple-500/10 text-white"
                    : "border-white/10 bg-black/30 text-gray-300 hover:border-white/20"
                }`}
              >
                <input
                  type="radio"
                  name="clip_scope"
                  value="whole_game"
                  checked={clipScope === "whole_game"}
                  onChange={() => setClipScope("whole_game")}
                  className="text-purple-600 focus:ring-0"
                />
                <span className="font-medium">
                  Whole game (~{currentGameDurationMins}m)
                </span>
              </label>
            </div>

            {clipScope === "custom_duration" && (
              <div className="space-y-2.5 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-gray-400">Duration:</span>
                  <button
                    type="button"
                    onClick={() =>
                      setClipMinutes((prev) =>
                        Math.max(0.5, Number((prev - 0.5).toFixed(1)))
                      )
                    }
                    className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-white font-mono tabular-nums text-xs font-bold transition-colors cursor-pointer"
                  >
                    -0.5m
                  </button>
                  <input
                    type="number"
                    min="0.5"
                    max="180"
                    step="0.5"
                    value={clipMinutes}
                    onChange={(e) =>
                      setClipMinutes(
                        Math.max(
                          0.5,
                          Math.min(180, parseFloat(e.target.value) || 0.5)
                        )
                      )
                    }
                    className="w-20 px-2.5 py-1 text-xs text-center rounded bg-black/40 border border-white/20 text-white font-mono tabular-nums focus:outline-none focus:border-purple-500"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setClipMinutes((prev) =>
                        Math.min(180, Number((prev + 0.5).toFixed(1)))
                      )
                    }
                    className="px-2 py-1 rounded bg-white/10 hover:bg-white/20 text-white font-mono tabular-nums text-xs font-bold transition-colors cursor-pointer"
                  >
                    +0.5m
                  </button>
                  <span className="text-[11px] text-gray-400 font-mono tabular-nums">
                    ({Math.round(clipMinutes * 60)}s
                    {!isChatOnlyMode
                      ? ` • ~${Math.round(clipMinutes * 30)} chunks`
                      : ""}
                    )
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {[2, 5, 10, 15, 30].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setClipMinutes(preset)}
                      className={`px-2 py-0.5 rounded text-[11px] font-mono tabular-nums border transition-colors cursor-pointer ${
                        clipMinutes === preset
                          ? "bg-purple-500/25 border-purple-500/50 text-purple-200"
                          : "bg-white/5 border-white/10 text-gray-400 hover:text-white"
                      }`}
                    >
                      {preset}m
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Live Preview Summary */}
        <div className="p-3 rounded-xl bg-purple-950/30 border border-purple-500/20 text-xs text-purple-200 flex items-start gap-2 tabular-nums">
          <span className="font-bold text-purple-400 shrink-0">Summary:</span>
          <div className="leading-relaxed">
            {spliceAction === "prepend_previous" && eligiblePrevGame && (
              <span>
                {eligiblePrevGame.isExported ? (
                  <>
                    Will cancel any active render/composite on{" "}
                    <strong>{eligiblePrevGame.gameName}</strong>, then losslessly join its
                    exported {isChatOnlyMode ? "chat" : "MP4"} onto the front of{" "}
                    <strong>{currentGameName}</strong> with unified chat when{" "}
                    <strong>{currentGameName}</strong> finishes, and delete the superseded
                    dead files.
                  </>
                ) : (
                  <>
                    Will absorb all ~
                    <strong>{formatSegmentDurationShort(eligiblePrevDurationSec)}</strong>{" "}
                    of <strong>{eligiblePrevGame.gameName}</strong> directly into{" "}
                    <strong>{currentGameName}</strong> as one seamless segment with zero
                    extra disk work.
                  </>
                )}
              </span>
            )}
            {spliceAction === "prepend_previous" && !eligiblePrevGame && (
              <span>
                No eligible prior segment is available to prepend in this session.
              </span>
            )}
            {spliceAction === "append_previous" && (
              <span>
                Will export extra {mediaNoun} up to now as an extension file for{" "}
                <strong>{immediatePrevGame?.gameName}</strong>, then advance{" "}
                <strong>{currentGameName}</strong>&apos;s start point.
              </span>
            )}
            {spliceAction === "extract_clip" && clipScope === "whole_game" && (
              <span>
                Will export a standalone ~
                <strong>{currentGameDurationMins}m</strong> {mediaNoun} clip of{" "}
                <strong>{currentGameName}</strong> up to now. The live recording continues
                without interruption.
              </span>
            )}
            {spliceAction === "extract_clip" && clipScope === "custom_duration" && (
              <span>
                Will extract a standalone <strong>{clipMinutes}m</strong> {mediaNoun} clip
                of <strong>{currentGameName}</strong> ending now. The live recording
                continues without interruption.
              </span>
            )}
            {spliceAction === "split_new_part" && (
              <span>
                Will finalize <strong>{currentGameName}</strong> (Segment{" "}
                {games.length || 1}) and immediately begin Part {games.length + 1} with
                leading buffer preserved.
              </span>
            )}
            {spliceAction === "await_next_game" && !awaitSubsumeCurrent && (
              <span>
                Will finalize and {isChatOnlyMode ? "slice" : "stitch"}{" "}
                <strong>{lastSegmentName}</strong> now, retain a{" "}
                <strong>{effectiveLeadMins}m</strong> leading buffer for the new segment
                (labeled <strong>{fallbackNextName}</strong>), and rename it when Twitch
                updates.
              </span>
            )}
            {spliceAction === "await_next_game" && awaitSubsumeCurrent && (
              <span>
                Will keep all ~<strong>{currentGameDurationMins}m</strong> of{" "}
                <strong>{lastSegmentName}</strong> in one continuous segment without
                splitting, and rename the entire segment once Twitch updates.
              </span>
            )}
          </div>
        </div>

        {/* Modal Actions */}
        <div className="flex items-center justify-end gap-3 pt-3 border-t border-white/10">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg text-sm font-semibold text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isExecuteDisabled}
            onClick={() => {
              onExecute(
                channel,
                spliceAction,
                clipScope,
                clipMinutes,
                effectiveLeadMins,
                spliceAction === "await_next_game" && awaitSubsumeCurrent
              );
            }}
            className="px-4 py-2 rounded-lg text-sm font-semibold text-white bg-purple-600 hover:bg-purple-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shadow-md shadow-purple-900/30 cursor-pointer"
          >
            {executeButtonLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
