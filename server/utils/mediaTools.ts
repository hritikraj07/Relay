import { spawn, type ChildProcess } from "node:child_process";
import { AppError } from "./errors.js";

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

function terminateProcessTree(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
    });
  } else {
    child.kill("SIGTERM");
  }
}

export function runSafeBinary(
  binary: "yt-dlp" | "ffmpeg" | "ffprobe" | "gallery-dl",
  args: string[],
  options: RunToolOptions
): Promise<RunToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      windowsHide: true,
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
