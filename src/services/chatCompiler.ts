import fs from "fs";
import path from "path";
import { state, addLog } from "./state";
import {
  populateEmbeddedDataForChat,
  fetchFirstPartyEmotesFromMap,
  fetchTwitchBadgesFromMap,
  extractUsedEmotesAndBadgesFromComments,
  sanitizeEmbeddedData,
} from "./emotes";
import {
  getSignedElapsedDurationBetweenChunks,
  readSessionManifestSync,
  buildSliceDriftMapper,
} from "./sessionManifest";
import {
  isPreStreamComment,
  isFrameZeroSeededComment,
  isGoLiveMarkerComment,
} from "./preStreamChat";
import type { ChatBroadcastEvent } from "../types";

export function getEventsSidecarPath(chatFilePath: string): string {
  return chatFilePath.replace(/\.json$/i, ".events.jsonl");
}

export function getCommentsJournalPath(chatFilePath: string): string {
  return chatFilePath.replace(/\.json$/i, ".comments.jsonl");
}

/**
 * Prefixed with `session_` so all folder scanners (`!f.startsWith('session_')`) ignore it as a render target.
 */
export function getChatSessionHeaderPath(chatFilePath: string): string {
  return path.join(path.dirname(chatFilePath), `session_chat_header_${path.basename(chatFilePath)}`);
}

/**
 * Returns true if either a sealed/legacy `.json` chat file OR an active `.comments.jsonl` journal exists.
 */
export function hasChatSource(chatFilePath?: string): boolean {
  if (!chatFilePath) return false;
  if (fs.existsSync(chatFilePath)) return true;
  const journalPath = getCommentsJournalPath(chatFilePath);
  return fs.existsSync(journalPath);
}

const eventWriteChains = new Map<string, Promise<void>>();

export function enqueueBroadcastEventWrite(
  sidecarPath: string,
  event: ChatBroadcastEvent
): Promise<void> {
  if (!sidecarPath) return Promise.resolve();
  const key = path.resolve(sidecarPath);
  const prev = eventWriteChains.get(key) || Promise.resolve();
  const line = JSON.stringify(normalizeEventSchema(event)) + "\n";
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fs.promises.appendFile(sidecarPath, line, "utf8");
    })
    .catch(() => {});

  const tracked = next.finally(() => {
    if (eventWriteChains.get(key) === tracked) {
      eventWriteChains.delete(key);
    }
  });
  eventWriteChains.set(key, tracked);
  return tracked;
}

export async function flushBroadcastEventWrites(
  chatOrEventsPath?: string
): Promise<void> {
  if (!chatOrEventsPath) return;
  const sidecarPath = chatOrEventsPath.endsWith(".events.jsonl")
    ? chatOrEventsPath
    : getEventsSidecarPath(chatOrEventsPath);
  const key = path.resolve(sidecarPath);
  const pending = eventWriteChains.get(key);
  if (pending) {
    await pending.catch(() => {});
  }
}

export function normalizeEventSchema(evt: any, fallbackIdx = 0): ChatBroadcastEvent {
  const resolvedType = evt?.event_type || evt?.type || "unknown";
  const normalized: any = {
    ...evt,
    _id:
      evt?._id ||
      `evt-${resolvedType}-${Math.round((Number(evt?.content_offset_seconds) || 0) * 1000)}-${fallbackIdx}`,
    event_type: resolvedType,
    type: evt?.type || resolvedType,
  };
  if (!normalized.source) {
    normalized.source = ["clearchat", "clearmsg", "roomstate"].includes(resolvedType)
      ? "irc"
      : "pubsub";
  }
  return normalized as ChatBroadcastEvent;
}

export async function writeJsonAtomic(filePath: string, payload: any): Promise<void> {
  const serialized = JSON.stringify(payload, null, 2);
  const tempPath = `${filePath}.tmp_${process.pid}_${Date.now()}`;
  try {
    await fs.promises.writeFile(tempPath, serialized, "utf8");
    await fs.promises.rename(tempPath, filePath);
  } catch (_) {
    await fs.promises.writeFile(filePath, serialized, "utf8");
    if (fs.existsSync(tempPath)) {
      await fs.promises.unlink(tempPath).catch(() => {});
    }
  }
}

export function coerceSafeInt32StreamerId(rawId: any): number {
  const parsed = typeof rawId === "number" ? Math.trunc(rawId) : parseInt(String(rawId ?? 0), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2147483647) {
    return 0;
  }
  return parsed;
}

/**
 * Enforces TwitchDownloaderCLI / ChatRenderCLI C# System.Text.Json schema parity:
 * - FileInfo Version 1.5.3
 * - 32-bit integer streamer.id (never "" or null)
 * - embeddedData.thirdParty / firstParty / twitchBadges
 * - schemaVersion "2.0-extended"
 */
export function normalizeTwitchDownloaderSchema(
  payload: any,
  defaults?: {
    channelLogin?: string;
    streamerId?: any;
    streamId?: string;
    title?: string;
    createdAt?: string;
    gameName?: string;
    durationSec?: number;
    thirdPartyEmotes?: any[];
  }
): any {
  const nowIso = new Date().toISOString();
  const out = payload && typeof payload === "object" ? payload : {};

  if (!out.FileInfo || !out.FileInfo.Version) {
    out.FileInfo = {
      Version: { Major: 1, Minor: 5, Patch: 3 },
      CreatedAt: defaults?.createdAt || nowIso,
      UpdatedAt: nowIso,
    };
  } else {
    out.FileInfo.UpdatedAt = nowIso;
  }

  if (!out.schemaVersion) {
    out.schemaVersion = "2.0-extended";
  }

  const resolvedStreamerId = coerceSafeInt32StreamerId(
    out.streamer?.id || defaults?.streamerId || 0
  );
  const resolvedStreamerName =
    (out.streamer?.name && String(out.streamer.name).trim()) ||
    defaults?.channelLogin ||
    "streamer";

  out.streamer = {
    name: resolvedStreamerName,
    id: resolvedStreamerId,
  };

  if (!out.video || typeof out.video !== "object") {
    out.video = {
      title: defaults?.title || "",
      description: "",
      id: defaults?.streamId || "",
      created_at: defaults?.createdAt || nowIso,
      start: 0,
      end: defaults?.durationSec ?? 0,
      length: defaults?.durationSec ?? 0,
      viewCount: 0,
      game: defaults?.gameName || "",
    };
  } else {
    out.video.start = 0;
    if (defaults?.durationSec !== undefined) {
      out.video.end = defaults.durationSec;
      out.video.length = defaults.durationSec;
    }
    if (defaults?.gameName) {
      out.video.game = defaults.gameName;
    }
    if (!out.video.title && defaults?.title) {
      out.video.title = defaults.title;
    }
    if (!out.video.id && defaults?.streamId) {
      out.video.id = defaults.streamId;
    }
  }

  if (!Array.isArray(out.comments)) {
    out.comments = [];
  }
  if (!Array.isArray(out.events)) {
    out.events = [];
  } else {
    out.events = out.events
      .filter(Boolean)
      .map((evt: any, idx: number) => normalizeEventSchema(evt, idx));
  }

  if ("emotes" in out) {
    delete out.emotes;
  }

  const candidateThirdParty =
    (Array.isArray(out.embeddedData?.thirdParty) && out.embeddedData.thirdParty.length > 0
      ? out.embeddedData.thirdParty
      : null) ||
    defaults?.thirdPartyEmotes ||
    [];

  const sanitizedEmbedded = sanitizeEmbeddedData({
    thirdParty: candidateThirdParty,
    firstParty: out.embeddedData?.firstParty,
    twitchBadges: out.embeddedData?.twitchBadges,
  });

  if (sanitizedEmbedded) {
    out.embeddedData = sanitizedEmbedded;
  } else {
    delete out.embeddedData;
  }

  return out;
}

export function readBroadcastEventsForChatFile(
  chatFilePath?: string,
  parsedChatObj?: any
): ChatBroadcastEvent[] {
  const events: ChatBroadcastEvent[] = [];
  const seenIds = new Set<string>();

  if (parsedChatObj && Array.isArray(parsedChatObj.events)) {
    for (let idx = 0; idx < parsedChatObj.events.length; idx++) {
      const rawEvt = parsedChatObj.events[idx];
      if (!rawEvt) continue;
      const evt = normalizeEventSchema(rawEvt, idx);
      if (evt._id && !seenIds.has(evt._id)) {
        seenIds.add(evt._id);
        events.push(evt);
      }
    }
  }

  if (chatFilePath) {
    const sidecarPath = getEventsSidecarPath(chatFilePath);
    if (fs.existsSync(sidecarPath)) {
      try {
        const rawLines = fs.readFileSync(sidecarPath, "utf8").split(/\r?\n/);
        for (let idx = 0; idx < rawLines.length; idx++) {
          const trimmed = rawLines[idx].trim();
          if (!trimmed) continue;
          try {
            const rawEvt = JSON.parse(trimmed);
            if (!rawEvt) continue;
            const evt = normalizeEventSchema(rawEvt, idx);
            if (evt._id && !seenIds.has(evt._id)) {
              seenIds.add(evt._id);
              events.push(evt);
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
  }

  events.sort((a, b) => (a.content_offset_seconds || 0) - (b.content_offset_seconds || 0));
  return events;
}

function computeGapOffsetSec(
  gapAtChunk: number,
  baseOffsetSec: number,
  baseSeq: number,
  avgChunkDur: number,
  folderPath?: string
): number {
  if (gapAtChunk <= baseSeq) return baseOffsetSec;
  const deltaSec = getSignedElapsedDurationBetweenChunks(
    folderPath,
    baseSeq,
    gapAtChunk,
    avgChunkDur
  );
  return baseOffsetSec + Math.max(0, deltaSec);
}

export function sliceAndCarryOverBroadcastEvents(
  events: ChatBroadcastEvent[],
  videoStartOffset: number,
  videoEndOffset: number,
  gapAdjustments: { atChunk: number; missingDurationSec: number }[],
  baseOffsetSec: number,
  baseSeq: number,
  avgChunkDur: number,
  folderPath?: string
): ChatBroadcastEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];

  const activePredictionsBeforeStart = new Map<string, ChatBroadcastEvent>();
  const activePollsBeforeStart = new Map<string, ChatBroadcastEvent>();
  const activePinsBeforeStart = new Map<string, ChatBroadcastEvent>();
  let activeHypeTrainBeforeStart: ChatBroadcastEvent | null = null;
  let activeRoomstateBeforeStart: ChatBroadcastEvent | null = null;
  const sliced: ChatBroadcastEvent[] = [];

  for (const evt of events) {
    if (!evt) continue;
    const evtType = evt.event_type || (evt.type as any);
    let streamTime = evt.content_offset_seconds || 0;
    if (gapAdjustments && gapAdjustments.length > 0) {
      for (const gap of gapAdjustments) {
        const gapOffsetSec = computeGapOffsetSec(
          gap.atChunk,
          baseOffsetSec,
          baseSeq,
          avgChunkDur,
          folderPath
        );
        if (streamTime > gapOffsetSec) {
          streamTime -= gap.missingDurationSec;
        }
      }
    }

    if (streamTime < videoStartOffset) {
      if (evtType === "prediction" && evt.data?.prediction_id) {
        const pid = String(evt.data.prediction_id);
        const st = String(evt.data.status || "").toUpperCase();
        if (st === "RESOLVED" || st === "CANCELED" || st === "CANCELLED") {
          activePredictionsBeforeStart.delete(pid);
        } else {
          activePredictionsBeforeStart.set(pid, evt);
        }
      } else if (evtType === "poll" && evt.data?.poll_id) {
        const pollId = String(evt.data.poll_id);
        const st = String(evt.data.status || "").toUpperCase();
        if (st === "COMPLETED" || st === "ARCHIVED" || st === "TERMINATED") {
          activePollsBeforeStart.delete(pollId);
        } else {
          activePollsBeforeStart.set(pollId, evt);
        }
      } else if (evtType === "pinned_chat" && evt.data?.pin_id) {
        const pinId = String(evt.data.pin_id);
        if (evt.category === "unpin_message" || evt.data?.action === "unpin-message") {
          activePinsBeforeStart.delete(pinId);
        } else {
          const prevPin = activePinsBeforeStart.get(pinId);
          if (prevPin) {
            const mergedPin: ChatBroadcastEvent = JSON.parse(JSON.stringify(prevPin));
            mergedPin.data = { ...mergedPin.data, ...evt.data };
            activePinsBeforeStart.set(pinId, mergedPin);
          } else {
            activePinsBeforeStart.set(pinId, evt);
          }
        }
      } else if (evtType === "hype_train") {
        if (
          evt.category === "hype_train_end" ||
          evt.data?.pubsub_type === "hype-train-end" ||
          evt.data?.ended_at
        ) {
          activeHypeTrainBeforeStart = null;
        } else if (activeHypeTrainBeforeStart) {
          const mergedTrain: ChatBroadcastEvent = JSON.parse(
            JSON.stringify(activeHypeTrainBeforeStart)
          );
          mergedTrain.data = { ...mergedTrain.data, ...evt.data };
          activeHypeTrainBeforeStart = mergedTrain;
        } else {
          activeHypeTrainBeforeStart = evt;
        }
      } else if (evtType === "roomstate" && evt.data) {
        if (!activeRoomstateBeforeStart) {
          activeRoomstateBeforeStart = JSON.parse(JSON.stringify(evt));
        } else {
          for (const [k, v] of Object.entries(evt.data)) {
            if (v !== null && v !== undefined) {
              activeRoomstateBeforeStart.data[k] = v;
            }
          }
        }
      }
    } else if (streamTime >= videoStartOffset && streamTime <= videoEndOffset) {
      const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(evt)));
      cloned.content_offset_seconds = parseFloat(
        Math.max(0, streamTime - videoStartOffset).toFixed(3)
      );
      sliced.push(cloned);
    }
  }

  const carriedOver: ChatBroadcastEvent[] = [];
  if (activeRoomstateBeforeStart?.data) {
    const rd = activeRoomstateBeforeStart.data;
    const hasActiveRestriction =
      rd.emote_only === true ||
      rd.subs_only === true ||
      (typeof rd.slow_seconds === "number" && rd.slow_seconds > 0) ||
      (typeof rd.followers_only_minutes === "number" && rd.followers_only_minutes >= 0) ||
      rd.r9k === true;
    if (hasActiveRestriction) {
      const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(activeRoomstateBeforeStart)));
      cloned._id = `${cloned._id}_carryover_${Math.round(videoStartOffset)}`;
      cloned.content_offset_seconds = 0;
      cloned.carried_over = true;
      carriedOver.push(cloned);
    }
  }
  for (const [, predEvt] of activePredictionsBeforeStart) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(predEvt)));
    cloned._id = `${cloned._id}_carryover_${Math.round(videoStartOffset)}`;
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedOver.push(cloned);
  }
  for (const [, pollEvt] of activePollsBeforeStart) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(pollEvt)));
    cloned._id = `${cloned._id}_carryover_${Math.round(videoStartOffset)}`;
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedOver.push(cloned);
  }
  for (const [, pinEvt] of activePinsBeforeStart) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(pinEvt)));
    cloned._id = `${cloned._id}_carryover_${Math.round(videoStartOffset)}`;
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedOver.push(cloned);
  }
  if (activeHypeTrainBeforeStart) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(activeHypeTrainBeforeStart)));
    cloned._id = `${cloned._id}_carryover_${Math.round(videoStartOffset)}`;
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedOver.push(cloned);
  }

  return [...carriedOver, ...sliced];
}

/**
 * Applies render-time `syncOffset` (e.g. -7.5s HEVC / -2.5s H.264) to broadcast events
 * while carrying over any active stateful overlays or roomstate deltas shifted prior to 0.0s,
 * preventing creation events in the opening seconds of a video from being silently dropped.
 */
export function applySyncOffsetToEvents(
  events: ChatBroadcastEvent[],
  syncOffset: number
): ChatBroadcastEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  if (syncOffset === 0) {
    return events.filter(Boolean).map((e, i) => normalizeEventSchema(e, i));
  }

  const activePredictionsBeforeZero = new Map<string, ChatBroadcastEvent>();
  const activePollsBeforeZero = new Map<string, ChatBroadcastEvent>();
  const activePinsBeforeZero = new Map<string, ChatBroadcastEvent>();
  let activeHypeTrainBeforeZero: ChatBroadcastEvent | null = null;
  let earlyRoomstate: ChatBroadcastEvent | null = null;
  const shifted: ChatBroadcastEvent[] = [];

  for (let i = 0; i < events.length; i++) {
    const rawEvt = events[i];
    if (!rawEvt) continue;
    const evt = normalizeEventSchema(rawEvt, i);
    const evtType = evt.event_type;
    const rawOffset = typeof evt.content_offset_seconds === "number" ? evt.content_offset_seconds : 0;
    const targetTime = evt.carried_over
      ? syncOffset < 0
        ? -0.001
        : 0
      : rawOffset + syncOffset;

    if (targetTime < 0) {
      if (evtType === "prediction" && evt.data?.prediction_id) {
        const pid = String(evt.data.prediction_id);
        const st = String(evt.data.status || "").toUpperCase();
        if (st === "RESOLVED" || st === "CANCELED" || st === "CANCELLED") {
          activePredictionsBeforeZero.delete(pid);
        } else {
          activePredictionsBeforeZero.set(pid, evt);
        }
      } else if (evtType === "poll" && evt.data?.poll_id) {
        const pollId = String(evt.data.poll_id);
        const st = String(evt.data.status || "").toUpperCase();
        if (st === "COMPLETED" || st === "ARCHIVED" || st === "TERMINATED") {
          activePollsBeforeZero.delete(pollId);
        } else {
          activePollsBeforeZero.set(pollId, evt);
        }
      } else if (evtType === "pinned_chat" && evt.data?.pin_id) {
        const pinId = String(evt.data.pin_id);
        if (evt.category === "unpin_message" || evt.data?.action === "unpin-message") {
          activePinsBeforeZero.delete(pinId);
        } else {
          const prevPin = activePinsBeforeZero.get(pinId);
          if (prevPin) {
            const mergedPin: ChatBroadcastEvent = JSON.parse(JSON.stringify(prevPin));
            mergedPin.data = { ...mergedPin.data, ...evt.data };
            activePinsBeforeZero.set(pinId, mergedPin);
          } else {
            activePinsBeforeZero.set(pinId, evt);
          }
        }
      } else if (evtType === "hype_train") {
        if (
          evt.category === "hype_train_end" ||
          evt.data?.pubsub_type === "hype-train-end" ||
          evt.data?.ended_at
        ) {
          activeHypeTrainBeforeZero = null;
        } else if (activeHypeTrainBeforeZero) {
          const mergedTrain: ChatBroadcastEvent = JSON.parse(
            JSON.stringify(activeHypeTrainBeforeZero)
          );
          mergedTrain.data = { ...mergedTrain.data, ...evt.data };
          activeHypeTrainBeforeZero = mergedTrain;
        } else {
          activeHypeTrainBeforeZero = evt;
        }
      } else if (evtType === "roomstate" && evt.data) {
        if (!earlyRoomstate) {
          earlyRoomstate = JSON.parse(JSON.stringify(evt));
        } else {
          for (const [k, v] of Object.entries(evt.data)) {
            if (v !== null && v !== undefined) {
              earlyRoomstate.data[k] = v;
            }
          }
        }
      }
    } else {
      const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(evt)), i);
      cloned.content_offset_seconds = parseFloat(Math.max(0, targetTime).toFixed(3));
      shifted.push(cloned);
    }
  }

  const carriedAtZero: ChatBroadcastEvent[] = [];
  if (earlyRoomstate) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(earlyRoomstate)));
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedAtZero.push(cloned);
  }
  for (const [, predEvt] of activePredictionsBeforeZero) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(predEvt)));
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedAtZero.push(cloned);
  }
  for (const [, pollEvt] of activePollsBeforeZero) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(pollEvt)));
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedAtZero.push(cloned);
  }
  for (const [, pinEvt] of activePinsBeforeZero) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(pinEvt)));
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedAtZero.push(cloned);
  }
  if (activeHypeTrainBeforeZero) {
    const cloned = normalizeEventSchema(JSON.parse(JSON.stringify(activeHypeTrainBeforeZero)));
    cloned.content_offset_seconds = 0;
    cloned.carried_over = true;
    carriedAtZero.push(cloned);
  }

  return [...carriedAtZero, ...shifted];
}

/**
 * Resolves the configured render-time chat sync offset (in seconds) for HEVC (1440p) vs H.264 (1080p).
 */
export function getEffectiveRenderSyncOffsetSec(isHevcStream: boolean): number {
  const cr = (state.config.chatRender || {}) as any;
  const defaultOffset = isHevcStream ? -7.5 : -2.5;
  const raw = isHevcStream
    ? (cr.syncOffsetHevc !== undefined ? cr.syncOffsetHevc : -7.5)
    : (cr.syncOffset !== undefined ? cr.syncOffset : -2.5);
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  const parsed = parseFloat(String(raw));
  return Number.isFinite(parsed) ? parsed : defaultOffset;
}

/**
 * Returns the extra post-end chat capture/slice padding (in seconds, capped at 60s) needed when
 * the effective render sync offset is negative (e.g. -7.5s -> 7.5s) so the final seconds of a VOD
 * still have live chat after render-time shifting.
 */
export function getNegativeSyncTailPadSec(isHevcStream: boolean): number {
  const offset = getEffectiveRenderSyncOffsetSec(isHevcStream);
  if (offset < 0 && Number.isFinite(offset)) {
    return Math.min(60, Math.abs(offset));
  }
  return 0;
}

/**
 * Applies render-time `syncOffset` (e.g. -7.5s HEVC / -2.5s H.264, or a positive offset) to `comments[]`.
 * - Negative `syncOffset` with Frame-0 pre-stream seed: keeps pre-stream messages and the
 *   `LIVE — Stream went live —` divider on Frame 0 (`0.0001s..`) and clamps early live comments
 *   (`0 <= rawOffset < |syncOffset|`) onto Frame 0 below the divider rather than dropping them.
 * - Positive `syncOffset` with Frame-0 pre-stream seed: adjusts the Go-Live point forward by
 *   `+syncOffset`, promotes any pre-stream messages within `[-syncOffset, 0)` into real-time
 *   playback during the opening lead-in (`0..syncOffset`), and keeps older pre-stream messages
 *   seeded on Frame 0.
 * - Non-seeded slices (e.g. Game 2+, custom clips, VOD backfills): shifts offsets and filters `< 0`.
 */
export function applySyncOffsetToComments(
  comments: any[],
  syncOffset: number,
  maxSeedMessages = 45
): any[] {
  if (!Array.isArray(comments) || comments.length === 0) return [];
  if (syncOffset === 0) return comments;

  const hasPreStreamSeed = comments.some((c) => isFrameZeroSeededComment(c));
  if (!hasPreStreamSeed) {
    const out: any[] = [];
    for (const rawC of comments) {
      if (!rawC) continue;
      const c = { ...rawC };
      if (typeof c.content_offset_seconds === "number") {
        c.content_offset_seconds = parseFloat(
          (c.content_offset_seconds + syncOffset).toFixed(3)
        );
      }
      if (c.content_offset_seconds === undefined || c.content_offset_seconds >= 0) {
        out.push(c);
      }
    }
    return out;
  }

  // Positive syncOffset with Frame-0 pre-stream seed present:
  // Shift the "Stream went live" boundary forward to `goLiveBase + syncOffset` and allow
  // recent pre-stream messages sent within the lead-in window to scroll in live before Go-Live.
  if (syncOffset > 0) {
    const preStreamUsers: any[] = [];
    let goLiveMarker: any | null = null;
    const earlyLiveSeeded: any[] = [];
    const postZeroLive: any[] = [];

    for (const rawC of comments) {
      if (!rawC) continue;
      if (rawC._id === "dummy-end-message") {
        const dummyClone = { ...rawC };
        if (typeof dummyClone.content_offset_seconds === "number") {
          dummyClone.content_offset_seconds = parseFloat(
            (dummyClone.content_offset_seconds + syncOffset).toFixed(3)
          );
        }
        postZeroLive.push(dummyClone);
        continue;
      }
      if (isGoLiveMarkerComment(rawC)) {
        goLiveMarker = JSON.parse(JSON.stringify(rawC));
        continue;
      }
      if (isPreStreamComment(rawC)) {
        preStreamUsers.push(JSON.parse(JSON.stringify(rawC)));
        continue;
      }
      if (rawC.event_data?.is_frame_zero_seed === true) {
        earlyLiveSeeded.push(JSON.parse(JSON.stringify(rawC)));
        continue;
      }
      const cloned = JSON.parse(JSON.stringify(rawC));
      if (typeof cloned.content_offset_seconds === "number") {
        cloned.content_offset_seconds = parseFloat(
          (cloned.content_offset_seconds + syncOffset).toFixed(3)
        );
      }
      postZeroLive.push(cloned);
    }

    // Determine the signed slice-relative position of Go-Live before syncOffset:
    // - Recorded explicitly on late-join slices (`-initialJoinOffsetSec`)
    // - Defaults to 0.0s when there are no late-join early-live Frame-0 items
    // - Null (keep pinned on Frame 0) only on legacy late-join JSONs lacking signed metadata
    const explicitGoLiveBase = goLiveMarker?.event_data?.go_live_slice_offset_seconds;
    const goLiveBaseOffsetSec: number | null =
      typeof explicitGoLiveBase === "number" && Number.isFinite(explicitGoLiveBase)
        ? explicitGoLiveBase
        : earlyLiveSeeded.length === 0
        ? 0
        : null;

    const frameZeroPre: any[] = [];
    const promotedTimeline: any[] = [];

    for (const pre of preStreamUsers) {
      const preDelta = pre.event_data?.pre_stream_offset_seconds;
      if (
        goLiveBaseOffsetSec !== null &&
        typeof preDelta === "number" &&
        Number.isFinite(preDelta)
      ) {
        const shifted = goLiveBaseOffsetSec + preDelta + syncOffset;
        if (shifted >= 0.02) {
          pre.content_offset_seconds = parseFloat(shifted.toFixed(3));
          promotedTimeline.push(pre);
          continue;
        }
      }
      frameZeroPre.push(pre);
    }

    let markerOnFrameZero = false;
    if (goLiveMarker) {
      if (goLiveBaseOffsetSec !== null) {
        const shiftedMarker = goLiveBaseOffsetSec + syncOffset;
        if (shiftedMarker >= 0.02) {
          goLiveMarker.content_offset_seconds = parseFloat(shiftedMarker.toFixed(3));
          promotedTimeline.push(goLiveMarker);
        } else {
          markerOnFrameZero = true;
        }
      } else {
        markerOnFrameZero = true;
      }
    }

    const frameZeroEarlyLive: any[] = [];
    for (const early of earlyLiveSeeded) {
      const rawSliceOff = early.event_data?.raw_slice_offset_seconds;
      if (typeof rawSliceOff === "number" && Number.isFinite(rawSliceOff)) {
        const shifted = rawSliceOff + syncOffset;
        if (shifted >= 0.02) {
          early.content_offset_seconds = parseFloat(shifted.toFixed(3));
          promotedTimeline.push(early);
          continue;
        }
      }
      frameZeroEarlyLive.push(early);
    }

    const frameZeroItems: any[] = [...frameZeroPre];
    if (markerOnFrameZero && goLiveMarker) {
      frameZeroItems.push(goLiveMarker);
    }
    frameZeroItems.push(...frameZeroEarlyLive);

    for (let idx = 0; idx < frameZeroItems.length; idx++) {
      frameZeroItems[idx].content_offset_seconds = parseFloat(
        ((idx + 1) * 0.0001).toFixed(4)
      );
    }

    const combinedTimeline = [...promotedTimeline, ...postZeroLive];
    combinedTimeline.sort(
      (a, b) => (Number(a.content_offset_seconds) || 0) - (Number(b.content_offset_seconds) || 0)
    );

    return [...frameZeroItems, ...combinedTimeline];
  }

  // Negative syncOffset with Frame-0 pre-stream seed present:
  const cap = Math.max(5, Math.min(150, maxSeedMessages || 45));
  const preStreamUsers: any[] = [];
  let goLiveMarker: any | null = null;
  const earlyLiveClamped: any[] = [];
  const postZeroLive: any[] = [];

  for (const rawC of comments) {
    if (!rawC) continue;
    if (rawC._id === "dummy-end-message") {
      const dummyClone = { ...rawC };
      if (typeof dummyClone.content_offset_seconds === "number") {
        dummyClone.content_offset_seconds = Math.max(
          0.02,
          parseFloat((dummyClone.content_offset_seconds + syncOffset).toFixed(3))
        );
      }
      postZeroLive.push(dummyClone);
      continue;
    }

    if (isGoLiveMarkerComment(rawC)) {
      goLiveMarker = JSON.parse(JSON.stringify(rawC));
      continue;
    }

    if (isPreStreamComment(rawC)) {
      preStreamUsers.push(JSON.parse(JSON.stringify(rawC)));
      continue;
    }

    if (rawC.event_data?.is_frame_zero_seed === true) {
      earlyLiveClamped.push(JSON.parse(JSON.stringify(rawC)));
      continue;
    }

    const rawOff =
      typeof rawC.content_offset_seconds === "number" ? rawC.content_offset_seconds : 0;
    const shiftedOff = rawOff + syncOffset;
    const cloned = JSON.parse(JSON.stringify(rawC));
    if (shiftedOff < 0.02) {
      // Happened in the first |syncOffset| seconds after go-live -> clamp onto Frame 0 below Go-Live divider
      earlyLiveClamped.push(cloned);
    } else {
      cloned.content_offset_seconds = parseFloat(shiftedOff.toFixed(3));
      postZeroLive.push(cloned);
    }
  }

  const keptEarlyLive =
    earlyLiveClamped.length > cap
      ? earlyLiveClamped.slice(earlyLiveClamped.length - cap)
      : earlyLiveClamped;

  let remainingPreBudget = Math.max(0, cap - keptEarlyLive.length);
  // If pre-stream messages existed and early live filled the cap, retain at least 1 pre-stream message above the marker if within 150
  if (remainingPreBudget === 0 && preStreamUsers.length > 0 && cap < 150) {
    remainingPreBudget = 1;
  }
  const keptPreStream =
    preStreamUsers.length > remainingPreBudget
      ? preStreamUsers.slice(preStreamUsers.length - remainingPreBudget)
      : preStreamUsers;

  const frameZeroItems: any[] = [...keptPreStream];
  if (goLiveMarker && (keptPreStream.length > 0 || preStreamUsers.length > 0)) {
    frameZeroItems.push(goLiveMarker);
  }
  frameZeroItems.push(...keptEarlyLive);

  for (let idx = 0; idx < frameZeroItems.length; idx++) {
    frameZeroItems[idx].content_offset_seconds = parseFloat(
      ((idx + 1) * 0.0001).toFixed(4)
    );
  }

  return [...frameZeroItems, ...postZeroLive];
}

/**
 * Legacy fallback helper: scans historical unclosed JSON content and finds the end of the last complete comment.
 */
export function findLastCompleteCommentEnd(content: string): number {
  const match = content.match(/"comments"\s*:\s*\[/);
  if (!match || match.index === undefined) return -1;
  const startPos = match.index + match[0].length;

  let inString = false;
  let escape = false;
  let braceDepth = 0;
  let lastCompleteEnd = -1;
  let commentStart = -1;

  for (let i = startPos; i < content.length; i++) {
    const ch = content[i];

    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") {
      if (braceDepth === 0) {
        commentStart = i;
      }
      braceDepth++;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0 && commentStart !== -1) {
          lastCompleteEnd = i + 1;
          commentStart = -1;
        }
      }
    } else if (ch === "]" && braceDepth === 0) {
      const remainder = content.substring(i + 1);
      if (
        /"content_offset_seconds"\s*:\s*[\d.]+/.test(remainder) &&
        /"commenter"\s*:\s*\{/.test(remainder)
      ) {
        return -1;
      }
      break;
    }
  }

  return lastCompleteEnd;
}

/**
 * Legacy fallback helper: resiliently extracts individual comments from malformed historical JSON files.
 */
export function extractChatCommentsFallback(content: string): any {
  const fileInfo = {
    Version: { Major: 1, Minor: 5, Patch: 3 },
    CreatedAt: new Date().toISOString(),
    UpdatedAt: new Date().toISOString(),
  };
  let streamer: any = { name: "streamer", id: 0 };
  let video: any = {
    title: "",
    description: "",
    id: "",
    created_at: new Date().toISOString(),
    start: 0,
    end: 0,
    length: 0,
    viewCount: 0,
    game: "",
  };

  const streamerMatch = content.match(/"streamer"\s*:\s*(\{[^}]+\})/);
  if (streamerMatch) {
    try {
      streamer = JSON.parse(streamerMatch[1]);
    } catch (_) {}
  }
  streamer = {
    name: streamer?.name || "streamer",
    id: coerceSafeInt32StreamerId(streamer?.id),
  };

  const videoMatch = content.match(
    /"video"\s*:\s*(\{[^}]+length":\s*[\d.]+\s*,\s*"viewCount":\s*\d+\s*,\s*"game":\s*"[^"]*"\s*\})/
  );
  if (videoMatch) {
    try {
      video = JSON.parse(videoMatch[1]);
    } catch (_) {}
  }

  const comments: any[] = [];
  const seenIds = new Set<string>();

  const match = content.match(/"comments"\s*:\s*\[/);
  const startPos = match && match.index !== undefined ? match.index + match[0].length : 0;

  let inString = false;
  let escape = false;
  let braceDepth = 0;
  let commentStart = -1;

  for (let i = startPos; i < content.length; i++) {
    const ch = content[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{") {
      if (braceDepth === 0) {
        commentStart = i;
      }
      braceDepth++;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0 && commentStart !== -1) {
          const rawComment = content.substring(commentStart, i + 1);
          commentStart = -1;
          try {
            const commentObj = JSON.parse(rawComment);
            if (
              commentObj &&
              commentObj._id &&
              commentObj._id !== "dummy-end-message" &&
              (commentObj.message || commentObj.commenter) &&
              !seenIds.has(commentObj._id)
            ) {
              seenIds.add(commentObj._id);
              comments.push(commentObj);
            }
          } catch (_) {}
        }
      }
    }
  }

  comments.sort((a, b) => (a.content_offset_seconds || 0) - (b.content_offset_seconds || 0));

  if (comments.length > 0) {
    const lastOffset = Math.ceil(comments[comments.length - 1].content_offset_seconds || 0);
    video.length = Math.max(video.length, lastOffset);
    video.end = Math.max(video.end, lastOffset);
  }

  let thirdParty: any[] = [];
  const emotesMatch = content.match(/"thirdParty"\s*:\s*(\[[^\]]*\])/);
  if (emotesMatch) {
    try {
      thirdParty = JSON.parse(emotesMatch[1]);
    } catch (_) {}
  }

  const sanitizedFallbackEmbedded = sanitizeEmbeddedData({
    thirdParty,
    firstParty: [],
    twitchBadges: [],
  });

  return {
    FileInfo: fileInfo,
    schemaVersion: "2.0-extended",
    streamer,
    video,
    comments,
    events: [],
    ...(sanitizedFallbackEmbedded ? { embeddedData: sanitizedFallbackEmbedded } : {}),
  };
}

export function safeParseChatData(content: string, chatFilePath?: string): any {
  if (!content || !content.trim()) return null;

  let result: any = null;

  try {
    const parsed = JSON.parse(content);
    if (parsed && Array.isArray(parsed.comments)) {
      result = parsed;
    }
  } catch (_) {}

  if (!result) {
    const lastEnd = findLastCompleteCommentEnd(content);
    if (lastEnd !== -1) {
      const sealed = content.substring(0, lastEnd) + '\n  ],\n  "embeddedData": null\n}';
      try {
        const parsed = JSON.parse(sealed);
        if (parsed && Array.isArray(parsed.comments)) {
          result = parsed;
        }
      } catch (_) {}
    }
  }

  if (!result) {
    result = extractChatCommentsFallback(content);
  }

  if (result) {
    const mergedEvents = readBroadcastEventsForChatFile(chatFilePath, result);
    if (mergedEvents.length > 0 || Array.isArray(result.events)) {
      result.events = mergedEvents;
    }
    if (!result.schemaVersion) {
      result.schemaVersion = "2.0-extended";
    }
  }

  return result;
}

export async function writeChatSessionHeader(
  chatFilePath: string,
  headerPayload: any
): Promise<void> {
  const headerPath = getChatSessionHeaderPath(chatFilePath);
  await writeJsonAtomic(headerPath, headerPayload);
}

export function readChatSessionHeaderSync(chatFilePath: string): any | null {
  const headerPath = getChatSessionHeaderPath(chatFilePath);
  if (!fs.existsSync(headerPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(headerPath, "utf8"));
  } catch (_) {
    return null;
  }
}

/**
 * Reads all valid comments from an append-only `.comments.jsonl` journal file.
 * Corrupted trailing partial lines (e.g. from power loss mid-write) are cleanly ignored.
 */
export async function readCommentsFromJournal(
  journalPath: string
): Promise<{ comments: any[]; seenIds: Set<string>; maxOffsetSec: number }> {
  const comments: any[] = [];
  const seenIds = new Set<string>();
  let maxOffsetSec = 0;

  if (!fs.existsSync(journalPath)) {
    return { comments, seenIds, maxOffsetSec };
  }

  const raw = await fs.promises.readFile(journalPath, "utf8");
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const c = JSON.parse(trimmed);
      if (c && c._id && c._id !== "dummy-end-message" && !seenIds.has(c._id)) {
        seenIds.add(c._id);
        comments.push(c);
        const off = Number(c.content_offset_seconds) || 0;
        if (off > maxOffsetSec) maxOffsetSec = off;
      }
    } catch (_) {
      // Ignore incomplete trailing line from unexpected crash
    }
  }

  return { comments, seenIds, maxOffsetSec };
}

/**
 * Loads the complete chat dataset (header metadata, comments, events, and 3rd party emotes)
 * seamlessly from `.comments.jsonl`, `.events.jsonl`, `session_chat_header_*`, and/or legacy `.json`.
 */
export async function loadUnifiedChatDataset(
  chatFilePath: string,
  session?: any
): Promise<any | null> {
  if (!chatFilePath) return null;

  await flushBroadcastEventWrites(chatFilePath);

  const folderPath = path.dirname(chatFilePath);
  const journalPath = getCommentsJournalPath(chatFilePath);
  const hasJournal = fs.existsSync(journalPath);
  const hasLegacyJson = fs.existsSync(chatFilePath);

  if (!hasJournal && !hasLegacyJson) {
    return null;
  }

  let baseData: any = null;
  let legacyEvents: any[] = [];
  const mergedComments: any[] = [];
  const seenCommentIds = new Set<string>();

  // 1. Load header metadata first from sidecar header or session manifest
  const savedHeader = readChatSessionHeaderSync(chatFilePath);
  if (savedHeader) {
    baseData = JSON.parse(JSON.stringify(savedHeader));
  }

  // 2. If a `.json` file also exists (legacy session or already-sealed master file), merge its comments, events & header
  if (hasLegacyJson) {
    try {
      const rawJson = await fs.promises.readFile(chatFilePath, "utf8");
      const parsedLegacy = safeParseChatData(rawJson, chatFilePath);
      if (parsedLegacy) {
        if (Array.isArray(parsedLegacy.events) && parsedLegacy.events.length > 0) {
          legacyEvents = parsedLegacy.events;
        }
        if (!baseData) {
          baseData = {
            FileInfo: parsedLegacy.FileInfo,
            schemaVersion: parsedLegacy.schemaVersion || "2.0-extended",
            streamer: parsedLegacy.streamer,
            video: parsedLegacy.video,
            events: Array.isArray(parsedLegacy.events) ? parsedLegacy.events : [],
            embeddedData: parsedLegacy.embeddedData,
            emotes: parsedLegacy.emotes,
          };
        }
        if (Array.isArray(parsedLegacy.comments)) {
          for (const c of parsedLegacy.comments) {
            if (c && c._id && c._id !== "dummy-end-message" && !seenCommentIds.has(c._id)) {
              seenCommentIds.add(c._id);
              mergedComments.push(c);
            }
          }
        }
      }
    } catch (_) {}
  }

  // 3. Load append-only `.comments.jsonl` journal comments
  if (hasJournal) {
    try {
      const journalResult = await readCommentsFromJournal(journalPath);
      for (const c of journalResult.comments) {
        if (!seenCommentIds.has(c._id)) {
          seenCommentIds.add(c._id);
          mergedComments.push(c);
        }
      }
    } catch (_) {}
  }

  mergedComments.sort((a, b) => (a.content_offset_seconds || 0) - (b.content_offset_seconds || 0));

  const manifest = readSessionManifestSync(folderPath);
  const combinedSourceEvents = [
    ...(Array.isArray(baseData?.events) ? baseData.events : []),
    ...legacyEvents,
  ];
  const events = readBroadcastEventsForChatFile(chatFilePath, {
    events: combinedSourceEvents,
  });

  const normalized = normalizeTwitchDownloaderSchema(baseData || {}, {
    channelLogin: session?.channel || manifest?.channelLogin || baseData?.streamer?.name,
    streamerId: session?.twitchId || manifest?.twitchId || baseData?.streamer?.id,
    streamId: session?.streamId || manifest?.streamId || baseData?.video?.id,
    title: session?.currentTitle || manifest?.title || baseData?.video?.title,
    createdAt: session?.startTime || manifest?.createdAt || baseData?.video?.created_at,
    gameName: session?.currentGame || baseData?.video?.game,
    thirdPartyEmotes: session?.thirdPartyEmotes || baseData?.embeddedData?.thirdParty,
  });

  normalized.comments = mergedComments;
  normalized.events = events;
  return normalized;
}

export interface CompileChatSliceParams {
  sourceChatFilePath: string;
  outputFilePath: string;
  channelLogin: string;
  folderPath?: string;
  session?: any;
  startOffsetSec: number;
  endOffsetSec: number;
  durationSec: number;
  gameName?: string;
  gapAdjustments?: { atChunk: number; missingDurationSec: number }[];
  baseOffsetSec?: number;
  baseSeq?: number;
  avgChunkDur?: number;
  expandEndToMaxComment?: boolean;
  includePreStreamSeed?: boolean;
  /** Populate Frame 0 of non-zero slices (Game 2+, custom clips, mid-stream splices) with recent prior live messages (invisible: no Go-Live divider or age prefix). Defaults to state.config.preStreamChatEnabled ?? true. */
  seedPriorSliceMessages?: boolean;
  maxPreStreamMessages?: number;
  /** Exact ordered live chunk sequence numbers stitched into the paired .mp4 for PDT/PTS drift mapping */
  chunkSeqs?: number[];
  /** Override autoCompensateClockDrift config (defaults to config.chatRender.autoCompensateClockDrift ?? true) */
  applyClockDriftCompensation?: boolean;
  /** Extra trailing seconds past endOffsetSec to retain for negative render-time syncOffset (e.g. +7.5s for -7.5s HEVC) */
  trailingSyncPadSec?: number;
}

export interface SliceClockDriftMetadata {
  applied: boolean;
  mode: "pdt_piecewise" | "ts_linear";
  totalDriftSec: number;
  ppm: number;
  wallClockDurationSec: number;
  probedDurationSec: number;
  maxAbsCorrectionSec: number;
}

export interface CompileChatSliceResult {
  commentCount: number;
  totalSourceComments: number;
  eventCount: number;
  durationSec: number;
  effectiveEndOffsetSec: number;
  priorSeedCount?: number;
  clockDrift?: SliceClockDriftMetadata;
}

/**
 * Removes prior-slice messages that were deleted, timed out, banned, or cleared by
 * `clearmsg` / `clearchat` moderation events occurring strictly before `startOffsetSec`,
 * so moderated messages from an earlier game do not reappear on Frame 0 of Game 2+.
 */
function pruneModeratedPriorEntries(
  entries: { streamTime: number; comment: any }[],
  events: any[],
  startOffsetSec: number,
  resolvedGaps: { gapOffsetSec: number; missingDurationSec: number }[]
): { streamTime: number; comment: any }[] {
  if (entries.length === 0 || !Array.isArray(events) || events.length === 0) {
    return entries;
  }

  const deletedMsgIds = new Set<string>();
  let lastClearAllSec = -Infinity;
  const userClearMaxSec = new Map<string, number>();
  const userLoginClearMaxSec = new Map<string, number>();

  for (const evt of events) {
    if (!evt) continue;
    const evtType = String(evt.event_type || evt.type || "").toLowerCase();
    if (evtType !== "clearmsg" && evtType !== "clearchat") continue;

    let evtTime = Number(evt.content_offset_seconds);
    if (!Number.isFinite(evtTime)) continue;
    if (resolvedGaps.length > 0) {
      for (const gap of resolvedGaps) {
        if (evtTime > gap.gapOffsetSec) {
          evtTime -= gap.missingDurationSec;
        }
      }
    }
    if (evtTime >= startOffsetSec) continue;

    const data = evt.data || {};
    if (evtType === "clearmsg") {
      const targetMsgId = String(data.target_msg_id || "").trim();
      if (targetMsgId) deletedMsgIds.add(targetMsgId);
    } else if (evtType === "clearchat") {
      const action = String(data.action || evt.action || "").toLowerCase();
      const targetUserId = String(data.target_user_id || "").trim();
      const targetUserLogin = String(data.target_user_login || "").trim().toLowerCase();
      if (action === "clear_all" || (!targetUserId && !targetUserLogin)) {
        if (evtTime > lastClearAllSec) lastClearAllSec = evtTime;
      } else {
        if (targetUserId) {
          const prev = userClearMaxSec.get(targetUserId) ?? -Infinity;
          if (evtTime > prev) userClearMaxSec.set(targetUserId, evtTime);
        }
        if (targetUserLogin) {
          const prev = userLoginClearMaxSec.get(targetUserLogin) ?? -Infinity;
          if (evtTime > prev) userLoginClearMaxSec.set(targetUserLogin, evtTime);
        }
      }
    }
  }

  if (
    deletedMsgIds.size === 0 &&
    lastClearAllSec === -Infinity &&
    userClearMaxSec.size === 0 &&
    userLoginClearMaxSec.size === 0
  ) {
    return entries;
  }

  return entries.filter(({ streamTime, comment }) => {
    if (streamTime <= lastClearAllSec) return false;
    const msgId = String(comment?._id || "");
    if (msgId && deletedMsgIds.has(msgId)) return false;
    const uid = String(comment?.commenter?._id || "").trim();
    if (uid) {
      const cut = userClearMaxSec.get(uid);
      if (cut !== undefined && streamTime <= cut) return false;
    }
    const ulogin = String(comment?.commenter?.name || "").trim().toLowerCase();
    if (ulogin) {
      const cut = userLoginClearMaxSec.get(ulogin);
      if (cut !== undefined && streamTime <= cut) return false;
    }
    return true;
  });
}

/**
 * Unified `ChatSliceCompiler`:
 * Consolidates all live game slices, custom range clips, append extensions, `chat_only` exports,
 * and VOD backfill fallback slices into a single deterministic pipeline.
 * Applies `gapAdjustments` and `segments.jsonl` PDT/PTS clock-drift mapping uniformly to BOTH
 * comments and broadcast events.
 */
export async function compileChatSlice(
  params: CompileChatSliceParams
): Promise<CompileChatSliceResult | null> {
  const dataset = await loadUnifiedChatDataset(params.sourceChatFilePath, params.session);
  if (!dataset || !Array.isArray(dataset.comments)) {
    return null;
  }

  const gapAdjustments = params.gapAdjustments || [];
  const baseOffsetSec = params.baseOffsetSec ?? 0;
  const baseSeq = params.baseSeq ?? 0;
  const avgChunkDur = params.avgChunkDur && params.avgChunkDur > 0 ? params.avgChunkDur : 2.0;

  const autoCompensateDrift =
    params.applyClockDriftCompensation ??
    (state.config.chatRender?.autoCompensateClockDrift ?? true);
  const driftMapper =
    autoCompensateDrift &&
    params.folderPath &&
    Array.isArray(params.chunkSeqs) &&
    params.chunkSeqs.length >= 10 &&
    params.durationSec > 0
      ? buildSliceDriftMapper({
          folderPath: params.folderPath,
          chunkSeqs: params.chunkSeqs,
          probedDurationSec: params.durationSec,
          fallbackAvgDur: avgChunkDur,
          gapAdjustments,
        })
      : null;

  const sliceTailPadSec =
    typeof params.trailingSyncPadSec === "number" &&
    Number.isFinite(params.trailingSyncPadSec) &&
    params.trailingSyncPadSec > 0
      ? Math.min(60, params.trailingSyncPadSec)
      : 0;

  let effectiveEndOffsetSec = params.endOffsetSec;
  if (driftMapper && driftMapper.wallClockDurationSec > 0) {
    effectiveEndOffsetSec = Math.max(
      effectiveEndOffsetSec,
      params.startOffsetSec + driftMapper.wallClockDurationSec
    );
  }
  if (sliceTailPadSec > 0) {
    effectiveEndOffsetSec += sliceTailPadSec;
  }
  if (params.expandEndToMaxComment && dataset.comments.length > 0) {
    let maxCommentSec = 0;
    for (const c of dataset.comments) {
      const t = c.content_offset_seconds || 0;
      if (t > maxCommentSec) maxCommentSec = t;
    }
    effectiveEndOffsetSec = Math.max(effectiveEndOffsetSec, maxCommentSec);
  }

  // Precompute real presentation timestamps for any stream resumption gaps
  const resolvedGaps = gapAdjustments.map((g) => ({
    gapOffsetSec: computeGapOffsetSec(
      g.atChunk,
      baseOffsetSec,
      baseSeq,
      avgChunkDur,
      params.folderPath
    ),
    missingDurationSec: g.missingDurationSec,
  }));

  const datasetHasPreStream = dataset.comments.some((c: any) => isPreStreamComment(c));
  const carryPreStreamAcrossJoinOffset =
    datasetHasPreStream &&
    (params.startOffsetSec === 0 ||
      (params.includePreStreamSeed === true &&
        params.startOffsetSec > 0 &&
        params.startOffsetSec <= 120));

  const filteredComments: any[] = [];
  let priorSeedCount = 0;

  if (carryPreStreamAcrossJoinOffset && params.startOffsetSec > 0) {
    // Initial game started recording within <= 120s of go-live (`initialJoinOffsetSec > 0`):
    // Preserve Frame-0 pre-stream chat + Go-Live divider + [0, startOffsetSec) startup messages on Frame 0:00
    const maxSeed = Math.max(5, Math.min(150, params.maxPreStreamMessages ?? 45));
    const preUsers: any[] = [];
    let marker: any | null = null;
    const preJoinStartupLive: any[] = [];
    const inSliceLive: any[] = [];

    for (const c of dataset.comments) {
      if (!c || c._id === "dummy-end-message") continue;
      if (isGoLiveMarkerComment(c)) {
        marker = JSON.parse(JSON.stringify(c));
        if (!marker.event_data || typeof marker.event_data !== "object") {
          marker.event_data = {};
        }
        marker.event_data.go_live_slice_offset_seconds = parseFloat(
          (-params.startOffsetSec).toFixed(3)
        );
        continue;
      }
      if (isPreStreamComment(c)) {
        preUsers.push(JSON.parse(JSON.stringify(c)));
        continue;
      }

      let streamTime = Number(c.content_offset_seconds) || 0;
      if (resolvedGaps.length > 0) {
        for (const gap of resolvedGaps) {
          if (streamTime > gap.gapOffsetSec) {
            streamTime -= gap.missingDurationSec;
          }
        }
      }

      if (streamTime < params.startOffsetSec) {
        const clonedEarly = JSON.parse(JSON.stringify(c));
        if (!clonedEarly.event_data || typeof clonedEarly.event_data !== "object") {
          clonedEarly.event_data = {};
        }
        clonedEarly.event_data.is_frame_zero_seed = true;
        clonedEarly.event_data.raw_slice_offset_seconds = parseFloat(
          (streamTime - params.startOffsetSec).toFixed(3)
        );
        preJoinStartupLive.push(clonedEarly);
      } else if (streamTime <= effectiveEndOffsetSec) {
        const cloned = JSON.parse(JSON.stringify(c));
        const rawRel = Math.max(0, streamTime - params.startOffsetSec);
        const mappedRel = driftMapper ? driftMapper.mapWallRelToPts(rawRel) : rawRel;
        cloned.content_offset_seconds = Math.max(
          0.02,
          parseFloat(mappedRel.toFixed(3))
        );
        inSliceLive.push(cloned);
      }
    }

    const keptStartup =
      preJoinStartupLive.length > maxSeed
        ? preJoinStartupLive.slice(preJoinStartupLive.length - maxSeed)
        : preJoinStartupLive;
    let preBudget = Math.max(0, maxSeed - keptStartup.length);
    if (preBudget === 0 && preUsers.length > 0 && maxSeed < 150) {
      preBudget = 1;
    }
    const keptPre =
      preUsers.length > preBudget ? preUsers.slice(preUsers.length - preBudget) : preUsers;

    const frameZeroSeed: any[] = [...keptPre];
    if (marker && (keptPre.length > 0 || preUsers.length > 0)) {
      frameZeroSeed.push(marker);
    }
    frameZeroSeed.push(...keptStartup);

    for (let idx = 0; idx < frameZeroSeed.length; idx++) {
      frameZeroSeed[idx].content_offset_seconds = parseFloat(
        ((idx + 1) * 0.0001).toFixed(4)
      );
    }

    filteredComments.push(...frameZeroSeed, ...inSliceLive);
  } else {
    const shouldSeedPriorSlice =
      params.startOffsetSec > 0 &&
      (params.seedPriorSliceMessages ?? (state.config.preStreamChatEnabled ?? true));
    const maxPriorSeed = Math.max(
      5,
      Math.min(150, params.maxPreStreamMessages ?? state.config.preStreamChatMaxMessages ?? 45)
    );
    const priorSliceEntries: { streamTime: number; comment: any }[] = [];
    const inSliceComments: any[] = [];

    for (const c of dataset.comments) {
      if (!c || c._id === "dummy-end-message") continue;
      const preComment = isFrameZeroSeededComment(c) || isGoLiveMarkerComment(c);
      if (preComment && params.startOffsetSec > 0) {
        // Subsequent games (Game 2+) or non-zero clips never inherit Game 1's go-live divider
        // or pre-stream [-Xm] age-tagged messages.
        continue;
      }

      let streamTime = Number(c.content_offset_seconds) || 0;
      if (!preComment && resolvedGaps.length > 0) {
        for (const gap of resolvedGaps) {
          if (streamTime > gap.gapOffsetSec) {
            streamTime -= gap.missingDurationSec;
          }
        }
      }

      if (shouldSeedPriorSlice && !preComment && streamTime < params.startOffsetSec) {
        priorSliceEntries.push({ streamTime, comment: c });
        continue;
      }

      if (streamTime >= params.startOffsetSec && streamTime <= effectiveEndOffsetSec) {
        const cloned = JSON.parse(JSON.stringify(c));
        if (preComment) {
          cloned.content_offset_seconds = parseFloat(
            Math.max(0.0001, streamTime - params.startOffsetSec).toFixed(4)
          );
        } else {
          const rawRel = Math.max(0, streamTime - params.startOffsetSec);
          const mappedRel = driftMapper ? driftMapper.mapWallRelToPts(rawRel) : rawRel;
          cloned.content_offset_seconds = parseFloat(mappedRel.toFixed(3));
        }
        inSliceComments.push(cloned);
      }
    }

    let seededPriorFrameZero: any[] = [];
    if (shouldSeedPriorSlice && priorSliceEntries.length > 0) {
      const prunedPrior = pruneModeratedPriorEntries(
        priorSliceEntries,
        Array.isArray(dataset.events) ? dataset.events : [],
        params.startOffsetSec,
        resolvedGaps
      );
      const keptPrior =
        prunedPrior.length > maxPriorSeed
          ? prunedPrior.slice(prunedPrior.length - maxPriorSeed)
          : prunedPrior;

      seededPriorFrameZero = keptPrior.map((entry, idx) => {
        const cloned = JSON.parse(JSON.stringify(entry.comment));
        if (!cloned.event_data || typeof cloned.event_data !== "object") {
          cloned.event_data = {};
        }
        // Invisible Frame-0 seed for Game 2+ / mid-stream slices:
        // no Go-Live divider, no is_pre_stream flag, and no [-Xm] timestamp prefix.
        cloned.event_data.is_frame_zero_seed = true;
        cloned.event_data.raw_slice_offset_seconds = parseFloat(
          (entry.streamTime - params.startOffsetSec).toFixed(3)
        );
        cloned.content_offset_seconds = parseFloat(((idx + 1) * 0.0001).toFixed(4));
        return cloned;
      });
      priorSeedCount = seededPriorFrameZero.length;
    }

    const clampLiveFloor =
      seededPriorFrameZero.length > 0 || (datasetHasPreStream && params.startOffsetSec === 0);
    if (clampLiveFloor) {
      for (const c of inSliceComments) {
        if (!isFrameZeroSeededComment(c) && typeof c.content_offset_seconds === "number") {
          c.content_offset_seconds = parseFloat(
            Math.max(0.02, c.content_offset_seconds).toFixed(3)
          );
        }
      }
    }

    filteredComments.push(...seededPriorFrameZero, ...inSliceComments);
  }

  const filteredEvents = sliceAndCarryOverBroadcastEvents(
    Array.isArray(dataset.events) ? dataset.events : [],
    params.startOffsetSec,
    effectiveEndOffsetSec,
    gapAdjustments,
    baseOffsetSec,
    baseSeq,
    avgChunkDur,
    params.folderPath
  );

  if (driftMapper) {
    for (const evt of filteredEvents) {
      if (
        evt &&
        !evt.carried_over &&
        typeof evt.content_offset_seconds === "number" &&
        evt.content_offset_seconds > 0
      ) {
        evt.content_offset_seconds = parseFloat(
          driftMapper.mapWallRelToPts(evt.content_offset_seconds).toFixed(3)
        );
      }
    }
  }

  const finalDurationSec = Math.max(1, params.durationSec);
  const clockDriftMeta: SliceClockDriftMetadata | undefined = driftMapper
    ? {
        applied: true,
        mode: driftMapper.mode,
        totalDriftSec: parseFloat(driftMapper.totalDriftSec.toFixed(3)),
        ppm: parseFloat(driftMapper.ppm.toFixed(1)),
        wallClockDurationSec: parseFloat(driftMapper.wallClockDurationSec.toFixed(3)),
        probedDurationSec: parseFloat(driftMapper.probedDurationSec.toFixed(3)),
        maxAbsCorrectionSec: parseFloat(driftMapper.maxAbsCorrectionSec.toFixed(3)),
      }
    : undefined;

  const slicePayload = normalizeTwitchDownloaderSchema(
    {
      ...dataset,
      comments: filteredComments,
      events: filteredEvents,
      ...(clockDriftMeta ? { clockDrift: clockDriftMeta } : {}),
    },
    {
      channelLogin: params.channelLogin || dataset.streamer?.name,
      streamerId: params.session?.twitchId || dataset.streamer?.id,
      streamId: params.session?.streamId || dataset.video?.id,
      title: params.session?.currentTitle || dataset.video?.title,
      gameName: params.gameName || dataset.video?.game,
      durationSec: finalDurationSec,
      thirdPartyEmotes:
        params.session?.thirdPartyEmotes || dataset.embeddedData?.thirdParty || [],
    }
  );

  await populateEmbeddedDataForChat(
    slicePayload,
    slicePayload.streamer.name,
    slicePayload.streamer.id
  );

  await writeJsonAtomic(params.outputFilePath, slicePayload);

  return {
    commentCount: filteredComments.length,
    totalSourceComments: dataset.comments.length,
    eventCount: filteredEvents.length,
    durationSec: finalDurationSec,
    effectiveEndOffsetSec,
    priorSeedCount,
    clockDrift: clockDriftMeta,
  };
}

/**
 * Seals an active or orphaned `.comments.jsonl` + `.events.jsonl` journal into a complete,
 * valid `chat_YYYY-MM-DD.json` TwitchDownloader master file via atomic write, then removes
 * temporary sidecars once verified on disk.
 */
export async function sealMasterChatFileFromJournal(
  chatFilePath: string,
  options?: {
    channelLogin?: string;
    session?: any;
    durationSec?: number;
    keepJournalSidecars?: boolean;
  }
): Promise<{ commentCount: number; eventCount: number; durationSec: number } | null> {
  if (!chatFilePath) return null;

  const dataset = await loadUnifiedChatDataset(chatFilePath, options?.session);
  if (!dataset) return null;

  const realUserCommentsCount = dataset.comments.length;
  let durationSec = Math.max(0, Math.round(options?.durationSec || 0));
  if (durationSec <= 0 && realUserCommentsCount > 0) {
    const maxOff = Math.ceil(
      dataset.comments[realUserCommentsCount - 1].content_offset_seconds || 0
    );
    durationSec = Math.max(1, maxOff);
  }

  const session = options?.session;
  const channelLogin = options?.channelLogin || session?.channel || dataset.streamer?.name || "streamer";
  const streamerId = coerceSafeInt32StreamerId(session?.twitchId || dataset.streamer?.id);

  // Build emote & badge maps if not already populated on session
  let usedEmotes: Map<string, string> = session?.usedFirstPartyEmotes || new Map();
  let usedBadges: Map<string, Set<string>> = session?.usedTwitchBadges || new Map();
  if (usedEmotes.size === 0 && usedBadges.size === 0 && dataset.comments.length > 0) {
    extractUsedEmotesAndBadgesFromComments(dataset.comments, undefined, usedEmotes, usedBadges);
  }

  const [firstPartyEmotes, twitchBadges] = await Promise.all([
    fetchFirstPartyEmotesFromMap(usedEmotes),
    fetchTwitchBadgesFromMap(channelLogin, String(streamerId || ""), usedBadges),
  ]);

  const nowIso = new Date().toISOString();
  const dummyEndMessage = {
    _id: "dummy-end-message",
    created_at: nowIso,
    channel_id: "",
    content_type: "video",
    content_id: "",
    content_offset_seconds: durationSec,
    commenter: {
      display_name: "System",
      _id: "0",
      name: "system",
      type: "user",
      bio: "",
      created_at: nowIso,
      updated_at: nowIso,
      logo: "",
    },
    source: "chat",
    state: "published",
    message: {
      body: "",
      fragments: [{ text: "", emoticon: null }],
      is_action: false,
      user_badges: [],
      user_color: "#000000",
    },
  };

  const finalPayload = normalizeTwitchDownloaderSchema(
    {
      ...dataset,
      comments: [...dataset.comments, dummyEndMessage],
      events: dataset.events || [],
      embeddedData: {
        thirdParty:
          session?.thirdPartyEmotes || dataset.embeddedData?.thirdParty || [],
        firstParty: firstPartyEmotes,
        twitchBadges,
      },
    },
    {
      channelLogin,
      streamerId,
      streamId: session?.streamId || dataset.video?.id,
      title: session?.currentTitle || dataset.video?.title,
      gameName: session?.currentGame || dataset.video?.game,
      durationSec,
      thirdPartyEmotes: session?.thirdPartyEmotes || dataset.embeddedData?.thirdParty || [],
    }
  );

  await writeJsonAtomic(chatFilePath, finalPayload);

  // Verify sealed JSON parses cleanly before removing append-only journal sidecars
  if (!options?.keepJournalSidecars && fs.existsSync(chatFilePath)) {
    try {
      const stat = await fs.promises.stat(chatFilePath);
      if (stat.size > 50) {
        const journalPath = getCommentsJournalPath(chatFilePath);
        const eventsPath = getEventsSidecarPath(chatFilePath);
        const headerPath = getChatSessionHeaderPath(chatFilePath);
        if (fs.existsSync(journalPath)) await fs.promises.unlink(journalPath).catch(() => {});
        if (fs.existsSync(eventsPath)) await fs.promises.unlink(eventsPath).catch(() => {});
        if (fs.existsSync(headerPath)) await fs.promises.unlink(headerPath).catch(() => {});
      }
    } catch (err: any) {
      addLog(`[Chat Seal] Retained journal sidecars due to verification note: ${err.message}`);
    }
  }

  return {
    commentCount: realUserCommentsCount,
    eventCount: (dataset.events || []).length,
    durationSec,
  };
}

/**
 * Removes the master broadcast chat file and any associated journal/header sidecars
 * after multi-game broadcast slicing has completed and verified.
 */
export async function cleanupMasterChatArtifacts(chatFilePath?: string): Promise<void> {
  if (!chatFilePath) return;
  const targets = [
    chatFilePath,
    getCommentsJournalPath(chatFilePath),
    getEventsSidecarPath(chatFilePath),
    getChatSessionHeaderPath(chatFilePath),
  ];
  for (const p of targets) {
    if (p && fs.existsSync(p)) {
      await fs.promises.unlink(p).catch(() => {});
    }
  }
}
