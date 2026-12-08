import { observedFetch as fetch } from "@dsh-agent/observability";
import { z } from "zod";

// Official /models metadata, verified 2026-10-17. No credentials or user content are cached here.
export const ModelCatalog = z.array(z.object({ id: z.string().min(1), name: z.string().optional(),
  contextWindow: z.number().int().positive(), maxTokens: z.number().int().positive(),
  inputModalities: z.array(z.enum(["text","image"])).min(1).optional() }).strict()).min(1).max(100);
export type ModelCatalog = z.infer<typeof ModelCatalog>;
export const verifiedV4Catalog: ModelCatalog = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro"].map(id =>
  ({ id, contextWindow: 1_048_576, maxTokens: 393_216,
    // DSH 0.1.1-rc.2 native catalog explicitly marks only this route as vision capable.
    ...(id === "deepseek-v4-flash-vision-exp" ? {inputModalities:["text","image"] as Array<"text"|"image">} : {}) }));
export async function discoverModelCatalog(apiKey: string, baseUrl: string): Promise<ModelCatalog> {
  const base = new URL(baseUrl);
  if (base.pathname === "/v1") base.pathname = "/v1/";
  if (base.origin !== "https://api.deepseek.com" || base.username || base.password || base.search || base.hash || !["/", "/v1/"].includes(base.pathname))
    throw new Error("Official model discovery requires the DeepSeek origin");
  const response = await fetch(new URL("models", base), { redirect: "error", signal: AbortSignal.timeout(15000), headers: { authorization: "Bearer " + apiKey } });
  if (!response.ok) { await response.body?.cancel(); throw new Error("Model discovery failed: HTTP " + response.status); }
  const reader = response.body!.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
    if (size > 256 * 1024) throw new Error("Model metadata too large"); chunks.push(part.value); } }
  finally { await reader.cancel(); }
  const source = z.object({ data: z.array(z.object({ id: z.string(), name: z.string().optional(), context_window: z.number().int().positive(),
    max_output_tokens: z.number().int().positive(), input_modalities:z.array(z.enum(["text","image"])).min(1).optional() })) }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const models:ModelCatalog = source.data.map(m => ({ id: m.id, ...(m.name ? { name: m.name } : {}), contextWindow: m.context_window, maxTokens: m.max_output_tokens,
    ...(m.input_modalities?{inputModalities:m.input_modalities}:m.id==="deepseek-v4-flash-vision-exp"?{inputModalities:["text","image"]}:{}) }));
  const flash = models.find(m => m.id === "deepseek-flash");
  if (flash) for (const id of ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) if (!models.some(m => m.id === id)) models.push({ ...flash, id,
    ...(id==="deepseek-v4-flash-vision-exp"?{inputModalities:["text","image"]}:{}) });
  return ModelCatalog.parse(models);
}
