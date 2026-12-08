import { lstat,rm,readdir } from "node:fs/promises";
import { resolve,relative,join,isAbsolute,sep } from "node:path";
import type LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import type { UploadedAttachment } from "@dsh-agent/contracts";

// DSH 0.2.2-rc.2 layout adapter. Only remove exact managed files; never walk/delete
// a user directory recursively. Reject symlinks/junctions in every path component.
async function managedPath(root:string,target:string){
  const base=resolve(root),full=resolve(target),rel=relative(base,full);
  if(!rel || rel.startsWith("..") || isAbsolute(rel))throw new Error("Invalid attachment cleanup path");
  let part=base;
  for(const component of ["",...rel.split(sep)]){
    part=join(part,component);
    try{if((await lstat(part)).isSymbolicLink())throw new Error("Attachment cleanup refuses symbolic links");}
    catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw error;}
  }
  return full;
}
async function removeManaged(root:string,target:string){
  const full=await managedPath(root,target);if(full)await rm(full,{force:true});
}
export async function purgeImageCache(root:string,scope:string){
  if(!/^[a-f0-9]{64}$/.test(scope))throw new Error("Invalid attachment cleanup scope");
  const path=await managedPath(root,join(root,scope,"cache","attachments","request-images"));if(!path)return;
  for(const prefix of await readdir(path)){
    if(!/^[a-f0-9]{2}$/.test(prefix))continue;
    const directory=await managedPath(root,join(path,prefix));if(!directory)continue;
    for(const name of await readdir(directory))if(/^[a-f0-9]{64}$/.test(name)&&name.startsWith(prefix))await removeManaged(root,join(directory,name));
  }
}
export async function purgeAttachmentObject(root:string,scope:string,store:LocalAttachmentStore,attachment:ReturnType<typeof UploadedAttachment.parse>,peers:Record<string,unknown>[]){
  if(!/^[a-f0-9]{64}$/.test(scope))throw new Error("Invalid attachment cleanup scope");
  if(attachment.file){
    const ref=attachment.file;
    const files=peers.filter(p=>p.file).map(p=>p.file as {name:string});
    if(!files.some(f=>f.name===ref.name))await removeManaged(root,store.fileHostPath(ref as Parameters<LocalAttachmentStore["fileHostPath"]>[0]));
    if(!files.length){
      const hash=ref.attachmentId.slice(7);
      await removeManaged(root,join(root,scope,"attachments","v1","file-objects",hash.slice(0,2),hash));
    }
  }else if(!peers.some(p=>p.image))await removeManaged(root,store.imageHostPath(attachment.image! as Parameters<LocalAttachmentStore["imageHostPath"]>[0]));
}
