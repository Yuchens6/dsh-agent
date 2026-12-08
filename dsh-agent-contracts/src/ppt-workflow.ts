import { z } from "zod";
import { WorkspacePath } from "./workspace-path.js";
export const PptWorkflow = z.object({
  project:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).default("deck"),
  operation:z.enum(["run","read","write","import","export","export-resource","resource","list"]),
  command:z.enum(["design","workflow","images","r28","render"]).optional(),
  args:z.array(z.string().max(32000).refine(s=>!s.includes("\0"))).max(80).optional(),
  path:WorkspacePath.optional(), content:z.string().max(500000).optional(),
  source:z.object({path:WorkspacePath,version:z.uuid()}).strict().optional(),
  attachmentId:z.uuid().optional().describe("Import an original uploaded attachment from the current user message."),
  outputPath:WorkspacePath.optional(),expectedVersion:z.uuid().nullable().optional(),
}).strict();
export type PptWorkflow=z.infer<typeof PptWorkflow>;
export const PptWorkflowResult=z.object({ok:z.boolean(),data:z.unknown().optional(),error:z.string().optional()}).strict();
export const PptWorkflowExchange=z.object({input:PptWorkflow.optional(),jobId:z.uuid().optional()}).strict()
  .refine(v=>Boolean(v.input)!==Boolean(v.jobId));
export const PptWorkflowProgress=z.object({jobId:z.uuid(),state:z.enum(["running","done"]),result:PptWorkflowResult.optional()}).strict();
