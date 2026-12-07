import fs from "fs";
import path from "path";
import axios from "axios";
import { spawn } from "child_process";
import { Parser } from "m3u8-parser";
import type { LateJoinVodBridge, SeamlessGapPatch } from "../types";
import {
  state,
  addLog,
  scheduleStateSave,
  PROJECT_ROOT,
  resolveTdPath,
  formatLocalDateYYYYMMDD,
} from "./state";
import { emitSessionsDelta } from "./eventBus";
import { ensureFfmpeg, formatCommandForLog, getVideoDurationSeconds } from "./ffmpeg";
import {
  twitchAxios,
  requestWithBackoff,
  fetchRecentVods,
  getSourceMediaPlaylistUrl,
  inspectMp4InitBuffer,
} from "./twitch";
import {
  detectSessionContainerFromManifest,
  getAverageSegmentDuration,
  isSessionHevcOrFmp4FromManifest,
} from "./sessionManifest";
import { compileChatSlice, getNegativeSyncTailPadSec, hasChatSource } from "./chatCompiler";

export interface StreamCodecProfile {
  videoCodec: string;
  videoProfile?: string;
  videoLevel?: number;
  width: number;
  height: number;
  pixFmt?: string;
  videoTimeBase?: string;
  videoExtradataSize?: number;
  audioCodec?: string;
  audioSampleRate?: number;
  audioChannels?: number;
  audioExtradataSize?: number;
}

export interface KeyframeInfo {
  ptsTime: number;
  dtsTime: number;
  pktSize: number;
}

export interface ScheduleLiveGapPatchParams {
  channelLogin: string;
  preGapSeq: number;
  postGapSeq: number;
  missingChunkCount: number;
  estimatedMissingSec: number;
  gapStartOffsetSec: number;
  gapEndOffsetSec: number;
}

export interface LateJoinBridgeParams {
  channelLogin: string;
  folderPath: string;
  rawVodMp4Path: string;
  vodMode: "full" | "current_game";
  actualVodStartOffsetSec: number;
  chapters?: any[];
  chatFilePath?: string;
  standaloneVodChatPath?: string;
}

export interface LateJoinBridgeResult {
  matched: boolean;
  reason?: string;
  bridge?: LateJoinVodBridge;
  /** Prior completed chapter chat JSONs generated when splitting a multi-game Full VOD */
  priorChapterChatFiles?: string[];
  priorChapterMp4Files?: string[];
}

interface ActiveGapPatchEntry {
  channelLogin: string;
  folderPath: string;
  preGapSeq: number;
  postGapSeq: number;
  aborted: boolean;
  abortReason?: string;
  promise: Promise<void>;
}

const activeGapPatchRegistry = new Map<string, ActiveGapPatchEntry>();

export function resolveFfprobePath(tdPathInput?: string): string {
  const ffprobeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
  const resolvedTd = resolveTdPath(tdPathInput || state.config.tdPath);
  const tdDir = path.dirname(resolvedTd);
  const candidates = [
    path.join(PROJECT_ROOT, ffprobeName),
    path.join(PROJECT_ROOT, "TwitchDownloader", ffprobeName),
    path.join(tdDir, ffprobeName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "ffprobe";
}

function runProcessCapture(
  executable: string,
  args: string[],
  options?: { cwd?: string; timeoutMs?: number }
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options?.timeoutMs ?? 45_000;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: options?.cwd });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(`Process ${path.basename(executable)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!timedOut) reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(executable)} exited with code ${code}: ${stderr.slice(-400)}`));
    });
  });
}

export async function probeStreamCodecAndKeyframes(
  filePath: string,
  tdPathInput?: string
): Promise<{ profile: StreamCodecProfile; keyframes: KeyframeInfo[] } | null> {
  if (!fs.existsSync(filePath)) return null;
  const ffprobePath = resolveFfprobePath(tdPathInput);

  try {
    const [streamsOut, kfOut] = await Promise.all([
      runProcessCapture(
        ffprobePath,
        ["-v", "error", "-show_streams", "-of", "json", filePath],
        { timeoutMs: 25_000 }
      ),
      runProcessCapture(
        ffprobePath,
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-skip_frame",
          "nokey",
          "-show_entries",
          "frame=pts_time,pkt_dts_time,pkt_size",
          "-of",
          "csv=p=0",
          filePath,
        ],
        { timeoutMs: 60_000 }
      ),
    ]);

    const parsed = JSON.parse(streamsOut.stdout || "{}");
    const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    if (!videoStream) return null;

    const profile: StreamCodecProfile = {
      videoCodec: String(videoStream.codec_name || "").toLowerCase(),
      videoProfile: videoStream.profile ? String(videoStream.profile) : undefined,
      videoLevel: typeof videoStream.level === "number" ? videoStream.level : undefined,
      width: Number(videoStream.width || 0),
      height: Number(videoStream.height || 0),
      pixFmt: videoStream.pix_fmt ? String(videoStream.pix_fmt) : undefined,
      videoTimeBase: videoStream.time_base ? String(videoStream.time_base) : undefined,
      videoExtradataSize:
        typeof videoStream.extradata_size === "number"
          ? videoStream.extradata_size
          : undefined,
      audioCodec: audioStream?.codec_name
        ? String(audioStream.codec_name).toLowerCase()
        : undefined,
      audioSampleRate: audioStream?.sample_rate
        ? Number(audioStream.sample_rate)
        : undefined,
      audioChannels: audioStream?.channels ? Number(audioStream.channels) : undefined,
      audioExtradataSize:
        typeof audioStream?.extradata_size === "number"
          ? audioStream.extradata_size
          : undefined,
    };

    const keyframes: KeyframeInfo[] = [];
    for (const rawLine of kfOut.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(",");
      if (parts.length < 3) continue;
      const ptsTime = parseFloat(parts[0]);
      const dtsTime = parseFloat(parts[1]);
      const pktSize = parseInt(parts[2], 10);
      if (Number.isFinite(ptsTime) && Number.isFinite(pktSize) && pktSize > 0) {
        keyframes.push({
          ptsTime,
          dtsTime: Number.isFinite(dtsTime) ? dtsTime : ptsTime,
          pktSize,
        });
      }
    }

    return { profile, keyframes };
  } catch (err: any) {
    addLog(`[Seamless Bridge] ffprobe inspection failed for ${path.basename(filePath)}: ${err.message}`);
    return null;
  }
}

export function checkCodecParity(
  live: StreamCodecProfile,
  vod: StreamCodecProfile
): { compatible: boolean; reason?: string } {
  if (!live.videoCodec || !vod.videoCodec || live.videoCodec !== vod.videoCodec) {
    return {
      compatible: false,
      reason: `Video codec mismatch (live=${live.videoCodec || "unknown"}, vod=${vod.videoCodec || "unknown"})`,
    };
  }
  if (live.width !== vod.width || live.height !== vod.height) {
    return {
      compatible: false,
      reason: `Resolution mismatch (live=${live.width}x${live.height}, vod=${vod.width}x${vod.height})`,
    };
  }
  if (live.pixFmt && vod.pixFmt && live.pixFmt !== vod.pixFmt) {
    return {
      compatible: false,
      reason: `Pixel format mismatch (live=${live.pixFmt}, vod=${vod.pixFmt})`,
    };
  }
  if (live.videoProfile && vod.videoProfile && live.videoProfile !== vod.videoProfile) {
    return {
      compatible: false,
      reason: `Video profile mismatch (live=${live.videoProfile}, vod=${vod.videoProfile})`,
    };
  }
  if (
    live.videoExtradataSize !== undefined &&
    vod.videoExtradataSize !== undefined &&
    live.videoExtradataSize !== vod.videoExtradataSize
  ) {
    return {
      compatible: false,
      reason: `Video extradata size mismatch (live=${live.videoExtradataSize}B, vod=${vod.videoExtradataSize}B)`,
    };
  }
  if (live.audioCodec && vod.audioCodec && live.audioCodec !== vod.audioCodec) {
    return {
      compatible: false,
      reason: `Audio codec mismatch (live=${live.audioCodec}, vod=${vod.audioCodec})`,
    };
  }
  if (
    live.audioSampleRate &&
    vod.audioSampleRate &&
    live.audioSampleRate !== vod.audioSampleRate
  ) {
    return {
      compatible: false,
      reason: `Audio sample rate mismatch (live=${live.audioSampleRate}Hz, vod=${vod.audioSampleRate}Hz)`,
    };
  }
  if (
    live.audioChannels &&
    vod.audioChannels &&
    live.audioChannels !== vod.audioChannels
  ) {
    return {
      compatible: false,
      reason: `Audio channel count mismatch (live=${live.audioChannels}, vod=${vod.audioChannels})`,
    };
  }
  return { compatible: true };
}

/**
 * Matches a sequence of IDR keyframe packet byte sizes inside a VOD keyframe array.
 * Returns the starting index of the match in `vodKeyframes`, or -1 if not found or ambiguous.
 */
export function findKeyframeSequenceMatch(
  vodKeyframes: KeyframeInfo[],
  needleSizes: number[],
  searchFromIdx = 0
): number {
  if (needleSizes.length === 0 || vodKeyframes.length < needleSizes.length) return -1;
  const start = Math.max(0, searchFromIdx);
  const matches: number[] = [];

  for (let i = start; i <= vodKeyframes.length - needleSizes.length; i++) {
    let ok = true;
    for (let j = 0; j < needleSizes.length; j++) {
      if (vodKeyframes[i + j].pktSize !== needleSizes[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
    }
  }

  if (matches.length === 1) return matches[0];
  // If multiple matches for a 1-frame needle, refuse (ambiguous).
  // For >= 2-frame exact byte-size match, take the first chronological match.
  if (matches.length > 1 && needleSizes.length >= 2) return matches[0];
  return -1;
}

/**
 * Remuxes a small list of fMP4 or MPEG-TS chunk files into a temporary MP4 file
 * so ffprobe can inspect codec extradata and IDR keyframe packet sizes.
 */
async function remuxChunkListToMp4(params: {
  sourceDir: string;
  chunkFilenames: string[];
  initFilePath: string | null;
  outputMp4Path: string;
  ffmpegPath: string;
}): Promise<void> {
  const { sourceDir, chunkFilenames, initFilePath, outputMp4Path, ffmpegPath } = params;
  if (chunkFilenames.length === 0) {
    throw new Error("No chunk files provided for anchor remux");
  }

  if (initFilePath && fs.existsSync(initFilePath)) {
    // Concatenate init + fMP4 chunks into a temp file and remux cleanly to MP4
    const rawTmp = `${outputMp4Path}.raw.mp4`;
    try {
      const fd = await fs.promises.open(rawTmp, "w");
      try {
        await fd.write(await fs.promises.readFile(initFilePath));
        for (const chunkName of chunkFilenames) {
          const p = path.join(sourceDir, chunkName);
          if (fs.existsSync(p)) {
            await fd.write(await fs.promises.readFile(p));
          }
        }
      } finally {
        await fd.close();
      }
      await runProcessCapture(
        ffmpegPath,
        [
          "-loglevel",
          "error",
          "-i",
          rawTmp,
          "-c",
          "copy",
          "-avoid_negative_ts",
          "make_zero",
          "-y",
          outputMp4Path,
        ],
        { timeoutMs: 120_000 }
      );
    } finally {
      try {
        if (fs.existsSync(rawTmp)) await fs.promises.unlink(rawTmp);
      } catch {}
    }
    return;
  }

  // Standard MPEG-TS concat
  const listPath = `${outputMp4Path}.concat.txt`;
  const formatLine = (absPath: string) => `file '${absPath.replace(/'/g, "'\\''")}'`;
  const lines = chunkFilenames
    .map((f) => path.join(sourceDir, f))
    .filter((p) => fs.existsSync(p))
    .map(formatLine);
  if (lines.length === 0) throw new Error("None of the requested TS chunks exist on disk");
  await fs.promises.writeFile(listPath, lines.join("\n"), "utf8");
  try {
    await runProcessCapture(
      ffmpegPath,
      [
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-c",
        "copy",
        "-avoid_negative_ts",
        "make_zero",
        "-y",
        outputMp4Path,
      ],
      { timeoutMs: 120_000 }
    );
  } finally {
    try {
      if (fs.existsSync(listPath)) await fs.promises.unlink(listPath);
    } catch {}
  }
}

/**
 * Losslessly trims an MP4 between exact keyframe PTS boundaries using FFmpeg output-seeking
 * so `-c copy` snaps reliably onto [startPtsSec, endPtsSec) with zero re-encoding.
 */
export async function losslessTrimMp4OnKeyframes(
  ffmpegPath: string,
  inputPath: string,
  outputPath: string,
  startPtsSec: number,
  endPtsSec?: number
): Promise<void> {
  const args: string[] = ["-loglevel", "error", "-i", inputPath];
  if (startPtsSec > 0.05) {
    args.push("-ss", Math.max(0, startPtsSec - 0.05).toFixed(4));
  }
  if (endPtsSec !== undefined && endPtsSec > startPtsSec + 0.05) {
    args.push("-to", Math.max(0.05, endPtsSec - 0.05).toFixed(4));
  }
  args.push("-c", "copy", "-avoid_negative_ts", "make_zero", "-y", outputPath);

  addLog(`[Seamless Bridge] ${formatCommandForLog(ffmpegPath, args)}`, "debug");
  await runProcessCapture(ffmpegPath, args, { timeoutMs: 180_000 });
}

function isSessionActivelyOnline(channelLogin: string, streamId: string): boolean {
  const session = state.activeDownloadSessions[channelLogin];
  if (!session) return false;
  if (session.streamId !== streamId) return false;
  if (session.isStopped) return false;
  if ((session.missingCount || 0) > 0) return false;
  return true;
}

function ensureFallbackGapAdjustment(
  channelLogin: string,
  postGapSeq: number,
  missingDurationSec: number
): void {
  const session = state.activeDownloadSessions[channelLogin];
  if (!session) return;
  if (!session.gapAdjustments) session.gapAdjustments = [];
  const exists = session.gapAdjustments.some((g) => g.atChunk === postGapSeq);
  if (!exists && missingDurationSec > 0) {
    session.gapAdjustments.push({
      atChunk: postGapSeq,
      missingDurationSec: parseFloat(missingDurationSec.toFixed(3)),
    });
    session.totalGapDurationSec = (session.totalGapDurationSec || 0) + missingDurationSec;
  }
}

function collectLiveChunksNearSeq(
  folderPath: string,
  anchorSeq: number,
  direction: "before_inclusive" | "after_inclusive",
  maxCount = 3
): string[] {
  const collected: string[] = [];
  if (direction === "before_inclusive") {
    for (let offset = 0; offset < 12 && collected.length < maxCount; offset++) {
      const seq = anchorSeq - offset;
      if (seq < 0) break;
      const name = `seq_${String(seq).padStart(8, "0")}.ts`;
      const full = path.join(folderPath, name);
      if (fs.existsSync(full)) {
        try {
          if (fs.statSync(full).size > 200) collected.unshift(name);
        } catch {}
      }
    }
  } else {
    for (let offset = 0; offset < 12 && collected.length < maxCount; offset++) {
      const seq = anchorSeq + offset;
      const name = `seq_${String(seq).padStart(8, "0")}.ts`;
      const full = path.join(folderPath, name);
      if (fs.existsSync(full)) {
        try {
          if (fs.statSync(full).size > 200) collected.push(name);
        } catch {}
      }
    }
  }
  return collected;
}

async function downloadVodSegmentSimple(url: string): Promise<Buffer> {
  let lastErr: any;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const res = await axios.get(url, { responseType: "arraybuffer", timeout: 10_000 });
      return Buffer.from(res.data);
    } catch (err: any) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

export function abortPendingGapPatchesForChannel(
  channelLogin: string,
  reason = "Broadcast went offline before live VOD edge caught up"
): void {
  const session = state.activeDownloadSessions[channelLogin];
  let abortedCount = 0;
  for (const entry of activeGapPatchRegistry.values()) {
    if (entry.channelLogin === channelLogin && !entry.aborted) {
      entry.aborted = true;
      entry.abortReason = reason;
      abortedCount++;
    }
  }
  if (session?.gapPatches) {
    let changed = false;
    for (const patch of session.gapPatches) {
      if (
        patch.status === "waiting_vod" ||
        patch.status === "downloading" ||
        patch.status === "fingerprinting"
      ) {
        patch.status = "aborted_offline";
        patch.completedAtMs = Date.now();
        patch.failureReason = reason;
        ensureFallbackGapAdjustment(channelLogin, patch.postGapSeq, patch.estimatedMissingSec);
        changed = true;
      }
    }
    if (changed) {
      scheduleStateSave();
      emitSessionsDelta(true);
    }
  }
  if (abortedCount > 0) {
    addLog(
      `[Seamless Bridge] Aborted ${abortedCount} pending live VOD gap patch(es) for @${channelLogin}: ${reason} (avoiding post-stream muted VOD).`
    );
  }
}

export async function waitForPendingGapPatches(
  folderPath: string,
  rangeStartSeq: number,
  rangeEndSeq: number,
  maxWaitMs = 95_000
): Promise<void> {
  const normalizedFolder = path.resolve(folderPath).toLowerCase();
  const matchingEntries = Array.from(activeGapPatchRegistry.values()).filter((e) => {
    if (path.resolve(e.folderPath).toLowerCase() !== normalizedFolder) return false;
    return e.preGapSeq >= rangeStartSeq && e.postGapSeq <= rangeEndSeq;
  });
  if (matchingEntries.length === 0) return;

  addLog(
    `[Seamless Bridge] Waiting up to ${Math.round(
      maxWaitMs / 1000
    )}s for ${matchingEntries.length} in-flight live gap patch(es) before stitching segment...`
  );
  await Promise.race([
    Promise.allSettled(matchingEntries.map((e) => e.promise)),
    new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
  ]);
}

/**
 * Schedules a strictly live-only background VOD gap patch for a missing live sequence range.
 * Never deletes pre-gap live footage and immediately aborts if the stream goes offline.
 */
export function scheduleLiveGapPatch(params: ScheduleLiveGapPatchParams): SeamlessGapPatch {
  const {
    channelLogin,
    preGapSeq,
    postGapSeq,
    missingChunkCount,
    estimatedMissingSec,
    gapStartOffsetSec,
    gapEndOffsetSec,
  } = params;

  const session = state.activeDownloadSessions[channelLogin];
  const patchId = `gap_${preGapSeq}_${postGapSeq}`;

  if (!session) {
    return {
      id: patchId,
      preGapSeq,
      postGapSeq,
      missingChunkCount,
      estimatedMissingSec,
      gapStartOffsetSec,
      gapEndOffsetSec,
      status: "aborted_offline",
      createdAtMs: Date.now(),
      completedAtMs: Date.now(),
      failureReason: "No active session",
    };
  }

  if (!session.gapPatches) session.gapPatches = [];
  const existing = session.gapPatches.find((p) => p.id === patchId);
  if (existing && (existing.status === "ready" || activeGapPatchRegistry.has(patchId))) {
    return existing;
  }

  const patch: SeamlessGapPatch = {
    id: patchId,
    preGapSeq,
    postGapSeq,
    missingChunkCount,
    estimatedMissingSec,
    gapStartOffsetSec,
    gapEndOffsetSec,
    status: "waiting_vod",
    createdAtMs: Date.now(),
  };

  if (existing) {
    Object.assign(existing, patch);
  } else {
    session.gapPatches.push(patch);
  }
  scheduleStateSave();
  emitSessionsDelta(true);

  const folderPath = session.folderPath;
  const streamId = session.streamId;

  const entry: ActiveGapPatchEntry = {
    channelLogin,
    folderPath,
    preGapSeq,
    postGapSeq,
    aborted: false,
    promise: Promise.resolve(),
  };

  const runWorker = async () => {
    const tmpDir = path.join(folderPath, `.gap_tmp_${patchId}_${Date.now()}`);
    const failWithFallback = (reason: string, offlineAbort = false) => {
      patch.status = offlineAbort ? "aborted_offline" : "fallback_gap";
      patch.completedAtMs = Date.now();
      patch.failureReason = reason;
      ensureFallbackGapAdjustment(channelLogin, postGapSeq, estimatedMissingSec);
      scheduleStateSave();
      emitSessionsDelta(true);
      addLog(
        `[Seamless Bridge] Gap ${preGapSeq}→${postGapSeq} (~${Math.round(
          estimatedMissingSec
        )}s) on @${channelLogin} fell back to chat-compensated live stitch: ${reason}`
      );
    };

    try {
      addLog(
        `[Seamless Bridge] Queued live-only gap patch for @${channelLogin} (seq ${preGapSeq}→${postGapSeq}, ~${Math.round(
          estimatedMissingSec
        )}s at ${Math.round(gapStartOffsetSec)}s–${Math.round(gapEndOffsetSec)}s). Waiting for live VOD edge...`
      );

      // 1. Wait briefly for at least 2 post-gap live chunks to hit disk AND for Twitch's live VOD
      //    playlist to publish past (gapEndOffsetSec + 18s), strictly while the broadcast is online.
      const requiredVodEndSec = gapEndOffsetSec + 18;
      let targetVodId: string | null = null;
      let mediaPlaylistUrl: string | null = null;
      let parsedSegments: any[] = [];
      let mediaPlaylistBody = "";

      const maxWaitMs = 150_000;
      const waitStartMs = Date.now();
      let vodReady = false;

      // Initial short settle delay (18s) so live post-gap anchor chunks finish writing & VOD starts catching up
      for (let tick = 0; tick < 6; tick++) {
        if (entry.aborted || !isSessionActivelyOnline(channelLogin, streamId)) {
          failWithFallback(
            entry.abortReason || "Broadcast went offline before live VOD edge caught up",
            true
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }

      while (Date.now() - waitStartMs < maxWaitMs) {
        if (entry.aborted || !isSessionActivelyOnline(channelLogin, streamId)) {
          failWithFallback(
            entry.abortReason || "Broadcast went offline before live VOD edge caught up",
            true
          );
          return;
        }

        try {
          if (!targetVodId) {
            const userQuery = await fetchRecentVods(channelLogin, 5);
            const edges = userQuery.data?.data?.user?.videos?.edges || [];
            const match = edges.find((e: any) => String(e.node?.broadcast?.id) === String(streamId));
            if (match?.node?.id) {
              targetVodId = String(match.node.id);
            }
          }

          if (targetVodId) {
            if (!mediaPlaylistUrl) {
              mediaPlaylistUrl = await getSourceMediaPlaylistUrl({
                vodId: targetVodId,
                isLive: false,
              });
            }
            const resp = await requestWithBackoff(() => twitchAxios.get(mediaPlaylistUrl!), {
              description: `Live VOD gap playlist (${targetVodId})`,
              maxRetries: 2,
            });
            mediaPlaylistBody = typeof resp.data === "string" ? resp.data : "";
            const p = new Parser();
            p.push(mediaPlaylistBody);
            p.end();
            parsedSegments = p.manifest.segments || [];
            const totalVodDurSec = parsedSegments.reduce(
              (acc: number, s: any) => acc + (s.duration || 2.0),
              0
            );
            const postLiveChunksReady =
              collectLiveChunksNearSeq(folderPath, postGapSeq, "after_inclusive", 3).length >= 2;
            if (totalVodDurSec >= requiredVodEndSec && postLiveChunksReady) {
              vodReady = true;
              break;
            }
          }
        } catch (pollErr: any) {
          addLog(`[Seamless Bridge] Live VOD check note: ${pollErr.message}`, "debug");
        }

        // Wait 10s in 2s slices so offline aborts respond immediately
        for (let s = 0; s < 5; s++) {
          if (entry.aborted || !isSessionActivelyOnline(channelLogin, streamId)) {
            failWithFallback(
              entry.abortReason || "Broadcast went offline before live VOD edge caught up",
              true
            );
            return;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
      }

      if (!vodReady || !mediaPlaylistUrl || parsedSegments.length === 0) {
        failWithFallback("Live VOD did not publish past the gap window within 150s");
        return;
      }

      // 2. Download ONLY the overlapping VOD segments [gapStartOffsetSec - 22s .. gapEndOffsetSec + 22s]
      patch.status = "downloading";
      emitSessionsDelta(true);

      const windowStartSec = Math.max(0, gapStartOffsetSec - 22);
      const windowEndSec = gapEndOffsetSec + 22;

      let startSegIdx = 0;
      let endSegIdx = parsedSegments.length;
      let accSec = 0;
      let foundStart = false;
      for (let idx = 0; idx < parsedSegments.length; idx++) {
        const dur = parsedSegments[idx].duration || 2.0;
        if (!foundStart && accSec + dur >= windowStartSec) {
          startSegIdx = Math.max(0, idx - 1);
          foundStart = true;
        }
        accSec += dur;
        if (accSec >= windowEndSec) {
          endSegIdx = Math.min(parsedSegments.length, idx + 2);
          break;
        }
      }

      const targetSegments = parsedSegments.slice(startSegIdx, endSegIdx);
      if (targetSegments.length === 0) {
        failWithFallback("No overlapping VOD segments found for gap window");
        return;
      }

      await fs.promises.mkdir(tmpDir, { recursive: true });
      const baseUrl = mediaPlaylistUrl.substring(0, mediaPlaylistUrl.lastIndexOf("/") + 1);

      // Download isolated VOD init segment if CMAF/fMP4
      let vodInitPath: string | null = null;
      const mapMatch = mediaPlaylistBody.match(/EXT-X-MAP:URI="([^"]+)"/);
      const mapUri = mapMatch?.[1] || targetSegments[0]?.map?.uri || parsedSegments[0]?.map?.uri;
      if (mapUri) {
        const initUrl = mapUri.startsWith("http") ? mapUri : baseUrl + mapUri;
        const initBuf = await downloadVodSegmentSimple(initUrl);
        vodInitPath = path.join(tmpDir, "vod_patch_init.mp4");
        await fs.promises.writeFile(vodInitPath, initBuf);
        const initInfo = inspectMp4InitBuffer(initBuf);
        addLog(
          `[Seamless Bridge] Downloaded isolated VOD init for gap ${patchId} (${initBuf.byteLength}B${
            initInfo.codec ? `, ${initInfo.codec}` : ""
          }).`,
          "debug"
        );
      }

      const downloadedVodNames: string[] = [];
      for (let i = 0; i < targetSegments.length; i++) {
        if (entry.aborted || !isSessionActivelyOnline(channelLogin, streamId)) {
          failWithFallback(
            entry.abortReason || "Broadcast went offline during gap patch download",
            true
          );
          return;
        }
        const seg = targetSegments[i];
        const segUrl = seg.uri.startsWith("http") ? seg.uri : baseUrl + seg.uri;
        const buf = await downloadVodSegmentSimple(segUrl);
        const segName = `vod_patch_${String(i).padStart(4, "0")}.ts`;
        await fs.promises.writeFile(path.join(tmpDir, segName), buf);
        downloadedVodNames.push(segName);
      }

      // 3. Remux VOD patch + Pre/Post Live anchors and run Keyframe Packet-Size Fingerprinting
      patch.status = "fingerprinting";
      emitSessionsDelta(true);

      const tdPath = resolveTdPath(state.config.tdPath);
      const ffmpegPath = await ensureFfmpeg(tdPath);

      const liveIsFmp4 =
        (isSessionHevcOrFmp4FromManifest(folderPath, false) ?? Boolean(session.isFmp4)) ||
        detectSessionContainerFromManifest(folderPath, false) === "fmp4";
      const liveInitPath =
        liveIsFmp4 && fs.existsSync(path.join(folderPath, "init.mp4"))
          ? path.join(folderPath, "init.mp4")
          : null;

      const preLiveChunks = collectLiveChunksNearSeq(folderPath, preGapSeq, "before_inclusive", 3);
      const postLiveChunks = collectLiveChunksNearSeq(folderPath, postGapSeq, "after_inclusive", 3);
      if (preLiveChunks.length === 0 || postLiveChunks.length === 0) {
        failWithFallback("Bordering live anchor chunks are no longer available on disk");
        return;
      }

      const vodRawMp4 = path.join(tmpDir, "vod_patch_raw.mp4");
      const preAnchorMp4 = path.join(tmpDir, "pre_anchor.mp4");
      const postAnchorMp4 = path.join(tmpDir, "post_anchor.mp4");

      await Promise.all([
        remuxChunkListToMp4({
          sourceDir: tmpDir,
          chunkFilenames: downloadedVodNames,
          initFilePath: vodInitPath,
          outputMp4Path: vodRawMp4,
          ffmpegPath,
        }),
        remuxChunkListToMp4({
          sourceDir: folderPath,
          chunkFilenames: preLiveChunks,
          initFilePath: liveInitPath,
          outputMp4Path: preAnchorMp4,
          ffmpegPath,
        }),
        remuxChunkListToMp4({
          sourceDir: folderPath,
          chunkFilenames: postLiveChunks,
          initFilePath: liveInitPath,
          outputMp4Path: postAnchorMp4,
          ffmpegPath,
        }),
      ]);

      const [vodProbe, preProbe, postProbe] = await Promise.all([
        probeStreamCodecAndKeyframes(vodRawMp4, tdPath),
        probeStreamCodecAndKeyframes(preAnchorMp4, tdPath),
        probeStreamCodecAndKeyframes(postAnchorMp4, tdPath),
      ]);

      if (!vodProbe || !preProbe || !postProbe) {
        failWithFallback("ffprobe could not extract keyframes from live anchor or VOD patch");
        return;
      }

      const preParity = checkCodecParity(preProbe.profile, vodProbe.profile);
      if (!preParity.compatible) {
        failWithFallback(`Pre-gap codec mismatch: ${preParity.reason}`);
        return;
      }
      const postParity = checkCodecParity(postProbe.profile, vodProbe.profile);
      if (!postParity.compatible) {
        failWithFallback(`Post-gap codec mismatch (encoder restarted mid-gap): ${postParity.reason}`);
        return;
      }

      const preNeedle = preProbe.keyframes.slice(-3).map((k) => k.pktSize);
      const postNeedle = postProbe.keyframes.slice(0, 3).map((k) => k.pktSize);

      let preMatchStart = findKeyframeSequenceMatch(vodProbe.keyframes, preNeedle, 0);
      let preMatchedLen = preNeedle.length;
      if (preMatchStart < 0 && preNeedle.length >= 3) {
        preMatchStart = findKeyframeSequenceMatch(vodProbe.keyframes, preNeedle.slice(-2), 0);
        preMatchedLen = 2;
      }
      if (preMatchStart < 0 && preNeedle.length >= 2) {
        preMatchStart = findKeyframeSequenceMatch(vodProbe.keyframes, preNeedle.slice(-1), 0);
        preMatchedLen = 1;
      }

      if (preMatchStart < 0) {
        failWithFallback(`Could not match pre-gap keyframe fingerprint [${preNeedle.join(",")}] in VOD patch`);
        return;
      }
      const preLastIdx = preMatchStart + preMatchedLen - 1;

      let postMatchStart = findKeyframeSequenceMatch(vodProbe.keyframes, postNeedle, preLastIdx + 1);
      if (postMatchStart < 0 && postNeedle.length >= 3) {
        postMatchStart = findKeyframeSequenceMatch(
          vodProbe.keyframes,
          postNeedle.slice(0, 2),
          preLastIdx + 1
        );
      }
      if (postMatchStart < 0 && postNeedle.length >= 2) {
        postMatchStart = findKeyframeSequenceMatch(
          vodProbe.keyframes,
          postNeedle.slice(0, 1),
          preLastIdx + 1
        );
      }

      if (postMatchStart < 0) {
        failWithFallback(
          `Could not match post-gap keyframe fingerprint [${postNeedle.join(",")}] after pre-gap match in VOD patch`
        );
        return;
      }

      const bridgeFirstKfIdx = preLastIdx + 1;
      const bridgeLastKfIdx = postMatchStart - 1;

      if (bridgeFirstKfIdx > bridgeLastKfIdx) {
        // Zero missing GOPs between pre-gap and post-gap (e.g., sequence jump with no video loss)
        patch.status = "ready";
        patch.bridgeDurationSec = 0;
        patch.completedAtMs = Date.now();
        scheduleStateSave();
        emitSessionsDelta(true);
        addLog(
          `[Seamless Bridge] Verified seq ${preGapSeq}→${postGapSeq} on @${channelLogin}: bordering keyframes are already contiguous (0 missing GOPs).`
        );
        return;
      }

      const startPts = vodProbe.keyframes[bridgeFirstKfIdx].ptsTime;
      const endPts = vodProbe.keyframes[postMatchStart].ptsTime;
      const expectedGopCount = bridgeLastKfIdx - bridgeFirstKfIdx + 1;
      const expectedFirstPkt = vodProbe.keyframes[bridgeFirstKfIdx].pktSize;
      const expectedLastPkt = vodProbe.keyframes[bridgeLastKfIdx].pktSize;

      const bridgeFilename = `gap_bridge_${preGapSeq}_${postGapSeq}.mp4`;
      const bridgePath = path.join(folderPath, bridgeFilename);

      await losslessTrimMp4OnKeyframes(ffmpegPath, vodRawMp4, bridgePath, startPts, endPts);

      // 4. Post-trim byte-exact verification: confirm first and last keyframe pkt_size & GOP count
      const verifyProbe = await probeStreamCodecAndKeyframes(bridgePath, tdPath);
      const probedDur = await getVideoDurationSeconds(bridgePath, tdPath);
      const verifiedFirstOk =
        verifyProbe &&
        verifyProbe.keyframes.length > 0 &&
        verifyProbe.keyframes[0].pktSize === expectedFirstPkt;
      const verifiedLastOk =
        verifyProbe &&
        verifyProbe.keyframes.length > 0 &&
        verifyProbe.keyframes[verifyProbe.keyframes.length - 1].pktSize === expectedLastPkt;
      const verifiedCountOk =
        verifyProbe && verifyProbe.keyframes.length === expectedGopCount;

      if (!verifiedFirstOk || !verifiedLastOk || !verifiedCountOk || probedDur <= 0.2) {
        try {
          if (fs.existsSync(bridgePath)) await fs.promises.unlink(bridgePath);
        } catch {}
        failWithFallback(
          `Post-trim verification mismatch (expected ${expectedGopCount} GOPs [${expectedFirstPkt}..${expectedLastPkt}], got ${
            verifyProbe?.keyframes.length ?? 0
          } GOPs [${verifyProbe?.keyframes[0]?.pktSize ?? "?"}..${
            verifyProbe?.keyframes[verifyProbe.keyframes.length - 1]?.pktSize ?? "?"
          }])`
        );
        return;
      }

      patch.status = "ready";
      patch.bridgeMp4Filename = bridgeFilename;
      patch.bridgeDurationSec = parseFloat(probedDur.toFixed(3));
      patch.completedAtMs = Date.now();
      patch.failureReason = undefined;

      // Remove any fallback gapAdjustment for this exact postGapSeq now that the video gap is physically healed
      const currentSess = state.activeDownloadSessions[channelLogin];
      if (currentSess?.gapAdjustments) {
        currentSess.gapAdjustments = currentSess.gapAdjustments.filter(
          (g) => g.atChunk !== postGapSeq
        );
      }

      scheduleStateSave();
      emitSessionsDelta(true);
      addLog(
        `[Seamless Bridge] Healed gap seq ${preGapSeq}→${postGapSeq} on @${channelLogin} losslessly! Cached ${bridgeFilename} (${probedDur.toFixed(
          2
        )}s, ${expectedGopCount} verified GOPs, zero re-encoding).`
      );
    } catch (err: any) {
      failWithFallback(err?.message || String(err), entry.aborted);
    } finally {
      activeGapPatchRegistry.delete(patchId);
      try {
        if (fs.existsSync(tmpDir)) {
          await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
      } catch {}
    }
  };

  entry.promise = runWorker();
  activeGapPatchRegistry.set(patchId, entry);
  return patch;
}

/**
 * Attempts to seamlessly fingerprint and attach a late-join VOD backfill MP4 onto the active live game
 * (and on multi-game Full VODs, cleanly exports prior completed chapters as standalone game files).
 * Returns `{ matched: false }` if codec or keyframe parity cannot be verified, allowing safe standalone fallback.
 */
export async function tryCreateSeamlessLateJoinBridge(
  params: LateJoinBridgeParams
): Promise<LateJoinBridgeResult> {
  const {
    channelLogin,
    folderPath,
    rawVodMp4Path,
    vodMode,
    actualVodStartOffsetSec,
    chapters,
    chatFilePath,
    standaloneVodChatPath,
  } = params;

  const session = state.activeDownloadSessions[channelLogin];
  if (!session || session.isStopped || !fs.existsSync(rawVodMp4Path)) {
    return { matched: false, reason: "Session not active or VOD file missing" };
  }
  if (!session.games || session.games.length === 0) {
    return { matched: false, reason: "No active session games array" };
  }

  const firstLiveSeq = session.firstSeqNum ?? 0;
  // Wait briefly (up to 15s) if first 3 live chunks haven't all landed on disk yet
  for (let i = 0; i < 5; i++) {
    if (collectLiveChunksNearSeq(folderPath, firstLiveSeq, "after_inclusive", 3).length >= 2) {
      break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }

  const liveHeadChunks = collectLiveChunksNearSeq(folderPath, firstLiveSeq, "after_inclusive", 3);
  if (liveHeadChunks.length === 0) {
    return { matched: false, reason: "Initial live chunks not found on disk for fingerprinting" };
  }

  const tmpDir = path.join(folderPath, `.latejoin_tmp_${Date.now()}`);
  try {
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const tdPath = resolveTdPath(state.config.tdPath);
    const ffmpegPath = await ensureFfmpeg(tdPath);

    const liveIsFmp4 =
      (isSessionHevcOrFmp4FromManifest(folderPath, false) ?? Boolean(session.isFmp4)) ||
      detectSessionContainerFromManifest(folderPath, false) === "fmp4";
    const liveInitPath =
      liveIsFmp4 && fs.existsSync(path.join(folderPath, "init.mp4"))
        ? path.join(folderPath, "init.mp4")
        : null;

    const liveAnchorMp4 = path.join(tmpDir, "live_head_anchor.mp4");
    await remuxChunkListToMp4({
      sourceDir: folderPath,
      chunkFilenames: liveHeadChunks,
      initFilePath: liveInitPath,
      outputMp4Path: liveAnchorMp4,
      ffmpegPath,
    });

    const [vodProbe, liveProbe] = await Promise.all([
      probeStreamCodecAndKeyframes(rawVodMp4Path, tdPath),
      probeStreamCodecAndKeyframes(liveAnchorMp4, tdPath),
    ]);

    if (!vodProbe || !liveProbe || vodProbe.keyframes.length < 2 || liveProbe.keyframes.length === 0) {
      return { matched: false, reason: "Unable to probe keyframes for late-join fingerprinting" };
    }

    const parity = checkCodecParity(liveProbe.profile, vodProbe.profile);
    if (!parity.compatible) {
      return { matched: false, reason: `Codec parity check failed: ${parity.reason}` };
    }

    const liveNeedle = liveProbe.keyframes.slice(0, 3).map((k) => k.pktSize);
    let matchIdx = findKeyframeSequenceMatch(vodProbe.keyframes, liveNeedle, 0);
    if (matchIdx < 0 && liveNeedle.length >= 3) {
      matchIdx = findKeyframeSequenceMatch(vodProbe.keyframes, liveNeedle.slice(0, 2), 0);
    }
    if (matchIdx < 0 && liveNeedle.length >= 2) {
      matchIdx = findKeyframeSequenceMatch(vodProbe.keyframes, liveNeedle.slice(0, 1), 0);
    }

    if (matchIdx <= 0) {
      return {
        matched: false,
        reason:
          matchIdx === 0
            ? "Live recording already starts at or before VOD backfill start"
            : `Could not match initial live keyframes [${liveNeedle.join(",")}] inside VOD backfill`,
      };
    }

    const joinCutPtsSec = vodProbe.keyframes[matchIdx].ptsTime;
    const expectedLastBridgePkt = vodProbe.keyframes[matchIdx - 1].pktSize;
    const bufferMins = state.config.gameSwitchBufferMins ?? 5;
    const bufferSec = bufferMins * 60;
    const dateMatch = folderPath.match(/_(\d{4}-\d{2}-\d{2})_/);
    const dateStr = dateMatch ? dateMatch[1] : formatLocalDateYYYYMMDD();

    const priorChapterChatFiles: string[] = [];
    const priorChapterMp4Files: string[] = [];

    // Multi-game Full VOD: slice prior completed chapters into clean standalone game files first,
    // then attach ONLY the current active game's opening onto session.games[0].
    let currentGameStartTrimPts = 0;
    let currentGameSourceStartOffsetSec = actualVodStartOffsetSec;
    let coversBroadcastStart = vodMode === "full" && actualVodStartOffsetSec < 3;

    const validChapters =
      vodMode === "full" && Array.isArray(chapters) && chapters.length > 1
        ? chapters
        : [];

    if (validChapters.length > 1) {
      const avgChunkDur = getAverageSegmentDuration(folderPath, 2.0);
      const isLiveHevc =
        isSessionHevcOrFmp4FromManifest(folderPath, false) ?? Boolean(session.isFmp4);

      const findNearestKfAtOrBefore = (targetSec: number): KeyframeInfo => {
        let best = vodProbe.keyframes[0];
        for (const kf of vodProbe.keyframes) {
          if (kf.ptsTime <= targetSec + 0.1) best = kf;
          else break;
        }
        return best;
      };
      const findNearestKfAtOrAfter = (targetSec: number): KeyframeInfo | undefined => {
        for (const kf of vodProbe.keyframes) {
          if (kf.ptsTime >= targetSec - 0.1) return kf;
        }
        return undefined;
      };

      // Export chapters 0 .. N-2 as standalone prior game files
      for (let cIdx = 0; cIdx < validChapters.length - 1; cIdx++) {
        const ch = validChapters[cIdx];
        const nextCh = validChapters[cIdx + 1];
        const chGameName = String(ch.gameName || ch.description || `Game ${cIdx + 1}`).trim();
        const chStartRawSec = Math.max(0, Math.floor(Number(ch.positionMilliseconds || 0) / 1000));
        const nextStartRawSec = Math.max(
          chStartRawSec + 1,
          Math.floor(Number(nextCh.positionMilliseconds || 0) / 1000)
        );
        const bufferedStartSec = cIdx === 0 ? 0 : Math.max(0, chStartRawSec - bufferSec);
        const bufferedEndSec = Math.min(joinCutPtsSec, nextStartRawSec + bufferSec);
        if (bufferedEndSec <= bufferedStartSec + 1) continue;

        const startKf = findNearestKfAtOrBefore(bufferedStartSec);
        const endKf = findNearestKfAtOrAfter(bufferedEndSec);
        const cleanSlug = chGameName.replace(/[^a-z0-9]/gi, "_").toLowerCase();
        const outBase = `vod_${cIdx + 1}_${cleanSlug}_${dateStr}`;
        const outMp4Path = path.join(folderPath, `${outBase}.mp4`);

        await losslessTrimMp4OnKeyframes(
          ffmpegPath,
          rawVodMp4Path,
          outMp4Path,
          startKf.ptsTime,
          endKf?.ptsTime
        );
        const chDur = await getVideoDurationSeconds(outMp4Path, tdPath);
        if (chDur > 1) {
          priorChapterMp4Files.push(`${outBase}.mp4`);
          if (
            session.captureMode !== "video_only" &&
            chatFilePath &&
            hasChatSource(chatFilePath)
          ) {
            const outJsonPath = path.join(folderPath, `${outBase}.json`);
            const chStartOffset = actualVodStartOffsetSec + startKf.ptsTime;
            const sliceRes = await compileChatSlice({
              sourceChatFilePath: chatFilePath,
              outputFilePath: outJsonPath,
              channelLogin,
              folderPath,
              session,
              startOffsetSec: chStartOffset,
              endOffsetSec: chStartOffset + chDur,
              durationSec: chDur,
              gameName: chGameName,
              gapAdjustments: [],
              baseOffsetSec: 0,
              baseSeq: 0,
              avgChunkDur,
              includePreStreamSeed: cIdx === 0,
              seedPriorSliceMessages: state.config.preStreamChatEnabled ?? true,
              maxPreStreamMessages: state.config.preStreamChatMaxMessages ?? 45,
              trailingSyncPadSec: getNegativeSyncTailPadSec(isLiveHevc),
            });
            if (sliceRes) {
              priorChapterChatFiles.push(`${outBase}.json`);
            }
          }
          addLog(
            `[Seamless Late-Join] Exported prior completed chapter "${chGameName}" -> ${outBase}.mp4 (${chDur.toFixed(
              1
            )}s).`
          );
        }
      }

      // Trim only the current active chapter's opening to prepend onto live recording
      const lastCh = validChapters[validChapters.length - 1];
      const lastChRawSec = Math.max(0, Math.floor(Number(lastCh.positionMilliseconds || 0) / 1000));
      const currBufferedStartSec = Math.max(0, lastChRawSec - bufferSec);
      const currStartKf = findNearestKfAtOrBefore(currBufferedStartSec);
      currentGameStartTrimPts = currStartKf.ptsTime;
      currentGameSourceStartOffsetSec = actualVodStartOffsetSec + currStartKf.ptsTime;
      coversBroadcastStart = currentGameSourceStartOffsetSec < 3;
    }

    if (joinCutPtsSec <= currentGameStartTrimPts + 0.5) {
      return {
        matched: false,
        reason: "Current chapter already starts at or after live join keyframe",
      };
    }

    const bridgeFilename = `latejoin_bridge_${vodMode}_${Date.now()}.mp4`;
    const bridgePath = path.join(folderPath, bridgeFilename);
    await losslessTrimMp4OnKeyframes(
      ffmpegPath,
      rawVodMp4Path,
      bridgePath,
      currentGameStartTrimPts,
      joinCutPtsSec
    );

    const verifyProbe = await probeStreamCodecAndKeyframes(bridgePath, tdPath);
    const bridgeDur = await getVideoDurationSeconds(bridgePath, tdPath);
    const lastBridgeKf = verifyProbe?.keyframes[verifyProbe.keyframes.length - 1];
    if (!verifyProbe || !lastBridgeKf || lastBridgeKf.pktSize !== expectedLastBridgePkt || bridgeDur <= 0.5) {
      try {
        if (fs.existsSync(bridgePath)) await fs.promises.unlink(bridgePath);
      } catch {}
      return {
        matched: false,
        reason: `Late-join bridge verification failed (expected last KF ${expectedLastBridgePkt}, got ${
          lastBridgeKf?.pktSize ?? "none"
        })`,
      };
    }

    const bridge: LateJoinVodBridge = {
      mp4Filename: bridgeFilename,
      vodMode,
      sourceStartOffsetSec: parseFloat(currentGameSourceStartOffsetSec.toFixed(3)),
      firstLiveSeqMatched: firstLiveSeq,
      bridgeDurationSec: parseFloat(bridgeDur.toFixed(3)),
      coversBroadcastStart,
      createdAtMs: Date.now(),
    };

    session.games[0].lateJoinBridge = bridge;
    scheduleStateSave();
    emitSessionsDelta(true);

    // Clean up raw full VOD file and standalone backfill chat JSON now that the seamless bridge is verified
    try {
      if (fs.existsSync(rawVodMp4Path)) await fs.promises.unlink(rawVodMp4Path);
    } catch {}
    if (standaloneVodChatPath && fs.existsSync(standaloneVodChatPath)) {
      try {
        await fs.promises.unlink(standaloneVodChatPath);
      } catch {}
    }

    addLog(
      `[Seamless Late-Join] Attached lossless VOD head ${bridgeFilename} (${bridgeDur.toFixed(
        2
      )}s, offset ${bridge.sourceStartOffsetSec.toFixed(1)}s -> live seq ${firstLiveSeq}) onto "${
        session.games[0].gameName
      }" for @${channelLogin}.`
    );

    return {
      matched: true,
      bridge,
      priorChapterChatFiles,
      priorChapterMp4Files,
    };
  } catch (err: any) {
    return { matched: false, reason: err?.message || String(err) };
  } finally {
    try {
      if (fs.existsSync(tmpDir)) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    } catch {}
  }
}
