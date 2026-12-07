import type {
  CaptureMode,
  ChannelMetadataCounter,
  ChatFileProfileInfo,
  ChatPreviewRequest,
  ChatPreviewResponse,
  ChatRenderArchiveItem,
  ChatRenderCapabilities,
  ChatRenderFolderScanResult,
  ChatRenderStudioBatchRequest,
  CompositorEncoderProbeResult,
  CompositorFolderScanResult,
  CompositorGameProfile,
  CompositorJobRequest,
  CompositorLayoutSettings,
  CompositorMediaMetadata,
  CompositorPreviewRequest,
  CompositorPreviewResponse,
  Config,
  GameResolutionProfile,
  LogVerbosity,
  RecentFolderItem,
  Status,
  VodArchiveType,
  VodCatalogItem,
  VodCatalogResponse,
  VodDownloadRequest,
} from "../types";

export class ApiClientError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });

  const contentType = res.headers.get("content-type") || "";
  const isJson = contentType.includes("application/json");
  const data = isJson ? await res.json().catch(() => null) : null;

  if (!res.ok) {
    const errMsg =
      (data && (data.error || data.message)) ||
      `Request failed (${res.status} ${res.statusText})`;
    throw new ApiClientError(errMsg, res.status);
  }

  return data as T;
}

export interface SpliceGamePayload {
  channel: string;
  action:
    | "append_previous"
    | "prepend_previous"
    | "extract_clip"
    | "split_new_part"
    | "await_next_game";
  clipScope?: "whole_game" | "custom_duration";
  clipMinutes?: number;
  leadingBufferMinutes?: number;
  subsumeCurrentGame?: boolean;
}

export interface TaskChatFilesResponse {
  files: string[];
  fileDetails: ChatFileProfileInfo[];
}

export interface TaskActionPayload {
  action: string;
  width?: number;
  height?: number;
  segments?: {
    filename: string;
    width: number;
    height: number;
  }[];
}

export const vodApi = {
  getStatus(): Promise<Status> {
    return requestJson<Status>("/api/status");
  },

  getConfig(): Promise<Config> {
    return requestJson<Config>("/api/config");
  },

  saveConfig(config: Config): Promise<Config> {
    return requestJson<Config>("/api/config", {
      method: "POST",
      body: JSON.stringify(config),
    });
  },

  setLogVerbosity(verbosity: LogVerbosity): Promise<{ logVerbosity: LogVerbosity }> {
    return requestJson<{ logVerbosity: LogVerbosity }>("/api/log-verbosity", {
      method: "POST",
      body: JSON.stringify({ verbosity }),
    });
  },

  startMonitoring(payload: { channel?: string; channels?: string[] }): Promise<{
    status: string;
    monitoredChannels?: string[];
  }> {
    return requestJson("/api/start", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  stopMonitoring(payload: { channel?: string }): Promise<{
    status: string;
    monitoredChannels?: string[];
  }> {
    return requestJson("/api/stop", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  forceStitch(channel: string): Promise<{ success: boolean }> {
    return requestJson("/api/force-stitch", {
      method: "POST",
      body: JSON.stringify({ channel }),
    });
  },

  openFolder(folderPath?: string): Promise<{
    success: boolean;
    folderPath: string;
    error?: string;
  }> {
    return requestJson("/api/open-folder", {
      method: "POST",
      body: JSON.stringify({ folderPath }),
    });
  },

  toggleSessionAutoRender(
    channel: string,
    enabled: boolean
  ): Promise<{
    success: boolean;
    channel: string;
    enabled: boolean;
    config: Config;
  }> {
    return requestJson(`/api/sessions/${encodeURIComponent(channel)}/auto-render`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    });
  },

  toggleSessionAutoComposite(
    channel: string,
    enabled: boolean
  ): Promise<{
    success: boolean;
    channel: string;
    enabled: boolean;
    config: Config;
  }> {
    return requestJson(`/api/sessions/${encodeURIComponent(channel)}/auto-composite`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    });
  },

  setSessionCaptureMode(
    channel: string,
    captureMode: CaptureMode
  ): Promise<{
    success: boolean;
    channel: string;
    mode: CaptureMode;
    config: Config;
  }> {
    return requestJson(`/api/sessions/${encodeURIComponent(channel)}/capture-mode`, {
      method: "POST",
      body: JSON.stringify({ mode: captureMode, captureMode }),
    });
  },

  saveGameProfile(payload: {
    gameName: string;
    width: number;
    height: number;
    remove?: boolean;
  }): Promise<{
    success: boolean;
    gameProfiles: GameResolutionProfile[];
    config: Config;
  }> {
    return requestJson("/api/game-profiles", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  getRecentFolders(): Promise<{ baseSavePath: string; folders: RecentFolderItem[] }> {
    return requestJson("/api/recent-folders");
  },

  recoverFolderVideo(folderPath: string): Promise<{
    success: boolean;
    taskId: string;
    folderPath: string;
    error?: string;
  }> {
    return requestJson("/api/recover-folder-video", {
      method: "POST",
      body: JSON.stringify({ folderPath }),
    });
  },

  spliceGame(payload: SpliceGamePayload): Promise<{
    success: boolean;
    message?: string;
    inMemoryAbsorb?: boolean;
    absorbedGameName?: string;
    gameName?: string;
  }> {
    return requestJson("/api/channels/splice-game", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  overrideBuffer(
    channel: string,
    gameIndex?: number
  ): Promise<{ success: boolean; message?: string }> {
    return requestJson("/api/channels/override-buffer", {
      method: "POST",
      body: JSON.stringify({ channel, gameIndex }),
    });
  },

  getTaskChatFiles(taskId: string): Promise<TaskChatFilesResponse> {
    return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/chat-files`);
  },

  getChatFileProfile(filePath: string): Promise<{
    width: number;
    height: number;
    gameName?: string;
    matchedProfile?: string;
    isCustomProfile?: boolean;
  }> {
    return requestJson("/api/chat-file-profile", {
      method: "POST",
      body: JSON.stringify({ filePath }),
    });
  },

  dismissCompletedTasks(): Promise<{ success: boolean; count: number }> {
    return requestJson("/api/tasks/dismiss-completed", {
      method: "POST",
    });
  },

  pauseProcessingQueue(): Promise<{
    success: boolean;
    processingQueuePaused: boolean;
    queuedHeavyJobsCount: number;
  }> {
    return requestJson("/api/tasks/queue/pause", {
      method: "POST",
    });
  },

  resumeProcessingQueue(): Promise<{
    success: boolean;
    processingQueuePaused: boolean;
    queuedHeavyJobsCount: number;
  }> {
    return requestJson("/api/tasks/queue/resume", {
      method: "POST",
    });
  },

  pauseTask(taskId: string): Promise<{ success: boolean }> {
    return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/pause`, {
      method: "POST",
    });
  },

  resumeTask(taskId: string): Promise<{ success: boolean }> {
    return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/resume`, {
      method: "POST",
    });
  },

  runTaskAction(taskId: string, payload: TaskActionPayload): Promise<{ success: boolean }> {
    return requestJson(`/api/tasks/${encodeURIComponent(taskId)}/action`, {
      method: "POST",
    body: JSON.stringify(payload),
    });
  },

  startManualRender(payload: {
    filePath: string;
    width: number;
    height: number;
  }): Promise<{ success: boolean; message?: string; error?: string }> {
    return requestJson("/api/render/manual", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  emergencyReset(): Promise<{ status: string }> {
    return requestJson("/api/reset", {
      method: "POST",
    });
  },

  queryVodCatalog(
    params: {
      query: string;
      type?: VodArchiveType;
      limit?: number;
      after?: string;
    },
    signal?: AbortSignal
  ): Promise<VodCatalogResponse> {
    const search = new URLSearchParams();
    search.set("q", params.query);
    if (params.type) search.set("type", params.type);
    if (params.limit) search.set("limit", String(params.limit));
    if (params.after) search.set("after", params.after);
    return requestJson<VodCatalogResponse>(`/api/vods/catalog?${search.toString()}`, {
      signal,
    });
  },

  getVodDetails(vodId: string): Promise<VodCatalogItem> {
    return requestJson<VodCatalogItem>(`/api/vods/${encodeURIComponent(vodId)}`);
  },

  startVodDownload(payload: VodDownloadRequest): Promise<{
    success: boolean;
    taskId: string;
    folderPath: string;
    sliceCount: number;
  }> {
    return requestJson("/api/vods/download", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  probeCompositorEncoders(refresh = false): Promise<CompositorEncoderProbeResult> {
    return requestJson<CompositorEncoderProbeResult>(
      `/api/compositor/encoders${refresh ? "?refresh=1" : ""}`
    );
  },

  scanCompositorPairs(folder?: string): Promise<CompositorFolderScanResult> {
    const qs = folder ? `?folder=${encodeURIComponent(folder)}` : "";
    return requestJson<CompositorFolderScanResult>(`/api/compositor/pairs${qs}`);
  },

  probeCompositorMedia(payload: {
    videoPath: string;
    chatPath: string;
  }): Promise<{ video: CompositorMediaMetadata; chat: CompositorMediaMetadata }> {
    return requestJson("/api/compositor/probe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  previewCompositeFrame(
    payload: CompositorPreviewRequest
  ): Promise<CompositorPreviewResponse> {
    return requestJson<CompositorPreviewResponse>("/api/compositor/preview", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  startCompositeJob(payload: CompositorJobRequest): Promise<{
    success: boolean;
    taskId: string;
    outputVideoPath: string;
    outputSidecarPath?: string;
    exportDir: string;
  }> {
    return requestJson("/api/compositor/start", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  saveCompositorProfile(payload: {
    gameName: string;
    layout?: CompositorLayoutSettings;
    remove?: boolean;
  }): Promise<{
    success: boolean;
    gameProfiles: CompositorGameProfile[];
    config: Config;
  }> {
    return requestJson("/api/compositor/profiles", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  saveCompositorCounters(payload: {
    channelLogin: string;
    displayName?: string;
    nextStreamNumber?: number;
    gameKey?: string;
    gameLabel?: string;
    nextGameStreamNumber?: number;
  }): Promise<{
    success: boolean;
    channelCounters: Record<string, ChannelMetadataCounter>;
    config: Config;
  }> {
    return requestJson("/api/compositor/counters", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  openExportFolder(): Promise<{
    success: boolean;
    folderPath: string;
    error?: string;
  }> {
    return requestJson("/api/compositor/open-export-folder", {
      method: "POST",
    });
  },

  getChatRenderCapabilities(refresh = false): Promise<ChatRenderCapabilities> {
    return requestJson<ChatRenderCapabilities>(
      `/api/chat-render/capabilities${refresh ? "?refresh=1" : ""}`
    );
  },

  scanChatRenderArchives(folder?: string): Promise<ChatRenderFolderScanResult> {
    const qs = folder ? `?folder=${encodeURIComponent(folder)}` : "";
    return requestJson<ChatRenderFolderScanResult>(`/api/chat-render/archives${qs}`);
  },

  inspectChatRenderArchive(filePath: string): Promise<{ item: ChatRenderArchiveItem }> {
    return requestJson<{ item: ChatRenderArchiveItem }>("/api/chat-render/inspect", {
      method: "POST",
      body: JSON.stringify({ filePath }),
    });
  },

  generateChatPreview(
    payload: ChatPreviewRequest,
    signal?: AbortSignal
  ): Promise<ChatPreviewResponse> {
    return requestJson<ChatPreviewResponse>("/api/chat-render/preview", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  },

  cancelChatPreview(previewClientId: string): Promise<{ success: boolean; cancelled: boolean }> {
    return requestJson("/api/chat-render/preview/cancel", {
      method: "POST",
      body: JSON.stringify({ previewClientId }),
    });
  },

  startChatRenderBatch(payload: ChatRenderStudioBatchRequest): Promise<{
    success: boolean;
    queuedCount: number;
    message: string;
  }> {
    return requestJson("/api/chat-render/batch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
};
