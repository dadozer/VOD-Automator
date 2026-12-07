import express from "express";
import fs from "fs";
import path from "path";
import checkDiskSpace from "check-disk-space";
import { state, addLog, updateTask, removeTask, scheduleStateSave, flushStateSync, LOG_FILE, LOG_ROTATED_FILE, cleanChannelName, normalizeGameSlug, PROJECT_ROOT, saveConfigAtomic, getResolvedSavePath, getResolvedExportPath, normalizeConfigSavePath, normalizeLogVerbosity, sanitizeCompositorConfig, sanitizeCompositorLayout, getChatRenderDimensionsForChatFile, getChatRenderDimensionsForGame } from "../services/state";
import { openFolderInOs } from "../services/osExplorer";
import { stopActiveDownload, startMonitoring, stopMonitoringTimer, backfillVod, triggerFinalizeFlow, manualSpliceGame, overrideGameSwitchBuffer, formatTimestamp, executeResumeStitchGap, executeResumeVodBackfill, refreshMediaPlaylist } from "../services/download";
import { enqueueCompilationJob, abortAllFfmpegProcesses } from "../services/video";
import { downloadVodChat, startChatRenderMultiple, startManualChatRender, resolveLiveChatBackfill, abortAllChatProcesses, abortChatProcess, refreshLiveChatAuth, pauseChatRenderTask, resumeChatRenderTask } from "../services/chat";
import { hasChatSource } from "../services/chatCompiler";
import { probeCompositorEncoders, probeMediaInfo } from "../services/ffmpeg";
import {
  scanCompositorFolders,
  generateCompositePreviewFrame,
  enqueueCompositeJob,
  abortCompositeJob,
  abortAllCompositeJobs,
  toggleCompositeAutoDelete,
  validateMediaFilePath,
  pauseCompositeTask,
  resumeCompositeTask,
} from "../services/compositor";
import {
  notifyHeavyJobIdle,
  isProcessingQueuePaused,
  getQueuedHeavyJobsCount,
  setProcessingQueuePaused,
} from "../services/heavyJobCoordinator";
import {
  registerSessionsPayloadBuilder,
  subscribeSseClient,
  emitConfigDelta,
  emitSessionsDelta,
  emitTasksDelta,
  emitLogsCleared,
  getConnectedSseClientCount,
} from "../services/eventBus";
import {
  queryVodBrowserCatalog,
  getSingleVodCatalogItem,
  startVodBrowserDownload,
  cancelVodBrowserTask,
} from "../services/vodBrowser";
import {
  abortAllChatPreviewProcesses,
  cancelChatPreview,
  generateChatPreview,
  getPreviewArtifactById,
  inspectSingleChatArchive,
  probeChatRenderCapabilities,
  scanChatRenderArchives,
  validateExistingFilePath,
} from "../services/chatPreview";
import { clampEvenDimension } from "../services/chatRenderArgs";
import type {
  CaptureMode,
  ChatPreviewRequest,
  ChatRenderStudioBatchRequest,
  CompilationJobSpec,
  CompositorGameProfile,
  CompositorJobRequest,
  CompositorPreviewRequest,
  GameResolutionProfile,
  SessionsDeltaPayload,
  Status,
  VodArchiveType,
  VodDownloadRequest,
} from "../types";

export { openFolderInOs };

export function setupRoutes(app: express.Application) {
  // API Routes
  app.get("/api/config", (req, res) => res.json(state.config));
  
  app.post("/api/open-folder", async (req, res) => {
    const { folderPath } = req.body || {};
    const result = await openFolderInOs(folderPath);
    res.json(result);
  });
  
  app.get("/api/system-log", (req, res) => {
    const isRotated = req.query.archive === "1" || req.query.rotated === "1";
    const targetFile = isRotated ? LOG_ROTATED_FILE : LOG_FILE;
    const downloadName = isRotated ? "system.log.1" : "system.log";

    if (fs.existsSync(targetFile)) {
      res.download(targetFile, downloadName);
    } else if (isRotated && fs.existsSync(LOG_FILE)) {
      res.download(LOG_FILE, "system.log");
    } else {
      res.status(404).send("Log file not found.");
    }
  });

  app.post("/api/log-verbosity", async (req, res) => {
    const rawVerbosity = req.body?.verbosity ?? req.body?.logVerbosity;
    if (
      rawVerbosity !== "minimal" &&
      rawVerbosity !== "standard" &&
      rawVerbosity !== "verbose" &&
      rawVerbosity !== "debug"
    ) {
      return res
        .status(400)
        .json({ error: "Invalid log verbosity. Expected 'minimal', 'standard', 'verbose', or 'debug'." });
    }
    const prev = normalizeLogVerbosity(state.config.logVerbosity);
    state.config.logVerbosity = rawVerbosity;
    await saveConfigAtomic(state.config);
    emitConfigDelta(state.config);
    if (prev !== rawVerbosity) {
      const label =
        rawVerbosity === "minimal"
          ? "Minimal (Screen: Key Milestones & Errors | File: Verbose)"
          : rawVerbosity === "standard"
          ? "Standard (Screen: Operational Activity & Progress | File: Verbose)"
          : rawVerbosity === "verbose"
          ? "Verbose (Screen & File: CLI Commands, Overlays & Internals)"
          : "Debug (Screen & File: Full Verbose / FFmpeg Diagnostics)";
      addLog(`[System] Log verbosity set to ${label}.`);
    }
    res.json({ logVerbosity: rawVerbosity });
  });

  app.post("/api/config", async (req, res) => {
    const prevOAuthToken = state.config?.browserOAuthToken || "";
    const prevClientId = state.config?.browserClientId || "";

    if (req.body?.chatRender && state.config?.chatRender) {
      req.body.chatRender = {
        ...state.config.chatRender,
        ...req.body.chatRender,
      };
    }
    if (req.body?.compositor && state.config?.compositor) {
      req.body.compositor = {
        ...state.config.compositor,
        ...req.body.compositor,
        defaultLayout: {
          ...state.config.compositor.defaultLayout,
          ...(req.body.compositor.defaultLayout || {}),
        },
      };
    }
    state.config = { ...state.config, ...req.body };
    state.config.savePath = normalizeConfigSavePath(state.config.savePath);
    state.config.compositor = sanitizeCompositorConfig(state.config.compositor);

    // Ensure numeric top-level config fields are coerced cleanly to numbers
    const toNum = (val: any, fallback: number, min?: number, max?: number) => {
      const parsed = typeof val === 'number' ? val : parseFloat(String(val));
      const num = Number.isFinite(parsed) ? parsed : fallback;
      if (min !== undefined && num < min) return min;
      if (max !== undefined && num > max) return max;
      return num;
    };
    state.config.gameSwitchBufferMins = Math.round(toNum(state.config.gameSwitchBufferMins, 5, 0, 60));
    state.config.offlineGracePeriodMins = Math.round(toNum(state.config.offlineGracePeriodMins, 5, 1, 60));
    state.config.longGameAutospliceTriggerHours = toNum(state.config.longGameAutospliceTriggerHours, 9, 0.25, 72);
    state.config.longGameAutospliceCutHours = toNum(
      state.config.longGameAutospliceCutHours,
      8,
      0.25,
      state.config.longGameAutospliceTriggerHours
    );
    state.config.preStreamChatEnabled = state.config.preStreamChatEnabled !== false;
    state.config.preStreamChatDynamicLookback = state.config.preStreamChatDynamicLookback !== false;
    state.config.preStreamChatMaxMessages = Math.round(
      toNum(state.config.preStreamChatMaxMessages, 45, 5, 150)
    );
    state.config.preStreamChatLookbackMins = Math.round(
      toNum(state.config.preStreamChatLookbackMins, 60, 5, 10080)
    );
    state.config.logVerbosity = normalizeLogVerbosity(state.config.logVerbosity);

    if (state.config.chatRender) {
      const cr = state.config.chatRender as any;
      cr.width = Math.round(toNum(cr.width, 350, 100, 7680));
      cr.height = Math.round(toNum(cr.height, 800, 100, 7680));
      cr.fontSize = Math.round(toNum(cr.fontSize, 24, 6, 200));
      cr.outlineSize = toNum(cr.outlineSize, 4, 0, 50);
      cr.framerate = Math.round(toNum(cr.framerate, 60, 1, 240));
      cr.updateRate = toNum(cr.updateRate, 0, 0, 60);
      cr.jobs = Math.round(toNum(cr.jobs, 0, 0, 16));
      cr.imageCacheMb = Math.round(toNum(cr.imageCacheMb, 256, 32, 8192));
      cr.gifMaxHeightPercent = Math.round(toNum(cr.gifMaxHeightPercent, 33, 5, 100));
      cr.syncOffset = toNum(cr.syncOffset, -2.5, -120, 120);
      cr.syncOffsetHevc = toNum(cr.syncOffsetHevc, -7.5, -120, 120);
      cr.badgeFilter = Math.round(toNum(cr.badgeFilter, 0, 0));
      for (const scaleKey of [
        'scaleUsername', 'scaleEmote', 'scaleBadge', 'scaleEmoji', 'scaleAvatar', 'scaleVertical',
        'scaleSidePadding', 'scaleSectionHeight', 'scaleWordSpace', 'scaleEmoteSpace',
        'scaleHighlightStroke', 'scaleHighlightIndent'
      ]) {
        const defScale = scaleKey === 'scaleVertical' ? 0.5 : 1.0;
        cr[scaleKey] = toNum(cr[scaleKey], defScale, 0.05, 10);
      }
      if (cr.dispersion === true) cr.dispersion = 'on';
      else if (cr.dispersion === false) cr.dispersion = 'off';
      else if (cr.dispersion !== 'on' && cr.dispersion !== 'off' && cr.dispersion !== 'smart') {
        cr.dispersion = 'smart';
      }
      const validOverlayModes = ['StickyTop', 'ChatScroll', 'Off'];
      if (!validOverlayModes.includes(cr.predictionMode)) cr.predictionMode = 'StickyTop';
      if (!validOverlayModes.includes(cr.pollMode)) cr.pollMode = 'StickyTop';
      if (!validOverlayModes.includes(cr.pinnedChatMode)) cr.pinnedChatMode = 'StickyTop';
      if (!validOverlayModes.includes(cr.hypeTrainMode)) cr.hypeTrainMode = 'ChatScroll';

      const validModModes = ['Strikethrough', 'ReplaceDeleted', 'Hide', 'Off'];
      if (!validModModes.includes(cr.moderationMode)) cr.moderationMode = 'Strikethrough';

      // Sanitize per-game resolution profiles
      if (Array.isArray(cr.gameProfiles)) {
        const deduped = new Map<string, GameResolutionProfile>();
        for (const item of cr.gameProfiles) {
          if (!item || typeof item.gameName !== 'string') continue;
          const cleanGame = item.gameName.trim();
          if (!cleanGame) continue;
          const rawW = Math.round(toNum(item.width, cr.width || 350, 100, 7680));
          const rawH = Math.round(toNum(item.height, cr.height || 800, 100, 7680));
          const evenW = rawW % 2 !== 0 ? rawW + 1 : rawW;
          const evenH = rawH % 2 !== 0 ? rawH + 1 : rawH;
          deduped.set(cleanGame.toLowerCase(), {
            gameName: cleanGame,
            width: evenW,
            height: evenH
          });
        }
        cr.gameProfiles = Array.from(deduped.values());
      } else {
        cr.gameProfiles = [];
      }
    }

    if (state.config.channelCaptureModes && typeof state.config.channelCaptureModes === 'object') {
      const sanitizedModes: Record<string, CaptureMode> = {};
      const validCaptureModes: CaptureMode[] = ['both', 'video_only', 'chat_only'];
      for (const [ch, mode] of Object.entries(state.config.channelCaptureModes)) {
        const cleaned = cleanChannelName(ch);
        if (cleaned && validCaptureModes.includes(mode as CaptureMode)) {
          sanitizedModes[cleaned] = mode as CaptureMode;
        }
      }
      state.config.channelCaptureModes = sanitizedModes;
    } else {
      state.config.channelCaptureModes = {};
    }

    if (Array.isArray(state.config.channels)) {
      state.config.channels = Array.from(new Set(
        state.config.channels.map(cleanChannelName).filter(Boolean)
      )).slice(0, 2);
    }

    // Reconcile with active monitored channels:
    // If the user changed the channels in settings, any old channel no longer configured must be stopped cleanly
    const allowedChannels = new Set((state.config.channels || []).map(cleanChannelName));
    const removedChannels = state.monitoredChannels.filter(c => !allowedChannels.has(cleanChannelName(c)));
    
    for (const removed of removedChannels) {
      addLog(`[Config Update] Channel @${removed} is no longer in configured channels. Stopping monitoring...`);
      state.monitoredChannels = state.monitoredChannels.filter(c => cleanChannelName(c) !== cleanChannelName(removed));
      const matchingKey = Object.keys(state.activeDownloadSessions).find(k => cleanChannelName(k) === cleanChannelName(removed));
      if (matchingKey) {
        const activeSession = state.activeDownloadSessions[matchingKey];
        if (activeSession) {
          const sessionData = { ...activeSession };
          await stopActiveDownload(matchingKey);
          triggerFinalizeFlow(sessionData, removed);
        }
      }
    }

    // If Twitch Browser OAuth Token or Client-ID changed, immediately refresh playlists & Hermes sockets for active live sessions
    const credentialsChanged =
      (state.config.browserOAuthToken || "") !== prevOAuthToken ||
      (state.config.browserClientId || "") !== prevClientId;
    if (credentialsChanged) {
      const activeKeys = Object.keys(state.activeDownloadSessions);
      for (const chKey of activeKeys) {
        addLog(`[Config Update] Twitch authentication credentials updated. Refreshing live media playlist and Hermes overlay socket for @${chKey}...`);
        refreshMediaPlaylist(chKey).catch(() => {});
        refreshLiveChatAuth(chKey);
      }
    }

    state.config.isMonitoring = state.monitoredChannels.length > 0;
    if (state.monitoredChannels.length === 0) {
      stopMonitoringTimer();
    }

    try {
      await saveConfigAtomic(state.config);
    } catch (err) {
      console.error("Failed to save config.json", err);
    }
    notifyHeavyJobIdle();
    emitSessionsDelta(true);
    res.json(state.config);
  });

  let cachedDiskSpace = { free: 0, size: 0, lastCheck: 0 };
  let isCheckingDisk = false;

  const refreshDiskSpace = async (targetSavePath?: string) => {
    if (isCheckingDisk) return;
    isCheckingDisk = true;
    try {
      const diskPath = getResolvedSavePath(targetSavePath);
      if (!fs.existsSync(diskPath)) {
        await fs.promises.mkdir(diskPath, { recursive: true }).catch(() => {});
      }
      const diskPromise = checkDiskSpace(diskPath);
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timeout querying disk space")), 2500)
      );
      const res = await Promise.race([diskPromise, timeoutPromise]);
      if (res && typeof res.free === "number") {
        cachedDiskSpace = {
          free: res.free,
          size: res.size,
          lastCheck: Date.now(),
        };
      }
    } catch {
      // Fallback gracefully without blocking
    } finally {
      isCheckingDisk = false;
    }
  };

  // Kick off initial background disk space check
  refreshDiskSpace();

  const buildSessionsDeltaPayload = (): SessionsDeltaPayload => {
    const now = Date.now();
    if (now - cachedDiskSpace.lastCheck > 60000) {
      refreshDiskSpace();
    }

    return {
      isMonitoring: Boolean(state.config.isMonitoring),
      monitoredChannels: state.monitoredChannels || [],
      isLive: Object.keys(state.activeDownloadSessions).length > 0,
      lastCheckTime: state.lastCheckTime,
      processingQueuePaused: isProcessingQueuePaused(),
      queuedHeavyJobsCount: getQueuedHeavyJobsCount(),
      systemHealth: {
        diskFree: cachedDiskSpace.free,
        diskTotal: cachedDiskSpace.size,
        memoryUsed: process.memoryUsage().rss,
        uptime: process.uptime(),
      },
      activeSessions: Object.values(state.activeDownloadSessions || {}).map(session => {
        let pendingGameSwitch: any = undefined;
        if (session.games && session.games.length > 1) {
          const games = session.games;
          for (let i = 0; i < games.length - 1; i++) {
            if (!games[i].isExported) {
              const nextGame = games[i + 1];
              const bufferRequired = (state.config.gameSwitchBufferMins ?? 5) * 60;
              const bufferElapsed = (session.videoDurationSeconds || 0) - nextGame.startTimeOffset;
              const remaining = Math.max(0, Math.ceil(bufferRequired - bufferElapsed));
              pendingGameSwitch = {
                gameIndex: i,
                previousGame: games[i].gameName,
                currentGame: nextGame.gameName,
                secondsRemaining: remaining,
                totalBufferSeconds: bufferRequired
              };
              break;
            }
          }
        }

        const graceMins = (state.config.offlineGracePeriodMins !== undefined && state.config.offlineGracePeriodMins >= 1)
          ? state.config.offlineGracePeriodMins
          : 5;
        const graceTotalSeconds = graceMins * 60;
        let offlineGraceRemainingSeconds = graceTotalSeconds;
        if (session.offlineDetectedAtMs) {
          const elapsedSec = Math.floor((Date.now() - session.offlineDetectedAtMs) / 1000);
          offlineGraceRemainingSeconds = Math.max(0, graceTotalSeconds - elapsedSec);
        } else if (session.missingCount && session.missingCount > 0) {
          const elapsedSec = session.missingCount * 15;
          offlineGraceRemainingSeconds = Math.max(0, graceTotalSeconds - elapsedSec);
        }

        return {
          channel: session.channel,
          streamId: session.streamId,
          startTime: session.startTime,
          chunksDownloaded: session.chunksDownloaded,
          videoDurationSeconds: session.videoDurationSeconds || 0,
          missingCount: session.missingCount || 0,
          offlineGraceRemainingSeconds,
          offlineGraceTotalSeconds: graceTotalSeconds,
          folderPath: session.folderPath,
          currentTitle: session.currentTitle,
          currentGame: session.currentGame,
          viewersCount: session.viewersCount,
          previewImageUrl: session.previewImageUrl,
          autoRenderChat: session.autoRenderChat,
          autoComposite: Boolean(session.autoComposite),
          captureMode: session.captureMode || state.config.channelCaptureModes?.[cleanChannelName(session.channel)] || 'both',
          highestSeq: session.highestSeq,
          commentsWritten: session.commentsWritten || 0,
          eventsWritten: session.eventsWritten || 0,
          ircConnected: Boolean(session.ircConnected) || Boolean(session.chatWs && session.chatWs.readyState === 1),
          hermesConnected: Boolean(session.hermesConnected) || Boolean(session.hermesWs && session.hermesWs.readyState === 1),
          games: session.games || [],
          gapPatches: session.gapPatches || [],
          pendingGameSwitch
        };
      })
    };
  };

  const buildStatusSnapshot = (): Status => {
    const sessionsPayload = buildSessionsDeltaPayload();
    return {
      ...sessionsPayload,
      logs: state.logs,
      activeTasks: Object.values(state.activeTasks),
    };
  };

  registerSessionsPayloadBuilder(buildSessionsDeltaPayload);

  // Periodic lightweight health/uptime SSE refresh every 15s when SSE clients are connected
  setInterval(() => {
    if (getConnectedSseClientCount() > 0) {
      emitSessionsDelta(true);
    }
  }, 15_000).unref();

  app.get("/api/events", (req, res) => {
    const unsubscribe = subscribeSseClient(res, {
      status: buildStatusSnapshot(),
      config: state.config,
    });
    req.on("close", () => {
      unsubscribe();
    });
  });

  app.get("/api/health", (req, res) => {
    const activeSessionsList = Object.values(state.activeDownloadSessions || {});
    const activeCount = activeSessionsList.length;
    const chatCapableSessions = activeSessionsList.filter(s => s.captureMode !== 'video_only');
    const chatCapableCount = chatCapableSessions.length;
    const connectedWsCount = chatCapableSessions.filter(
      (s) => Boolean(s.ircConnected) || Boolean(s.chatWs && s.chatWs.readyState === 1)
    ).length;
    const connectedHermesCount = chatCapableSessions.filter(
      (s) => Boolean(s.hermesConnected) || Boolean(s.hermesWs && s.hermesWs.readyState === 1)
    ).length;
    const wsConnected = chatCapableCount === 0 ? true : connectedWsCount === chatCapableCount;

    return res.status(200).json({
      status: "ok",
      uptime: Math.floor(process.uptime()),
      isMonitoring: Boolean(state.config.isMonitoring),
      lastCheckTime: state.lastCheckTime || null,
      activeSessions: activeCount,
      sseClients: getConnectedSseClientCount(),
      wsConnected,
      chatSockets: {
        active: chatCapableCount,
        connected: connectedWsCount,
      },
      hermesSockets: {
        active: chatCapableCount,
        connected: connectedHermesCount,
      },
    });
  });

  app.get("/api/status", async (req, res) => {
    try {
      return res.json(buildStatusSnapshot());
    } catch (err: any) {
      console.error("[API Error] Failed to compute /api/status:", err);
      return res.status(500).json({ error: "Failed to compute status", message: err?.message || String(err) });
    }
  });

  app.post("/api/sessions/:channel/auto-render", async (req, res) => {
    const { channel } = req.params;
    const { enabled } = req.body;
    const cleaned = cleanChannelName(channel);
    const nextEnabled = Boolean(enabled);
    
    // Save to channelAutoRender config map
    if (!state.config.channelAutoRender) {
      state.config.channelAutoRender = {};
    }
    state.config.channelAutoRender[cleaned] = nextEnabled;

    // Turning off auto-render must also turn off auto-composite (auto-composite requires rendered chat)
    if (!nextEnabled) {
      if (!state.config.channelAutoComposite) {
        state.config.channelAutoComposite = {};
      }
      state.config.channelAutoComposite[cleaned] = false;
    }

    // Also update active session if currently running
    const matchingKey = Object.keys(state.activeDownloadSessions).find(k => cleanChannelName(k) === cleaned);
    if (matchingKey && state.activeDownloadSessions[matchingKey]) {
      state.activeDownloadSessions[matchingKey].autoRenderChat = nextEnabled;
      if (!nextEnabled) {
        state.activeDownloadSessions[matchingKey].autoComposite = false;
      }
    }
    
    scheduleStateSave();
    try {
      await saveConfigAtomic(state.config);
    } catch (err) {
      console.error("Failed to save config.json", err);
    }
    emitConfigDelta(state.config);
    emitSessionsDelta(true);

    return res.json({ 
      success: true, 
      channel: cleaned,
      enabled: state.config.channelAutoRender[cleaned],
      config: state.config
    });
  });

  app.post("/api/sessions/:channel/auto-composite", async (req, res) => {
    const { channel } = req.params;
    const { enabled } = req.body;
    const cleaned = cleanChannelName(channel);
    const nextEnabled = Boolean(enabled);

    if (!state.config.channelAutoComposite) {
      state.config.channelAutoComposite = {};
    }
    state.config.channelAutoComposite[cleaned] = nextEnabled;

    // Enabling auto-composite automatically enables auto-render chat
    if (nextEnabled) {
      if (!state.config.channelAutoRender) {
        state.config.channelAutoRender = {};
      }
      state.config.channelAutoRender[cleaned] = true;
    }

    const matchingKey = Object.keys(state.activeDownloadSessions).find(k => cleanChannelName(k) === cleaned);
    if (matchingKey && state.activeDownloadSessions[matchingKey]) {
      const activeSession = state.activeDownloadSessions[matchingKey];
      const mode = activeSession.captureMode || state.config.channelCaptureModes?.[cleaned] || 'both';
      activeSession.autoComposite = mode === 'both' ? nextEnabled : false;
      if (nextEnabled && mode !== 'video_only') {
        activeSession.autoRenderChat = true;
      }
    }

    scheduleStateSave();
    try {
      await saveConfigAtomic(state.config);
    } catch (err) {
      console.error("Failed to save config.json", err);
    }
    emitConfigDelta(state.config);
    emitSessionsDelta(true);

    return res.json({
      success: true,
      channel: cleaned,
      enabled: state.config.channelAutoComposite[cleaned],
      config: state.config,
    });
  });

  app.post("/api/sessions/:channel/capture-mode", async (req, res) => {
    const { channel } = req.params;
    const rawMode = req.body?.captureMode ?? req.body?.mode;
    const mode = typeof rawMode === 'string' ? (rawMode.trim() as CaptureMode) : undefined;
    const cleaned = cleanChannelName(channel);
    if (!cleaned) {
      return res.status(400).json({ error: "Invalid channel name" });
    }

    const validModes: CaptureMode[] = ['both', 'video_only', 'chat_only'];
    if (!mode || !validModes.includes(mode)) {
      return res.status(400).json({ error: "Invalid capture mode. Must be 'both', 'video_only', or 'chat_only'." });
    }

    // Enforce pre-stream / monitoring-disabled rule: reject changes while an active live stream is currently recording
    const matchingKey = Object.keys(state.activeDownloadSessions).find(k => cleanChannelName(k) === cleaned);
    if (matchingKey && state.activeDownloadSessions[matchingKey]) {
      return res.status(400).json({
        error: `Cannot change capture mode while @${cleaned} is actively recording live. Stop monitoring first.`
      });
    }

    if (!state.config.channelCaptureModes) {
      state.config.channelCaptureModes = {};
    }
    state.config.channelCaptureModes[cleaned] = mode;

    const modeLabel = mode === 'video_only' ? 'Video Only' : mode === 'chat_only' ? 'Chat Only' : 'Video + Chat';
    addLog(`[Capture Mode] Set @${cleaned} capture mode to "${modeLabel}".`);

    scheduleStateSave();
    try {
      await saveConfigAtomic(state.config);
    } catch (err) {
      console.error("Failed to save config.json", err);
    }

    return res.json({
      success: true,
      channel: cleaned,
      mode,
      config: state.config
    });
  });

  app.post("/api/game-profiles", async (req, res) => {
    const { gameName, width, height, remove } = req.body || {};
    if (!gameName || typeof gameName !== 'string' || !gameName.trim()) {
      return res.status(400).json({ error: "gameName is required" });
    }

    const cleanGame = gameName.trim();
    if (!state.config.chatRender) {
      state.config.chatRender = { width: 350, height: 800 } as any;
    }
    if (!Array.isArray(state.config.chatRender!.gameProfiles)) {
      state.config.chatRender!.gameProfiles = [];
    }

    const profiles = state.config.chatRender!.gameProfiles!;
    const existingIdx = profiles.findIndex(p => p.gameName.trim().toLowerCase() === cleanGame.toLowerCase());

    if (remove) {
      if (existingIdx !== -1) {
        profiles.splice(existingIdx, 1);
        addLog(`[Game Profile] Removed custom chat render resolution profile for "${cleanGame}".`);
      }
    } else {
      const parsedW = parseInt(String(width), 10);
      const parsedH = parseInt(String(height), 10);
      const rawW = Number.isFinite(parsedW) ? Math.max(100, Math.min(7680, parsedW)) : (state.config.chatRender!.width || 350);
      const rawH = Number.isFinite(parsedH) ? Math.max(100, Math.min(7680, parsedH)) : (state.config.chatRender!.height || 800);
      const evenW = rawW % 2 !== 0 ? rawW + 1 : rawW;
      const evenH = rawH % 2 !== 0 ? rawH + 1 : rawH;

      if (existingIdx !== -1) {
        profiles[existingIdx] = { gameName: cleanGame, width: evenW, height: evenH };
      } else {
        profiles.push({ gameName: cleanGame, width: evenW, height: evenH });
      }
      addLog(`[Game Profile] Saved chat render resolution profile for "${cleanGame}": ${evenW}x${evenH}px.`);
    }

    try {
      await saveConfigAtomic(state.config);
    } catch (err) {
      console.error("Failed to save config.json", err);
    }

    return res.json({
      success: true,
      gameProfiles: state.config.chatRender!.gameProfiles,
      config: state.config
    });
  });

  app.post("/api/force-stitch", async (req, res) => {
    const { channel } = req.body;
    const activeSession = state.activeDownloadSessions[channel];
    
    if (!activeSession) {
      return res.status(404).json({ error: "No active session for this channel" });
    }
    
    addLog(`[Manual] Force ending stream for ${channel} and triggering stitching...`);
    const sessionData = { ...activeSession };
    await stopActiveDownload(channel, { capturePostStreamChatTail: true });
    
    triggerFinalizeFlow(sessionData, channel);
    
    res.json({ success: true });
  });

  app.get("/api/recent-folders", async (req, res) => {
    try {
      const baseSavePath = getResolvedSavePath();
      if (!fs.existsSync(baseSavePath)) {
        return res.json({ baseSavePath, folders: [] });
      }
      const entries = await fs.promises.readdir(baseSavePath, { withFileTypes: true });
      const dirEntries = entries.filter(e => e.isDirectory());

      const folderSummaries = await Promise.all(
        dirEntries.map(async (dir) => {
          const fullPath = path.join(baseSavePath, dir.name);
          try {
            const stat = await fs.promises.stat(fullPath);
            const files = await fs.promises.readdir(fullPath);
            const activeFolderPaths = new Set(
              Object.values(state.activeDownloadSessions || {}).map(s => path.resolve(s.folderPath))
            );
            const isFolderActivelyRecording = activeFolderPaths.has(path.resolve(fullPath));
            const chatFileSet = new Set(
              files.filter(f => f.endsWith(".json") && !f.startsWith("session_") && !f.includes("_backup_"))
            );
            if (!isFolderActivelyRecording) {
              for (const f of files) {
                if (f.endsWith(".comments.jsonl")) {
                  chatFileSet.add(f.replace(/\.comments\.jsonl$/i, ".json"));
                }
              }
            }
            const chatFiles = Array.from(chatFileSet);
            const liveChunkCount = files.filter(f => /^seq_(\d+)\.ts$/.test(f)).length;
            const vodChunkCount = files.filter(f => /^vod_seq_(\d+)\.ts$/.test(f)).length;
            const mp4Files = files.filter(f => f.endsWith(".mp4") && f !== "init.mp4" && f !== "vod_init.mp4");
            return {
              name: dir.name,
              folderPath: fullPath,
              updatedAt: stat.mtimeMs,
              chatFiles,
              liveChunkCount,
              vodChunkCount,
              mp4Files
            };
          } catch {
            return null;
          }
        })
      );

      const validFolders = folderSummaries
        .filter((f): f is NonNullable<typeof f> => f !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 30);

      return res.json({ baseSavePath, folders: validFolders });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || "Failed to scan recent folders" });
    }
  });

  app.post("/api/recover-folder-video", async (req, res) => {
    try {
      const { folderPath } = req.body || {};
      if (!folderPath) {
        return res.status(400).json({ error: "folderPath is required" });
      }
      const baseSavePath = getResolvedSavePath();
      let resolved = path.isAbsolute(folderPath)
        ? path.normalize(folderPath)
        : path.resolve(baseSavePath, folderPath);
      if (!fs.existsSync(resolved)) {
        const rootCandidate = path.resolve(PROJECT_ROOT, folderPath);
        if (fs.existsSync(rootCandidate)) {
          resolved = rootCandidate;
        } else {
          return res.status(404).json({ error: `Folder not found: ${resolved}` });
        }
      }

      addLog(`[Recovery] Triggered manual folder video recovery for: ${resolved}`);
      const taskId = `recovery_${Date.now()}`;
      updateTask(taskId, `Recovering Video (${path.basename(resolved)})`, "Scanning and stitching valid chunks...", "running");
      if (state.activeTasks[taskId]) {
        state.activeTasks[taskId].folderPath = resolved;
      }

      enqueueCompilationJob({
        kind: 'folder_recovery',
        taskId,
        preserveTaskOnSuccess: true,
        folderPath: resolved,
      })
        .then((outputs) => {
          updateTask(taskId, `Recovery Complete (${path.basename(resolved)})`, "Successfully stitched video segments.", "success", false, [
            { label: "Open Folder", value: "open_folder" },
            { label: "Dismiss", value: "dismiss" }
          ]);
          if (state.activeTasks[taskId]) {
            state.activeTasks[taskId].folderPath = resolved;
          }
          addLog(`[Recovery] Manual recovery successful for ${resolved}. Outputs: ${outputs.join(', ')}`);
        })
        .catch((err) => {
          updateTask(taskId, `Recovery Failed (${path.basename(resolved)})`, err.message, "error", true, [
            { label: "Open Folder", value: "open_folder" },
            { label: "Close", value: "dismiss" }
          ]);
          if (state.activeTasks[taskId]) {
            state.activeTasks[taskId].folderPath = resolved;
          }
          addLog(`[Recovery Error] Manual video recovery failed for ${resolved}: ${err.message}`);
        });

      res.json({ success: true, taskId, folderPath: resolved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/channels/splice-game", async (req, res) => {
    try {
      const { channel, action, clipScope, clipMinutes, leadingBufferMinutes, subsumeCurrentGame } = req.body;
      if (!channel) return res.status(400).json({ error: "Channel is required" });
      const result = await manualSpliceGame(channel, {
        action,
        clipScope,
        clipMinutes: clipMinutes !== undefined ? Number(clipMinutes) : undefined,
        leadingBufferMinutes: leadingBufferMinutes !== undefined ? Number(leadingBufferMinutes) : undefined,
        subsumeCurrentGame: Boolean(subsumeCurrentGame),
      });
      return res.json(result);
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/channels/override-buffer", async (req, res) => {
    try {
      const { channel, gameIndex } = req.body;
      if (!channel) return res.status(400).json({ error: "Channel is required" });
      const result = await overrideGameSwitchBuffer(channel, gameIndex);
      return res.json(result);
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/tasks/:taskId/chat-files', (req, res) => {
    const { taskId } = req.params;
    const task = state.activeTasks[taskId];
    if (!task || !task.folderPath) return res.json({ files: [], fileDetails: [] });
    try {
      if (fs.existsSync(task.folderPath)) {
        const files = fs.readdirSync(task.folderPath);
        const jsonSet = new Set(files.filter(f => f.endsWith('.json') && !f.startsWith('session_') && !f.includes('_backup_')));
        for (const f of files) {
          if (f.endsWith('.comments.jsonl')) {
            jsonSet.add(f.replace(/\.comments\.jsonl$/i, '.json'));
          }
        }
        const jsonFiles = Array.from(jsonSet);
        const fileDetails = jsonFiles.map(f => {
          const fullPath = path.join(task.folderPath!, f);
          const resolved = getChatRenderDimensionsForChatFile(fullPath, task.gameName || task.currentGameName);
          return {
            filename: f,
            width: resolved.width,
            height: resolved.height,
            gameName: resolved.gameName,
            matchedProfile: resolved.matchedProfile,
            isCustomProfile: resolved.isCustomProfile
          };
        });
        return res.json({ files: jsonFiles, fileDetails });
      }
    } catch (e) {}
    res.json({ files: [], fileDetails: [] });
  });

  app.post('/api/chat-file-profile', (req, res) => {
    const { filePath } = req.body || {};
    if (!filePath || typeof filePath !== 'string') {
      return res.json(getChatRenderDimensionsForGame(null, null));
    }
    const trimmed = filePath.trim().replace(/^["']|["']$/g, '');
    const baseSavePath = getResolvedSavePath();
    let candidate = trimmed;
    if (!path.isAbsolute(candidate)) {
      const saveCandidate = path.resolve(baseSavePath, candidate);
      const rootCandidate = path.resolve(PROJECT_ROOT, candidate);
      if (fs.existsSync(saveCandidate)) candidate = saveCandidate;
      else if (fs.existsSync(rootCandidate)) candidate = rootCandidate;
    }
    if (fs.existsSync(candidate)) {
      return res.json(getChatRenderDimensionsForChatFile(candidate));
    }
    return res.json(getChatRenderDimensionsForGame(null, path.basename(trimmed)));
  });

  app.post('/api/tasks/dismiss-completed', (req, res) => {
    let count = 0;
    for (const [id, task] of Object.entries(state.activeTasks)) {
      if (task.status === 'running' || task.status === 'paused') {
        continue;
      }
      if (task.status === 'success' || !task.actionRequired || (task.actions && task.actions.some(a => a.value === 'dismiss'))) {
        removeTask(id);
        count++;
      }
    }
    return res.json({ success: true, count });
  });

  app.post('/api/tasks/queue/pause', (req, res) => {
    setProcessingQueuePaused(true);
    return res.json({
      success: true,
      processingQueuePaused: isProcessingQueuePaused(),
      queuedHeavyJobsCount: getQueuedHeavyJobsCount(),
    });
  });

  app.post('/api/tasks/queue/resume', (req, res) => {
    setProcessingQueuePaused(false, { resumePausedActiveJobs: true });
    return res.json({
      success: true,
      processingQueuePaused: isProcessingQueuePaused(),
      queuedHeavyJobsCount: getQueuedHeavyJobsCount(),
    });
  });

  app.post('/api/tasks/:taskId/pause', async (req, res) => {
    const { taskId } = req.params;
    const task = state.activeTasks[taskId];
    if (!task) {
      return res.status(404).json({ error: "Task not found" });
    }

    const isComposite =
      taskId.startsWith('composite_') ||
      Boolean(task.activeCompositeTaskId);
    const isChatRender =
      taskId.startsWith('render_') ||
      Boolean(task.activeRenderTaskId);

    if (isComposite) {
      const result = await pauseCompositeTask(task.activeCompositeTaskId || taskId);
      if (!result.ok) {
        return res.status(400).json({ error: result.error || "Unable to pause composite job." });
      }
      return res.json({ success: true });
    }

    if (isChatRender) {
      const result = await pauseChatRenderTask(task.activeRenderTaskId || taskId);
      if (!result.ok) {
        return res.status(400).json({ error: result.error || "Unable to pause chat render job." });
      }
      return res.json({ success: true });
    }

    return res.status(400).json({ error: "This task does not support pausing." });
  });

  app.post('/api/tasks/:taskId/resume', async (req, res) => {
    const { taskId } = req.params;
    const task = state.activeTasks[taskId];
    if (!task) {
      return res.status(404).json({ error: "Task not found" });
    }

    const isComposite =
      taskId.startsWith('composite_') ||
      Boolean(task.activeCompositeTaskId);
    const isChatRender =
      taskId.startsWith('render_') ||
      Boolean(task.activeRenderTaskId);

    if (isComposite) {
      const result = await resumeCompositeTask(task.activeCompositeTaskId || taskId, {
        unpauseQueue: true,
      });
      if (!result.ok) {
        return res.status(400).json({ error: result.error || "Unable to resume composite job." });
      }
      return res.json({ success: true });
    }

    if (isChatRender) {
      const result = await resumeChatRenderTask(task.activeRenderTaskId || taskId, {
        unpauseQueue: true,
      });
      if (!result.ok) {
        return res.status(400).json({ error: result.error || "Unable to resume chat render job." });
      }
      return res.json({ success: true });
    }

    return res.status(400).json({ error: "This task does not support resuming." });
  });

  app.post('/api/tasks/:taskId/action', async (req, res) => {
    const { taskId } = req.params;
    const { action } = req.body;
    const task = state.activeTasks[taskId];
    
    if (!task) {
      return res.status(404).json({ error: "Task not found" });
    }

    if (taskId.startsWith('prompt_backfill_')) {
      const captureMode: CaptureMode =
        task.captureMode ||
        (task.channelLogin && state.activeDownloadSessions[task.channelLogin]?.captureMode) ||
        (task.channelLogin ? state.config.channelCaptureModes?.[cleanChannelName(task.channelLogin)] : undefined) ||
        'both';

      const promptCtx = task.promptContext || {};
      const chapters = promptCtx.chapters ?? task.chapters;
      const chapterRawStartOffset = promptCtx.chapterRawStartOffset ?? task.chapterRawStartOffset;
      const currentGameStartOffset = promptCtx.currentGameStartOffset ?? task.currentGameStartOffset;
      const currentGameName = promptCtx.currentGameName ?? task.currentGameName;

      if (action === 'backfill_full' || action === 'yes') {
        addLog(`[Backfill] User accepted Full backfill (mode: ${captureMode}).`);
        if (captureMode !== 'video_only') {
          const chatPromise = resolveLiveChatBackfill(task.channelLogin!, 'full', 0).catch(err => {
            addLog(`[Chat Backfill Error] ${err.message}`);
          });
          if (state.activeDownloadSessions[task.channelLogin!]) {
            state.activeDownloadSessions[task.channelLogin!].activeChatBackfillPromise = chatPromise;
          }
        }
        if (captureMode !== 'chat_only') {
          backfillVod(task.channelLogin!, task.streamId!, task.folderPath!, {
            mode: 'full',
            chapters,
            enableSeamlessMerge: true
          }).catch(err => {
            addLog(`[Backfill] Unhandled error: ${err.message}`);
          });
        }
        removeTask(taskId);
      } else if (action === 'backfill_current_game') {
        const bufferMins = (state.config.gameSwitchBufferMins ?? 5);
        const bufferSec = bufferMins * 60;
        const rawOffset = chapterRawStartOffset ?? currentGameStartOffset ?? 0;
        const finalStartOffset = currentGameStartOffset ?? Math.max(0, rawOffset - bufferSec);

        addLog(`[Backfill] User accepted Current Game Only backfill (${currentGameName || 'Current Game'}, mode: ${captureMode}) from ${formatTimestamp(finalStartOffset)} (${bufferMins}m buffer applied).`);
        if (captureMode !== 'video_only') {
          const chatPromise = resolveLiveChatBackfill(task.channelLogin!, 'current_game', finalStartOffset, currentGameName).catch(err => {
            addLog(`[Chat Backfill Error] ${err.message}`);
          });
          if (state.activeDownloadSessions[task.channelLogin!]) {
            state.activeDownloadSessions[task.channelLogin!].activeChatBackfillPromise = chatPromise;
          }
        }
        if (captureMode !== 'chat_only') {
          backfillVod(task.channelLogin!, task.streamId!, task.folderPath!, {
            mode: 'current_game',
            startOffsetSec: finalStartOffset,
            gameName: currentGameName,
            enableSeamlessMerge: true
          }).catch(err => {
            addLog(`[Backfill] Unhandled error: ${err.message}`);
          });
        }
        removeTask(taskId);
      } else if (action === 'backfill_none' || action === 'no' || action === 'dismiss') {
        addLog(`[Backfill] User chose No Backfill. Continuing live recording.`);
        if (captureMode !== 'video_only') {
          resolveLiveChatBackfill(task.channelLogin!, 'none', 0).catch(err => {
            addLog(`[Chat Backfill Error] ${err.message}`);
          });
        }
        removeTask(taskId);
      }
      return res.json({ success: true });
    }

    if (taskId.startsWith('prompt_resume_gap_')) {
      const channel = task.channelLogin || '';
      const promptCtx = task.promptContext || {};
      const preGapSeq = promptCtx.preGapHighestSeq ?? task.preGapHighestSeq;
      const resumeSeq = promptCtx.resumptionSeq ?? task.resumptionSeq;
      if (action === 'resume_stitch_gap') {
        executeResumeStitchGap(channel).catch(err => {
          addLog(`[Recovery Error] ${err.message}`);
        });
      } else {
        executeResumeVodBackfill(channel, preGapSeq, resumeSeq).catch(err => {
          addLog(`[Recovery Error] ${err.message}`);
        });
      }
      removeTask(taskId);
      return res.json({ success: true });
    }

    if (action === 'manual_splice_now') {
      const channel = task.channelLogin || (task.folderPath ? path.basename(path.dirname(task.folderPath)) : '');
      if (channel) {
        manualSpliceGame(channel).then(() => {
          addLog(`[Manual Splice] Spliced game segment successfully.`);
        }).catch(err => {
          addLog(`[Manual Splice Error] ${err.message}`);
        });
      }
      removeTask(taskId);
      return res.json({ success: true });
    }

    if (taskId.startsWith('chat_') && action === 'cancel') {
      task.cancelled = true;
      return res.json({ success: true });
    }

    if (action === 'open_folder') {
      const folderToOpen = task.exportFolderPath || task.folderPath || getResolvedSavePath();
      const result = await openFolderInOs(folderToOpen);
      if (!result.success) {
        addLog(`[Explorer] Could not open folder for task ${taskId}: ${result.error}`);
      }
      return res.json(result);
    }

    if (action === 'retry_stitch') {
      if (!task.folderPath) {
        return res.status(400).json({ error: "Task is missing folder path" });
      }
      const newTaskId = `stitch_${Date.now()}`;
      updateTask(newTaskId, "Stitching Video", "Scanning sequence files...", "running", false, undefined);
      const retrySpec: CompilationJobSpec = task.retrySpec
        ? { ...task.retrySpec, taskId: newTaskId, preserveTaskOnSuccess: true }
        : {
            kind: 'live_segment',
            taskId: newTaskId,
            preserveTaskOnSuccess: true,
            folderPath: task.folderPath,
            channelLogin: task.channelLogin || '',
            captureMode: task.captureMode || 'both',
            games: task.games || [],
            chatFilePath: task.chatFilePath,
            videoDurationSeconds: task.videoDurationSeconds,
          };

      enqueueCompilationJob(retrySpec).then(() => {
        updateTask(newTaskId, "Stitching Video", "Stitching Complete.", "success", false, [
          { label: "Open Folder", value: "open_folder" },
          { label: "Close", value: "dismiss" }
        ]);
      }).catch(err => {
        addLog(`[Stitch] Unhandled error during retry stitch: ${err.message}`);
      });
      removeTask(taskId);
      return res.json({ success: true });
    }

    if (action === 'dismiss') {
      removeTask(taskId);
      return res.json({ success: true });
    }

    if (action === 'download_vod_chat') {
      if (!task.folderPath || !task.channelLogin) {
        return res.status(400).json({ error: "Task is missing folder path or channel login" });
      }
      downloadVodChat(task.channelLogin, task.folderPath).catch(err => {
        addLog(`[Chat] Unhandled error downloading VOD chat: ${err.message}`);
      });
      return res.json({ success: true });
    }

    if (action === 'render_chat') {
      if (!task.folderPath || !task.channelLogin) {
        return res.status(400).json({ error: "Task is missing folder path or channel login" });
      }

      const fallbackW = (state.config.chatRender && state.config.chatRender.width) || 350;
      const fallbackH = (state.config.chatRender && state.config.chatRender.height) || 800;

      const sanitizeDimension = (val: any, fallback: number): number => {
        const parsed = parseInt(String(val), 10);
        if (isNaN(parsed) || parsed < 100 || parsed > 7680) return fallback;
        return parsed;
      };

      const sanitizeFilename = (fn: any): string => {
        if (typeof fn !== 'string') return '';
        return path.basename(fn.trim()).replace(/[^a-zA-Z0-9._-]/g, '');
      };

      const { segments, width, height } = req.body;
      const hasPipelineStages = Boolean(task.pipelineStages && task.pipelineStages.length > 0);
      if (segments !== undefined) {
        if (!Array.isArray(segments) || segments.length === 0) {
          return res.status(400).json({ error: "segments must be a non-empty array" });
        }
        const sanitizedSegments = segments.map((s: any) => ({
          filename: sanitizeFilename(s?.filename),
          width: sanitizeDimension(s?.width, fallbackW),
          height: sanitizeDimension(s?.height, fallbackH)
        }));

        startChatRenderMultiple(task.channelLogin, task.folderPath, sanitizedSegments, {
          autoCompositeOverride: false,
          pipelineTaskId: hasPipelineStages && sanitizedSegments.length === 1 ? taskId : undefined,
        }).catch(err => {
          addLog(`[Render] Unhandled error: ${err.message}`);
        });
      } else {
        const validW = sanitizeDimension(width, fallbackW);
        const validH = sanitizeDimension(height, fallbackH);

        startChatRenderMultiple(task.channelLogin, task.folderPath, [{ filename: '', width: validW, height: validH }], {
          autoCompositeOverride: false,
          pipelineTaskId: hasPipelineStages ? taskId : undefined,
        }).catch(err => {
          addLog(`[Render] Unhandled error: ${err.message}`);
        });
      }
      return res.json({ success: true });
    }

    if (
      action === 'cancel_render' ||
      (action === 'cancel' && (taskId.startsWith('render_') || Boolean(task.activeRenderTaskId)))
    ) {
      abortChatProcess(task.activeRenderTaskId || taskId);
      return res.json({ success: true });
    }

    if (
      action === 'cancel' &&
      (taskId.startsWith('composite_') || Boolean(task.activeCompositeTaskId))
    ) {
      abortCompositeJob(task.activeCompositeTaskId || taskId);
      return res.json({ success: true });
    }

    if (action === 'cancel' && taskId.startsWith('vod_browser_')) {
      cancelVodBrowserTask(taskId);
      return res.json({ success: true });
    }

    if (
      action === 'toggle_auto_delete' &&
      (taskId.startsWith('composite_') || Boolean(task.activeCompositeTaskId))
    ) {
      const nextVal = toggleCompositeAutoDelete(task.activeCompositeTaskId || taskId);
      if (nextVal === null) {
        return res.status(404).json({ error: "Composite job not found or already completed." });
      }
      return res.json({ success: true, autoDeleteInputs: nextVal });
    }

    res.status(400).json({ error: "Unknown task action" });
  });

  // Phase 2: Headless Video + Chat Compositor Endpoints
  app.get("/api/compositor/encoders", async (req, res) => {
    try {
      const refresh = req.query.refresh === "1" || req.query.refresh === "true";
      const probe = await probeCompositorEncoders(state.config?.tdPath, refresh);
      return res.json(probe);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to probe GPU encoders." });
    }
  });

  app.get("/api/compositor/pairs", (req, res) => {
    try {
      const folder = typeof req.query.folder === "string" ? req.query.folder : undefined;
      const scan = scanCompositorFolders(folder);
      return res.json(scan);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to scan compositor folders." });
    }
  });

  app.post("/api/compositor/probe", async (req, res) => {
    try {
      const { videoPath, chatPath } = req.body || {};
      const validVideo = validateMediaFilePath(videoPath, new Set([".mp4", ".mkv", ".mov", ".ts"]), "Gameplay video");
      const validChat = validateMediaFilePath(chatPath, new Set([".webm", ".mp4", ".mkv", ".mov"]), "Rendered chat video");
      const [video, chat] = await Promise.all([
        probeMediaInfo(validVideo, state.config?.tdPath),
        probeMediaInfo(validChat, state.config?.tdPath),
      ]);
      return res.json({ video, chat });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to probe media files." });
    }
  });

  app.post("/api/compositor/preview", async (req, res) => {
    try {
      const payload = (req.body || {}) as CompositorPreviewRequest;
      const preview = await generateCompositePreviewFrame(payload);
      return res.json(preview);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to render preview frame." });
    }
  });

  app.post("/api/compositor/start", async (req, res) => {
    try {
      const payload = (req.body || {}) as CompositorJobRequest;
      const result = await enqueueCompositeJob(payload);
      return res.json({ success: true, ...result });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to enqueue composite export." });
    }
  });

  app.post("/api/compositor/profiles", async (req, res) => {
    try {
      const { gameName, layout, remove } = req.body || {};
      const cleanName = typeof gameName === "string" ? gameName.trim() : "";
      if (!cleanName) {
        return res.status(400).json({ error: "gameName is required." });
      }
      const comp = sanitizeCompositorConfig(state.config.compositor);
      const nextProfiles: CompositorGameProfile[] = comp.gameProfiles.filter(
        (p) => p.gameName.trim().toLowerCase() !== cleanName.toLowerCase()
      );
      if (!remove) {
        nextProfiles.push({
          gameName: cleanName,
          ...sanitizeCompositorLayout(layout, comp.defaultLayout),
        });
      }
      comp.gameProfiles = nextProfiles;
      await saveConfigAtomic({ ...state.config, compositor: comp });
      return res.json({ success: true, gameProfiles: comp.gameProfiles, config: state.config });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to save compositor profile." });
    }
  });

  app.post("/api/compositor/counters", async (req, res) => {
    try {
      const { channelLogin, displayName, nextStreamNumber, gameKey, gameLabel, nextGameStreamNumber } =
        req.body || {};
      const cleaned = cleanChannelName(channelLogin || displayName || "");
      if (!cleaned) {
        return res.status(400).json({ error: "channelLogin is required." });
      }
      const comp = sanitizeCompositorConfig(state.config.compositor);
      const existing = comp.channelCounters[cleaned] || {
        channelLogin: cleaned,
        displayName: (displayName || cleaned).trim(),
        nextStreamNumber: 1,
        games: {},
      };
      if (typeof displayName === "string" && displayName.trim()) {
        existing.displayName = displayName.trim();
      }
      const parsedStream = parseInt(String(nextStreamNumber), 10);
      if (Number.isFinite(parsedStream) && parsedStream >= 1) {
        existing.nextStreamNumber = parsedStream;
      }
      const gSlug = normalizeGameSlug(gameKey || gameLabel || "");
      if (gSlug) {
        const parsedGame = parseInt(String(nextGameStreamNumber), 10);
        existing.games[gSlug] = {
          displayName: (gameLabel || existing.games[gSlug]?.displayName || gSlug).trim(),
          nextStreamNumber:
            Number.isFinite(parsedGame) && parsedGame >= 1
              ? parsedGame
              : existing.games[gSlug]?.nextStreamNumber || 1,
        };
      }
      comp.channelCounters[cleaned] = existing;
      await saveConfigAtomic({ ...state.config, compositor: comp });
      return res.json({ success: true, channelCounters: comp.channelCounters, config: state.config });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to update stream counters." });
    }
  });

  app.post("/api/compositor/open-export-folder", async (req, res) => {
    const exportDir = getResolvedExportPath();
    try {
      await fs.promises.mkdir(exportDir, { recursive: true });
    } catch {}
    const result = await openFolderInOs(exportDir);
    return res.json(result);
  });

  // VOD Browser Endpoints
  app.get("/api/vods/catalog", async (req, res) => {
    try {
      const query = String(req.query.q || req.query.channel || "").trim();
      if (!query) {
        return res.status(400).json({ error: "Enter a Twitch channel handle or VOD URL / ID." });
      }
      const rawType = String(req.query.type || "ARCHIVE").toUpperCase();
      const archiveType: VodArchiveType =
        rawType === "HIGHLIGHT" || rawType === "UPLOAD" ? rawType : "ARCHIVE";
      const limit = Math.max(1, Math.min(30, parseInt(String(req.query.limit || "12"), 10) || 12));
      const after = req.query.after ? String(req.query.after) : undefined;

      const catalog = await queryVodBrowserCatalog({
        query,
        archiveType,
        limit,
        after,
      });
      return res.json(catalog);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to load VOD catalog." });
    }
  });

  app.get("/api/vods/:vodId", async (req, res) => {
    try {
      const item = await getSingleVodCatalogItem(req.params.vodId);
      return res.json(item);
    } catch (err: any) {
      return res.status(404).json({ error: err?.message || "VOD not found." });
    }
  });

  app.post("/api/vods/download", async (req, res) => {
    try {
      const payload = (req.body || {}) as VodDownloadRequest;
      if (!payload.vodId) {
        return res.status(400).json({ error: "vodId is required." });
      }
      const result = await startVodBrowserDownload(payload);
      return res.json(result);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to start VOD download." });
    }
  });

  app.post("/api/render/manual", async (req, res) => {
    const { filePath, width, height } = req.body;
    if (!filePath || typeof filePath !== 'string') {
      return res.status(400).json({ error: "File path is required" });
    }

    let trimmedPath = filePath.trim().replace(/^["']|["']$/g, ''); // strip any wrapping quotes
    const baseSavePath = getResolvedSavePath();

    // Auto-heal legacy path containing NewDownloader
    if (trimmedPath.toLowerCase().includes("newdownloader")) {
      const afterDownloads = trimmedPath.replace(/^.*?[\\/]downloads[\\/]?/i, '');
      trimmedPath = path.join(baseSavePath, afterDownloads);
    }
    
    // Check direct path or corresponding unsealed .comments.jsonl journal first
    if (!hasChatSource(trimmedPath)) {
      // If relative, check against PROJECT_ROOT and baseSavePath
      if (!path.isAbsolute(trimmedPath)) {
        const rootCombined = path.resolve(PROJECT_ROOT, trimmedPath);
        const saveCombined = path.resolve(baseSavePath, trimmedPath);
        if (hasChatSource(rootCombined)) {
          trimmedPath = rootCombined;
        } else if (hasChatSource(saveCombined)) {
          trimmedPath = saveCombined;
        }
      }

      if (!hasChatSource(trimmedPath) && fs.existsSync(baseSavePath)) {
        // Try searching one level deep in subdirectories of savePath
        try {
          const subEntries = fs.readdirSync(baseSavePath, { withFileTypes: true });
          let found = false;
          for (const sub of subEntries) {
            if (sub.isDirectory()) {
              const subCombined = path.join(baseSavePath, sub.name, path.basename(trimmedPath));
              if (hasChatSource(subCombined)) {
                trimmedPath = subCombined;
                found = true;
                break;
              }
            }
          }
          if (!found) {
            return res.status(404).json({ error: `File not found: "${trimmedPath}". Please check that the file exists.` });
          }
        } catch (e) {
          return res.status(404).json({ error: `File not found: "${trimmedPath}"` });
        }
      } else if (!hasChatSource(trimmedPath)) {
        return res.status(404).json({ error: `File not found: "${trimmedPath}". Please verify that the file exists.` });
      }
    }

    if (!trimmedPath.toLowerCase().endsWith('.json')) {
      return res.status(400).json({ error: "Only .json chat files are supported" });
    }

    const customWidth = width ? parseInt(String(width), 10) : undefined;
    const customHeight = height ? parseInt(String(height), 10) : undefined;

    // Start render in background task
    startManualChatRender(trimmedPath, customWidth, customHeight).catch(err => {
      addLog(`[Manual Render] Error: ${err?.stack || err?.message || err}`);
    });

    res.json({ success: true, message: `Manual chat render started for ${path.basename(trimmedPath)}` });
  });

  // Chat Renderer Studio Endpoints (v6.10.0+)
  app.get("/api/chat-render/capabilities", async (req, res) => {
    try {
      const refresh = req.query.refresh === "1" || req.query.refresh === "true";
      const caps = await probeChatRenderCapabilities(refresh);
      return res.json(caps);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || "Failed to probe ChatRenderCLI capabilities." });
    }
  });

  app.get("/api/chat-render/archives", async (req, res) => {
    try {
      const folder = typeof req.query.folder === "string" ? req.query.folder : undefined;
      const result = await scanChatRenderArchives(folder);
      return res.json(result);
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to scan chat archives." });
    }
  });

  app.post("/api/chat-render/inspect", async (req, res) => {
    try {
      const filePath = req.body?.filePath;
      const item = await inspectSingleChatArchive(filePath);
      return res.json({ item });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to inspect chat archive." });
    }
  });

  app.post("/api/chat-render/preview", async (req, res) => {
    try {
      const payload = (req.body || {}) as ChatPreviewRequest;
      const result = await generateChatPreview(payload);
      return res.json(result);
    } catch (err: any) {
      if (err?.code === "PREVIEW_CANCELLED") {
        return res.status(499).json({ cancelled: true, error: "Preview cancelled." });
      }
      return res.status(400).json({ error: err?.message || "Failed to generate chat preview." });
    }
  });

  app.post("/api/chat-render/preview/cancel", (req, res) => {
    const clientId = typeof req.body?.previewClientId === "string" ? req.body.previewClientId : "default";
    const cancelled = cancelChatPreview(clientId);
    return res.json({ success: true, cancelled });
  });

  app.get("/api/chat-render/preview-media/:previewId", (req, res) => {
    const artifact = getPreviewArtifactById(req.params.previewId);
    if (!artifact) {
      return res.status(404).json({ error: "Preview media expired or not found." });
    }

    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", "bytes");

    const rangeHeader = req.headers.range;
    if (rangeHeader && artifact.mimeType.startsWith("video/")) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.status(416).setHeader("Content-Range", `bytes */${artifact.sizeBytes}`);
        return res.end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(artifact.sizeBytes - 1, parseInt(match[2], 10)) : artifact.sizeBytes - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= artifact.sizeBytes) {
        res.status(416).setHeader("Content-Range", `bytes */${artifact.sizeBytes}`);
        return res.end();
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${artifact.sizeBytes}`,
        "Content-Length": chunkSize,
        "Content-Type": artifact.mimeType,
      });
      const stream = fs.createReadStream(artifact.filePath, { start, end });
      stream.on("error", () => {
        if (!res.headersSent) res.status(500).end();
        else res.end();
      });
      return stream.pipe(res);
    }

    res.writeHead(200, {
      "Content-Length": artifact.sizeBytes,
      "Content-Type": artifact.mimeType,
    });
    const stream = fs.createReadStream(artifact.filePath);
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    return stream.pipe(res);
  });

  app.post("/api/chat-render/batch", async (req, res) => {
    try {
      const payload = (req.body || {}) as ChatRenderStudioBatchRequest;
      if (!Array.isArray(payload.items) || payload.items.length === 0) {
        return res.status(400).json({ error: "Select at least one chat JSON file to render." });
      }
      if (payload.items.length > 50) {
        return res.status(400).json({ error: "Batch size is limited to 50 files per request." });
      }

      const fallbackW = state.config.chatRender?.width || 350;
      const fallbackH = state.config.chatRender?.height || 800;
      const autoComposite = Boolean(payload.autoComposite);
      const chatRenderOverrides =
        payload.chatRenderOverrides && typeof payload.chatRenderOverrides === "object"
          ? payload.chatRenderOverrides
          : undefined;
      const syncOffsetOverride =
        payload.syncOffsetOverride !== undefined &&
        payload.syncOffsetOverride !== null &&
        Number.isFinite(Number(payload.syncOffsetOverride))
          ? Number(payload.syncOffsetOverride)
          : null;

      const validatedItems = await Promise.all(
        payload.items.map(async (item) => {
          const resolvedPath = validateExistingFilePath(
            item.filePath,
            new Set([".json"]),
            "Chat JSON file"
          );
          const inspected = await inspectSingleChatArchive(resolvedPath);
          const trimStartSec =
            item.trimStartSec !== undefined &&
            item.trimStartSec !== null &&
            Number.isFinite(Number(item.trimStartSec)) &&
            Number(item.trimStartSec) >= 0
              ? Number(item.trimStartSec)
              : null;
          const trimEndSec =
            item.trimEndSec !== undefined &&
            item.trimEndSec !== null &&
            Number.isFinite(Number(item.trimEndSec)) &&
            Number(item.trimEndSec) > 0
              ? Number(item.trimEndSec)
              : null;
          if (trimStartSec !== null && trimEndSec !== null && trimEndSec <= trimStartSec) {
            throw new Error(
              `Trim end (${trimEndSec}s) must be greater than trim start (${trimStartSec}s) for ${inspected.chatJsonFilename}.`
            );
          }
          return {
            inspected,
            width: clampEvenDimension(item.width, inspected.recommendedWidth || fallbackW),
            height: clampEvenDimension(item.height, inspected.recommendedHeight || fallbackH),
            trimStartSec,
            trimEndSec,
            customOutputName:
              typeof item.customOutputName === "string" && item.customOutputName.trim()
                ? item.customOutputName.trim()
                : undefined,
          };
        })
      );

      for (const entry of validatedItems) {
        addLog(
          `[Chat Renderer Studio] Queuing ${entry.inspected.chatJsonFilename} (${entry.width}×${entry.height}${autoComposite ? ", Auto-Composite ON" : ""})...`
        );
        startChatRenderMultiple(
          entry.inspected.channelLogin || "manual",
          entry.inspected.folderPath,
          [
            {
              filename: entry.inspected.chatJsonFilename,
              width: entry.width,
              height: entry.height,
              trimStartSec: entry.trimStartSec,
              trimEndSec: entry.trimEndSec,
              customOutputName: entry.customOutputName,
            },
          ],
          {
            autoCompositeOverride: autoComposite,
            chatRenderOverrides,
            syncOffsetOverride,
          }
        ).catch((err) => {
          addLog(`[Chat Renderer Studio] Render failed for ${entry.inspected.chatJsonFilename}: ${err?.message || err}`);
        });
      }

      return res.json({
        success: true,
        queuedCount: validatedItems.length,
        message:
          validatedItems.length === 1
            ? `Queued chat render for ${validatedItems[0].inspected.chatJsonFilename}`
            : `Queued ${validatedItems.length} chat render jobs`,
      });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || "Failed to queue batch chat render." });
    }
  });

  app.post("/api/start", (req, res) => {
    const requestedChannels = req.body.channels;
    const singleChannel = req.body.channel;

    if (singleChannel) {
      const cleaned = cleanChannelName(singleChannel);
      if (!cleaned) return res.status(400).json({ error: "Invalid channel name" });

      if (!state.monitoredChannels.some(c => cleanChannelName(c) === cleaned)) {
        if (state.monitoredChannels.length >= 2) {
          return res.status(400).json({ error: "Maximum 2 monitored channels allowed. Stop an active stream first." });
        }
        state.monitoredChannels.push(cleaned);
      }
      state.config.isMonitoring = state.monitoredChannels.length > 0;
      startMonitoring();
      addLog(`Started monitoring channel: @${cleaned}`);
      emitSessionsDelta(true);
      return res.json({ status: "ok", monitoredChannels: state.monitoredChannels });
    }

    const targetChannels = (requestedChannels && requestedChannels.length > 0) ? requestedChannels : state.config.channels;
    if (!targetChannels || targetChannels.length === 0) return res.status(400).json({ error: "At least one channel required" });

    const cleanedTargets: string[] = Array.from(new Set<string>((targetChannels || []).map((c: string) => cleanChannelName(c)).filter(Boolean)));
    if (cleanedTargets.length > 2) return res.status(400).json({ error: "Maximum 2 channels allowed" });

    state.config.isMonitoring = true;
    state.monitoredChannels = cleanedTargets;
    startMonitoring();
    addLog(`Started monitoring channels: ${state.monitoredChannels.join(', ')}`);
    emitSessionsDelta(true);
    res.json({ status: "ok", monitoredChannels: state.monitoredChannels });
  });

  app.post("/api/stop", async (req, res) => {
    const singleChannel = req.body.channel;

    if (singleChannel) {
      const cleaned = cleanChannelName(singleChannel);
      state.monitoredChannels = state.monitoredChannels.filter(c => cleanChannelName(c) !== cleaned);
      state.config.isMonitoring = state.monitoredChannels.length > 0;
      if (state.monitoredChannels.length === 0) {
        stopMonitoringTimer();
      }

      const matchingKey = Object.keys(state.activeDownloadSessions).find(k => cleanChannelName(k) === cleaned);
      if (matchingKey) {
        const activeSession = state.activeDownloadSessions[matchingKey];
        if (activeSession) {
          addLog(`Stopped monitoring for @${cleaned}. Triggering background tasks (chat & stitching)...`);
          const sessionData = { ...activeSession };
          await stopActiveDownload(matchingKey);
          triggerFinalizeFlow(sessionData, cleaned);
        }
      } else {
        addLog(`Stopped monitoring for @${cleaned}`);
      }
      emitSessionsDelta(true);
      return res.json({ status: "ok", monitoredChannels: state.monitoredChannels });
    }

    state.config.isMonitoring = false;
    stopMonitoringTimer();
    
    const sessionKeys = Object.keys(state.activeDownloadSessions);
    if (sessionKeys.length > 0) {
      addLog("Stopped monitoring. Triggering background tasks (chat & stitching)...");
      for (const key of sessionKeys) {
        const session = state.activeDownloadSessions[key];
        if (session) {
          const sessionData = { ...session };
          await stopActiveDownload(key);
          triggerFinalizeFlow(sessionData, sessionData.channel);
        }
      }
    } else {
      addLog("Stopped monitoring");
    }
    state.monitoredChannels = [];
    emitSessionsDelta(true);
    res.json({ status: "ok" });
  });

  app.post("/api/reset", async (req, res) => {
    try {
      addLog("[Panic Reset] Initiating emergency program reboot. Terminating all active processes and tasks...");

      // 1. Immediately halt stream monitoring loop
      state.config.isMonitoring = false;
      stopMonitoringTimer();

      // 2. Abort all FFmpeg video stitching processes immediately
      abortAllFfmpegProcesses();

      // 3. Abort all TwitchDownloader CLI chat rendering & preview processes immediately
      abortAllChatProcesses();
      abortAllChatPreviewProcesses();

      // 3b. Abort all Headless Compositor FFmpeg jobs immediately
      abortAllCompositeJobs();

      // 4. Cancel all active background tasks so running loops exit immediately
      for (const task of Object.values(state.activeTasks)) {
        task.cancelled = true;
        task.status = 'cancelled';
      }

      // 5. Safely stop and seal all active live download sessions to preserve valid JSON on disk
      const activeChannels = Object.keys(state.activeDownloadSessions);
      await Promise.all(activeChannels.map(channel => stopActiveDownload(channel).catch(err => {
        addLog(`[Reset] Error stopping session for ${channel}: ${err.message}`);
      })));

      // 6. Clear in-memory state
      state.activeTasks = {};
      state.logs = [];
      state.monitoredChannels = [];
      emitLogsCleared();
      emitTasksDelta(() => [], true);
      emitSessionsDelta(true);

      // 7. Flush state synchronously to state.json to avoid ghost restorations
      flushStateSync();

      addLog("[Panic Reset] Program reboot complete. All background tasks, FFmpeg renders, and recordings terminated.");
      res.json({ status: "ok" });
    } catch (err: any) {
      addLog(`[Panic Reset Error] ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

}
