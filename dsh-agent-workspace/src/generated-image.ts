import { createHash } from "node:crypto";
import { v5 } from "uuid";
import sharp from "sharp";
import { ARTIFACT_MAX_BYTES, imageCanvas, ImageGenerate, ImageOperation, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import type { WorkspaceRepository } from "./repository.js";
import { WorkspaceError } from "./errors.js";

export async function generatedImage(repository: WorkspaceRepository, raw: unknown, scope: WorkspaceAuthorization, guard: () => Promise<void>) {
  const op = ImageOperation.parse(raw);
  const input = ImageGenerate.parse({...op.input, aspectRatio: imageCanvas(op.input)});
  const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const runScope = JSON.stringify(["image.generate", scope.runId, scope.attempt, scope.leaseId, digest]);
  const jobId = v5(runScope, scope.workspaceId);
  const prior = await repository.exportReceipt(scope.actor, scope.workspaceId, jobId, runScope);
  await guard();
  if (prior) return { file: prior };
  const { outputPath, expectedVersion } = op.input;
  if (op.action === "prepare") {
    await repository.prepareImage(scope.actor, scope.workspaceId, outputPath, expectedVersion);
    return { file: null };
  }
  const source = Buffer.from(op.dataBase64, "base64");
  if (source.length > ARTIFACT_MAX_BYTES || source.toString("base64") !== op.dataBase64 ||
      !source.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new WorkspaceError(400, "INVALID_REQUEST");
  let bytes: Buffer;
  try {
    const image = sharp(source, {limitInputPixels: 16_777_216, failOn: "warning"});
    if (op.input.purpose === "icon") {
      image.resize({width: 256, height: 256, fit: "inside", withoutEnlargement: true});
    }
    bytes = await image.png().toBuffer();
  } catch { throw new WorkspaceError(400, "INVALID_REQUEST"); }
  await guard();
  return {file: await repository.writeImage(scope, outputPath, expectedVersion, bytes, jobId, runScope, guard)};
}
