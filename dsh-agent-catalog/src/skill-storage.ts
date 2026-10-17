import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
export interface SkillStorage {
  put(key: string, content: Buffer): Promise<void>;
  get(key: string, bytes: number): Promise<Buffer>;
}
export function skillStorage(config: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string }) {
  const url = new URL(config.endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid skill storage endpoint");
  const client = new S3Client({ endpoint: config.endpoint, region: config.region, forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } });
  const options = () => ({ abortSignal: AbortSignal.timeout(4000) });
  return {
    async put(key: string, content: Buffer) {
      try { await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: content, ContentLength: content.length,
        ContentType: "application/zip", IfNoneMatch: "*" }), options()); }
      catch (error) { if (!(error instanceof Error && "$metadata" in error && (error.$metadata as { httpStatusCode?: number }).httpStatusCode === 412)) throw error; }
    },
    async get(key: string, bytes: number) {
      const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }), options());
      const body = response.Body; if (!body) throw new Error("Missing skill package");
      const stream = body as AsyncIterable<Uint8Array> & { destroy?: () => void };
      try {
        if (response.ContentLength !== bytes) throw new Error("Skill package size mismatch");
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of stream) { size += chunk.byteLength; if (size > bytes) throw new Error("Skill package too large"); chunks.push(Buffer.from(chunk)); }
        if (size !== bytes) throw new Error("Incomplete skill package");
        return Buffer.concat(chunks);
      } finally { stream.destroy?.(); }
    },
    async ready() { await client.send(new HeadBucketCommand({ Bucket: config.bucket }), options()); },
    close() { client.destroy(); },
  };
}
