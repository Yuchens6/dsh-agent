import { Readable, addAbortSignal } from "node:stream";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
export interface BlobStore {
  put(key: string, content: Uint8Array, mediaType?: string): Promise<void>;
  open?(key: string, expectedBytes: number, signal: AbortSignal): Promise<Readable>;
  get(key: string, expectedBytes: number): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
  ready(): Promise<void>;
}
export function s3Store(config: {
  endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string;
}): BlobStore & { close(): void } {
  const client = new S3Client({
    endpoint: config.endpoint, region: config.region, forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  const options = () => ({ abortSignal: AbortSignal.timeout(5000) });
  async function open(key: string, expectedBytes: number, signal: AbortSignal) {
    const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }), { abortSignal: signal });
    const body = response.Body;
    if (!(body instanceof Readable)) throw new Error("Missing object body");
    if (response.ContentLength !== expectedBytes) {
      body.destroy();
      throw new Error("Object size mismatch");
    }
    return checkedStream(body, expectedBytes, signal);
  }
  return {
    open,
    async put(key, content, mediaType = "text/plain; charset=utf-8") {
      await client.send(new PutObjectCommand({
        Bucket: config.bucket, Key: key, Body: content, ContentLength: content.byteLength,
        ContentType: mediaType, IfNoneMatch: "*",
      }), options());
    },
    async get(key, expectedBytes) {
      const body = await open(key, expectedBytes, options().abortSignal);
      const chunks: Uint8Array[] = [];
      for await (const chunk of body) chunks.push(chunk);
      return Buffer.concat(chunks, expectedBytes);
    },
    async delete(key) { await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }), options()); },
    async ready() { await client.send(new HeadBucketCommand({ Bucket: config.bucket }), options()); },
    close() { client.destroy(); },
  };
}

// Pull only as fast as the HTTP client drains. Destroy the underlying S3
// response even if the caller disconnects before consuming the first byte.
export function checkedStream(source: Readable, expected: number, signal?: AbortSignal) {
  const result = Readable.from((async function* () {
    let received = 0;
    for await (const chunk of source) {
      received += chunk.byteLength;
      if (received > expected) throw new Error("Object exceeds bound");
      yield chunk;
    }
    if (received !== expected) throw new Error("Incomplete object");
  })(), { objectMode: false });
  source.on("error", error => result.destroy(error));
  result.once("close", () => source.destroy());
  if (signal) addAbortSignal(signal, source);
  return result;
}
