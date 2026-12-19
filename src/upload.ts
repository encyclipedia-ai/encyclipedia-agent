import { createReadStream, statSync } from "node:fs";
import { Transform } from "node:stream";
import { Readable } from "node:stream";
import type { UploadTarget } from "./api.js";

export type UploadProgressFn = (percent: number, sent: number, total: number) => void;

export async function putFile(
  target: UploadTarget,
  filePath: string,
  onProgress?: UploadProgressFn,
  signal?: AbortSignal,
  options: { acceptPreconditionFailed?: boolean } = {},
): Promise<void> {
  const total = statSync(filePath).size;
  let sent = 0;
  let lastEmit = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      sent += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastEmit >= 150 || sent >= total)) {
        lastEmit = now;
        const percent = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
        onProgress(percent, sent, total);
      }
      cb(null, chunk);
    },
  });
  const nodeStream = createReadStream(filePath).pipe(meter);
  const res = await fetch(target.uploadUrl, {
    method: target.method,
    headers: target.headers,
    body: Readable.toWeb(nodeStream) as unknown as BodyInit,
    duplex: "half",
    signal,
  } as RequestInit);
  if (signal?.aborted) {
    const err = new Error("This job was cancelled.");
    err.name = "AbortError";
    throw err;
  }
  // A retried create-only PUT can return 412 after an earlier request
  // committed but its response was lost. The existing object is the stable
  // scene ref; never retry it with a different key or claim stronger GCS
  // immutability guarantees than the signed precondition provides.
  if (!res.ok && !(options.acceptPreconditionFailed && res.status === 412)) {
    const text = await res.text().catch(() => "");
    throw new Error(`upload failed ${res.status}: ${text.slice(0, 300)}`);
  }
  onProgress?.(100, total, total);
}
