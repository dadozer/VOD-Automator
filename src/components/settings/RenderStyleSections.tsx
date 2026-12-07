import React, { useState } from "react";
import { Gamepad2, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { Config, GameResolutionProfile } from "../../types";
import {
  BadgeFilterCheckboxes,
  FieldLabel,
  HexColorInput,
  INPUT_CLASS,
  MONO_INPUT_CLASS,
  SELECT_CLASS,
  SettingsCard,
  SettingsDrawer,
  ToggleRow,
  matchesSearch,
} from "./SettingsPrimitives";

interface ChatRenderingSectionProps {
  cr: Record<string, any>;
  searchQuery: string;
  isSearching: boolean;
  openDrawers: Record<string, boolean>;
  onToggleDrawer: (key: string) => void;
  onUpdateChatRenderField: (patch: Record<string, any>) => void;
  onShowToast: (text: string, type?: "success" | "info" | "error", title?: string) => void;
}

export const ChatRenderingSection: React.FC<ChatRenderingSectionProps> = ({
  cr,
  searchQuery,
  isSearching,
  openDrawers,
  onToggleDrawer,
  onUpdateChatRenderField,
  onShowToast,
}) => {
  const [newProfileGameName, setNewProfileGameName] = useState<string>("");
  const [newProfileWidth, setNewProfileWidth] = useState<string>("640");
  const [newProfileHeight, setNewProfileHeight] = useState<string>("936");
  const badge = isSearching ? "Chat Rendering" : undefined;

  const showDimensionsCard = matchesSearch(
    searchQuery,
    "video dimensions encoding default width height framerate fps file format mp4 webm mov mkv codec vp9 prores h264 hevc vp8 update rate seconds"
  );
  const showProfilesCard = matchesSearch(
    searchQuery,
    "per-game resolution profiles override width height game category profile"
  );
  const showSyncCard = matchesSearch(
    searchQuery,
    "timeline sync smoothing chat sync h264 1080p hevc 1440p offset dispersion message smoothing auto-compensate clock drift pdt subathon"
  );
  const showAdvancedDrawer = matchesSearch(
    searchQuery,
    "advanced parallel pipeline memory jobs -j --jobs image gif cache budget mb generate separate alpha mask --generate-mask sub-pixel text sharpening --sharpening offline mode --offline ChatRenderCLI"
  );

  if (!showDimensionsCard && !showProfilesCard && !showSyncCard && !showAdvancedDrawer) {
    return null;
  }

  return (
    <div className="space-y-4">
      {showDimensionsCard && (
        <SettingsCard
          title="Video Dimensions & Encoding"
          description="Canvas dimensions automatically round to even pixels for YUV420p / YUVA420p encoding compatibility."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Default Width (px)" />
              <input
                type="number"
                min="100"
                max="7680"
                step="2"
                value={cr.width ?? 350}
                onChange={(e) => onUpdateChatRenderField({ width: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  const rawVal =
                    Number.isFinite(parsed) && parsed > 0
                      ? Math.max(100, Math.min(7680, parsed))
                      : 350;
                  onUpdateChatRenderField({
                    width: rawVal % 2 !== 0 ? rawVal + 1 : rawVal,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Default Height (px)" />
              <input
                type="number"
                min="100"
                max="7680"
                step="2"
                value={cr.height ?? 800}
                onChange={(e) => onUpdateChatRenderField({ height: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  const rawVal =
                    Number.isFinite(parsed) && parsed > 0
                      ? Math.max(100, Math.min(7680, parsed))
                      : 800;
                  onUpdateChatRenderField({
                    height: rawVal % 2 !== 0 ? rawVal + 1 : rawVal,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Framerate (FPS)" />
              <input
                type="number"
                min="1"
                max="240"
                value={cr.framerate ?? 60}
                onChange={(e) => onUpdateChatRenderField({ framerate: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  const cleanVal =
                    Number.isFinite(parsed) && parsed > 0
                      ? Math.max(1, Math.min(240, parsed))
                      : 60;
                  onUpdateChatRenderField({ framerate: cleanVal });
                }}
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Codec" />
              <select
                value={cr.codec || "h264"}
                onChange={(e) => {
                  const newCodec = e.target.value;
                  let newFormat = cr.format || "mp4";
                  if (
                    (newCodec === "vp9" || newCodec === "vp8") &&
                    newFormat !== "webm" &&
                    newFormat !== "mkv"
                  ) {
                    newFormat = "webm";
                  } else if (
                    newCodec === "prores" &&
                    newFormat !== "mov" &&
                    newFormat !== "mkv"
                  ) {
                    newFormat = "mov";
                  }
                  onUpdateChatRenderField({ codec: newCodec, format: newFormat });
                }}
                className={SELECT_CLASS}
              >
                <option value="vp9">VP9 (Transparent, ~98% Smaller WebM)</option>
                <option value="prores">ProRes (Transparent, Master MOV)</option>
                <option value="h264">H264 (Standard)</option>
                <option value="hevc">HEVC / H265</option>
                <option value="vp8">VP8</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="File Format" />
              <select
                value={cr.format || "mp4"}
                onChange={(e) => onUpdateChatRenderField({ format: e.target.value })}
                className={SELECT_CLASS}
              >
                <option value="mp4">MP4 (.mp4)</option>
                <option value="webm">WEBM (.webm) — Transparent for VP9</option>
                <option value="mov">MOV (.mov) — Transparent for ProRes</option>
                <option value="mkv">MKV (.mkv)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Update Rate (seconds)" />
              <input
                type="number"
                step="0.05"
                min="0"
                value={cr.updateRate ?? 0.2}
                onChange={(e) => onUpdateChatRenderField({ updateRate: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseFloat(e.target.value);
                  const cleanVal = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0.2;
                  onUpdateChatRenderField({ updateRate: cleanVal });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Seconds between scroll updates (<code className="text-gray-400">0</code> = every frame).
              </p>
            </div>
          </div>
        </SettingsCard>
      )}

      {showProfilesCard && (
        <SettingsCard
          title="Per-Game Resolution Profiles"
          description="Override Default Width × Height for specific Twitch categories (case-insensitive exact match). You can also edit profiles directly from live game badges on the Livestream Monitor."
          sectionBadge={badge}
        >
          {Array.isArray(cr.gameProfiles) && cr.gameProfiles.length > 0 ? (
            <div className="divide-y divide-white/[0.06] border border-white/[0.08] rounded-lg overflow-hidden bg-[#0c0c0e]">
              {(cr.gameProfiles as GameResolutionProfile[]).map((prof, pIdx) => (
                <div
                  key={`${prof.gameName}-${pIdx}`}
                  className="px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <Gamepad2 className="w-3.5 h-3.5 text-purple-400 shrink-0" />
                    <input
                      type="text"
                      value={prof.gameName}
                      onChange={(e) => {
                        const next = [...(cr.gameProfiles || [])];
                        next[pIdx] = { ...next[pIdx], gameName: e.target.value };
                        onUpdateChatRenderField({ gameProfiles: next });
                      }}
                      className="bg-[#141416] border border-white/10 rounded-md px-2.5 py-1 text-xs sm:text-sm font-medium text-white focus:outline-none focus:border-purple-500/60 w-full max-w-xs"
                    />
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-gray-500 font-mono">W</span>
                      <input
                        type="number"
                        min="100"
                        max="7680"
                        step="2"
                        value={prof.width}
                        onChange={(e) => {
                          const next = [...(cr.gameProfiles || [])];
                          next[pIdx] = { ...next[pIdx], width: e.target.value as any };
                          onUpdateChatRenderField({ gameProfiles: next });
                        }}
                        onBlur={(e) => {
                          const parsed = parseInt(e.target.value, 10);
                          const rawVal =
                            Number.isFinite(parsed) && parsed > 0
                              ? Math.max(100, Math.min(7680, parsed))
                              : 350;
                          const next = [...(cr.gameProfiles || [])];
                          next[pIdx] = {
                            ...next[pIdx],
                            width: rawVal % 2 !== 0 ? rawVal + 1 : rawVal,
                          };
                          onUpdateChatRenderField({ gameProfiles: next });
                        }}
                        className="w-20 bg-[#141416] border border-white/10 rounded-md px-2 py-1 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                    <span className="text-gray-600 font-mono text-xs">×</span>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-gray-500 font-mono">H</span>
                      <input
                        type="number"
                        min="100"
                        max="7680"
                        step="2"
                        value={prof.height}
                        onChange={(e) => {
                          const next = [...(cr.gameProfiles || [])];
                          next[pIdx] = { ...next[pIdx], height: e.target.value as any };
                          onUpdateChatRenderField({ gameProfiles: next });
                        }}
                        onBlur={(e) => {
                          const parsed = parseInt(e.target.value, 10);
                          const rawVal =
                            Number.isFinite(parsed) && parsed > 0
                              ? Math.max(100, Math.min(7680, parsed))
                              : 800;
                          const next = [...(cr.gameProfiles || [])];
                          next[pIdx] = {
                            ...next[pIdx],
                            height: rawVal % 2 !== 0 ? rawVal + 1 : rawVal,
                          };
                          onUpdateChatRenderField({ gameProfiles: next });
                        }}
                        className="w-20 bg-[#141416] border border-white/10 rounded-md px-2 py-1 text-xs font-mono tabular-nums text-white focus:outline-none focus:border-purple-500/60"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const next = (cr.gameProfiles || []).filter(
                          (_: unknown, i: number) => i !== pIdx
                        );
                        onUpdateChatRenderField({ gameProfiles: next });
                      }}
                      className="p-1.5 rounded-md hover:bg-red-500/15 text-gray-400 hover:text-red-400 transition-colors cursor-pointer"
                      title="Remove game profile"
                      aria-label={`Remove profile for ${prof.gameName}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-xs text-gray-500 bg-[#0c0c0e] border border-dashed border-white/10 rounded-lg px-3.5 py-2.5 tabular-nums">
              No per-game resolution profiles yet. All games currently use Default ({cr.width ?? 350}×{cr.height ?? 800}).
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-end gap-2.5 pt-1">
            <div className="flex-1 space-y-1">
              <FieldLabel label="Game / Category Name" />
              <input
                type="text"
                value={newProfileGameName}
                onChange={(e) => setNewProfileGameName(e.target.value)}
                placeholder="e.g. Just Chatting, Elden Ring, VALORANT"
                className={INPUT_CLASS}
              />
            </div>
            <div className="w-24 space-y-1">
              <FieldLabel label="Width" />
              <input
                type="number"
                min="100"
                max="7680"
                step="2"
                value={newProfileWidth}
                onChange={(e) => setNewProfileWidth(e.target.value)}
                className={MONO_INPUT_CLASS}
              />
            </div>
            <div className="w-24 space-y-1">
              <FieldLabel label="Height" />
              <input
                type="number"
                min="100"
                max="7680"
                step="2"
                value={newProfileHeight}
                onChange={(e) => setNewProfileHeight(e.target.value)}
                className={MONO_INPUT_CLASS}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                const trimmed = newProfileGameName.trim();
                if (!trimmed) {
                  onShowToast("Enter a Twitch game/category name first.", "error", "Game Profile");
                  return;
                }
                const rawW = parseInt(newProfileWidth, 10) || 350;
                const rawH = parseInt(newProfileHeight, 10) || 800;
                const clampedW = Math.max(100, Math.min(7680, rawW));
                const clampedH = Math.max(100, Math.min(7680, rawH));
                const evenW = clampedW % 2 !== 0 ? clampedW + 1 : clampedW;
                const evenH = clampedH % 2 !== 0 ? clampedH + 1 : clampedH;
                const existing: GameResolutionProfile[] = Array.isArray(cr.gameProfiles)
                  ? [...cr.gameProfiles]
                  : [];
                const idx = existing.findIndex(
                  (p) => p.gameName.trim().toLowerCase() === trimmed.toLowerCase()
                );
                if (idx >= 0) {
                  existing[idx] = { gameName: trimmed, width: evenW, height: evenH };
                } else {
                  existing.push({ gameName: trimmed, width: evenW, height: evenH });
                }
                onUpdateChatRenderField({ gameProfiles: existing });
                setNewProfileGameName("");
              }}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-purple-600/20 hover:bg-purple-600 text-purple-200 hover:text-white border border-purple-500/35 rounded-lg text-xs font-semibold transition-colors cursor-pointer shrink-0 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add / Update</span>
            </button>
          </div>
        </SettingsCard>
      )}

      {showSyncCard && (
        <SettingsCard
          title="Timeline Sync & Smoothing"
          description="Compensates for broadcaster encoder latency, integer VOD timestamp clumping, and multi-hour subathon clock drift."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Chat Sync — H.264 / 1080p (s)" />
              <input
                type="number"
                step="0.5"
                value={cr.syncOffset ?? -2.5}
                onChange={(e) => onUpdateChatRenderField({ syncOffset: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseFloat(e.target.value);
                  onUpdateChatRenderField({
                    syncOffset: Number.isFinite(parsed) ? parsed : -2.5,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Default: <code className="text-gray-400">-2.5s</code>. Negative shifts chat earlier.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Chat Sync — HEVC / 1440p (s)" />
              <input
                type="number"
                step="0.5"
                value={cr.syncOffsetHevc ?? -7.5}
                onChange={(e) => onUpdateChatRenderField({ syncOffsetHevc: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseFloat(e.target.value);
                  onUpdateChatRenderField({
                    syncOffsetHevc: Number.isFinite(parsed) ? parsed : -7.5,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Default: <code className="text-gray-400">-7.5s</code> for Enhanced Broadcasts.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Dispersion (Message Smoothing)" />
              <select
                value={
                  cr.dispersion === true || cr.dispersion === "on"
                    ? "on"
                    : cr.dispersion === false || cr.dispersion === "off"
                    ? "off"
                    : "smart"
                }
                onChange={(e) => onUpdateChatRenderField({ dispersion: e.target.value })}
                className={SELECT_CLASS}
              >
                <option value="smart">Smart (VOD Chat Only)</option>
                <option value="on">On (Always)</option>
                <option value="off">Off (Never)</option>
              </select>
              <p className="text-xs text-gray-500">
                Spreads out whole-second VOD chat timestamps.
              </p>
            </div>
          </div>

          <div className="pt-3 border-t border-white/[0.07]">
            <ToggleRow
              id="toggle-clock-drift"
              label="Auto-Compensate Clock Drift"
              flag="PDT / multi-hour sync"
              description="Corrects gradual wall-clock vs video PTS drift over long multi-hour broadcasts."
              checked={cr.autoCompensateClockDrift ?? true}
              onChange={(checked) =>
                onUpdateChatRenderField({ autoCompensateClockDrift: checked })
              }
            />
          </div>
        </SettingsCard>
      )}

      {showAdvancedDrawer && (
        <SettingsDrawer
          title="Advanced: Parallel Pipeline, Cache & Output Flags"
          description="ChatRenderCLI worker concurrency, sprite/GIF memory cap, and specialized output switches."
          sectionBadge={badge}
          summary={`jobs ${cr.jobs ?? 0} · cache ${cr.imageCacheMb ?? 256} MB`}
          isOpen={Boolean(openDrawers.render_advanced)}
          forceOpen={isSearching}
          onToggle={() => onToggleDrawer("render_advanced")}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Parallel Render Jobs" flag="-j / --jobs" />
              <input
                type="number"
                min="0"
                max="16"
                value={cr.jobs ?? 0}
                onChange={(e) => onUpdateChatRenderField({ jobs: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  onUpdateChatRenderField({
                    jobs: Number.isFinite(parsed) ? Math.max(0, Math.min(16, parsed)) : 0,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                <code className="text-gray-400">0</code> = Auto-scale by CPU core count (1–4 workers). Set 1–16 to override.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Image & GIF Cache Budget (MB)" flag="--image-cache-mb" />
              <input
                type="number"
                min="64"
                max="8192"
                step="64"
                value={cr.imageCacheMb ?? 256}
                onChange={(e) => onUpdateChatRenderField({ imageCacheMb: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  onUpdateChatRenderField({
                    imageCacheMb: Number.isFinite(parsed)
                      ? Math.max(64, Math.min(8192, parsed))
                      : 256,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Memory cap (64–8192 MB, default: 256 MB) for decoded animated emotes &amp; Giphy GIFs.
              </p>
            </div>
          </div>

          <div className="pt-3 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-3 gap-3">
            {[
              {
                key: "generateMask",
                label: "Separate Alpha Mask",
                flag: "--generate-mask",
                def: false,
              },
              {
                key: "sharpening",
                label: "Sub-Pixel Text Sharpening",
                flag: "--sharpening",
                def: false,
              },
              {
                key: "offline",
                label: "Offline Mode (No Asset Fetch)",
                flag: "--offline",
                def: false,
              },
            ].map((opt) => (
              <label
                key={opt.key}
                className="flex items-start gap-2.5 px-3 py-2.5 rounded-lg bg-[#0c0c0e] border border-white/[0.08] cursor-pointer hover:border-white/20 transition-colors"
              >
                <input
                  type="checkbox"
                  checked={cr[opt.key] ?? opt.def}
                  onChange={(e) =>
                    onUpdateChatRenderField({ [opt.key]: e.target.checked })
                  }
                  className="w-4 h-4 mt-0.5 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
                />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-gray-200">{opt.label}</span>
                  <span className="block text-[11px] font-mono text-gray-500">{opt.flag}</span>
                </span>
              </label>
            ))}
          </div>
        </SettingsDrawer>
      )}
    </div>
  );
};

const SCALE_FIELDS: Array<{ key: string; label: string; def: number }> = [
  { key: "scaleUsername", label: "Username", def: 1.0 },
  { key: "scaleEmote", label: "Emote", def: 1.0 },
  { key: "scaleBadge", label: "Badge", def: 1.0 },
  { key: "scaleEmoji", label: "Emoji", def: 1.0 },
  { key: "scaleAvatar", label: "Avatar", def: 1.0 },
  { key: "scaleVertical", label: "Vertical Spacing", def: 0.5 },
  { key: "scaleSidePadding", label: "Side Padding", def: 1.0 },
  { key: "scaleSectionHeight", label: "Section Height", def: 1.0 },
  { key: "scaleWordSpace", label: "Word Space", def: 1.0 },
  { key: "scaleEmoteSpace", label: "Emote Space", def: 1.0 },
  { key: "scaleHighlightStroke", label: "Highlight Stroke", def: 1.0 },
  { key: "scaleHighlightIndent", label: "Highlight Indent", def: 1.0 },
];

interface ChatAppearanceSectionProps {
  config: Config;
  cr: Record<string, any>;
  searchQuery: string;
  isSearching: boolean;
  openDrawers: Record<string, boolean>;
  onToggleDrawer: (key: string) => void;
  onUpdateChatRenderField: (patch: Record<string, any>) => void;
}

export const ChatAppearanceSection: React.FC<ChatAppearanceSectionProps> = ({
  config,
  cr,
  searchQuery,
  isSearching,
  openDrawers,
  onToggleDrawer,
  onUpdateChatRenderField,
}) => {
  const badge = isSearching ? "Chat Appearance" : undefined;

  const showColorsCard = matchesSearch(
    searchQuery,
    "colors typography background color alt background message highlight user color hex alpha font family size outline username style emoji vendor notocolor twemoji readable colors alternate backgrounds --outline"
  );
  const showOverlaysCard = matchesSearch(
    searchQuery,
    "live broadcast overlays enriched chat events predictions polls pinned chat hype train --prediction-mode --poll-mode --pinned-chat-mode --hype-train-mode sub resub gift replies first chatter announcements raids channel points hype chat bits power ups shared chat badge"
  );
  const showEmotesBadgesCard = matchesSearch(
    searchQuery,
    "emotes badges avatars giphy gifs 7tv bttv ffz unlisted max gif height chat badge filter bitmask --badge-filter broadcaster moderator vip subscriber predictions noaudio novideo prime gaming"
  );
  const showModerationCard = matchesSearch(
    searchQuery,
    "moderation roomstate user filtering highlight users ignore users banned words strikethrough replacedeleted hide clearmsg clear-all moderation-notices roomstate-notices"
  );
  const showScalingDrawer = matchesSearch(
    searchQuery,
    "advanced fine-grained layout element scaling scale username emote badge emoji avatar vertical side padding section height word space emote space highlight stroke indent --scale"
  );

  if (
    !showColorsCard &&
    !showOverlaysCard &&
    !showEmotesBadgesCard &&
    !showModerationCard &&
    !showScalingDrawer
  ) {
    return null;
  }

  const customizedScaleCount = SCALE_FIELDS.filter((f) => {
    const cur = parseFloat(String(cr[f.key] ?? f.def));
    return Number.isFinite(cur) && Math.abs(cur - f.def) > 0.001;
  }).length;

  return (
    <div className="space-y-4">
      {showColorsCard && (
        <SettingsCard
          title="Colors & Typography"
          description="Supports #RRGGBB or #AARRGGBB alpha hex values. Clicking any swatch edits RGB while preserving its alpha prefix."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <HexColorInput
              label="Background Color"
              value={cr.backgroundColor || "#111111"}
              fallback="#111111"
              placeholder="#111111 or #33000000"
              onChange={(val) => onUpdateChatRenderField({ backgroundColor: val })}
            />
            <HexColorInput
              label="Alt Background Color"
              value={cr.altBackgroundColor || "#191919"}
              fallback="#191919"
              placeholder="#191919"
              onChange={(val) => onUpdateChatRenderField({ altBackgroundColor: val })}
            />
            <HexColorInput
              label="Message Color"
              value={cr.messageColor || "#ffffff"}
              fallback="#ffffff"
              placeholder="#ffffff"
              onChange={(val) => onUpdateChatRenderField({ messageColor: val })}
            />
            <HexColorInput
              label="Highlight User Color"
              flag="--highlight-user-color"
              value={cr.highlightUserColor || "#3D1A52"}
              fallback="#3D1A52"
              placeholder="#3D1A52 or #C8FF0059"
              onChange={(val) => onUpdateChatRenderField({ highlightUserColor: val })}
            />
          </div>

          <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Font Family" />
              <input
                type="text"
                value={cr.font || "Inter Embedded"}
                onChange={(e) => onUpdateChatRenderField({ font: e.target.value })}
                placeholder="Inter Embedded"
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Font Size" />
              <input
                type="number"
                value={cr.fontSize ?? 24}
                onChange={(e) => onUpdateChatRenderField({ fontSize: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  onUpdateChatRenderField({
                    fontSize: Number.isFinite(parsed) && parsed > 0 ? parsed : 24,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Outline Size" />
              <input
                type="number"
                value={cr.outlineSize ?? 4}
                onChange={(e) => onUpdateChatRenderField({ outlineSize: e.target.value })}
                onBlur={(e) => {
                  const parsed = parseFloat(e.target.value);
                  onUpdateChatRenderField({
                    outlineSize: Number.isFinite(parsed) && parsed >= 0 ? parsed : 4,
                  });
                }}
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Username Font Style" />
              <select
                value={cr.usernameFontStyle || "bold"}
                onChange={(e) =>
                  onUpdateChatRenderField({ usernameFontStyle: e.target.value })
                }
                className={SELECT_CLASS}
              >
                <option value="normal">Normal</option>
                <option value="bold">Bold</option>
                <option value="italic">Italic</option>
                <option value="bolditalic">Bold Italic</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Message Font Style" />
              <select
                value={cr.messageFontStyle || "normal"}
                onChange={(e) =>
                  onUpdateChatRenderField({ messageFontStyle: e.target.value })
                }
                className={SELECT_CLASS}
              >
                <option value="normal">Normal</option>
                <option value="bold">Bold</option>
                <option value="italic">Italic</option>
                <option value="bolditalic">Bold Italic</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Emoji Vendor" />
              <select
                value={cr.emojiVendor || "notocolor"}
                onChange={(e) => onUpdateChatRenderField({ emojiVendor: e.target.value })}
                className={SELECT_CLASS}
              >
                <option value="notocolor">Google Noto Color (notocolor)</option>
                <option value="twemoji">Twitter Twemoji (twemoji)</option>
                <option value="system">OS System Font (system)</option>
                <option value="none">None (none)</option>
              </select>
            </div>
          </div>

          <div className="pt-3 border-t border-white/[0.07] grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {[
              {
                key: "readableColors",
                label: "Readable Username Colors",
                flag: "--readable-colors",
                def: true,
              },
              {
                key: "alternateBackgrounds",
                label: "Alternating Backgrounds",
                flag: "--alternate-backgrounds",
                def: false,
              },
              {
                key: "outline",
                label: "Text Drop-Shadow / Outline",
                flag: "--outline",
                def: false,
              },
            ].map((opt) => (
              <label
                key={opt.key}
                className="flex items-start gap-2.5 px-3 py-2 rounded-lg bg-[#0c0c0e] border border-white/[0.08] cursor-pointer hover:border-white/20 transition-colors"
              >
                <input
                  type="checkbox"
                  checked={cr[opt.key] ?? opt.def}
                  onChange={(e) =>
                    onUpdateChatRenderField({ [opt.key]: e.target.checked })
                  }
                  className="w-4 h-4 mt-0.5 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
                />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-gray-200">{opt.label}</span>
                  <span className="block text-[11px] font-mono text-gray-500">{opt.flag}</span>
                </span>
              </label>
            ))}
          </div>
        </SettingsCard>
      )}

      {showOverlaysCard && (
        <SettingsCard
          title="Live Broadcast Overlays & Enriched Events"
          description="Control Hermes overlay placement (StickyTop, ChatScroll, or Off) and IRCv3 rich chat cards."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {[
              {
                key: "predictionMode",
                label: "Predictions",
                flag: "--prediction-mode",
                desc: "Live odds & winning outcome",
                def: "StickyTop",
              },
              {
                key: "pollMode",
                label: "Polls",
                flag: "--poll-mode",
                desc: "Vote bars & percentages",
                def: "StickyTop",
              },
              {
                key: "pinnedChatMode",
                label: "Pinned Chat",
                flag: "--pinned-chat-mode",
                desc: "Mod pins & Hype pins",
                def: "StickyTop",
              },
              {
                key: "hypeTrainMode",
                label: "Hype Train",
                flag: "--hype-train-mode",
                desc: "Level progress & goal %",
                def: "ChatScroll",
              },
            ].map((item) => (
              <div key={item.key} className="space-y-1.5">
                <FieldLabel label={item.label} />
                <select
                  value={cr[item.key] || item.def}
                  onChange={(e) =>
                    onUpdateChatRenderField({ [item.key]: e.target.value })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="StickyTop">StickyTop (Pinned)</option>
                  <option value="ChatScroll">ChatScroll (Inline)</option>
                  <option value="Off">Off (Hidden)</option>
                </select>
                <p className="text-[11px] text-gray-500">{item.desc}</p>
              </div>
            ))}
          </div>

          <div className="pt-4 border-t border-white/[0.07] space-y-2.5">
            <div className="text-xs font-semibold text-gray-300">
              Enriched Chat &amp; Event Cards
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {[
                { key: "subMessages", label: "Sub, Resub & Gift Notices", flag: "--sub-messages" },
                { key: "replies", label: "Threaded Reply Headers", flag: "--replies" },
                { key: "firstChatter", label: "First-Time / Returning Chatter", flag: "--first-chatter" },
                { key: "announcements", label: "Moderator Announcements", flag: "--announcements" },
                { key: "raids", label: "Incoming & Outgoing Raids", flag: "--raids" },
                { key: "channelPoints", label: "Channel Point Redemptions", flag: "--channel-points" },
                { key: "hypeChat", label: "Paid Hype Chat Pills", flag: "--hype-chat" },
                { key: "powerUps", label: "Bits Power-Ups & Giant Emotes", flag: "--power-ups" },
                { key: "sharedChatBadge", label: "Shared Chat Source Badges", flag: "--shared-chat-badge" },
              ].map((opt) => (
                <label
                  key={opt.key}
                  className="flex items-start gap-2.5 px-3 py-2 rounded-lg bg-[#0c0c0e] border border-white/[0.08] cursor-pointer hover:border-white/20 transition-colors"
                >
                  <input
                    type="checkbox"
                    checked={cr[opt.key] ?? true}
                    onChange={(e) =>
                      onUpdateChatRenderField({ [opt.key]: e.target.checked })
                    }
                    className="w-4 h-4 mt-0.5 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-gray-200">{opt.label}</span>
                    <span className="block text-[11px] font-mono text-gray-500">{opt.flag}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        </SettingsCard>
      )}

      {showEmotesBadgesCard && (
        <SettingsCard
          title="Emotes, Badges, Avatars & Giphy"
          description="Third-party emote providers, Giphy GIF scaling, profile avatars, and per-badge visibility."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              { key: "stv", label: "7TV Emotes", def: true },
              { key: "bttv", label: "BTTV Emotes", def: true },
              { key: "ffz", label: "FFZ Emotes", def: true },
              { key: "allowUnlistedEmotes", label: "Unlisted Emotes", def: true },
              { key: "giphy", label: "Giphy GIFs", def: true },
              { key: "badges", label: "Chat Badges", def: true },
              { key: "avatars", label: "User Avatars", def: false },
            ].map((opt) => (
              <label
                key={opt.key}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#0c0c0e] border border-white/[0.08] cursor-pointer hover:border-white/20 transition-colors"
              >
                <input
                  type="checkbox"
                  checked={cr[opt.key] ?? opt.def}
                  onChange={(e) =>
                    onUpdateChatRenderField({ [opt.key]: e.target.checked })
                  }
                  className="w-4 h-4 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
                />
                <span className="text-xs font-medium text-gray-200 truncate">{opt.label}</span>
              </label>
            ))}
          </div>

          <div className="pt-3 border-t border-white/[0.07] max-w-xs space-y-1.5">
            <FieldLabel label="Max GIF Height (% of Chat Height)" flag="--gif-max-height-percent" />
            <input
              type="number"
              min="5"
              max="100"
              value={cr.gifMaxHeightPercent ?? 33}
              onChange={(e) =>
                onUpdateChatRenderField({ gifMaxHeightPercent: e.target.value })
              }
              onBlur={(e) => {
                const parsed = parseInt(e.target.value, 10);
                onUpdateChatRenderField({
                  gifMaxHeightPercent: Number.isFinite(parsed)
                    ? Math.max(5, Math.min(100, parsed))
                    : 33,
                });
              }}
              className={MONO_INPUT_CLASS}
            />
            <p className="text-xs text-gray-500">Caps Giphy GIF height (5–100%, default: 33%).</p>
          </div>

          <div className="pt-4 border-t border-white/[0.07]">
            <BadgeFilterCheckboxes
              value={Number(cr.badgeFilter ?? 0)}
              onChange={(nextMask) => onUpdateChatRenderField({ badgeFilter: nextMask })}
            />
          </div>
        </SettingsCard>
      )}

      {showModerationCard && (
        <SettingsCard
          title="Moderation & User Filtering"
          description="How bans, timeouts, deleted messages, room mode notices, and highlighted or ignored users appear."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Moderated Message Mode" flag="--moderation-mode" />
              <select
                value={cr.moderationMode || "Strikethrough"}
                onChange={(e) =>
                  onUpdateChatRenderField({ moderationMode: e.target.value })
                }
                className={SELECT_CLASS}
              >
                <option value="Strikethrough">Strikethrough (Dim + Red Strikethrough)</option>
                <option value="ReplaceDeleted">ReplaceDeleted (&lt;message deleted&gt;)</option>
                <option value="Hide">Hide (Remove from scroll when moderated)</option>
                <option value="Off">Off (Leave messages untouched)</option>
              </select>
              <p className="text-xs text-gray-500">
                Messages display normally until the timestamp a mod times out, bans, or deletes them.
              </p>
            </div>

            <div className="space-y-2 flex flex-col justify-center">
              {[
                {
                  key: "moderationNotices",
                  label: "Show Timeout / Ban System Lines",
                  flag: "--moderation-notices",
                  def: true,
                },
                {
                  key: "roomstateNotices",
                  label: "Show Roomstate Notices (Sub / Emote / Slow)",
                  flag: "--roomstate-notices",
                  def: true,
                },
                {
                  key: "clearAll",
                  label: "Wipe Active Screen on Mod /clear",
                  flag: "--clear-all",
                  def: false,
                },
              ].map((opt) => (
                <label
                  key={opt.key}
                  className="flex items-center gap-2.5 cursor-pointer group"
                >
                  <input
                    type="checkbox"
                    checked={cr[opt.key] ?? opt.def}
                    onChange={(e) =>
                      onUpdateChatRenderField({ [opt.key]: e.target.checked })
                    }
                    className="w-4 h-4 rounded border-white/20 bg-[#0c0c0e] accent-purple-500 shrink-0"
                  />
                  <span className="text-xs font-medium text-gray-300 group-hover:text-white transition-colors">
                    {opt.label}{" "}
                    <span className="text-[11px] font-mono text-gray-500">{opt.flag}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="pt-4 border-t border-white/[0.07] grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Highlight Users" flag="--highlight-users" />
              <input
                type="text"
                value={cr.highlightUsers || ""}
                onChange={(e) =>
                  onUpdateChatRenderField({ highlightUsers: e.target.value })
                }
                placeholder="moderator1, vip_friend"
                className={INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                {config.channels && config.channels.length > 0
                  ? `Auto-included: ${config.channels.map((c) => `@${c}`).join(", ")}.`
                  : "Monitored broadcaster is included automatically."}
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Ignore Users" flag="--ignore-users" />
              <input
                type="text"
                value={cr.ignoreUsers || ""}
                onChange={(e) =>
                  onUpdateChatRenderField({ ignoreUsers: e.target.value })
                }
                placeholder="nightbot, streamelements"
                className={INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">Comma-separated accounts to omit.</p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Banned Words" flag="--ban-words" />
              <input
                type="text"
                value={cr.bannedWords || ""}
                onChange={(e) =>
                  onUpdateChatRenderField({ bannedWords: e.target.value })
                }
                placeholder="spoiler1, word2"
                className={INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">Hides messages containing these substrings.</p>
            </div>
          </div>
        </SettingsCard>
      )}

      {showScalingDrawer && (
        <SettingsDrawer
          title="Advanced: Fine-Grained Layout & Element Scaling"
          description="12 multipliers relative to Font Size (1.0 = 100%, Vertical Spacing default = 0.5)."
          sectionBadge={badge}
          summary={
            customizedScaleCount > 0
              ? `${customizedScaleCount} customized`
              : "all defaults"
          }
          isOpen={Boolean(openDrawers.style_scaling)}
          forceOpen={isSearching}
          onToggle={() => onToggleDrawer("style_scaling")}
        >
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-gray-400">
              Adjust individual element sizes and spacing margins passed to <code className="text-gray-300">--scale-*</code> flags.
            </p>
            {customizedScaleCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  const resetPatch: Record<string, number> = {};
                  for (const f of SCALE_FIELDS) {
                    resetPatch[f.key] = f.def;
                  }
                  onUpdateChatRenderField(resetPatch);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 transition-colors cursor-pointer shrink-0"
              >
                <RotateCcw className="w-3 h-3" />
                Reset Defaults
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5">
            {SCALE_FIELDS.map((opt) => (
              <div key={opt.key} className="space-y-1">
                <FieldLabel label={opt.label} />
                <input
                  type="number"
                  step="0.05"
                  value={cr[opt.key] ?? opt.def}
                  onChange={(e) =>
                    onUpdateChatRenderField({ [opt.key]: e.target.value })
                  }
                  onBlur={(e) => {
                    const parsed = parseFloat(e.target.value);
                    onUpdateChatRenderField({
                      [opt.key]:
                        Number.isFinite(parsed) && parsed > 0 ? parsed : opt.def,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
              </div>
            ))}
          </div>
        </SettingsDrawer>
      )}
    </div>
  );
};
