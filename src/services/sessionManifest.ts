import fs from "fs";
import path from "path";

export const SESSION_MANIFEST_FILENAME = "session_manifest.json";
export const SEGMENT_TIMELINE_FILENAME = "segments.jsonl";

export interface MediaTrackManifest {
  container: "fmp4" | "ts";
  codec?: string | null;
  width?: number;
  height?: number;
  fps?: number;
  initFilename?: string | null;
  avgSegmentDurationSec?: number;
  vodId?: string;
  updatedAtMs: number;
}

export interface SessionManifest {
  schemaVersion: 1;
  channelLogin: string;
  twitchId: number;
  streamId: string;
  title: string;
  streamCreatedAtMs: number;
  videoStartTimeMs: number;
  initialJoinOffsetSec: number;
  firstSeqNum?: number;
  captureMode: "both" | "video_only" | "chat_only";
  liveTrack?: MediaTrackManifest | null;
  vodTrack?: MediaTrackManifest | null;
  createdAt: string;
  updatedAt: string;
}

export interface SegmentTimelineEntry {
  seq: number;
  dur: number;
  ts: number;
  /** Authoritative Twitch #EXT-X-PROGRAM-DATE-TIME UTC epoch ms for exact start of chunk */
  pdt?: number;
  disc?: boolean;
}

export interface SliceDriftMapper {
  mode: "pdt_piecewise" | "ts_linear";
  /** Maps a slice-relative wall-clock offset (seconds from slice start) to exact video PTS seconds */
  mapWallRelToPts: (wallRelSec: number) => number;
  /** Total wall-clock duration covered by the stitched chunks (excluding multi-minute outage gaps) */
  wallClockDurationSec: number;
  /** Probed container PTS duration (seconds) */
  probedDurationSec: number;
  /** Signed total drift = wallClockDurationSec - probedDurationSec (positive => chat drifted behind video) */
  totalDriftSec: number;
  /** Effective drift rate in PPM */
  ppm: number;
  /** Maximum absolute timestamp adjustment across the slice (seconds) */
  maxAbsCorrectionSec: number;
}

// Per-folder cached timeline map: resolvedFolderPath -> Map<seqNum, durationSec>
const timelineCache = new Map<string, Map<number, number>>();
// Per-folder cached full timeline entries: resolvedFolderPath -> Map<seqNum, SegmentTimelineEntry>
const timelineEntriesCache = new Map<string, Map<number, SegmentTimelineEntry>>();
// Per-folder cached manifest: resolvedFolderPath -> SessionManifest
const manifestCache = new Map<string, SessionManifest>();
// Serialized write chain per folder to avoid concurrent rename races on Windows
const manifestWriteLocks = new Map<string, Promise<void>>();

export function getSessionManifestPath(folderPath: string): string {
  return path.join(folderPath, SESSION_MANIFEST_FILENAME);
}

export function getSegmentTimelinePath(folderPath: string): string {
  return path.join(folderPath, SEGMENT_TIMELINE_FILENAME);
}

export function readSessionManifestSync(folderPath?: string): SessionManifest | null {
  if (!folderPath) return null;
  const key = path.resolve(folderPath);
  const cached = manifestCache.get(key);
  if (cached) return cached;

  const manifestPath = getSessionManifestPath(folderPath);
  if (!fs.existsSync(manifestPath)) return null;

  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.schemaVersion === 1) {
      manifestCache.set(key, parsed as SessionManifest);
      return parsed as SessionManifest;
    }
  } catch (_) {}
  return null;
}

export async function updateSessionManifest(
  folderPath: string,
  patch: Partial<Omit<SessionManifest, "schemaVersion" | "createdAt" | "updatedAt">>
): Promise<SessionManifest | null> {
  if (!folderPath) return null;
  const key = path.resolve(folderPath);

  const runUpdate = async (): Promise<SessionManifest | null> => {
    try {
      if (!fs.existsSync(folderPath)) {
        await fs.promises.mkdir(folderPath, { recursive: true });
      }
      const existing = readSessionManifestSync(folderPath);
      const nowIso = new Date().toISOString();

      const merged: SessionManifest = {
        schemaVersion: 1,
        channelLogin: patch.channelLogin ?? existing?.channelLogin ?? "",
        twitchId:
          typeof patch.twitchId === "number" && Number.isFinite(patch.twitchId)
            ? Math.max(0, Math.trunc(patch.twitchId))
            : existing?.twitchId ?? 0,
        streamId: patch.streamId ?? existing?.streamId ?? "",
        title: patch.title ?? existing?.title ?? "",
        streamCreatedAtMs: patch.streamCreatedAtMs ?? existing?.streamCreatedAtMs ?? Date.now(),
        videoStartTimeMs: patch.videoStartTimeMs ?? existing?.videoStartTimeMs ?? Date.now(),
        initialJoinOffsetSec: patch.initialJoinOffsetSec ?? existing?.initialJoinOffsetSec ?? 0,
        firstSeqNum: patch.firstSeqNum !== undefined ? patch.firstSeqNum : existing?.firstSeqNum,
        captureMode: patch.captureMode ?? existing?.captureMode ?? "both",
        liveTrack:
          patch.liveTrack !== undefined
            ? patch.liveTrack
              ? { ...(existing?.liveTrack || {}), ...patch.liveTrack }
              : null
            : existing?.liveTrack ?? null,
        vodTrack:
          patch.vodTrack !== undefined
            ? patch.vodTrack
              ? { ...(existing?.vodTrack || {}), ...patch.vodTrack }
              : null
            : existing?.vodTrack ?? null,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      manifestCache.set(key, merged);

      const targetPath = getSessionManifestPath(folderPath);
      const tempPath = `${targetPath}.tmp_${process.pid}_${Date.now()}`;
      await fs.promises.writeFile(tempPath, JSON.stringify(merged, null, 2), "utf8");
      await fs.promises.rename(tempPath, targetPath).catch(async () => {
        await fs.promises.writeFile(targetPath, JSON.stringify(merged, null, 2), "utf8");
        await fs.promises.unlink(tempPath).catch(() => {});
      });
      return merged;
    } catch (_) {
      return null;
    }
  };

  const prevLock = manifestWriteLocks.get(key) || Promise.resolve();
  let resultManifest: SessionManifest | null = null;
  const nextLock = prevLock
    .catch(() => {})
    .then(async () => {
      resultManifest = await runUpdate();
    });
  manifestWriteLocks.set(key, nextLock);
  await nextLock;
  if (manifestWriteLocks.get(key) === nextLock) {
    manifestWriteLocks.delete(key);
  }
  return resultManifest;
}

/**
 * Authoritatively checks `session_manifest.json` for container format ('fmp4' | 'ts')
 * for either the Live track or the VOD backfill track. Returns null if unrecorded.
 */
export function detectSessionContainerFromManifest(
  folderPath?: string,
  isVod = false
): "fmp4" | "ts" | null {
  const manifest = readSessionManifestSync(folderPath);
  if (!manifest) return null;
  const track = isVod ? manifest.vodTrack : manifest.liveTrack;
  if (track?.container === "fmp4" || track?.container === "ts") {
    return track.container;
  }
  return null;
}

/**
 * Authoritatively checks `session_manifest.json` to determine whether a recording folder
 * (or specific VOD vs Live track) uses Enhanced Broadcasting CMAF/HEVC.
 * Returns null if no manifest track metadata is recorded yet.
 */
export function isSessionHevcOrFmp4FromManifest(
  folderPath?: string,
  isVodFile = false
): boolean | null {
  const manifest = readSessionManifestSync(folderPath);
  if (!manifest) return null;
  const track = isVodFile ? (manifest.vodTrack || manifest.liveTrack) : (manifest.liveTrack || manifest.vodTrack);
  if (!track) return null;
  if (track.codec) {
    const lower = track.codec.toLowerCase();
    if (lower.includes("hev1") || lower.includes("hvc1") || lower.includes("hevc") || lower.includes("av01")) {
      return true;
    }
    if (lower.includes("avc1") || lower.includes("avc3") || lower.includes("h264")) {
      return track.container === "fmp4";
    }
  }
  return track.container === "fmp4";
}

/**
 * Hydrates or retrieves the per-folder full SegmentTimelineEntry map from segments.jsonl.
 */
export function loadSegmentTimelineEntriesSync(
  folderPath?: string
): Map<number, SegmentTimelineEntry> {
  if (!folderPath) return new Map();
  const key = path.resolve(folderPath);
  const existing = timelineEntriesCache.get(key);
  if (existing) return existing;

  const entriesMap = new Map<number, SegmentTimelineEntry>();
  const durMap = new Map<number, number>();
  const timelinePath = getSegmentTimelinePath(folderPath);
  if (fs.existsSync(timelinePath)) {
    try {
      const content = fs.readFileSync(timelinePath, "utf8");
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed) as SegmentTimelineEntry;
          if (
            entry &&
            typeof entry.seq === "number" &&
            Number.isFinite(entry.seq) &&
            typeof entry.dur === "number" &&
            entry.dur > 0
          ) {
            entriesMap.set(entry.seq, entry);
            durMap.set(entry.seq, entry.dur);
          }
        } catch (_) {}
      }
    } catch (_) {}
  }

  timelineEntriesCache.set(key, entriesMap);
  timelineCache.set(key, durMap);
  return entriesMap;
}

/**
 * Hydrates or retrieves the per-folder Map<seqNum, durationSec> from segments.jsonl.
 */
export function loadSegmentTimelineMapSync(folderPath?: string): Map<number, number> {
  if (!folderPath) return new Map();
  const key = path.resolve(folderPath);
  const existing = timelineCache.get(key);
  if (existing) return existing;

  loadSegmentTimelineEntriesSync(folderPath);
  return timelineCache.get(key) || new Map();
}

/**
 * Appends a live HLS segment's exact #EXTINF duration and #EXT-X-PROGRAM-DATE-TIME (when present)
 * to the in-memory timeline index and persists it asynchronously to `segments.jsonl`.
 */
export function appendSegmentTimelineEntry(
  folderPath: string,
  seq: number,
  durationSec: number,
  discontinuity = false,
  programDateTimeMs?: number
): void {
  if (!folderPath || !Number.isFinite(seq)) return;
  const validDur = Number.isFinite(durationSec) && durationSec > 0 ? parseFloat(durationSec.toFixed(6)) : 2.0;
  const entriesMap = loadSegmentTimelineEntriesSync(folderPath);
  const map = loadSegmentTimelineMapSync(folderPath);
  if (map.has(seq)) return;

  const validPdt =
    typeof programDateTimeMs === "number" && Number.isFinite(programDateTimeMs) && programDateTimeMs > 1_000_000_000_000
      ? Math.round(programDateTimeMs)
      : undefined;

  const record: SegmentTimelineEntry = {
    seq,
    dur: validDur,
    ts: Date.now(),
    ...(validPdt !== undefined ? { pdt: validPdt } : {}),
    ...(discontinuity ? { disc: true } : {}),
  };

  map.set(seq, validDur);
  entriesMap.set(seq, record);

  const timelinePath = getSegmentTimelinePath(folderPath);
  fs.promises.appendFile(timelinePath, JSON.stringify(record) + "\n", "utf8").catch(() => {});
}

/**
 * Computes the true average segment duration recorded in `segments.jsonl` for a session folder,
 * falling back to `fallbackSec` (default 2.0s) when no segment durations are recorded.
 */
export function getAverageSegmentDuration(folderPath?: string, fallbackSec = 2.0): number {
  const map = loadSegmentTimelineMapSync(folderPath);
  if (map.size === 0) return fallbackSec;

  let sum = 0;
  let count = 0;
  for (const dur of map.values()) {
    if (dur > 0 && dur < 30) {
      sum += dur;
      count++;
    }
  }
  return count > 0 ? sum / count : fallbackSec;
}

/**
 * Computes the exact signed elapsed media duration in seconds between `fromSeq` and `toSeq`
 * using recorded `#EXTINF` durations from `segments.jsonl` (falling back to `fallbackAvgDur`
 * for any unindexed sequence numbers).
 * - If `toSeq > fromSeq`, returns positive seconds.
 * - If `toSeq < fromSeq`, returns negative seconds (e.g. leading buffer before a game switch).
 */
export function getSignedElapsedDurationBetweenChunks(
  folderPath: string | undefined,
  fromSeq: number,
  toSeq: number,
  fallbackAvgDur?: number
): number {
  if (fromSeq === toSeq) return 0;
  const map = loadSegmentTimelineMapSync(folderPath);
  const avgDur =
    fallbackAvgDur && Number.isFinite(fallbackAvgDur) && fallbackAvgDur > 0
      ? fallbackAvgDur
      : getAverageSegmentDuration(folderPath, 2.0);

  // Fast path if no segment index exists (e.g. historical folder or chat_only mode)
  if (map.size === 0) {
    return (toSeq - fromSeq) * avgDur;
  }

  const sign = toSeq > fromSeq ? 1 : -1;
  const low = Math.min(fromSeq, toSeq);
  const high = Math.max(fromSeq, toSeq);

  // Guard huge unindexed spans
  if (high - low > 200_000) {
    return (toSeq - fromSeq) * avgDur;
  }

  let totalSec = 0;
  for (let s = low; s < high; s++) {
    const dur = map.get(s);
    totalSec += dur !== undefined && dur > 0 ? dur : avgDur;
  }
  return sign * totalSec;
}

/**
 * Determines how many sequence chunks correspond to `targetDurationSec` walking either
 * backward or forward from `referenceSeq` using exact recorded `#EXTINF` durations.
 * Never assumes fixed 2.000s chunks when real segment durations are available.
 */
export function computeChunkCountForDuration(
  folderPath: string | undefined,
  referenceSeq: number,
  targetDurationSec: number,
  direction: "backward" | "forward" = "backward",
  fallbackAvgDur?: number
): number {
  if (targetDurationSec <= 0) return 0;
  const map = loadSegmentTimelineMapSync(folderPath);
  const avgDur =
    fallbackAvgDur && Number.isFinite(fallbackAvgDur) && fallbackAvgDur > 0
      ? fallbackAvgDur
      : getAverageSegmentDuration(folderPath, 2.0);

  if (map.size === 0) {
    return Math.max(0, Math.floor(targetDurationSec / avgDur));
  }

  let accumulated = 0;
  let chunks = 0;
  const maxSteps = Math.ceil((targetDurationSec / Math.max(0.25, avgDur)) * 3) + 60;

  while (accumulated < targetDurationSec && chunks < maxSteps) {
    const probeSeq = direction === "backward" ? referenceSeq - 1 - chunks : referenceSeq + chunks;
    if (probeSeq < 0) break;
    const segDur = map.get(probeSeq);
    const stepDur = segDur !== undefined && segDur > 0 ? segDur : avgDur;
    if (accumulated + stepDur > targetDurationSec && chunks > 0) {
      // Match Math.floor semantics if adding another chunk overshoots significantly
      if (targetDurationSec - accumulated < stepDur * 0.5) {
        break;
      }
    }
    accumulated += stepDur;
    chunks++;
  }

  return chunks;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Builds a zero-anchored wall-clock-to-video-PTS drift mapper for a stitched live video slice
 * using recorded `segments.jsonl` metadata:
 * 1. Preferred (`pdt_piecewise`): Uses Twitch's millisecond-exact `#EXT-X-PROGRAM-DATE-TIME` (`pdt`)
 *    alongside cumulative `#EXTINF` media PTS scaled to `probedDurationSec`. Automatically cancels
 *    both gradual broadcaster clock-crystal drift (20–100+ PPM) and mid-stream encoder micro-stutters
 *    while preserving zero shift at `t = 0` and never double-counting outage gaps handled by `gapAdjustments`.
 * 2. Fallback (`ts_linear`): For existing folders recorded before `pdt` was logged, compares the median
 *    local-clock offset of the first 25 vs. last 25 chunks (over >= 30 min slices) to compute linear drift.
 */
export function buildSliceDriftMapper(params: {
  folderPath?: string;
  chunkSeqs?: number[];
  probedDurationSec: number;
  fallbackAvgDur?: number;
  gapAdjustments?: { atChunk: number; missingDurationSec: number }[];
}): SliceDriftMapper | null {
  const { folderPath, chunkSeqs, probedDurationSec, fallbackAvgDur, gapAdjustments } = params;
  if (!folderPath || !Array.isArray(chunkSeqs) || chunkSeqs.length < 10) return null;
  if (!Number.isFinite(probedDurationSec) || probedDurationSec <= 10) return null;

  const entriesMap = loadSegmentTimelineEntriesSync(folderPath);
  if (entriesMap.size === 0) return null;

  const avgDur =
    fallbackAvgDur && Number.isFinite(fallbackAvgDur) && fallbackAvgDur > 0
      ? fallbackAvgDur
      : getAverageSegmentDuration(folderPath, 2.0);

  const n = chunkSeqs.length;
  const rawDurs: number[] = new Array(n);
  const entries: (SegmentTimelineEntry | undefined)[] = new Array(n);
  let cumRawDur = 0;
  let pdtCount = 0;

  for (let i = 0; i < n; i++) {
    const seq = chunkSeqs[i];
    const entry = entriesMap.get(seq);
    entries[i] = entry;
    const dur = entry && entry.dur > 0 && entry.dur < 30 ? entry.dur : avgDur;
    rawDurs[i] = dur;
    cumRawDur += dur;
    if (entry?.pdt && Number.isFinite(entry.pdt) && entry.pdt > 1_000_000_000_000) {
      pdtCount++;
    }
  }

  if (cumRawDur <= 0) return null;
  const ptsScale = probedDurationSec / cumRawDur;
  const startPts: number[] = new Array(n);
  let accRaw = 0;
  for (let i = 0; i < n; i++) {
    startPts[i] = accRaw * ptsScale;
    accRaw += rawDurs[i];
  }

  // 1. Preferred mode: Piecewise Twitch #EXT-X-PROGRAM-DATE-TIME (`pdt`) -> Video PTS mapping
  if (pdtCount >= 10 && pdtCount / n >= 0.8) {
    const anchors: { wallSec: number; ptsSec: number }[] = [{ wallSec: 0, ptsSec: 0 }];
    let cumWallSec = 0;
    let prevSeq = -1;
    let prevPdt = 0;
    let prevStartPts = 0;
    let hasPrev = false;

    for (let i = 0; i < n; i++) {
      const entry = entries[i];
      const pdt = entry?.pdt;
      if (!pdt || !Number.isFinite(pdt) || pdt <= 1_000_000_000_000) continue;

      const curPts = startPts[i];
      if (!hasPrev) {
        cumWallSec = curPts;
        if (curPts > 0) {
          anchors.push({ wallSec: cumWallSec, ptsSec: curPts });
        }
        prevSeq = chunkSeqs[i];
        prevPdt = pdt;
        prevStartPts = curPts;
        hasPrev = true;
        continue;
      }

      const seqStep = chunkSeqs[i] - prevSeq;
      const dPts = curPts - prevStartPts;
      const dWall = (pdt - prevPdt) / 1000;

      // Capture contiguous clock skew + encoder micro-stutters (up to +10s per adjacent step);
      // treat multi-chunk sequence gaps or wild NTP jumps as zero extra drift so gapAdjustments stays authoritative.
      if (seqStep === 1 && dPts > 0 && dWall >= dPts * 0.5 && dWall <= dPts + 10.0) {
        cumWallSec += dWall;
      } else {
        cumWallSec += Math.max(0, dPts);
      }

      const lastAnchor = anchors[anchors.length - 1];
      if (cumWallSec > lastAnchor.wallSec && curPts > lastAnchor.ptsSec) {
        anchors.push({ wallSec: cumWallSec, ptsSec: curPts });
      }

      prevSeq = chunkSeqs[i];
      prevPdt = pdt;
      prevStartPts = curPts;
    }

    // Close final anchor at exact probed end of the last chunk
    const lastAnchor = anchors[anchors.length - 1];
    const tailPts = Math.max(0, probedDurationSec - lastAnchor.ptsSec);
    const tailWall = rawDurs[n - 1] > 0 && lastAnchor.ptsSec === startPts[n - 1] ? rawDurs[n - 1] : tailPts;
    const totalWallSec = lastAnchor.wallSec + tailWall;
    if (totalWallSec > lastAnchor.wallSec && probedDurationSec > lastAnchor.ptsSec) {
      anchors.push({ wallSec: totalWallSec, ptsSec: probedDurationSec });
    }

    const totalDriftSec = totalWallSec - probedDurationSec;
    const maxAllowedDrift = Math.max(15, probedDurationSec * 0.015);
    let maxAbsCorrectionSec = 0;
    for (const a of anchors) {
      const diff = Math.abs(a.wallSec - a.ptsSec);
      if (diff > maxAbsCorrectionSec) maxAbsCorrectionSec = diff;
    }

    if (
      anchors.length >= 2 &&
      Math.abs(totalDriftSec) <= maxAllowedDrift &&
      maxAbsCorrectionSec >= 0.15
    ) {
      const ppm = (Math.abs(totalDriftSec) / probedDurationSec) * 1e6;
      const mapWallRelToPts = (wallRelSec: number): number => {
        if (!Number.isFinite(wallRelSec) || wallRelSec <= 0) return 0;
        if (wallRelSec >= totalWallSec) {
          const tailRate = totalWallSec > 0 ? probedDurationSec / totalWallSec : 1;
          return probedDurationSec + (wallRelSec - totalWallSec) * tailRate;
        }

        let lo = 0;
        let hi = anchors.length - 1;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (anchors[mid].wallSec <= wallRelSec) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        const a0 = anchors[lo];
        const a1 = anchors[hi];
        const span = a1.wallSec - a0.wallSec;
        if (span <= 0) return a0.ptsSec;
        const t = (wallRelSec - a0.wallSec) / span;
        return Math.max(0, Math.min(probedDurationSec, a0.ptsSec + t * (a1.ptsSec - a0.ptsSec)));
      };

      return {
        mode: "pdt_piecewise",
        mapWallRelToPts,
        wallClockDurationSec: totalWallSec,
        probedDurationSec,
        totalDriftSec,
        ppm,
        maxAbsCorrectionSec,
      };
    }

    // PDT data was present and verified drift is < 0.15s everywhere — no distortion needed
    return null;
  }

  // 2. Fallback mode: Median local-timestamp (`ts`) linear drift for legacy folders without `pdt`
  if (probedDurationSec < 1800) return null;
  const tsSamples: { idx: number; offsetMs: number }[] = [];
  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    if (entry?.ts && Number.isFinite(entry.ts) && entry.ts > 1_000_000_000_000) {
      tsSamples.push({ idx: i, offsetMs: entry.ts - startPts[i] * 1000 });
    }
  }
  if (tsSamples.length < 60) return null;

  const windowSize = Math.min(25, Math.floor(tsSamples.length / 4));
  const headOffsets = tsSamples.slice(0, windowSize).map((s) => s.offsetMs);
  const tailOffsets = tsSamples.slice(tsSamples.length - windowSize).map((s) => s.offsetMs);
  const startOffsetMs = computeMedian(headOffsets);
  const endOffsetMs = computeMedian(tailOffsets);

  let internalGapSec = 0;
  if (Array.isArray(gapAdjustments) && gapAdjustments.length > 0) {
    const minSeq = chunkSeqs[0];
    const maxSeq = chunkSeqs[n - 1];
    for (const g of gapAdjustments) {
      if (g.atChunk > minSeq && g.atChunk <= maxSeq && g.missingDurationSec > 0) {
        internalGapSec += g.missingDurationSec;
      }
    }
  }

  const totalDriftSec = (endOffsetMs - startOffsetMs) / 1000 - internalGapSec;
  const absDrift = Math.abs(totalDriftSec);
  const ppm = (absDrift / probedDurationSec) * 1e6;
  if (absDrift < 0.35 || absDrift > 120 || ppm < 15 || ppm > 1500) {
    return null;
  }

  const wallClockDurationSec = probedDurationSec + totalDriftSec;
  if (wallClockDurationSec <= 0) return null;
  const scale = probedDurationSec / wallClockDurationSec;

  return {
    mode: "ts_linear",
    mapWallRelToPts: (wallRelSec: number): number => {
      if (!Number.isFinite(wallRelSec) || wallRelSec <= 0) return 0;
      return Math.max(0, wallRelSec * scale);
    },
    wallClockDurationSec,
    probedDurationSec,
    totalDriftSec,
    ppm,
    maxAbsCorrectionSec: absDrift,
  };
}

/**
 * Estimates the broadcast's true wall-clock-vs-PTS drift rate from `segments.jsonl` for
 * render-time compensation on already-compiled pre-v6.2.8 chat JSON files.
 * Uses the longest contiguous chunk run (>= 30 minutes) so outage gaps never pollute the rate.
 */
export function estimateFolderRenderDriftFromSegments(
  folderPath: string | undefined,
  probedVideoDuration: number
): {
  mode: "pdt_linear" | "ts_linear";
  driftScale: number;
  ppm: number;
  estimatedDriftSec: number;
  measuredRunDurationSec: number;
} | null {
  if (!folderPath || !Number.isFinite(probedVideoDuration) || probedVideoDuration < 1800) {
    return null;
  }
  const entriesMap = loadSegmentTimelineEntriesSync(folderPath);
  if (entriesMap.size < 60) return null;

  const sorted = Array.from(entriesMap.values()).sort((a, b) => a.seq - b.seq);

  // Find longest contiguous sequence run (no missing seq numbers)
  let bestRun: SegmentTimelineEntry[] = [];
  let currentRun: SegmentTimelineEntry[] = [];
  for (const entry of sorted) {
    if (currentRun.length === 0 || entry.seq === currentRun[currentRun.length - 1].seq + 1) {
      currentRun.push(entry);
    } else {
      if (currentRun.length > bestRun.length) bestRun = currentRun;
      currentRun = [entry];
    }
  }
  if (currentRun.length > bestRun.length) bestRun = currentRun;
  if (bestRun.length < 60) return null;

  let runPtsSec = 0;
  const startPts: number[] = new Array(bestRun.length);
  for (let i = 0; i < bestRun.length; i++) {
    startPts[i] = runPtsSec;
    runPtsSec += bestRun[i].dur > 0 && bestRun[i].dur < 30 ? bestRun[i].dur : 2.0;
  }
  if (runPtsSec < 1800) return null;

  // Prefer PDT if present across the run
  const pdtItems = bestRun
    .map((e, i) => ({ i, pdt: e.pdt }))
    .filter((x): x is { i: number; pdt: number } => typeof x.pdt === "number" && x.pdt > 1_000_000_000_000);

  let signedRate = 0; // (wall - pts) / pts
  let mode: "pdt_linear" | "ts_linear" = "ts_linear";

  if (pdtItems.length >= 60 && pdtItems.length / bestRun.length >= 0.8) {
    const first = pdtItems[0];
    const last = pdtItems[pdtItems.length - 1];
    const spanPts = startPts[last.i] - startPts[first.i];
    const spanWall = (last.pdt - first.pdt) / 1000;
    if (spanPts >= 1800) {
      signedRate = (spanWall - spanPts) / spanPts;
      mode = "pdt_linear";
    }
  } else {
    const tsSamples = bestRun
      .map((e, i) => ({ offsetMs: e.ts - startPts[i] * 1000, ts: e.ts }))
      .filter((x) => Number.isFinite(x.ts) && x.ts > 1_000_000_000_000);
    if (tsSamples.length < 60) return null;
    const windowSize = Math.min(25, Math.floor(tsSamples.length / 4));
    const headMed = computeMedian(tsSamples.slice(0, windowSize).map((x) => x.offsetMs));
    const tailMed = computeMedian(tsSamples.slice(tsSamples.length - windowSize).map((x) => x.offsetMs));
    const effectivePtsSpan = startPts[tsSamples.length - 1] - startPts[0];
    if (effectivePtsSpan < 1800) return null;
    signedRate = (tailMed - headMed) / 1000 / effectivePtsSpan;
    mode = "ts_linear";
  }

  const ppm = Math.abs(signedRate) * 1e6;
  const estimatedDriftSec = signedRate * probedVideoDuration;
  if (ppm < 15 || ppm > 1000 || Math.abs(estimatedDriftSec) < 0.35 || Math.abs(estimatedDriftSec) > 120) {
    return null;
  }

  const driftScale = 1 / (1 + signedRate);
  return {
    mode,
    driftScale,
    ppm,
    estimatedDriftSec,
    measuredRunDurationSec: runPtsSec,
  };
}

export interface ResolvedChunkBroadcastOffset {
  offsetSec: number;
  source: "pdt_relative" | "pdt_absolute" | "extinf_sum";
  priorGapSec: number;
}

/**
 * Resolves the exact broadcast-relative start offset (in seconds) of `targetSeq`
 * for live chat slicing without introducing wall-clock (`Date.now()`) vs. HLS-edge
 * pipeline latency bias (e.g., ~7s on Enhanced Broadcasting HEVC).
 *
 * Priority:
 * 1. `pdt_relative`: `baseOffsetSec + (pdt(targetSeq) - pdt(baseSeq)) / 1000 - priorGapSec`
 *    Cancels both HEVC pipeline latency and multi-hour broadcaster clock-crystal drift
 *    while preserving 100% parity with Game 1's `0:00` sync calibration.
 * 2. `pdt_absolute`: `(pdt(targetSeq) - broadcastStartMs) / 1000 - priorGapSec`
 *    Used if `baseSeq` lacks a recorded `pdt` tag.
 * 3. `extinf_sum`: `baseOffsetSec + getSignedElapsedDurationBetweenChunks(baseSeq, targetSeq)`
 *    Fallback for legacy folders recorded prior to `#EXT-X-PROGRAM-DATE-TIME` indexing.
 */
export function resolveChunkBroadcastOffsetSec(params: {
  folderPath?: string;
  baseSeq: number;
  targetSeq: number;
  baseOffsetSec: number;
  broadcastStartMs?: number;
  fallbackAvgDur?: number;
  gapAdjustments?: { atChunk: number; missingDurationSec: number }[];
}): ResolvedChunkBroadcastOffset {
  const {
    folderPath,
    baseSeq,
    targetSeq,
    baseOffsetSec,
    broadcastStartMs,
    fallbackAvgDur,
    gapAdjustments,
  } = params;

  const safeBaseOffset = Number.isFinite(baseOffsetSec) && baseOffsetSec > 0 ? baseOffsetSec : 0;
  const avgDur =
    fallbackAvgDur && Number.isFinite(fallbackAvgDur) && fallbackAvgDur > 0
      ? fallbackAvgDur
      : getAverageSegmentDuration(folderPath, 2.0);

  let priorGapSec = 0;
  if (Array.isArray(gapAdjustments) && gapAdjustments.length > 0) {
    for (const g of gapAdjustments) {
      if (
        g &&
        Number.isFinite(g.missingDurationSec) &&
        g.missingDurationSec > 0 &&
        g.atChunk > baseSeq &&
        g.atChunk <= targetSeq
      ) {
        priorGapSec += g.missingDurationSec;
      }
    }
  }

  if (targetSeq === baseSeq) {
    return {
      offsetSec: parseFloat(safeBaseOffset.toFixed(3)),
      source: "pdt_relative",
      priorGapSec: 0,
    };
  }

  const entriesMap = loadSegmentTimelineEntriesSync(folderPath);
  const estimatePdtMs = (seq: number): number | null => {
    const direct = entriesMap.get(seq)?.pdt;
    if (typeof direct === "number" && Number.isFinite(direct) && direct > 1_000_000_000_000) {
      return direct;
    }
    if (entriesMap.size === 0) return null;
    // Search nearest adjacent indexed chunk within ±15 segments and extrapolate via exact #EXTINF
    for (let dist = 1; dist <= 15; dist++) {
      for (const candidateSeq of [seq - dist, seq + dist]) {
        const entry = entriesMap.get(candidateSeq);
        if (entry?.pdt && Number.isFinite(entry.pdt) && entry.pdt > 1_000_000_000_000) {
          const deltaSec = getSignedElapsedDurationBetweenChunks(folderPath, candidateSeq, seq, avgDur);
          return entry.pdt + deltaSec * 1000;
        }
      }
    }
    return null;
  };

  const targetPdtMs = estimatePdtMs(targetSeq);
  const basePdtMs = estimatePdtMs(baseSeq);
  const MAX_SANE_SPAN_SEC = 48 * 3600;

  // 1. Preferred: Relative PDT delta between initial broadcast chunk and slice start chunk
  if (targetPdtMs !== null && basePdtMs !== null) {
    const pdtDeltaSec = (targetPdtMs - basePdtMs) / 1000;
    if (
      Number.isFinite(pdtDeltaSec) &&
      pdtDeltaSec >= -60 &&
      pdtDeltaSec <= MAX_SANE_SPAN_SEC
    ) {
      const offsetSec = Math.max(0, safeBaseOffset + pdtDeltaSec - priorGapSec);
      return {
        offsetSec: parseFloat(offsetSec.toFixed(3)),
        source: "pdt_relative",
        priorGapSec,
      };
    }
  }

  // 2. Secondary: Target chunk PDT directly against broadcast creation epoch
  if (
    targetPdtMs !== null &&
    typeof broadcastStartMs === "number" &&
    Number.isFinite(broadcastStartMs) &&
    broadcastStartMs > 1_000_000_000_000
  ) {
    const absDeltaSec = (targetPdtMs - broadcastStartMs) / 1000;
    if (
      Number.isFinite(absDeltaSec) &&
      absDeltaSec >= 0 &&
      absDeltaSec <= MAX_SANE_SPAN_SEC
    ) {
      const offsetSec = Math.max(0, absDeltaSec - priorGapSec);
      return {
        offsetSec: parseFloat(offsetSec.toFixed(3)),
        source: "pdt_absolute",
        priorGapSec,
      };
    }
  }

  // 3. Fallback: Exact cumulative #EXTINF duration sum between baseSeq and targetSeq
  const extinfDeltaSec = getSignedElapsedDurationBetweenChunks(folderPath, baseSeq, targetSeq, avgDur);
  const offsetSec = Math.max(0, safeBaseOffset + Math.max(0, extinfDeltaSec));
  return {
    offsetSec: parseFloat(offsetSec.toFixed(3)),
    source: "extinf_sum",
    priorGapSec,
  };
}

export function clearSessionManifestMemoryCache(folderPath?: string): void {
  if (!folderPath) return;
  const key = path.resolve(folderPath);
  timelineCache.delete(key);
  timelineEntriesCache.delete(key);
  manifestCache.delete(key);
}
