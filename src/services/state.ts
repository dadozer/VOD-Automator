import fs from "fs";
import path from "path";
import {
  ActiveTask,
  ActiveDownloadSession,
  CaptureMode,
  Config,
  LogVerbosity,
  PipelineStageKey,
  PipelineStageState,
  TaskStatus,
} from "../types";
import {
  PROJECT_ROOT,
  CONFIG_FILE,
  CONFIG_BAK_FILE,
  DEFAULT_TWITCH_BROWSER_CLIENT_ID,
  LEGACY_TWITCH_BROWSER_CLIENT_ID,
  cleanChannelName,
  normalizeConfigSavePath,
  resolveSavePathFromRoot,
  normalizeConfigExportPath,
  resolveExportPathFromRoot,
  normalizeLogVerbosity,
  sanitizeCompositorConfig,
  sanitizeCompositorLayout,
  resolveCompositorProfileForGame,
  resolveTdExecutablePath,
  defaultConfig,
  normalizeGameSlug,
  resolveChatRenderDimensionsForGame,
  resolveChatRenderDimensionsForChatFile,
  loadConfigFromDisk,
  saveConfigToDiskAtomic,
} from "./configRepository";
import {
  STATE_FILE,
  TASK_TTL_MS,
  serializeDownloadedSegments,
  deserializeDownloadedSegments,
  SessionJournalRepository,
} from "./sessionRepository";
import { emitConfigDelta, emitLogLine, emitTasksDelta } from "./eventBus";

export {
  PROJECT_ROOT,
  CONFIG_FILE,
  CONFIG_BAK_FILE,
  STATE_FILE,
  TASK_TTL_MS,
  DEFAULT_TWITCH_BROWSER_CLIENT_ID,
  LEGACY_TWITCH_BROWSER_CLIENT_ID,
  cleanChannelName,
  normalizeConfigSavePath,
  normalizeConfigExportPath,
  normalizeLogVerbosity,
  sanitizeCompositorConfig,
  sanitizeCompositorLayout,
  defaultConfig,
  normalizeGameSlug,
  serializeDownloadedSegments,
  deserializeDownloadedSegments,
};

export const LOG_FILE = path.join(PROJECT_ROOT, "system.log");
export const LOG_ROTATED_FILE = path.join(PROJECT_ROOT, "system.log.1");
export const MAX_LOG_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB max system.log before rotation

/**
 * Formats a Date, epoch ms, or ISO timestamp into host local YYYY-MM-DD.
 * Bare YYYY-MM-DD strings are returned unchanged to avoid UTC-midnight day shifts.
 */
export function formatLocalDateYYYYMMDD(dateInput?: Date | string | number): string {
  if (typeof dateInput === "string") {
    const trimmed = dateInput.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
  }
  const parsed =
    dateInput === undefined || dateInput === null || dateInput === ""
      ? new Date()
      : dateInput instanceof Date
      ? dateInput
      : new Date(dateInput);
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export const state = {
  config: {
    ...defaultConfig,
    chatRender: { ...defaultConfig.chatRender! },
    compositor: sanitizeCompositorConfig(defaultConfig.compositor),
  } as Config,
  monitoringInterval: null as NodeJS.Timeout | null,
  activeTasks: {} as Record<string, ActiveTask>,
  activeProcesses: {} as Record<string, any>,
  activeDownloadSessions: {} as Record<string, ActiveDownloadSession>,
  logs: [] as string[],
  monitoredChannels: [] as string[],
  lastCheckTime: null as number | null,
  hasLoggedInitialCheck: false,
};

const sessionJournal = new SessionJournalRepository(() => ({
  activeDownloadSessions: state.activeDownloadSessions,
  activeTasks: state.activeTasks,
}));

export function getResolvedSavePath(configuredPath?: string): string {
  return resolveSavePathFromRoot(configuredPath !== undefined ? configuredPath : state.config?.savePath);
}

export function getResolvedExportPath(configuredPath?: string): string {
  return resolveExportPathFromRoot(
    configuredPath !== undefined ? configuredPath : state.config?.compositor?.exportPath
  );
}

export function getCompositorProfileForGame(gameName?: string | null) {
  return resolveCompositorProfileForGame(state.config, gameName);
}

export function resolveTdPath(configuredTdPath?: string): string {
  return resolveTdExecutablePath(configuredTdPath !== undefined ? configuredTdPath : state.config?.tdPath);
}

export function getChatRenderDimensionsForGame(
  gameName?: string | null,
  filename?: string | null
): { width: number; height: number; matchedProfile?: string; isCustomProfile: boolean } {
  return resolveChatRenderDimensionsForGame(state.config, gameName, filename);
}

export function getChatRenderDimensionsForChatFile(
  chatFilePath: string,
  fallbackGameName?: string | null
): { width: number; height: number; gameName: string; matchedProfile?: string; isCustomProfile: boolean } {
  return resolveChatRenderDimensionsForChatFile(state.config, chatFilePath, fallbackGameName);
}

let logCheckCounter = 0;
let isRotatingLog = false;

export function checkAndRotateLogFile(): void {
  if (isRotatingLog) return;
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const stats = fs.statSync(LOG_FILE);
    if (stats.size >= MAX_LOG_SIZE_BYTES) {
      isRotatingLog = true;
      try {
        if (fs.existsSync(LOG_ROTATED_FILE)) {
          try {
            fs.unlinkSync(LOG_ROTATED_FILE);
          } catch {}
        }
        fs.renameSync(LOG_FILE, LOG_ROTATED_FILE);
        const header = `[${new Date().toISOString()}] [Log Rotation] Previous log rotated to system.log.1 (reached ${(stats.size / (1024 * 1024)).toFixed(1)}MB threshold)\n`;
        fs.writeFileSync(LOG_FILE, header, "utf-8");
      } finally {
        isRotatingLog = false;
      }
    }
  } catch (err) {
    isRotatingLog = false;
    console.error("Error during log rotation check:", err);
  }
}

export function getLogVerbosity(): LogVerbosity {
  return normalizeLogVerbosity(state.config?.logVerbosity);
}

export const addLog = (msg: string, level: "standard" | "debug" = "standard"): void => {
  if (!msg) return;
  // Standard logs are always written to system.log (for both Minimal and Standard modes)
  // and buffered for instant UI tier switching. Debug logs are only emitted and persisted
  // to system.log while Debug verbosity is actively selected.
  if (level === "debug" && getLogVerbosity() !== "debug") {
    return;
  }

  const now = new Date();
  const timestamp = now.toLocaleTimeString();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const localDateStr = `${year}-${month}-${day}`;

  logCheckCounter++;
  if (logCheckCounter >= 25) {
    logCheckCounter = 0;
    checkAndRotateLogFile();
  }

  const rawLines = String(msg).split(/\r?\n/);
  for (const line of rawLines) {
    if (!line && rawLines.length > 1) continue;
    const logMsg = `[${localDateStr} ${timestamp}] ${line}`;
    console.log(logMsg);
    state.logs.push(logMsg);
    if (state.logs.length > 600) state.logs.shift();
    emitLogLine(logMsg);

    const fileLogMessage = `${logMsg}\n`;
    fs.appendFile(LOG_FILE, fileLogMessage, (err) => {
      if (err) console.error("Failed to write to log file:", err);
    });
  }
};

export function scheduleStateSave(immediate = false): void {
  sessionJournal.scheduleSave(immediate);
}

export function flushStateSync(): void {
  sessionJournal.flushSync();
}

export const updateTask = (
  id: string,
  name: string,
  progressText: string,
  status: TaskStatus = "running",
  actionRequired = false,
  actions?: { label: string; value: string }[]
): void => {
  const now = Date.now();
  const existing = state.activeTasks[id];
  const createdAt = existing?.createdAt || now;
  const isTerminal = status === "success" || status === "warning" || status === "cancelled";
  const completedAt = isTerminal ? existing?.completedAt || now : undefined;
  const statusChanged = !existing || existing.status !== status || existing.actionRequired !== actionRequired;

  if (existing) {
    state.activeTasks[id] = {
      ...existing,
      name,
      progressText,
      status,
      actionRequired,
      actions,
      createdAt,
      ...(completedAt ? { completedAt } : {}),
    };
  } else {
    state.activeTasks[id] = {
      id,
      name,
      progressText,
      status,
      actionRequired,
      actions,
      createdAt,
      ...(completedAt ? { completedAt } : {}),
    };
  }
  scheduleStateSave();
  emitTasksDelta(() => Object.values(state.activeTasks), statusChanged);
};

export const removeTask = (id: string): void => {
  delete state.activeTasks[id];
  scheduleStateSave();
  emitTasksDelta(() => Object.values(state.activeTasks), true);
};

const PIPELINE_STAGE_ORDER: PipelineStageKey[] = ["remux", "chat_render", "composite"];

const DEFAULT_STAGE_LABELS: Record<PipelineStageKey, string> = {
  remux: "Remux",
  chat_render: "Chat Render",
  composite: "Composite",
};

export function resolveAutoPipelineFlags(options: {
  channelLogin?: string;
  folderPath?: string;
  captureMode?: CaptureMode;
  autoRenderOverride?: boolean;
  autoCompositeOverride?: boolean;
}): { autoRender: boolean; autoComposite: boolean } {
  const cleaned = cleanChannelName(options.channelLogin || "");
  const matchingSession = Object.values(state.activeDownloadSessions || {}).find(
    (s) =>
      (options.folderPath &&
        s?.folderPath &&
        path.resolve(s.folderPath).toLowerCase() === path.resolve(options.folderPath).toLowerCase()) ||
      (cleaned && cleanChannelName(s.channel) === cleaned)
  );
  const captureMode: CaptureMode =
    options.captureMode ||
    matchingSession?.captureMode ||
    (cleaned ? state.config?.channelCaptureModes?.[cleaned] : undefined) ||
    "both";

  if (captureMode === "video_only") {
    return { autoRender: false, autoComposite: false };
  }

  const autoRender =
    options.autoRenderOverride !== undefined
      ? Boolean(options.autoRenderOverride)
      : matchingSession && typeof matchingSession.autoRenderChat === "boolean"
      ? matchingSession.autoRenderChat
      : cleaned && typeof state.config?.channelAutoRender?.[cleaned] === "boolean"
      ? Boolean(state.config.channelAutoRender[cleaned])
      : Boolean(state.config?.autoRenderChat);

  if (!autoRender || captureMode === "chat_only") {
    return { autoRender, autoComposite: false };
  }

  const autoComposite =
    options.autoCompositeOverride !== undefined
      ? Boolean(options.autoCompositeOverride)
      : matchingSession && typeof matchingSession.autoComposite === "boolean"
      ? matchingSession.autoComposite
      : cleaned && typeof state.config?.channelAutoComposite?.[cleaned] === "boolean"
      ? Boolean(state.config.channelAutoComposite[cleaned])
      : Boolean(state.config?.compositor?.autoComposite);

  return { autoRender, autoComposite };
}

export function initPipelineTask(
  id: string,
  options: {
    name: string;
    channelLogin?: string;
    folderPath?: string;
    gameName?: string;
    captureMode?: CaptureMode;
    includeChatRender?: boolean;
    includeComposite?: boolean;
    initialRemuxStatus?: "running" | "success";
    initialRemuxDetail?: string;
  }
): void {
  const now = Date.now();
  const existing = state.activeTasks[id];
  const captureMode = options.captureMode || "both";
  const remuxLabel = captureMode === "chat_only" ? "Chat Slice" : "Remux";
  const remuxStatus = options.initialRemuxStatus || "running";
  const remuxDetail =
    options.initialRemuxDetail ||
    (captureMode === "chat_only" ? "Slicing chat segment..." : "Scanning sequence files...");

  const stages: PipelineStageState[] = [
    {
      key: "remux",
      label: remuxLabel,
      status: remuxStatus,
      detail: remuxDetail,
      percent: remuxStatus === "success" ? 100 : null,
      startedAt: now,
      ...(remuxStatus === "success" ? { completedAt: now } : {}),
    },
  ];

  if (options.includeChatRender) {
    stages.push({
      key: "chat_render",
      label: "Chat Render",
      status: "pending",
      detail: remuxStatus === "success" ? "Queued..." : "Waiting for remux...",
      percent: null,
    });
  }

  if (options.includeComposite) {
    stages.push({
      key: "composite",
      label: "Composite",
      status: "pending",
      detail: "Waiting for chat render...",
      percent: null,
    });
  }

  state.activeTasks[id] = {
    ...(existing || {}),
    id,
    name: options.name,
    progressText: remuxDetail,
    status: "running",
    actionRequired: false,
    actions: undefined,
    createdAt: existing?.createdAt || now,
    completedAt: undefined,
    channelLogin: options.channelLogin || existing?.channelLogin,
    folderPath: options.folderPath || existing?.folderPath,
    gameName: options.gameName || existing?.gameName,
    captureMode,
    pipelineStages: stages,
  };

  scheduleStateSave();
  emitTasksDelta(() => Object.values(state.activeTasks), true);
}

export function updatePipelineStage(
  id: string,
  stageKey: PipelineStageKey,
  stagePatch: Partial<PipelineStageState>,
  taskPatch?: {
    name?: string;
    status?: TaskStatus;
    actionRequired?: boolean;
    actions?: { label: string; value: string }[];
    exportFolderPath?: string;
    segmentDurationSec?: number;
    activeRenderTaskId?: string | null;
    activeCompositeTaskId?: string | null;
    autoDeleteInputs?: boolean | null;
    canPause?: boolean | null;
    pauseDisabledReason?: string | null;
    pauseTransition?: 'pausing' | 'resuming' | null;
    pausedAt?: number | null;
    progressText?: string;
    removePendingStagesAfter?: PipelineStageKey;
  }
): void {
  const task = state.activeTasks[id];
  if (!task) return;

  const now = Date.now();
  const prevTaskStatus = task.status;
  const prevActionReq = task.actionRequired;
  const prevCanPause = task.canPause;
  const prevPauseTransition = task.pauseTransition;
  const stages: PipelineStageState[] = Array.isArray(task.pipelineStages)
    ? task.pipelineStages.map((s) => ({ ...s }))
    : [];

  let idx = stages.findIndex((s) => s.key === stageKey);
  const prevStageStatus = idx !== -1 ? stages[idx].status : undefined;

  if (idx === -1) {
    const newStage: PipelineStageState = {
      key: stageKey,
      label: stagePatch.label || DEFAULT_STAGE_LABELS[stageKey],
      status: stagePatch.status || "running",
      detail: stagePatch.detail || "",
      percent: stagePatch.percent ?? null,
      ...(stagePatch.status === "running" || !stagePatch.status ? { startedAt: now } : {}),
    };
    stages.push(newStage);
    stages.sort((a, b) => PIPELINE_STAGE_ORDER.indexOf(a.key) - PIPELINE_STAGE_ORDER.indexOf(b.key));
    idx = stages.findIndex((s) => s.key === stageKey);
  } else {
    const curr = stages[idx];
    const nextStatus = stagePatch.status ?? curr.status;
    stages[idx] = {
      ...curr,
      ...stagePatch,
      status: nextStatus,
      startedAt:
        stagePatch.startedAt ??
        curr.startedAt ??
        (nextStatus === "running" ? now : undefined),
      completedAt:
        stagePatch.completedAt ??
        (nextStatus === "success" || nextStatus === "error" || nextStatus === "cancelled"
          ? curr.completedAt || now
          : nextStatus === "running" || nextStatus === "paused"
          ? undefined
          : curr.completedAt),
    };
  }

  let finalStages = stages;
  if (taskPatch?.removePendingStagesAfter) {
    const cutoffIdx = PIPELINE_STAGE_ORDER.indexOf(taskPatch.removePendingStagesAfter);
    finalStages = stages.filter(
      (s) => !(PIPELINE_STAGE_ORDER.indexOf(s.key) > cutoffIdx && s.status === "pending")
    );
  }

  const nextStatus = taskPatch?.status ?? task.status;
  const isTerminal = nextStatus === "success" || nextStatus === "warning" || nextStatus === "cancelled";

  const updated: ActiveTask = {
    ...task,
    pipelineStages: finalStages,
    progressText: taskPatch?.progressText ?? stagePatch.detail ?? task.progressText,
    ...(taskPatch?.name !== undefined ? { name: taskPatch.name } : {}),
    status: nextStatus,
    ...(taskPatch?.actionRequired !== undefined ? { actionRequired: taskPatch.actionRequired } : {}),
    ...(taskPatch?.actions !== undefined ? { actions: taskPatch.actions } : {}),
    ...(taskPatch?.exportFolderPath !== undefined ? { exportFolderPath: taskPatch.exportFolderPath } : {}),
    ...(taskPatch?.segmentDurationSec !== undefined ? { segmentDurationSec: taskPatch.segmentDurationSec } : {}),
    ...(isTerminal
      ? { completedAt: task.completedAt || now }
      : nextStatus === "running" || nextStatus === "paused"
      ? { completedAt: undefined }
      : {}),
  };

  if (taskPatch?.activeRenderTaskId === null) {
    delete updated.activeRenderTaskId;
  } else if (taskPatch?.activeRenderTaskId !== undefined) {
    updated.activeRenderTaskId = taskPatch.activeRenderTaskId;
  }

  if (taskPatch?.activeCompositeTaskId === null) {
    delete updated.activeCompositeTaskId;
  } else if (taskPatch?.activeCompositeTaskId !== undefined) {
    updated.activeCompositeTaskId = taskPatch.activeCompositeTaskId;
  }

  if (taskPatch?.autoDeleteInputs === null) {
    delete updated.autoDeleteInputs;
  } else if (taskPatch?.autoDeleteInputs !== undefined) {
    updated.autoDeleteInputs = taskPatch.autoDeleteInputs;
  }

  if (taskPatch?.canPause === null || isTerminal) {
    delete updated.canPause;
  } else if (taskPatch?.canPause !== undefined) {
    updated.canPause = taskPatch.canPause;
  }

  if (taskPatch?.pauseDisabledReason === null || isTerminal) {
    delete updated.pauseDisabledReason;
  } else if (taskPatch?.pauseDisabledReason !== undefined) {
    updated.pauseDisabledReason = taskPatch.pauseDisabledReason;
  }

  if (taskPatch?.pauseTransition === null || isTerminal) {
    delete updated.pauseTransition;
  } else if (taskPatch?.pauseTransition !== undefined) {
    updated.pauseTransition = taskPatch.pauseTransition;
  }

  if (taskPatch?.pausedAt === null || isTerminal || nextStatus === "running") {
    delete updated.pausedAt;
  } else if (taskPatch?.pausedAt !== undefined) {
    updated.pausedAt = taskPatch.pausedAt;
  }

  state.activeTasks[id] = updated;

  const statusChanged =
    prevTaskStatus !== updated.status ||
    prevActionReq !== updated.actionRequired ||
    prevStageStatus !== finalStages[idx]?.status ||
    prevCanPause !== updated.canPause ||
    prevPauseTransition !== updated.pauseTransition;

  scheduleStateSave();
  emitTasksDelta(() => Object.values(state.activeTasks), statusChanged);
}

export function pruneExpiredTasks(): number {
  const now = Date.now();
  let prunedCount = 0;
  for (const [taskId, task] of Object.entries(state.activeTasks)) {
    if (task.status === "success" || task.status === "warning" || task.status === "cancelled") {
      let taskAgeMs: number | null = null;
      if (task.completedAt) {
        taskAgeMs = now - task.completedAt;
      } else if (task.createdAt) {
        taskAgeMs = now - task.createdAt;
      } else {
        const match = taskId.match(/_(\d{10,13})(?:_|$)/);
        if (match) {
          const ts = parseInt(match[1], 10);
          if (!isNaN(ts)) {
            const ms = ts < 1e12 ? ts * 1000 : ts;
            taskAgeMs = now - ms;
          }
        }
      }

      if (taskAgeMs !== null && taskAgeMs > TASK_TTL_MS) {
        delete state.activeTasks[taskId];
        prunedCount++;
      }
    }
  }

  if (prunedCount > 0) {
    addLog(`[Task Hygiene] Evicted ${prunedCount} completed task(s) older than 7 days.`);
    scheduleStateSave();
    emitTasksDelta(() => Object.values(state.activeTasks), true);
  }
  return prunedCount;
}

setInterval(pruneExpiredTasks, 60 * 60 * 1000).unref();

export async function saveConfigAtomic(config: Config): Promise<void> {
  const normalized = await saveConfigToDiskAtomic(config);
  state.config = normalized;
  emitConfigDelta(state.config);
}

export function loadState(onOrphanedSession?: (session: any) => void): void {
  state.config = loadConfigFromDisk();

  const { restoredTasks, restoredSessions } = sessionJournal.restoreFromDisk({
    currentSavePath: getResolvedSavePath(),
    onOrphanedSession,
  });

  state.activeTasks = restoredTasks;
  pruneExpiredTasks();
  state.activeDownloadSessions = restoredSessions;
}
