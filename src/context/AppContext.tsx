import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  DownloadJob,
  InstagramAuthStatus,
  MediaTypeKind,
  ProviderCapability,
  ThemeMode,
  UserPreferences,
} from "@shared/types";
import {
  cancelDownload,
  clearDownloadHistory,
  createDownloadJob,
  deleteDownload,
  fetchDownloads,
  fetchInstagramAuthStatus,
  fetchProviders,
  getDownloadFileUrl,
  retryDownload,
} from "@/services/api";
import { toast } from "sonner";

const PREFS_KEY = "relay_preferences_v1";
const THEME_KEY = "relay_theme";

const DEFAULT_PREFERENCES: UserPreferences = {
  theme: "light",
  defaultMediaType: "video",
  defaultVideoContainer: "mp4",
  defaultAudioFormat: "mp3",
  preferredQuality: "best",
  filenameConvention: "title_quality",
};

function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return { ...DEFAULT_PREFERENCES, ...parsed };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

interface AppContextValue {
  preferences: UserPreferences;
  resolvedTheme: "light" | "dark";
  updatePreferences: (patch: Partial<UserPreferences>) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  providers: ProviderCapability[];
  instagramAuth: InstagramAuthStatus | null;
  refreshInstagramAuth: () => Promise<InstagramAuthStatus | null>;
  setInstagramAuth: (auth: InstagramAuthStatus) => void;
  jobs: DownloadJob[];
  activeJobsCount: number;
  isLoadingJobs: boolean;
  jobsError: string | null;
  refreshJobs: () => Promise<void>;
  mergeImportedJobs: (imported: DownloadJob[]) => void;
  startDownload: (params: {
    mediaId: string;
    sourceUrl: string;
    mediaKind: MediaTypeKind;
    formatId: string;
  }) => Promise<DownloadJob>;
  cancelJob: (jobId: string) => Promise<void>;
  retryJob: (jobId: string) => Promise<DownloadJob>;
  removeJob: (jobId: string) => Promise<void>;
  clearAllHistory: () => Promise<void>;
  triggerBrowserSave: (job: DownloadJob) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [preferences, setPreferences] = useState<UserPreferences>(loadPreferences);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false
  );
  const [providers, setProviders] = useState<ProviderCapability[]>([]);
  const [instagramAuth, setInstagramAuth] = useState<InstagramAuthStatus | null>(null);
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [isLoadingJobs, setIsLoadingJobs] = useState<boolean>(true);
  const [jobsError, setJobsError] = useState<string | null>(null);

  const eventSourcesRef = useRef<Map<string, EventSource>>(new Map());
  const autoSaveTriggeredRef = useRef<Set<string>>(new Set());
  const sessionInitiatedRef = useRef<Set<string>>(new Set());

  const resolvedTheme: "light" | "dark" =
    preferences.theme === "system" ? (systemDark ? "dark" : "light") : preferences.theme;

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (resolvedTheme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    try {
      localStorage.setItem(THEME_KEY, preferences.theme);
      localStorage.setItem(PREFS_KEY, JSON.stringify(preferences));
    } catch {
      // Ignore storage quota errors
    }
  }, [preferences, resolvedTheme]);

  const updatePreferences = useCallback((patch: Partial<UserPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const setTheme = useCallback((theme: ThemeMode) => {
    setPreferences((prev) => ({ ...prev, theme }));
  }, []);

  const toggleTheme = useCallback(() => {
    setPreferences((prev) => {
      const next =
        (prev.theme === "system" ? (systemDark ? "dark" : "light") : prev.theme) === "dark"
          ? "light"
          : "dark";
      return { ...prev, theme: next };
    });
  }, [systemDark]);

  const triggerBrowserSave = useCallback((job: DownloadJob) => {
    const link = document.createElement("a");
    link.href = getDownloadFileUrl(job.id);
    link.download = job.outputFilename;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, []);

  const upsertJob = useCallback((incoming: DownloadJob) => {
    setJobs((prev) => {
      const idx = prev.findIndex((j) => j.id === incoming.id);
      if (idx === -1) return [incoming, ...prev];
      const next = [...prev];
      next[idx] = incoming;
      return next;
    });
  }, []);

  const subscribeToJob = useCallback(
    (jobId: string) => {
      if (eventSourcesRef.current.has(jobId)) return;
      const es = new EventSource(`/api/downloads/${encodeURIComponent(jobId)}/events`);
      eventSourcesRef.current.set(jobId, es);

      es.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as { type: string; job?: DownloadJob };
          if (payload.type === "job" && payload.job) {
            const job = payload.job;
            upsertJob(job);

            if (
              job.status === "download_ready" &&
              sessionInitiatedRef.current.has(job.id) &&
              !autoSaveTriggeredRef.current.has(job.id)
            ) {
              autoSaveTriggeredRef.current.add(job.id);
              triggerBrowserSave(job);
            }

            if (
              job.status === "completed" ||
              job.status === "failed" ||
              job.status === "cancelled"
            ) {
              es.close();
              eventSourcesRef.current.delete(jobId);
            }
          }
        } catch {
          // Ignore malformed SSE event
        }
      };

      es.onerror = () => {
        es.close();
        eventSourcesRef.current.delete(jobId);

        const pollTimer = setInterval(() => {
          void fetchDownloads()
            .then((list) => {
              setJobs(list);
              const target = list.find((j) => j.id === jobId);
              if (!target) {
                clearInterval(pollTimer);
                return;
              }
              if (
                target.status === "download_ready" &&
                sessionInitiatedRef.current.has(target.id) &&
                !autoSaveTriggeredRef.current.has(target.id)
              ) {
                autoSaveTriggeredRef.current.add(target.id);
                triggerBrowserSave(target);
              }
              if (
                target.status === "completed" ||
                target.status === "failed" ||
                target.status === "cancelled" ||
                target.status === "download_ready"
              ) {
                clearInterval(pollTimer);
              }
            })
            .catch(() => {});
        }, 2000);
      };
    },
    [triggerBrowserSave, upsertJob]
  );

  const refreshJobs = useCallback(async () => {
    try {
      setJobsError(null);
      const list = await fetchDownloads();
      setJobs(list);
      for (const job of list) {
        if (
          job.status === "queued" ||
          job.status === "preparing_media" ||
          job.status === "processing" ||
          job.status === "download_ready" ||
          job.status === "browser_saving" ||
          job.status === "downloading"
        ) {
          subscribeToJob(job.id);
        }
      }
    } catch (err) {
      setJobsError(err instanceof Error ? err.message : "Could not load download history.");
    } finally {
      setIsLoadingJobs(false);
    }
  }, [subscribeToJob]);

  const refreshInstagramAuth = useCallback(async () => {
    try {
      const auth = await fetchInstagramAuthStatus();
      setInstagramAuth(auth);
      return auth;
    } catch {
      return null;
    }
  }, []);

  const mergeImportedJobs = useCallback((imported: DownloadJob[]) => {
    setJobs((prev) => {
      const existingIds = new Set(prev.map((j) => j.id));
      const fresh = imported.filter((j) => !existingIds.has(j.id));
      return [...fresh, ...prev];
    });
  }, []);

  useEffect(() => {
    // Non-blocking worker warmup so cold Render instances begin waking while the user pastes a URL.
    fetch("/api/health", { method: "GET" }).catch(() => {});
    void refreshJobs();
    void refreshInstagramAuth();
    fetchProviders()
      .then(setProviders)
      .catch(() => {});

    const sources = eventSourcesRef.current;
    return () => {
      for (const es of sources.values()) es.close();
      sources.clear();
    };
  }, [refreshInstagramAuth, refreshJobs]);

  const startDownload = useCallback(
    async (params: {
      mediaId: string;
      sourceUrl: string;
      mediaKind: MediaTypeKind;
      formatId: string;
    }) => {
      const job = await createDownloadJob({
        ...params,
        filenameConvention: preferences.filenameConvention,
      });
      sessionInitiatedRef.current.add(job.id);
      upsertJob(job);
      subscribeToJob(job.id);
      return job;
    },
    [preferences.filenameConvention, subscribeToJob, upsertJob]
  );

  const cancelJob = useCallback(
    async (jobId: string) => {
      const updated = await cancelDownload(jobId);
      upsertJob(updated);
      const es = eventSourcesRef.current.get(jobId);
      if (es) {
        es.close();
        eventSourcesRef.current.delete(jobId);
      }
      toast.info("Download cancelled.");
    },
    [upsertJob]
  );

  const retryJob = useCallback(
    async (jobId: string) => {
      const newJob = await retryDownload(jobId);
      sessionInitiatedRef.current.add(newJob.id);
      upsertJob(newJob);
      subscribeToJob(newJob.id);
      toast.info("Retrying download.");
      return newJob;
    },
    [subscribeToJob, upsertJob]
  );

  const removeJob = useCallback(async (jobId: string) => {
    await deleteDownload(jobId);
    const es = eventSourcesRef.current.get(jobId);
    if (es) {
      es.close();
      eventSourcesRef.current.delete(jobId);
    }
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
  }, []);

  const clearAllHistory = useCallback(async () => {
    await clearDownloadHistory();
    await refreshJobs();
    toast.success("Download history cleared.");
  }, [refreshJobs]);

  const activeJobsCount = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.status === "queued" ||
          j.status === "preparing_media" ||
          j.status === "processing" ||
          j.status === "download_ready" ||
          j.status === "browser_saving" ||
          j.status === "downloading"
      ).length,
    [jobs]
  );

  const value = useMemo<AppContextValue>(
    () => ({
      preferences,
      resolvedTheme,
      updatePreferences,
      setTheme,
      toggleTheme,
      providers,
      instagramAuth,
      refreshInstagramAuth,
      setInstagramAuth,
      jobs,
      activeJobsCount,
      isLoadingJobs,
      jobsError,
      refreshJobs,
      mergeImportedJobs,
      startDownload,
      cancelJob,
      retryJob,
      removeJob,
      clearAllHistory,
      triggerBrowserSave,
    }),
    [
      preferences,
      resolvedTheme,
      updatePreferences,
      setTheme,
      toggleTheme,
      providers,
      instagramAuth,
      refreshInstagramAuth,
      jobs,
      activeJobsCount,
      isLoadingJobs,
      jobsError,
      refreshJobs,
      mergeImportedJobs,
      startDownload,
      cancelJob,
      retryJob,
      removeJob,
      clearAllHistory,
      triggerBrowserSave,
    ]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
