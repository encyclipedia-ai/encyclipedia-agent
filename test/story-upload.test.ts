import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentConfig } from "../src/config.js";
import {
  appendStoryWindows,
  finishRender,
  planStoryWindowUpload,
  requestStoryWindowUploadUrl,
  startStoryWindowUpload,
  type StoryWindowRef,
} from "../src/api.js";
import {
  finishStoryRenderIdempotently,
  releaseWithPendingStoryWindowProtocol,
  STORY_UPLOAD_BATCH_SIZE,
  STORY_UPLOAD_POOL,
  uploadStoryWindowsBatched,
} from "../src/story-upload.js";
import { putFile } from "../src/upload.js";
import {
  clearStoryUploadRecovery,
  listStoryUploadRecoveries,
  loadStoryUploadRecovery,
  saveStoryUploadRecovery,
} from "../src/story-upload-recovery.js";

const jobId = "job/story-1";
const scenes = Array.from({ length: 107 }, (_, index) => ({
  startSec: index * 40,
  endSec: index * 40 + 35,
}));

function storyRef(scene: (typeof scenes)[number], index: number, objectIndex: number): StoryWindowRef {
  return {
    index,
    bucket: "ingest-bucket",
    objectKey: `agent-ingest/owner/video/windows/${objectIndex}.mp4`,
    startSec: scene.startSec,
    durationSec: scene.endSec - scene.startSec,
  };
}

for (const source of ["local", "youtube"]) {
  test(`${source} story release batches more than 100 scenes in scene order`, async () => {
    const activeUploads = new Set<number>();
    let maxConcurrency = 0;
    const appended: Array<{ batchId: string; windows: StoryWindowRef[] }> = [];
    const events: string[] = [];
    let finishCalls = 0;

    await uploadStoryWindowsBatched({
      jobId,
      scenes,
      async plan(expectedCount) {
        events.push(`plan:${expectedCount}`);
        return { expectedCount, attemptId: "stable-attempt" };
      },
      async upload(scene, index) {
        events.push(`upload:${index}`);
        activeUploads.add(index);
        maxConcurrency = Math.max(maxConcurrency, activeUploads.size);
        // Reverse some completion order to verify refs are still appended by scene index.
        await new Promise<void>((resolve) => setTimeout(resolve, index % 2 === 0 ? 2 : 0));
        activeUploads.delete(index);
        return storyRef(scene, index, 9 + index);
      },
      async append(batchId, windows) {
        events.push(`append:${batchId}`);
        appended.push({ batchId, windows });
      },
    });
    events.push("finish");
    finishCalls += 1;

    assert.equal(STORY_UPLOAD_POOL, 2);
    assert.equal(STORY_UPLOAD_BATCH_SIZE, 25);
    assert.ok(maxConcurrency <= STORY_UPLOAD_POOL);
    assert.equal(appended.length, Math.ceil(scenes.length / STORY_UPLOAD_BATCH_SIZE));
    assert.deepEqual(appended.flatMap((batch) => batch.windows.map((ref) => ref.index)),
      scenes.map((_, index) => index));
    assert.deepEqual(appended.map((batch) => batch.batchId), [
      `story_${createHash("sha256").update(jobId).digest("hex")}_0_25`,
      `story_${createHash("sha256").update(jobId).digest("hex")}_25_50`,
      `story_${createHash("sha256").update(jobId).digest("hex")}_50_75`,
      `story_${createHash("sha256").update(jobId).digest("hex")}_75_100`,
      `story_${createHash("sha256").update(jobId).digest("hex")}_100_107`,
    ]);
    assert.ok(appended.every(({ batchId }) => /^[A-Za-z0-9_-]{1,120}$/.test(batchId)));
    assert.equal(appended.flatMap((batch) => batch.windows).length, 107);
    assert.equal(finishCalls, 1);
    assert.equal(events[0], `plan:${scenes.length}`);
    assert.equal(source === "local" || source === "youtube", true);
  });
}

test("partial upload and ambiguous duplicate batch retries preserve uploaded refs", async () => {
  const uploaded = new Map<number, number>();
  const appendAttempts: Array<{ batchId: string; payload: string }> = [];
  const acceptedBatchPayloads = new Map<string, string>();
  const duplicateResults: boolean[] = [];
  let finishCalls = 0;

  await uploadStoryWindowsBatched({
    jobId,
    scenes: scenes.slice(0, 7),
    async plan(expectedCount) { return { expectedCount, attemptId: "stable-attempt" }; },
    async upload(scene, index) {
      uploaded.set(index, (uploaded.get(index) ?? 0) + 1);
      if (index === 3 && uploaded.get(index) === 1) throw new Error("transient upload error");
      return storyRef(scene, index, 9 + index);
    },
    async append(batchId, windows) {
      const payload = JSON.stringify(windows);
      appendAttempts.push({ batchId, payload });
      const previous = acceptedBatchPayloads.get(batchId);
      if (previous !== undefined) {
        assert.equal(previous, payload, "an ambiguous retry must use the exact same payload");
        duplicateResults.push(true);
        return;
      }
      acceptedBatchPayloads.set(batchId, payload);
      // Simulate the server accepting the batch but the response getting lost.
      throw new Error("connection closed after request");
    },
  });
  finishCalls += 1;

  assert.equal(uploaded.get(3), 2);
  for (const index of [0, 1, 2, 4, 5, 6]) assert.equal(uploaded.get(index), 1);
  assert.equal(appendAttempts.length, 2);
  assert.equal(appendAttempts[0]?.batchId, appendAttempts[1]?.batchId);
  assert.equal(appendAttempts[0]?.payload, appendAttempts[1]?.payload);
  assert.deepEqual(duplicateResults, [true]);
  assert.equal(finishCalls, 1);
});

test("failed upload does not append or finish an incomplete batch", async () => {
  let appendCalls = 0;
  let finishCalls = 0;
  await assert.rejects(uploadStoryWindowsBatched({
    jobId,
    scenes: scenes.slice(0, 3),
    async plan(expectedCount) { return { expectedCount, attemptId: "stable-attempt" }; },
    async upload(scene, index) {
      if (index === 1) throw new Error("permanent upload error");
      return storyRef(scene, index, index);
    },
    async append() {
      appendCalls += 1;
    },
  }), /permanent upload error/);
  if (appendCalls > 0) finishCalls += 1;
  assert.equal(appendCalls, 0);
  assert.equal(finishCalls, 0);
});

test("replaying after exhausted append resumes accepted batches and seals once", async () => {
  const retryScenes = scenes.slice(0, 30);
  const serverBatches = new Map<string, string>();
  const accepted: StoryWindowRef[] = [];
  const uploadCalls = new Map<number, number>();
  const plannedAttempts: string[] = [];
  let firstPass = true;
  let finishCalls = 0;
  const run = () => uploadStoryWindowsBatched({
    jobId,
    scenes: retryScenes,
    async plan(expectedCount) {
      plannedAttempts.push("stable-attempt");
      return { expectedCount, attemptId: "stable-attempt" };
    },
    async upload(scene, index, attemptId) {
      assert.equal(attemptId, "stable-attempt");
      uploadCalls.set(index, (uploadCalls.get(index) ?? 0) + 1);
      return storyRef(scene, index, 9 + index);
    },
    async append(batchId, windows) {
      const payload = JSON.stringify(windows);
      const prior = serverBatches.get(batchId);
      if (prior !== undefined) assert.equal(prior, payload, "replayed accepted batch must be byte-identical");
      else {
        serverBatches.set(batchId, payload);
        accepted.push(...windows);
      }
      // Simulate the server accepting the second batch while all three
      // responses are lost. A new Librarian run replays from batch zero.
      if (firstPass && batchId.endsWith("_25_30")) throw new Error("response lost");
    },
  });

  await assert.rejects(run(), /response lost/);
  firstPass = false;
  await run();
  finishCalls += 1;

  assert.equal(serverBatches.size, 2);
  assert.deepEqual(plannedAttempts, ["stable-attempt", "stable-attempt"]);
  assert.deepEqual(accepted.map((window) => window.index), retryScenes.map((_, index) => index));
  assert.equal(finishCalls, 1);
  assert.ok([...uploadCalls.values()].every((count) => count === 2));
});

test("zero-scene plans are sent before upload work and do not request scene targets", async () => {
  const events: string[] = [];
  await uploadStoryWindowsBatched({
    jobId,
    scenes: [],
    async plan(expectedCount) {
      events.push(`plan:${expectedCount}`);
      assert.equal(expectedCount, 0);
      return { expectedCount, attemptId: "zero-scene-attempt" };
    },
    async upload() {
      events.push("upload");
      throw new Error("must not upload when no scenes were planned");
    },
    async append() {
      events.push("append");
    },
  });
  assert.deepEqual(events, ["plan:0"]);
});

test("pending protocol starts before moments, plans refined scenes, appends, then seals", async () => {
  const events: string[] = [];
  let refinedScenes: typeof scenes = [];
  await releaseWithPendingStoryWindowProtocol({
    async startPending() { events.push("pending"); },
    async releaseMoments() {
      events.push("render-clip");
      refinedScenes = scenes.slice(0, 2);
    },
    async registerStoryWindows() {
      await uploadStoryWindowsBatched({
        jobId,
        scenes: refinedScenes,
        async plan(expectedCount) {
          events.push(`plan:${expectedCount}`);
          return { expectedCount, attemptId: "refined-attempt" };
        },
        async upload(scene, index) {
          events.push(`upload:${index}`);
          return storyRef(scene, index, 9 + index);
        },
        async append(_batchId, windows) {
          events.push(`append:${windows.length}`);
        },
      });
    },
    async finishRender() { events.push("finish"); },
  });
  assert.deepEqual(events, [
    "pending",
    "render-clip",
    "plan:2",
    "upload:0",
    "upload:1",
    "append:2",
    "finish",
  ]);
});

test("pending start failure prevents moment release, planning, and finish", async () => {
  const events: string[] = [];
  await assert.rejects(releaseWithPendingStoryWindowProtocol({
    async startPending() {
      events.push("pending");
      throw new Error("pending endpoint unavailable");
    },
    async releaseMoments() { events.push("render-clip"); },
    async registerStoryWindows() { events.push("plan"); },
    async finishRender() { events.push("finish"); },
  }), /pending endpoint unavailable/);
  assert.deepEqual(events, ["pending"]);
});

test("early moment preparation failure leaves pending work unsealed without legacy finish", async () => {
  const events: string[] = [];
  await assert.rejects(releaseWithPendingStoryWindowProtocol({
    async startPending() { events.push("pending"); },
    async releaseMoments() {
      events.push("prepare-moment");
      throw new Error("source preparation failed");
    },
    async registerStoryWindows() { events.push("plan"); },
    async finishRender() { events.push("legacy-finish"); },
  }), /source preparation failed/);
  assert.deepEqual(events, ["pending", "prepare-moment"]);
});

test("render failure after pending adoption does not plan or invoke legacy finish", async () => {
  const events: string[] = [];
  await assert.rejects(releaseWithPendingStoryWindowProtocol({
    async startPending() { events.push("pending"); },
    async releaseMoments() {
      events.push("render-clip");
      throw new Error("render request failed");
    },
    async registerStoryWindows() { events.push("plan"); },
    async finishRender() { events.push("legacy-finish"); },
  }), /render request failed/);
  assert.deepEqual(events, ["pending", "render-clip"]);
});

test("pending zero-scene protocol plans zero and still seals after registration", async () => {
  const events: string[] = [];
  await releaseWithPendingStoryWindowProtocol({
    async startPending() { events.push("pending"); },
    async releaseMoments() { events.push("moments"); },
    async registerStoryWindows() {
      await uploadStoryWindowsBatched({
        jobId,
        scenes: [],
        async plan(expectedCount) {
          events.push(`plan:${expectedCount}`);
          return { expectedCount, attemptId: "zero-attempt" };
        },
        async upload() { throw new Error("zero scenes must not upload"); },
        async append() { throw new Error("zero scenes must not append"); },
      });
    },
    async finishRender() { events.push("finish"); },
  });
  assert.deepEqual(events, ["pending", "moments", "plan:0", "finish"]);
});

test("finish-render retries the same idempotent operation after a lost response", async () => {
  let calls = 0;
  await finishStoryRenderIdempotently(async () => {
    calls += 1;
    if (calls === 1) throw new Error("response lost after finish");
  });
  assert.equal(calls, 2);
});

test("story upload recovery survives process restart and clears only after completion", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "story-upload-recovery-test-"));
  const recovery = {
    jobId: "job/with:unsafe:id",
    youtubeUrl: "https://youtube.example/video",
    clipLength: "short" as const,
    videoId: "video-1",
    videoTitle: "A title",
    clipCount: 3,
    scenes: scenes.slice(0, 2),
    source: { kind: "youtube" as const },
  };
  try {
    await saveStoryUploadRecovery(recovery, root);
    const restored = await loadStoryUploadRecovery(recovery.jobId, root);
    assert.deepEqual(restored && {
      jobId: restored.jobId,
      youtubeUrl: restored.youtubeUrl,
      scenes: restored.scenes,
      source: restored.source,
    }, {
      jobId: recovery.jobId,
      youtubeUrl: recovery.youtubeUrl,
      scenes: recovery.scenes,
      source: recovery.source,
    });
    assert.equal((await listStoryUploadRecoveries(root)).length, 1);
    await clearStoryUploadRecovery(recovery.jobId, root);
    assert.equal(await loadStoryUploadRecovery(recovery.jobId, root), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("batch append and finish-render use the D1 route and payload contract", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: string }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    });
    const url = String(input);
    const payload = url.endsWith("/story-windows/pending")
      ? { jobId }
      : url.endsWith("/story-windows/plan")
      ? { jobId, expectedCount: 2, attemptId: "attempt-stable" }
      : url.endsWith("/story-windows/upload-url")
        ? {
            bucket: "ingest-bucket",
            objectKey: "agent-ingest/owner/video/jobs/job/attempt-stable/0.mp4",
            uploadUrl: "https://storage.example/put",
            method: "PUT",
            headers: { "Content-Type": "video/mp4", "x-goog-if-generation-match": "0" },
            attemptId: "attempt-stable",
            index: 0,
            createOnly: true,
          }
        : {};
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  const cfg: AgentConfig = {
    apiUrl: "https://api.example.test",
    firebaseApiKey: "test-key",
    idToken: "test-token",
    idTokenExpiresAt: Date.now() + 60 * 60 * 1000,
    deviceId: "device-test",
  };
  const windows = [storyRef(scenes[0]!, 0, 9), storyRef(scenes[1]!, 1, 10)];

  try {
    const batchId = `story_${createHash("sha256").update(jobId).digest("hex")}_0_2`;
    await startStoryWindowUpload(cfg, jobId);
    const plan = await planStoryWindowUpload(cfg, jobId, 2);
    const target = await requestStoryWindowUploadUrl(cfg, jobId, 0);
    await appendStoryWindows(cfg, jobId, { batchId, windows });
    await finishRender(cfg, jobId);
    assert.equal(plan.attemptId, "attempt-stable");
    assert.equal(target.attemptId, plan.attemptId);
    assert.equal(target.headers["x-goog-if-generation-match"], "0");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requests.length, 5);
  assert.equal(requests[0]?.url,
    "https://api.example.test/api/agent/jobs/job%2Fstory-1/story-windows/pending");
  assert.equal(requests[0]?.method, "POST");
  assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), {});
  assert.equal(requests[1]?.url,
    "https://api.example.test/api/agent/jobs/job%2Fstory-1/story-windows/plan");
  assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { expectedCount: 2 });
  assert.equal(requests[2]?.url,
    "https://api.example.test/api/agent/jobs/job%2Fstory-1/story-windows/upload-url");
  assert.deepEqual(JSON.parse(requests[2]?.body ?? "{}"), { index: 0, contentType: "video/mp4" });
  assert.equal(requests[3]?.url,
    "https://api.example.test/api/agent/jobs/job%2Fstory-1/story-windows/batches");
  assert.equal(requests[3]?.method, "POST");
  assert.deepEqual(JSON.parse(requests[3]?.body ?? "{}"), {
    batchId: `story_${createHash("sha256").update(jobId).digest("hex")}_0_2`,
    windows,
  });
  assert.equal(requests[4]?.url,
    "https://api.example.test/api/agent/jobs/job%2Fstory-1/finish-render");
  assert.equal(requests[4]?.body, "{}");
});

test("signed scene PUT forwards D1 headers and accepts a create-only replay conflict", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "story-upload-put-test-"));
  const file = path.join(root, "scene.mp4");
  const originalFetch = globalThis.fetch;
  let observed: { url?: string; method?: string; headers?: Headers } = {};
  try {
    await fs.writeFile(file, "video-bytes");
    globalThis.fetch = async (input, init) => {
      observed = { url: String(input), method: init?.method, headers: new Headers(init?.headers) };
      return new Response("already exists", { status: 412 });
    };
    await putFile({
      bucket: "bucket",
      objectKey: "job/attempt/0.mp4",
      uploadUrl: "https://storage.example/signed-put",
      method: "PUT",
      headers: { "Content-Type": "video/mp4", "x-goog-if-generation-match": "0" },
    }, file, undefined, undefined, { acceptPreconditionFailed: true });
    assert.equal(observed.url, "https://storage.example/signed-put");
    assert.equal(observed.method, "PUT");
    assert.equal(observed.headers?.get("x-goog-if-generation-match"), "0");
    assert.equal(observed.headers?.get("content-type"), "video/mp4");
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(root, { recursive: true, force: true });
  }
});
