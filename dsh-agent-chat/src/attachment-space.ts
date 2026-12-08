import { mkdir, statfs } from "node:fs/promises";
import { ChatError } from "./errors.js";

/** Checks the attachment volume, not an artificial per-user storage quota. */
export async function availableAttachmentBytes(root:string):Promise<bigint>{
  await mkdir(root,{recursive:true});
  const stats=await statfs(root,{bigint:true});
  return stats.bavail*stats.bsize;
}

export class AttachmentSpace {
  private pending=0n;
  constructor(private root:string,private available=availableAttachmentBytes){}
  async reserve(bytes:number):Promise<()=>void>{
    const free=await this.available(this.root);
    // Allow filesystem blocks, DSH metadata and staging directory entries.
    const required=BigInt(bytes)+64n*1024n;
    // No await between this comparison and reservation: concurrent local uploads
    // cannot both claim the same observed free space.
    if(free-this.pending<required)throw new ChatError(507,"STORAGE_FULL");
    this.pending+=required;
    let released=false;
    return ()=>{if(!released){released=true;this.pending-=required;}};
  }
}

export function isStorageFull(error:unknown):boolean{
  const seen=new Set<unknown>();
  while(error && typeof error==="object" && !seen.has(error)){
    seen.add(error);
    const e=error as {code?:unknown;cause?:unknown};
    if(e.code==="ENOSPC" || e.code==="EDQUOT")return true;
    error=e.cause;
  }
  return false;
}
