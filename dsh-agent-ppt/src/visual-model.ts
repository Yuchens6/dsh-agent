import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export type VisualModel = { model:string; endpoint:string; apiKey:string };
export const defaultMultimodalFile=fileURLToPath(new URL("../../.env.multimodal",import.meta.url));
export async function loadVisualModel(path=defaultMultimodalFile,required=false):Promise<VisualModel|undefined>{
  let source:string;
  try { source=await readFile(path,"utf8"); }
  catch(error){if(!required && (error as NodeJS.ErrnoException).code==="ENOENT")return;throw new Error("PPTAgent multimodal configuration file unavailable");}
  // Do not include parsed values or Zod errors in diagnostics: they may contain a key.
  const parsed=z.object({MULTIMODAL_PROVIDER:z.literal("deepseek-official"),
    MULTIMODAL_API_FORMAT:z.enum(["deepseek-messages","openai-chat-completions"]),
    MULTIMODAL_BASE_URL:z.string(),MULTIMODAL_MODEL:z.string().trim().min(1).max(200),
    MULTIMODAL_API_KEY:z.string().trim().min(1),MULTIMODAL_INPUT_MODALITIES:z.string()}).safeParse(parseEnv(source));
  if(!parsed.success)throw new Error("Invalid PPTAgent multimodal configuration; check provider, protocol, model, key and image capability");
  const data=parsed.data;
  const allowed=data.MULTIMODAL_API_FORMAT==="deepseek-messages"
    ?["https://api.deepseek.com/anthropic","https://api.deepseek.com/anthropic/v1"]
    :["https://api.deepseek.com","https://api.deepseek.com/v1"];
  if(!allowed.includes(data.MULTIMODAL_BASE_URL.replace(/\/+$/,"")) || !data.MULTIMODAL_INPUT_MODALITIES.split(",").map(s=>s.trim()).includes("image"))
    throw new Error("PPTAgent visual model requires the official DeepSeek endpoint and image input");
  // The pinned PPTAgent visual.review_images uses Chat Completions, not Messages.
  return {model:data.MULTIMODAL_MODEL,apiKey:data.MULTIMODAL_API_KEY,endpoint:"https://api.deepseek.com/chat/completions"};
}

const bodySchema=z.object({model:z.string(),temperature:z.literal(0),messages:z.tuple([
  z.object({role:z.literal("system"),content:z.string().min(1).max(16000)}).strict(),
  z.object({role:z.literal("user"),content:z.array(z.union([
    z.object({type:z.literal("text"),text:z.string().max(16000)}).strict(),
    z.object({type:z.literal("image_url"),image_url:z.object({url:z.string().max(12*1024*1024).regex(/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/)}).strict()}).strict()
  ])).min(2).max(2)}).strict()
])}).strict();
export type VisualRequest = (body:unknown,signal:AbortSignal)=>Promise<unknown>;
export function visualRequest(config:VisualModel,request:typeof fetch=fetch):VisualRequest{
  return async(raw,signal)=>{
    const parsed=bodySchema.safeParse(raw);
    if(!parsed.success || !parsed.data.messages[1].content.some(c=>c.type==="image_url"))throw new Error("Invalid PPTAgent visual request");
    try{
      const response=await request(config.endpoint,{method:"POST",redirect:"error",signal,
        headers:{"content-type":"application/json",authorization:"Bearer "+config.apiKey},
        body:JSON.stringify({...parsed.data,model:config.model})});
      if(!response.ok){await response.body?.cancel();throw new Error("Provider rejected visual request");}
      if(!response.body)throw new Error("Missing visual response");
      const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
      try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>1024*1024)throw new Error("Visual response too large");chunks.push(part.value);}}
      finally{await reader.cancel();}
      const payload=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const content=payload?.choices?.[0]?.message?.content;
      if(typeof content!=="string" && !Array.isArray(content))throw new Error("Missing visual content");
      // Strip all provider metadata; PPTAgent's own parser validates verdicts/issues.
      return {choices:[{message:{content}}]};
    }catch{throw new Error(signal.aborted?"PPTAgent visual request canceled":"PPTAgent visual request failed");}
  };
}
