import { observedFetch as fetch } from "@dsh-agent/observability";
import { setTimeout as delay } from "node:timers/promises";
import { PresentationProgress, AgentToolResult } from "@dsh-agent/contracts";
import { SignJWT } from "jose";
import { ModelCallReport, WorkerProgress, EXECUTION_INPUT_MAX_BYTES, MODEL_OUTPUT_MAX_JSON_BYTES, KnowledgeSources, type RunProgress } from "@dsh-agent/contracts";
import { UsageRecorded } from "@dsh-agent/contracts";
import { z } from "zod";
import { ClaimResult, ExecutionInput, Run, WorkspaceCapability, WorkspaceToolResult, KnowledgeToolResult, type ClaimedRun, type FinishRun, type AgentToolCall } from "@dsh-agent/contracts";
export class RuntimeError extends Error {
  constructor(public code: string, public status = 0) { super(code); }
}
export function serviceOrigin(value: string) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Expected service origin");
  return url;
}
export function runtimeClient(config: { runControlUrl: string; workspaceUrl: string; knowledgeUrl?: string; workerId: string; secret: string }) {
  const runUrl = serviceOrigin(config.runControlUrl), workspaceUrl = serviceOrigin(config.workspaceUrl), key = new TextEncoder().encode(config.secret);
  if (key.length < 32) throw new Error("Worker key requires at least 32 bytes");
  const knowledgeUrl = config.knowledgeUrl ? serviceOrigin(config.knowledgeUrl) : undefined;
  async function request<T>(url: URL, token: string, data: unknown, schema: z.ZodType<T>, signal?: AbortSignal, timeoutMs = 5000, maxBytes = 1024 * 1024): Promise<T> {
    try {
      const response = await fetch(url, { method: "POST", redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
        headers: { authorization: "Bearer " + token, ...(data === undefined ? {} : { "content-type": "application/json" }) },
        body: data === undefined ? undefined : JSON.stringify(data) });
      if (!response.ok) { await response.body?.cancel(); throw new RuntimeError(response.status === 409 ? "LEASE_LOST" : "REQUEST_FAILED", response.status); }
      const reader = response.body?.getReader(); if (!reader) throw new Error();
      const chunks: Uint8Array[] = []; let size = 0;
      try {
        while (true) { const part = await reader.read(); if (part.done) break;
          size += part.value.byteLength; if (size > maxBytes) throw new Error("Response too large"); chunks.push(part.value); }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      return schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch (error) { if (error instanceof RuntimeError) throw error; throw new RuntimeError("DEPENDENCY_UNAVAILABLE"); }
  }
  async function control<T>(path: string, data: unknown, schema: z.ZodType<T>, signal?: AbortSignal, maxBytes = 1024 * 1024) {
    const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuer("dsh-agent-runtime-dsh")
      .setAudience("dsh-agent-run-control").setSubject(config.workerId).setIssuedAt().setExpirationTime("30s").sign(key);
    return request(new URL("/worker/v1" + path, runUrl), token, data, schema, signal, 5000, maxBytes);
  }
  const path = (claim: ClaimedRun) => "/runs/" + claim.run.id;
  return {
    async claim(signal?: AbortSignal) { return (await control("/claim", undefined, ClaimResult, signal)).claim; },
    input: (claim: ClaimedRun, signal: AbortSignal) => control(path(claim) + "/input", claim.lease, ExecutionInput, signal, EXECUTION_INPUT_MAX_BYTES),
    async knowledgeSources(claim: ClaimedRun, signal: AbortSignal) {
      if (!knowledgeUrl) throw new RuntimeError("DEPENDENCY_UNAVAILABLE");
      const cap = await control(path(claim) + "/knowledge-capability", claim.lease, WorkspaceCapability, signal);
      return request(new URL("/execution/v1/sources", knowledgeUrl), cap.token, {}, KnowledgeSources, signal);
    },
    heartbeat: (claim: ClaimedRun, signal: AbortSignal) => control(path(claim) + "/heartbeat", claim.lease, z.object({ leaseExpiresAt: z.iso.datetime() }).strict(), signal),
    finish: (claim: ClaimedRun, data: FinishRun) => control(path(claim) + "/result", data, Run, undefined, MODEL_OUTPUT_MAX_JSON_BYTES),
    progress: (claim: ClaimedRun, sequence: number, report: RunProgress, signal: AbortSignal) =>
      control(path(claim) + "/progress", WorkerProgress.parse({ lease: claim.lease, sequence, report }), UsageRecorded, signal),
    usage: (claim: ClaimedRun, report: ModelCallReport, signal?: AbortSignal) => control(path(claim) + "/usage", { lease: claim.lease, report: ModelCallReport.parse(report) }, z.object({ recorded: z.literal(true) }).strict(), signal),
    release: (claim: ClaimedRun) => control(path(claim) + "/release", claim.lease, z.object({ released: z.literal(true) }).strict()),
    async tool(claim: ClaimedRun, call: AgentToolCall, signal: AbortSignal) {
      if (call.tool === "presentation.export") {
        const deadline = AbortSignal.any([signal,AbortSignal.timeout(190_000)]);
        let operation:unknown = {action:"start",input:call.arguments};
        for (;;) {
          deadline.throwIfAborted();
          const cap = await control(path(claim)+"/workspace-capability",claim.lease,WorkspaceCapability,deadline);
          const result = await request(new URL("/execution/v1/presentation",workspaceUrl),cap.token,operation,PresentationProgress,deadline,15_000);
          if (typeof operation === "object" && operation && "jobId" in operation && operation.jobId !== result.jobId) throw new RuntimeError("INVALID_TOOL_RESPONSE");
          if (result.state === "succeeded") return AgentToolResult.parse({tool:call.tool,result:result.result});
          operation={action:"poll",jobId:result.jobId};
          await delay(2000,undefined,{signal:deadline});
        }
      }
      if (call.tool === "knowledge.search") {
        if (!knowledgeUrl) throw new RuntimeError("DEPENDENCY_UNAVAILABLE");
        const cap = await control(path(claim) + "/knowledge-capability", claim.lease, WorkspaceCapability, signal);
        try {
          const result = await request(new URL("/execution/v1/tools", knowledgeUrl), cap.token, call, KnowledgeToolResult, signal, 20_000);
          if (!("error" in result.result) && result.result.sourceId !== call.arguments.sourceId) throw new RuntimeError("INVALID_TOOL_RESPONSE");
          return result;
        }
        catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof RuntimeError)) throw error;
          const code = error.status === 403 ? "KNOWLEDGE_FORBIDDEN" : error.status === 400 ? "KNOWLEDGE_INVALID_REQUEST" :
            error.code === "DEPENDENCY_UNAVAILABLE" || [429, 500, 502, 503, 504].includes(error.status) ? "KNOWLEDGE_UNAVAILABLE" : undefined;
          // Only read-only retrieval failures are recoverable. Lease loss / invalid credentials stay fatal.
          if (!code) throw error;
          return KnowledgeToolResult.parse({ tool: call.tool, result: { error: { code } } });
        }
      }
      // 不缓存能力，不自动重试写入；未知网络结果必须由上层终止运行并核对文件。
      const cap = await control(path(claim) + "/workspace-capability", claim.lease, WorkspaceCapability, signal);
      const result = await request(new URL("/execution/v1/tools", workspaceUrl), cap.token, call, WorkspaceToolResult, signal, 15_000);
      if (result.tool !== call.tool) throw new RuntimeError("INVALID_TOOL_RESPONSE");
      return result;
    },
  };
}
export type RuntimeClient = ReturnType<typeof runtimeClient>;
