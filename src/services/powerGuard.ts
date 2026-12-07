import { spawn, ChildProcess } from "child_process";
import { state, addLog } from "./state";
import { registerPowerGuardRefreshHook } from "./heavyJobCoordinator";

export interface SystemWakeInfo {
  sleepStartedAtMs: number;
  wokeAtMs: number;
  sleepDurationSec: number;
}

const SLEEP_CHECK_INTERVAL_MS = 2_000;
const SLEEP_DRIFT_THRESHOLD_MS = 15_000;
const POWER_CHECK_INTERVAL_MS = 5_000;
const RELEASE_GRACE_MS = 15_000;

let sleepWatchdogTimer: NodeJS.Timeout | null = null;
let powerCheckTimer: NodeJS.Timeout | null = null;
let lastWatchdogTickMs = Date.now();
let wakeCallback: ((info: SystemWakeInfo) => void) | null = null;

// Windows keep-awake helper child process holding ES_CONTINUOUS | ES_SYSTEM_REQUIRED
let keepAwakeProc: ChildProcess | null = null;
let keepAwakeHeld = false;
let idleSinceMs = 0;

function formatShortDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

/**
 * Returns true if any live recording, video stitch, VOD backfill, chat render,
 * or GPU compositor job is currently active and requires the PC to stay awake.
 */
export function hasActiveKeepAwakeWork(): boolean {
  const hasLiveSession = Object.values(state.activeDownloadSessions).some(
    (s) => s && !s.isStopped
  );
  if (hasLiveSession) return true;

  const hasRunningTask = Object.values(state.activeTasks).some(
    (t) => t && t.status === "running" && !t.actionRequired
  );
  if (hasRunningTask) return true;

  // Only keep awake for child processes whose owning task is not explicitly paused
  const hasUnpausedProcess = Object.keys(state.activeProcesses).some((procId) => {
    const direct = state.activeTasks[procId];
    if (direct) return direct.status !== "paused";
    const parent = Object.values(state.activeTasks).find(
      (t) => t.activeRenderTaskId === procId || t.activeCompositeTaskId === procId
    );
    if (parent) return parent.status !== "paused";
    return true;
  });
  if (hasUnpausedProcess) return true;

  return false;
}

function acquireWindowsKeepAwake(): void {
  if (process.platform !== "win32") return;
  if (keepAwakeProc && !keepAwakeProc.killed && keepAwakeProc.exitCode === null) {
    return;
  }

  // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001) = 0x80000001
  // Prevents automatic idle sleep while allowing the monitor/display to turn off normally.
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace Win32 -Name PowerGuard -MemberDefinition '[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern uint SetThreadExecutionState(uint esFlags);'",
    "[Win32.PowerGuard]::SetThreadExecutionState([uint32]2147483649) | Out-Null",
    "[Console]::Out.WriteLine('AWAKE_LOCKED')",
    "[Console]::In.ReadLine() | Out-Null",
    "[Win32.PowerGuard]::SetThreadExecutionState([uint32]2147483648) | Out-Null",
  ].join("; ");

  try {
    const proc = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }
    );

    keepAwakeProc = proc;
    keepAwakeHeld = true;

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("AWAKE_LOCKED")) {
        addLog(
          "[Power Guard] Acquired Windows keep-awake lock (ES_SYSTEM_REQUIRED) while active recording or processing tasks are running."
        );
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) {
        addLog(`[Power Guard] Helper warning: ${msg}`, "debug");
      }
    });

    proc.on("exit", () => {
      if (keepAwakeProc === proc) {
        keepAwakeProc = null;
        keepAwakeHeld = false;
      }
    });

    proc.on("error", (err: Error) => {
      if (keepAwakeProc === proc) {
        keepAwakeProc = null;
        keepAwakeHeld = false;
      }
      addLog(`[Power Guard] Unable to start Windows keep-awake helper: ${err.message}`, "debug");
    });
  } catch (err: any) {
    keepAwakeProc = null;
    keepAwakeHeld = false;
    addLog(`[Power Guard] Failed to acquire keep-awake lock: ${err?.message || err}`, "debug");
  }
}

function releaseWindowsKeepAwake(reason = "all tasks completed"): void {
  const proc = keepAwakeProc;
  keepAwakeProc = null;
  const wasHeld = keepAwakeHeld;
  keepAwakeHeld = false;

  if (!proc) return;

  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write("\n");
      proc.stdin.end();
    }
  } catch {}

  const killTimer = setTimeout(() => {
    try {
      if (proc.exitCode === null) proc.kill("SIGTERM");
    } catch {}
  }, 1500);
  killTimer.unref();

  if (wasHeld) {
    addLog(`[Power Guard] Released Windows keep-awake lock (${reason}).`);
  }
}

export function refreshPowerGuard(): void {
  if (process.platform !== "win32") return;

  const active = hasActiveKeepAwakeWork();
  if (active) {
    idleSinceMs = 0;
    acquireWindowsKeepAwake();
  } else if (keepAwakeHeld) {
    const now = Date.now();
    if (idleSinceMs === 0) {
      idleSinceMs = now;
    } else if (now - idleSinceMs >= RELEASE_GRACE_MS) {
      idleSinceMs = 0;
      releaseWindowsKeepAwake("no active recordings or processing tasks");
    }
  }
}

/**
 * Starts both the OS sleep/suspend wall-clock jump watchdog and the Windows
 * keep-awake power guard (ES_SYSTEM_REQUIRED while recordings/tasks are active).
 */
export function startPowerAndSleepMonitors(onWake: (info: SystemWakeInfo) => void): void {
  wakeCallback = onWake;
  lastWatchdogTickMs = Date.now();

  if (sleepWatchdogTimer) {
    clearInterval(sleepWatchdogTimer);
    sleepWatchdogTimer = null;
  }

  sleepWatchdogTimer = setInterval(() => {
    const now = Date.now();
    const deltaMs = now - lastWatchdogTickMs;
    const prevTickMs = lastWatchdogTickMs;
    lastWatchdogTickMs = now;

    if (deltaMs > SLEEP_DRIFT_THRESHOLD_MS) {
      const sleepDurationSec = Math.max(1, Math.round((deltaMs - SLEEP_CHECK_INTERVAL_MS) / 1000));
      const sleptAtStr = new Date(prevTickMs).toLocaleTimeString();
      const wokeAtStr = new Date(now).toLocaleTimeString();

      addLog(
        `[System Wake] Detected OS sleep/suspend of ${formatShortDuration(
          sleepDurationSec
        )} (slept ~${sleptAtStr}, woke ${wokeAtStr}). Checking active sessions for video & chat gaps...`
      );

      if (wakeCallback) {
        try {
          wakeCallback({
            sleepStartedAtMs: prevTickMs,
            wokeAtMs: now,
            sleepDurationSec,
          });
        } catch (err: any) {
          addLog(`[System Wake] Error during wake recovery handler: ${err?.message || err}`);
        }
      }
    }
  }, SLEEP_CHECK_INTERVAL_MS);
  sleepWatchdogTimer.unref();

  if (powerCheckTimer) {
    clearInterval(powerCheckTimer);
    powerCheckTimer = null;
  }

  powerCheckTimer = setInterval(() => {
    refreshPowerGuard();
  }, POWER_CHECK_INTERVAL_MS);
  powerCheckTimer.unref();

  // Perform an immediate initial evaluation
  refreshPowerGuard();
}

export function stopPowerAndSleepMonitors(): void {
  if (sleepWatchdogTimer) {
    clearInterval(sleepWatchdogTimer);
    sleepWatchdogTimer = null;
  }
  if (powerCheckTimer) {
    clearInterval(powerCheckTimer);
    powerCheckTimer = null;
  }
  wakeCallback = null;
  releaseWindowsKeepAwake("server shutting down");
}

registerPowerGuardRefreshHook(refreshPowerGuard);
