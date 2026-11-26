import fs from "fs";
import os from "os";
import path from "path";
import { spawn, exec, execFile } from "child_process";
import { addLog, PROJECT_ROOT, getResolvedSavePath } from "./state";

export interface OpenFolderResult {
  success: boolean;
  folderPath: string;
  sessionBridged?: boolean;
  error?: string;
}

let cachedWindowsSessionId: number | null = null;

function getWindowsPowerShellPath(): string {
  const windir = process.env.WINDIR || "C:\\Windows";
  const fullPath = path.join(
    windir,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  return fs.existsSync(fullPath) ? fullPath : "powershell.exe";
}

/**
 * Formats a Windows folder path safely for explorer.exe command line arguments.
 * Non-root folders must not keep a trailing backslash (which can escape a closing quote),
 * while drive roots like `E:\` are passed unquoted so Explorer opens the drive root directly.
 */
export function formatWindowsExplorerArgument(winPath: string): string {
  const normalized = path.win32.normalize(winPath);
  if (/^[A-Za-z]:\\$/.test(normalized)) {
    return normalized;
  }
  const trimmed = normalized.replace(/\\+$/, "");
  return `"${trimmed.replace(/"/g, "")}"`;
}

/**
 * Inline PowerShell + C# Win32 P/Invoke bridge that detects Session 0 (Windows Service)
 * and launches explorer.exe inside the active interactive desktop user session
 * using WTSGetActiveConsoleSessionId / WTSEnumerateSessionsW + WTSQueryUserToken +
 * DuplicateTokenEx + CreateEnvironmentBlock + CreateProcessAsUserW.
 *
 * The target folder path is supplied via the VOD_OPEN_FOLDER_PATH environment variable
 * to eliminate any shell-escaping or command-injection edge cases.
 */
export const WINDOWS_SESSION_EXPLORER_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $targetArg = $env:VOD_OPEN_FOLDER_PATH
  if ([string]::IsNullOrWhiteSpace($targetArg)) {
    Write-Output 'ERR:Missing target folder path.'
    exit 1
  }

  $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
  if ([string]::IsNullOrWhiteSpace($env:WINDIR)) {
    $explorerExe = 'C:\Windows\explorer.exe'
  } else {
    $explorerExe = Join-Path $env:WINDIR 'explorer.exe'
  }

  if ($currentSessionId -gt 0) {
    Start-Process -FilePath $explorerExe -ArgumentList $targetArg
    Write-Output ("OK:INTERACTIVE:" + $currentSessionId)
    exit 0
  }

  $csCode = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class VodSessionBridge
{
    private const uint MAXIMUM_ALLOWED = 0x02000000;
    private const int SecurityImpersonation = 2;
    private const int TokenPrimary = 1;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint NORMAL_PRIORITY_CLASS = 0x00000020;
    private const int STARTF_USESHOWWINDOW = 0x00000001;
    private const short SW_SHOW = 5;
    private const int WTSActive = 0;
    private const int WTSConnected = 1;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WTS_SESSION_INFO
    {
        public uint SessionID;
        [MarshalAs(UnmanagedType.LPWStr)]
        public string pWinStationName;
        public int State;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("wtsapi32.dll", EntryPoint = "WTSEnumerateSessionsW", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool WTSEnumerateSessions(
        IntPtr hServer,
        int Reserved,
        int Version,
        out IntPtr ppSessionInfo,
        out int pCount);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr pMemory);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQueryUserToken(uint sessionId, out IntPtr phToken);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool DuplicateTokenEx(
        IntPtr hExistingToken,
        uint dwDesiredAccess,
        IntPtr lpTokenAttributes,
        int ImpersonationLevel,
        int TokenType,
        out IntPtr phNewToken);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool CreateEnvironmentBlock(
        out IntPtr lpEnvironment,
        IntPtr hToken,
        bool bInherit);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

    [DllImport("advapi32.dll", EntryPoint = "CreateProcessAsUserW", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUser(
        IntPtr hToken,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    private static bool TryGetUserToken(out uint targetSessionId, out IntPtr userToken, out int lastError)
    {
        targetSessionId = 0;
        userToken = IntPtr.Zero;
        lastError = 0;

        uint consoleId = WTSGetActiveConsoleSessionId();
        if (consoleId != 0xFFFFFFFF && consoleId > 0)
        {
            if (WTSQueryUserToken(consoleId, out userToken))
            {
                targetSessionId = consoleId;
                return true;
            }
            lastError = Marshal.GetLastWin32Error();
        }

        IntPtr pSessions = IntPtr.Zero;
        int count = 0;
        if (WTSEnumerateSessions(IntPtr.Zero, 0, 1, out pSessions, out count))
        {
            try
            {
                int structSize = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                int[] preferredStates = new int[] { WTSActive, WTSConnected };
                foreach (int desiredState in preferredStates)
                {
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr itemPtr = new IntPtr(pSessions.ToInt64() + (long)i * structSize);
                        WTS_SESSION_INFO info = (WTS_SESSION_INFO)Marshal.PtrToStructure(itemPtr, typeof(WTS_SESSION_INFO));
                        if (info.SessionID == 0 || info.SessionID == consoleId) continue;
                        if (info.State != desiredState) continue;

                        if (WTSQueryUserToken(info.SessionID, out userToken))
                        {
                            targetSessionId = info.SessionID;
                            return true;
                        }
                        lastError = Marshal.GetLastWin32Error();
                    }
                }
            }
            finally
            {
                WTSFreeMemory(pSessions);
            }
        }
        else if (lastError == 0)
        {
            lastError = Marshal.GetLastWin32Error();
        }

        return false;
    }

    public static uint LaunchInActiveSession(string explorerExe, string folderArg)
    {
        uint sessionId;
        IntPtr userToken = IntPtr.Zero;
        IntPtr primaryToken = IntPtr.Zero;
        IntPtr envBlock = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try
        {
            int tokenErr;
            if (!TryGetUserToken(out sessionId, out userToken, out tokenErr))
            {
                if (tokenErr == 1314)
                {
                    throw new Win32Exception(tokenErr, "Service lacks LocalSystem privilege (ERROR_PRIVILEGE_NOT_HELD) to open Explorer in the interactive desktop session.");
                }
                if (tokenErr == 1008 || tokenErr == 0)
                {
                    throw new Exception("No active signed-in Windows desktop session was found.");
                }
                throw new Win32Exception(tokenErr, "WTSQueryUserToken failed with Win32 error " + tokenErr + ".");
            }

            if (!DuplicateTokenEx(userToken, MAXIMUM_ALLOWED, IntPtr.Zero, SecurityImpersonation, TokenPrimary, out primaryToken))
            {
                int err = Marshal.GetLastWin32Error();
                throw new Win32Exception(err, "DuplicateTokenEx failed with Win32 error " + err + ".");
            }

            uint creationFlags = NORMAL_PRIORITY_CLASS;
            if (CreateEnvironmentBlock(out envBlock, primaryToken, false))
            {
                creationFlags |= CREATE_UNICODE_ENVIRONMENT;
            }
            else
            {
                envBlock = IntPtr.Zero;
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = @"winsta0\default";
            si.dwFlags = STARTF_USESHOWWINDOW;
            si.wShowWindow = SW_SHOW;

            StringBuilder cmdLine = new StringBuilder("\"" + explorerExe + "\" " + folderArg);
            if (!CreateProcessAsUser(
                primaryToken,
                explorerExe,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                creationFlags,
                envBlock,
                null,
                ref si,
                out pi))
            {
                int err = Marshal.GetLastWin32Error();
                throw new Win32Exception(err, "CreateProcessAsUser failed with Win32 error " + err + ".");
            }

            return sessionId;
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (envBlock != IntPtr.Zero) DestroyEnvironmentBlock(envBlock);
            if (primaryToken != IntPtr.Zero) CloseHandle(primaryToken);
            if (userToken != IntPtr.Zero) CloseHandle(userToken);
        }
    }
}
'@

  if (-not ('VodSessionBridge' -as [type])) {
    Add-Type -TypeDefinition $csCode -Language CSharp
  }

  $launchedSession = [VodSessionBridge]::LaunchInActiveSession($explorerExe, $targetArg)
  Write-Output ("OK:SESSION0:" + $launchedSession)
  exit 0
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException -and $_.Exception.InnerException.Message) {
    $msg = $_.Exception.InnerException.Message
  }
  Write-Output ("ERR:" + $msg)
  exit 1
}
`.trim();

function spawnInteractiveWindowsExplorer(winPath: string): Promise<OpenFolderResult> {
  return new Promise((resolve) => {
    const explorerExe = path.join(process.env.WINDIR || "C:\\Windows", "explorer.exe");
    const arg = /^[A-Za-z]:\\$/.test(winPath) ? winPath : winPath.replace(/\\+$/, "");

    let settled = false;
    const child = spawn(explorerExe, [arg], {
      detached: true,
      stdio: "ignore",
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      addLog(`[Explorer] Direct explorer spawn failed (${err.message}). Trying shell start...`);
      exec(`start "" "${arg}"`, (execErr) => {
        if (execErr) {
          addLog(`[Explorer] Error opening folder: ${execErr.message}`);
          resolve({ success: false, folderPath: winPath, error: execErr.message });
        } else {
          resolve({ success: true, folderPath: winPath, sessionBridged: false });
        }
      });
    });

    setTimeout(() => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve({ success: true, folderPath: winPath, sessionBridged: false });
      }
    }, 200);
  });
}

let cachedBridgeScriptPath: string | null = null;

function ensureWindowsSessionBridgeScript(): string {
  const scriptContent = WINDOWS_SESSION_EXPLORER_PS1 + "\r\n";
  if (cachedBridgeScriptPath) {
    try {
      if (fs.existsSync(cachedBridgeScriptPath)) {
        const existing = fs.readFileSync(cachedBridgeScriptPath, "utf8");
        if (existing === scriptContent) {
          return cachedBridgeScriptPath;
        }
      }
    } catch {
      // Rewrite below
    }
  }

  const candidatePaths = [
    path.join(os.tmpdir(), "vod-automator-session-bridge.ps1"),
    path.join(PROJECT_ROOT, ".vod-automator-session-bridge.ps1"),
  ];

  let lastErr: any = null;
  for (const candidate of candidatePaths) {
    try {
      fs.writeFileSync(candidate, scriptContent, "utf8");
      cachedBridgeScriptPath = candidate;
      return candidate;
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `Unable to write PowerShell session bridge script: ${lastErr?.message || "permission denied"}`
  );
}

function launchWindowsExplorerViaSessionBridge(winPath: string): Promise<OpenFolderResult> {
  return new Promise((resolve) => {
    let scriptPath: string;
    try {
      scriptPath = ensureWindowsSessionBridgeScript();
    } catch (err: any) {
      addLog(`[Explorer] ${err.message}`);
      resolve({ success: false, folderPath: winPath, error: err.message });
      return;
    }

    const psExe = getWindowsPowerShellPath();
    const explorerArg = formatWindowsExplorerArgument(winPath);
    let settled = false;
    let stdout = "";
    let stderr = "";

    const child = spawn(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
      ],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          VOD_OPEN_FOLDER_PATH: explorerArg,
        },
      }
    );

    const finish = (result: OpenFolderResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      addLog(`[Explorer] Session bridge timed out for ${winPath}`);
      finish({
        success: false,
        folderPath: winPath,
        error: "Timed out waiting for Windows Explorer session bridge.",
      });
    }, 15000);

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      addLog(`[Explorer] Failed to start PowerShell session bridge: ${err.message}`);
      finish({
        success: false,
        folderPath: winPath,
        error: err.message,
      });
    });

    child.on("close", (code) => {
      const out = stdout.trim();
      const errText = stderr.trim();

      if (code === 0 && out.includes("OK:SESSION0:")) {
        cachedWindowsSessionId = 0;
        const match = out.match(/OK:SESSION0:(\d+)/);
        const desktopSession = match ? match[1] : "1";
        addLog(
          `[Explorer] Bridged Session 0 service -> active desktop Session ${desktopSession} for ${winPath}`
        );
        finish({ success: true, folderPath: winPath, sessionBridged: true });
        return;
      }

      if (code === 0 && out.includes("OK:INTERACTIVE:")) {
        const match = out.match(/OK:INTERACTIVE:(\d+)/);
        cachedWindowsSessionId = match ? parseInt(match[1], 10) : 1;
        addLog(
          `[Explorer] Opened Windows Explorer in interactive Session ${cachedWindowsSessionId} for ${winPath}`
        );
        finish({ success: true, folderPath: winPath, sessionBridged: false });
        return;
      }

      const structuredErr = out.match(/ERR:(.*)/)?.[1]?.trim();
      const detail =
        structuredErr ||
        errText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)[0] ||
        out ||
        `PowerShell session bridge exited with code ${code}`;

      addLog(`[Explorer] Session bridge error for ${winPath}: ${detail}`);
      finish({
        success: false,
        folderPath: winPath,
        error: detail,
      });
    });
  });
}

export function resolveTargetFolderPath(targetPath?: string): string {
  if (!targetPath) {
    return getResolvedSavePath();
  }
  if (targetPath.toLowerCase().includes("newdownloader")) {
    const afterDownloads = targetPath.replace(/^.*?[\\/]downloads[\\/]?/i, "");
    return afterDownloads
      ? path.join(getResolvedSavePath(), afterDownloads)
      : getResolvedSavePath();
  }
  if (path.isAbsolute(targetPath)) {
    return path.normalize(targetPath);
  }
  return path.resolve(PROJECT_ROOT, targetPath);
}

export async function openFolderInOs(targetPath?: string): Promise<OpenFolderResult> {
  const resolved = resolveTargetFolderPath(targetPath);

  try {
    if (!fs.existsSync(resolved)) {
      await fs.promises.mkdir(resolved, { recursive: true }).catch(() => {});
    }
  } catch {
    // Non-fatal; OS file manager will report if inaccessible
  }

  addLog(`[Explorer] Opening folder in OS file manager: ${resolved}`);

  if (process.platform === "win32") {
    const winPath = path.normalize(resolved);
    // Once we know we are running directly in an interactive user session (> 0),
    // skip PowerShell overhead and launch explorer.exe immediately.
    if (cachedWindowsSessionId !== null && cachedWindowsSessionId > 0) {
      return spawnInteractiveWindowsExplorer(winPath);
    }
    return launchWindowsExplorerViaSessionBridge(winPath);
  }

  return new Promise((resolve) => {
    try {
      if (process.platform === "darwin") {
        execFile("open", [resolved], (err) => {
          if (err) {
            addLog(`[Explorer] Error opening folder on macOS: ${err.message}`);
            resolve({ success: false, folderPath: resolved, error: err.message });
          } else {
            resolve({ success: true, folderPath: resolved });
          }
        });
      } else {
        execFile("xdg-open", [resolved], (err) => {
          if (err) {
            addLog(`[Explorer] Error opening folder on Linux: ${err.message}`);
            resolve({ success: false, folderPath: resolved, error: err.message });
          } else {
            resolve({ success: true, folderPath: resolved });
          }
        });
      }
    } catch (err: any) {
      addLog(`[Explorer] Exception opening folder: ${err.message}`);
      resolve({ success: false, folderPath: resolved, error: err.message });
    }
  });
}
