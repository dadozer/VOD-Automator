export type CaptureMode = 'both' | 'video_only' | 'chat_only';
export type LogVerbosity = 'minimal' | 'standard' | 'verbose' | 'debug';

export interface GameResolutionProfile {
  gameName: string;
  width: number;
  height: number;
}

export interface ChatRenderConfig {
  syncOffset?: number;
  syncOffsetHevc?: number;
  width: number;
  height: number;
  gameProfiles?: GameResolutionProfile[];
  backgroundColor: string;
  altBackgroundColor: string;
  alternateBackgrounds: boolean;
  messageColor: string;
  highlightUsers?: string;
  highlightUserColor?: string;
  font: string;
  fontSize: number;
  messageFontStyle: string;
  usernameFontStyle: string;
  scaleUsername?: number;
  outline: boolean;
  outlineSize: number;
  framerate: number;
  updateRate: number;
  jobs?: number;
  imageCacheMb?: number;
  generateMask: boolean;
  bttv: boolean;
  ffz: boolean;
  stv: boolean;
  giphy?: boolean;
  gifMaxHeightPercent?: number;
  allowUnlistedEmotes: boolean;
  badges: boolean;
  subMessages: boolean;
  dispersion: 'off' | 'on' | 'smart' | boolean;
  offline: boolean;
  avatars: boolean;
  readableColors: boolean;
  sharpening: boolean;
  emojiVendor: string;
  scaleEmote: number;
  scaleBadge: number;
  scaleEmoji: number;
  scaleAvatar: number;
  scaleVertical: number;
  scaleSidePadding: number;
  scaleSectionHeight: number;
  scaleWordSpace: number;
  scaleEmoteSpace: number;
  scaleHighlightStroke: number;
  scaleHighlightIndent: number;
  ignoreUsers: string;
  bannedWords: string;
  format: string;
  codec: string;
  badgeFilter: number;
  autoCompensateClockDrift?: boolean;
  // v2.0-extended Overlay Widgets & Events (ChatRenderCLI)
  predictionMode?: 'StickyTop' | 'ChatScroll' | 'Off';
  pollMode?: 'StickyTop' | 'ChatScroll' | 'Off';
  pinnedChatMode?: 'StickyTop' | 'ChatScroll' | 'Off';
  hypeTrainMode?: 'StickyTop' | 'ChatScroll' | 'Off';
  // v2.0-extended Moderation & Roomstate
  moderationMode?: 'Strikethrough' | 'ReplaceDeleted' | 'Hide' | 'Off';
  moderationNotices?: boolean;
  clearAll?: boolean;
  roomstateNotices?: boolean;
  // v2.0-extended Enriched Chat Message Toggles
  replies?: boolean;
  firstChatter?: boolean;
  announcements?: boolean;
  raids?: boolean;
  channelPoints?: boolean;
  hypeChat?: boolean;
  powerUps?: boolean;
  sharedChatBadge?: boolean;
}

export type CompositorEncoder =
  | 'hevc_nvenc'
  | 'av1_nvenc'
  | 'h264_nvenc'
  | 'hevc_amf'
  | 'h264_amf'
  | 'hevc_qsv'
  | 'h264_qsv'
  | 'libx265'
  | 'libx264';

export type CompositorLayoutMode = 'overlay' | 'side_by_side';

export type CompositorAnchor =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'center-left'
  | 'center-right'
  | 'custom';

export type CompositorScaleMode = 'height_percent' | 'native' | 'scale_percent';

export type CompositorResolutionMode = 'match_source' | 'force_1440p' | 'force_1080p';

export type CompositorRateControl = 'vbr' | 'cq';

export type CompositorMultipassMode = 'disabled' | 'qres' | 'fullres';

export type CompositorLookaheadLevel = 'auto' | '0' | '1' | '2' | '3';

export interface CompositorLayoutSettings {
  layoutMode: CompositorLayoutMode;
  anchor: CompositorAnchor;
  offsetX: number;
  offsetY: number;
  scaleMode: CompositorScaleMode;
  heightPercent: number;
  scalePercent: number;
  opacity: number;
  chatSyncOffsetSec: number;
  sideBySideChatSide: 'right' | 'left';
  sideBySideGameFit: 'fit' | 'fill';
  sideBySideBgColor: string;
}

export interface CompositorGameProfile extends CompositorLayoutSettings {
  gameName: string;
}

export interface ChannelGameCounter {
  displayName: string;
  nextStreamNumber: number;
}

export interface ChannelMetadataCounter {
  channelLogin: string;
  displayName: string;
  nextStreamNumber: number;
  lastBroadcastFolder?: string;
  lastBroadcastStreamNumber?: number;
  games: Record<string, ChannelGameCounter>;
}

export interface CompositorConfig {
  exportPath: string;
  encoder: CompositorEncoder;
  rateControl: CompositorRateControl;
  bitrateMbps: number;
  maxBitrateMbps: number;
  cqLevel: number;
  preset: string;
  resolutionMode: CompositorResolutionMode;
  useHwDecode: boolean;
  useSplitFrameEncode: boolean;
  splitEncodeMode?: CompositorSplitEncodeMode;
  nvencMultipass?: CompositorMultipassMode;
  nvenc10Bit?: boolean;
  nvencLookahead?: number;
  nvencLookaheadLevel?: CompositorLookaheadLevel;
  nvencAqStrength?: number;
  nvencBFrames?: number;
  nvencMaxQp?: number;
  fastStart?: boolean;
  autoComposite?: boolean;
  autoDeleteInputs?: boolean;
  serializeWithChatRender?: boolean;
  maxConcurrentJobs: number;
  defaultLayout: CompositorLayoutSettings;
  gameProfiles: CompositorGameProfile[];
  enableYoutubeMetadata: boolean;
  writeMetadataSidecar: boolean;
  titleTemplate: string;
  descriptionTemplate: string;
  defaultTags: string;
  channelCounters: Record<string, ChannelMetadataCounter>;
}

export interface Config {
  browserClientId: string;
  browserOAuthToken: string;
  channels: string[];
  savePath: string;
  notifyOnStart: boolean;
  notifyOnEnd: boolean;
  isMonitoring: boolean;
  autoStartMonitoring: boolean;
  autoRenderChat?: boolean;
  channelAutoRender?: Record<string, boolean>;
  channelAutoComposite?: Record<string, boolean>;
  channelCaptureModes?: Record<string, CaptureMode>;
  gameSwitchBufferMins?: number;
  offlineGracePeriodMins?: number;
  longGameAutospliceEnabled?: boolean;
  longGameAutospliceTriggerHours?: number;
  longGameAutospliceCutHours?: number;
  preStreamChatEnabled?: boolean;
  preStreamChatDynamicLookback?: boolean;
  preStreamChatMaxMessages?: number;
  preStreamChatLookbackMins?: number;
  logVerbosity?: LogVerbosity;
  tdPath?: string;
  chatRender?: ChatRenderConfig;
  compositor?: CompositorConfig;
}

export interface PrependSegmentSource {
  mp4Filename?: string;
  chatFilename?: string;
  sourceGameIndex: number;
  sourceGameName: string;
  sourceStartChunk: number;
  sourceEndChunk: number;
  sourceStartTimeOffset: number;
  sourceStartTimeMs: number;
}

export type SeamlessGapPatchStatus =
  | 'waiting_vod'
  | 'downloading'
  | 'fingerprinting'
  | 'ready'
  | 'fallback_gap'
  | 'aborted_offline';

export interface SeamlessGapPatch {
  id: string;
  preGapSeq: number;
  postGapSeq: number;
  missingChunkCount: number;
  estimatedMissingSec: number;
  gapStartOffsetSec: number;
  gapEndOffsetSec: number;
  status: SeamlessGapPatchStatus;
  bridgeMp4Filename?: string;
  bridgeDurationSec?: number;
  createdAtMs: number;
  completedAtMs?: number;
  failureReason?: string;
}

export interface LateJoinVodBridge {
  mp4Filename: string;
  vodMode: 'full' | 'current_game';
  sourceStartOffsetSec: number;
  firstLiveSeqMatched: number;
  bridgeDurationSec: number;
  coversBroadcastStart: boolean;
  createdAtMs: number;
}

export interface SessionGame {
  gameName: string;
  startChunk: number;
  startTimeOffset: number;
  /** Preserved original start offset of the game before any mid-game resumption backfills advance startTimeOffset */
  originalStartTimeOffset?: number;
  startTimeMs: number;
  isExported?: boolean;
  isTimeSplice?: boolean;
  isManualSplice?: boolean;
  overrideBuffer?: boolean;
  endChunk?: number;
  isAwaitingNextGame?: boolean;
  isSubsumingIntoNextGame?: boolean;
  customLeadingBufferMins?: number;
  exportedMp4Name?: string;
  exportedChatName?: string;
  mergedIntoNextGame?: boolean;
  prependSources?: PrependSegmentSource[];
  lateJoinBridge?: LateJoinVodBridge;
}

export interface GapAdjustment {
  atChunk: number;
  missingDurationSec: number;
}

/**
 * Discriminated-union worker job specifications for the Deterministic Compilation Pipeline.
 * Separates execution payloads from read-only UI `ActiveTask` (`TaskView`) cards.
 */
export interface VodBackfillStitchJob {
  kind: 'vod_backfill';
  taskId: string;
  preserveTaskOnSuccess?: boolean;
  folderPath: string;
  channelLogin: string;
  vodId?: string;
  vodMode?: 'full' | 'current_game';
  vodStartOffsetSec?: number;
  requestedVodStartOffsetSec?: number;
  vodEndOffsetSec?: number;
  vodAvgSegmentDuration?: number;
  isResumptionBackfill?: boolean;
  gameName?: string;
  outputSuffix?: string;
  chatFilePath?: string;
  captureMode: CaptureMode;
  customOutputBaseName?: string;
  customChunkRange?: { startIdx: number; endIdx: number };
  autoRenderOverride?: boolean;
  autoCompositeOverride?: boolean;
  customRenderDimensions?: { width: number; height: number };
  enableSeamlessLateJoin?: boolean;
  chapters?: any[];
}

export interface LiveSegmentStitchJob {
  kind: 'live_segment';
  taskId: string;
  preserveTaskOnSuccess?: boolean;
  folderPath: string;
  channelLogin: string;
  streamId?: string;
  captureMode: CaptureMode;
  isMidStreamExport?: boolean;
  games: SessionGame[];
  targetGameIndex?: number;
  gameName?: string;
  chatFilePath?: string;
  videoDurationSeconds?: number;
  initialJoinOffsetSec?: number;
  firstSeqNum?: number;
  streamCreatedAtMs?: number;
  gapAdjustments?: GapAdjustment[];
  gapPatches?: SeamlessGapPatch[];
  customExportMode?: 'append_previous' | 'extract_clip' | 'split_new_part';
  customChunkRange?: { startIdx: number; endIdx: number };
  customOutputName?: string;
  customChatOutputName?: string;
  skipChunkCleanup?: boolean;
}

export interface FolderRecoveryStitchJob {
  kind: 'folder_recovery';
  taskId: string;
  preserveTaskOnSuccess?: boolean;
  folderPath: string;
  channelLogin?: string;
  captureMode?: CaptureMode;
  games?: SessionGame[];
  chatFilePath?: string;
  videoDurationSeconds?: number;
}

export type CompilationJobSpec =
  | VodBackfillStitchJob
  | LiveSegmentStitchJob
  | FolderRecoveryStitchJob;

export interface PromptActionContext {
  vodId?: string;
  chapters?: any[];
  currentGameStartOffset?: number;
  chapterRawStartOffset?: number;
  currentGameName?: string;
  preGapHighestSeq?: number;
  resumptionSeq?: number;
  missingChunkCount?: number;
}

export type TaskStatus = 'running' | 'paused' | 'success' | 'warning' | 'error' | 'cancelled';

export type PipelineStageKey = 'remux' | 'chat_render' | 'composite';
export type PipelineStageStatus = 'pending' | 'running' | 'paused' | 'success' | 'error' | 'skipped' | 'cancelled';

export interface PipelineStageState {
  key: PipelineStageKey;
  label: string;
  status: PipelineStageStatus;
  detail: string;
  percent?: number | null;
  startedAt?: number;
  completedAt?: number;
}

export interface ActiveTask {
  id: string;
  name: string;
  progressText: string;
  status: TaskStatus;
  actionRequired?: boolean;
  actions?: { label: string; value: string }[];
  createdAt?: number;
  completedAt?: number;
  streamId?: string;
  channelLogin?: string;
  folderPath?: string;
  exportFolderPath?: string;
  cancelled?: boolean;
  autoDeleteInputs?: boolean;
  gameName?: string;
  currentGameName?: string;
  captureMode?: CaptureMode;
  expiresAt?: number;
  defaultAction?: string;
  autoCountdownSeconds?: number;
  // Unified post-segment pipeline card metadata (Remux -> Chat Render -> Composite)
  pipelineStages?: PipelineStageState[];
  segmentDurationSec?: number;
  activeRenderTaskId?: string;
  activeCompositeTaskId?: string;
  // Pause / resume capability and transition metadata
  canPause?: boolean;
  pauseDisabledReason?: string;
  pauseTransition?: 'pausing' | 'resuming';
  pausedAt?: number;
  // Typed compilation & prompt metadata (replaces overloaded loose IPC properties)
  retrySpec?: CompilationJobSpec;
  promptContext?: PromptActionContext;
  // Backward-compatible optional fields for persisted v5.x state.json tasks
  games?: SessionGame[];
  targetGameIndex?: number;
  chatFilePath?: string;
  videoDurationSeconds?: number;
  vodId?: string;
  chapters?: any[];
  currentGameStartOffset?: number;
  chapterRawStartOffset?: number;
  vodMode?: 'full' | 'current_game' | 'none';
  vodStartOffsetSec?: number;
  initialJoinOffsetSec?: number;
  firstSeqNum?: number;
  streamCreatedAtMs?: number;
  gapAdjustments?: GapAdjustment[];
  customExportMode?: 'append_previous' | 'extract_clip' | 'split_new_part';
  customChunkRange?: { startIdx: number; endIdx: number };
  customOutputName?: string;
  customChatOutputName?: string;
  skipChunkCleanup?: boolean;
  preGapHighestSeq?: number;
  resumptionSeq?: number;
  missingChunkCount?: number;
  outputSuffix?: string;
  vodAvgSegmentDuration?: number;
  isFmp4?: boolean;
}

export type TaskView = ActiveTask;

export interface ActiveDownloadSession {
  channel: string;
  streamId: string;
  twitchId?: string;
  startTime: string;
  streamCreatedAtMs?: number;
  initialJoinOffsetSec?: number;
  chunksDownloaded: number;
  folderPath: string;
  segmentsFile: string;
  currentTitle: string;
  currentGame: string;
  viewersCount: number;
  previewImageUrl: string;
  games?: SessionGame[];
  chatStream?: any; // fs.WriteStream (.comments.jsonl append-only journal)
  chatFilePath?: string;
  commentsJournalPath?: string;
  eventsFilePath?: string;
  chatWs?: any; // WebSocket (wss://irc-ws.chat.twitch.tv:443)
  chatReconnectTimer?: NodeJS.Timeout | null;
  chatHeartbeatInterval?: NodeJS.Timeout | null;
  ircConnected?: boolean;
  pubsubWs?: any; // Legacy alias kept for cleanup safety
  pubsubReconnectTimer?: NodeJS.Timeout | null;
  pubsubHeartbeatInterval?: NodeJS.Timeout | null;
  hermesWs?: any; // WebSocket (wss://hermes.twitch.tv/v1)
  hermesReconnectTimer?: NodeJS.Timeout | null;
  hermesKeepaliveInterval?: NodeJS.Timeout | null;
  hermesConnected?: boolean;
  refreshHermesSocket?: () => void;
  isStopped?: boolean;
  commentsWritten: number;
  eventsWritten?: number;
  thirdPartyEmotes?: any[];
  usedFirstPartyEmotes?: Map<string, string>;
  usedTwitchBadges?: Map<string, Set<string>>;
  mediaPlaylistUrl: string;
  playlistPollInterval: NodeJS.Timeout | null;
  isPollingActive?: boolean;
  lastPollTimestampMs?: number;
  isRefreshingPlaylist: boolean;
  highestSeq: number;
  videoDurationSeconds?: number;
  videoStartTimeMs?: number;
  missingCount?: number;
  offlineDetectedAtMs?: number;
  playlistConsecutiveErrors?: number;
  downloadedSegments: Set<string | number>;
  autoRenderChat?: boolean;
  autoComposite?: boolean;
  captureMode?: CaptureMode;
  isFmp4?: boolean;
  initSegmentDownloaded?: boolean;
  liveManifestRecorded?: boolean;
  folderVerified?: boolean;
  pendingChatWrites?: any[];
  chatFlushTimer?: NodeJS.Timeout | null;
  lastStateSaveMs?: number;
  lastDiskCheckMs?: number;
  lastDiskWarningMs?: number;
  resumptionGap?: {
    detectedAt: number;
    preGapHighestSeq: number;
    resumptionSeq: number;
    missingChunkCount: number;
    estimatedMissingSec: number;
    currentGameIndex: number;
  };
  totalGapDurationSec?: number;
  gapAdjustments?: GapAdjustment[];
  gapPatches?: SeamlessGapPatch[];
  hasOpaqueSegmentUrls?: boolean;
  isResumingFromRestart?: boolean;
  lastRecoveryMessage?: string;
  firstChunkDurations?: number[];
  firstSeqNum?: number;
  isAwaitingBackfillChoice?: boolean;
  liveChatBuffer?: any[];
  chatExistingIds?: Set<string>;
  eventExistingIds?: Set<string>;
  activeChatBackfillPromise?: Promise<void> | null;
  preStreamSeedComments?: any[];
  inFlightSegmentDownloads?: Map<number, Promise<void>>;
  latestSegmentUrls?: Map<number, string>;
  initialTimelineAnchored?: boolean;
  lastSleepGap?: {
    sleepStartedAtMs: number;
    wokeAtMs: number;
    sleepDurationSec: number;
  };
  lastChatGapFillAtMs?: number;
  lastPart1BackfillPaths?: string[];
}

export interface ChatBroadcastEvent {
  _id: string;
  created_at: string;
  content_offset_seconds: number;
  source?: 'irc' | 'pubsub';
  type?: string;
  event_type:
    | 'clearchat'
    | 'clearmsg'
    | 'roomstate'
    | 'prediction'
    | 'poll'
    | 'pinned_chat'
    | 'channel_points'
    | 'hype_train'
    | 'raid'
    | 'notice';
  category: string;
  action?: string;
  carried_over?: boolean;
  data: Record<string, any>;
}

export interface SystemHealth {
  diskFree: number;
  diskTotal: number;
  memoryUsed: number;
  uptime: number;
}

export interface ActiveSessionView {
  channel: string;
  streamId: string;
  startTime: string;
  chunksDownloaded: number;
  videoDurationSeconds: number;
  missingCount?: number;
  offlineGraceRemainingSeconds?: number;
  offlineGraceTotalSeconds?: number;
  folderPath?: string;
  currentTitle?: string;
  currentGame?: string;
  viewersCount?: number;
  previewImageUrl?: string;
  autoRenderChat?: boolean;
  autoComposite?: boolean;
  captureMode?: CaptureMode;
  highestSeq?: number;
  commentsWritten?: number;
  eventsWritten?: number;
  ircConnected?: boolean;
  hermesConnected?: boolean;
  games?: SessionGame[];
  gapPatches?: SeamlessGapPatch[];
  pendingGameSwitch?: {
    gameIndex: number;
    previousGame: string;
    currentGame: string;
    secondsRemaining: number;
    totalBufferSeconds: number;
  };
}

export interface Status {
  isMonitoring: boolean;
  isLive: boolean;
  monitoredChannels?: string[];
  logs: string[];
  activeTasks: ActiveTask[];
  lastCheckTime: number | null;
  systemHealth?: SystemHealth;
  activeSessions: ActiveSessionView[];
  processingQueuePaused?: boolean;
  queuedHeavyJobsCount?: number;
}

export interface RecentFolderItem {
  name: string;
  folderPath: string;
  updatedAt: number;
  chatFiles: string[];
  liveChunkCount: number;
  vodChunkCount: number;
  mp4Files: string[];
}

export interface ChatFileProfileInfo {
  filename: string;
  width: number;
  height: number;
  gameName?: string;
  matchedProfile?: string;
  isCustomProfile?: boolean;
}

export interface SessionsDeltaPayload {
  isMonitoring: boolean;
  monitoredChannels: string[];
  isLive: boolean;
  lastCheckTime: number | null;
  systemHealth?: SystemHealth;
  activeSessions: ActiveSessionView[];
  processingQueuePaused?: boolean;
  queuedHeavyJobsCount?: number;
}

export type TelemetrySseEvent =
  | { type: 'snapshot'; status: Status; config: Config }
  | { type: 'log'; line: string }
  | { type: 'logs_cleared' }
  | { type: 'tasks'; activeTasks: ActiveTask[] }
  | { type: 'sessions'; payload: SessionsDeltaPayload }
  | { type: 'config'; config: Config };

export type VodArchiveType = 'ARCHIVE' | 'HIGHLIGHT' | 'UPLOAD';

export interface VodChapterMoment {
  id: string;
  gameName: string;
  startOffsetSec: number;
  durationSec: number;
}

export interface VodLocalMatch {
  exists: boolean;
  folderPath?: string;
  folderName?: string;
  mp4Count: number;
  jsonCount: number;
}

export interface VodCatalogItem {
  vodId: string;
  broadcastId?: string;
  channelLogin: string;
  channelDisplayName: string;
  streamerId: string;
  title: string;
  createdAt: string;
  lengthSeconds: number;
  viewCount: number;
  thumbnailUrl: string;
  archiveType: VodArchiveType;
  primaryGame: string;
  restrictionType?: string | null;
  isLiveInProgress: boolean;
  isActivelyRecording: boolean;
  localMatch: VodLocalMatch;
  chapters: VodChapterMoment[];
}

export interface VodCatalogResponse {
  mode: 'channel' | 'single_vod';
  channelLogin: string;
  channelDisplayName?: string;
  streamerId?: string;
  isChannelLive: boolean;
  liveStreamId?: string;
  archiveType: VodArchiveType;
  items: VodCatalogItem[];
  nextCursor: string | null;
  hasNextPage: boolean;
}

export interface VodDownloadSliceInput {
  label?: string;
  gameName?: string;
  startOffsetSec: number;
  endOffsetSec?: number;
  renderWidth?: number;
  renderHeight?: number;
}

export interface VodDownloadRequest {
  vodId: string;
  channelLogin?: string;
  scope: 'full' | 'chapters' | 'range';
  captureMode: CaptureMode;
  autoRenderChat: boolean;
  autoComposite?: boolean;
  applyChapterBuffer?: boolean;
  slices?: VodDownloadSliceInput[];
  renderWidth?: number;
  renderHeight?: number;
}

export interface CompositorEncoderOption {
  id: CompositorEncoder;
  label: string;
  vendor: 'nvidia' | 'amd' | 'intel' | 'cpu';
  codec: 'hevc' | 'av1' | 'h264';
  available: boolean;
  supportsSplitFrame?: boolean;
}

export type CompositorSplitEncodeMode = '3' | '2' | 'forced' | 'auto';

export interface CompositorEncoderProbeResult {
  ffmpegPath: string;
  encoders: CompositorEncoderOption[];
  supportsVp9Alpha: boolean;
  supportsSplitFrameEncode: boolean;
  preferredSplitEncodeMode?: string;
  splitEncodeTokens?: {
    three?: string;
    two?: string;
    forced?: string;
    auto?: string;
  };
  supportsOverlayCuda?: boolean;
  supportsScaleCuda?: boolean;
  supportsMultipass?: boolean;
  supportsLookaheadLevel?: boolean;
  supportsHevc10Bit?: boolean;
  recommendedEncoder: CompositorEncoder;
  probedAt: number;
}

export interface CompositorMediaMetadata {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  videoCodec: string;
  audioCodec?: string;
  pixFmt?: string;
  fileSizeBytes: number;
  hasAlphaHint?: boolean;
}

export interface CompositorMediaPair {
  id: string;
  folderPath: string;
  folderName: string;
  baseName: string;
  videoPath: string;
  videoFilename: string;
  videoSizeBytes: number;
  chatPath: string;
  chatFilename: string;
  chatFormat: string;
  chatSizeBytes: number;
  maskPath?: string;
  jsonPath?: string;
  channelLogin: string;
  streamerDisplayName?: string;
  gameName: string;
  streamDate?: string;
  segmentNumber?: number;
  segmentCountInFolder?: number;
  defaultExportName?: string;
  vodId?: string;
  broadcastTitles: string[];
  chaptersText?: string;
  updatedAt: number;
  matchedProfile?: string;
  existingExportPath?: string;
}

export interface CompositorFolderScanResult {
  exportPath: string;
  pairs: CompositorMediaPair[];
  foldersScanned: number;
}

export interface CompositorMetadataPayload {
  customTitle: string;
  streamerName: string;
  streamNumber: number | string;
  gameLabel: string;
  gameStreamNumber: number | string;
  youtubeTitle: string;
  description: string;
  tags: string;
  writeSidecar: boolean;
  incrementCounters: boolean;
  channelLogin?: string;
  gameKey?: string;
}

export interface CompositorPreviewRequest {
  videoPath: string;
  chatPath: string;
  maskPath?: string;
  timestampSec: number;
  resolutionMode: CompositorResolutionMode;
  layout: CompositorLayoutSettings;
}

export interface CompositorPreviewResponse {
  imageDataUrl: string;
  timestampSec: number;
  outputWidth: number;
  outputHeight: number;
  chatRenderedWidth: number;
  chatRenderedHeight: number;
  overlayX: number;
  overlayY: number;
  videoDurationSec: number;
  usedVp9AlphaDecoder: boolean;
  ffmpegCommand?: string;
}

export interface CompositorJobRequest {
  videoPath: string;
  chatPath: string;
  maskPath?: string;
  folderPath?: string;
  channelLogin?: string;
  gameName?: string;
  outputName: string;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  resolutionMode: CompositorResolutionMode;
  encoder: CompositorEncoder;
  rateControl: CompositorRateControl;
  bitrateMbps: number;
  maxBitrateMbps: number;
  cqLevel: number;
  preset: string;
  useHwDecode: boolean;
  useSplitFrameEncode: boolean;
  splitEncodeMode?: CompositorSplitEncodeMode;
  nvencMultipass?: CompositorMultipassMode;
  nvenc10Bit?: boolean;
  nvencLookahead?: number;
  nvencLookaheadLevel?: CompositorLookaheadLevel;
  nvencAqStrength?: number;
  nvencBFrames?: number;
  nvencMaxQp?: number;
  fastStart?: boolean;
  deleteInputsAfterComposite?: boolean;
  broadcastFolderName?: string;
  pipelineTaskId?: string;
  layout: CompositorLayoutSettings;
  metadata?: CompositorMetadataPayload;
}

export interface ChatRenderCapabilities {
  tdPath: string;
  binaryExists: boolean;
  supportsChatPreview: boolean;
  supportsIpcControl: boolean;
  probedAtMs: number;
}

export interface ChatRenderArchiveItem {
  id: string;
  folderPath: string;
  folderName: string;
  chatJsonFilename: string;
  chatJsonPath: string;
  channelLogin: string;
  gameName?: string;
  matchedProfile?: string;
  isCustomProfile?: boolean;
  recommendedWidth: number;
  recommendedHeight: number;
  fileSizeBytes: number;
  commentCount?: number;
  estimatedDurationSec?: number;
  pairedVideoFilename?: string;
  pairedVideoPath?: string;
  pairedVideoDurationSec?: number;
  isHevc: boolean;
  effectiveSyncOffsetSec: number;
  existingRenderedFilename?: string;
  existingRenderedPath?: string;
  updatedAtMs: number;
}

export interface ChatRenderFolderGroup {
  name: string;
  folderPath: string;
  updatedAtMs: number;
  items: ChatRenderArchiveItem[];
}

export interface ChatRenderFolderScanResult {
  baseSavePath: string;
  folders: ChatRenderFolderGroup[];
  totalFiles: number;
}

export interface ChatPreviewMetadata {
  type: "image" | "video";
  start: number;
  end: number;
  duration: number;
  percent: number;
  total: number;
  alpha: boolean;
  checkerboard: boolean;
  source: "file" | "dummy";
}

export interface ChatPreviewRequest {
  previewClientId: string;
  mode: "image" | "video";
  useSampleChat?: boolean;
  chatJsonPath?: string;
  pairedVideoPath?: string;
  includeVodFrame?: boolean;
  at?: string;
  durationSec?: number;
  rawAlpha?: boolean;
  imageQuality?: number;
  chatRenderOverrides?: Partial<ChatRenderConfig>;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  syncOffsetOverride?: number | null;
}

export interface ChatPreviewResponse {
  previewId: string;
  mediaUrl: string;
  mediaType: "image" | "video";
  mimeType: string;
  width: number;
  height: number;
  metadata: ChatPreviewMetadata;
  vodFrameDataUrl?: string;
  vodFrameWidth?: number;
  vodFrameHeight?: number;
  vodFrameTimestampSec?: number;
  elapsedMs: number;
  cliCommand?: string;
}

export interface ChatRenderBatchItemInput {
  filePath: string;
  width: number;
  height: number;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  customOutputName?: string;
}

export interface ChatRenderStudioBatchRequest {
  items: ChatRenderBatchItemInput[];
  chatRenderOverrides?: Partial<ChatRenderConfig>;
  syncOffsetOverride?: number | null;
  autoComposite?: boolean;
}
