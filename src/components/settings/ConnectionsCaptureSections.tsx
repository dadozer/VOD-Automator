import React, { useState } from "react";
import {
  Clock,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  HelpCircle,
  Key,
  MessageSquare,
} from "lucide-react";
import { vodApi } from "../../api/client";
import type { CompositorConfig, Config } from "../../types";
import { cleanChannel } from "../../utils/formatters";
import {
  FieldLabel,
  INPUT_CLASS,
  MONO_INPUT_CLASS,
  SettingsCard,
  SettingsDrawer,
  ToggleRow,
  ToggleSwitch,
  matchesSearch,
} from "./SettingsPrimitives";

interface ConnectionsStorageSectionProps {
  config: Config;
  comp: CompositorConfig;
  channelsInput: string;
  searchQuery: string;
  isSearching: boolean;
  openDrawers: Record<string, boolean>;
  onToggleDrawer: (key: string) => void;
  onSetDrawerOpen: (key: string, open: boolean) => void;
  onChannelsInputChange: (raw: string) => void;
  onUpdateDraftConfig: (next: Config) => void;
  onUpdateCompositorField: (patch: Partial<CompositorConfig>) => void;
  onOpenFolder: (folderPath?: string) => void;
  onShowToast: (text: string, type?: "success" | "info" | "error", title?: string) => void;
}

export const ConnectionsStorageSection: React.FC<ConnectionsStorageSectionProps> = ({
  config,
  comp,
  channelsInput,
  searchQuery,
  isSearching,
  openDrawers,
  onToggleDrawer,
  onSetDrawerOpen,
  onChannelsInputChange,
  onUpdateDraftConfig,
  onUpdateCompositorField,
  onOpenFolder,
  onShowToast,
}) => {
  const [showOAuthToken, setShowOAuthToken] = useState<boolean>(false);
  const badge = isSearching ? "Connections & Storage" : undefined;

  const showAccountCard = matchesSearch(
    searchQuery,
    "twitch account channels default channels browser oauth token auth-token authentication login cookie"
  );
  const showStorageCard = matchesSearch(
    searchQuery,
    "storage locations recording save path downloads global export folder compositor exports youtube sidecar"
  );
  const showAdvancedDrawer = matchesSearch(
    searchQuery,
    "advanced oauth guide how to get token browser client id renderer binary path ChatRenderCLI TwitchDownloaderCLI tdPath exe"
  );

  if (!showAccountCard && !showStorageCard && !showAdvancedDrawer) {
    return null;
  }

  return (
    <div className="space-y-4">
      {showAccountCard && (
        <SettingsCard
          title="Twitch Account & Channels"
          description="Monitored channels and optional Twitch browser token for 1440p60 HEVC streams and Hermes overlays."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Default Channels" flag="comma separated" />
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 font-medium text-xs select-none">
                  twitch.tv/
                </span>
                <input
                  type="text"
                  value={channelsInput}
                  onChange={(e) => {
                    onChannelsInputChange(e.target.value);
                    const parsed = e.target.value
                      .split(",")
                      .map(cleanChannel)
                      .filter(Boolean)
                      .slice(0, 2);
                    onUpdateDraftConfig({ ...config, channels: parsed });
                  }}
                  className={`${INPUT_CLASS} pl-20`}
                  placeholder="username1, username2"
                />
              </div>
              <p className="text-xs text-gray-500">
                Up to 2 channels monitored concurrently.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel
                label="Browser OAuth Token"
                flag="auth-token cookie"
                right={
                  <button
                    type="button"
                    onClick={() => onSetDrawerOpen("connections_advanced", true)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-purple-400 hover:text-purple-300 cursor-pointer"
                  >
                    <HelpCircle className="w-3 h-3" />
                    How to find
                  </button>
                }
              />
              <div className="relative">
                <input
                  type={showOAuthToken ? "text" : "password"}
                  value={config.browserOAuthToken || ""}
                  onChange={(e) =>
                    onUpdateDraftConfig({ ...config, browserOAuthToken: e.target.value })
                  }
                  className={`${MONO_INPUT_CLASS} pr-10`}
                  placeholder="30-char alphanumeric auth-token"
                />
                <button
                  type="button"
                  onClick={() => setShowOAuthToken((prev) => !prev)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white p-1 rounded cursor-pointer"
                  title={showOAuthToken ? "Hide OAuth token" : "Show OAuth token"}
                  aria-label={showOAuthToken ? "Hide OAuth token" : "Show OAuth token"}
                >
                  {showOAuthToken ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
              <p className="text-xs text-gray-500">
                Raw 30-character value from Twitch&apos;s <code className="text-gray-400">auth-token</code> cookie.
              </p>
            </div>
          </div>
        </SettingsCard>
      )}

      {showStorageCard && (
        <SettingsCard
          title="Storage Folders"
          description="Where raw livestream recordings and finished composited exports are saved on disk."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Recording Save Path" />
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={config.savePath || ""}
                  onChange={(e) =>
                    onUpdateDraftConfig({ ...config, savePath: e.target.value })
                  }
                  className={MONO_INPUT_CLASS}
                  placeholder="downloads"
                />
                <button
                  type="button"
                  onClick={() => onOpenFolder(config.savePath)}
                  className="flex items-center gap-1.5 px-3 py-2 bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 rounded-lg text-xs font-semibold shrink-0 transition-colors cursor-pointer whitespace-nowrap"
                  title="Open recording folder in OS file explorer"
                >
                  <Folder className="w-3.5 h-3.5 text-purple-400" />
                  <span>Open</span>
                </button>
              </div>
              <p className="text-xs text-gray-500">
                Relative to program root (default: <code className="text-gray-400">downloads</code>) or an absolute path.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Compositor Export Folder" />
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={comp.exportPath}
                  onChange={(e) => onUpdateCompositorField({ exportPath: e.target.value })}
                  className={MONO_INPUT_CLASS}
                  placeholder="exports (or D:\YouTube_Exports)"
                />
                <button
                  type="button"
                  onClick={() => {
                    vodApi
                      .openExportFolder()
                      .then((r) =>
                        onShowToast(
                          r.success
                            ? `Opened export folder: ${r.folderPath}`
                            : r.error || "Unavailable",
                          r.success ? "info" : "error",
                          "Export Folder"
                        )
                      )
                      .catch(() => {});
                  }}
                  className="flex items-center gap-1.5 px-3 py-2 bg-white/5 hover:bg-white/10 text-gray-200 border border-white/10 rounded-lg text-xs font-semibold shrink-0 transition-colors cursor-pointer whitespace-nowrap"
                  title="Open composite export folder in OS file explorer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-purple-400" />
                  <span>Open</span>
                </button>
              </div>
              <p className="text-xs text-gray-500">
                Finished composited MP4s and <code className="text-gray-400">.youtube.txt</code> sidecars go here.
              </p>
            </div>
          </div>
        </SettingsCard>
      )}

      {showAdvancedDrawer && (
        <SettingsDrawer
          title="Advanced: OAuth Setup Guide, Client ID & Renderer Binary"
          description="One-time setup references and binary path overrides."
          sectionBadge={badge}
          isOpen={Boolean(openDrawers.connections_advanced)}
          forceOpen={isSearching}
          onToggle={() => onToggleDrawer("connections_advanced")}
        >
          <div className="bg-blue-500/[0.08] border border-blue-500/20 p-3.5 rounded-lg flex gap-3">
            <Key className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
            <div className="text-xs text-blue-200/80 leading-relaxed space-y-1">
              <div className="font-semibold text-blue-300">
                How to get your Twitch Browser OAuth Token
              </div>
              <p>
                1. Go to Twitch.tv and log in. 2. Press <code className="text-blue-200">F12</code> to open Developer Tools and open the <strong>Application</strong> (or Storage) tab. 3. Under <strong>Cookies</strong>, copy the value of <code className="text-blue-200">auth-token</code> and paste it above.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Browser Client ID" />
              <input
                type="text"
                value={config.browserClientId || ""}
                onChange={(e) =>
                  onUpdateDraftConfig({ ...config, browserClientId: e.target.value })
                }
                className={`${MONO_INPUT_CLASS} text-gray-300`}
                placeholder="kimne78kx3ncx6brgo4mv6wki5h1ko"
              />
              <p className="text-xs text-gray-500">
                Standard Twitch web client ID; usually does not need changes.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel
                label="Renderer Binary Path"
                flag="ChatRenderCLI / TwitchDownloaderCLI"
              />
              <input
                type="text"
                value={config.tdPath || ""}
                onChange={(e) =>
                  onUpdateDraftConfig({ ...config, tdPath: e.target.value })
                }
                className={MONO_INPUT_CLASS}
                placeholder="TwitchDownloader\ChatRenderCLI.exe (or absolute path)"
              />
              <p className="text-xs text-gray-500">
                If both binaries exist in the same folder,{" "}
                <code className="text-purple-300">ChatRenderCLI.exe</code> is preferred automatically.
              </p>
            </div>
          </div>
        </SettingsDrawer>
      )}
    </div>
  );
};

interface CaptureSlicingSectionProps {
  config: Config;
  comp: CompositorConfig;
  searchQuery: string;
  isSearching: boolean;
  onUpdateDraftConfig: (next: Config) => void;
}

export const CaptureSlicingSection: React.FC<CaptureSlicingSectionProps> = ({
  config,
  comp,
  searchQuery,
  isSearching,
  onUpdateDraftConfig,
}) => {
  const badge = isSearching ? "Capture & Slicing" : undefined;

  const showAutomationCard = matchesSearch(
    searchQuery,
    "automation pipeline defaults auto start monitoring launch auto render chat segments auto composite video chat"
  );
  const showSlicingCard = matchesSearch(
    searchQuery,
    "game slicing continuity switch buffer minutes reconnect grace period extended stream single game autosplice trigger threshold splice cut point marathon"
  );
  const showPreStreamCard = matchesSearch(
    searchQuery,
    "pre-stream chat seeding frame 0:00 waiting room live divider dynamic window fill max pre-stream messages lookback window age minutes"
  );

  if (!showAutomationCard && !showSlicingCard && !showPreStreamCard) {
    return null;
  }

  const isDynamicLookback = config.preStreamChatDynamicLookback ?? true;
  const renderHeight = Number(config.chatRender?.height) || 800;
  const renderFontSize = Number(config.chatRender?.fontSize) || 24;
  const approxFillMsgs = Math.max(
    10,
    Math.ceil(renderHeight / Math.max(14, renderFontSize * 1.45)) + 4
  );
  const rawLookbackVal = Number(config.preStreamChatLookbackMins ?? 60);
  const formattedLookback =
    !Number.isFinite(rawLookbackVal) || rawLookbackVal < 60
      ? `${Number.isFinite(rawLookbackVal) ? rawLookbackVal : 60} min`
      : rawLookbackVal % 1440 === 0
      ? `${rawLookbackVal / 1440}d`
      : rawLookbackVal % 60 === 0
      ? `${rawLookbackVal / 60}h`
      : `${Math.floor(rawLookbackVal / 60)}h ${rawLookbackVal % 60}m`;

  return (
    <div className="space-y-4">
      {showAutomationCard && (
        <SettingsCard
          title="Automation Pipeline Defaults"
          description="Default post-capture stages triggered automatically when recordings start, split, or conclude."
          sectionBadge={badge}
        >
          <div className="divide-y divide-white/[0.06]">
            <ToggleRow
              id="toggle-auto-start"
              label="Start monitoring automatically on launch"
              description="Begin checking configured channels immediately when VOD Automator starts."
              checked={config.autoStartMonitoring ?? true}
              onChange={(checked) =>
                onUpdateDraftConfig({ ...config, autoStartMonitoring: checked })
              }
            />
            <ToggleRow
              id="toggle-auto-render"
              label="Auto-render chat segments by default"
              description="Automatically render chat videos after game switches, VOD backfills, and stream end."
              checked={config.autoRenderChat ?? false}
              onChange={(checked) =>
                onUpdateDraftConfig({
                  ...config,
                  autoRenderChat: checked,
                  ...(checked
                    ? {}
                    : {
                        compositor: {
                          ...comp,
                          autoComposite: false,
                        },
                      }),
                })
              }
            />
            <ToggleRow
              id="toggle-auto-composite"
              label="Auto-composite video + chat by default"
              description="Queue GPU compositing automatically once chat rendering finishes (Video + Chat mode; enables Auto-render chat)."
              checked={Boolean(config.autoRenderChat && comp.autoComposite)}
              onChange={(checked) =>
                onUpdateDraftConfig({
                  ...config,
                  ...(checked ? { autoRenderChat: true } : {}),
                  compositor: {
                    ...comp,
                    autoComposite: checked,
                  },
                })
              }
            />
          </div>
        </SettingsCard>
      )}

      {showSlicingCard && (
        <SettingsCard
          title="Game Slicing & Continuity"
          description="Controls transition buffers around category changes, disconnect tolerance, and marathon autosplitting."
          sectionBadge={badge}
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <FieldLabel label="Game Switch Buffer (Minutes)" />
              <input
                type="number"
                min="0"
                max="60"
                value={config.gameSwitchBufferMins ?? 5}
                onChange={(e) =>
                  onUpdateDraftConfig({
                    ...config,
                    gameSwitchBufferMins: e.target.value as any,
                  })
                }
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  const cleanVal = Number.isFinite(parsed)
                    ? Math.max(0, Math.min(60, parsed))
                    : 5;
                  onUpdateDraftConfig({ ...config, gameSwitchBufferMins: cleanVal });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Overlap buffered before and after a mid-stream game switch or splice.
              </p>
            </div>

            <div className="space-y-1.5">
              <FieldLabel label="Reconnect Grace Period (Minutes)" />
              <input
                type="number"
                min="1"
                max="60"
                value={config.offlineGracePeriodMins ?? 5}
                onChange={(e) =>
                  onUpdateDraftConfig({
                    ...config,
                    offlineGracePeriodMins: e.target.value as any,
                  })
                }
                onBlur={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  const cleanVal = Number.isFinite(parsed)
                    ? Math.max(1, Math.min(60, parsed))
                    : 5;
                  onUpdateDraftConfig({ ...config, offlineGracePeriodMins: cleanVal });
                }}
                className={MONO_INPUT_CLASS}
              />
              <p className="text-xs text-gray-500">
                Wait time during streamer disconnects before finalizing the session.
              </p>
            </div>
          </div>

          <div className="pt-4 border-t border-white/[0.07] space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-0.5">
                <label
                  htmlFor="autosplice-toggle"
                  className="text-sm font-semibold text-white cursor-pointer"
                >
                  Extended Stream / Single Game Autosplice
                </label>
                <p className="text-xs text-gray-400 leading-relaxed">
                  Automatically splits broadcasts that stay on the same game for an extended duration into manageable segments, then triggers remuxing and chat rendering.
                </p>
              </div>
              <ToggleSwitch
                id="autosplice-toggle"
                checked={config.longGameAutospliceEnabled ?? true}
                onChange={(checked) =>
                  onUpdateDraftConfig({ ...config, longGameAutospliceEnabled: checked })
                }
                ariaLabel="Extended Stream Autosplice"
              />
            </div>

            {(config.longGameAutospliceEnabled ?? true) && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <FieldLabel label="Trigger Threshold (Hours)" />
                    <input
                      type="number"
                      step="0.25"
                      min="0.25"
                      max="72"
                      value={config.longGameAutospliceTriggerHours ?? 9}
                      onChange={(e) =>
                        onUpdateDraftConfig({
                          ...config,
                          longGameAutospliceTriggerHours: e.target.value as any,
                        })
                      }
                      onBlur={(e) => {
                        const parsed = parseFloat(e.target.value);
                        const val = Number.isFinite(parsed)
                          ? Math.max(0.25, Math.min(72, parsed))
                          : 9;
                        const curCut =
                          parseFloat(String(config.longGameAutospliceCutHours ?? 8)) || 8;
                        onUpdateDraftConfig({
                          ...config,
                          longGameAutospliceTriggerHours: val,
                          longGameAutospliceCutHours: curCut > val ? val : curCut,
                        });
                      }}
                      className={MONO_INPUT_CLASS}
                    />
                    <p className="text-xs text-gray-500">
                      Duration on one game before triggering a splice (0.25h steps).
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <FieldLabel label="Splice Cut Point (Hours)" />
                    <input
                      type="number"
                      step="0.25"
                      min="0.25"
                      max={config.longGameAutospliceTriggerHours ?? 9}
                      value={config.longGameAutospliceCutHours ?? 8}
                      onChange={(e) =>
                        onUpdateDraftConfig({
                          ...config,
                          longGameAutospliceCutHours: e.target.value as any,
                        })
                      }
                      onBlur={(e) => {
                        const trigger =
                          parseFloat(String(config.longGameAutospliceTriggerHours ?? 9)) || 9;
                        const parsed = parseFloat(e.target.value);
                        const rawVal = Number.isFinite(parsed) ? Math.max(0.25, parsed) : 8;
                        const val = Math.min(trigger, rawVal);
                        onUpdateDraftConfig({
                          ...config,
                          longGameAutospliceCutHours: val,
                        });
                      }}
                      className={MONO_INPUT_CLASS}
                    />
                    <p className="text-xs text-gray-500">
                      Timestamp where the segment cuts (must be &le; trigger threshold).
                    </p>
                  </div>
                </div>

                <div className="px-3 py-2 bg-purple-500/[0.08] border border-purple-500/20 rounded-lg text-xs text-purple-200 flex items-center gap-2 tabular-nums">
                  <Clock className="w-3.5 h-3.5 shrink-0 text-purple-400" />
                  <span>
                    Active policy: after{" "}
                    <strong>{config.longGameAutospliceTriggerHours ?? 9}h</strong> on one game, cut at{" "}
                    <strong>{config.longGameAutospliceCutHours ?? 8}h</strong> with a{" "}
                    <strong>{config.gameSwitchBufferMins ?? 5} min</strong> buffer on both sides.
                  </span>
                </div>
              </div>
            )}
          </div>
        </SettingsCard>
      )}

      {showPreStreamCard && (
        <SettingsCard
          title="Pre-Stream Chat Seeding (Frame 0:00)"
          description={
            <>
              Captures a one-shot snapshot of waiting-room chat at go-live with relative ages (
              <code className="text-purple-300 font-mono">[-14m]</code>) and a highlighted{" "}
              <code className="text-red-300 font-mono">LIVE — Stream went live —</code> divider.
            </>
          }
          sectionBadge={badge}
          headerRight={
            <ToggleSwitch
              id="prestream-chat-toggle"
              checked={config.preStreamChatEnabled ?? true}
              onChange={(checked) =>
                onUpdateDraftConfig({ ...config, preStreamChatEnabled: checked })
              }
              ariaLabel="Pre-Stream Chat Seeding"
            />
          }
        >
          {(config.preStreamChatEnabled ?? true) && (
            <div className="space-y-4 pt-2 border-t border-white/[0.07]">
              <ToggleRow
                id="prestream-dynamic-toggle"
                label="Dynamic Window Fill"
                description="Automatically reach further back through recent waiting-room history whenever fewer than Max Pre-Stream Messages exist inside the preferred window."
                checked={isDynamicLookback}
                onChange={(checked) =>
                  onUpdateDraftConfig({
                    ...config,
                    preStreamChatDynamicLookback: checked,
                  })
                }
              />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <FieldLabel label="Max Pre-Stream Messages" />
                  <input
                    type="number"
                    min="5"
                    max="150"
                    value={config.preStreamChatMaxMessages ?? 45}
                    onChange={(e) =>
                      onUpdateDraftConfig({
                        ...config,
                        preStreamChatMaxMessages: e.target.value as any,
                      })
                    }
                    onBlur={(e) => {
                      const parsed = parseInt(e.target.value, 10);
                      const val = Number.isFinite(parsed)
                        ? Math.max(5, Math.min(150, parsed))
                        : 45;
                      onUpdateDraftConfig({ ...config, preStreamChatMaxMessages: val });
                    }}
                    className={MONO_INPUT_CLASS}
                  />
                  <p className="text-xs text-gray-500 tabular-nums">
                    5–150 (~{approxFillMsgs}+ fills a {renderHeight}px canvas at {renderFontSize}px font).
                  </p>
                </div>

                <div className="space-y-1.5">
                  <FieldLabel
                    label={
                      isDynamicLookback
                        ? "Preferred Lookback Window (Minutes)"
                        : "Strict Max Pre-Stream Age (Minutes)"
                    }
                  />
                  <input
                    type="number"
                    min="5"
                    max="10080"
                    value={config.preStreamChatLookbackMins ?? 60}
                    onChange={(e) =>
                      onUpdateDraftConfig({
                        ...config,
                        preStreamChatLookbackMins: e.target.value as any,
                      })
                    }
                    onBlur={(e) => {
                      const parsed = parseInt(e.target.value, 10);
                      const val = Number.isFinite(parsed)
                        ? Math.max(5, Math.min(10080, parsed))
                        : 60;
                      onUpdateDraftConfig({ ...config, preStreamChatLookbackMins: val });
                    }}
                    className={MONO_INPUT_CLASS}
                  />
                  <p className="text-xs text-gray-500">
                    {isDynamicLookback
                      ? "Prioritizes messages inside this window, expanding if quiet (5–10080)."
                      : "Strictly ignores waiting-room chat older than this cutoff (5–10080)."}
                  </p>
                </div>
              </div>

              <div className="px-3 py-2 bg-purple-500/[0.08] border border-purple-500/20 rounded-lg text-xs text-purple-200 flex items-center gap-2 tabular-nums">
                <MessageSquare className="w-3.5 h-3.5 shrink-0 text-purple-400" />
                <span>
                  Seeds up to <strong>{config.preStreamChatMaxMessages ?? 45}</strong> waiting-room messages
                  {isDynamicLookback ? (
                    <>
                      , prioritizing the last <strong>{formattedLookback}</strong> and expanding when quiet
                    </>
                  ) : (
                    <>
                      {" "}strictly within the last <strong>{formattedLookback}</strong>
                    </>
                  )}
                  , followed by the go-live divider and active pre-stream overlays.
                </span>
              </div>
            </div>
          )}
        </SettingsCard>
      )}
    </div>
  );
};
