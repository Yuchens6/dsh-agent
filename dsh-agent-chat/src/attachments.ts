import { createHash,randomUUID } from "node:crypto";
import { isAbsolute,join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import { admitEncodedFile,admitEncodedImages,isImageAdmissionError,type ImageAttachmentRef,type FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { AttachmentUpload,DocumentTypes,UploadedAttachment,type Principal } from "@dsh-agent/contracts";
import type { Database,Sql } from "./database.js";
import { ChatError } from "./errors.js";
import { AttachmentSpace,isStorageFull } from "./attachment-space.js";
import { AttachmentRetentionEnv } from "./attachment-retention.js";
import { purgeAttachmentObject,purgeImageCache } from "./attachment-purge.js";
export const attachmentScope=(actor:Principal)=>createHash("sha256").update(JSON.stringify([actor.tenantId,actor.uid])).digest("hex");
export const attachmentRecord=(row:Record<string,unknown>)=>UploadedAttachment.parse({...(row.file
  ?{id:row.id,file:row.file,mediaType:row.media_type}:{id:row.id,image:row.image}),
  expiresAt:row.expires_at?new Date(row.expires_at as string).toISOString():null});
export const attachmentOwnerLock=(tx:Sql,actor:Principal)=>tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",[actor.tenantId,actor.uid]);
export async function resolveAttachments(tx:Sql,actor:Principal,ids:readonly string[]=[]){
  await attachmentOwnerLock(tx,actor);
  const rows=(await tx.query("SELECT id,image,file,media_type,expires_at,purged_at,(expires_at<=clock_timestamp()) AS expired FROM chat.attachments WHERE tenant_id=$1 AND owner_uid=$2 AND id=ANY($3::uuid[]) AND (image IS NOT NULL OR file IS NOT NULL)",[actor.tenantId,actor.uid,ids])).rows;
  if(rows.length!==ids.length)throw new ChatError(404,"NOT_FOUND");
  if(rows.some(row=>row.expired || row.purged_at))throw new ChatError(410,"ATTACHMENT_EXPIRED");
  const found=new Map(rows.map(row=>[String(row.id),attachmentRecord(row)]));
  if(found.size!==ids.length)throw new ChatError(404,"NOT_FOUND");
  return ids.map(id=>found.get(id)!);
}
export class NativeAttachments {
  private inFlight=0;
  private space:AttachmentSpace;
  private retention:ReturnType<typeof AttachmentRetentionEnv.parse>;
  constructor(private db:Database,private root:string,space?:AttachmentSpace,retention:unknown={}){if(!isAbsolute(root))throw new Error("Absolute DSH_ATTACHMENT_ROOT required");this.space=space??new AttachmentSpace(root);this.retention=AttachmentRetentionEnv.parse(retention);}
  config(){return {enabled:true,maxFileBytes:4*1024*1024,maxDocumentBytes:null,maxPerMessage:4,retentionSeconds:this.retention.DSH_ATTACHMENT_TTL_SECONDS,
    documentExtensions:Object.keys(DocumentTypes),mediaTypes:["image/png","image/jpeg","image/webp","image/gif",...Object.values(DocumentTypes)]};}
  private async store<T>(actor:Principal,work:(store:LocalAttachmentStore)=>Promise<T>){
    const ctx=new Context();
    try{await ctx.plugin(LocalAttachmentStore,{dshHome:join(this.root,attachmentScope(actor)),maxImageBytes:4*1024*1024});return await work(ctx.attachments as LocalAttachmentStore);}
    finally{await ctx.fiber.dispose();}
  }
  async upload(actor:Principal,input:unknown,key:string){
    const data=AttachmentUpload.parse(input),digest=createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const imageType=["image/png","image/jpeg","image/webp","image/gif"].includes(data.mediaType);
    const extension=data.name.split(".").at(-1)!.toLowerCase();
    if(!imageType && !Object.hasOwn(DocumentTypes,extension))throw new ChatError(400,"INVALID_REQUEST");
    const bytes=Buffer.from(data.data,"base64"),maximum=imageType?4*1024*1024:Infinity;
    if(!bytes.length || bytes.length>maximum || bytes.toString("base64")!==data.data)throw new ChatError(400,"INVALID_REQUEST");
    const reservation=imageType?maximum:bytes.length;
    if(this.inFlight>=2)throw new ChatError(429,"QUOTA_EXCEEDED");this.inFlight++;
    let reserved:string|undefined;
    let releaseSpace:(()=>void)|undefined;
    try{
      const prior=await this.db.transaction(async tx=>{
        await attachmentOwnerLock(tx,actor);
        const row=(await tx.query("SELECT *,(expires_at<=clock_timestamp()) AS expired FROM chat.attachments WHERE tenant_id=$1 AND owner_uid=$2 AND idempotency_key=$3",[actor.tenantId,actor.uid,key])).rows[0];
        if(row){if(row.request_hash!==digest)throw new ChatError(409,"IDEMPOTENCY_CONFLICT");if(row.expired || row.purged_at)throw new ChatError(410,"ATTACHMENT_EXPIRED");if(!row.image && !row.file)throw new ChatError(503,"DEPENDENCY_UNAVAILABLE");return attachmentRecord(row);}
        reserved=randomUUID();await tx.query("INSERT INTO chat.attachments(id,tenant_id,owner_uid,idempotency_key,request_hash,reserved_bytes) VALUES($1,$2,$3,$4,$5,$6)",[reserved,actor.tenantId,actor.uid,key,digest,reservation]);return null;
      });
      if(prior)return prior;
      releaseSpace=await this.space.reserve(reservation);
      const parsed=await this.store(actor,async store=>imageType
        ?UploadedAttachment.parse({id:reserved,image:(await admitEncodedImages(store,[{...data,mediaType:data.mediaType as ImageAttachmentRef["mediaType"]}]))[0]})
        :UploadedAttachment.parse({id:reserved,file:await admitEncodedFile(store,{name:data.name,data:data.data}),mediaType:DocumentTypes[extension as keyof typeof DocumentTypes]}));
      const saved=(await this.db.query("UPDATE chat.attachments SET image=$2,file=$3,media_type=$4,reserved_bytes=$5,expires_at=CASE WHEN $6::integer=0 THEN NULL ELSE clock_timestamp()+$6*interval '1 second' END WHERE id=$1 RETURNING *",
        [reserved,parsed.image?JSON.stringify(parsed.image):null,parsed.file?JSON.stringify(parsed.file):null,parsed.mediaType??null,(parsed.image??parsed.file)!.bytes,this.retention.DSH_ATTACHMENT_TTL_SECONDS])).rows[0]!;
      reserved=undefined;return attachmentRecord(saved);
    }catch(error){
      if(reserved)await this.db.query("DELETE FROM chat.attachments WHERE id=$1 AND image IS NULL AND file IS NULL",[reserved]);
      if(error instanceof ChatError)throw error;
      if(isStorageFull(error))throw new ChatError(507,"STORAGE_FULL");
      if(isImageAdmissionError(error))throw new ChatError(400,"INVALID_REQUEST");
      throw new ChatError(503,"DEPENDENCY_UNAVAILABLE");
    }finally{releaseSpace?.();this.inFlight--;}
  }
  async download(actor:Principal,id:string){
    return this.db.transaction(async tx=>{
    const attachment=(await resolveAttachments(tx,actor,[id]))[0]!;
    const bytes=await this.store(actor,async store=>{
      if(attachment.image)return Buffer.from((await store.readImage(attachment.image as ImageAttachmentRef)).data);
      const chunks:Uint8Array[]=[];let size=0;
      for await(const chunk of store.readFileStream(attachment.file as FileAttachmentRef)){
        size+=chunk.byteLength;if(size>attachment.file!.bytes)throw new Error("Invalid stored file size");chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    });
    return {...attachment,dataBase64:bytes.toString("base64")};
    });
  }
  async cleanupExpired(){
    const grace=this.retention.DSH_ATTACHMENT_CLEANUP_GRACE_SECONDS;
    const candidates=(await this.db.query("SELECT a.id,a.tenant_id,a.owner_uid FROM chat.attachments a WHERE a.expires_at<=clock_timestamp()-$1*interval '1 second' AND a.purged_at IS NULL AND (a.file IS NOT NULL OR a.image IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM chat.attachments pending WHERE pending.tenant_id=a.tenant_id AND pending.owner_uid=a.owner_uid AND pending.file IS NULL AND pending.image IS NULL) ORDER BY a.expires_at,a.id LIMIT 100",[grace])).rows;
    let cleaned=0,failures=0;
    for(const candidate of candidates){
      try{await this.db.transaction(async tx=>{
        const actor={tenantId:String(candidate.tenant_id),uid:String(candidate.owner_uid),roles:[]};
        await attachmentOwnerLock(tx,actor);
        const row=(await tx.query("SELECT * FROM chat.attachments WHERE id=$1 AND expires_at<=clock_timestamp()-$2*interval '1 second' AND purged_at IS NULL",[candidate.id,grace])).rows[0];
        if(!row)return;
        // A pending upload may publish the same digest before its DB metadata exists.
        if((await tx.query("SELECT 1 FROM chat.attachments WHERE tenant_id=$1 AND owner_uid=$2 AND file IS NULL AND image IS NULL LIMIT 1",[actor.tenantId,actor.uid])).rows.length)return;
        const ref=attachmentRecord(row),native=ref.file??ref.image!;
        const peers=(await tx.query("SELECT file,image FROM chat.attachments WHERE tenant_id=$1 AND owner_uid=$2 AND id<>$3 AND purged_at IS NULL AND COALESCE(file->>'attachmentId',image->>'attachmentId')=$4",[actor.tenantId,actor.uid,row.id,native.attachmentId])).rows;
        await this.store(actor,store=>purgeAttachmentObject(this.root,attachmentScope(actor),store,ref,peers));
        await tx.query("UPDATE chat.attachments SET purged_at=clock_timestamp(),reserved_bytes=0 WHERE id=$1",[row.id]);
        if(ref.image && !(await tx.query("SELECT 1 FROM chat.attachments WHERE tenant_id=$1 AND owner_uid=$2 AND image IS NOT NULL AND purged_at IS NULL LIMIT 1",[actor.tenantId,actor.uid])).rows.length)await purgeImageCache(this.root,attachmentScope(actor));
        cleaned++;
      });}catch{failures++;}
    }
    if(failures)throw new Error(`Attachment cleanup incomplete: ${failures} failed; retry retained`);
    return cleaned;
  }
}
