import os from "node:os";
import path from "node:path";
import { clearSession, loadConfig, saveConfig, type AgentConfig } from "./config.js";
import { ensureFreshToken, signInWithIdp, signInWithPassword } from "./auth.js";
import * as api from "./api.js";
import { JobCancelledError, isJobCancelledError } from "./api.js";
import { isRecutClaim, isLocalFileIngest } from "./claim.js";
import {
  handoffLocalFile,
  handoffRecut,
  handoffRemoteJob,
  jobNeedsLibrarianMedia,
  resumeStoryUploadRegistration,
  runClip,
  waitForWorker,
  type LogFn,
} from "./clip.js";
import {
  activeMachineWork,
  clearUnfinishedQueue,
  cancelQueueItem,
  enqueueLocal,
  enqueueRemote,
  getQueue,
  hasMachineWork,
  onQueueChange,
  retryQueueItem,
  setQueueProcessor,
  updateQueueItem,
  workSignal,
  type QueueItem,
} from "./job-queue.js";
import { ensureTools, refreshYtdlpIfNeeded } from "./tools.js";
import { assertReadableVideo } from "./media-file.js";
import { sweepDownloadTemps } from "./ytdlp.js";
import { listStoryUploadRecoveries, loadStoryUploadRecovery } from "./story-upload-recovery.js";

export type HelperStatus = "signed_out" | "starting" | "running" | "working" | "error";

export interface HelperSnapshot {
  status: HelperStatus;
  email: string | null;
  message: string;
  busy: boolean;
  queue: QueueItem[];
}

export type HelperListener = (snap: HelperSnapshot) => void;

function snapshot(
  status: HelperStatus,
  message: string,
  cfg?: AgentConfig,
  busy = false,
): HelperSnapshot {
  const queue = getQueue();
  const active = activeMachineWork();
  const waiting = queue.filter((item) => item.phase === "queued").length;
  const rendering = queue.filter((item) => item.phase === "render").length;
  let nextStatus = status;
  let nextMessage = message;
  let nextBusy = busy;
  if (status !== "signed_out") {
    if (active) {
      nextStatus = "working";
      nextBusy = true;
      nextMessage = active.detail || "At work in the stacks…";
    } else if (waiting) {
      nextStatus = "running";
      nextBusy = false;
      nextMessage = waiting === 1 ? "1 volume in line." : `${waiting} volumes in line.`;
    } else if (rendering && (status === "running" || status === "working")) {
      nextStatus = "running";
      nextBusy = false;
      nextMessage =
        rendering === 1
          ? "The bindery is finishing a volume."
          : `${rendering} volumes in the bindery.`;
    }
  }
  return {
    status: nextStatus,
    email: cfg?.email ?? loadConfig().email ?? null,
    message: nextMessage,
    busy: nextBusy,
    queue,
  };
}

export async function restoreSession(): Promise<AgentConfig | null> {
  const cfg = loadConfig();
  saveConfig(cfg);
  if (!cfg.idToken) return null;
  try {
    const fresh = await ensureFreshToken(cfg);
    await api.register(fresh, `${os.platform()}-${os.arch()}`, os.hostname());
    return fresh;
  } catch {
    return null;
  }
}

async function finishSignIn(cfg: AgentConfig): Promise<AgentConfig> {
  const fresh = await ensureFreshToken(cfg);
  await api.register(fresh, `${os.platform()}-${os.arch()}`, os.hostname());
  return fresh;
}

export async function signIn(email: string, password: string): Promise<AgentConfig> {
  let cfg = loadConfig();
  saveConfig(cfg);
  cfg = await signInWithPassword(cfg, email.trim(), password);
  return finishSignIn(cfg);
}

export async function completeGoogleSignIn(
  requestUri: string,
  sessionId: string,
): Promise<AgentConfig> {
  let cfg = loadConfig();
  saveConfig(cfg);
  cfg = await signInWithIdp(cfg, requestUri, sessionId);
  return finishSignIn(cfg);
}

export async function signOut(): Promise<void> {
  const cfg = loadConfig();
  if (cfg.idToken) {
    await api.markOffline(cfg, api.currentPresenceSession()).catch(() => {});
  }
  clearUnfinishedQueue();
  clearSession(cfg);
}

let workLock: Promise<void> = Promise.resolve();

async function withWork<T>(fn: () => Promise<T>): Promise<T> {
  const previous = workLock;
  let release: () => void = () => {};
  workLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function queueLocalFile(
  filePath: string,
  clipLength: "short" | "medium",
): Promise<QueueItem> {
  const resolved = path.resolve(filePath.trim());
  await assertReadableVideo(resolved);
  const cfg = await ensureFreshToken(loadConfig());
  await api.register(cfg, `${os.platform()}-${os.arch()}`, os.hostname());
  const displayName = path.basename(resolved);
  const submitted = await api.submitProcess(cfg, {
    localFile: { displayName },
    clipLength,
  });
  const created = await api.getJob(cfg, submitted.jobId);
  if (created.kind === "recut") {
    throw new Error(
      "An edit is already running for this video. Wait for it to finish before cutting the full stream again.",
    );
  }
  const videoId = submitted.videoId ?? created.videoId ?? undefined;
  if (!videoId) {
    throw new Error("The API did not return a video id for this file.");
  }
  return enqueueLocal(`local://${encodeURIComponent(displayName)}`, clipLength, {
    remoteJobId: submitted.jobId,
    localPath: resolved,
    title: displayName,
    videoId,
    ingestKind: "local_file",
  });
}

export async function clipFromFile(
  filePath: string,
  clipLength: "short" | "medium",
  onLog: LogFn,
): Promise<void> {
  await ensureTools();
  const cfg = await ensureFreshToken(loadConfig());
  await api.register(cfg, `${os.platform()}-${os.arch()}`, os.hostname());
  await withWork(() => runClip(cfg, path.resolve(filePath.trim()), clipLength, onLog));
}

export async function cancelQueuedJob(itemId: string): Promise<void> {
  const item = cancelQueueItem(itemId);
  if (!item) return;
  const jobId = item.cloudJobId ?? item.remoteJobId;
  if (!jobId) return;
  const cfg = await ensureFreshToken(loadConfig());
  await api.cancelJob(cfg, jobId).catch(() => {});
}

/** Resume a failed queue row only while its local story-upload manifest exists. */
export async function resumeStoryUploadJob(itemId: string): Promise<void> {
  const item = getQueue().find((row) => row.id === itemId);
  if (!item || item.phase !== "error" || !item.remoteJobId || !item.recoveryAvailable) {
    throw new Error("This job has no resumable story-upload recovery on this computer.");
  }
  const recovery = await loadStoryUploadRecovery(item.remoteJobId);
  if (!recovery) throw new Error("The local story-upload recovery file is no longer available.");
  const cfg = await ensureFreshToken(loadConfig());
  const job = await api.getJob(cfg, recovery.jobId);
  if (["cancelled", "error", "done"].includes(job.status)) {
    const message = `Story-window recovery cannot resume because the API job is ${job.status}; submit a new job instead.`;
    updateQueueItem(itemId, { recoveryAvailable: false, detail: message, error: message });
    throw new Error(message);
  }
  if (!retryQueueItem(itemId)) throw new Error("This job is no longer available to resume.");
}

export function startHelperLoop(onUpdate: HelperListener): () => Promise<void> {
  sweepDownloadTemps();
  const presenceSession = api.beginPresenceSession();
  let stopped = false;
  let finishing: Promise<void> | null = null;
  let heartbeatInFlight: Promise<unknown> | null = null;
  let cfg: AgentConfig | null = null;
  let lastStatus: HelperStatus = "starting";
  let lastMessage = "Opening the stacks…";

  const emit = (
    status: HelperStatus,
    message: string,
    busy = false,
  ): void => {
    lastStatus = status;
    lastMessage = message;
    if (!stopped) onUpdate(snapshot(status, message, cfg ?? undefined, busy));
  };

  const unsubscribeQueue = onQueueChange(() => {
    if (!stopped) emit(lastStatus, lastMessage, hasMachineWork());
  });

  setQueueProcessor(async (item, report) => {
    await ensureTools();
    const authed = await ensureFreshToken(loadConfig());
    cfg = authed;
    const onLog: LogFn = (update) => {
      if (typeof update === "string") report({ detail: update });
      else report(update);
    };
    const signal = workSignal(item.id);
    if (signal.aborted) throw new JobCancelledError();
    let cloudJobId: string;
    const recovery = item.remoteJobId
      ? await loadStoryUploadRecovery(item.remoteJobId)
      : null;
    if (recovery) report({ recoveryAvailable: true });
    if (item.remoteJobId) {
      const preview = await api.getJob(authed, item.remoteJobId);
      if (preview.status === "cancelled") {
        throw new JobCancelledError();
      }
    }
    if (recovery) {
      const current = await api.getJob(authed, recovery.jobId);
      if (["cancelled", "error", "done"].includes(current.status)) {
        throw new Error(`Story-window recovery is blocked because job is ${current.status}.`);
      }
      report({ phase: "upload", percent: null, detail: "Resuming story-window registration…" });
      try {
        await resumeStoryUploadRegistration(authed, recovery, onLog, signal);
      } catch (error) {
        report({ recoveryAvailable: true });
        throw error;
      }
      cloudJobId = recovery.jobId;
    } else if (item.localPath && item.remoteJobId) {
      const videoId = item.videoId;
      if (!videoId) throw new Error("The API did not return a video id for this file.");
      const job = await api.getJob(authed, item.remoteJobId);
      if (jobNeedsLibrarianMedia(job.status)) {
        try {
          cloudJobId = await handoffLocalFile(
            authed,
            {
              filePath: item.localPath,
              jobId: item.remoteJobId,
              videoId,
              clipLength: item.clipLength,
            },
            onLog,
            signal,
          );
        } catch (error) {
          if (await loadStoryUploadRecovery(item.remoteJobId)) report({ recoveryAvailable: true });
          throw error;
        }
      } else {
        cloudJobId = item.remoteJobId;
      }
    } else if (item.remoteJobId) {
      const job = await api.getJob(authed, item.remoteJobId);
      const claim = {
        jobId: item.remoteJobId,
        youtubeUrl: item.url,
        clipLength: item.clipLength,
        videoId: item.videoId ?? job.videoId ?? null,
        kind: job.kind ?? item.kind,
        ingestKind: item.ingestKind ?? job.ingestKind,
        startSec: item.startSec ?? job.startSec,
        durationSec: item.durationSec ?? job.durationSec,
        title: item.title ?? job.videoTitle ?? undefined,
      };
      if (isRecutClaim(claim)) {
        cloudJobId = jobNeedsLibrarianMedia(job.status)
          ? await handoffRecut(authed, claim, onLog, signal)
          : item.remoteJobId;
      } else if (!jobNeedsLibrarianMedia(job.status)) {
        cloudJobId = item.remoteJobId;
      } else if (isLocalFileIngest(claim) && !item.localPath) {
        throw new Error(
          "This volume was submitted as a file on this computer. Choose the file in Librarian to continue.",
        );
      } else {
        try {
          cloudJobId = await handoffRemoteJob(authed, claim, onLog, signal);
        } catch (error) {
          if (await loadStoryUploadRecovery(item.remoteJobId)) report({ recoveryAvailable: true });
          throw error;
        }
      }
    } else {
      throw new Error("Choose a video file first.");
    }
    void waitForWorker(authed, cloudJobId, onLog, signal)
      .then(async () => {
        const finished = await api.getJob(authed, cloudJobId).catch(() => null);
        let editVersion: number | undefined;
        if (finished?.kind === "recut" && finished.streamSlug && finished.recutFilename) {
          const stream = await api.getStream(authed, finished.streamSlug).catch(() => null);
          editVersion = stream?.clips.find((clip) => clip.filename === finished.recutFilename)
            ?.editVersion;
        }
        updateQueueItem(item.id, {
          phase: "done",
          percent: 100,
          detail:
            editVersion && editVersion > 1
              ? `Shelved. Clip edit v${editVersion} is in your stacks.`
              : "Shelved. Clips are in your stacks.",
          editVersion,
        });
      })
      .catch((err) => {
        if (isJobCancelledError(err) || /cancelled/i.test(err instanceof Error ? err.message : String(err))) {
          updateQueueItem(item.id, {
            phase: "cancelled",
            percent: null,
            detail: "Cancelled.",
          });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        void loadStoryUploadRecovery(cloudJobId).then((recovery) => updateQueueItem(item.id, {
          phase: "error",
          percent: null,
          detail: message,
          error: message,
          recoveryAvailable: Boolean(recovery),
        }));
      });
    return { cloudJobId };
  });

  void (async () => {
    emit("starting", "Opening the stacks…");
    try {
      await ensureTools();
    } catch (err) {
      emit("error", err instanceof Error ? err.message : String(err));
      await finish();
      return;
    }

    const session = await restoreSession();
    if (!session) {
      emit("signed_out", "Sign in to connect Librarian to your account.");
      await finish();
      return;
    }
    let authed = session;
    cfg = authed;

    // A previous process may have exited after some batch appends succeeded.
    // Requeue those jobs locally with their persisted plan; the API does not
    // re-claim worker-owned incremental jobs, so waiting for claim would strand
    // their unsealed manifests indefinitely.
    for (const recovery of await listStoryUploadRecoveries()) {
      if (stopped) break;
      if (recovery.source.kind === "local") {
        enqueueLocal(recovery.youtubeUrl, recovery.clipLength, {
          remoteJobId: recovery.jobId,
          localPath: recovery.source.filePath,
          title: recovery.videoTitle,
          videoId: recovery.videoId,
        });
      } else {
        enqueueRemote({
          jobId: recovery.jobId,
          youtubeUrl: recovery.youtubeUrl,
          clipLength: recovery.clipLength,
          kind: "process",
          title: recovery.videoTitle,
          videoId: recovery.videoId,
        });
      }
    }

    emit("running", "Librarian is online and connected to your account.");
    let lastHeartbeat = 0;
    while (!stopped) {
      try {
        authed = await ensureFreshToken(authed);
        cfg = authed;
      } catch (err) {
        emit("signed_out", err instanceof Error ? err.message : "Please sign in again.");
        await finish();
        return;
      }
      const now = Date.now();
      if (now - lastHeartbeat >= 15_000) {
        const beat = api.heartbeat(authed, presenceSession);
        heartbeatInFlight = beat;
        try {
          await beat;
          if (!stopped && !activeMachineWork()) {
            emit("running", "Librarian is online. Waiting for the next job…");
          }
        } catch (err) {
          emit(
            "error",
            `Could not reach encyclipedia (${err instanceof Error ? err.message : err}). Retrying…`,
          );
        } finally {
          if (heartbeatInFlight === beat) heartbeatInFlight = null;
        }
        lastHeartbeat = now;
      }
      if (!hasMachineWork()) {
        let claim: api.ClaimedJob | null = null;
        try {
          claim = await api.claimJob(authed);
        } catch (err) {
          emit("error", `Could not check for jobs (${err instanceof Error ? err.message : err}).`);
        }
        if (claim && !stopped) {
          enqueueRemote(claim);
          continue;
        }
      }
      if (!activeMachineWork()) {
        try {
          const updated = await refreshYtdlpIfNeeded();
          if (updated && !stopped) {
            emit("running", "Updated the downloader. Waiting for the next job…");
          }
        } catch (err) {
          console.warn(
            `Could not update yt-dlp (${err instanceof Error ? err.message : err}).`,
          );
        }
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
    await finish();
  })();

  async function finish(): Promise<void> {
    if (finishing) return finishing;
    finishing = (async () => {
      stopped = true;
      unsubscribeQueue();
      await heartbeatInFlight?.catch(() => {});
      const current = cfg ?? loadConfig();
      if (current.idToken) await api.markOffline(current, presenceSession).catch(() => {});
    })();
    return finishing;
  }

  return () => finish();
}
