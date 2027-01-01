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

function buildInspectSuccessData(id: string, title: string, workerDurationMs = 4200) {
  return {
    ok: true,
    success: true,
    cached: false,
    timings: { workerDurationMs, extractionMs: workerDurationMs - 100, cached: false },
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

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

describe("Frontend UX: autofocus, paste, ETA progress bar, rate-limit cooldown, cancellation, and themes", () => {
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

  it("autofocuses URL input on mount, shows indeterminate fallback then real ETA (no elapsed time), shows completion state, and toggles theme", async () => {
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    mockBaseFetch(async () => {
      await streamGate;
      return makeSseResponse(
        [
          `data: ${JSON.stringify({
            type: "stage",
            stage: "detecting_platform",
            label: "Detecting provider",
            providerId: "youtube",
            elapsedMs: 10,
            eta: {
              estimatedTotalMs: 8000,
              estimatedRemainingMs: 7990,
              source: "history",
              sampleCount: 4,
            },
          })}`,
          `data: ${JSON.stringify({
            type: "stage",
            stage: "fetching_metadata",
            label: "Inspecting media metadata",
            providerId: "youtube",
            elapsedMs: 60,
            eta: {
              estimatedTotalMs: 8000,
              estimatedRemainingMs: 7940,
              source: "history",
              sampleCount: 4,
            },
          })}`,
          `data: ${JSON.stringify({
            type: "complete",
            data: buildInspectSuccessData("jNQXAC9IVRw", "Me at the zoo"),
          })}`,
        ],
        40
      );
    });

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

    // 3. Submit starts with indeterminate fallback "Estimating remaining time...", then transitions to real ETA
    const form = input.closest("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(15);

    const progressPanelInitial = container.querySelector('[aria-label="Inspection progress"]');
    expect(progressPanelInitial).not.toBeNull();
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(progressPanelInitial?.textContent).toContain("Inspecting media...");
    expect(progressPanelInitial?.textContent).toContain("Estimating time remaining...");
    expect(progressPanelInitial?.textContent).not.toContain("Detecting provider");
    expect(progressPanelInitial?.textContent).not.toMatch(/\d+\.\ds/);

    // Duplicate double-submit of same active URL must not restart a second fetch call
    const inspectCallsBefore = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => String(c[0]) === "/api/inspect/stream"
    ).length;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const inspectCallsAfter = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => String(c[0]) === "/api/inspect/stream"
    ).length;
    expect(inspectCallsAfter).toBe(inspectCallsBefore);

    // Release SSE stream and wait for SSE stage events:
    // UI keeps ONE unified indeterminate loading bar, does not show stage names,
    // and updates ETA to "Estimated time remaining: ~XX seconds"
    releaseStream();
    await flush(60);
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    const barEl = container.querySelector('[role="progressbar"]');
    expect(barEl?.getAttribute("aria-valuetext")).toBe("Processing...");
    const etaNode = container.querySelector('[data-testid="inspection-eta-text"]');
    expect(etaNode?.textContent).toMatch(/^Estimated time remaining: ~\d+ seconds?$/);
    expect(container.querySelector('[aria-label="Inspection progress"]')?.textContent).not.toContain(
      "Detecting provider"
    );

    // Wait for stream completion: immediately removes loading bar and displays media
    await flush(160);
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

  it("handles queued message, YouTube 429 cooldown with disabled Retry button and preserved URL, cancellation, and switching URLs", async () => {
    let callCount = 0;
    mockBaseFetch(async (_u, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body || "{}"));

      // Call 1: slow queued stream so we test queue message + Cancel
      if (callCount === 1) {
        return new Response(
          new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: "stage",
                    stage: "queued",
                    label: "Waiting for YouTube availability...",
                    providerId: "youtube",
                    elapsedMs: 12,
                  })}\n\n`
                )
              );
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

      // Call 2: fails with YouTube 429 BOT_CHALLENGE (2s cooldown for fast test)
      if (callCount === 2) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            type: "error",
            status: 429,
            error: {
              ok: false,
              code: "BOT_CHALLENGE",
              message:
                "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link.",
              stage: "ytdlp_inspect_error",
              retryAfterSeconds: 2,
              retryAt: new Date(Date.now() + 2000).toISOString(),
              provider: {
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
                downloadMethods: [],
                restrictions: "",
                officialRoute: {
                  label: "Google Takeout (download your own uploads)",
                  url: "https://takeout.google.com/",
                },
              },
              officialRoute: {
                label: "Google Takeout (download your own uploads)",
                url: "https://takeout.google.com/",
              },
              diagnosticDetail:
                "yt-dlp exit 1: ERROR: [youtube] 6ySoSwzF-7o: Sign in to confirm you're not a bot.",
            },
          })}`,
        ]);
      }

      // Call 3: switching to SoundCloud / other URL while YouTube cooldown is active succeeds immediately
      if (body.url.includes("soundcloud.com")) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            type: "complete",
            data: buildInspectSuccessData("SC_TRACK", "Other Provider Still Works"),
          })}`,
        ]);
      }

      // Call 4: timeout error returns 504 EXTRACTION_TIMEOUT with diagnostic details
      if (body.url.includes("TIMEOUT1234")) {
        return makeSseResponse([
          `data: ${JSON.stringify({
            type: "error",
            status: 504,
            error: {
              ok: false,
              code: "EXTRACTION_TIMEOUT",
              message:
                "The source or extraction server took too long to respond. Please try again later.",
              stage: "ytdlp_inspect_timeout",
              diagnosticDetail: "yt-dlp timed out after 27600 ms",
              timings: { workerDurationMs: 46578 },
            },
          })}`,
        ]);
      }

      // Call 5 (older slow URL) vs Call 6 (newer fast URL)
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

    // 1. Start queued inspection, verify single unified loading bar with indeterminate ETA, then Cancel
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=CANCEL12345");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(30);
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(container.textContent).toContain("Inspecting media...");
    expect(container.textContent).toContain("Estimating time remaining...");
    expect(container.textContent).not.toContain("Waiting for YouTube availability...");

    const cancelBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel"
    );
    expect(cancelBtn).toBeTruthy();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(container.querySelector('[aria-label="Inspection progress"]')).toBeNull();

    // 2. YouTube 429 RATE_LIMITED: preserves URL, disables Retry with countdown, re-enables after cooldown
    const ytRateUrl = "https://www.youtube.com/watch?v=6ySoSwzF-7o";
    await act(async () => {
      setReactInput(ytRateUrl);
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(30);

    expect(container.textContent).toContain("YouTube is temporarily unavailable");
    expect(container.textContent).toContain(
      "YouTube is unavailable from the current extraction server."
    );
    expect(container.textContent).toContain(
      "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link."
    );
    expect(container.textContent).toContain("Retry cooldown:");
    expect(container.textContent).toContain(
      "Waiting for the cooldown does not guarantee availability"
    );
    const actionsGroup = container.querySelector('[aria-label="Alternative actions"]') as HTMLElement | null;
    expect(actionsGroup).toBeTruthy();
    expect(actionsGroup?.getAttribute("role")).toBe("group");
    expect(actionsGroup?.className).toContain("gap-3");
    expect(actionsGroup?.className).toContain("sm:flex-wrap");
    const actionButtons = Array.from(actionsGroup?.querySelectorAll("button") ?? []);
    expect(actionButtons.map((b) => b.textContent?.trim())).toEqual([
      "Try another provider link",
      "Import owned media",
      "View supported providers",
    ]);
    for (const btn of actionButtons) {
      expect(btn.disabled).toBe(false);
      expect(btn.tabIndex).toBeGreaterThanOrEqual(0);
      expect(btn.className).toContain("sm:shrink-0");
    }

    // Verify each alternative action is independently clickable and accessible
    await act(async () => {
      actionButtons[0]!.click();
    });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(ytRateUrl);

    await act(async () => {
      actionButtons[2]!.click();
    });
    expect(document.body.textContent).toContain("Provider Capability Registry");
    const closeProvidersBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Close") || b.getAttribute("aria-label")?.toLowerCase().includes("close")
    );
    await act(async () => {
      closeProvidersBtn?.click();
    });

    await act(async () => {
      actionButtons[1]!.click();
    });
    expect(document.body.textContent).toContain("Import");
    const closeImportBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Close") || b.getAttribute("aria-label")?.toLowerCase().includes("close")
    );
    await act(async () => {
      closeImportBtn?.click();
    });

    expect(container.textContent).toContain("Google Takeout (download your own uploads)");
    expect(input.value).toBe(ytRateUrl);

    const cooldownRetryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry in ")
    ) as HTMLButtonElement | undefined;
    expect(cooldownRetryBtn).toBeTruthy();
    expect(cooldownRetryBtn?.disabled).toBe(true);

    // Client-side cooldown guard: re-submitting YouTube during cooldown sends 0 network requests
    const callsBeforeBlockedSubmit = callCount;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(callCount).toBe(callsBeforeBlockedSubmit);

    // Wait 2.1s for cooldown expiry and verify Retry becomes available
    await flush(2100);
    const unlockedRetryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry"
    ) as HTMLButtonElement | undefined;
    expect(unlockedRetryBtn).toBeTruthy();
    expect(unlockedRetryBtn?.disabled).toBe(false);

    // 3. Other providers remain usable immediately during or after cooldown
    await act(async () => {
      setReactInput("https://soundcloud.com/forss/flickermood");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(30);
    expect(container.textContent).toContain("Other Provider Still Works");

    // 4. Timeout error displays clean message + Retry button, keeping durations inside collapsed Developer details
    await act(async () => {
      setReactInput("https://www.youtube.com/watch?v=TIMEOUT1234");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush(30);
    expect(container.textContent).toContain("Extraction timed out");
    expect(container.textContent).toContain(
      "The source or extraction server took too long to respond. Please try again later."
    );
    expect(container.textContent).not.toContain("46578 ms");
    expect(container.textContent).not.toContain("ytdlp_inspect_timeout");

    // 5. Switching URLs mid-inspection cancels stale request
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
    await flush(220);
    expect(container.textContent).toContain("Latest Second Video");
    expect(container.textContent).not.toContain("Stale First Video");
  });
});
