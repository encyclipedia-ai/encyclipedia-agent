import fs from "node:fs/promises";
import path from "node:path";
import type { StoryScene } from "./api.js";
import { homeDir } from "./paths.js";

export interface StoryUploadRecovery {
  version: 1;
  jobId: string;
  youtubeUrl: string;
  clipLength: "short" | "medium";
  videoId: string;
  videoTitle: string;
  clipCount: number;
  scenes: StoryScene[];
  source: { kind: "youtube" } | { kind: "local"; filePath: string };
  savedAt: number;
}

function recoveryDir(rootDir = homeDir()): string {
  return path.join(rootDir, "story-upload-recovery");
}

function recoveryPath(jobId: string, rootDir = homeDir()): string {
  // Avoid putting an API-provided identifier into a filesystem path.
  return path.join(recoveryDir(rootDir), `${Buffer.from(jobId).toString("base64url")}.json`);
}

function isRecovery(value: unknown): value is StoryUploadRecovery {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<StoryUploadRecovery>;
  return row.version === 1 && typeof row.jobId === "string" && typeof row.youtubeUrl === "string" &&
    (row.clipLength === "short" || row.clipLength === "medium") && typeof row.videoId === "string" &&
    typeof row.videoTitle === "string" && Number.isInteger(row.clipCount) && row.clipCount! >= 0 &&
    Array.isArray(row.scenes) && row.scenes.every((scene) => Number.isFinite(scene.startSec) &&
      Number.isFinite(scene.endSec) && scene.startSec >= 0 && scene.endSec > scene.startSec) &&
    (row.source?.kind === "youtube" ||
      (row.source?.kind === "local" && typeof row.source.filePath === "string"));
}

export async function saveStoryUploadRecovery(
  recovery: Omit<StoryUploadRecovery, "version" | "savedAt">,
  rootDir?: string,
): Promise<void> {
  const dir = recoveryDir(rootDir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const destination = recoveryPath(recovery.jobId, rootDir);
  const temporary = `${destination}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const value: StoryUploadRecovery = { ...recovery, version: 1, savedAt: Date.now() };
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export async function loadStoryUploadRecovery(jobId: string, rootDir?: string): Promise<StoryUploadRecovery | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(recoveryPath(jobId, rootDir), "utf8"));
    return isRecovery(parsed) && parsed.jobId === jobId ? parsed : null;
  } catch {
    return null;
  }
}

export async function listStoryUploadRecoveries(rootDir?: string): Promise<StoryUploadRecovery[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(recoveryDir(rootDir));
  } catch {
    return [];
  }
  const recoveries = await Promise.all(entries.filter((entry) => entry.endsWith(".json")).map(async (entry) => {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path.join(recoveryDir(rootDir), entry), "utf8"));
      return isRecovery(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }));
  return recoveries.filter((row): row is StoryUploadRecovery => row !== null);
}

export async function clearStoryUploadRecovery(jobId: string, rootDir?: string): Promise<void> {
  await fs.rm(recoveryPath(jobId, rootDir), { force: true });
}
