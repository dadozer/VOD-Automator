import React, { useMemo, useState } from "react";
import {
  Gamepad2,
  Layers,
  Palette,
  RotateCcw,
  Save,
  Sliders,
  Smile,
} from "lucide-react";
import type { ChatRenderConfig } from "../../types";
import {
  BadgeFilterCheckboxes,
  FieldLabel,
  HexColorInput,
  INPUT_CLASS,
  MONO_INPUT_CLASS,
  SELECT_CLASS,
  ToggleRow,
} from "../settings/SettingsPrimitives";

export type InspectorTabId = "canvas" | "typography" | "emotes" | "overlays";

interface ChatRenderInspectorProps {
  draft: ChatRenderConfig;
  globalDefaults: ChatRenderConfig;
  detectedGameName?: string;
  detectedIsHevc?: boolean;
  autoSyncOffsetSec?: number;
  syncOffsetOverride: string;
  trimStartText: string;
  trimEndText: string;
  customOutputName: string;
  isBatchMultiFile: boolean;
  useSampleChat: boolean;
  isSavingDefaults: boolean;
  isSavingGameProfile: boolean;
  onUpdateDraft: (patch: Partial<ChatRenderConfig>) => void;
  onChangeSyncOffsetOverride: (val: string) => void;
  onChangeTrimStartText: (val: string) => void;
  onChangeTrimEndText: (val: string) => void;
  onChangeCustomOutputName: (val: string) => void;
  onResetToDefaults: () => void;
  onSaveToGlobalDefaults: () => void;
  onSaveGameProfile: () => void;
}

const INSPECTOR_TABS: Array<{
  id: InspectorTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "canvas", label: "Canvas & Output", icon: Sliders },
  { id: "typography", label: "Typography & Colors", icon: Palette },
  { id: "emotes", label: "Emotes & Spacing", icon: Smile },
  { id: "overlays", label: "Overlays & Moderation", icon: Layers },
];

const SCALE_FIELDS: Array<{
  key: keyof ChatRenderConfig;
  label: string;
  flag: string;
  defaultVal: number;
  min: number;
  max: number;
  step: number;
}> = [
  { key: "scaleEmote", label: "Emote Scale", flag: "--scale-emote", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleBadge", label: "Badge Scale", flag: "--scale-badge", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleEmoji", label: "Emoji Scale", flag: "--scale-emoji", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleAvatar", label: "Avatar Scale", flag: "--scale-avatar", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleVertical", label: "Vertical Spacing", flag: "--scale-vertical", defaultVal: 0.5, min: 0.1, max: 3.0, step: 0.05 },
  { key: "scaleSidePadding", label: "Side Padding", flag: "--scale-side-padding", defaultVal: 1.0, min: 0.0, max: 3.0, step: 0.05 },
  { key: "scaleSectionHeight", label: "Line Height", flag: "--scale-section-height", defaultVal: 1.0, min: 0.5, max: 3.0, step: 0.05 },
  { key: "scaleWordSpace", label: "Word Spacing", flag: "--scale-word-space", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleEmoteSpace", label: "Emote Spacing", flag: "--scale-emote-space", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleHighlightStroke", label: "Highlight Stroke", flag: "--scale-highlight-stroke", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
  { key: "scaleHighlightIndent", label: "Highlight Indent", flag: "--scale-highlight-indent", defaultVal: 1.0, min: 0.25, max: 3.0, step: 0.05 },
];

const COMPARABLE_KEYS: Array<keyof ChatRenderConfig> = [
  "width",
  "height",
  "framerate",
  "codec",
  "format",
  "updateRate",
  "jobs",
  "imageCacheMb",
  "generateMask",
  "autoCompensateClockDrift",
  "backgroundColor",
  "altBackgroundColor",
  "alternateBackgrounds",
  "messageColor",
  "highlightUsers",
  "highlightUserColor",
  "font",
  "fontSize",
  "messageFontStyle",
  "usernameFontStyle",
  "scaleUsername",
  "outline",
  "outlineSize",
  "readableColors",
  "sharpening",
  "emojiVendor",
  "bttv",
  "ffz",
  "stv",
  "giphy",
  "gifMaxHeightPercent",
  "allowUnlistedEmotes",
  "badges",
  "subMessages",
  "dispersion",
  "offline",
  "avatars",
  "scaleEmote",
  "scaleBadge",
  "scaleEmoji",
  "scaleAvatar",
  "scaleVertical",
  "scaleSidePadding",
  "scaleSectionHeight",
  "scaleWordSpace",
  "scaleEmoteSpace",
  "scaleHighlightStroke",
  "scaleHighlightIndent",
  "predictionMode",
  "pollMode",
  "pinnedChatMode",
  "hypeTrainMode",
  "moderationMode",
  "moderationNotices",
  "clearAll",
  "roomstateNotices",
  "replies",
  "firstChatter",
  "announcements",
  "raids",
  "channelPoints",
  "hypeChat",
  "powerUps",
  "sharedChatBadge",
  "ignoreUsers",
  "bannedWords",
  "badgeFilter",
];

function countOverrides(draft: ChatRenderConfig, defaults: ChatRenderConfig): number {
  let diff = 0;
  for (const key of COMPARABLE_KEYS) {
    const a = draft[key];
    const b = defaults[key];
    if (String(a ?? "") !== String(b ?? "")) {
      diff++;
    }
  }
  return diff;
}

export const ChatRenderInspector: React.FC<ChatRenderInspectorProps> = ({
  draft,
  globalDefaults,
  detectedGameName,
  detectedIsHevc,
  autoSyncOffsetSec,
  syncOffsetOverride,
  trimStartText,
  trimEndText,
  customOutputName,
  isBatchMultiFile,
  useSampleChat,
  isSavingDefaults,
  isSavingGameProfile,
  onUpdateDraft,
  onChangeSyncOffsetOverride,
  onChangeTrimStartText,
  onChangeTrimEndText,
  onChangeCustomOutputName,
  onResetToDefaults,
  onSaveToGlobalDefaults,
  onSaveGameProfile,
}) => {
  const [activeTab, setActiveTab] = useState<InspectorTabId>("canvas");

  const overrideCount = useMemo(
    () => countOverrides(draft, globalDefaults),
    [draft, globalDefaults]
  );

  const clampEven = (raw: string, fallback: number): number => {
    const parsed = parseInt(raw, 10);
    const clamped =
      Number.isFinite(parsed) && parsed > 0
        ? Math.max(100, Math.min(7680, parsed))
        : fallback;
    return clamped % 2 === 0 ? clamped : clamped + 1;
  };

  return (
    <section className="rounded-xl border border-white/[0.08] bg-[#111113] overflow-hidden">
      {/* Header + Actions */}
      <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <h3 className="text-sm font-semibold text-white tracking-tight">
              Render Overrides
            </h3>
            <span className="text-xs font-mono tabular-nums text-gray-400">
              ·{" "}
              {overrideCount > 0 ? (
                <span className="text-amber-400">
                  {overrideCount} modified from defaults
                </span>
              ) : (
                "Matching global defaults"
              )}
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-0.5">
            Changes apply to previews and queued studio renders without altering Settings unless saved.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {detectedGameName && !useSampleChat && (
            <button
              type="button"
              onClick={onSaveGameProfile}
              disabled={isSavingGameProfile}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.04] hover:bg-white/[0.08] text-gray-200 border border-white/10 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              title={`Save ${draft.width}×${draft.height}px as the resolution profile for ${detectedGameName}`}
            >
              <Gamepad2 className="w-3.5 h-3.5 text-purple-400" />
              <span>Save {detectedGameName} Size</span>
            </button>
          )}

          <button
            type="button"
            onClick={onResetToDefaults}
            disabled={overrideCount === 0 && !syncOffsetOverride && !trimStartText && !trimEndText}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white/[0.04] hover:bg-white/[0.08] text-gray-300 border border-white/10 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>

          <button
            type="button"
            onClick={onSaveToGlobalDefaults}
            disabled={isSavingDefaults || overrideCount === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-200 border border-purple-500/35 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSavingDefaults ? "Saving..." : "Save to Global Defaults"}</span>
          </button>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="px-5 pt-3 pb-0 border-b border-white/[0.07] flex items-center gap-1 overflow-x-auto bg-[#0d0d0f]">
        {INSPECTOR_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold border-b-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                active
                  ? "border-purple-500 text-white"
                  : "border-transparent text-gray-400 hover:text-gray-200"
              }`}
            >
              <Icon className={`w-3.5 h-3.5 ${active ? "text-purple-400" : "text-gray-500"}`} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      <div className="p-5 space-y-5">
        {activeTab === "canvas" && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Width (px)" flag="--chat-width" />
                <input
                  type="number"
                  min={100}
                  max={7680}
                  step={2}
                  value={draft.width ?? 350}
                  onChange={(e) => onUpdateDraft({ width: e.target.value as any })}
                  onBlur={(e) =>
                    onUpdateDraft({ width: clampEven(e.target.value, globalDefaults.width || 350) })
                  }
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Height (px)" flag="--chat-height" />
                <input
                  type="number"
                  min={100}
                  max={7680}
                  step={2}
                  value={draft.height ?? 800}
                  onChange={(e) => onUpdateDraft({ height: e.target.value as any })}
                  onBlur={(e) =>
                    onUpdateDraft({
                      height: clampEven(e.target.value, globalDefaults.height || 800),
                    })
                  }
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Framerate (FPS)" flag="--framerate" />
                <input
                  type="number"
                  min={1}
                  max={240}
                  value={draft.framerate ?? 60}
                  onChange={(e) => onUpdateDraft({ framerate: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseInt(e.target.value, 10);
                    onUpdateDraft({
                      framerate: Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(240, n)) : 60,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Codec" />
                <select
                  value={draft.codec || "h264"}
                  onChange={(e) => {
                    const newCodec = e.target.value;
                    let newFormat = draft.format || "mp4";
                    if ((newCodec === "vp9" || newCodec === "vp8") && newFormat !== "webm" && newFormat !== "mkv") {
                      newFormat = "webm";
                    } else if (newCodec === "prores" && newFormat !== "mov" && newFormat !== "mkv") {
                      newFormat = "mov";
                    }
                    onUpdateDraft({ codec: newCodec, format: newFormat });
                  }}
                  className={SELECT_CLASS}
                >
                  <option value="vp9">VP9 (Transparent WebM)</option>
                  <option value="prores">ProRes (Transparent MOV)</option>
                  <option value="h264">H.264 (Standard)</option>
                  <option value="hevc">HEVC / H.265</option>
                  <option value="vp8">VP8 (Fast Transparent WebM)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Container Format" />
                <select
                  value={draft.format || "mp4"}
                  onChange={(e) => onUpdateDraft({ format: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="mp4">MP4 (.mp4)</option>
                  <option value="webm">WEBM (.webm)</option>
                  <option value="mov">MOV (.mov)</option>
                  <option value="mkv">MKV (.mkv)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Update Rate (sec)" flag="--update-rate" />
                <input
                  type="number"
                  step={0.05}
                  min={0}
                  value={draft.updateRate ?? 0}
                  onChange={(e) => onUpdateDraft({ updateRate: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseFloat(e.target.value);
                    onUpdateDraft({ updateRate: Number.isFinite(n) && n >= 0 ? n : 0 });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>
            </div>

            {/* Trim, Sync Offset & Output Name */}
            <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Trim Start" flag="-b" />
                <input
                  type="text"
                  value={trimStartText}
                  onChange={(e) => onChangeTrimStartText(e.target.value)}
                  placeholder="00:00:00 or sec"
                  disabled={useSampleChat}
                  className={`${MONO_INPUT_CLASS} disabled:opacity-45`}
                />
                <p className="text-[11px] text-gray-500">Leave blank for start.</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Trim End" flag="-e" />
                <input
                  type="text"
                  value={trimEndText}
                  onChange={(e) => onChangeTrimEndText(e.target.value)}
                  placeholder="Auto (VOD length)"
                  disabled={useSampleChat}
                  className={`${MONO_INPUT_CLASS} disabled:opacity-45`}
                />
                <p className="text-[11px] text-gray-500">Leave blank for full clip.</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel
                  label="Sync Offset Override (s)"
                  right={
                    autoSyncOffsetSec !== undefined && !useSampleChat ? (
                      <span className="text-[11px] font-mono tabular-nums text-gray-500">
                        Auto: {autoSyncOffsetSec}s ({detectedIsHevc ? "HEVC" : "H.264"})
                      </span>
                    ) : null
                  }
                />
                <input
                  type="number"
                  step={0.1}
                  value={syncOffsetOverride}
                  onChange={(e) => onChangeSyncOffsetOverride(e.target.value)}
                  placeholder={autoSyncOffsetSec !== undefined ? `${autoSyncOffsetSec}` : "Auto"}
                  disabled={useSampleChat}
                  className={`${MONO_INPUT_CLASS} disabled:opacity-45`}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Custom Output Name" />
                <input
                  type="text"
                  value={customOutputName}
                  onChange={(e) => onChangeCustomOutputName(e.target.value)}
                  placeholder={isBatchMultiFile ? "Disabled in multi-file batch" : "rendered_<name>"}
                  disabled={isBatchMultiFile || useSampleChat}
                  className={`${INPUT_CLASS} disabled:opacity-45`}
                />
              </div>
            </div>

            {/* Parallelism & Flags */}
            <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Parallel Render Workers" flag="-j" />
                <input
                  type="number"
                  min={0}
                  max={64}
                  value={draft.jobs ?? 0}
                  onChange={(e) => onUpdateDraft({ jobs: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseInt(e.target.value, 10);
                    onUpdateDraft({ jobs: Number.isFinite(n) && n >= 0 ? Math.min(64, n) : 0 });
                  }}
                  className={MONO_INPUT_CLASS}
                />
                <p className="text-[11px] text-gray-500">0 = automatic CPU thread scaling.</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Emote & GIF Cache (MB)" flag="--image-cache-mb" />
                <input
                  type="number"
                  min={32}
                  max={4096}
                  step={32}
                  value={draft.imageCacheMb ?? 256}
                  onChange={(e) => onUpdateDraft({ imageCacheMb: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseInt(e.target.value, 10);
                    onUpdateDraft({
                      imageCacheMb: Number.isFinite(n) && n >= 32 ? Math.min(4096, n) : 256,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>
            </div>

            <div className="pt-2 border-t border-white/[0.07] divide-y divide-white/[0.06]">
              <ToggleRow
                label="Generate Separate Alpha Mask"
                flag="--generate-mask"
                description="Produces an accompanying black/white _mask video alongside non-alpha renders."
                checked={Boolean(draft.generateMask)}
                onChange={(v) => onUpdateDraft({ generateMask: v })}
              />
              <ToggleRow
                label="Auto-Compensate Clock Drift"
                description="Linearly scales timestamps on long broadcasts (30m+) to match probed container length."
                checked={draft.autoCompensateClockDrift !== false}
                onChange={(v) => onUpdateDraft({ autoCompensateClockDrift: v })}
              />
            </div>
          </>
        )}

        {activeTab === "typography" && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <HexColorInput
                label="Background Color"
                flag="--background-color"
                value={draft.backgroundColor ?? "#111111"}
                fallback="#111111"
                placeholder="#00000000 for transparent"
                helperText="Supports #RRGGBB or #AARRGGBB (e.g. #80111111)."
                onChange={(hex) => onUpdateDraft({ backgroundColor: hex })}
              />

              <HexColorInput
                label="Message Text Color"
                flag="--message-color"
                value={draft.messageColor ?? "#ffffff"}
                fallback="#ffffff"
                onChange={(hex) => onUpdateDraft({ messageColor: hex })}
              />

              <HexColorInput
                label="Highlight User Color"
                flag="--highlight-user-color"
                value={draft.highlightUserColor ?? "#C8FF0059"}
                fallback="#C8FF0059"
                helperText="Tint for broadcaster & highlighted usernames."
                onChange={(hex) => onUpdateDraft({ highlightUserColor: hex })}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-white/[0.07]">
              <div className="space-y-1.5">
                <FieldLabel label="Highlight Users (comma-separated)" flag="--highlight-users" />
                <input
                  type="text"
                  value={draft.highlightUsers ?? ""}
                  onChange={(e) => onUpdateDraft({ highlightUsers: e.target.value })}
                  placeholder="broadcaster, moderator_name"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <HexColorInput
                  label="Alternate Row Background"
                  flag="--alt-background-color"
                  value={draft.altBackgroundColor ?? "#191919"}
                  fallback="#191919"
                  onChange={(hex) => onUpdateDraft({ altBackgroundColor: hex })}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pt-3 border-t border-white/[0.07]">
              <div className="space-y-1.5">
                <FieldLabel label="Font Family" flag="--font" />
                <input
                  type="text"
                  value={draft.font ?? "Inter"}
                  onChange={(e) => onUpdateDraft({ font: e.target.value })}
                  placeholder="Inter"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Font Size (px)" flag="--font-size" />
                <input
                  type="number"
                  min={8}
                  max={144}
                  value={draft.fontSize ?? 24}
                  onChange={(e) => onUpdateDraft({ fontSize: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseFloat(e.target.value);
                    onUpdateDraft({
                      fontSize: Number.isFinite(n) && n >= 8 ? Math.min(144, n) : 24,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Username Style" flag="--username-fontstyle" />
                <select
                  value={draft.usernameFontStyle || "bold"}
                  onChange={(e) => onUpdateDraft({ usernameFontStyle: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="normal">Normal</option>
                  <option value="bold">Bold</option>
                  <option value="italic">Italic</option>
                  <option value="bolditalic">Bold Italic</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Message Style" flag="--message-fontstyle" />
                <select
                  value={draft.messageFontStyle || "normal"}
                  onChange={(e) => onUpdateDraft({ messageFontStyle: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="normal">Normal</option>
                  <option value="bold">Bold</option>
                  <option value="italic">Italic</option>
                  <option value="bolditalic">Bold Italic</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Username Scale" flag="--scale-username" />
                <input
                  type="number"
                  step={0.05}
                  min={0.5}
                  max={2.5}
                  value={draft.scaleUsername ?? 1.0}
                  onChange={(e) => onUpdateDraft({ scaleUsername: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseFloat(e.target.value);
                    onUpdateDraft({
                      scaleUsername: Number.isFinite(n) ? Math.max(0.5, Math.min(2.5, n)) : 1.0,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Outline Size (px)" flag="--outline-size" />
                <input
                  type="number"
                  min={1}
                  max={20}
                  step={0.5}
                  value={draft.outlineSize ?? 4}
                  disabled={!draft.outline}
                  onChange={(e) => onUpdateDraft({ outlineSize: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseFloat(e.target.value);
                    onUpdateDraft({
                      outlineSize: Number.isFinite(n) && n >= 1 ? Math.min(20, n) : 4,
                    });
                  }}
                  className={`${MONO_INPUT_CLASS} disabled:opacity-45`}
                />
              </div>

              <div className="space-y-1.5 sm:col-span-2">
                <FieldLabel label="Emoji Style" flag="--emoji-vendor" />
                <select
                  value={draft.emojiVendor || "notocolor"}
                  onChange={(e) => onUpdateDraft({ emojiVendor: e.target.value })}
                  className={SELECT_CLASS}
                >
                  <option value="notocolor">Google Noto Color</option>
                  <option value="twemoji">Twemoji (Twitter / Twitch)</option>
                  <option value="none">System / None</option>
                </select>
              </div>
            </div>

            <div className="pt-2 border-t border-white/[0.07] divide-y divide-white/[0.06]">
              <ToggleRow
                label="Alternate Message Backgrounds"
                flag="--alternate-backgrounds"
                checked={Boolean(draft.alternateBackgrounds)}
                onChange={(v) => onUpdateDraft({ alternateBackgrounds: v })}
              />
              <ToggleRow
                label="Text Outline"
                flag="--outline"
                description="Draws a crisp dark stroke around text for legibility over bright gameplay."
                checked={Boolean(draft.outline)}
                onChange={(v) => onUpdateDraft({ outline: v })}
              />
              <ToggleRow
                label="Readable Username Colors"
                flag="--readable-colors"
                description="Automatically adjusts low-contrast user colors against the background."
                checked={draft.readableColors !== false}
                onChange={(v) => onUpdateDraft({ readableColors: v })}
              />
              <ToggleRow
                label="Sub-Pixel Text Sharpening"
                flag="--sharpening"
                checked={Boolean(draft.sharpening)}
                onChange={(v) => onUpdateDraft({ sharpening: v })}
              />
            </div>
          </>
        )}

        {activeTab === "emotes" && (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 divide-y divide-white/[0.06] md:divide-y-0">
              <div className="divide-y divide-white/[0.06]">
                <ToggleRow
                  label="BetterTTV (BTTV) Emotes"
                  flag="--bttv"
                  checked={draft.bttv !== false}
                  onChange={(v) => onUpdateDraft({ bttv: v })}
                />
                <ToggleRow
                  label="FrankerFaceZ (FFZ) Emotes"
                  flag="--ffz"
                  checked={draft.ffz !== false}
                  onChange={(v) => onUpdateDraft({ ffz: v })}
                />
                <ToggleRow
                  label="7TV Emotes"
                  flag="--stv"
                  checked={draft.stv !== false}
                  onChange={(v) => onUpdateDraft({ stv: v })}
                />
                <ToggleRow
                  label="Giphy Animated GIFs"
                  flag="--giphy"
                  checked={draft.giphy !== false}
                  onChange={(v) => onUpdateDraft({ giphy: v })}
                />
                <ToggleRow
                  label="Allow Unlisted 7TV Emotes"
                  flag="--allow-unlisted-emotes"
                  checked={draft.allowUnlistedEmotes !== false}
                  onChange={(v) => onUpdateDraft({ allowUnlistedEmotes: v })}
                />
              </div>

              <div className="divide-y divide-white/[0.06]">
                <ToggleRow
                  label="Chat Badges"
                  flag="--badges"
                  checked={draft.badges !== false}
                  onChange={(v) => onUpdateDraft({ badges: v })}
                />
                <ToggleRow
                  label="Subscription & Gift Notices"
                  flag="--sub-messages"
                  checked={draft.subMessages !== false}
                  onChange={(v) => onUpdateDraft({ subMessages: v })}
                />
                <ToggleRow
                  label="User Avatars"
                  flag="--avatars"
                  checked={Boolean(draft.avatars)}
                  onChange={(v) => onUpdateDraft({ avatars: v })}
                />
                <ToggleRow
                  label="Offline Rendering Mode"
                  flag="--offline"
                  description="Uses embedded assets only without fetching third-party emotes over network."
                  checked={Boolean(draft.offline)}
                  onChange={(v) => onUpdateDraft({ offline: v })}
                />
              </div>
            </div>

            <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Message Dispersion" flag="--dispersion" />
                <select
                  value={
                    draft.dispersion === true
                      ? "on"
                      : draft.dispersion === false
                      ? "off"
                      : draft.dispersion || "smart"
                  }
                  onChange={(e) =>
                    onUpdateDraft({ dispersion: e.target.value as "off" | "on" | "smart" })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="smart">Smart (Auto on VOD Chat, Off on Live)</option>
                  <option value="on">Always On</option>
                  <option value="off">Always Off</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Giphy Max Height (%)" flag="--gif-max-height-percent" />
                <input
                  type="number"
                  min={5}
                  max={100}
                  value={draft.gifMaxHeightPercent ?? 33}
                  disabled={draft.giphy === false}
                  onChange={(e) => onUpdateDraft({ gifMaxHeightPercent: e.target.value as any })}
                  onBlur={(e) => {
                    const n = parseInt(e.target.value, 10);
                    onUpdateDraft({
                      gifMaxHeightPercent:
                        Number.isFinite(n) ? Math.max(5, Math.min(100, n)) : 33,
                    });
                  }}
                  className={`${MONO_INPUT_CLASS} disabled:opacity-45`}
                />
              </div>
            </div>

            {/* Spacing & Scale Multipliers */}
            <div className="pt-4 border-t border-white/[0.07] space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-gray-300">
                  Scale & Spacing Multipliers
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const patch: Partial<ChatRenderConfig> = {};
                    for (const f of SCALE_FIELDS) {
                      (patch as any)[f.key] = f.defaultVal;
                    }
                    onUpdateDraft(patch);
                  }}
                  className="text-xs text-gray-400 hover:text-white transition-colors cursor-pointer"
                >
                  Reset scales
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                {SCALE_FIELDS.map((field) => {
                  const val = (draft[field.key] as number | undefined) ?? field.defaultVal;
                  return (
                    <div key={field.key} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-gray-300 truncate">{field.label}</span>
                        <span className="font-mono tabular-nums text-gray-400">
                          {Number(val).toFixed(2)}×
                        </span>
                      </div>
                      <input
                        type="range"
                        min={field.min}
                        max={field.max}
                        step={field.step}
                        value={Number(val)}
                        onChange={(e) =>
                          onUpdateDraft({ [field.key]: parseFloat(e.target.value) } as any)
                        }
                        className="w-full accent-purple-500 cursor-pointer"
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {activeTab === "overlays" && (
          <>
            {/* Overlay Widget Modes */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Predictions" flag="--prediction-mode" />
                <select
                  value={draft.predictionMode || "StickyTop"}
                  onChange={(e) =>
                    onUpdateDraft({ predictionMode: e.target.value as any })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="StickyTop">Sticky Top Banner</option>
                  <option value="ChatScroll">Inline Chat Scroll</option>
                  <option value="Off">Off</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Polls" flag="--poll-mode" />
                <select
                  value={draft.pollMode || "StickyTop"}
                  onChange={(e) => onUpdateDraft({ pollMode: e.target.value as any })}
                  className={SELECT_CLASS}
                >
                  <option value="StickyTop">Sticky Top Banner</option>
                  <option value="ChatScroll">Inline Chat Scroll</option>
                  <option value="Off">Off</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Pinned Chat" flag="--pinned-chat-mode" />
                <select
                  value={draft.pinnedChatMode || "StickyTop"}
                  onChange={(e) =>
                    onUpdateDraft({ pinnedChatMode: e.target.value as any })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="StickyTop">Sticky Top Banner</option>
                  <option value="ChatScroll">Inline Chat Scroll</option>
                  <option value="Off">Off</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Hype Train" flag="--hype-train-mode" />
                <select
                  value={draft.hypeTrainMode || "ChatScroll"}
                  onChange={(e) =>
                    onUpdateDraft({ hypeTrainMode: e.target.value as any })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="StickyTop">Sticky Top Banner</option>
                  <option value="ChatScroll">Inline Chat Scroll</option>
                  <option value="Off">Off</option>
                </select>
              </div>
            </div>

            {/* Moderation & Enriched Chat */}
            <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 md:grid-cols-2 gap-x-6">
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <FieldLabel label="Deleted Message Style" flag="--moderation-mode" />
                  <select
                    value={draft.moderationMode || "Strikethrough"}
                    onChange={(e) =>
                      onUpdateDraft({ moderationMode: e.target.value as any })
                    }
                    className={SELECT_CLASS}
                  >
                    <option value="Strikethrough">Strikethrough</option>
                    <option value="ReplaceDeleted">Replace with &lt;deleted&gt;</option>
                    <option value="Hide">Hide Completely</option>
                    <option value="Off">Off (Keep Original)</option>
                  </select>
                </div>

                <div className="divide-y divide-white/[0.06]">
                  <ToggleRow
                    label="Moderation Notices"
                    flag="--moderation-notices"
                    checked={draft.moderationNotices !== false}
                    onChange={(v) => onUpdateDraft({ moderationNotices: v })}
                  />
                  <ToggleRow
                    label="Roomstate Notices (Slow / Sub Mode)"
                    flag="--roomstate-notices"
                    checked={draft.roomstateNotices !== false}
                    onChange={(v) => onUpdateDraft({ roomstateNotices: v })}
                  />
                  <ToggleRow
                    label="Honor Chat Clear Events"
                    flag="--clear-all"
                    checked={Boolean(draft.clearAll)}
                    onChange={(v) => onUpdateDraft({ clearAll: v })}
                  />
                </div>
              </div>

              <div className="divide-y divide-white/[0.06]">
                <ToggleRow
                  label="Reply Threads"
                  flag="--replies"
                  checked={draft.replies !== false}
                  onChange={(v) => onUpdateDraft({ replies: v })}
                />
                <ToggleRow
                  label="First-Time Chatter Highlights"
                  flag="--first-chatter"
                  checked={draft.firstChatter !== false}
                  onChange={(v) => onUpdateDraft({ firstChatter: v })}
                />
                <ToggleRow
                  label="Announcements & Raids"
                  checked={draft.announcements !== false && draft.raids !== false}
                  onChange={(v) => onUpdateDraft({ announcements: v, raids: v })}
                />
                <ToggleRow
                  label="Channel Points & Power-Ups"
                  checked={draft.channelPoints !== false && draft.powerUps !== false}
                  onChange={(v) => onUpdateDraft({ channelPoints: v, powerUps: v })}
                />
                <ToggleRow
                  label="Hype Chat & Shared Chat Badges"
                  checked={draft.hypeChat !== false && draft.sharedChatBadge !== false}
                  onChange={(v) => onUpdateDraft({ hypeChat: v, sharedChatBadge: v })}
                />
              </div>
            </div>

            {/* Filters */}
            <div className="pt-4 border-t border-white/[0.07] space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <FieldLabel label="Ignore Users (comma-separated)" flag="--ignore-users" />
                  <input
                    type="text"
                    value={draft.ignoreUsers ?? ""}
                    onChange={(e) => onUpdateDraft({ ignoreUsers: e.target.value })}
                    placeholder="nightbot, streamelements"
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="space-y-1.5">
                  <FieldLabel label="Banned Words (comma-separated)" flag="--ban-words" />
                  <input
                    type="text"
                    value={draft.bannedWords ?? ""}
                    onChange={(e) => onUpdateDraft({ bannedWords: e.target.value })}
                    placeholder="word1, word2"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <BadgeFilterCheckboxes
                value={draft.badgeFilter ?? 0}
                onChange={(mask) => onUpdateDraft({ badgeFilter: mask })}
              />
            </div>
          </>
        )}
      </div>
    </section>
  );
};
