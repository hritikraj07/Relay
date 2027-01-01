import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config/env.js";
import { AppError, isAppError } from "./errors.js";

export type MediaBinaryName = "yt-dlp" | "ffmpeg" | "ffprobe" | "gallery-dl";

export interface RunToolOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  onStderrLine?: (line: string) => void;
  onStdoutLine?: (line: string) => void;
  maxStdoutBytes?: number;
}

export interface RunToolResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const COMMON_UNIX_BIN_DIRS = [
  "/usr/local/bin",
  "/usr/bin",
  "/opt/homebrew/bin",
  "/home/linuxbrew/.linuxbrew/bin",
];

function getConfiguredBinaryPath(binary: MediaBinaryName): string {
  switch (binary) {
    case "yt-dlp":
      return config.ytdlpPath;
    case "gallery-dl":
      return config.galleryDlPath;
    case "ffmpeg":
      return config.ffmpegPath;
    case "ffprobe":
      return config.ffprobePath;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a media binary path from explicit env configuration, common Unix
 * install locations, or falls back to the bare binary name on PATH.
 */
export function resolveBinaryPath(binary: MediaBinaryName): {
  command: string;
  resolvedPath: string | null;
} {
  const configured = getConfiguredBinaryPath(binary);
  if (configured) {
    const abs = path.isAbsolute(configured) ? configured : path.resolve(configured);
    if (isExecutableFile(abs)) {
      return { command: abs, resolvedPath: abs };
    }
    return { command: configured, resolvedPath: null };
  }

  if (process.platform !== "win32") {
    for (const dir of COMMON_UNIX_BIN_DIRS) {
      const candidate = path.join(dir, binary);
      if (isExecutableFile(candidate)) {
        return { command: candidate, resolvedPath: candidate };
      }
    }
  }

  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEntries) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binary}${ext}`);
      if (isExecutableFile(candidate)) {
        return { command: candidate, resolvedPath: candidate };
      }
    }
  }

  return { command: binary, resolvedPath: null };
}

export function isBinaryMissingError(err: unknown): boolean {
  if (isAppError(err) && err.code === "BINARY_UNAVAILABLE") {
    return true;
  }
  const msg = err instanceof Error ? err.message : "";
  return /ENOENT|not installed|could not be started/i.test(msg);
}

const subprocessTrackerStorage = new AsyncLocalStorage<{ subprocessCount: number }>();

export async function trackSubprocesses<T>(
  fn: () => Promise<T>
): Promise<{ result: T; subprocessCount: number }> {
  const store = { subprocessCount: 0 };
  const result = await subprocessTrackerStorage.run(store, fn);
  return { result, subprocessCount: store.subprocessCount };
}

function terminateProcessTree(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
    });
  } else {
    const pid = child.pid;
    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Ignore if already exited
        }
      }
    };
    sendSignal("SIGTERM");
    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        sendSignal("SIGKILL");
      }
    }, 1500);
    forceKillTimer.unref?.();
    child.once("close", () => clearTimeout(forceKillTimer));
  }
}

export function runSafeBinary(
  binary: MediaBinaryName,
  args: string[],
  options: RunToolOptions
): Promise<RunToolResult> {
  const tracked = subprocessTrackerStorage.getStore();
  if (tracked) {
    tracked.subprocessCount += 1;
  }
  const { command } = resolveBinaryPath(binary);

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const maxStdoutBytes = options.maxStdoutBytes ?? 8 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let stdoutOverflow = false;
    let timedOut = false;
    let cancelled = false;
    let stdoutLineBuf = "";
    let stderrLineBuf = "";

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, options.timeoutMs);

    const onAbort = () => {
      cancelled = true;
      terminateProcessTree(child);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        terminateProcessTree(child);
        reject(new AppError("CANCELLED", "Your download was cancelled.", 499));
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length + text.length <= maxStdoutBytes) {
        stdout += text;
      } else {
        stdoutOverflow = true;
      }
      if (options.onStdoutLine) {
        stdoutLineBuf += text;
        const parts = stdoutLineBuf.split(/\r?\n|\r/);
        stdoutLineBuf = parts.pop() ?? "";
        for (const line of parts) {
          if (line) options.onStdoutLine(line);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stderr.length < 64 * 1024) {
        stderr += text;
      }
      if (options.onStderrLine) {
        stderrLineBuf += text;
        const parts = stderrLineBuf.split(/\r?\n|\r/);
        stderrLineBuf = parts.pop() ?? "";
        for (const line of parts) {
          if (line) options.onStderrLine(line);
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      const errno = (err as NodeJS.ErrnoException).code;
      if (errno === "ENOENT") {
        reject(
          new AppError(
            "BINARY_UNAVAILABLE",
            `Required media tool (${binary}) is not installed in this environment (spawn ${command} ENOENT).`,
            503
          )
        );
        return;
      }
      reject(
        new AppError(
          "PROCESSING_FAILED",
          `Required media tool (${binary}) could not be started: ${err.message}`,
          500
        )
      );
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);

      if (stdoutLineBuf && options.onStdoutLine) options.onStdoutLine(stdoutLineBuf);
      if (stderrLineBuf && options.onStderrLine) options.onStderrLine(stderrLineBuf);

      if (cancelled) {
        reject(new AppError("CANCELLED", "Your download was cancelled.", 499));
        return;
      }
      if (timedOut) {
        reject(new AppError("TIMEOUT", "Processing timed out. Please try again.", 504));
        return;
      }
      if (stdoutOverflow) {
        reject(new AppError("PROCESSING_FAILED", "Media metadata exceeded safe memory limits.", 502));
        return;
      }
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}
