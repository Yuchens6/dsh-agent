import { z } from "zod";
import { ExecutionInput, AgentToolCall, AgentToolResult, ModelCallReport, RunProgress, MODEL_OUTPUT_MAX_CHARS } from "@dsh-agent/contracts";
import { ModelRetry } from "./retry.js";
import { ModelCatalog } from "./model-catalog.js";
export const Start = z.object({ kind: z.literal("start"), input: ExecutionInput,
  keepAlive:z.boolean().optional(),
  attachmentRoot:z.string().optional(),sessionRoot:z.string().optional(),
  apiKey: z.string().min(1).max(4096), baseUrl: z.url(), maxToolCalls: z.number().int().min(1).max(1000),
  modelRetry: ModelRetry.optional(), modelCatalog: ModelCatalog.optional() }).strict();
export const ChildMessage = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("diagnostic"),detail:z.object({type:z.enum(["Error","TypeError","RangeError","AbortError","TimeoutError","ZodError"]),
    code:z.enum(["UNCLASSIFIED","ECONNREFUSED","ECONNRESET","ETIMEDOUT","ENOTFOUND","EPIPE","57014","40P01","40001","23505","MODEL_OUTPUT_LIMIT","LEASE_LOST","TOOL_DENIED","DEPENDENCY_UNAVAILABLE","QUOTA_EXCEEDED","EXECUTION_FAILED","TIMEOUT","RATE_LIMIT","SERVER","TRANSPORT","EMPTY_RESPONSE"]),
    fingerprint:z.string().regex(/^[a-f0-9]{16}$/),locations:z.array(z.string().max(160).regex(/^dsh-agent-[a-z-]+\/(src|dist)\/[a-zA-Z0-9_.-]+:\d+:\d+$/)).max(6),status:z.number().int().min(100).max(599).optional()}).strict()}).strict(),
  z.object({ kind: z.literal("result"), output: z.string().min(1).max(MODEL_OUTPUT_MAX_CHARS),rssBytes:z.number().int().nonnegative().optional(),engineStarts:z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal("failed"), code: z.enum(["EXECUTION_FAILED", "MODEL_OUTPUT_LIMIT","NATIVE_HISTORY_REQUIRED"]).optional() }).strict(),
  z.object({ kind: z.literal("usage"), id: z.number().int().positive(), report: ModelCallReport }).strict(),
  z.object({ kind: z.literal("progress"), id: z.number().int().min(1).max(4096), report: RunProgress }).strict(),
  z.object({ kind: z.literal("tool"), id: z.number().int().positive(), call: AgentToolCall }).strict(),
]);
export const ToolReply = z.object({ kind: z.literal("tool-result"), id: z.number().int().positive(), result: AgentToolResult }).strict();
export const UsageReply = z.object({ kind: z.literal("usage-ack"), id: z.number().int().positive() }).strict();
export const ProgressReply = z.object({ kind: z.literal("progress-ack"), id: z.number().int().positive() }).strict();
export const Envelope=z.object({requestId:z.uuid(),payload:z.unknown()}).strict();
