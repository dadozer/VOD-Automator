import React from "react";
import {
  AlertTriangle,
  Film,
  FolderOpen,
  Play,
  RefreshCw,
  Trash2,
  Wrench,
} from "lucide-react";
import { vodApi } from "../../api/client";
import type {
  CompositorConfig,
  CompositorEncoder,
  CompositorEncoderProbeResult,
  CompositorLayoutSettings,
  CompositorLookaheadLevel,
  CompositorMultipassMode,
  CompositorRateControl,
  CompositorResolutionMode,
  CompositorSplitEncodeMode,
} from "../../types";
import {
  FieldLabel,
  MONO_INPUT_CLASS,
  SELECT_CLASS,
  SettingsCard,
  SettingsDrawer,
  ToggleRow,
  ToggleSwitch,
  matchesSearch,
} from "./SettingsPrimitives";

interface CompositorExportSectionProps {
  comp: CompositorConfig;
  encoderProbe: CompositorEncoderProbeResult | null;
  isProbingEncoders: boolean;
  searchQuery: string;
  isSearching: boolean;
  openDrawers: Record<string, boolean>;
  onToggleDrawer: (key: string) => void;
  onUpdateCompositorField: (patch: Partial<CompositorConfig>) => void;
  onUpdateCompositorDefaultLayout: (patch: Partial<CompositorLayoutSettings>) => void;
  onRefreshEncoderProbe: () => void;
  onJumpToStorage: () => void;
  onShowToast: (text: string, type?: "success" | "info" | "error", title?: string) => void;
}

export const CompositorExportSection: React.FC<CompositorExportSectionProps> = ({
  comp,
  encoderProbe,
  isProbingEncoders,
  searchQuery,
  isSearching,
  openDrawers,
  onToggleDrawer,
  onUpdateCompositorField,
  onUpdateCompositorDefaultLayout,
  onRefreshEncoderProbe,
  onJumpToStorage,
  onShowToast,
}) => {
  const badge = isSearching ? "Compositor & Export" : undefined;

  const showEncodingCard = matchesSearch(
    searchQuery,
    "encoding concurrency defaults video encoder hevc_nvenc av1_nvenc h264_nvenc amf qsv libx265 libx264 output resolution match source 1440p 1080p rate control vbr cq crf target bitrate max bitrate mbps encoder preset p4 p5 p6 p7 max concurrent gpu jobs"
  );
  const showPipelineCard = matchesSearch(
    searchQuery,
    "pipeline behavior mp4 faststart -movflags +faststart serialize chat render gpu compositor auto-delete source gameplay rendered chat videos verified composite"
  );
  const showPlacementCard = matchesSearch(
    searchQuery,
    "default chat placement per-game compositor profiles overlay side by side anchor top right bottom left height percent margins offset x y"
  );
  const showYoutubeCard = matchesSearch(
    searchQuery,
    "youtube title metadata sidecar .youtube.txt template description default tags stream counter placeholders"
  );
  const showHardwareDrawer = matchesSearch(
    searchQuery,
    "advanced nvenc quality tuning gpu hardware acceleration diagnostics nvdec decode multi-nvenc split-frame encoding split strips multipass fullres qres 10-bit main10 p010le lookahead rc-lookahead lookahead_level aq-strength adaptive quantization b-frames bf max qp qmax fast motion high-motion sweet spot ffmpeg hardware encoder capabilities probe vp9 alpha"
  );

  if (
    !showEncodingCard &&
    !showPipelineCard &&
    !showPlacementCard &&
    !showYoutubeCard &&
    !showHardwareDrawer
  ) {
    return null;
  }

  return (
    <div className="space-y-4">
      {showEncodingCard && (
        <SettingsCard
          title="Encoding & Concurrency Defaults"
          description={
            <>
              Broadcast audio is always stream-copied losslessly (
              <code className="text-gray-300">-c:a copy</code>). Export destination:{" "}
              <code className="text-gray-300 font-mono">{comp.exportPath || "exports"}</code>{" "}
              <button
                type="button"
                onClick={onJumpToStorage}
                className="text-purple-400 hover:text-purple-300 underline underline-offset-2 cursor-pointer"
              >
                Change folder
              </button>
            </>
          }
          sectionBadge={badge}
          headerRight={
            <button
              type="button"
              onClick={() => {
                vodApi
                  .openExportFolder()
                  .then((r) =>
                    onShowToast(
                      r.success ? `Opened export folder: ${r.folderPath}` : r.error || "Unavailable",
                      r.success ? "info" : "error",
                      "Export Folder"
                    )
                  )
                  .catch(() => {});
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 cursor-pointer whitespace-nowrap"
            >
              <FolderOpen className="w-3.5 h-3.5 text-purple-400" />
              <span>Open Exports</span>
            </button>
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Video Encoder" />
              <select
                value={comp.encoder}
                onChange={(e) =>
                  onUpdateCompositorField({ encoder: e.target.value as CompositorEncoder })
                }
                className={SELECT_CLASS}
              >
                <option value="hevc_nvenc">NVIDIA NVENC HEVC (hevc_nvenc)</option>
                <option value="av1_nvenc">NVIDIA NVENC AV1 (av1_nvenc)</option>
                <option value="h264_nvenc">NVIDIA NVENC H.264 (h264_nvenc)</option>
                <option value="hevc_amf">AMD AMF HEVC (hevc_amf)</option>
                <option value="h264_amf">AMD AMF H.264 (h264_amf)</option>
                <option value="hevc_qsv">Intel QSV HEVC (hevc_qsv)</option>
                <option value="h264_qsv">Intel QSV H.264 (h264_qsv)</option>
                <option value="libx265">CPU Software HEVC (libx265)</option>
                <option value="libx264">CPU Software H.264 (libx264)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Output Resolution" />
              <select
                value={comp.resolutionMode}
                onChange={(e) =>
                  onUpdateCompositorField({
                    resolutionMode: e.target.value as CompositorResolutionMode,
                  })
                }
                className={SELECT_CLASS}
              >
                <option value="match_source">Match Source VOD (Default)</option>
                <option value="force_1440p">Force 2560×1440 (YouTube 1440p)</option>
                <option value="force_1080p">Force 1920×1080</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Max Concurrent GPU Jobs" />
              <select
                value={comp.maxConcurrentJobs}
                onChange={(e) =>
                  onUpdateCompositorField({
                    maxConcurrentJobs: parseInt(e.target.value, 10) || 1,
                  })
                }
                className={`${SELECT_CLASS} font-mono tabular-nums`}
              >
                <option value={1}>1 job at a time (Default)</option>
                <option value={2}>2 parallel jobs (2× NVENC)</option>
                <option value={3}>3 parallel jobs (3× NVENC — RTX 5090)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Rate Control" />
              <select
                value={comp.rateControl}
                onChange={(e) =>
                  onUpdateCompositorField({
                    rateControl: e.target.value as CompositorRateControl,
                  })
                }
                className={SELECT_CLASS}
              >
                <option value="vbr">VBR Target Bitrate (Default)</option>
                <option value="cq">Constant Quality (CQ / CRF)</option>
              </select>
            </div>

            {comp.rateControl === "vbr" ? (
              <>
                <div className="space-y-1.5">
                  <FieldLabel label="Target Bitrate (Mbps)" />
                  <input
                    type="number"
                    min={2}
                    max={120}
                    step={1}
                    value={comp.bitrateMbps}
                    onChange={(e) =>
                      onUpdateCompositorField({
                        bitrateMbps: parseFloat(e.target.value) || 20,
                      })
                    }
                    className={MONO_INPUT_CLASS}
                  />
                </div>
                <div className="space-y-1.5">
                  <FieldLabel label="Max Bitrate (Mbps)" />
                  <input
                    type="number"
                    min={2}
                    max={200}
                    step={1}
                    value={comp.maxBitrateMbps}
                    onChange={(e) =>
                      onUpdateCompositorField({
                        maxBitrateMbps: parseFloat(e.target.value) || 28,
                      })
                    }
                    className={MONO_INPUT_CLASS}
                  />
                </div>
              </>
            ) : (
              <div className="space-y-1.5">
                <FieldLabel label="CQ / CRF Quality Level" />
                <input
                  type="number"
                  min={10}
                  max={42}
                  value={comp.cqLevel}
                  onChange={(e) =>
                    onUpdateCompositorField({
                      cqLevel: parseInt(e.target.value, 10) || 20,
                    })
                  }
                  className={MONO_INPUT_CLASS}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <FieldLabel label="Encoder Preset" />
              <select
                value={comp.preset}
                onChange={(e) => onUpdateCompositorField({ preset: e.target.value })}
                className={SELECT_CLASS}
              >
                <option value="p4">p4 (NVENC Fast HQ)</option>
                <option value="p5">p5 (NVENC Slow HQ)</option>
                <option value="p6">p6 (NVENC Slower HQ — Recommended)</option>
                <option value="p7">p7 (NVENC Max Quality)</option>
                <option value="fast">fast (CPU / QSV)</option>
                <option value="medium">medium (CPU / QSV)</option>
                <option value="quality">quality (AMD AMF)</option>
              </select>
            </div>
          </div>
        </SettingsCard>
      )}

      {showPipelineCard && (
        <SettingsCard
          title="Pipeline Behavior"
          description="Control MP4 finalization, worker serialization, and automatic source cleanup."
          sectionBadge={badge}
        >
          <div className="divide-y divide-white/[0.06]">
            <ToggleRow
              id="toggle-faststart"
              label="MP4 Faststart"
              flag="-movflags +faststart"
              description="Relocates the MP4 index to the front after encoding so YouTube can start processing mid-upload. Disable to skip the post-encode rewrite pass on multi-hour exports."
              checked={comp.fastStart !== false}
              onChange={(checked) => onUpdateCompositorField({ fastStart: checked })}
            />
            <ToggleRow
              id="toggle-serialize"
              label="Serialize Chat Render & GPU Compositor"
              flag="Recommended"
              description="Runs one heavy job at a time and finishes compositing Segment A before rendering chat for Segment B to avoid CPU, RAM, and NVMe contention."
              checked={comp.serializeWithChatRender !== false}
              onChange={(checked) =>
                onUpdateCompositorField({ serializeWithChatRender: checked })
              }
            />
            <ToggleRow
              id="toggle-autodelete"
              label="Auto-delete source gameplay & rendered chat videos after verified composite"
              description={
                <>
                  Verifies output duration via <code className="text-gray-300">ffprobe</code> before removing source videos; raw chat <code className="text-gray-300">.json</code> archives are always preserved. Can be overridden live on any running composite task card.
                </>
              }
              checked={Boolean(comp.autoDeleteInputs)}
              onChange={(checked) => onUpdateCompositorField({ autoDeleteInputs: checked })}
              tone="amber"
            />
          </div>
        </SettingsCard>
      )}

      {showPlacementCard && (
        <SettingsCard
          title="Default Chat Placement & Per-Game Profiles"
          description="Global fallback layout used when a game does not have a saved Compositor profile. Fine-tune per-game profiles with real-frame previews inside the Video Compositor tab."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Default Mode" />
              <select
                value={comp.defaultLayout.layoutMode}
                onChange={(e) =>
                  onUpdateCompositorDefaultLayout({
                    layoutMode: e.target.value === "side_by_side" ? "side_by_side" : "overlay",
                  })
                }
                className={SELECT_CLASS}
              >
                <option value="overlay">Transparent Overlay</option>
                <option value="side_by_side">Side-by-Side Canvas</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Default Anchor" />
              <select
                value={comp.defaultLayout.anchor}
                onChange={(e) =>
                  onUpdateCompositorDefaultLayout({ anchor: e.target.value as any })
                }
                className={SELECT_CLASS}
              >
                <option value="top-right">Top Right</option>
                <option value="top-left">Top Left</option>
                <option value="center-right">Center Right</option>
                <option value="center-left">Center Left</option>
                <option value="bottom-right">Bottom Right</option>
                <option value="bottom-left">Bottom Left</option>
                <option value="custom">Custom X / Y</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Default Height (%)" />
              <input
                type="number"
                min={15}
                max={100}
                value={comp.defaultLayout.heightPercent}
                onChange={(e) =>
                  onUpdateCompositorDefaultLayout({
                    heightPercent: parseFloat(e.target.value) || 65,
                  })
                }
                className={MONO_INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Margins X / Y (px)" />
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="number"
                  value={comp.defaultLayout.offsetX}
                  onChange={(e) =>
                    onUpdateCompositorDefaultLayout({
                      offsetX: parseInt(e.target.value, 10) || 0,
                    })
                  }
                  className={MONO_INPUT_CLASS}
                  aria-label="Margin X"
                />
                <input
                  type="number"
                  value={comp.defaultLayout.offsetY}
                  onChange={(e) =>
                    onUpdateCompositorDefaultLayout({
                      offsetY: parseInt(e.target.value, 10) || 0,
                    })
                  }
                  className={MONO_INPUT_CLASS}
                  aria-label="Margin Y"
                />
              </div>
            </div>
          </div>

          {comp.gameProfiles.length > 0 && (
            <div className="pt-3 border-t border-white/[0.07] space-y-2">
              <div className="text-xs font-semibold text-gray-300 tabular-nums">
                Saved Per-Game Compositor Profiles ({comp.gameProfiles.length})
              </div>
              <div className="divide-y divide-white/[0.06] border border-white/[0.08] rounded-lg overflow-hidden bg-[#0c0c0e]">
                {comp.gameProfiles.map((prof) => (
                  <div
                    key={prof.gameName}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-white truncate">
                        {prof.gameName}
                      </div>
                      <div className="text-xs text-gray-400 font-mono tabular-nums">
                        {prof.layoutMode === "side_by_side"
                          ? `Side-by-Side (${prof.sideBySideChatSide}, ${prof.sideBySideGameFit})`
                          : `Overlay · ${prof.anchor} (${prof.offsetX}, ${prof.offsetY}) · ${
                              prof.scaleMode === "height_percent"
                                ? `${prof.heightPercent}% height`
                                : prof.scaleMode === "native"
                                ? "Native 1:1"
                                : `${prof.scalePercent}% scale`
                            }`}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateCompositorField({
                          gameProfiles: comp.gameProfiles.filter(
                            (p) => p.gameName !== prof.gameName
                          ),
                        })
                      }
                      className="p-1.5 rounded-md text-gray-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                      title="Remove profile"
                      aria-label={`Remove compositor profile for ${prof.gameName}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </SettingsCard>
      )}

      {showYoutubeCard && (
        <SettingsCard
          title="YouTube Title & Metadata Sidecar"
          description={
            comp.enableYoutubeMetadata !== false
              ? "Automatically assemble YouTube titles, stream/game counters, and optional .youtube.txt sidecar files alongside composite exports."
              : "Disabled — composite exports still use [Broadcaster] - [MMDD]-[Segment] - [Game] filenames without generating .youtube.txt sidecars or updating counters."
          }
          sectionBadge={badge}
          headerRight={
            <ToggleSwitch
              id="toggle-youtube-meta"
              checked={comp.enableYoutubeMetadata !== false}
              onChange={(checked) =>
                onUpdateCompositorField({ enableYoutubeMetadata: checked })
              }
              ariaLabel="YouTube Title and Metadata Sidecar"
            />
          }
        >
          {comp.enableYoutubeMetadata !== false && (
            <div className="pt-3 border-t border-white/[0.07] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs text-gray-400">
                  Placeholders:{" "}
                  <code className="text-gray-300">{"{CustomTitle}"}</code>,{" "}
                  <code className="text-gray-300">{"{Streamer}"}</code>,{" "}
                  <code className="text-gray-300">{"{StreamNumber}"}</code>,{" "}
                  <code className="text-gray-300">{"{GameLabel}"}</code>,{" "}
                  <code className="text-gray-300">{"{GameStreamNumber}"}</code>,{" "}
                  <code className="text-gray-300">{"{Date}"}</code>
                </p>
                <label className="inline-flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={comp.writeMetadataSidecar}
                    onChange={(e) =>
                      onUpdateCompositorField({ writeMetadataSidecar: e.target.checked })
                    }
                    className="w-4 h-4 rounded accent-purple-500"
                  />
                  <span>Write .youtube.txt by default</span>
                </label>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Title Template" />
                <input
                  type="text"
                  value={comp.titleTemplate}
                  onChange={(e) =>
                    onUpdateCompositorField({ titleTemplate: e.target.value })
                  }
                  className={MONO_INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Description Template" />
                <textarea
                  rows={4}
                  value={comp.descriptionTemplate}
                  onChange={(e) =>
                    onUpdateCompositorField({ descriptionTemplate: e.target.value })
                  }
                  className={`${MONO_INPUT_CLASS} text-xs`}
                />
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Default Tags" />
                <input
                  type="text"
                  value={comp.defaultTags}
                  onChange={(e) =>
                    onUpdateCompositorField({ defaultTags: e.target.value })
                  }
                  className={MONO_INPUT_CLASS}
                />
              </div>
            </div>
          )}
        </SettingsCard>
      )}

      {showHardwareDrawer && (
        <SettingsDrawer
          title="Advanced: NVENC Quality Tuning & GPU Hardware"
          description="10-bit HEVC, multipass, lookahead, AQ strength, B-frames, Max QP cap, NVDEC, split-frame strips, and encoder diagnostics."
          sectionBadge={badge}
          summary={[
            comp.nvenc10Bit !== false ? "10-bit" : "8-bit",
            comp.nvencMultipass || "fullres",
            `LA ${comp.nvencLookahead ?? 32}`,
            (comp.nvencMaxQp ?? 20) > 0 ? `QMax ${comp.nvencMaxQp ?? 20}` : "QMax off",
          ].join(" · ")}
          isOpen={Boolean(openDrawers.compositor_hw)}
          forceOpen={isSearching}
          onToggle={() => onToggleDrawer("compositor_hw")}
        >
          {/* Fast-Motion NVENC Quality Tuning */}
          <div className="space-y-4 pb-4 border-b border-white/[0.07]">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5 min-w-0">
                <div className="text-xs font-semibold text-gray-200">
                  Fast-Motion Quality &amp; Generation-Loss Controls (NVENC / 10-bit)
                </div>
                <p className="text-xs text-gray-400">
                  Minimizes re-encoding blockiness on high-motion gameplay while preserving zero-copy CUDA VRAM throughput.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  onUpdateCompositorField({
                    rateControl: "cq",
                    cqLevel: 14,
                    preset: "p6",
                    nvencMultipass: "fullres",
                    nvenc10Bit: true,
                    nvencLookahead: 32,
                    nvencLookaheadLevel: "2",
                    nvencAqStrength: 10,
                    nvencBFrames: 2,
                    nvencMaxQp: 20,
                  });
                  onShowToast(
                    "Applied High-Motion Sweet Spot (CQ 14, p6, 10-bit, fullres, LA 32, AQ 10, BF 2, QMax 20). Click Save Settings to persist.",
                    "info",
                    "Compositor Tuning"
                  );
                }}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600/20 hover:bg-purple-600/30 text-purple-200 border border-purple-500/35 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Apply High-Motion Sweet Spot
              </button>
            </div>

            <ToggleRow
              id="toggle-nvenc-10bit"
              label="10-bit HEVC / AV1 Output"
              flag="-profile:v main10 · p010le"
              description="Converts frames to 10-bit in GPU VRAM right after overlay_cuda for 4× internal precision, reducing dark-scene blocking and generation loss (YouTube native). Automatically falls back to 8-bit if unsupported."
              checked={comp.nvenc10Bit !== false}
              onChange={(checked) => onUpdateCompositorField({ nvenc10Bit: checked })}
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <FieldLabel label="Multipass Mode" flag="-multipass" />
                <select
                  value={comp.nvencMultipass || "fullres"}
                  onChange={(e) =>
                    onUpdateCompositorField({
                      nvencMultipass: e.target.value as CompositorMultipassMode,
                    })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="fullres">Full-Res 2-Pass (Recommended)</option>
                  <option value="qres">Quarter-Res 2-Pass (Faster)</option>
                  <option value="disabled">Disabled (Single Pass)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Lookahead Frames" flag="-rc-lookahead" />
                <input
                  type="number"
                  min={0}
                  max={32}
                  step={1}
                  value={comp.nvencLookahead ?? 32}
                  onChange={(e) => {
                    const parsed = parseInt(e.target.value, 10);
                    onUpdateCompositorField({
                      nvencLookahead: Number.isFinite(parsed) ? parsed : 0,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
                <p className="text-[11px] text-gray-500">0–32 frames (32 ≈ 0.53s at 60fps; 0 disables)</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Lookahead Level" flag="-lookahead_level" />
                <select
                  value={comp.nvencLookaheadLevel || "2"}
                  onChange={(e) =>
                    onUpdateCompositorField({
                      nvencLookaheadLevel: e.target.value as CompositorLookaheadLevel,
                    })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="auto">Driver Auto (Omit flag)</option>
                  <option value="0">Level 0 (Fastest)</option>
                  <option value="1">Level 1 (Balanced)</option>
                  <option value="2">Level 2 (Recommended — RTX 40/50)</option>
                  <option value="3">Level 3 (Max Accuracy)</option>
                </select>
                <p className="text-[11px] text-gray-500">Auto-skipped on older FFmpeg / pre-Ada GPUs</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="AQ Strength" flag="-aq-strength" />
                <input
                  type="number"
                  min={1}
                  max={15}
                  step={1}
                  value={comp.nvencAqStrength ?? 10}
                  onChange={(e) => {
                    const parsed = parseInt(e.target.value, 10);
                    onUpdateCompositorField({
                      nvencAqStrength: Number.isFinite(parsed) ? parsed : 10,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
                <p className="text-[11px] text-gray-500">1–15 (NVENC default 8; 10–12 sharpens motion)</p>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="B-Frames" flag="-bf" />
                <select
                  value={comp.nvencBFrames ?? 2}
                  onChange={(e) =>
                    onUpdateCompositorField({
                      nvencBFrames: parseInt(e.target.value, 10),
                    })
                  }
                  className={SELECT_CLASS}
                >
                  <option value={0}>0 (No B-frames — Lowest compression)</option>
                  <option value={1}>1 B-frame</option>
                  <option value={2}>2 B-frames (Recommended for fast motion)</option>
                  <option value={3}>3 B-frames (Standard pyramid)</option>
                  <option value={4}>4 B-frames (Max compression)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <FieldLabel label="Max QP Cap" flag="-qmax" />
                <input
                  type="number"
                  min={0}
                  max={42}
                  step={1}
                  value={comp.nvencMaxQp ?? 20}
                  onChange={(e) => {
                    const parsed = parseInt(e.target.value, 10);
                    onUpdateCompositorField({
                      nvencMaxQp: Number.isFinite(parsed) ? parsed : 0,
                    });
                  }}
                  className={MONO_INPUT_CLASS}
                />
                <p className="text-[11px] text-gray-500">0 = uncapped; 18–22 blocks B-frame macroblock spikes</p>
              </div>
            </div>
          </div>

          <div className="divide-y divide-white/[0.06]">
            <ToggleRow
              id="toggle-nvdec"
              label="Use NVDEC GPU decode for gameplay stream"
              description="Hardware-decodes gameplay frames into CUDA memory (falls back cleanly to CPU decode if needed)."
              checked={comp.useHwDecode}
              onChange={(checked) => onUpdateCompositorField({ useHwDecode: checked })}
            />
            <div className="py-3 space-y-3">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-0.5">
                  <label
                    htmlFor="toggle-split-encode"
                    className="text-sm font-medium text-gray-200 cursor-pointer"
                  >
                    Multi-NVENC Split-Frame Encoding (1440p+ HEVC / AV1)
                  </label>
                  <p className="text-xs text-gray-400">
                    Splits each frame across multiple hardware NVENC engines on RTX 4080/4090/5090 GPUs.
                  </p>
                </div>
                <ToggleSwitch
                  id="toggle-split-encode"
                  checked={comp.useSplitFrameEncode}
                  onChange={(checked) =>
                    onUpdateCompositorField({ useSplitFrameEncode: checked })
                  }
                  ariaLabel="Multi-NVENC Split-Frame Encoding"
                />
              </div>

              {comp.useSplitFrameEncode && (
                <div className="max-w-sm space-y-1.5">
                  <FieldLabel label="Split Strips Mode" />
                  <select
                    value={comp.splitEncodeMode || "3"}
                    onChange={(e) =>
                      onUpdateCompositorField({
                        splitEncodeMode: e.target.value as CompositorSplitEncodeMode,
                      })
                    }
                    className={SELECT_CLASS}
                  >
                    <option value="3">3 Strips (RTX 5090 / 3× NVENC, auto-fallback)</option>
                    <option value="2">2 Strips (RTX 4080/4090 / 2× NVENC)</option>
                    <option value="forced">Driver Forced (Auto Strip Count)</option>
                    <option value="auto">Driver Auto (4K+ Only)</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          <div className="pt-4 border-t border-white/[0.07] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-gray-200">
                  FFmpeg Hardware Encoder Capabilities
                </div>
                {encoderProbe && (
                  <div className="text-xs font-mono text-gray-400 mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <span>
                      VP9 Alpha:{" "}
                      <span
                        className={
                          encoderProbe.supportsVp9Alpha ? "text-emerald-400" : "text-amber-400"
                        }
                      >
                        {encoderProbe.supportsVp9Alpha ? "Available" : "Missing"}
                      </span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Split-Frame:{" "}
                      <span
                        className={
                          encoderProbe.supportsSplitFrameEncode
                            ? "text-emerald-400"
                            : "text-gray-400"
                        }
                      >
                        {encoderProbe.supportsSplitFrameEncode ? "Supported" : "Not detected"}
                      </span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      10-bit HEVC:{" "}
                      <span
                        className={
                          encoderProbe.supportsHevc10Bit ? "text-emerald-400" : "text-gray-400"
                        }
                      >
                        {encoderProbe.supportsHevc10Bit ? "Supported" : "Not detected"}
                      </span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Lookahead Level:{" "}
                      <span
                        className={
                          encoderProbe.supportsLookaheadLevel ? "text-emerald-400" : "text-gray-400"
                        }
                      >
                        {encoderProbe.supportsLookaheadLevel ? "Supported" : "Not detected"}
                      </span>
                    </span>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={onRefreshEncoderProbe}
                disabled={isProbingEncoders}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isProbingEncoders ? "animate-spin" : ""}`} />
                <span>{isProbingEncoders ? "Probing..." : "Re-Probe Hardware"}</span>
              </button>
            </div>

            {encoderProbe ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-xs">
                {encoderProbe.encoders.map((enc) => (
                  <div
                    key={enc.id}
                    className={`px-3 py-2 rounded-lg border flex items-center justify-between ${
                      enc.available
                        ? "bg-[#0c0c0e] border-white/10 text-gray-200"
                        : "bg-[#0c0c0e]/40 border-white/5 text-gray-500"
                    }`}
                  >
                    <span className="truncate">{enc.id}</span>
                    <span className={enc.available ? "text-emerald-400" : "text-gray-600"}>
                      {enc.available ? "Ready" : "N/A"}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-xs text-gray-500 font-mono">
                {isProbingEncoders
                  ? "Probing FFmpeg encoders..."
                  : "Click Re-Probe Hardware to inspect available GPU encoders."}
              </div>
            )}
          </div>
        </SettingsDrawer>
      )}
    </div>
  );
};

interface ToolsMaintenanceSectionProps {
  isResetting: boolean;
  searchQuery: string;
  isSearching: boolean;
  onOpenChatRendererTab: () => void;
  onOpenRecoverFolderModal: () => void;
  onRequestReboot: () => void;
}

export const ToolsMaintenanceSection: React.FC<ToolsMaintenanceSectionProps> = ({
  isResetting,
  searchQuery,
  isSearching,
  onOpenChatRendererTab,
  onOpenRecoverFolderModal,
  onRequestReboot,
}) => {
  const badge = isSearching ? "Tools & Maintenance" : undefined;

  const showManualRender = matchesSearch(
    searchQuery,
    "manual chat render studio preview test pipeline json standalone batch render tool"
  );
  const showRecovery = matchesSearch(
    searchQuery,
    "folder video recovery scan stitch uncompiled raw segment files interrupted session tool"
  );
  const showReset = matchesSearch(
    searchQuery,
    "emergency reset reboot program abort ffmpeg stitches chat renders clear task queue maintenance"
  );

  if (!showManualRender && !showRecovery && !showReset) {
    return null;
  }

  return (
    <div className="space-y-4">
      {showManualRender && (
        <SettingsCard
          title="Chat Renderer Studio"
          description="Open the dedicated Chat Renderer tab to preview styles with static PNGs or 5-second clips, test VOD frame overlays, override settings per job, and queue multi-file batch renders."
          sectionBadge={badge}
          headerRight={
            <button
              type="button"
              onClick={onOpenChatRendererTab}
              className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Open Chat Renderer</span>
            </button>
          }
        >
          <div className="flex items-center gap-2 text-xs text-gray-500">
            <Film className="w-3.5 h-3.5 text-purple-400 shrink-0" />
            <span>Global rendering defaults configured in Settings automatically seed the Chat Renderer Studio.</span>
          </div>
        </SettingsCard>
      )}

      {showRecovery && (
        <SettingsCard
          title="Folder Video Recovery"
          description="Manually scan and stitch uncompiled raw sequence chunks inside an existing recording folder if a previous session was interrupted."
          sectionBadge={badge}
          headerRight={
            <button
              type="button"
              onClick={onOpenRecoverFolderModal}
              className="flex items-center gap-2 px-4 py-2 bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 hover:border-purple-500/30 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Wrench className="w-3.5 h-3.5 text-purple-400" />
              <span>Recover Folder Video...</span>
            </button>
          }
        >
          <div className="text-xs text-gray-500">
            Reads <code className="text-gray-400">session_manifest.json</code> and raw{" "}
            <code className="text-gray-400">seq_*.ts</code> / <code className="text-gray-400">vod_seq_*.ts</code> files without touching already-compiled MP4s.
          </div>
        </SettingsCard>
      )}

      {showReset && (
        <SettingsCard
          title="Emergency Reset"
          description="Immediately aborts all active FFmpeg stitches, chat renders, and recording sessions, and clears the task queue."
          sectionBadge={badge}
          tone="danger"
          headerRight={
            <button
              type="button"
              disabled={isResetting}
              onClick={onRequestReboot}
              className={`flex items-center gap-2 px-4 py-2 bg-red-500/15 text-red-300 border border-red-500/35 rounded-lg text-xs font-semibold hover:bg-red-600 hover:text-white transition-colors cursor-pointer whitespace-nowrap ${
                isResetting ? "opacity-75 cursor-wait" : ""
              }`}
            >
              {isResetting ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5" />
              )}
              <span>{isResetting ? "Rebooting..." : "Reboot Program"}</span>
            </button>
          }
        >
          <div className="text-xs text-red-300/75">
            Active recordings in progress will stop immediately; saved configuration is preserved.
          </div>
        </SettingsCard>
      )}
    </div>
  );
};
