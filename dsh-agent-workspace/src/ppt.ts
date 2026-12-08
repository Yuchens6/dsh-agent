import { createHash } from "node:crypto";
import sharp from "sharp";
import { v5 } from "uuid";
import { PresentationDeck, type PresentationCreate, type WorkspaceAuthorization } from "@dsh-agent/contracts";
import { renderPresentation } from "@dsh-agent/ppt/render";
import { WorkspaceError } from "./errors.js";
import type { WorkspaceRepository } from "./repository.js";

// Per-process admission, not a durable queue. Bound expensive compression independently of HTTP.
export function pptCreator(repository:WorkspaceRepository){
  let active=0;
  return async(input:PresentationCreate,scope:WorkspaceAuthorization,guard:()=>Promise<void>,signal:AbortSignal)=>{
    await guard();signal.throwIfAborted();
    const digest=createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const runScope=JSON.stringify({tool:"presentation.create",runId:scope.runId,attempt:scope.attempt,leaseId:scope.leaseId,request:digest});
    const jobId=v5(runScope,scope.workspaceId);
    const result=(file:Awaited<ReturnType<WorkspaceRepository["writePresentation"]>>)=>({file,quality:"unreviewed-draft" as const,warning:"PRESENTATION_NOT_VISUALLY_REVIEWED" as const});
    const prior=await repository.exportReceipt(scope.actor,scope.workspaceId,jobId,runScope);
    if(prior){await guard();signal.throwIfAborted();return result(prior);}
    if(active>=2)throw new WorkspaceError(429,"QUOTA_EXCEEDED");
    active++;
    try{
      const {outputPath,expectedVersion,...deck}=input;
      const images = new Map<string, string>();
      const bytes=await renderPresentation(PresentationDeck.parse(deck),signal, async (path, version, crop) => {
        const key = JSON.stringify([path, version, crop]);
        const cached = images.get(key);
        if (cached) return cached;
        await guard();
        signal.throwIfAborted();
        const file = await repository.download(scope.actor, scope.workspaceId, path, version, "image/png");
        let encoded = file.dataBase64;
        if (crop) {
          const source = sharp(Buffer.from(encoded, "base64"), {limitInputPixels:16_777_216});
          const {width, height} = await source.metadata();
          const left = Math.min(width - 1, Math.floor(width * crop.x / 100));
          const top = Math.min(height - 1, Math.floor(height * crop.y / 100));
          const right = Math.min(width, Math.ceil(width * (crop.x + crop.w) / 100));
          const bottom = Math.min(height, Math.ceil(height * (crop.y + crop.h) / 100));
          const pixels = await source.extract({left, top, width:right-left, height:bottom-top}).png().toBuffer();
          encoded = pixels.toString("base64");
        }
        const data = "data:image/png;base64," + encoded;
        images.set(key, data);
        return data;
      });
      await guard();signal.throwIfAborted();
      return result(await repository.writePresentation(scope.actor,scope.workspaceId,outputPath,expectedVersion,bytes,jobId,runScope,async()=>{await guard();signal.throwIfAborted();},scope));
    }finally{active--;}
  };
}
