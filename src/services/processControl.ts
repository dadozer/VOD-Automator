import { spawn } from "child_process";
import fs from "fs";
import { addLog } from "./state";

export interface ProcessControlResult {
  ok: boolean;
  error?: string;
}

const ipcSupportCache = new Map<string, { mtimeMs: number; supported: boolean }>();
const chatPreviewSupportCache = new Map<string, { mtimeMs: number; supported: boolean }>();

function runWin32SuspendResume(pid: number, suspend: boolean): Promise<ProcessControlResult> {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) {
      resolve({ ok: false, error: `Invalid PID: ${pid}` });
      return;
    }

    const fnName = suspend ? "NtSuspendProcess" : "NtResumeProcess";
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -Namespace Win32 -Name ProcCtrl -MemberDefinition '",
      "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);",
      "[DllImport(\"kernel32.dll\", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);",
      "[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr h);",
      "[DllImport(\"ntdll.dll\")] public static extern int NtResumeProcess(IntPtr h);",
      "'",
      `$h = [Win32.ProcCtrl]::OpenProcess([uint32]0x0800, $false, ${pid})`,
      "if ($h -eq [IntPtr]::Zero) { throw 'OpenProcess failed (process may have exited or access denied)' }",
      "try {",
      `  $st = [Win32.ProcCtrl]::${fnName}($h)`,
      "  if ($st -ne 0) { throw ('NTSTATUS error: ' + $st) }",
      "} finally {",
      "  [Win32.ProcCtrl]::CloseHandle($h) | Out-Null",
      "}",
      "[Console]::Out.WriteLine('OK')",
    ].join("\n");

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (res: ProcessControlResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      );

      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        finish({ ok: false, error: `${fnName} timed out after 8s` });
      }, 8000);

      proc.stdout?.on("data", (d: Buffer) => {
        stdout += d.toString();
      });
      proc.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        finish({ ok: false, error: err.message });
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && stdout.includes("OK")) {
          finish({ ok: true });
        } else {
          const msg = stderr.trim() || stdout.trim() || `Exit code ${code}`;
          finish({ ok: false, error: msg });
        }
      });
    } catch (err: any) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

/**
 * Suspends a running OS process by PID so it consumes 0% CPU and GPU compute.
 * Uses Win32 NtSuspendProcess on Windows and SIGSTOP on POSIX platforms.
 */
export async function suspendProcessByPid(pid: number): Promise<ProcessControlResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, error: "Process PID unavailable" };
  }
  if (process.platform === "win32") {
    return runWin32SuspendResume(pid, true);
  }
  try {
    process.kill(pid, "SIGSTOP");
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Resumes a previously suspended OS process by PID.
 * Uses Win32 NtResumeProcess on Windows and SIGCONT on POSIX platforms.
 */
export async function resumeProcessByPid(pid: number): Promise<ProcessControlResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, error: "Process PID unavailable" };
  }
  if (process.platform === "win32") {
    return runWin32SuspendResume(pid, false);
  }
  try {
    process.kill(pid, "SIGCONT");
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Force-terminates a process and all of its children cleanly—even if the process
 * is currently suspended (where SIGTERM / stdin 'q' would be ignored on Windows).
 */
export async function forceKillProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          try {
            killer.kill("SIGKILL");
          } catch {}
          resolve();
        }, 5000);
        killer.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
        killer.on("error", () => {
          clearTimeout(timer);
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
          resolve();
        });
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
        resolve();
      }
    });
    return;
  }

  try {
    process.kill(pid, "SIGCONT");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

/**
 * One-time cached capability probe verifying whether the configured ChatRenderCLI
 * binary advertises `--ipc-control` in `chatrender --help`. Re-probes automatically
 * if the binary's file modification time changes on disk.
 */
export async function probeCliIpcControlSupport(
  binaryPath: string,
  forceRefresh = false
): Promise<boolean> {
  if (!binaryPath || !fs.existsSync(binaryPath)) return false;

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(binaryPath).mtimeMs;
  } catch {
    return false;
  }

  const cached = ipcSupportCache.get(binaryPath);
  if (!forceRefresh && cached && cached.mtimeMs === mtimeMs) {
    return cached.supported;
  }

  const supported = await new Promise<boolean>((resolve) => {
    let output = "";
    let settled = false;
    const finish = (val: boolean) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    try {
      const proc = spawn(binaryPath, ["chatrender", "--help"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        finish(false);
      }, 5000);

      proc.stdout?.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.stderr?.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.on("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      proc.on("close", () => {
        clearTimeout(timer);
        finish(output.includes("--ipc-control"));
      });
    } catch {
      finish(false);
    }
  });

  ipcSupportCache.set(binaryPath, { mtimeMs, supported });
  addLog(
    `[Render IPC] Probed ${binaryPath}: --ipc-control ${supported ? "SUPPORTED" : "not advertised (older CLI build)"}.`,
    "debug"
  );
  return supported;
}

/**
 * One-time cached capability probe verifying whether the configured ChatRenderCLI
 * binary supports the `chatpreview` subcommand (`help chatpreview` exit code 0 or
 * `chatpreview` listed in `--help`). Re-probes automatically on mtime change.
 */
export async function probeCliChatPreviewSupport(
  binaryPath: string,
  forceRefresh = false
): Promise<boolean> {
  if (!binaryPath || !fs.existsSync(binaryPath)) return false;

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(binaryPath).mtimeMs;
  } catch {
    return false;
  }

  const cached = chatPreviewSupportCache.get(binaryPath);
  if (!forceRefresh && cached && cached.mtimeMs === mtimeMs) {
    return cached.supported;
  }

  const supported = await new Promise<boolean>((resolve) => {
    let output = "";
    let settled = false;
    const finish = (val: boolean) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    try {
      const proc = spawn(binaryPath, ["help", "chatpreview"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        finish(false);
      }, 5000);

      proc.stdout?.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.stderr?.on("data", (d: Buffer) => {
        output += d.toString();
      });
      proc.on("error", () => {
        clearTimeout(timer);
        finish(false);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        const ok =
          code === 0 ||
          output.includes("--raw-alpha") ||
          output.includes("--image-quality") ||
          /\bchatpreview\b/i.test(output);
        if (ok && !/unknown verb|not recognized|invalid/i.test(output)) {
          finish(true);
          return;
        }
        // Fallback: check top-level --help verb list
        try {
          let helpOut = "";
          const fallbackProc = spawn(binaryPath, ["--help"], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          const fbTimer = setTimeout(() => {
            try {
              fallbackProc.kill("SIGKILL");
            } catch {}
            finish(false);
          }, 5000);
          fallbackProc.stdout?.on("data", (d: Buffer) => {
            helpOut += d.toString();
          });
          fallbackProc.stderr?.on("data", (d: Buffer) => {
            helpOut += d.toString();
          });
          fallbackProc.on("error", () => {
            clearTimeout(fbTimer);
            finish(false);
          });
          fallbackProc.on("close", () => {
            clearTimeout(fbTimer);
            finish(/\bchatpreview\b/i.test(helpOut));
          });
        } catch {
          finish(false);
        }
      });
    } catch {
      finish(false);
    }
  });

  chatPreviewSupportCache.set(binaryPath, { mtimeMs, supported });
  addLog(
    `[Chat Preview] Probed ${binaryPath}: chatpreview ${supported ? "SUPPORTED" : "not advertised (older CLI build)"}.`,
    "debug"
  );
  return supported;
}

