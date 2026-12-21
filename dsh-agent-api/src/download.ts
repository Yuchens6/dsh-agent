import { Readable } from "node:stream";
import { z } from "zod";
import { ARTIFACT_MAX_BYTES, DownloadFile } from "@dsh-agent/contracts";

export const ArtifactStream = z.object({
  path: DownloadFile.shape.path, version: DownloadFile.shape.version, updatedAt: z.string(),
  mediaType: DownloadFile.shape.mediaType, sizeBytes: DownloadFile.shape.sizeBytes,
  body: z.instanceof(Readable),
}).strict().refine(file => file.mediaType !== "image/png" || file.sizeBytes <= ARTIFACT_MAX_BYTES);

export async function receiveArtifact(response: Response) {
  const body = response.body;
  if (!body) throw new Error("Missing file");
  try {
    const header = response.headers.get("x-artifact-info");
    if (!header || response.headers.get("content-type") !== "application/octet-stream" || response.headers.has("content-encoding"))
      throw new Error("Invalid download headers");
    const file = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (String(file.sizeBytes) !== response.headers.get("content-length")) throw new Error("Invalid download length");
    const stream = Readable.fromWeb(body as import("node:stream/web").ReadableStream);
    try { return ArtifactStream.parse({ ...file, body: stream }); }
    catch (error) { stream.destroy(); throw error; }
  } catch (error) { await body.cancel().catch(() => {}); throw error; }
}
