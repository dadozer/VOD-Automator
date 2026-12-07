import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clapperboard,
  Clock,
  Download,
  Folder,
  Gamepad2,
  Layers,
  MessageSquare,
  Minus,
  Pause,
  PauseCircle,
  Play,
  RefreshCw,
  Scissors,
  Trash2,
  X,
} from "lucide-react";
import type { ActiveTask, PipelineStageState } from "../types";

interface TaskQueuePanelProps {
  activeTasks: ActiveTask[];
  pendingTaskActions: Record<string, string>;
  isDismissingCompleted: boolean;
  processingQueuePaused?: boolean;
  queuedHeavyJobsCount?: number;
  isTogglingQueuePause?: boolean;
  onToggleQueuePause?: () => void;
  onPauseTask?: (taskId: string) => void;
  onResumeTask?: (taskId: string) => void;
  onTaskAction: (taskId: string, action: string) => void;
  onConfirmCancelRender: (task: ActiveTask) => void;
  onDismissCompleted: () => void;
}

function parsePercent(text?: string, explicitPercent?: number | null): number | null {
  if (typeof explicitPercent === "number" && Number.isFinite(explicitPercent)) {
    return Math.min(100, Math.max(0, explicitPercent));
  }
  const match = text?.match(/(\d+(?:\.\d+)?)%/);
  if (!match) return null;
  const parsed = parseFloat(match[1]);
  return Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : null;
}

function formatSegmentDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.max(1, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function getRunningBadgeLabel(
  task: ActiveTask,
  activeStage?: PipelineStageState
): string {
  const detailLower = (activeStage?.detail || task.progressText || "").toLowerCase();
  if (detailLower.includes("finalizing")) return "Finalizing";

  if (activeStage) {
    if (activeStage.key === "remux") {
      if (detailLower.includes("slicing chat") || detailLower.includes("compiling chat")) {
        return "Slicing Chat";
      }
      return "Remuxing";
    }
    if (activeStage.key === "chat_render") return "Rendering Chat";
    if (activeStage.key === "composite") return "Compositing";
  }

  const nameLower = task.name.toLowerCase();
  if (nameLower.includes("compositing")) return "Compositing";
  if (nameLower.includes("stitch") || nameLower.includes("remux")) return "Remuxing";
  if (nameLower.includes("render")) return "Rendering";
  if (nameLower.includes("backfill")) return "Backfilling";
  return "Processing";
}

function renderStageIcon(stage: PipelineStageState) {
  switch (stage.status) {
    case "success":
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
    case "running":
      return <RefreshCw className="w-3.5 h-3.5 text-purple-400 animate-spin shrink-0" />;
    case "paused":
      return <PauseCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
    case "error":
      return <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />;
    case "cancelled":
      return <X className="w-3.5 h-3.5 text-gray-500 shrink-0" />;
    case "skipped":
      return <Minus className="w-3.5 h-3.5 text-gray-600 shrink-0" />;
    default:
      return (
        <span
          className="w-3.5 h-3.5 rounded-full border border-white/20 shrink-0 inline-block"
          aria-hidden="true"
        />
      );
  }
}

export const TaskQueuePanel: React.FC<TaskQueuePanelProps> = ({
  activeTasks = [],
  pendingTaskActions,
  isDismissingCompleted,
  processingQueuePaused = false,
  queuedHeavyJobsCount = 0,
  isTogglingQueuePause = false,
  onToggleQueuePause,
  onPauseTask,
  onResumeTask,
  onTaskAction,
  onConfirmCancelRender,
  onDismissCompleted,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const safeTasks = Array.isArray(activeTasks) ? activeTasks : [];

  const hasExpiringTasks = safeTasks.some(
    (t) => Boolean(t.expiresAt && t.expiresAt > nowMs)
  );

  useEffect(() => {
    if (!hasExpiringTasks) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasExpiringTasks]);

  if (safeTasks.length === 0) {
    return null;
  }

  const totalCount = safeTasks.length;
  const completedCount = activeTasks.filter(
    (t) =>
      t.status !== "running" &&
      t.status !== "paused" &&
      (t.status === "success" ||
        !t.actionRequired ||
        (t.actions && t.actions.some((a) => a.value === "dismiss")))
  ).length;
  const actionRequiredCount = activeTasks.filter(
    (t) =>
      t.actionRequired &&
      t.status !== "success" &&
      t.status !== "running" &&
      t.status !== "paused" &&
      !t.id.startsWith("render_") &&
      !t.activeRenderTaskId &&
      !t.activeCompositeTaskId
  ).length;
  const hasActiveOrPausedProcessing = activeTasks.some(
    (t) =>
      (t.status === "running" || t.status === "paused") &&
      (t.id.startsWith("render_") ||
        t.id.startsWith("composite_") ||
        Boolean(t.activeRenderTaskId) ||
        Boolean(t.activeCompositeTaskId) ||
        Boolean(t.pipelineStages && t.pipelineStages.length > 0))
  );
  const showQueuePauseControl =
    Boolean(onToggleQueuePause) && (processingQueuePaused || hasActiveOrPausedProcessing);

  return (
    <div className="bg-[#111113] border border-white/10 rounded-xl overflow-hidden shadow-md">
      {/* Panel Header */}
      <div className="px-4 py-3 border-b border-white/5 bg-white/[0.02] flex items-center justify-between flex-wrap gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-purple-500/10 border border-purple-500/20 flex items-center justify-center">
            <Layers className="w-4 h-4 text-purple-400" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-base font-bold text-white tracking-tight">
                Activity &amp; Task Queue
              </h3>
              <span className="text-xs px-2 py-0.5 rounded-full bg-white/10 text-gray-300 font-mono tabular-nums">
                {totalCount}
              </span>
              {processingQueuePaused && (
                <span className="inline-flex items-center gap-1 text-xs px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/35 text-amber-300 font-semibold tabular-nums">
                  <PauseCircle className="w-3 h-3" />
                  <span>
                    Queue Paused
                    {queuedHeavyJobsCount > 0 ? ` · ${queuedHeavyJobsCount} held` : ""}
                  </span>
                </span>
              )}
              {actionRequiredCount > 0 && (
                <span className="text-xs px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 font-medium tabular-nums">
                  {actionRequiredCount} action{actionRequiredCount > 1 ? "s" : ""} needed
                </span>
              )}
            </div>
            <p className="text-xs text-gray-400 mt-0.5">
              Live background exports, segment remuxing, chat rendering, and compositing
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {showQueuePauseControl && (
            <button
              type="button"
              onClick={onToggleQueuePause}
              disabled={isTogglingQueuePause}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all cursor-pointer ${
                processingQueuePaused
                  ? "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-500/40"
                  : "bg-white/5 hover:bg-white/10 text-gray-300 border-white/10 hover:border-amber-500/35"
              } ${isTogglingQueuePause ? "opacity-60 cursor-wait" : ""}`}
              title={
                processingQueuePaused
                  ? "Resume paused processing jobs and allow queued chat renders / GPU composites to start"
                  : "Finish the currently running stage cleanly, then pause before starting the next queued chat render or GPU composite"
              }
            >
              {isTogglingQueuePause ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-300" />
              ) : processingQueuePaused ? (
                <Play className="w-3.5 h-3.5 fill-current text-amber-300" />
              ) : (
                <Pause className="w-3.5 h-3.5 text-amber-300" />
              )}
              <span>{processingQueuePaused ? "Resume Queue" : "Pause Queue"}</span>
            </button>
          )}

          {completedCount > 0 && (
            <button
              type="button"
              onClick={onDismissCompleted}
              disabled={isDismissingCompleted}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 hover:border-white/20 transition-all cursor-pointer tabular-nums"
              title="Clear all completed tasks"
            >
              {isDismissingCompleted ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-purple-400" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
              )}
              <span>Dismiss Completed ({completedCount})</span>
            </button>
          )}
        </div>
      </div>

      {/* Task Cards */}
      <div className="p-3 space-y-2.5">
        {activeTasks.map((task) => {
          const isPending = Boolean(pendingTaskActions[task.id]);
          const isSuccess = task.status === "success";
          const isError = task.status === "error";
          const isCancelled = task.status === "cancelled";
          const isWarning = task.status === "warning";
          const isRunning = task.status === "running";
          const isPaused = task.status === "paused";
          const isActionReq = Boolean(
            task.actionRequired &&
              !isSuccess &&
              !isRunning &&
              !isPaused &&
              !task.id.startsWith("render_") &&
              !task.activeRenderTaskId &&
              !task.activeCompositeTaskId
          );

          const pipelineStages =
            task.pipelineStages && task.pipelineStages.length > 0
              ? task.pipelineStages
              : null;
          const activeStage = pipelineStages?.find(
            (s) => s.status === "running" || s.status === "paused"
          );

          const isHeavyStageTask = Boolean(
            task.id.startsWith("render_") ||
              task.id.startsWith("composite_") ||
              task.activeRenderTaskId ||
              task.activeCompositeTaskId
          );

          const showPauseControl = Boolean(
            isHeavyStageTask &&
              ((isPaused && onResumeTask) ||
                (isRunning &&
                  onPauseTask &&
                  (task.canPause || Boolean(task.pauseDisabledReason))))
          );
          const isPausingTransition =
            task.pauseTransition === "pausing" ||
            pendingTaskActions[task.id] === "pause";
          const isResumingTransition =
            task.pauseTransition === "resuming" ||
            pendingTaskActions[task.id] === "resume";

          const showAutoDeleteToggle = Boolean(
            (isRunning || isPaused) &&
              typeof task.autoDeleteInputs === "boolean" &&
              (task.id.startsWith("composite_") || Boolean(task.activeCompositeTaskId))
          );

          // For non-prompt cards, replace redundant "Dismiss" / "Close" text buttons with a crisp header X icon.
          const visibleActions = (task.actions || []).filter((action) => {
            if (isActionReq) return true;
            return action.value !== "dismiss" && action.value !== "close";
          });
          const showHeaderDismissIcon = !isRunning && !isPaused && !isActionReq;

          const legacyPercentVal = !pipelineStages
            ? parsePercent(task.progressText)
            : null;
          const isLegacyFinalizing = Boolean(
            isRunning &&
              !pipelineStages &&
              task.progressText?.toLowerCase().includes("finalizing")
          );

          const cardToneClass = isPaused
            ? "bg-amber-500/[0.04] border-amber-500/30 shadow-sm shadow-amber-950/20"
            : isActionReq
            ? "bg-amber-500/[0.04] border-amber-500/25"
            : isRunning
            ? "bg-[#151519] border-purple-500/25 shadow-sm shadow-purple-950/20"
            : isSuccess
            ? "bg-[#141616] border-emerald-500/20"
            : isError
            ? "bg-red-500/[0.03] border-red-500/25"
            : isWarning
            ? "bg-amber-500/[0.03] border-amber-500/20"
            : "bg-[#151518] border-white/[0.08]";

          return (
            <div
              key={task.id}
              className={`rounded-xl border px-4 py-3.5 transition-colors ${cardToneClass}`}
            >
              {/* Card Header Row */}
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                {/* Left Identity */}
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {isRunning && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-purple-500/15 border border-purple-500/30 text-purple-300 text-[11px] font-semibold uppercase tracking-wider">
                        <RefreshCw className="w-3 h-3 animate-spin text-purple-400" />
                        {getRunningBadgeLabel(task, activeStage)}
                      </span>
                    )}
                    {isPaused && (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[11px] font-semibold uppercase tracking-wider">
                        <PauseCircle className="w-3 h-3 text-amber-400" />
                        Paused
                      </span>
                    )}
                    {isActionReq && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[11px] font-semibold uppercase tracking-wider">
                        <AlertCircle className="w-3 h-3" />
                        Action Required
                      </span>
                    )}
                    {isSuccess && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-semibold uppercase tracking-wider">
                        <CheckCircle2 className="w-3 h-3" />
                        Completed
                      </span>
                    )}
                    {isError && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-red-500/15 border border-red-500/30 text-red-300 text-[11px] font-semibold uppercase tracking-wider">
                        <AlertTriangle className="w-3 h-3" />
                        Error
                      </span>
                    )}
                    {isCancelled && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-white/[0.06] border border-white/15 text-gray-300 text-[11px] font-semibold uppercase tracking-wider">
                        <X className="w-3 h-3" />
                        Cancelled
                      </span>
                    )}
                    {isWarning && !isActionReq && (
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[11px] font-semibold uppercase tracking-wider">
                        <AlertTriangle className="w-3 h-3" />
                        Notice
                      </span>
                    )}

                    {task.channelLogin && (
                      <span className="text-xs font-mono font-medium text-gray-300 bg-white/[0.06] px-2 py-0.5 rounded border border-white/[0.07]">
                        @{task.channelLogin}
                      </span>
                    )}

                    <h4 className="text-sm sm:text-base font-bold text-white tracking-tight truncate">
                      {task.name}
                    </h4>

                    {typeof task.segmentDurationSec === "number" &&
                      task.segmentDurationSec > 0 && (
                        <span
                          className="text-xs font-mono tabular-nums text-gray-400 shrink-0"
                          title="Segment length"
                        >
                          · {formatSegmentDuration(task.segmentDurationSec)}
                        </span>
                      )}
                  </div>

                  {/* Standard (non-pipeline) progress subtitle + bar */}
                  {!pipelineStages && (
                    <>
                      <p className="text-xs sm:text-sm text-gray-400 font-mono tabular-nums flex flex-wrap items-center gap-2">
                        <span>{task.progressText}</span>
                        {task.expiresAt && task.expiresAt > nowMs && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-mono tabular-nums font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30 animate-pulse">
                            <Clock className="w-3 h-3" />
                            Auto-selecting in{" "}
                            {Math.max(1, Math.round((task.expiresAt - nowMs) / 1000))}s
                          </span>
                        )}
                      </p>

                      {(isRunning || isPaused) && legacyPercentVal !== null && (
                        <div className="pt-1 max-w-md">
                          <div className="h-1.5 w-full bg-white/[0.08] rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${
                                isPaused
                                  ? "bg-gradient-to-r from-amber-500 to-amber-400"
                                  : `bg-gradient-to-r from-purple-500 to-purple-400 ${
                                      isLegacyFinalizing ? "animate-pulse" : ""
                                    }`
                              }`}
                              style={{ width: `${legacyPercentVal}%` }}
                            />
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Right Controls */}
                {(showPauseControl ||
                  showAutoDeleteToggle ||
                  visibleActions.length > 0 ||
                  showHeaderDismissIcon) && (
                  <div className="flex flex-wrap items-center gap-2 self-start md:self-center shrink-0">
                    {showPauseControl && (
                      isPaused ? (
                        <button
                          type="button"
                          disabled={isPending || isResumingTransition}
                          onClick={() => onResumeTask?.(task.id)}
                          title="Resume this paused job (and unpause the processing queue)"
                          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold rounded-lg border transition-all cursor-pointer bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border-amber-500/40 ${
                            isPending || isResumingTransition ? "opacity-60 cursor-wait" : ""
                          }`}
                        >
                          {isResumingTransition ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Play className="w-3.5 h-3.5 fill-current" />
                          )}
                          <span>{isResumingTransition ? "Resuming..." : "Resume"}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={!task.canPause || isPending || isPausingTransition}
                          onClick={() => {
                            if (task.canPause) {
                              onPauseTask?.(task.id);
                            }
                          }}
                          title={
                            !task.canPause
                              ? task.pauseDisabledReason || "Pause is temporarily unavailable"
                              : "Pause this job and hold queued processing so CPU and GPU stay idle"
                          }
                          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold rounded-lg border transition-all ${
                            !task.canPause
                              ? "bg-white/[0.03] text-gray-500 border-white/10 opacity-60 cursor-not-allowed"
                              : "bg-amber-500/10 hover:bg-amber-500/20 text-amber-200 border-amber-500/35 cursor-pointer"
                          } ${isPending || isPausingTransition ? "opacity-60 cursor-wait" : ""}`}
                        >
                          {isPausingTransition ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Pause className="w-3.5 h-3.5" />
                          )}
                          <span>{isPausingTransition ? "Pausing..." : "Pause"}</span>
                        </button>
                      )
                    )}
                    {showAutoDeleteToggle && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => onTaskAction(task.id, "toggle_auto_delete")}
                        title={
                          task.autoDeleteInputs
                            ? "Auto-delete ON: Source gameplay video & rendered chat video will be deleted after verified export (chat .json preserved). Click to keep source files."
                            : "Auto-delete OFF: Source gameplay video & rendered chat video will be kept after export. Click to auto-delete inputs once verified."
                        }
                        className={`inline-flex items-center gap-2 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-all cursor-pointer ${
                          task.autoDeleteInputs
                            ? "bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border-amber-500/40"
                            : "bg-white/5 hover:bg-white/10 text-gray-300 border-white/10"
                        } ${isPending ? "opacity-60 cursor-not-allowed" : ""}`}
                      >
                        <Trash2
                          className={`w-3.5 h-3.5 ${
                            task.autoDeleteInputs ? "text-amber-300" : "text-gray-400"
                          }`}
                        />
                        <span>Auto-delete inputs</span>
                        <span
                          className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                            task.autoDeleteInputs ? "bg-amber-500" : "bg-white/15"
                          }`}
                        >
                          <span
                            className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                              task.autoDeleteInputs ? "translate-x-3.5" : "translate-x-0.5"
                            }`}
                          />
                        </span>
                      </button>
                    )}

                    {visibleActions.map((action) => {
                      const isActionPending =
                        pendingTaskActions[task.id] === action.value;
                      const isPrimary =
                        action.value === "render_chat" ||
                        action.value === "open_compositor" ||
                        action.value === "yes" ||
                        action.value === "retry_stitch" ||
                        action.value === "backfill_full" ||
                        action.value === "resume_vod_backfill";
                      const isHighlight =
                        action.value === "backfill_current_game" ||
                        action.value === "resume_stitch_gap";
                      const isCancel =
                        action.value === "cancel_render" || action.value === "cancel";
                      const isDismiss =
                        action.value === "dismiss" ||
                        action.value === "close" ||
                        action.value === "no" ||
                        action.value === "backfill_none";
                      const isOpenFolder = action.value === "open_folder";
                      const isCancelRenderAction =
                        action.value === "cancel_render" ||
                        (action.value === "cancel" &&
                          (task.id.startsWith("render_") ||
                            Boolean(task.activeRenderTaskId)));

                      return (
                        <button
                          key={action.value}
                          type="button"
                          disabled={isPending}
                          title={
                            isOpenFolder
                              ? task.exportFolderPath
                                ? "Open composite export folder"
                                : "Open recording folder"
                              : undefined
                          }
                          onClick={() => {
                            if (isCancelRenderAction) {
                              onConfirmCancelRender(task);
                            } else {
                              onTaskAction(task.id, action.value);
                            }
                          }}
                          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs sm:text-sm font-semibold rounded-lg transition-all border cursor-pointer ${
                            isPrimary
                              ? "bg-purple-600 hover:bg-purple-500 text-white border-purple-500/40 shadow-sm shadow-purple-900/20"
                              : isHighlight
                              ? "bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border-purple-500/40"
                              : isCancel
                              ? "bg-red-500/10 hover:bg-red-500/20 text-red-300 hover:text-red-200 border-red-500/30"
                              : isDismiss
                              ? "bg-white/5 hover:bg-white/10 text-gray-400 hover:text-white border-white/10"
                              : "bg-white/[0.06] hover:bg-white/[0.12] text-gray-200 border-white/10"
                          } ${isPending ? "opacity-60 cursor-not-allowed" : ""}`}
                        >
                          {isActionPending ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : action.value === "backfill_full" ||
                            action.value === "resume_vod_backfill" ? (
                            <Download className="w-3.5 h-3.5" />
                          ) : action.value === "backfill_current_game" ? (
                            <Gamepad2 className="w-3.5 h-3.5" />
                          ) : action.value === "resume_stitch_gap" ? (
                            <Scissors className="w-3.5 h-3.5" />
                          ) : isPrimary && action.value === "render_chat" ? (
                            <MessageSquare className="w-3.5 h-3.5" />
                          ) : action.value === "open_compositor" ? (
                            <Clapperboard className="w-3.5 h-3.5" />
                          ) : isPrimary && action.value === "yes" ? (
                            <Play className="w-3.5 h-3.5 fill-current" />
                          ) : isPrimary && action.value === "retry_stitch" ? (
                            <RefreshCw className="w-3.5 h-3.5" />
                          ) : isOpenFolder ? (
                            <Folder className="w-3.5 h-3.5" />
                          ) : isCancel || isDismiss ? (
                            <X className="w-3.5 h-3.5" />
                          ) : null}
                          <span>{action.label}</span>
                        </button>
                      );
                    })}

                    {showHeaderDismissIcon && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => onTaskAction(task.id, "dismiss")}
                        className="w-8 h-8 flex items-center justify-center rounded-lg bg-white/[0.04] hover:bg-white/[0.12] text-gray-400 hover:text-white border border-white/10 transition-colors cursor-pointer disabled:opacity-50"
                        title="Dismiss task"
                        aria-label="Dismiss task"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Option A: Stacked Pipeline Stage Rows */}
              {pipelineStages && (
                <div className="mt-3 pt-2.5 border-t border-white/[0.07] space-y-1">
                  {pipelineStages.map((stage) => {
                    const isStageRunning = stage.status === "running";
                    const isStagePaused = stage.status === "paused";
                    const isStageError = stage.status === "error";
                    const isStageMuted =
                      stage.status === "pending" ||
                      stage.status === "skipped" ||
                      stage.status === "cancelled";
                    const stagePercent =
                      isStageRunning || isStagePaused
                        ? parsePercent(stage.detail, stage.percent)
                        : null;
                    const isStageFinalizing = Boolean(
                      isStageRunning &&
                        stage.detail?.toLowerCase().includes("finalizing")
                    );

                    return (
                      <div
                        key={stage.key}
                        className={`rounded-lg transition-colors ${
                          isStagePaused
                            ? "bg-amber-500/[0.07] border border-amber-500/25 px-3 py-2"
                            : isStageRunning
                            ? "bg-purple-500/[0.07] border border-purple-500/20 px-3 py-2"
                            : isStageError
                            ? "bg-red-500/[0.05] border border-red-500/15 px-3 py-1.5"
                            : "px-3 py-1.5"
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 sm:gap-4">
                          <div className="flex items-center gap-2 shrink-0">
                            {renderStageIcon(stage)}
                            <span
                              className={`text-xs sm:text-[13px] font-semibold ${
                                isStagePaused
                                  ? "text-amber-100"
                                  : isStageRunning
                                  ? "text-white"
                                  : isStageError
                                  ? "text-red-200"
                                  : isStageMuted
                                  ? "text-gray-500"
                                  : "text-gray-200"
                              }`}
                            >
                              {stage.label}
                            </span>
                          </div>

                          <div
                            className={`text-xs font-mono tabular-nums sm:text-right min-w-0 break-words ${
                              isStagePaused
                                ? "text-amber-200/90"
                                : isStageRunning
                                ? "text-purple-200"
                                : isStageError
                                ? "text-red-300"
                                : isStageMuted
                                ? "text-gray-500"
                                : "text-gray-400"
                            }`}
                          >
                            {stage.detail}
                          </div>
                        </div>

                        {(isStageRunning || isStagePaused) && stagePercent !== null && (
                          <div className="mt-2">
                            <div className="h-1.5 w-full bg-white/[0.08] rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-300 ${
                                  isStagePaused
                                    ? "bg-gradient-to-r from-amber-500 to-amber-400"
                                    : `bg-gradient-to-r from-purple-500 via-purple-400 to-fuchsia-400 ${
                                        isStageFinalizing ? "animate-pulse" : ""
                                      }`
                                }`}
                                style={{ width: `${stagePercent}%` }}
                              />
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
