import { addLog, state } from "./state";
import { emitSessionsDelta, emitTasksDelta } from "./eventBus";

export interface AutoCompositeSegmentRequest {
  channelLogin: string;
  folderPath: string;
  chatJsonFilename: string;
  renderedChatPath: string;
  autoCompositeOverride?: boolean;
  pipelineTaskId?: string;
}

type VoidFn = () => void;
type BoolFn = () => boolean;
type NumberFn = () => number;
type ResumePausedFn = () => Promise<number>;
type AutoCompositeHandler = (req: AutoCompositeSegmentRequest) => Promise<boolean>;

let chatIsBusy: BoolFn = () => false;
let chatPump: VoidFn = () => {};
let chatQueuedCount: NumberFn = () => 0;
let chatRefreshLabels: VoidFn = () => {};
let chatResumePaused: ResumePausedFn = async () => 0;

let compIsBusy: BoolFn = () => false;
let compHasPending: BoolFn = () => false;
let compPump: VoidFn = () => {};
let compQueuedCount: NumberFn = () => 0;
let compRefreshLabels: VoidFn = () => {};
let compResumePaused: ResumePausedFn = async () => 0;

let autoCompositeHandler: AutoCompositeHandler | null = null;
let queuePaused = false;
let powerGuardRefreshHook: VoidFn | null = null;

export function registerPowerGuardRefreshHook(fn: VoidFn): void {
  powerGuardRefreshHook = fn;
}

export function registerChatRenderCoordinator(hooks: {
  isBusy: BoolFn;
  pump: VoidFn;
  getQueuedCount?: NumberFn;
  refreshQueuedLabels?: VoidFn;
  resumePausedJobs?: ResumePausedFn;
}): void {
  chatIsBusy = hooks.isBusy;
  chatPump = hooks.pump;
  if (hooks.getQueuedCount) chatQueuedCount = hooks.getQueuedCount;
  if (hooks.refreshQueuedLabels) chatRefreshLabels = hooks.refreshQueuedLabels;
  if (hooks.resumePausedJobs) chatResumePaused = hooks.resumePausedJobs;
}

export function registerCompositorCoordinator(hooks: {
  isBusy: BoolFn;
  hasPending: BoolFn;
  pump: VoidFn;
  getQueuedCount?: NumberFn;
  refreshQueuedLabels?: VoidFn;
  resumePausedJobs?: ResumePausedFn;
}): void {
  compIsBusy = hooks.isBusy;
  compHasPending = hooks.hasPending;
  compPump = hooks.pump;
  if (hooks.getQueuedCount) compQueuedCount = hooks.getQueuedCount;
  if (hooks.refreshQueuedLabels) compRefreshLabels = hooks.refreshQueuedLabels;
  if (hooks.resumePausedJobs) compResumePaused = hooks.resumePausedJobs;
}

export function registerAutoCompositeHandler(handler: AutoCompositeHandler): void {
  autoCompositeHandler = handler;
}

export function isProcessingQueuePaused(): boolean {
  return queuePaused;
}

export function getQueuedHeavyJobsCount(): number {
  return Math.max(0, chatQueuedCount()) + Math.max(0, compQueuedCount());
}

/**
 * Toggles the global post-stream processing queue pause state.
 * - When paused: prevents any queued Chat Render or GPU Composite job from starting
 *   (in-flight jobs can keep finishing or be paused individually).
 * - When resumed: optionally resumes any currently paused active Chat Render / Composite
 *   jobs, then pumps queued work.
 */
export async function setProcessingQueuePaused(
  paused: boolean,
  options?: { resumePausedActiveJobs?: boolean; silentLog?: boolean }
): Promise<{ paused: boolean; resumedCount: number }> {
  const prev = queuePaused;
  queuePaused = paused;
  let resumedCount = 0;

  if (paused) {
    if (!prev && !options?.silentLog) {
      addLog(
        "[Queue Control] Processing queue PAUSED — queued Chat Renders and GPU Composites will hold until resumed."
      );
    }
    compRefreshLabels();
    chatRefreshLabels();
  } else {
    if (prev && !options?.silentLog) {
      addLog("[Queue Control] Processing queue RESUMED.");
    }
    if (options?.resumePausedActiveJobs) {
      const [compResumed, chatResumed] = await Promise.all([
        compResumePaused().catch(() => 0),
        chatResumePaused().catch(() => 0),
      ]);
      resumedCount = compResumed + chatResumed;
    }
    compRefreshLabels();
    chatRefreshLabels();
    notifyHeavyJobIdle();
  }

  powerGuardRefreshHook?.();
  emitSessionsDelta(true);
  emitTasksDelta(() => Object.values(state.activeTasks), true);
  return { paused: queuePaused, resumedCount };
}

export function isHeavyJobSerializationEnabled(): boolean {
  return state.config?.compositor?.serializeWithChatRender !== false;
}

export function isCompositorBlockingChatRender(): boolean {
  if (!isHeavyJobSerializationEnabled()) return false;
  return compIsBusy() || compHasPending();
}

export function isChatRenderBlockingCompositor(): boolean {
  if (!isHeavyJobSerializationEnabled()) return false;
  return chatIsBusy();
}

/**
 * Triggers pending heavy jobs whenever either Chat Render or Compositor finishes,
 * cancels, resumes, or when concurrency settings change.
 * Always prioritizes ready Compositor jobs ahead of queued Chat Render jobs so
 * Segment A finishes compositing before Segment B begins chat rendering.
 */
export function notifyHeavyJobIdle(): void {
  if (queuePaused) {
    compRefreshLabels();
    chatRefreshLabels();
    return;
  }
  compPump();
  chatPump();
}

export async function dispatchAutoCompositeForRenderedSegment(
  req: AutoCompositeSegmentRequest
): Promise<boolean> {
  if (!autoCompositeHandler) return false;
  return autoCompositeHandler(req);
}
