import { z } from "zod";

const label = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}._-]+$/u);
const text = z.string().trim().min(1).max(500).refine(v => v.isWellFormed() && !v.includes("\0"));
const version = z.number().int().positive();
const ref = { id: z.uuid(), version };
export const MemoryPolicy = z.object({
  enabled: z.boolean(),
  mode: z.enum(["automatic","guided","strict","explicit"]).default("guided"),
  scope: z.literal("user").default("user"),
  instructions: z.string().trim().max(2000).default(""),
  categories: z.array(z.object({
    name: label, description: z.string().trim().max(200).default(""),
    priority: z.number().int().min(1).max(10).default(5),
  }).strict()).max(20).default([]),
  exclude: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  autoRecall: z.boolean().default(true), autoRemember: z.boolean().default(true),
  rememberCorrections: z.boolean().default(true), rememberNegativePreferences: z.boolean().default(true),
  requireApproval: z.boolean().default(false),
  expirationDays: z.number().int().min(1).max(3650).nullable().default(null),
}).strict().refine(p => (!p.enabled || p.mode !== "strict" || p.categories.length > 0) &&
  new Set(p.categories.map(c => c.name.toLowerCase())).size === p.categories.length, "Invalid memory categories");
export type MemoryPolicy = z.infer<typeof MemoryPolicy>;

export const MemoryEntry = z.object({
  ...ref, category: label, key: label, content: text, priority: z.number().int().min(1).max(10),
  state: z.enum(["active","pending","removal"]), updatedAt: z.iso.datetime(), expiresAt: z.iso.datetime().nullable(),
}).strict();
export type MemoryEntry = z.infer<typeof MemoryEntry>;
export const MemoryPage = z.object({
  enabled: z.boolean(), requireApproval: z.boolean(),
  items: z.array(MemoryEntry).max(50), next: z.uuid().nullable(),
}).strict();
export const MemoryManage = z.discriminatedUnion("action", [
  z.object({ action: z.literal("settings"), enabled: z.boolean(), requireApproval: z.boolean() }).strict(),
  z.object({ action: z.literal("add"), category: label, key: label, content: text }).strict(),
  z.object({ action: z.literal("edit"), ...ref, content: text }).strict(),
  z.object({ action: z.literal("approve"), ...ref }).strict(),
  z.object({ action: z.literal("delete"), ...ref }).strict(),
]);
export type MemoryManage = z.infer<typeof MemoryManage>;
export const MemoryList = z.object({ after: z.uuid().optional() }).strict();

const fact = { content: text.describe("One durable fact about this user"),
  evidence: text.describe("Exact supporting quote from the current user message only"),
  negative: z.boolean().default(false) };
export const memoryTools = {
  search: z.object({ query: text }).strict(),
  list: z.object({}).strict(),
  save: z.object({ category: label, key: label, ...fact }).strict(),
  update: z.object({ ...ref, ...fact }).strict(),
  delete: z.object({ ...ref }).strict(),
};
export const MemoryOperation = z.discriminatedUnion("action", [
  memoryTools.search.extend({action:z.literal("search")}),
  memoryTools.list.extend({action:z.literal("list")}),
  memoryTools.save.extend({action:z.literal("save")}),
  memoryTools.update.extend({action:z.literal("update")}),
  memoryTools.delete.extend({action:z.literal("delete")}),
  z.object({action:z.literal("recall")}).strict(),
]);
export type MemoryOperation = z.infer<typeof MemoryOperation>;
export const MemoryResult = z.object({
  status: z.enum(["ok","disabled","denied","pending","conflict","unavailable"]),
  items: z.array(MemoryEntry).max(12).default([]),
}).strict();
export type MemoryResult = z.infer<typeof MemoryResult>;
