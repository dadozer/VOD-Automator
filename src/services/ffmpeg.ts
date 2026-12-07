import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { addLog, PROJECT_ROOT, resolveTdPath } from "./state";
import type {
  CompositorEncoder,
  CompositorEncoderOption,
  CompositorEncoderProbeResult,
  CompositorMediaMetadata,
} from "../types";

/**
 * Formats an executable + argument list into a copy-pasteable command string for troubleshooting logs.
 */
export function formatCommandForLog(executable: string, args: string[]): string {
  const quoteArg = (arg: string): string => {
    if (!arg) return '""';
    if (/[\s"&|<>^;()[\]$`']/.test(arg)) {
      return `"${arg.replace(/"/g, '\\"')}"`;
    }
    return arg;
  };
  return [quoteArg(executable), ...args.map(quoteArg)].join(" ");
}

export async function ensureFfmpeg(tdPathInput: string, updateTaskCb?: (msg: string) => void): Promise<string> {
  // Check if FFmpeg is placed in project root or project TwitchDownloader folder
  const localRootFfmpeg = path.join(PROJECT_ROOT, process.platform === 'win32' ? "ffmpeg.exe" : "ffmpeg");
  if (fs.existsSync(localRootFfmpeg)) return localRootFfmpeg;
  const localTdFfmpeg = path.join(PROJECT_ROOT, "TwitchDownloader", process.platform === 'win32' ? "ffmpeg.exe" : "ffmpeg");
  if (fs.existsSync(localTdFfmpeg)) return localTdFfmpeg;

  const tdPath = resolveTdPath(tdPathInput);
  const tdDir = path.dirname(tdPath);
  const ffmpegPath = path.join(tdDir, process.platform === 'win32' ? "ffmpeg.exe" : "ffmpeg");

  if (!fs.existsSync(ffmpegPath)) {
    addLog(`FFmpeg not found in ${tdDir}. Downloading it automatically...`);
    if (updateTaskCb) {
      updateTaskCb("Downloading FFmpeg...");
    }
    
    try {
      await new Promise<void>((resolve, reject) => {
        const dl = spawn(tdPath, ["ffmpeg", "-d"], { cwd: tdDir });
        const timer = setTimeout(() => {
          try { dl.kill('SIGTERM'); } catch (e) {}
          reject(new Error("FFmpeg download timed out after 3 minutes"));
        }, 180000);
        
        let errLog = '';
        dl.stdout?.on('data', () => {});
        dl.stderr?.on('data', (d) => { errLog += d.toString(); });
        
        dl.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`Exit code ${code}. ${errLog}`));
        });
        dl.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      addLog(`Successfully downloaded FFmpeg.`);
    } catch (e: any) {
      addLog(`Failed to download FFmpeg automatically: ${e.message}`);
    }
  }

  return fs.existsSync(ffmpegPath) ? ffmpegPath : 'ffmpeg';
}

/**
 * Accurately probes media container duration in seconds.
 * Attempts ffprobe first, falling back to parsing ffmpeg -i stderr duration.
 */
export async function getVideoDurationSeconds(filePath: string, tdPath?: string): Promise<number> {
  if (!fs.existsSync(filePath)) return 0;

  const fallbackTdPath = resolveTdPath(tdPath);
  const tdDir = path.dirname(fallbackTdPath);
  const ffprobeName = process.platform === 'win32' ? "ffprobe.exe" : "ffprobe";
  const ffprobePath = path.join(tdDir, ffprobeName);
  const ffmpegName = process.platform === 'win32' ? "ffmpeg.exe" : "ffmpeg";
  const ffmpegPath = path.join(tdDir, ffmpegName);

  // 1. Try ffprobe if available in project root, TwitchDownloader directory or PATH
  const probeCandidates = [
    path.join(PROJECT_ROOT, ffprobeName),
    path.join(PROJECT_ROOT, "TwitchDownloader", ffprobeName),
    ffprobePath,
    'ffprobe'
  ];
  for (const candidate of probeCandidates) {
    if (candidate === 'ffprobe' || fs.existsSync(candidate)) {
      try {
        const dur = await new Promise<number>((resolve, reject) => {
          const probeArgs = [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            filePath
          ];
          addLog(`[FFmpeg Probe] ${formatCommandForLog(candidate, probeArgs)}`, "debug");
          const proc = spawn(candidate, probeArgs);
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (e) {}
            reject(new Error("ffprobe probe timed out"));
          }, 15000);
          let stdout = '';
          proc.stdout?.on('data', d => { stdout += d.toString(); });
          proc.on('close', code => {
            clearTimeout(timer);
            const val = parseFloat(stdout.trim());
            if (code === 0 && !isNaN(val) && val > 0) resolve(val);
            else reject(new Error(`Exit code ${code}`));
          });
          proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        if (dur > 0) return dur;
      } catch (_) {}
    }
  }

  // 2. Fallback: Parse Duration: HH:MM:SS.xx from ffmpeg -i
  const ffmpegCandidates = [ffmpegPath, 'ffmpeg'];
  for (const candidate of ffmpegCandidates) {
    if (candidate === 'ffmpeg' || fs.existsSync(candidate)) {
      try {
        const dur = await new Promise<number>((resolve, reject) => {
          const probeArgs = ['-nostats', '-i', filePath];
          addLog(`[FFmpeg Probe] ${formatCommandForLog(candidate, probeArgs)}`, "debug");
          const proc = spawn(candidate, probeArgs);
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (e) {}
            reject(new Error("ffmpeg -i probe timed out"));
          }, 15000);
          let stderr = '';
          proc.stderr?.on('data', d => { stderr += d.toString(); });
          proc.on('close', () => {
            clearTimeout(timer);
            const match = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
            if (match) {
              const hours = parseFloat(match[1]);
              const minutes = parseFloat(match[2]);
              const seconds = parseFloat(match[3]);
              const totalSec = hours * 3600 + minutes * 60 + seconds;
              if (totalSec > 0) {
                resolve(totalSec);
                return;
              }
            }
            reject(new Error("Could not parse duration"));
          });
          proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        if (dur > 0) return dur;
      } catch (_) {}
    }
  }

  return 0;
}

/**
 * Probes the video stream codec of a file using ffprobe or ffmpeg.
 * Returns true if HEVC / H.265 (indicative of 1440p / Enhanced Broadcasting), false otherwise.
 */
export async function checkVideoIsHevc(filePath: string, tdPath?: string): Promise<boolean> {
  if (!fs.existsSync(filePath)) return false;

  const fallbackTdPath = resolveTdPath(tdPath);
  const tdDir = path.dirname(fallbackTdPath);
  const ffprobeName = process.platform === 'win32' ? "ffprobe.exe" : "ffprobe";
  const ffprobePath = path.join(tdDir, ffprobeName);

  // 1. Try ffprobe codec query
  const probeCandidates = [
    path.join(PROJECT_ROOT, ffprobeName),
    path.join(PROJECT_ROOT, "TwitchDownloader", ffprobeName),
    ffprobePath,
    'ffprobe'
  ];

  for (const candidate of probeCandidates) {
    if (candidate === 'ffprobe' || fs.existsSync(candidate)) {
      try {
        const codec = await new Promise<string>((resolve, reject) => {
          const probeArgs = [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_name',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            filePath
          ];
          addLog(`[FFmpeg Probe] ${formatCommandForLog(candidate, probeArgs)}`, "debug");
          const proc = spawn(candidate, probeArgs);
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (e) {}
            reject(new Error("ffprobe codec check timed out"));
          }, 10000);
          let stdout = '';
          proc.stdout?.on('data', d => { stdout += d.toString(); });
          proc.on('close', code => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout.trim().toLowerCase());
            else reject(new Error(`Exit code ${code}`));
          });
          proc.on('error', err => {
            clearTimeout(timer);
            reject(err);
          });
        });
        if (codec.includes('hevc') || codec.includes('h265')) return true;
        if (codec.includes('h264') || codec.includes('avc')) return false;
      } catch (_) {}
    }
  }

  // 2. Fallback: Parse video stream info from ffmpeg -i
  const ffmpegName = process.platform === 'win32' ? "ffmpeg.exe" : "ffmpeg";
  const ffmpegPath = path.join(tdDir, ffmpegName);
  const ffmpegCandidates = [
    path.join(PROJECT_ROOT, ffmpegName),
    path.join(PROJECT_ROOT, "TwitchDownloader", ffmpegName),
    ffmpegPath,
    'ffmpeg'
  ];

  for (const candidate of ffmpegCandidates) {
    if (candidate === 'ffmpeg' || fs.existsSync(candidate)) {
      try {
        const isHevc = await new Promise<boolean>((resolve, reject) => {
          const probeArgs = ['-nostats', '-i', filePath];
          addLog(`[FFmpeg Probe] ${formatCommandForLog(candidate, probeArgs)}`, "debug");
          const proc = spawn(candidate, probeArgs);
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch (e) {}
            reject(new Error("ffmpeg -i probe timed out"));
          }, 10000);
          let stderr = '';
          proc.stderr?.on('data', d => { stderr += d.toString(); });
          proc.on('close', () => {
            clearTimeout(timer);
            const lower = stderr.toLowerCase();
            if (lower.includes('video: hevc') || lower.includes('video: h265')) {
              resolve(true);
            } else if (lower.includes('video: h264')) {
              resolve(false);
            } else {
              reject(new Error("Could not determine codec from ffmpeg -i"));
            }
          });
          proc.on('error', err => {
            clearTimeout(timer);
            reject(err);
          });
        });
        return isHevc;
      } catch (_) {}
    }
  }

  return false;
}

function resolveFfprobeCandidates(tdPath?: string): string[] {
  const fallbackTdPath = resolveTdPath(tdPath);
  const tdDir = path.dirname(fallbackTdPath);
  const ffprobeName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
  return [
    path.join(PROJECT_ROOT, ffprobeName),
    path.join(PROJECT_ROOT, "TwitchDownloader", ffprobeName),
    path.join(tdDir, ffprobeName),
    "ffprobe",
  ];
}

function parseFrameRate(raw?: string): number {
  if (!raw || raw === "0/0") return 60;
  if (raw.includes("/")) {
    const [numStr, denStr] = raw.split("/");
    const num = parseFloat(numStr);
    const den = parseFloat(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const fps = num / den;
      if (fps > 1 && fps <= 240) return Math.round(fps * 1000) / 1000;
    }
  } else {
    const fps = parseFloat(raw);
    if (Number.isFinite(fps) && fps > 1 && fps <= 240) {
      return Math.round(fps * 1000) / 1000;
    }
  }
  return 60;
}

/**
 * Probes rich container & video/audio stream metadata (width, height, fps, duration, codecs, pix_fmt).
 */
export async function probeMediaInfo(
  filePath: string,
  tdPath?: string
): Promise<CompositorMediaMetadata> {
  let fileSizeBytes = 0;
  try {
    fileSizeBytes = (await fs.promises.stat(filePath)).size;
  } catch {}

  const probeCandidates = resolveFfprobeCandidates(tdPath);
  for (const candidate of probeCandidates) {
    if (candidate === "ffprobe" || fs.existsSync(candidate)) {
      try {
        const rawJson = await new Promise<string>((resolve, reject) => {
          const probeArgs = [
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            filePath,
          ];
          addLog(`[FFmpeg Probe] ${formatCommandForLog(candidate, probeArgs)}`, "debug");
          const proc = spawn(candidate, probeArgs);
          const timer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            reject(new Error("ffprobe timed out"));
          }, 15000);
          let stdout = "";
          proc.stdout?.on("data", (d) => { stdout += d.toString(); });
          proc.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0 && stdout.trim()) resolve(stdout);
            else reject(new Error(`ffprobe exit ${code}`));
          });
          proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        const parsed = JSON.parse(rawJson);
        const streams: any[] = Array.isArray(parsed?.streams) ? parsed.streams : [];
        const vStream = streams.find((s) => s.codec_type === "video") || {};
        const aStream = streams.find((s) => s.codec_type === "audio");
        const formatDur = parseFloat(parsed?.format?.duration || "0");
        const streamDur = parseFloat(vStream?.duration || "0");
        const durationSec = Number.isFinite(formatDur) && formatDur > 0
          ? formatDur
          : Number.isFinite(streamDur) && streamDur > 0
          ? streamDur
          : 0;

        const pixFmt = typeof vStream.pix_fmt === "string" ? vStream.pix_fmt : undefined;
        const alphaModeTag = String(vStream?.tags?.alpha_mode || "").trim();
        const videoCodec = String(vStream.codec_name || "unknown").toLowerCase();
        const hasAlphaHint =
          alphaModeTag === "1" ||
          Boolean(pixFmt && (pixFmt.includes("yuva") || pixFmt.includes("rgba") || pixFmt.includes("argb"))) ||
          (videoCodec === "vp9" && filePath.toLowerCase().endsWith(".webm"));

        return {
          width: Number(vStream.width) || 0,
          height: Number(vStream.height) || 0,
          fps: parseFrameRate(vStream.avg_frame_rate || vStream.r_frame_rate),
          durationSec,
          videoCodec,
          audioCodec: aStream?.codec_name ? String(aStream.codec_name).toLowerCase() : undefined,
          pixFmt,
          fileSizeBytes,
          hasAlphaHint,
        };
      } catch {}
    }
  }

  // Fallback via ffmpeg -i stderr parsing
  const ffmpegPath = await ensureFfmpeg(tdPath || "");
  try {
    const stderr = await new Promise<string>((resolve) => {
      const probeArgs = ["-nostats", "-i", filePath];
      addLog(`[FFmpeg Probe] ${formatCommandForLog(ffmpegPath, probeArgs)}`, "debug");
      const proc = spawn(ffmpegPath, probeArgs);
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve("");
      }, 12000);
      let out = "";
      proc.stderr?.on("data", (d) => { out += d.toString(); });
      proc.on("close", () => {
        clearTimeout(timer);
        resolve(out);
      });
      proc.on("error", () => {
        clearTimeout(timer);
        resolve("");
      });
    });

    const durMatch = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
    const durationSec = durMatch
      ? parseFloat(durMatch[1]) * 3600 + parseFloat(durMatch[2]) * 60 + parseFloat(durMatch[3])
      : 0;
    const videoLineMatch = stderr.match(/Video:\s*([a-zA-Z0-9_]+)[^,\n]*,\s*([^,\n]+),\s*(\d{2,5})x(\d{2,5})/);
    const fpsMatch = stderr.match(/(\d+(?:\.\d+)?)\s*fps/);
    const audioMatch = stderr.match(/Audio:\s*([a-zA-Z0-9_]+)/);
    const videoCodec = (videoLineMatch?.[1] || "unknown").toLowerCase();
    const pixFmt = videoLineMatch?.[2]?.trim().split(/\s+/)[0];

    return {
      width: videoLineMatch ? parseInt(videoLineMatch[3], 10) : 0,
      height: videoLineMatch ? parseInt(videoLineMatch[4], 10) : 0,
      fps: fpsMatch ? parseFloat(fpsMatch[1]) : 60,
      durationSec,
      videoCodec,
      audioCodec: audioMatch?.[1]?.toLowerCase(),
      pixFmt,
      fileSizeBytes,
      hasAlphaHint:
        Boolean(pixFmt && pixFmt.includes("yuva")) ||
        (videoCodec === "vp9" && filePath.toLowerCase().endsWith(".webm")),
    };
  } catch {
    return {
      width: 0,
      height: 0,
      fps: 60,
      durationSec: 0,
      videoCodec: "unknown",
      fileSizeBytes,
    };
  }
}

let cachedEncoderProbe: CompositorEncoderProbeResult | null = null;

function runFfmpegQuery(ffmpegPath: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    try {
      addLog(`[FFmpeg Probe] ${formatCommandForLog(ffmpegPath, args)}`, "debug");
      const proc = spawn(ffmpegPath, args);
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve("");
      }, timeoutMs);
      let out = "";
      proc.stdout?.on("data", (d) => { out += d.toString(); });
      proc.stderr?.on("data", (d) => { out += d.toString(); });
      proc.on("close", () => {
        clearTimeout(timer);
        resolve(out);
      });
      proc.on("error", () => {
        clearTimeout(timer);
        resolve("");
      });
    } catch {
      resolve("");
    }
  });
}

const CANDIDATE_ENCODERS: Omit<CompositorEncoderOption, "available" | "supportsSplitFrame">[] = [
  { id: "hevc_nvenc", label: "NVIDIA NVENC HEVC (H.265)", vendor: "nvidia", codec: "hevc" },
  { id: "av1_nvenc", label: "NVIDIA NVENC AV1", vendor: "nvidia", codec: "av1" },
  { id: "h264_nvenc", label: "NVIDIA NVENC H.264", vendor: "nvidia", codec: "h264" },
  { id: "hevc_amf", label: "AMD AMF HEVC (H.265)", vendor: "amd", codec: "hevc" },
  { id: "h264_amf", label: "AMD AMF H.264", vendor: "amd", codec: "h264" },
  { id: "hevc_qsv", label: "Intel QSV HEVC (H.265)", vendor: "intel", codec: "hevc" },
  { id: "h264_qsv", label: "Intel QSV H.264", vendor: "intel", codec: "h264" },
  { id: "libx265", label: "CPU Software HEVC (libx265)", vendor: "cpu", codec: "hevc" },
  { id: "libx264", label: "CPU Software H.264 (libx264)", vendor: "cpu", codec: "h264" },
];

function parseSplitEncodeTokens(helpOut: string): {
  three: string;
  two: string;
  forced: string;
  auto: string;
} | undefined {
  const flagIdx = helpOut.indexOf("-split_encode_mode");
  if (flagIdx === -1) return undefined;
  const tail = helpOut.slice(flagIdx);
  // Stop at the next top-level option line (e.g. "  -other_opt") after the first line
  const lines = tail.split(/\r?\n/);
  const sectionLines: string[] = [lines[0] || ""];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s{0,4}-[a-zA-Z0-9_]/.test(line)) break;
    sectionLines.push(line);
  }
  const section = sectionLines.join("\n");
  const three = /\bforced_3\b/.test(section) ? "forced_3" : "3";
  const two = /\bforced_2\b/.test(section) ? "forced_2" : "2";
  const forced = /\bauto_forced\b/.test(section)
    ? "auto_forced"
    : /\bforced\b/.test(section)
    ? "forced"
    : "1";
  return {
    three,
    two,
    forced,
    auto: "auto",
  };
}

/**
 * Probes installed FFmpeg for available GPU/CPU encoders, libvpx-vp9 alpha decoding,
 * and NVIDIA multi-engine Split-Frame Encoding (-split_encode_mode) support.
 */
export async function probeCompositorEncoders(
  tdPath?: string,
  forceRefresh = false
): Promise<CompositorEncoderProbeResult> {
  if (cachedEncoderProbe && !forceRefresh && Date.now() - cachedEncoderProbe.probedAt < 5 * 60 * 1000) {
    return cachedEncoderProbe;
  }

  const ffmpegPath = await ensureFfmpeg(tdPath || "");
  const [encodersOut, decodersOut, filtersOut, hevcHelpOut, av1HelpOut] = await Promise.all([
    runFfmpegQuery(ffmpegPath, ["-hide_banner", "-encoders"]),
    runFfmpegQuery(ffmpegPath, ["-hide_banner", "-decoders"]),
    runFfmpegQuery(ffmpegPath, ["-hide_banner", "-filters"]),
    runFfmpegQuery(ffmpegPath, ["-hide_banner", "-h", "encoder=hevc_nvenc"]),
    runFfmpegQuery(ffmpegPath, ["-hide_banner", "-h", "encoder=av1_nvenc"]),
  ]);

  const hevcSplitTokens = parseSplitEncodeTokens(hevcHelpOut);
  const av1SplitTokens = parseSplitEncodeTokens(av1HelpOut);
  const hevcSupportsSplit = Boolean(hevcSplitTokens);
  const av1SupportsSplit = Boolean(av1SplitTokens);
  const splitEncodeTokens = hevcSplitTokens || av1SplitTokens;
  const preferredSplitEncodeMode = splitEncodeTokens?.three || splitEncodeTokens?.forced;
  const supportsVp9Alpha = /\blibvpx-vp9\b/.test(decodersOut);
  const supportsOverlayCuda =
    /\boverlay_cuda\b/.test(filtersOut) && /\bhwupload_cuda\b/.test(filtersOut);
  const supportsScaleCuda = /\bscale_cuda\b/.test(filtersOut);
  const supportsMultipass = /-multipass\b/.test(hevcHelpOut) || /-multipass\b/.test(av1HelpOut);
  const supportsLookaheadLevel =
    /-lookahead_level\b/.test(hevcHelpOut) || /-lookahead_level\b/.test(av1HelpOut);
  const supportsHevc10Bit = /\bp010le\b/.test(hevcHelpOut) || /\bmain10\b/.test(hevcHelpOut);

  const encoders: CompositorEncoderOption[] = CANDIDATE_ENCODERS.map((cand) => {
    const regex = new RegExp(`\\b${cand.id}\\b`);
    const available = regex.test(encodersOut);
    const supportsSplitFrame =
      cand.id === "hevc_nvenc"
        ? available && hevcSupportsSplit
        : cand.id === "av1_nvenc"
        ? available && av1SupportsSplit
        : false;
    return {
      ...cand,
      available,
      supportsSplitFrame,
    };
  });

  const preferredOrder: CompositorEncoder[] = [
    "hevc_nvenc",
    "av1_nvenc",
    "h264_nvenc",
    "hevc_amf",
    "hevc_qsv",
    "h264_amf",
    "h264_qsv",
    "libx265",
    "libx264",
  ];
  const recommendedEncoder =
    preferredOrder.find((id) => encoders.some((e) => e.id === id && e.available)) || "libx264";

  cachedEncoderProbe = {
    ffmpegPath,
    encoders,
    supportsVp9Alpha,
    supportsSplitFrameEncode: hevcSupportsSplit || av1SupportsSplit,
    preferredSplitEncodeMode,
    splitEncodeTokens,
    supportsOverlayCuda,
    supportsScaleCuda,
    supportsMultipass,
    supportsLookaheadLevel,
    supportsHevc10Bit,
    recommendedEncoder,
    probedAt: Date.now(),
  };

  return cachedEncoderProbe;
}


