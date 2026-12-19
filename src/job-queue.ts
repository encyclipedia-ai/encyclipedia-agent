import { isRecutClaim } from "./claim.js";

export type WorkPhase =
  | "queued"
  | "lookup"
  | "download"
  | "analyze"
  | "upload"
  | "render"
  | "done"
  | "error"
  | "cancelled";

export type IngestKind = "local_file";

export interface QueueItem {
  id: string;
  url: string;
  title: string | null;
  source: "local" | "remote";
  kind?: "process" | "recut";
  clipLength: "short" | "medium";
  remoteJobId?: string;
  cloudJobId?: string;
  localPath?: string;
  videoId?: string;
  ingestKind?: IngestKind;
  startSec?: number;
  durationSec?: number;
  phase: WorkPhase;
  percent: number | null;
  detail: string;
  error?: string;
  recoveryAvailable?: boolean;
  editVersion?: number;
  addedAt: number;
}

export type QueuePatch = Partial<
  Pick<
    QueueItem,
    "phase" | "percent" | "detail" | "title" | "cloudJobId" | "error" | "editVersion" | "recoveryAvailable"
  >
>;

export type QueueProcessor = (
  item: QueueItem,
  report: (patch: QueuePatch) => void,
) => Promise<{ cloudJobId?: string } | void>;

const KEEP_FINISHED = 15;
const MACHINE_PHASES = new Set<WorkPhase>(["lookup", "download", "analyze", "upload"]);
const TERMINAL_PHASES = new Set<WorkPhase>(["done", "error", "cancelled"]);
const workControllers = new Map<string, AbortController>();

function isFinishedPhase(phase: WorkPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

let items: QueueItem[] = [];
let processor: QueueProcessor | null = null;
let draining = false;
const listeners = new Set<(items: QueueItem[]) => void>();
const lastNotify = new Map<string, number>();

export function getQueue(): QueueItem[] {
  return items.map((item) => ({ ...item }));
}

export function onQueueChange(fn: (items: QueueItem[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(): void {
  const snapshot = getQueue();
  for (const fn of listeners) fn(snapshot);
}

function trimFinished(): void {
  const finished = items.filter((item) => isFinishedPhase(item.phase));
  if (finished.length <= KEEP_FINISHED) return;
  const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((item) => item.id));
  items = items.filter((item) => !drop.has(item.id));
}

export function updateQueueItem(id: string, patch: QueuePatch): void {
  const item = items.find((row) => row.id === id);
  if (!item) return;
  if (isFinishedPhase(item.phase)) {
    const isRecoveryRetry = item.phase === "error" && item.recoveryAvailable && patch.phase === "queued";
    if (!isRecoveryRetry && (!patch.phase || !isFinishedPhase(patch.phase))) return;
  }
  const phaseChanged = patch.phase !== undefined && patch.phase !== item.phase;
  Object.assign(item, patch);
  const now = Date.now();
  const prev = lastNotify.get(id) ?? 0;
  if (!phaseChanged && now - prev < 150) return;
  lastNotify.set(id, now);
  if (patch.phase && isFinishedPhase(patch.phase)) trimFinished();
  emit();
}

export function setQueueProcessor(fn: QueueProcessor): void {
  processor = fn;
  void drain();
}

export function hasMachineWork(): boolean {
  return items.some((item) => MACHINE_PHASES.has(item.phase) || item.phase === "queued");
}

export function activeMachineWork(): QueueItem | undefined {
  return items.find((item) => MACHINE_PHASES.has(item.phase));
}

export function queueIsIdle(
  queue: ReadonlyArray<Pick<QueueItem, "phase">>,
  isDraining: boolean,
): boolean {
  return !isDraining && queue.every((item) => TERMINAL_PHASES.has(item.phase));
}

export function isQueueIdle(): boolean {
  return queueIsIdle(items, draining);
}

function workController(itemId: string): AbortController {
  let controller = workControllers.get(itemId);
  if (!controller) {
    controller = new AbortController();
    workControllers.set(itemId, controller);
  }
  return controller;
}

/** Abort signal for the queue row. Cancel aborts the same controller. */
export function workSignal(itemId: string): AbortSignal {
  return workController(itemId).signal;
}

/** Stop a queued or running row. Returns the row so the caller can cancel the cloud job. */
export function cancelQueueItem(itemId: string): QueueItem | null {
  const item = items.find((row) => row.id === itemId);
  if (!item || isFinishedPhase(item.phase)) return null;
  workController(itemId).abort();
  updateQueueItem(itemId, {
    phase: "cancelled",
    percent: null,
    detail: "Cancelled.",
  });
  const cancelled = items.find((row) => row.id === itemId);
  return cancelled ? { ...cancelled } : null;
}

/** Requeue an errored row only when runtime has confirmed a saved recovery manifest. */
export function retryQueueItem(itemId: string): QueueItem | null {
  const item = items.find((row) => row.id === itemId);
  if (!item || item.phase !== "error" || !item.recoveryAvailable) return null;
  updateQueueItem(itemId, {
    phase: "queued",
    percent: null,
    detail: "Resuming saved story-window recovery…",
    error: undefined,
  });
  void drain();
  const queued = items.find((row) => row.id === itemId);
  return queued ? { ...queued } : null;
}

function makeItem(
  input: Pick<QueueItem, "url" | "clipLength" | "source"> & {
    remoteJobId?: string;
    title?: string | null;
    kind?: "process" | "recut";
    startSec?: number;
    durationSec?: number;
    localPath?: string;
    videoId?: string;
    ingestKind?: IngestKind;
  },
): QueueItem {
  return {
    id: crypto.randomUUID(),
    url: input.url,
    title: input.title ?? null,
    source: input.source,
    kind: input.kind,
    clipLength: input.clipLength,
    remoteJobId: input.remoteJobId,
    localPath: input.localPath,
    videoId: input.videoId,
    ingestKind: input.ingestKind,
    startSec: input.startSec,
    durationSec: input.durationSec,
    phase: "queued",
    percent: null,
    detail: "In line",
    addedAt: Date.now(),
  };
}

export function enqueueLocal(
  url: string,
  clipLength: "short" | "medium",
  opts?: {
    remoteJobId?: string;
    localPath?: string;
    title?: string;
    videoId?: string;
    ingestKind?: IngestKind;
  },
): QueueItem {
  if (opts?.remoteJobId) {
    const existing = items.find(
      (item) =>
        item.remoteJobId === opts.remoteJobId &&
        item.phase !== "done" &&
        item.phase !== "error" &&
        item.phase !== "cancelled",
    );
    if (existing) return existing;
  }
  const item = makeItem({
    url,
    clipLength,
    source: "local",
    remoteJobId: opts?.remoteJobId,
    localPath: opts?.localPath,
    title: opts?.title ?? null,
    videoId: opts?.videoId,
    ingestKind: opts?.ingestKind,
    kind: "process",
  });
  items.push(item);
  emit();
  void drain();
  return item;
}

export function enqueueRemote(claim: {
  jobId: string;
  youtubeUrl: string;
  clipLength: "short" | "medium";
  kind?: "process" | "recut";
  startSec?: number;
  durationSec?: number;
  title?: string;
  ingestKind?: IngestKind;
  videoId?: string | null;
}): QueueItem | null {
  if (items.some((item) => item.remoteJobId === claim.jobId && !isFinishedPhase(item.phase))) {
    return null;
  }
  const item = makeItem({
    url: claim.youtubeUrl,
    clipLength: claim.clipLength,
    source: "remote",
    remoteJobId: claim.jobId,
    kind: isRecutClaim(claim) ? "recut" : "process",
    startSec: claim.startSec,
    durationSec: claim.durationSec,
    title: claim.title ?? null,
    ingestKind: claim.ingestKind,
    videoId: claim.videoId ?? undefined,
  });
  items.push(item);
  emit();
  void drain();
  return item;
}

export function clearUnfinishedQueue(): void {
  items = items.filter((item) => isFinishedPhase(item.phase));
  draining = false;
  emit();
}

async function drain(): Promise<void> {
  if (draining || !processor) return;
  draining = true;
  try {
    while (processor) {
      const next = items.find((item) => item.phase === "queued");
      if (!next) break;
      const report = (patch: QueuePatch) => updateQueueItem(next.id, patch);
      report({ phase: "lookup", percent: null, detail: "Looking up the video…" });
      try {
        const result = await processor(next, report);
        const current = items.find((row) => row.id === next.id);
        if (current && isFinishedPhase(current.phase)) {
          continue;
        }
        if (result?.cloudJobId) {
          updateQueueItem(next.id, {
            cloudJobId: result.cloudJobId,
            phase: "render",
            percent: null,
            detail: "Renderer is preparing clips…",
          });
        } else {
          updateQueueItem(next.id, {
            phase: "done",
            percent: 100,
            detail: "Shelved.",
          });
        }
      } catch (err) {
        const cancelled =
          err instanceof Error &&
          (err.name === "JobCancelledError" || err.name === "AbortError");
        updateQueueItem(next.id, {
          phase: cancelled ? "cancelled" : "error",
          percent: null,
          detail: cancelled ? "Cancelled." : err instanceof Error ? err.message : String(err),
          error: cancelled ? undefined : err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    draining = false;
    if (items.some((item) => item.phase === "queued")) void drain();
  }
}
