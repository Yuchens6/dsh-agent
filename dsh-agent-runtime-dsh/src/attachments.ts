import { isAbsolute,join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import { DeepSeekFileStore,DeepSeekUploadIndex } from "@deepseek-ai/dsh-llm-deepseek";
export async function withNativeAttachments<T>(root:string,scope:string,work:(services:{store:LocalAttachmentStore;files:DeepSeekFileStore})=>Promise<T>){
  const services=await openNativeAttachments(root,scope);
  try{return await work(services);}finally{await services.dispose();}
}
export async function openNativeAttachments(root:string,scope:string){
  if(!isAbsolute(root) || !/^[a-f0-9]{64}$/.test(scope))throw new Error("Invalid native attachment scope");
  const ctx=new Context(),home=join(root,scope);
  try{
    await ctx.plugin(LocalAttachmentStore,{dshHome:home});
    return {store:ctx.attachments as LocalAttachmentStore,files:new DeepSeekFileStore({index:new DeepSeekUploadIndex(join(home,"llm-deepseek","files-v3.json"))}),dispose:()=>ctx.fiber.dispose()};
  }catch(error){await ctx.fiber.dispose();throw error;}
}
