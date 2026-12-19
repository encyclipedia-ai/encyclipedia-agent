import { createHash } from "node:crypto";
import type { StoryWindowRef } from "./api.js";

export const STORY_UPLOAD_POOL = 2;
export const STORY_UPLOAD_BATCH_SIZE = 25;
const MAX_UPLOAD_ATTEMPTS = 3;
const MAX_APPEND_ATTEMPTS = 3;
const MAX_FINISH_ATTEMPTS = 3;

/**
 * Adopt D1 before releasing any moment, then plan/register story windows and
 * seal only after registration succeeds. Failures deliberately leave the
 * pending job unsealed for a safe retry.
 */
export async function releaseWithPendingStoryWindowProtocol(input: {
  startPending: () => Promise<unknown>;
  releaseMoments: () => Promise<void>;
  registerStoryWindows: () => Promise<void>;
  finishRender: () => Promise<unknown>;
}): Promise<void> {
  await input.startPending();
  await input.releaseMoments();
  await input.registerStoryWindows();
  await finishStoryRenderIdempotently(input.finishRender);
}

/** A finish response can be lost after the server seals the same job. */
export async function finishStoryRenderIdempotently(finish: () => Promise<unknown>): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_FINISH_ATTEMPTS; attempt += 1) {
    try {
      await finish();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Could not finish story render");
}

/**
 * Upload and register story windows in scene order without keeping a single
 * oversized request. Uploads and append requests can both be safely retried:
 * object indexes and batch IDs are stable for a given job and scene range.
 */
export async function uploadStoryWindowsBatched(input: {
  jobId: string;
  scenes: Array<{ startSec: number; endSec: number }>;
  plan: (expectedCount: number) => Promise<{ expectedCount: number; attemptId: string }>;
  upload: (scene: { startSec: number; endSec: number }, index: number, attemptId: string) => Promise<StoryWindowRef>;
  append: (batchId: string, windows: StoryWindowRef[]) => Promise<unknown>;
}): Promise<void> {
  // This is deliberately before the loop (including the empty-scene case):
  // D1 must persist the complete expected count before any signed URL is used.
  const plan = await input.plan(input.scenes.length);
  if (plan.expectedCount !== input.scenes.length || !plan.attemptId) {
    throw new Error("Story upload plan did not match the requested scene count");
  }

  // D1 accepts only [A-Za-z0-9_-]. Hash the job id rather than embedding
  // it directly: API job IDs are not necessarily valid batch-ID characters.
  const jobToken = createHash("sha256").update(input.jobId).digest("hex");
  for (let batchStart = 0; batchStart < input.scenes.length; batchStart += STORY_UPLOAD_BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + STORY_UPLOAD_BATCH_SIZE, input.scenes.length);
    const refs: Array<StoryWindowRef | undefined> = new Array(batchEnd - batchStart).fill(undefined);

    for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
      let next = 0;
      const failures: unknown[] = [];
      const workers = Math.min(STORY_UPLOAD_POOL, refs.length);
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (true) {
            const offset = next;
            next += 1;
            if (offset >= refs.length) return;
            if (refs[offset]) continue;
            const sceneIndex = batchStart + offset;
            try {
               refs[offset] = await input.upload(input.scenes[sceneIndex]!, sceneIndex, plan.attemptId);
            } catch (error) {
              failures.push(error);
            }
          }
        }),
      );
      if (refs.every((ref) => ref !== undefined)) break;
      if (attempt === MAX_UPLOAD_ATTEMPTS) {
        throw failures[0] ?? new Error(`Could not upload story windows ${batchStart}-${batchEnd - 1}`);
      }
    }

    // The array order is scene order, not upload-completion order.
    const orderedRefs = refs as StoryWindowRef[];
    const batchId = `story_${jobToken}_${batchStart}_${batchEnd}`;
    let appended = false;
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_APPEND_ATTEMPTS; attempt += 1) {
      try {
        await input.append(batchId, orderedRefs);
        appended = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!appended) throw lastError ?? new Error(`Could not register story windows ${batchStart}-${batchEnd - 1}`);
  }
}
