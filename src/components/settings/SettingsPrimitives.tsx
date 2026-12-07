import React from "react";
import {
  ChevronDown,
  Clapperboard,
  Film,
  HardDrive,
  Palette,
  RotateCcw,
  Scissors,
  Wrench,
} from "lucide-react";

export type SettingsSectionId =
  | "connections"
  | "capture"
  | "render_engine"
  | "chat_style"
  | "compositor"
  | "tools";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
}

export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  {
    id: "connections",
    label: "Connections & Storage",
    subtitle: "Channels, auth & folders",
    icon: HardDrive,
  },
  {
    id: "capture",
    label: "Capture & Slicing",
    subtitle: "Automation, buffers & pre-stream",
    icon: Scissors,
  },
  {
    id: "render_engine",
    label: "Chat Rendering",
    subtitle: "Dimensions, codec & sync",
    icon: Film,
  },
  {
    id: "chat_style",
    label: "Chat Appearance",
    subtitle: "Colors, overlays, badges & mods",
    icon: Palette,
  },
  {
    id: "compositor",
    label: "Compositor & Export",
    subtitle: "GPU encode, layout & YouTube",
    icon: Clapperboard,
  },
  {
    id: "tools",
    label: "Tools & Maintenance",
    subtitle: "Manual render, recovery & reset",
    icon: Wrench,
  },
];

export const INPUT_CLASS =
  "w-full bg-[#0c0c0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-none focus:border-purple-500/60 focus-visible:ring-1 focus-visible:ring-purple-500/40 transition-colors";

export const MONO_INPUT_CLASS = `${INPUT_CLASS} font-mono tabular-nums`;

export const SELECT_CLASS =
  "w-full bg-[#0c0c0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-purple-500/60 focus-visible:ring-1 focus-visible:ring-purple-500/40 transition-colors cursor-pointer";

/**
 * Multi-token case-insensitive search matcher.
 * Every whitespace-separated token in `query` must appear in `searchableText`.
 */
export function matchesSearch(query: string, searchableText: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const hay = searchableText.toLowerCase();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => hay.includes(tok));
}

interface SettingsCardProps {
  title: string;
  description?: React.ReactNode;
  sectionBadge?: string;
  headerRight?: React.ReactNode;
  tone?: "default" | "danger";
  children: React.ReactNode;
}

export const SettingsCard: React.FC<SettingsCardProps> = ({
  title,
  description,
  sectionBadge,
  headerRight,
  tone = "default",
  children,
}) => {
  return (
    <section
      className={`rounded-xl border p-5 space-y-4 ${
        tone === "danger"
          ? "bg-red-950/15 border-red-500/25"
          : "bg-[#111113] border-white/[0.08]"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          {sectionBadge && (
            <div className="text-[11px] font-medium text-purple-400 tracking-tight mb-1">
              {sectionBadge}
            </div>
          )}
          <h3
            className={`text-base font-semibold tracking-tight ${
              tone === "danger" ? "text-red-300" : "text-white"
            }`}
          >
            {title}
          </h3>
          {description && (
            <p className="text-xs text-gray-400 leading-relaxed">{description}</p>
          )}
        </div>
        {headerRight && <div className="shrink-0">{headerRight}</div>}
      </div>
      {children}
    </section>
  );
};

interface SettingsDrawerProps {
  title: string;
  description?: string;
  sectionBadge?: string;
  summary?: string;
  isOpen: boolean;
  forceOpen?: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  title,
  description,
  sectionBadge,
  summary,
  isOpen,
  forceOpen = false,
  onToggle,
  children,
}) => {
  const expanded = forceOpen || isOpen;

  return (
    <section className="rounded-xl border border-white/[0.08] bg-[#111113] overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="w-full px-5 py-3.5 flex items-center justify-between gap-4 text-left hover:bg-white/[0.02] transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-purple-500/50"
      >
        <div className="min-w-0 flex-1">
          {sectionBadge && (
            <div className="text-[11px] font-medium text-purple-400 mb-0.5">
              {sectionBadge}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span className="text-sm font-semibold text-gray-200">{title}</span>
            {summary && (
              <span className="text-xs font-mono tabular-nums text-gray-500">
                · {summary}
              </span>
            )}
          </div>
          {description && (
            <p className="text-xs text-gray-500 mt-0.5">{description}</p>
          )}
        </div>
        <ChevronDown
          className={`w-4 h-4 text-gray-400 shrink-0 transition-transform duration-150 ${
            expanded ? "rotate-180 text-purple-400" : ""
          }`}
        />
      </button>

      {expanded && (
        <div className="px-5 pb-5 pt-4 border-t border-white/[0.07] space-y-4">
          {children}
        </div>
      )}
    </section>
  );
};

interface FieldLabelProps {
  label: string;
  flag?: string;
  htmlFor?: string;
  right?: React.ReactNode;
}

export const FieldLabel: React.FC<FieldLabelProps> = ({
  label,
  flag,
  htmlFor,
  right,
}) => (
  <div className="flex flex-wrap items-center justify-between gap-1.5">
    <label
      htmlFor={htmlFor}
      className="text-xs font-semibold text-gray-300 flex items-center gap-1.5"
    >
      <span>{label}</span>
      {flag && (
        <span className="text-[11px] font-mono font-normal text-gray-500">
          {flag}
        </span>
      )}
    </label>
    {right}
  </div>
);

interface ToggleSwitchProps {
  id?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  tone?: "purple" | "amber";
  size?: "sm" | "md";
  ariaLabel?: string;
}

export const ToggleSwitch: React.FC<ToggleSwitchProps> = ({
  id,
  checked,
  onChange,
  tone = "purple",
  size = "md",
  ariaLabel,
}) => {
  const trackSize = size === "sm" ? "w-9 h-5" : "w-11 h-6";
  const thumbSize = size === "sm" ? "h-4 w-4" : "h-5 w-5";
  const activeBg = tone === "amber" ? "peer-checked:bg-amber-500" : "peer-checked:bg-purple-600";

  return (
    <label className="relative inline-flex items-center cursor-pointer shrink-0">
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="sr-only peer"
      />
      <div
        className={`${trackSize} bg-white/10 rounded-full peer peer-focus-visible:ring-2 peer-focus-visible:ring-purple-500/60 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full ${thumbSize} after:transition-transform duration-150 ${activeBg}`}
      />
    </label>
  );
};

interface ToggleRowProps {
  id?: string;
  label: string;
  flag?: string;
  description?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  tone?: "purple" | "amber";
}

export const ToggleRow: React.FC<ToggleRowProps> = ({
  id,
  label,
  flag,
  description,
  checked,
  onChange,
  tone = "purple",
}) => (
  <div className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
    <div className="space-y-0.5 min-w-0">
      <label
        htmlFor={id}
        className="text-sm font-medium text-gray-200 hover:text-white transition-colors cursor-pointer flex flex-wrap items-center gap-1.5"
      >
        <span>{label}</span>
        {flag && (
          <span className="text-[11px] font-mono font-normal text-gray-500">
            {flag}
          </span>
        )}
      </label>
      {description && (
        <p className="text-xs text-gray-400 leading-relaxed">{description}</p>
      )}
    </div>
    <div className="pt-0.5">
      <ToggleSwitch
        id={id}
        checked={checked}
        onChange={onChange}
        tone={tone}
        ariaLabel={label}
      />
    </div>
  </div>
);

/**
 * Parses #RGB, #RRGGBB, or #AARRGGBB (TwitchDownloader / ChatRenderCLI ARGB format)
 * into a native color picker `#rrggbb`, a CSS `rgba(...)` preview color, and alpha percent.
 */
function parseChatHexColor(raw: string, fallback: string): {
  pickerHex: string;
  cssColor: string;
  alphaPrefix: string | null;
  alphaPercent: number | null;
} {
  const clean = (raw || fallback).trim().replace(/^#/, "");

  if (/^[0-9a-fA-F]{8}$/.test(clean)) {
    const aa = clean.slice(0, 2);
    const rr = clean.slice(2, 4);
    const gg = clean.slice(4, 6);
    const bb = clean.slice(6, 8);
    const aNum = parseInt(aa, 16);
    const rNum = parseInt(rr, 16);
    const gNum = parseInt(gg, 16);
    const bNum = parseInt(bb, 16);
    return {
      pickerHex: `#${rr}${gg}${bb}`.toLowerCase(),
      cssColor: `rgba(${rNum}, ${gNum}, ${bNum}, ${(aNum / 255).toFixed(3)})`,
      alphaPrefix: aa.toUpperCase(),
      alphaPercent: Math.round((aNum / 255) * 100),
    };
  }

  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const rNum = parseInt(clean.slice(0, 2), 16);
    const gNum = parseInt(clean.slice(2, 4), 16);
    const bNum = parseInt(clean.slice(4, 6), 16);
    return {
      pickerHex: `#${clean}`.toLowerCase(),
      cssColor: `rgb(${rNum}, ${gNum}, ${bNum})`,
      alphaPrefix: null,
      alphaPercent: null,
    };
  }

  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const expanded = clean
      .split("")
      .map((ch) => ch + ch)
      .join("");
    return {
      pickerHex: `#${expanded}`.toLowerCase(),
      cssColor: `#${expanded}`,
      alphaPrefix: null,
      alphaPercent: null,
    };
  }

  const fbClean = fallback.replace(/^#/, "");
  const safeHex = /^[0-9a-fA-F]{6}$/.test(fbClean) ? `#${fbClean}` : "#111111";
  return {
    pickerHex: safeHex.toLowerCase(),
    cssColor: safeHex,
    alphaPrefix: null,
    alphaPercent: null,
  };
}

interface HexColorInputProps {
  label: string;
  flag?: string;
  value: string;
  fallback: string;
  placeholder?: string;
  helperText?: string;
  onChange: (nextHex: string) => void;
}

export const HexColorInput: React.FC<HexColorInputProps> = ({
  label,
  flag,
  value,
  fallback,
  placeholder,
  helperText,
  onChange,
}) => {
  const parsed = parseChatHexColor(value, fallback);

  const handlePickerChange = (pickedRgb: string) => {
    const rgbHex = pickedRgb.replace(/^#/, "").toUpperCase();
    if (parsed.alphaPrefix) {
      onChange(`#${parsed.alphaPrefix}${rgbHex}`);
    } else {
      onChange(`#${rgbHex}`);
    }
  };

  return (
    <div className="space-y-1.5">
      <FieldLabel
        label={label}
        flag={flag}
        right={
          parsed.alphaPercent !== null ? (
            <span className="text-[11px] font-mono tabular-nums text-gray-500">
              {parsed.alphaPercent}% alpha
            </span>
          ) : null
        }
      />
      <div className="flex items-center gap-2">
        <label
          className="relative w-9 h-9 rounded-lg border border-white/15 overflow-hidden shrink-0 cursor-pointer focus-within:ring-2 focus-within:ring-purple-500/60"
          title="Pick RGB color (preserves any #AA alpha prefix)"
          style={{
            backgroundImage:
              "linear-gradient(45deg, #27272a 25%, transparent 25%), linear-gradient(-45deg, #27272a 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #27272a 75%), linear-gradient(-45deg, transparent 75%, #27272a 75%)",
            backgroundSize: "8px 8px",
            backgroundPosition: "0 0, 0 4px, 4px -4px, -4px 0px",
            backgroundColor: "#141416",
          }}
        >
          <span
            className="absolute inset-0 block"
            style={{ backgroundColor: parsed.cssColor }}
          />
          <input
            type="color"
            value={parsed.pickerHex}
            onChange={(e) => handlePickerChange(e.target.value)}
            aria-label={`Choose ${label}`}
            className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
          />
        </label>
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder || fallback}
          className={MONO_INPUT_CLASS}
        />
      </div>
      {helperText && <p className="text-xs text-gray-500">{helperText}</p>}
    </div>
  );
};

export const BADGE_FILTER_BITS: Array<{
  bit: number;
  label: string;
  desc: string;
}> = [
  { bit: 1, label: "Other", desc: "Bit 1" },
  { bit: 2, label: "Broadcaster", desc: "Bit 2" },
  { bit: 4, label: "Moderator", desc: "Bit 4" },
  { bit: 8, label: "VIP", desc: "Bit 8" },
  { bit: 16, label: "Subscriber", desc: "Bit 16" },
  { bit: 32, label: "Predictions", desc: "Bit 32" },
  { bit: 64, label: "NoAudio / NoVideo", desc: "Bit 64" },
  { bit: 128, label: "Prime Gaming", desc: "Bit 128" },
];

interface BadgeFilterCheckboxesProps {
  value: number;
  onChange: (nextBitmask: number) => void;
}

export const BadgeFilterCheckboxes: React.FC<BadgeFilterCheckboxesProps> = ({
  value,
  onChange,
}) => {
  const numericMask =
    Number.isFinite(Number(value)) && Number(value) >= 0
      ? Math.floor(Number(value))
      : 0;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-gray-300 flex items-center gap-1.5">
            <span>Hide Specific Chat Badges</span>
            <span className="text-[11px] font-mono font-normal text-gray-500">
              --badge-filter
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-0.5">
            Checked badge categories are hidden in rendered chat.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="text-xs font-mono tabular-nums text-gray-400">
            Mask: <strong className="text-gray-200">{numericMask}</strong>
          </span>
          {numericMask > 0 && (
            <button
              type="button"
              onClick={() => onChange(0)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium bg-white/5 hover:bg-white/10 text-gray-300 border border-white/10 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              Show All (0)
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {BADGE_FILTER_BITS.map((item) => {
          const isHidden = (numericMask & item.bit) !== 0;
          return (
            <label
              key={item.bit}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border text-xs transition-colors cursor-pointer select-none ${
                isHidden
                  ? "bg-purple-500/10 border-purple-500/35 text-white"
                  : "bg-[#0c0c0e] border-white/[0.08] text-gray-300 hover:border-white/20"
              }`}
            >
              <input
                type="checkbox"
                checked={isHidden}
                onChange={() => onChange(numericMask ^ item.bit)}
                className="w-4 h-4 rounded border-white/20 bg-[#111113] accent-purple-500 shrink-0"
              />
              <span className="min-w-0 truncate font-medium">{item.label}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
};
