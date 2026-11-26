import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  ArrowDown,
  Check,
  Copy,
  Download,
  Search,
  WrapText,
  X,
} from "lucide-react";

type LogDomain = "all" | "stream" | "video" | "chat" | "render" | "system";
type SeverityFilter = "all" | "warn" | "error";
type LogSeverity = "error" | "warn" | "success" | "info";

interface ParsedLogEntry {
  raw: string;
  date: string;
  time: string;
  tag: string;
  message: string;
  domain: Exclude<LogDomain, "all">;
  severity: LogSeverity;
  isOverlayTag: boolean;
}

interface SystemLogViewProps {
  logs: string[];
}

function classifyDomain(tagLower: string, messageLower: string): Exclude<LogDomain, "all"> {
  if (
    tagLower.startsWith("render") ||
    tagLower === "auto-render" ||
    tagLower === "manual render" ||
    tagLower === "game profile" ||
    tagLower.includes("auto-render")
  ) {
    return "render";
  }

  if (
    tagLower.startsWith("chat") ||
    tagLower === "vod chat" ||
    tagLower === "vod browser chat" ||
    tagLower === "pre-stream chat" ||
    tagLower === "hermes" ||
    tagLower === "pubsub" ||
    tagLower === "emotes"
  ) {
    return "chat";
  }

  if (
    tagLower.startsWith("video") ||
    tagLower.startsWith("stitch") ||
    tagLower === "backfill" ||
    tagLower === "game slicing" ||
    tagLower.startsWith("manual splice") ||
    tagLower === "time splice" ||
    tagLower.startsWith("recovery") ||
    tagLower.startsWith("vod browser")
  ) {
    return "video";
  }

  if (
    tagLower.startsWith("stream") ||
    tagLower === "monitoring" ||
    tagLower.startsWith("session") ||
    tagLower === "game change" ||
    tagLower === "outage protection" ||
    tagLower.startsWith("resumption") ||
    tagLower.startsWith("twitch") ||
    tagLower === "auth warning" ||
    tagLower === "network" ||
    (!tagLower &&
      (messageLower.includes("monitoring") ||
        messageLower.includes("went live") ||
        messageLower.includes("went offline")))
  ) {
    return "stream";
  }

  return "system";
}

function classifySeverity(tagLower: string, messageLower: string): LogSeverity {
  const hasZeroErrorsFalsePositive =
    /\b0\s+(error|errors|failed|failures)\b/.test(messageLower);

  if (
    tagLower.includes("error") ||
    tagLower.includes("timeout") ||
    tagLower === "panic reset" ||
    messageLower.includes("critical") ||
    messageLower.includes("fatal") ||
    messageLower.includes("unhandled") ||
    messageLower.includes("exception") ||
    messageLower.includes("enoent") ||
    messageLower.includes("eperm") ||
    (!hasZeroErrorsFalsePositive &&
      (messageLower.includes("failed") ||
        messageLower.includes("error:") ||
        messageLower.includes("crashed")))
  ) {
    return "error";
  }

  if (
    tagLower.includes("warn") ||
    tagLower === "outage protection" ||
    tagLower === "storage safety" ||
    tagLower === "video fallback" ||
    messageLower.includes("warning") ||
    messageLower.includes("notice") ||
    messageLower.includes("retrying") ||
    messageLower.includes("rejected") ||
    messageLower.includes("timed out") ||
    messageLower.includes("keepalive silence") ||
    messageLower.includes("socket closed") ||
    messageLower.includes("aborted") ||
    messageLower.includes("falling back") ||
    messageLower.includes("ignored unmapped")
  ) {
    return "warn";
  }

  if (
    messageLower.includes("subscribed to 6/6") ||
    messageLower.includes("migrated & verified") ||
    messageLower.includes("bridged session 0") ||
    messageLower.includes("stitching complete") ||
    messageLower.includes("compiled successfully") ||
    messageLower.includes("render complete") ||
    messageLower.includes("finished rendering") ||
    messageLower.includes("download complete") ||
    messageLower.includes("backfill complete") ||
    messageLower.includes("spliced game segment successfully") ||
    messageLower.includes("prediction resolved") ||
    messageLower.includes("poll completed")
  ) {
    return "success";
  }

  return "info";
}

function parseLogLine(raw: string): ParsedLogEntry {
  // Matches: [2026-11-24 12:36:34 PM] [Optional Tag] Body text...
  let date = "";
  let time = "";
  let remainder = raw;

  const tsMatch = raw.match(/^\[(\d{4}-\d{2}-\d{2})\s+([^\]]+)\]\s*(.*)$/);
  if (tsMatch) {
    date = tsMatch[1];
    time = tsMatch[2].trim();
    remainder = tsMatch[3];
  }

  let tag = "";
  let message = remainder;
  const tagMatch = remainder.match(/^\[([^\]]+)\]\s*(.*)$/);
  if (tagMatch) {
    tag = tagMatch[1].trim();
    message = tagMatch[2];
  }

  const tagLower = tag.toLowerCase();
  const messageLower = message.toLowerCase();
  const domain = classifyDomain(tagLower, messageLower);
  const severity = classifySeverity(tagLower, messageLower);
  const isOverlayTag = tagLower === "hermes" || tagLower === "pubsub";

  return {
    raw,
    date,
    time,
    tag: tag || (domain === "stream" ? "Monitor" : "System"),
    message,
    domain,
    severity,
    isOverlayTag,
  };
}

function renderHighlightedText(text: string, query: string): React.ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  if (parts.length === 1) return text;

  const lowerQuery = trimmed.toLowerCase();
  return parts.map((part, idx) =>
    part.toLowerCase() === lowerQuery ? (
      <mark
        key={idx}
        className="bg-purple-500/35 text-white rounded-xs px-0.5"
      >
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function getTagColorClass(entry: ParsedLogEntry): string {
  if (entry.severity === "error") return "text-red-400";
  if (entry.severity === "warn") return "text-amber-400";
  if (entry.isOverlayTag) return "text-fuchsia-400";

  switch (entry.domain) {
    case "stream":
      return "text-sky-400";
    case "video":
      return "text-cyan-400";
    case "chat":
      return "text-purple-400";
    case "render":
      return "text-emerald-400";
    case "system":
    default:
      return "text-slate-400";
  }
}

function getRowColorClass(entry: ParsedLogEntry): string {
  switch (entry.severity) {
    case "error":
      return "bg-red-500/[0.08] hover:bg-red-500/[0.13] text-red-200";
    case "warn":
      return "bg-amber-500/[0.07] hover:bg-amber-500/[0.12] text-amber-200";
    case "success":
      return "bg-emerald-500/[0.04] hover:bg-emerald-500/[0.08] text-emerald-200";
    default:
      return "hover:bg-white/[0.035] text-gray-200";
  }
}

export const SystemLogView: React.FC<SystemLogViewProps> = ({ logs }) => {
  const [logSearchQuery, setLogSearchQuery] = useState<string>("");
  const [logDomain, setLogDomain] = useState<LogDomain>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [wrapLines, setWrapLines] = useState<boolean>(true);
  const [autoScrollLogs, setAutoScrollLogs] = useState<boolean>(true);
  const [copiedVisible, setCopiedVisible] = useState<boolean>(false);
  const logContainerRef = useRef<HTMLDivElement>(null);

  const parsedLogs = useMemo(() => logs.map(parseLogLine), [logs]);

  const counts = useMemo(() => {
    const byDomain: Record<LogDomain, number> = {
      all: parsedLogs.length,
      stream: 0,
      video: 0,
      chat: 0,
      render: 0,
      system: 0,
    };
    let errorCount = 0;
    let warnOrErrorCount = 0;

    for (const entry of parsedLogs) {
      byDomain[entry.domain]++;
      if (entry.severity === "error") {
        errorCount++;
        warnOrErrorCount++;
      } else if (entry.severity === "warn") {
        warnOrErrorCount++;
      }
    }

    return { byDomain, errorCount, warnOrErrorCount };
  }, [parsedLogs]);

  const filteredLogs = useMemo(() => {
    const q = logSearchQuery.trim().toLowerCase();
    return parsedLogs.filter((entry) => {
      if (logDomain !== "all" && entry.domain !== logDomain) {
        return false;
      }
      if (severityFilter === "error" && entry.severity !== "error") {
        return false;
      }
      if (
        severityFilter === "warn" &&
        entry.severity !== "warn" &&
        entry.severity !== "error"
      ) {
        return false;
      }
      if (q && !entry.raw.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [parsedLogs, logDomain, severityFilter, logSearchQuery]);

  useEffect(() => {
    if (autoScrollLogs && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [filteredLogs.length, autoScrollLogs]);

  const handleLogScroll = () => {
    if (!logContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = logContainerRef.current;
    const isAtBottom = scrollHeight - scrollTop - clientHeight < 40;
    setAutoScrollLogs(isAtBottom);
  };

  const scrollToBottomLogs = () => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
      setAutoScrollLogs(true);
    }
  };

  const handleCopyVisible = () => {
    if (filteredLogs.length === 0 || !navigator.clipboard) return;
    const text = filteredLogs.map((entry) => entry.raw).join("\n");
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedVisible(true);
        setTimeout(() => setCopiedVisible(false), 1800);
      })
      .catch(() => {});
  };

  const hasActiveFilters =
    logDomain !== "all" || severityFilter !== "all" || logSearchQuery.trim().length > 0;

  const domainTabs: { id: LogDomain; label: string; accentClass: string }[] = [
    { id: "all", label: "All", accentClass: "text-white" },
    { id: "stream", label: "Stream", accentClass: "text-sky-400" },
    { id: "video", label: "Video & Stitch", accentClass: "text-cyan-400" },
    { id: "chat", label: "Chat & Overlays", accentClass: "text-purple-400" },
    { id: "render", label: "Render", accentClass: "text-emerald-400" },
    { id: "system", label: "System", accentClass: "text-slate-300" },
  ];

  return (
    <motion.div
      key="logs"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      className="space-y-4"
    >
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-3xl font-bold text-white tracking-tight">System Log</h2>
          <p className="text-sm text-gray-400 mt-0.5">
            Real-time tail of monitoring, capture, overlay, and rendering events.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!autoScrollLogs ? (
            <button
              type="button"
              onClick={scrollToBottomLogs}
              className="inline-flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span>Resume Auto-Scroll</span>
            </button>
          ) : (
            <span className="text-xs text-emerald-400/90 font-medium px-2 py-1 whitespace-nowrap">
              Auto-scroll active
            </span>
          )}
          <button
            type="button"
            onClick={() => setWrapLines((prev) => !prev)}
            title={wrapLines ? "Switch to single-line horizontal scroll" : "Wrap long log lines"}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors border cursor-pointer whitespace-nowrap shrink-0 ${
              wrapLines
                ? "bg-white/10 text-white border-white/15"
                : "bg-[#161618] text-gray-400 hover:text-white border-white/10"
            }`}
          >
            <WrapText className="w-3.5 h-3.5" />
            <span>Wrap</span>
          </button>
          <button
            type="button"
            onClick={handleCopyVisible}
            disabled={filteredLogs.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#161618] hover:bg-white/10 text-gray-200 rounded-lg text-xs font-semibold transition-colors border border-white/10 cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            {copiedVisible ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-gray-400" />
            )}
            <span>{copiedVisible ? "Copied" : "Copy Visible"}</span>
          </button>
          <a
            href="/api/system-log"
            download="system.log"
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#161618] hover:bg-white/10 text-gray-200 rounded-lg text-xs font-semibold transition-colors border border-white/10 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5 text-gray-400" />
            <span>Download File</span>
          </a>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-[#111113] border border-white/10 rounded-xl p-3.5 space-y-3">
        {/* Top Row: Search + Severity Filter */}
        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={logSearchQuery}
              onChange={(e) => setLogSearchQuery(e.target.value)}
              placeholder="Search logs by keyword, @channel, topic, error code, or filename..."
              className="w-full bg-[#18181b] border border-white/10 rounded-lg pl-9 pr-8 py-2 text-xs font-mono text-white placeholder-gray-500 focus:outline-none focus:border-purple-500/60 transition-colors"
            />
            {logSearchQuery && (
              <button
                type="button"
                onClick={() => setLogSearchQuery("")}
                title="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white cursor-pointer p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Orthogonal Severity Segmented Control */}
          <div className="inline-flex items-center gap-1 p-1 bg-[#18181b] rounded-lg border border-white/5 self-start md:self-auto shrink-0">
            <button
              type="button"
              onClick={() => setSeverityFilter("all")}
              className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                severityFilter === "all"
                  ? "bg-white/15 text-white"
                  : "text-gray-400 hover:text-white"
              }`}
            >
              All Levels
            </button>
            <button
              type="button"
              onClick={() => setSeverityFilter("warn")}
              className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 font-mono tabular-nums ${
                severityFilter === "warn"
                  ? "bg-amber-500/25 text-amber-200"
                  : "text-amber-400/80 hover:text-amber-300"
              }`}
            >
              Warnings+ ({counts.warnOrErrorCount})
            </button>
            <button
              type="button"
              onClick={() => setSeverityFilter("error")}
              className={`px-2.5 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 font-mono tabular-nums ${
                severityFilter === "error"
                  ? "bg-red-500/25 text-red-200"
                  : "text-red-400/80 hover:text-red-300"
              }`}
            >
              Errors ({counts.errorCount})
            </button>
          </div>
        </div>

        {/* Bottom Row: Domain Filter Tabs + Visible Entry Counter */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-white/5">
          <div className="flex flex-wrap items-center gap-1.5">
            {domainTabs.map((tab) => {
              const isActive = logDomain === tab.id;
              const count = counts.byDomain[tab.id];
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setLogDomain(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    isActive
                      ? "bg-purple-600 text-white"
                      : "bg-[#18181b] text-gray-300 hover:text-white hover:bg-white/10 border border-white/5"
                  }`}
                >
                  <span className={isActive ? "text-white" : tab.accentClass}>
                    {tab.label}
                  </span>
                  <span
                    className={`font-mono tabular-nums text-[11px] ${
                      isActive ? "text-purple-100" : "text-gray-500"
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-3 text-xs text-gray-400 font-mono tabular-nums">
            <span>
              Showing {filteredLogs.length} / {logs.length}
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setLogDomain("all");
                  setSeverityFilter("all");
                  setLogSearchQuery("");
                }}
                className="text-purple-400 hover:text-purple-300 font-sans font-medium cursor-pointer whitespace-nowrap"
              >
                Reset filters
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Structured Monospace Log Viewport */}
      <div className="bg-[#0d0d10] border border-white/10 rounded-xl overflow-hidden">
        {/* Column Header Strip */}
        <div className="px-4 py-2 bg-[#131317] border-b border-white/5 grid grid-cols-[5.75rem_9.5rem_1fr] gap-3 text-[11px] font-semibold text-gray-500 select-none">
          <span>Time</span>
          <span>Source</span>
          <span>Message</span>
        </div>

        <div
          ref={logContainerRef}
          onScroll={handleLogScroll}
          className={`h-[600px] overflow-y-auto font-mono tabular-nums text-xs divide-y divide-white/[0.03] scrollbar-thin scrollbar-thumb-white/10 ${
            wrapLines ? "overflow-x-hidden" : "overflow-x-auto"
          }`}
        >
          {filteredLogs.length === 0 ? (
            <div className="text-gray-500 text-center py-24 text-xs font-sans space-y-2">
              <p>
                {logs.length === 0
                  ? "No logs recorded yet."
                  : "No log entries match your active filters."}
              </p>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setLogDomain("all");
                    setSeverityFilter("all");
                    setLogSearchQuery("");
                  }}
                  className="text-purple-400 hover:text-purple-300 font-medium cursor-pointer"
                >
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            filteredLogs.map((entry, idx) => {
              const prevDate = idx > 0 ? filteredLogs[idx - 1].date : "";
              const showDateDivider = Boolean(entry.date && entry.date !== prevDate);
              const severityTag =
                entry.severity === "error"
                  ? "ERR"
                  : entry.severity === "warn"
                  ? "WARN"
                  : null;

              return (
                <React.Fragment key={`${idx}-${entry.time}-${entry.tag}`}>
                  {showDateDivider && (
                    <div className="px-4 py-1.5 bg-white/[0.025] text-[11px] text-gray-500 font-mono tabular-nums select-none">
                      {entry.date}
                    </div>
                  )}
                  <div
                    className={`px-4 py-1.5 grid grid-cols-[5.75rem_9.5rem_1fr] gap-3 items-baseline leading-[1.45] transition-colors select-text ${getRowColorClass(
                      entry
                    )}`}
                  >
                    {/* Timestamp Column */}
                    <span
                      title={entry.date ? `${entry.date} ${entry.time}` : entry.time}
                      className="text-gray-500 text-[11px] tabular-nums whitespace-nowrap"
                    >
                      {entry.time || "—"}
                    </span>

                    {/* Source / Tag Column (clean unboxed colored typography) */}
                    <span
                      title={entry.tag}
                      className={`font-semibold truncate ${getTagColorClass(entry)}`}
                    >
                      {severityTag && (
                        <span className="mr-1.5 opacity-90">{severityTag}</span>
                      )}
                      {renderHighlightedText(entry.tag, logSearchQuery)}
                    </span>

                    {/* Message Body Column */}
                    <span
                      className={
                        wrapLines
                          ? "break-words whitespace-pre-wrap min-w-0"
                          : "whitespace-pre"
                      }
                    >
                      {renderHighlightedText(entry.message, logSearchQuery)}
                    </span>
                  </div>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </motion.div>
  );
};
