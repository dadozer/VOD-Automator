import type { ChatRenderConfig } from "../types";

export interface BuiltChatRenderArgs {
  baseArgs: string[];
  extendedArgs: string[];
  width: number;
  height: number;
  format: string;
  codec: string;
  shouldUseDispersion: boolean;
  dispersionMode: "on" | "off" | "smart";
}

export interface ChatRenderArgBuilderOptions {
  subcommand: "chatrender" | "chatpreview";
  inputPath?: string | null;
  outputPath: string;
  width: number;
  height: number;
  config: Partial<ChatRenderConfig>;
  ffmpegPath?: string;
  containsVodChat?: boolean;
  isDebugLogLevel?: boolean;
  channelLogin?: string;
  streamerName?: string;
  monitoredChannels?: string[];
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  /** Preview-only options (ignored for chatrender) */
  previewMode?: "image" | "video";
  previewAt?: string;
  previewDurationSec?: number;
  previewRawAlpha?: boolean;
  previewImageQuality?: number;
  /** For chatpreview video clips: pick fast browser-playable FFmpeg output args */
  previewUseBrowserCodec?: boolean;
}

export function clampEvenDimension(val: unknown, fallback: number): number {
  const parsed = parseInt(String(val), 10);
  const clamped = Number.isFinite(parsed)
    ? Math.max(100, Math.min(7680, parsed))
    : fallback;
  return clamped % 2 === 0 ? clamped : clamped + 1;
}

export function resolveRenderOutputFormat(cr: Partial<ChatRenderConfig>): string {
  let format = cr.format || "mp4";
  if ((cr.codec === "vp8" || cr.codec === "vp9") && format !== "webm" && format !== "mkv") {
    format = "webm";
  } else if (cr.codec === "prores" && format !== "mov" && format !== "mkv") {
    format = "mov";
  }
  return format;
}

/**
 * Determines whether a configured backgroundColor hex has non-opaque alpha (#AARRGGBB where AA < FF)
 * or uses a transparent codec (vp8/vp9/prores).
 */
function isHexTransparent(hex: string | undefined): boolean {
  const cleaned = String(hex || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{8}$/.test(cleaned)) {
    const aa = parseInt(cleaned.slice(0, 2), 16);
    if (aa < 255) return true;
  }
  return false;
}

export function hasTransparentBackground(cr: Partial<ChatRenderConfig>): boolean {
  if (isHexTransparent(cr.backgroundColor)) return true;
  if (cr.alternateBackgrounds && isHexTransparent(cr.altBackgroundColor)) return true;
  return cr.codec === "vp9" || cr.codec === "vp8" || cr.codec === "prores";
}

/**
 * Shared CLI flag builder for both `ChatRenderCLI chatrender` and `ChatRenderCLI chatpreview`,
 * guaranteeing 1:1 visual and styling parity between studio previews and final video renders.
 */
export function buildChatRenderCliArgs(opts: ChatRenderArgBuilderOptions): BuiltChatRenderArgs {
  const cr = (opts.config || {}) as Partial<ChatRenderConfig>;
  const segWidth = clampEvenDimension(opts.width, 350);
  const segHeight = clampEvenDimension(opts.height, 800);
  const format = resolveRenderOutputFormat(cr);
  const codec = cr.codec || (format === "webm" ? "vp9" : "h264");
  const isPreview = opts.subcommand === "chatpreview";
  const isPreviewImage = isPreview && opts.previewMode === "image";

  const baseArgs: string[] = [opts.subcommand];
  if (opts.inputPath) {
    baseArgs.push("-i", opts.inputPath);
  }
  baseArgs.push(
    "-o",
    opts.outputPath,
    "--chat-width",
    segWidth.toString(),
    "--chat-height",
    segHeight.toString(),
    "--background-color",
    cr.backgroundColor || "#111111",
    "--message-color",
    cr.messageColor || "#ffffff",
    "--font",
    cr.font || "Inter",
    "--font-size",
    (cr.fontSize || 24).toString(),
    "--framerate",
    (cr.framerate || 60).toString(),
    "--collision",
    "Overwrite",
    "--log-level",
    opts.isDebugLogLevel
      ? "Status,Info,Warning,Error,Verbose,Ffmpeg"
      : "Status,Warning,Error"
  );

  // Preview-specific flags
  if (isPreview) {
    if (opts.previewMode === "image" || opts.previewMode === "video") {
      baseArgs.push("--type", opts.previewMode);
    }
    if (opts.previewAt && opts.previewAt.trim()) {
      baseArgs.push("--at", opts.previewAt.trim());
    }
    if (opts.previewMode === "video") {
      const dur = Math.max(1, Math.min(30, Number(opts.previewDurationSec) || 5));
      baseArgs.push("--duration", `${dur}s`);
    }
    if (isPreviewImage && opts.previewRawAlpha) {
      baseArgs.push("--raw-alpha");
    }
    if (isPreviewImage && opts.previewImageQuality !== undefined) {
      const q = Math.max(1, Math.min(100, Math.round(Number(opts.previewImageQuality) || 95)));
      if (q !== 95) {
        baseArgs.push("--image-quality", q.toString());
      }
    }
  }

  // Trim window (-b / -e)
  if (
    opts.trimStartSec !== undefined &&
    opts.trimStartSec !== null &&
    Number.isFinite(opts.trimStartSec) &&
    opts.trimStartSec > 0
  ) {
    baseArgs.push("-b", `${parseFloat(opts.trimStartSec.toFixed(3))}s`);
  }
  if (
    opts.trimEndSec !== undefined &&
    opts.trimEndSec !== null &&
    Number.isFinite(opts.trimEndSec) &&
    opts.trimEndSec > 0
  ) {
    baseArgs.push("-e", `${parseFloat(opts.trimEndSec.toFixed(3))}s`);
  }

  if (cr.updateRate) {
    baseArgs.push("--update-rate", cr.updateRate.toString());
  }
  if (cr.alternateBackgrounds) {
    baseArgs.push("--alternate-backgrounds");
    if (cr.altBackgroundColor) {
      baseArgs.push("--alt-background-color", cr.altBackgroundColor);
    }
  }

  // Highlight users
  const highlightUserMap = new Map<string, string>();
  const addHighlightUser = (u: string | undefined | null) => {
    if (!u) return;
    const cleaned = String(u).trim().replace(/^@/, "");
    if (!cleaned || cleaned.toLowerCase() === "manual" || cleaned.toLowerCase() === "streamer") {
      return;
    }
    const lower = cleaned.toLowerCase();
    if (!highlightUserMap.has(lower)) {
      highlightUserMap.set(lower, cleaned);
    }
  };
  addHighlightUser(opts.streamerName);
  addHighlightUser(opts.channelLogin);
  if (Array.isArray(opts.monitoredChannels)) {
    for (const ch of opts.monitoredChannels) {
      addHighlightUser(ch);
    }
  }
  if (cr.highlightUsers && String(cr.highlightUsers).trim()) {
    for (const u of String(cr.highlightUsers).split(",")) {
      addHighlightUser(u);
    }
  }
  if (highlightUserMap.size > 0) {
    baseArgs.push("--highlight-users", Array.from(highlightUserMap.values()).join(","));
    if (cr.highlightUserColor) {
      baseArgs.push("--highlight-user-color", cr.highlightUserColor);
    }
  }

  if (cr.messageFontStyle && cr.messageFontStyle !== "normal") {
    baseArgs.push("--message-fontstyle", cr.messageFontStyle);
  }
  if (cr.usernameFontStyle && cr.usernameFontStyle !== "bold") {
    baseArgs.push("--username-fontstyle", cr.usernameFontStyle);
  }
  if (cr.scaleUsername !== undefined && cr.scaleUsername !== 1.0) {
    baseArgs.push("--scale-username", cr.scaleUsername.toString());
  }
  if (cr.outline) {
    baseArgs.push("--outline", "--outline-size", (cr.outlineSize || 4).toString());
  }
  if (!isPreview && cr.generateMask) {
    baseArgs.push("--generate-mask");
  }
  if (cr.bttv === false) baseArgs.push("--bttv=false");
  if (cr.ffz === false) baseArgs.push("--ffz=false");
  if (cr.stv === false) baseArgs.push("--stv=false");
  if (cr.allowUnlistedEmotes === false) baseArgs.push("--allow-unlisted-emotes=false");
  if (cr.badges === false) baseArgs.push("--badges=false");
  if (cr.subMessages === false) baseArgs.push("--sub-messages=false");

  const rawDispersion = cr.dispersion;
  const dispersionMode: "on" | "off" | "smart" =
    rawDispersion === true || rawDispersion === "on"
      ? "on"
      : rawDispersion === "smart"
      ? "smart"
      : "off";
  const shouldUseDispersion =
    dispersionMode === "on" || (dispersionMode === "smart" && Boolean(opts.containsVodChat));
  if (shouldUseDispersion) {
    baseArgs.push("--dispersion");
  }

  if (cr.offline) baseArgs.push("--offline");
  if (cr.avatars) baseArgs.push("--avatars");
  if (cr.readableColors === false) baseArgs.push("--readable-colors=false");
  if (cr.sharpening) baseArgs.push("--sharpening");
  if (cr.emojiVendor && cr.emojiVendor !== "notocolor") {
    baseArgs.push("--emoji-vendor", cr.emojiVendor);
  }

  if (cr.scaleEmote !== undefined && cr.scaleEmote !== 1.0) {
    baseArgs.push("--scale-emote", cr.scaleEmote.toString());
  }
  if (cr.scaleBadge !== undefined && cr.scaleBadge !== 1.0) {
    baseArgs.push("--scale-badge", cr.scaleBadge.toString());
  }
  if (cr.scaleEmoji !== undefined && cr.scaleEmoji !== 1.0) {
    baseArgs.push("--scale-emoji", cr.scaleEmoji.toString());
  }
  if (cr.scaleAvatar !== undefined && cr.scaleAvatar !== 1.0) {
    baseArgs.push("--scale-avatar", cr.scaleAvatar.toString());
  }
  if (cr.scaleVertical !== undefined) {
    baseArgs.push("--scale-vertical", cr.scaleVertical.toString());
  } else {
    baseArgs.push("--scale-vertical", "0.5");
  }
  if (cr.scaleSidePadding !== undefined && cr.scaleSidePadding !== 1.0) {
    baseArgs.push("--scale-side-padding", cr.scaleSidePadding.toString());
  }
  if (cr.scaleSectionHeight !== undefined && cr.scaleSectionHeight !== 1.0) {
    baseArgs.push("--scale-section-height", cr.scaleSectionHeight.toString());
  }
  if (cr.scaleWordSpace !== undefined && cr.scaleWordSpace !== 1.0) {
    baseArgs.push("--scale-word-space", cr.scaleWordSpace.toString());
  }
  if (cr.scaleEmoteSpace !== undefined && cr.scaleEmoteSpace !== 1.0) {
    baseArgs.push("--scale-emote-space", cr.scaleEmoteSpace.toString());
  }
  if (cr.scaleHighlightStroke !== undefined && cr.scaleHighlightStroke !== 1.0) {
    baseArgs.push("--scale-highlight-stroke", cr.scaleHighlightStroke.toString());
  }
  if (cr.scaleHighlightIndent !== undefined && cr.scaleHighlightIndent !== 1.0) {
    baseArgs.push("--scale-highlight-indent", cr.scaleHighlightIndent.toString());
  }

  if (cr.ignoreUsers) baseArgs.push("--ignore-users", cr.ignoreUsers);
  if (cr.bannedWords) baseArgs.push("--ban-words", cr.bannedWords);
  if (cr.badgeFilter !== undefined && cr.badgeFilter !== 0) {
    baseArgs.push("--badge-filter", cr.badgeFilter.toString());
  }

  // Output encoder args (omitted for static image previews since FFmpeg isn't needed)
  if (!isPreviewImage) {
    if (isPreview && opts.previewUseBrowserCodec) {
      const wantsAlpha = opts.previewRawAlpha || hasTransparentBackground(cr);
      const outputArgs = wantsAlpha
        ? `-c:v libvpx -pix_fmt yuva420p -auto-alt-ref 0 -crf 20 -b:v 0 -deadline realtime -quality realtime -cpu-used 6 -threads 0 "{save_path}"`
        : `-c:v libx264 -preset:v ultrafast -crf 21 -pix_fmt yuv420p -movflags +faststart "{save_path}"`;
      baseArgs.push(`--output-args=${outputArgs}`);
    } else if (cr.codec) {
      let outputArgs = "";
      switch (cr.codec) {
        case "hevc":
          outputArgs = `-c:v libx265 -preset:v veryfast -crf 18 -pix_fmt yuv420p "{save_path}"`;
          break;
        case "vp8":
          outputArgs = `-c:v libvpx -pix_fmt yuva420p -auto-alt-ref 0 -crf 18 -b:v 0 -deadline realtime -quality realtime -cpu-used 4 -threads 0 "{save_path}"`;
          break;
        case "vp9":
          outputArgs = `-c:v libvpx-vp9 -crf 18 -b:v 0 -pix_fmt yuva420p "{save_path}"`;
          break;
        case "prores":
          outputArgs = `-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le "{save_path}"`;
          break;
        default:
          outputArgs = `-c:v libx264 -preset:v veryfast -crf 18 -pix_fmt yuv420p "{save_path}"`;
          break;
      }
      baseArgs.push(`--output-args=${outputArgs}`);
    }

    if (opts.ffmpegPath) {
      baseArgs.push("--ffmpeg-path", opts.ffmpegPath);
    }
  }

  baseArgs.push("--skip-drive-waiting");

  // ChatRenderCLI extended flags (overlays, moderation, Giphy, enriched chat)
  const extendedArgs: string[] = [];
  if (!isPreview) {
    const jobsCount = cr.jobs !== undefined ? parseInt(String(cr.jobs), 10) : 0;
    if (Number.isFinite(jobsCount) && jobsCount >= 0) {
      extendedArgs.push("-j", jobsCount.toString());
    }
  }
  const cacheMb = cr.imageCacheMb !== undefined ? parseInt(String(cr.imageCacheMb), 10) : 256;
  if (Number.isFinite(cacheMb) && cacheMb > 0 && cacheMb !== 256) {
    extendedArgs.push("--image-cache-mb", cacheMb.toString());
  }
  extendedArgs.push(cr.giphy === false ? "--giphy=false" : "--giphy=true");
  const gifMaxPct =
    cr.gifMaxHeightPercent !== undefined ? parseInt(String(cr.gifMaxHeightPercent), 10) : 33;
  if (Number.isFinite(gifMaxPct) && gifMaxPct >= 5 && gifMaxPct <= 100 && gifMaxPct !== 33) {
    extendedArgs.push("--gif-max-height-percent", gifMaxPct.toString());
  }

  // Overlay Widget Modes
  extendedArgs.push("--prediction-mode", cr.predictionMode || "StickyTop");
  extendedArgs.push("--poll-mode", cr.pollMode || "StickyTop");
  extendedArgs.push("--pinned-chat-mode", cr.pinnedChatMode || "StickyTop");
  extendedArgs.push("--hype-train-mode", cr.hypeTrainMode || "ChatScroll");

  // Moderation & Roomstate
  extendedArgs.push("--moderation-mode", cr.moderationMode || "Strikethrough");
  if (cr.moderationNotices === false) extendedArgs.push("--moderation-notices=false");
  if (cr.clearAll === true) extendedArgs.push("--clear-all");
  if (cr.roomstateNotices === false) extendedArgs.push("--roomstate-notices=false");

  // Enriched Message Features
  if (cr.replies === false) extendedArgs.push("--replies=false");
  if (cr.firstChatter === false) extendedArgs.push("--first-chatter=false");
  if (cr.announcements === false) extendedArgs.push("--announcements=false");
  if (cr.raids === false) extendedArgs.push("--raids=false");
  if (cr.channelPoints === false) extendedArgs.push("--channel-points=false");
  if (cr.hypeChat === false) extendedArgs.push("--hype-chat=false");
  if (cr.powerUps === false) extendedArgs.push("--power-ups=false");
  if (cr.sharedChatBadge === false) extendedArgs.push("--shared-chat-badge=false");

  return {
    baseArgs,
    extendedArgs,
    width: segWidth,
    height: segHeight,
    format,
    codec,
    shouldUseDispersion,
    dispersionMode,
  };
}
