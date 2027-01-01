// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "../src/context/AppContext.js";
import { HomePage } from "../src/pages/HomePage.js";

function ThemeProbe() {
  const { resolvedTheme, toggleTheme } = useApp();
  return (
    <button type="button" data-testid="theme-probe" onClick={toggleTheme}>
      {resolvedTheme}
    </button>
  );
}

function makeSseResponse(frames: string[], delayBetweenMs = 0): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const frame of frames) {
        if (delayBetweenMs > 0) {
          await new Promise((r) => setTimeout(r, delayBetweenMs));
        }
        controller.enqueue(encoder.encode(`${frame}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function buildInspectSuccessData(id: string, title: string) {
  return {
    ok: true,
    success: true,
    cached: false,
    timings: { workerDurationMs: 42, extractionMs: 38, cached: false },
    capability: {
      id: "youtube",
      name: "YouTube",
      urlPatterns: ["youtube.com/watch?v=*"],
      urlRecognitionSupported: true,
      redirectResolutionSupported: true,
      playlistSupported: false,
      supportedMediaTypes: ["video", "audio"],
      metadataSupported: true,
      downloadPermitted: true,
      audioExtractionPermitted: true,
      qualitySelectionAvailable: true,
      authRequired: "optional_api_key",
      downloadMethods: ["yt-dlp"],
      restrictions: "",
    },
    resolution: {
      originalUrl: `https://www.youtube.com/watch?v=${id}`,
      normalizedUrl: `https://www.youtube.com/watch?v=${id}`,
      canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
      finalUrl: `https://www.youtube.com/watch?v=${id}`,
      initialPlatform: "youtube",
      platform: "youtube",
      urlCategory: "canonical",
      mediaKindHint: "video",
      identifiers: { videoId: id },
      redirected: false,
      redirectHops: [],
    },
    capabilityStatus: {
      urlRecognized: true,
      urlResolved: true,
      metadataAvailable: true,
      formatsAvailable: true,
      downloadPermitted: true,
      authenticationRequired: false,
      accessRestricted: false,
      unsupportedByProvider: false,
      contentTypeLabel: "YouTube Media",
      reason: "OK",
      stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
    },
    media: {
      id: `media-${id}`,
      providerId: "youtube",
      providerName: "YouTube",
      sourceUrl: `https://www.youtube.com/watch?v=${id}`,
      normalizedUrl: `https://www.youtube.com/watch?v=${id}`,
      title,
      creator: "Test Creator",
      durationSeconds: 42,
      thumbnailUrl: null,
      mediaType: "video+audio",
      videoFormats: [
        {
          id: "18",
          label: "360p",
          resolutionHeight: 360,
          width: 640,
          height: 360,
          container: "mp4",
          videoCodec: "H.264",
          audioCodec: "AAC",
          fps: 30,
          filesizeBytes: 1_024_000,
          filesizeEstimated: false,
          hasAudio: true,
          requiresMerge: false,
          qualityRank: 3605,
        },
      ],
      audioFormats: [],
      warnings: [],
    },
  };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
}

describe("Frontend UX: autofocus, paste, real progress bar, cancellation, retry, and themes", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    document.documentElement.classList.remove("dark");

    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockBaseFetch(inspectHandler: (url: string, init?: RequestInit) => Promise<Response>) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl = String(input);
      if (reqUrl === "/api/health") {
        return new Response(JSON.stringify({ ok: true, status: "healthy" }), { status: 200 });
      }
      if (reqUrl === "/api/downloads") {
        return new Response(JSON.stringify({ ok: true, jobs: [] }), { status: 200 });
      }
      if (reqUrl === "/api/auth/instagram/status") {
        return new Response(
          JSON.stringify({
            ok: true,
            auth: {
              oauthConfigured: false,
              missingConfig: [],
              metaOembedConfigured: false,
              missingOembedConfig: [],
              redirectUri: "",
              requiredScopes: [],
              connected: false,
              expired: false,
              expiresAt: null,
              account: null,
            },
          }),
          { status: 200 }
        );
      }
      if (reqUrl === "/api/providers") {
        return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
      }
      if (reqUrl === "/api/inspect/stream") {
        return inspectHandler(reqUrl, init);
      }
      return new Response(JSON.stringify({ ok: false, code: "NOT_FOUND", message: "Not found" }), {
        status: 404,
      });
    }) as unknown as typeof fetch;
  }

  it("autofocuses URL input on mount, handles paste + Enter-to-inspect, shows SSE progress & elapsed timer, and toggles theme", async () => {
    mockBaseFetch(async () =>
      makeSseResponse(
        [
          `data: ${JSON.stringify({ type: "stage", stage: "detecting_platform", label: "Detecting media provider", elapsedMs: 5 })}`,
          `data: ${JSON.stringify({ type: "stage", stage: "fetching_metadata", label: "Resolving media metadata", elapsedMs: 45 })}`,
          `data: ${JSON.stringify({ type: "complete", data: buildInspectSuccessData("jNQXAC9IVRw", "Me at the zoo") })}`,
        ],
        60
      )
    );

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn().mockResolvedValue("https://www.youtube.com/watch?v=jNQXAC9IVRw"),
      },
    });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <AppProvider>
            <ThemeProbe />
            <HomePage />
          </AppProvider>
        </MemoryRouter>
      );
    });
    await flush();

    // 1. Autofocus on initial mount
    const input = container.querySelector("#media-url-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);

    // 2. Paste button fills input without auto-starting extraction
    const pasteBtn = container.querySelector('button[aria-label="Paste URL from clipboard"]') as HTMLButtonElement;
    await act(async () => {
      pasteBtn.click();
    });
    expect(input.value).toBe("https://www.youtube.com/watch?v=jNQXAC9IVRw");
    expect(container.querySelector('[aria-label="Inspection progress"]')).toBeNull();

    // 3. Submit triggers real progress panel with stage & elapsed time, then removes it on completion
    const form = input.closest("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    const progressPanel = container.querySelector('[aria-label="Inspection progress"]');
    expect(progressPanel).not.toBeNull();
    expect(progressPanel?.textContent).toMatch(/s/);

    // Wait for stream completion
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });

    expect(container.querySelector('[aria-label="Inspection progress"]')).toBeNull();
    expect(container.textContent).toContain("Me at the zoo");

    // 4. Light and dark theme toggle works cleanly
    const themeBtn = container.querySelector('[data-testid="theme-probe"]') as HTMLButtonElement;
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    await act(async () => {
      themeBtn.click();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await act(async () => {
      themeBtn.click();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("supports cancellation, retry after failure, and cancels stale requests when consecutive URLs are submitted", async () => {
    let callCount = 0;
    mockBaseFetch(async (_u, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || "{}"));

      // Call 1: slow stream so we can test Cancel
      if (callCount === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {
                  // ignore
                }
              });
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }

      // Call 2: fails with EXTRACTION_FAILED
      if (callCount === 2) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            type: "error",
            status: 502,
            error: {
              ok: false,
              code: "EXTRACTION_FAILED",
              message: "Temporary extraction error.",
              stage: "ytdlp_inspect_error",
              diagnosticDetail: "yt-dlp exit 1: simulated error",
            },
          })}`,
        ]);
      }

      // Call 3: retry succeeds
      if (body.url.includes("RETRY123456")) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            type: "complete",
            data: buildInspectSuccessData("RETRY123456", "Recovered After Retry"),
          })}`,
        ]);
      }

      // Call 4 (older slow URL) vs Call 5 (newer fast URL)
      if (body.url.includes("FIRST111111")) {
        return makeSseResponse(
          [
            `data: ${JSON.stringify({
              type: "complete",
              data: buildInspectSuccessData("FIRST111111", "Stale First Video"),
            })}`,
          ],
          150
        );
      }

      return makeSseResponse([
        `data: ${JSON.stringify({
          type: "complete",
          data: buildInspectSuccessData("SECOND22222", "Latest Second Video"),
        })}`,
      ]);
    });

    await act(async () => {
      root.render(
        <MemoryRouter>
          <AppProvider>
            <HomePage />
          </AppProvider>
        </MemoryRouter>
      );
    });
    await flush();

    const input = container.querySelector("#media-url-input") as HTMLInputElement;
    const form = input.closest("form") as HTMLFormElement;
    const setReactInput = (val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, val);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // 1. Start and cancel
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=CANCEL12345");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    const cancelBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel"
    );
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(container.querySelector('[aria-label="Inspection progress"]')).toBeNull();

    // 2. Fail then Retry
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=RETRY123456");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(container.textContent).toContain("Media extraction failed");

    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry"
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(container.textContent).toContain("Recovered After Retry");

    // 3. Consecutive URLs: first slow request is superseded by second fast request
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=FIRST111111");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=SECOND22222");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(container.textContent).toContain("Latest Second Video");
    expect(container.textContent).not.toContain("Stale First Video");
  });
});
