import type {
  ApiErrorResponse,
  DownloadJob,
  FilenameConvention,
  InspectUrlResponse,
  InspectionCapabilityStatus,
  InspectionEtaEstimate,
  InspectionStreamEvent,
  InspectionTimings,
  InstagramAuthStatus,
  InstagramMediaItem,
  InstagramUiState,
  MediaTypeKind,
  ProcessingState,
  ProviderCapability,
  ProviderDiagnosticReport,
  ProviderId,
  ProviderTestResult,
  ResolvedMediaReference,
  ServerStorageInfo,
  SystemHealthReport,
} from "@shared/types";

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  readonly stage?: string;
  readonly diagnosticDetail?: string;
  readonly retryAfterSeconds?: number;
  readonly retryAt?: string;
  readonly timings?: InspectionTimings;
  readonly provider?: ProviderCapability;
  readonly officialRoute?: { label: string; url: string };
  readonly instagramState?: InstagramUiState;
  readonly instagramAuth?: InstagramAuthStatus;
  readonly resolution?: ResolvedMediaReference;
  readonly capabilityStatus?: InspectionCapabilityStatus;

  constructor(payload: ApiErrorResponse, status: number) {
    super(payload.message);
    this.name = "ApiClientError";
    this.code = payload.code;
    this.status = status;
    this.requestId = payload.requestId;
    this.stage = payload.stage;
    this.diagnosticDetail = payload.diagnosticDetail;
    this.retryAfterSeconds = payload.retryAfterSeconds;
    this.retryAt = payload.retryAt;
    this.timings = payload.timings;
    this.provider = payload.provider;
    this.officialRoute = payload.officialRoute;
    this.instagramState = payload.instagramState;
    this.instagramAuth = payload.instagramAuth;
    this.resolution = payload.resolution;
    this.capabilityStatus = payload.capabilityStatus;
  }
}

async function requestJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  const retryAfterHeader = Number.parseInt(res.headers.get("Retry-After") || "", 10);
  const retryAfterSecondsFallback =
    Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined;

  const data = (await res.json().catch(() => null)) as (T & { ok?: boolean }) | ApiErrorResponse | null;
  if (!res.ok || !data || ("ok" in data && data.ok === false)) {
    const errPayload: ApiErrorResponse =
      data && "code" in data && "message" in data
        ? {
            ...(data as ApiErrorResponse),
            ...(typeof (data as ApiErrorResponse).retryAfterSeconds !== "number" &&
            retryAfterSecondsFallback !== undefined
              ? { retryAfterSeconds: retryAfterSecondsFallback }
              : {}),
          }
        : res.status === 502 || res.status === 503
          ? {
              ok: false,
              code: "WORKER_UNAVAILABLE",
              message: "The media worker service is temporarily unavailable.",
            }
          : res.status === 504
            ? {
                ok: false,
                code: "EXTRACTION_TIMEOUT",
                message: "The source or extraction server took too long to respond. Please try again later.",
              }
            : res.status === 401
              ? {
                  ok: false,
                  code: "WORKER_AUTH_ERROR",
                  message: "Worker authentication failed.",
                }
              : {
                  ok: false,
                  code: "INVALID_WORKER_RESPONSE",
                  message: "Received an invalid or non-JSON response from the server.",
                };
    throw new ApiClientError(errPayload, res.status);
  }

  return data as T;
}

export async function fetchProviders(): Promise<ProviderCapability[]> {
  const data = await requestJson<{ ok: true; providers: ProviderCapability[] }>("/api/providers");
  return data.providers;
}

export async function fetchSystemHealth(): Promise<SystemHealthReport> {
  const data = await requestJson<{ ok: true; system: SystemHealthReport }>("/api/system/health");
  return data.system;
}

export async function fetchProviderDiagnostics(): Promise<ProviderDiagnosticReport[]> {
  const data = await requestJson<{ ok: true; providers: ProviderDiagnosticReport[] }>(
    "/api/providers/diagnostics"
  );
  return data.providers;
}

export async function testProviderConnection(providerId: string): Promise<ProviderTestResult> {
  const data = await requestJson<{ ok: true; result: ProviderTestResult }>(
    `/api/providers/${encodeURIComponent(providerId)}/test`,
    { method: "POST" }
  );
  return data.result;
}

function validateInspectPayload(data: InspectUrlResponse | null | undefined): InspectUrlResponse {
  if (
    !data ||
    data.ok !== true ||
    !data.capability ||
    !data.resolution ||
    (data.media &&
      (!Array.isArray(data.media.videoFormats) || !Array.isArray(data.media.audioFormats)))
  ) {
    throw new ApiClientError(
      {
        ok: false,
        code: "INVALID_WORKER_RESPONSE",
        message: "Received an incomplete or malformed inspection response from the server.",
      },
      502
    );
  }
  return data;
}

export async function inspectUrl(
  url: string,
  signal?: AbortSignal
): Promise<InspectUrlResponse> {
  const data = await requestJson<InspectUrlResponse>("/api/inspect", {
    method: "POST",
    body: JSON.stringify({ url }),
    signal,
  });

  return validateInspectPayload(data);
}

export async function inspectUrlStream(
  url: string,
  options: {
    signal?: AbortSignal;
    onStage?: (
      stage: ProcessingState,
      label: string,
      providerId?: ProviderId,
      eta?: InspectionEtaEstimate
    ) => void;
  } = {}
): Promise<{ response: InspectUrlResponse; requestDurationMs: number }> {
  const startedAt = performance.now();
  const res = await fetch("/api/inspect/stream", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ url }),
    signal: options.signal,
  });

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok || !contentType.includes("text/event-stream") || !res.body) {
    const retryAfterHeader = Number.parseInt(res.headers.get("Retry-After") || "", 10);
    const retryAfterSecondsFallback =
      Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined;
    const data = (await res.json().catch(() => null)) as
      | (InspectUrlResponse & { ok?: boolean })
      | ApiErrorResponse
      | null;

    if (res.ok && data && "ok" in data && data.ok === true) {
      return {
        response: validateInspectPayload(data as InspectUrlResponse),
        requestDurationMs: Math.round(performance.now() - startedAt),
      };
    }

    const errPayload: ApiErrorResponse =
      data && "code" in data && "message" in data
        ? {
            ...(data as ApiErrorResponse),
            ...(typeof (data as ApiErrorResponse).retryAfterSeconds !== "number" &&
            retryAfterSecondsFallback !== undefined
              ? { retryAfterSeconds: retryAfterSecondsFallback }
              : {}),
          }
        : res.status === 502 || res.status === 503
          ? {
              ok: false,
              code: "WORKER_UNAVAILABLE",
              message: "The media worker service is temporarily unavailable.",
            }
          : res.status === 504
            ? {
                ok: false,
                code: "EXTRACTION_TIMEOUT",
                message: "The source or extraction server took too long to respond. Please try again later.",
              }
            : res.status === 401
              ? {
                  ok: false,
                  code: "WORKER_AUTH_ERROR",
                  message: "Worker authentication failed.",
                }
              : {
                  ok: false,
                  code: "INVALID_WORKER_RESPONSE",
                  message: "Received an invalid or non-JSON response from the server.",
                };
    throw new ApiClientError(errPayload, res.status || 502);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed: InspectUrlResponse | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");

      const dataLines = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) continue;

      let event: InspectionStreamEvent;
      try {
        event = JSON.parse(dataLines.join("\n")) as InspectionStreamEvent;
      } catch {
        throw new ApiClientError(
          {
            ok: false,
            code: "INVALID_WORKER_RESPONSE",
            message: "Received malformed event data from the inspection stream.",
          },
          502
        );
      }

      if (event.type === "stage") {
        options.onStage?.(event.stage, event.label, event.providerId, event.eta);
      } else if (event.type === "error") {
        throw new ApiClientError(event.error, event.status || 502);
      } else if (event.type === "complete") {
        completed = validateInspectPayload(event.data);
      }
    }
  }

  if (!completed) {
    throw new ApiClientError(
      {
        ok: false,
        code: "INVALID_WORKER_RESPONSE",
        message: "The inspection stream ended before completing.",
      },
      502
    );
  }

  return {
    response: completed,
    requestDurationMs: Math.round(performance.now() - startedAt),
  };
}

export async function fetchDownloads(): Promise<DownloadJob[]> {
  const data = await requestJson<{ ok: true; jobs: DownloadJob[] }>("/api/downloads");
  return data.jobs;
}

export async function createDownloadJob(params: {
  mediaId: string;
  sourceUrl: string;
  mediaKind: MediaTypeKind;
  formatId: string;
  filenameConvention: FilenameConvention;
}): Promise<DownloadJob> {
  const data = await requestJson<{ ok: true; job: DownloadJob }>("/api/downloads", {
    method: "POST",
    body: JSON.stringify(params),
  });
  return data.job;
}

export async function cancelDownload(jobId: string): Promise<DownloadJob> {
  const data = await requestJson<{ ok: true; job: DownloadJob }>(
    `/api/downloads/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" }
  );
  return data.job;
}

export async function retryDownload(jobId: string): Promise<DownloadJob> {
  const data = await requestJson<{ ok: true; job: DownloadJob }>(
    `/api/downloads/${encodeURIComponent(jobId)}/retry`,
    { method: "POST" }
  );
  return data.job;
}

export async function deleteDownload(jobId: string): Promise<void> {
  await requestJson<{ ok: true }>(`/api/downloads/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}

export async function clearDownloadHistory(): Promise<number> {
  const data = await requestJson<{ ok: true; removedCount: number }>("/api/downloads", {
    method: "DELETE",
  });
  return data.removedCount;
}

export async function fetchStorageInfo(): Promise<ServerStorageInfo> {
  const data = await requestJson<{ ok: true; storage: ServerStorageInfo }>("/api/storage");
  return data.storage;
}

export async function updateCleanupTtl(cleanupTtlMinutes: number): Promise<ServerStorageInfo> {
  const data = await requestJson<{ ok: true; storage: ServerStorageInfo }>("/api/storage/settings", {
    method: "PATCH",
    body: JSON.stringify({ cleanupTtlMinutes }),
  });
  return data.storage;
}

export async function purgeServerTempFiles(): Promise<{
  purgedCount: number;
  storage: ServerStorageInfo;
}> {
  const data = await requestJson<{
    ok: true;
    purgedCount: number;
    storage: ServerStorageInfo;
  }>("/api/storage/purge", { method: "POST" });
  return { purgedCount: data.purgedCount, storage: data.storage };
}

export function getDownloadFileUrl(jobId: string, inline = false): string {
  const base = `/api/downloads/${encodeURIComponent(jobId)}/file`;
  return inline ? `${base}?inline=1` : base;
}

export async function fetchInstagramAuthStatus(): Promise<InstagramAuthStatus> {
  const data = await requestJson<{ ok: true; auth: InstagramAuthStatus }>(
    "/api/auth/instagram/status"
  );
  return data.auth;
}

export async function startInstagramOAuth(): Promise<string> {
  const data = await requestJson<{ ok: true; authorizeUrl: string }>(
    "/api/auth/instagram/start"
  );
  return data.authorizeUrl;
}

export async function connectInstagramWithToken(
  accessToken: string
): Promise<InstagramAuthStatus> {
  const data = await requestJson<{ ok: true; auth: InstagramAuthStatus }>(
    "/api/auth/instagram/token",
    {
      method: "POST",
      body: JSON.stringify({ accessToken }),
    }
  );
  return data.auth;
}

export async function refreshInstagramToken(): Promise<InstagramAuthStatus> {
  const data = await requestJson<{ ok: true; auth: InstagramAuthStatus }>(
    "/api/auth/instagram/refresh",
    { method: "POST" }
  );
  return data.auth;
}

export async function disconnectInstagram(): Promise<InstagramAuthStatus> {
  const data = await requestJson<{ ok: true; auth: InstagramAuthStatus }>(
    "/api/auth/instagram/disconnect",
    { method: "POST" }
  );
  return data.auth;
}

export async function fetchInstagramMedia(): Promise<InstagramMediaItem[]> {
  const data = await requestJson<{ ok: true; items: InstagramMediaItem[] }>(
    "/api/instagram/media"
  );
  return data.items;
}

export function importExportedMedia(
  files: File[],
  sourceLabel: string,
  onProgress?: (percent: number) => void,
  sourceUrl?: string
): Promise<DownloadJob[]> {
  return new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append("sourceLabel", sourceLabel);
    if (sourceUrl && sourceUrl.trim()) {
      formData.append("sourceUrl", sourceUrl.trim());
    }
    for (const file of files) {
      formData.append("files", file);
    }

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/library/import");

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText) as
          | { ok: true; jobs: DownloadJob[] }
          | ApiErrorResponse;
        if (xhr.status >= 200 && xhr.status < 300 && "ok" in parsed && parsed.ok) {
          resolve(parsed.jobs);
        } else {
          const errPayload: ApiErrorResponse =
            parsed && "code" in parsed && "message" in parsed
              ? (parsed as ApiErrorResponse)
              : { ok: false, code: "PROCESSING_FAILED", message: "Could not import files." };
          reject(new ApiClientError(errPayload, xhr.status));
        }
      } catch {
        reject(new Error("Invalid response from import endpoint."));
      }
    };

    xhr.onerror = () => reject(new Error("Network error while uploading exported media."));
    xhr.send(formData);
  });
}
