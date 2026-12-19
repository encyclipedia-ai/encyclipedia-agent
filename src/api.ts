import { randomUUID } from "node:crypto";
import type { AgentConfig } from "./config.js";
import { ensureFreshToken } from "./auth.js";
import {
  Agent,
  fetch as undiciFetch,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
} from "undici";

/** Outlast the API's 60-minute Cloud Run request limit for Gemini analysis. */
export const ANALYSIS_REQUEST_TIMEOUT_MS = 65 * 60 * 1000;

const analysisDispatcher = new Agent({
  headersTimeout: ANALYSIS_REQUEST_TIMEOUT_MS,
  bodyTimeout: ANALYSIS_REQUEST_TIMEOUT_MS,
});

type AgentRequestInit = RequestInit & {
  dispatcher?: Dispatcher;
};

export class AgentApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AgentApiError";
  }
}

export class JobCancelledError extends Error {
  constructor() {
    super("This job was cancelled.");
    this.name = "JobCancelledError";
  }
}

export function isJobCancelledError(err: unknown): boolean {
  if (err instanceof JobCancelledError) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  if (err instanceof AgentApiError && err.status === 409 && /cancelled/i.test(err.message)) {
    return true;
  }
  return false;
}

export interface VideoInfo {
  id: string;
  title: string;
  duration: number;
  thumbnail: string;
  channelId: string;
  channelName: string;
  channelUrl: string;
  channelAvatar: string | null;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export type AudioEventKind = "loud_peak" | "energy_rise" | "silence";

/** Heuristic audio marker from local ffmpeg analysis (not ASR). */
export interface AudioEvent {
  start: number;
  end: number;
  kind: AudioEventKind;
  intensity?: number;
}

export interface UsageEvent {
  kind: "clip_detection" | "layout_vision";
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  at: number;
}

export interface ClipPlanItem {
  title: string;
  summary: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  viralScore: number;
  transcript: string;
  publishHashtags?: string;
  /** Story this moment belongs to. Shared categories can form one highlight. */
  category?: string;
}

export interface ClipCategoryGroup {
  description: string;
  clipIndexes: number[];
}

export interface StoryScene {
  startSec: number;
  endSec: number;
}

export interface ClipPlan {
  clips: ClipPlanItem[];
  costUsd: number;
  usageEvents?: UsageEvent[];
  categories?: ClipCategoryGroup[];
  /** Transcript chapters for the stream VOD. Older plans omit this. */
  story?: StoryScene[];
}

export interface ReviewWindow {
  bucket: string;
  objectKey: string;
  startSec: number;
  durationSec: number;
}

export interface StoryWindowRef extends ReviewWindow {
  /** Stable global story-scene/object index, not the index within a batch. */
  index: number;
}

export interface UploadTarget {
  bucket: string;
  objectKey: string;
  uploadUrl: string;
  method: "PUT";
  headers: Record<string, string>;
}

export interface StoryUploadTarget extends UploadTarget {
  attemptId: string;
  index: number;
  createOnly: true;
}

export interface DownloadTarget {
  bucket: string;
  objectKey: string;
  downloadUrl: string;
  method: "GET";
  headers: Record<string, string>;
  windowStartSec?: number;
  windowDurationSec?: number;
}

export type UploadKind = "video" | "recut" | "audio" | "window";

export interface SourceWindow {
  objectKey: string;
  startSec: number;
  durationSec: number;
}

export interface JobSource {
  bucket: string;
  objectKey?: string;
  windows?: SourceWindow[];
}

async function request<T>(
  cfg: AgentConfig,
  path: string,
  init: AgentRequestInit = {},
  retried = false,
): Promise<T> {
  let authed = await ensureFreshToken(cfg);
  const { dispatcher, ...fetchInit } = init;
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };
  if (authed.idToken) headers.Authorization = `Bearer ${authed.idToken}`;
  if (init.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  let res: Response;
  try {
    res = dispatcher
      ? await undiciFetch(`${authed.apiUrl}${path}`, {
          ...fetchInit,
          headers,
          dispatcher,
        } as UndiciRequestInit) as unknown as Response
      : await fetch(`${authed.apiUrl}${path}`, { ...fetchInit, headers });
  } catch (err) {
    if (init.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new JobCancelledError();
    }
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (res.status === 401 && !retried) {
    authed = await ensureFreshToken({ ...authed, idTokenExpiresAt: 0 });
    return request(authed, path, init, true);
  }
  if (!res.ok) {
    const message =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : `${init.method ?? "GET"} ${path} failed: ${res.status}`;
    if (res.status === 409 && /cancelled/i.test(message)) {
      throw new JobCancelledError();
    }
    throw new AgentApiError(res.status, message);
  }
  return parsed as T;
}

let presenceSession: string | null = null;

export function beginPresenceSession(): string {
  presenceSession = randomUUID();
  return presenceSession;
}

export function currentPresenceSession(): string | null {
  return presenceSession;
}

function presenceBody(
  cfg: AgentConfig,
  extra: Record<string, string> = {},
  session: string | null = presenceSession,
) {
  return JSON.stringify({
    deviceId: cfg.deviceId,
    ...(session ? { presenceSession: session } : {}),
    ...extra,
  });
}

export function register(
  cfg: AgentConfig,
  osName: string,
  name: string,
  session: string | null = presenceSession,
) {
  return request(cfg, "/api/agent/register", {
    method: "POST",
    body: presenceBody(cfg, { os: osName, name }, session),
  });
}

export function heartbeat(cfg: AgentConfig, session: string | null = presenceSession) {
  return request(cfg, "/api/agent/heartbeat", {
    method: "POST",
    body: presenceBody(cfg, {}, session),
  });
}

export function markOffline(cfg: AgentConfig, session: string | null = presenceSession) {
  return request(cfg, "/api/agent/offline", {
    method: "POST",
    body: presenceBody(cfg, {}, session),
  });
}

export function me(cfg: AgentConfig) {
  return request<{ uid: string; email: string | null; name: string | null }>(
    cfg,
    "/api/me",
  );
}

export function requestUploadUrl(
  cfg: AgentConfig,
  videoId: string,
  kind: UploadKind,
  contentType: string,
  index?: number,
) {
  return request<UploadTarget>(cfg, "/api/agent/upload-url", {
    method: "POST",
    body: JSON.stringify({
      videoId,
      kind,
      contentType,
      ...(kind === "window" ? { index } : {}),
    }),
  });
}

export function requestDownloadUrl(
  cfg: AgentConfig,
  videoId: string,
  window?: { startSec: number; durationSec: number },
) {
  return request<DownloadTarget>(cfg, "/api/agent/download-url", {
    method: "POST",
    body: JSON.stringify({
      videoId,
      ...(window
        ? { startSec: window.startSec, durationSec: window.durationSec }
        : {}),
    }),
  });
}

export function analyze(
  cfg: AgentConfig,
  body: {
    segments: TranscriptSegment[];
    audioEvents?: AudioEvent[];
    clipLength: "short" | "medium";
    video: VideoInfo;
    videoTitle?: string;
  },
) {
  return request<ClipPlan>(cfg, "/api/agent/analyze", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function transcribeJob(
  cfg: AgentConfig,
  jobId: string,
  body: { bucket: string; objectKey: string },
  signal?: AbortSignal,
) {
  return request<{
    segments: TranscriptSegment[];
    durationMinutes: number;
    costUsd: number;
    language: string;
  }>(cfg, `/api/agent/jobs/${encodeURIComponent(jobId)}/transcribe`, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
    dispatcher: analysisDispatcher,
  });
}

export function analyzeJob(
  cfg: AgentConfig,
  jobId: string,
  body: {
    segments: TranscriptSegment[];
    audioEvents?: AudioEvent[];
    clipLength: "short" | "medium";
    videoTitle?: string;
  },
  signal?: AbortSignal,
) {
  return request<ClipPlan>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/analyze`,
    {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      dispatcher: analysisDispatcher,
    },
  );
}

export function refineJob(
  cfg: AgentConfig,
  jobId: string,
  body: {
    windows: ReviewWindow[];
    clips: ClipPlanItem[];
    clipLength: "short" | "medium";
    videoTitle?: string;
    knownCategories?: string[];
    scope?: "moment";
  },
  signal?: AbortSignal,
) {
  return request<ClipPlan>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/refine`,
    {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      dispatcher: analysisDispatcher,
    },
  );
}

export function submitProcess(
  cfg: AgentConfig,
  body:
    | { url: string; clipLength: "short" | "medium" }
    | { localFile: { displayName: string }; clipLength: "short" | "medium" },
) {
  return request<{ jobId: string; status: string; deduped?: boolean; videoId?: string }>(
    cfg,
    "/api/process",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function submitJob(
  cfg: AgentConfig,
  body: {
    url: string;
    clipLength: "short" | "medium";
    video: VideoInfo;
    source: JobSource;
    clipPlan?: ClipPlan;
  },
) {
  return request<{ jobId: string; status: string; deduped?: boolean }>(
    cfg,
    "/api/agent/jobs",
    {
      method: "POST",
      body: JSON.stringify({ ...body, deviceId: cfg.deviceId }),
    },
  );
}

export function cancelJob(cfg: AgentConfig, jobId: string) {
  return request<{ cancelled: boolean }>(cfg, `/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}

export function getJob(cfg: AgentConfig, jobId: string) {
  return request<{
    id: string;
    status: string;
    progress: string;
    error?: string;
    kind?: "process" | "recut";
    streamSlug?: string;
    recutFilename?: string;
    startSec?: number;
    durationSec?: number;
    videoTitle?: string;
    ingestKind?: "local_file";
    videoId?: string | null;
  }>(cfg, `/api/jobs/${encodeURIComponent(jobId)}`);
}

/** Poll the cloud job until it is cancelled, then abort in-flight work. */
export function watchJobCancellation(
  cfg: AgentConfig,
  jobId: string,
): { signal: AbortSignal; stop: () => void } {
  const ac = new AbortController();
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  void (async () => {
    while (!stopped) {
      try {
        const job = await getJob(cfg, jobId);
        if (stopped) return;
        if (job.status === "cancelled") {
          ac.abort();
          return;
        }
      } catch {
        if (stopped) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  })();
  return { signal: ac.signal, stop };
}

export function getStream(cfg: AgentConfig, slug: string) {
  return request<{
    clips: Array<{ filename: string; editVersion?: number }>;
  }>(cfg, `/api/streams/${encodeURIComponent(slug)}`);
}

export interface ClaimedJob {
  jobId: string;
  youtubeUrl: string;
  clipLength: "short" | "medium";
  videoId: string | null;
  kind?: "process" | "recut";
  ingestKind?: "local_file";
  startSec?: number;
  durationSec?: number;
  title?: string;
}

export async function claimJob(cfg: AgentConfig): Promise<ClaimedJob | null> {
  const result = await request<ClaimedJob | undefined>(cfg, "/api/agent/jobs/claim", {
    method: "POST",
    body: JSON.stringify({ deviceId: cfg.deviceId, supportsRecut: true }),
  });
  return result ?? null;
}

export function renderClip(
  cfg: AgentConfig,
  jobId: string,
  body: {
    video?: VideoInfo;
    window: ReviewWindow;
    clip: ClipPlanItem;
    costUsd?: number;
    usageEvents?: UsageEvent[];
    expectedCount?: number;
    roster?: Array<{
      startSec: number;
      endSec: number;
      durationSec: number;
      category?: string;
      title?: string;
    }>;
  },
  signal?: AbortSignal,
) {
  return request<{ jobId: string; status: string; clipCount: number }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/render-clip`,
    {
      method: "POST",
      body: JSON.stringify({ ...body, deviceId: cfg.deviceId }),
      signal,
    },
  );
}

export function finishRender(
  cfg: AgentConfig,
  jobId: string,
  signal?: AbortSignal,
) {
  return request<{ jobId: string; status: string }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/finish-render`,
    {
      method: "POST",
      body: JSON.stringify({}),
      signal,
    },
  );
}

/** Mark D1 story-window protocol adoption before releasing any moments. */
export function startStoryWindowUpload(
  cfg: AgentConfig,
  jobId: string,
  signal?: AbortSignal,
) {
  return request<{ jobId: string }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/story-windows/pending`,
    { method: "POST", body: JSON.stringify({}), signal },
  );
}

/** Persist the expected scene count before requesting any story object URLs. */
export function planStoryWindowUpload(
  cfg: AgentConfig,
  jobId: string,
  expectedCount: number,
  signal?: AbortSignal,
) {
  return request<{ jobId: string; expectedCount: number; attemptId: string }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/story-windows/plan`,
    { method: "POST", body: JSON.stringify({ expectedCount }), signal },
  );
}

/** Request the stable job/attempt/scene-scoped, create-only story object ref. */
export function requestStoryWindowUploadUrl(
  cfg: AgentConfig,
  jobId: string,
  index: number,
  signal?: AbortSignal,
) {
  return request<StoryUploadTarget>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/story-windows/upload-url`,
    { method: "POST", body: JSON.stringify({ index, contentType: "video/mp4" }), signal },
  );
}

/** Append one bounded, idempotent batch of story-window references to a job. */
export function appendStoryWindows(
  cfg: AgentConfig,
  jobId: string,
  body: { batchId: string; windows: StoryWindowRef[] },
  signal?: AbortSignal,
) {
  return request<{
    jobId: string;
    batchId: string;
    acceptedCount: number;
    duplicate: boolean;
  }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/story-windows/batches`,
    {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    },
  );
}

export function completeJob(
  cfg: AgentConfig,
  jobId: string,
  body: {
    video?: VideoInfo;
    source: JobSource;
    clipPlan?: ClipPlan;
  },
  signal?: AbortSignal,
) {
  return request<{ jobId: string; status: string }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/complete`,
    {
      method: "POST",
      body: JSON.stringify({ ...body, deviceId: cfg.deviceId }),
      signal,
    },
  );
}

export function failJob(cfg: AgentConfig, jobId: string, message: string) {
  return request<{ jobId: string; status: string }>(
    cfg,
    `/api/agent/jobs/${encodeURIComponent(jobId)}/fail`,
    {
      method: "POST",
      body: JSON.stringify({ message }),
    },
  );
}
