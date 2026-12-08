import { Context } from "@deepseek-ai/cordis";
import { FileSystem, FsError, FsTargetKey, FsVersion, type FsTarget, type FsInfo } from "@deepseek-ai/dsh-fs";
import type { AttachmentStore, FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { type ExecutionInput } from "@dsh-agent/contracts";
import { attachmentMessages } from "./context.js";

export const attachmentPath=(id:string,name:string)=>`/attachments/${id}/${name}`;
type FileEntry={path:string;ref:FileAttachmentRef};
/** A virtual read-only filesystem containing exactly the current conversation's frozen attachments. */
export class AttachmentFileSystem extends FileSystem {
  private entries=new Map<string,FileEntry>();
  private hostPaths=new Map<string,string>();
  constructor(ctx:Context,private config:{input:ExecutionInput;store?:AttachmentStore}) {
    super(ctx);
    for(const message of attachmentMessages(config.input))for(const a of message.attachments??[])if(a.file){
      if(!config.store)throw new Error("Native document storage is unavailable");
      const path=attachmentPath(a.id,a.file.name),ref=a.file as FileAttachmentRef;
      this.entries.set(path,{path,ref});
      const host=config.store.fileHostPath(ref);if(host)this.hostPaths.set(host,path);
    }
  }
  override get sandboxMode(){return "read-only" as const;}
  override processPathFromHostPath(host:string){return this.hostPaths.get(host);}
  async resolve(path:string,opts?:{cwd?:string;signal?:AbortSignal}):Promise<FsTarget>{
    opts?.signal?.throwIfAborted();
    const absolute=path.startsWith("/")?path:"/"+path;
    if(absolute!=="/" && !this.entries.has(absolute))throw new FsError("Attachment not authorized for this conversation","FS_NOT_FOUND");
    return {targetKey:FsTargetKey(absolute),displayPath:absolute};
  }
  processPath(target:FsTarget){this.check(target);return target.displayPath;}
  fileUrl(target:FsTarget){this.check(target);return "attachment:"+target.displayPath;}
  contains(parent:FsTarget,child:FsTarget){this.check(parent);this.check(child);return parent.targetKey==="/" || parent.targetKey===child.targetKey;}
  private check(target:FsTarget){
    if(target.targetKey!==target.displayPath || target.targetKey!=="/"&&!this.entries.has(target.targetKey))throw new FsError("Attachment not authorized","FS_NOT_FOUND");
  }
  async stat(target:FsTarget,signal?:AbortSignal):Promise<FsInfo>{
    signal?.throwIfAborted();this.check(target);
    const entry=this.entries.get(target.targetKey);
    return entry?{type:"file",version:FsVersion(entry.ref.attachmentId),size:entry.ref.bytes}:{type:"directory",version:FsVersion("attachments-root")};
  }
  async lstat(path:string,opts?:{cwd?:string;signal?:AbortSignal}){return this.stat(await this.resolve(path,opts),opts?.signal);}
  async readBytes(target:FsTarget,signal:AbortSignal|undefined,maxBytes:number){
    signal?.throwIfAborted();this.check(target);const entry=this.entries.get(target.targetKey);
    if(!entry)throw new FsError("Expected an attachment file","FS_NOT_REGULAR_FILE");
    if(entry.ref.bytes>maxBytes)throw new FsError("Attachment exceeds read limit","FS_TOO_LARGE");
    let size=0;const chunks:Uint8Array[]=[];
    for await(const chunk of this.config.store!.readFileStream(entry.ref,signal)){
      signal?.throwIfAborted();size+=chunk.length;
      if(size>Math.min(maxBytes,entry.ref.bytes))throw new FsError("Invalid attachment size","FS_TOO_LARGE");
      chunks.push(chunk);
    }
    if(size!==entry.ref.bytes)throw new Error("Attachment integrity failure");
    return Buffer.concat(chunks);
  }
  async readText(target:FsTarget,signal?:AbortSignal){
    const text=new TextDecoder("utf-8",{fatal:true}).decode(await this.readBytes(target,signal,Number.MAX_SAFE_INTEGER));
    if(text.includes("\0"))throw new Error("Binary content is not UTF-8 text");return text;
  }
  async streamText(target:FsTarget,signal?:AbortSignal){const text=await this.readText(target,signal);return (async function*(){yield text;})();}
  async readByteRange():Promise<never>{throw new Error("Byte ranges are not exposed by the attachment filesystem");}
  async listDir():Promise<never>{throw new Error("Use the supplied attachment handles");}
  async writeText():Promise<never>{throw new Error("Attachments are read-only");}
  async editText():Promise<never>{throw new Error("Attachments are read-only");}
  async patchText():Promise<never>{throw new Error("Attachments are read-only");}
  async deleteFile():Promise<never>{throw new Error("Attachments are read-only");}
  async moveFile():Promise<never>{throw new Error("Attachments are read-only");}
}
