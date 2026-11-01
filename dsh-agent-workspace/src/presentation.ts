import { observedFetch as fetch } from "@dsh-agent/observability";
import { SignJWT } from "jose";
import { ARTIFACT_JSON_MAX_BYTES, PresentationJobStatus, type PresentationJobInput, type PresentationJobPoll } from "@dsh-agent/contracts";
import type { z } from "zod";
import { WorkspaceError } from "./errors.js";

export interface PresentationClient {
  start(input: PresentationJobInput): Promise<z.infer<typeof PresentationJobStatus>>;
  poll(input: z.infer<typeof PresentationJobPoll>): Promise<z.infer<typeof PresentationJobStatus>>;
}
export function presentationClient(origin: string, secret: string): PresentationClient {
  const base = new URL(origin), key = new TextEncoder().encode(secret);
  if (key.length < 32 || !["http:","https:"].includes(base.protocol) || base.pathname !== "/" || base.username || base.password || base.search || base.hash) throw new Error("Invalid presentation service configuration");
  async function request(path: string, input: unknown) {
    const token = await new SignJWT({}).setProtectedHeader({alg:"HS256",typ:"JWT"})
      .setIssuer("dsh-agent-workspace").setAudience("dsh-agent-presentation").setIssuedAt().setExpirationTime("30s").sign(key);
    try {
      const response = await fetch(new URL(path,base), {method:"POST", redirect:"error", signal:AbortSignal.timeout(8000),
        headers:{authorization:"Bearer " + token,"content-type":"application/json"},body:JSON.stringify(input)});
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status===404) throw new WorkspaceError(404,"NOT_FOUND");
        if (response.status===429) throw new WorkspaceError(429,"QUOTA_EXCEEDED");
        throw new Error("Renderer unavailable");
      }
      const reader = response.body?.getReader(); if (!reader) throw new Error("Empty response");
      const parts:Uint8Array[]=[]; let bytes=0;
      try { while(true) { const part=await reader.read(); if(part.done)break;
        bytes+=part.value.length; if(bytes>ARTIFACT_JSON_MAX_BYTES)throw new Error("Oversized response"); parts.push(part.value);
      }} finally { await reader.cancel().catch(()=>undefined); reader.releaseLock(); }
      return PresentationJobStatus.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
    } catch(error) {
      if(error instanceof WorkspaceError)throw error;
      throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");
    }
  }
  return {start: input=>request("/internal/v1/jobs",input),poll: input=>request("/internal/v1/jobs/poll",input)};
}
