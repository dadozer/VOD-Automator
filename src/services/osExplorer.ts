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
 * Encodes a PowerShell script string as UTF-16LE Base64 for `-EncodedCommand`.
 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * Builds a self-contained PowerShell + Win32 helper that runs inside the interactive
 * desktop user session (Session > 0), opens the target folder in File Explorer,
 * locates the matching Explorer window via Shell.Application, restores it if minimized,
 * and brings it to the foreground in front of the browser.
 *
 * The folder path is embedded as UTF-8 Base64 so special characters, spaces, quotes,
 * and non-ASCII folder names never suffer shell-escaping issues.
 */
export function buildWindowsExplorerForegroundHelperScript(winPath: string): string {
  const normalizedPath = path.win32.normalize(winPath);
  const targetPathB64 = Buffer.from(normalizedPath, "utf8").toString("base64");
  const explorerArg = formatWindowsExplorerArgument(normalizedPath);
  const explorerArgB64 = Buffer.from(explorerArg, "utf8").toString("base64");

  const rawScript = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$targetPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetPathB64}'))
$explorerArg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${explorerArgB64}'))

if ([string]::IsNullOrWhiteSpace($env:WINDIR)) {
  $explorerExe = 'C:\Windows\explorer.exe'
} else {
  $explorerExe = Join-Path $env:WINDIR 'explorer.exe'
}

function Normalize-FolderPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return '' }
  $full = $p.Trim().Replace('/', '\')
  if ($full -match '^[A-Za-z]:\\?$') {
    return ($full.Substring(0, 2).ToLowerInvariant() + '\')
  }
  return $full.TrimEnd('\').ToLowerInvariant()
}

function Get-ExplorerWindowEntries($shellObj) {
  $list = @()
  if ($null -eq $shellObj) { return $list }
  try {
    foreach ($w in @($shellObj.Windows())) {
      try {
        $h = [int64]$w.HWND
        if ($h -le 0) { continue }
        $p = ''
        try {
          if ($w.Document -and $w.Document.Folder -and $w.Document.Folder.Self) {
            $p = [string]$w.Document.Folder.Self.Path
          }
        } catch {}
        if ([string]::IsNullOrWhiteSpace($p)) {
          try {
            $u = [string]$w.LocationURL
            if ($u -and $u.StartsWith('file:', [System.StringComparison]::OrdinalIgnoreCase)) {
              $p = ([System.Uri]$u).LocalPath
            }
          } catch {}
        }
        $list += [PSCustomObject]@{ Hwnd = $h; NormPath = (Normalize-FolderPath $p) }
      } catch {}
    }
  } catch {}
  return $list
}

$normTarget = Normalize-FolderPath $targetPath
$shell = $null
$beforeHwnds = @{}
try {
  $shell = New-Object -ComObject Shell.Application
  foreach ($entry in (Get-ExplorerWindowEntries $shell)) {
    $beforeHwnds[$entry.Hwnd] = $true
  }
} catch {}

Start-Process -FilePath $explorerExe -ArgumentList $explorerArg

$focusCs = @'
using System;
using System.Runtime.InteropServices;
public static class VodWindowFocus
{
    private const int SW_SHOW = 5;
    private const int SW_RESTORE = 9;
    private const int ASFW_ANY = -1;
    private const byte VK_MENU = 0x12;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint SWP_NOSIZE = 0x0001;
    private const uint SWP_NOMOVE = 0x0002;
    private const uint SWP_SHOWWINDOW = 0x0040;
    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] private static extern bool AllowSetForegroundWindow(int dwProcessId);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    public static bool BringToFront(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        AllowSetForegroundWindow(ASFW_ANY);
        ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
        IntPtr fgHwnd = GetForegroundWindow();
        if (fgHwnd == hwnd) return true;
        uint curThread = GetCurrentThreadId();
        uint fgPid;
        uint fgThread = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, out fgPid) : 0;
        uint targetPid;
        uint targetThread = GetWindowThreadProcessId(hwnd, out targetPid);
        bool attachedFg = false;
        bool attachedTarget = false;
        try
        {
            if (fgThread != 0 && fgThread != curThread) attachedFg = AttachThreadInput(curThread, fgThread, true);
            if (targetThread != 0 && targetThread != curThread && targetThread != fgThread) attachedTarget = AttachThreadInput(curThread, targetThread, true);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
            if (attachedFg) AttachThreadInput(curThread, fgThread, false);
        }
        if (GetForegroundWindow() == hwnd) return true;
        keybd_event(VK_MENU, 0, KEYEVENTF_EXTENDEDKEY, UIntPtr.Zero);
        try
        {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            keybd_event(VK_MENU, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP, UIntPtr.Zero);
        }
        if (GetForegroundWindow() == hwnd) return true;
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        return GetForegroundWindow() == hwnd;
    }
}
'@

try {
  if (-not ('VodWindowFocus' -as [type])) {
    Add-Type -TypeDefinition $focusCs -Language CSharp
  }
} catch {}

if ($null -eq $shell) {
  try { $shell = New-Object -ComObject Shell.Application } catch {}
}

$targetHwnd = [int64]0
for ($iter = 0; $iter -lt 25; $iter++) {
  $entries = Get-ExplorerWindowEntries $shell
  $newPathMatch = [int64]0
  $existingPathMatch = [int64]0
  $newAny = [int64]0

  foreach ($entry in $entries) {
    $isNew = -not $beforeHwnds.ContainsKey($entry.Hwnd)
    if ($entry.NormPath -eq $normTarget) {
      if ($isNew) {
        $newPathMatch = $entry.Hwnd
        break
      } elseif ($existingPathMatch -eq 0) {
        $existingPathMatch = $entry.Hwnd
      }
    } elseif ($isNew -and $newAny -eq 0) {
      $newAny = $entry.Hwnd
    }
  }

  if ($newPathMatch -ne 0) {
    $targetHwnd = $newPathMatch
    break
  }
  if ($iter -ge 3) {
    if ($existingPathMatch -ne 0) {
      $targetHwnd = $existingPathMatch
      break
    }
    if ($newAny -ne 0) {
      $targetHwnd = $newAny
      break
    }
  }
  Start-Sleep -Milliseconds 100
}

if ($targetHwnd -ne 0 -and ('VodWindowFocus' -as [type])) {
  $ptr = [IntPtr]$targetHwnd
  [void][VodWindowFocus]::BringToFront($ptr)
  Start-Sleep -Milliseconds 150
  if ([VodWindowFocus]::GetForegroundWindow() -ne $ptr) {
    [void][VodWindowFocus]::BringToFront($ptr)
  }
}
`;

  return rawScript
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .join("\n");
}

/**
 * Inline PowerShell + C# Win32 P/Invoke bridge that detects Session 0 (Windows Service)
 * and launches a hidden interactive-session helper (or explorer.exe fallback) inside the
 * active desktop user session using WTSGetActiveConsoleSessionId / WTSEnumerateSessionsW +
 * WTSQueryUserToken + DuplicateTokenEx + CreateEnvironmentBlock + CreateProcessAsUserW.
 *
 * Arguments are supplied via environment variables (`VOD_OPEN_FOLDER_PATH`,
 * `VOD_OPEN_HELPER_ENCODED`, `VOD_PS_EXE`) to eliminate shell-escaping edge cases.
 */
export const WINDOWS_SESSION_EXPLORER_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $targetArg = $env:VOD_OPEN_FOLDER_PATH
  $encodedHelper = $env:VOD_OPEN_HELPER_ENCODED
  if ([string]::IsNullOrWhiteSpace($targetArg)) {
    Write-Output 'ERR:Missing target folder path.'
    exit 1
  }

  $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
  if ([string]::IsNullOrWhiteSpace($env:WINDIR)) {
    $explorerExe = 'C:\Windows\explorer.exe'
    $defaultPsExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  } else {
    $explorerExe = Join-Path $env:WINDIR 'explorer.exe'
    $defaultPsExe = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
  }

  $psExe = $env:VOD_PS_EXE
  if ([string]::IsNullOrWhiteSpace($psExe) -or -not (Test-Path $psExe)) {
    $psExe = $defaultPsExe
  }

  if ($currentSessionId -gt 0) {
    if (-not [string]::IsNullOrWhiteSpace($encodedHelper) -and (Test-Path $psExe)) {
      Start-Process -FilePath $psExe -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encodedHelper) -WindowStyle Hidden
    } else {
      Start-Process -FilePath $explorerExe -ArgumentList $targetArg
    }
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
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint NORMAL_PRIORITY_CLASS = 0x00000020;
    private const int STARTF_USESHOWWINDOW = 0x00000001;
    private const short SW_HIDE = 0;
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

    public static uint LaunchInActiveSession(string exePath, string arguments, bool hideWindow)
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
            if (hideWindow)
            {
                creationFlags |= CREATE_NO_WINDOW;
            }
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
            si.wShowWindow = hideWindow ? SW_HIDE : SW_SHOW;

            StringBuilder cmdLine = new StringBuilder("\"" + exePath + "\" " + arguments);
            if (!CreateProcessAsUser(
                primaryToken,
                exePath,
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

  if (-not [string]::IsNullOrWhiteSpace($encodedHelper) -and (Test-Path $psExe)) {
    $helperArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand " + $encodedHelper
    $launchedSession = [VodSessionBridge]::LaunchInActiveSession($psExe, $helperArgs, $true)
  } else {
    $launchedSession = [VodSessionBridge]::LaunchInActiveSession($explorerExe, $targetArg, $false)
  }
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
    const psExe = getWindowsPowerShellPath();
    const explorerExe = path.join(process.env.WINDIR || "C:\\Windows", "explorer.exe");
    const arg = /^[A-Za-z]:\\$/.test(winPath) ? winPath : winPath.replace(/\\+$/, "");
    const encodedHelper = encodePowerShellCommand(
      buildWindowsExplorerForegroundHelperScript(winPath)
    );

    const fallbackDirectExplorer = () => {
      const fallbackChild = spawn(explorerExe, [arg], {
        detached: true,
        stdio: "ignore",
      });
      fallbackChild.on("error", (err) => {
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
        fallbackChild.unref();
        resolve({ success: true, folderPath: winPath, sessionBridged: false });
      }, 200);
    };

    let settled = false;
    const child = spawn(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodedHelper,
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      }
    );

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      addLog(`[Explorer] Interactive foreground helper failed (${err.message}). Falling back to explorer.exe...`);
      fallbackDirectExplorer();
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
    const encodedHelper = encodePowerShellCommand(
      buildWindowsExplorerForegroundHelperScript(winPath)
    );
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
          VOD_OPEN_HELPER_ENCODED: encodedHelper,
          VOD_PS_EXE: psExe,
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
          `[Explorer] Bridged Session 0 service -> active desktop Session ${desktopSession} (foreground focus) for ${winPath}`
        );
        finish({ success: true, folderPath: winPath, sessionBridged: true });
        return;
      }

      if (code === 0 && out.includes("OK:INTERACTIVE:")) {
        const match = out.match(/OK:INTERACTIVE:(\d+)/);
        cachedWindowsSessionId = match ? parseInt(match[1], 10) : 1;
        addLog(
          `[Explorer] Opened Windows Explorer in interactive Session ${cachedWindowsSessionId} (foreground focus) for ${winPath}`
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
    // skip the Session 0 bridge check and invoke the hidden foreground helper directly.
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
