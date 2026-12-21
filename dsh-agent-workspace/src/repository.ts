import { Readable } from "node:stream";
import { v7 as uuid } from "uuid";
import { WorkspacePath, WriteTextFile, FileMetadata as FileMetadataSchema, PPTX_MEDIA_TYPE, HTML_COURSEWARE_MEDIA_TYPE, ARTIFACT_MAX_BYTES, type Principal, type Workspace, type FileMetadata, type WorkspaceAuthorization, type CoursewareBuild } from "@dsh-agent/contracts";
import type { Database, Sql } from "./database.js";
import type { BlobStore } from "./storage.js";
import { WorkspaceError } from "./errors.js";
import { enqueueAudit, publishAuditBatch } from "./audit.js";
import type { WorkspaceAuditRecord } from "@dsh-agent/contracts";
import { changeView, diffView, recordChange, TEXT_MEDIA_TYPE, type ChangeOrigin } from "./changes.js";
import { enqueueSummary } from "./summaries.js";
const CHANGE_COLUMNS = "id,workspace_id,path,source,run_id,attempt,kind,created_at,before_version,after_version,before_bytes,after_bytes,before_media_type,after_media_type,diff_status";
const iso = (v: unknown) => new Date(v as string).toISOString();
const metadata = (r: Record<string, unknown>): FileMetadata => ({
  path: String(r.path), version: String(r.blob_id), sizeBytes: Number(r.size_bytes), updatedAt: iso(r.updated_at),
  ...(r.media_type === PPTX_MEDIA_TYPE || r.media_type === "image/png" || r.media_type === HTML_COURSEWARE_MEDIA_TYPE ? {mediaType:r.media_type} : {}),
});
const view = (r: Record<string, unknown>): Workspace => ({
  id: String(r.id), directoryName: String(r.project_id ?? r.owner_uid), usedBytes: Number(r.used_bytes),
  ...(r.project_id ? { projectId: String(r.project_id) } : {}),
  fileCount: Number(r.file_count), createdAt: iso(r.created_at),
});
function path(input: string) {
  const parsed = WorkspacePath.parse(input);
  if (!parsed.isWellFormed() || parsed !== parsed.normalize("NFC")) throw new WorkspaceError(400, "INVALID_REQUEST");
  return parsed;
}
export class WorkspaceRepository {
  constructor(private db: Database, private blobs: BlobStore,
    private limits: { fileBytes?: number | null; workspaceBytes: number; files: number; stagingBytes: number } =
      { fileBytes: null, workspaceBytes: 16 * 1024 * 1024, files: 1024, stagingBytes: 16 * 1024 * 1024 }) {}
  private async own(tx: Sql, actor: Principal, id: string, lock = false) {
    const result = await tx.query("SELECT * FROM workspace.workspaces WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3" +
      (lock ? " FOR UPDATE" : ""), [id, actor.tenantId, actor.uid]);
    if (!result.rows[0]) throw new WorkspaceError(404, "NOT_FOUND");
    return result.rows[0];
  }
  async ensure(actor: Principal, projectId?: string) {
    return this.db.transaction(async tx => {
      const inserted = await tx.query("INSERT INTO workspace.workspaces(id,tenant_id,owner_uid,project_id) VALUES($1,$2,$3,$4) " +
        "ON CONFLICT DO NOTHING RETURNING id", [uuid(), actor.tenantId, actor.uid, projectId ?? null]);
      const result = await tx.query("SELECT * FROM workspace.workspaces WHERE tenant_id=$1 AND owner_uid=$2 AND project_id IS NOT DISTINCT FROM $3::uuid", [actor.tenantId, actor.uid, projectId ?? null]);
      if (inserted.rows[0]) await this.audit(tx, actor, String(inserted.rows[0].id), "workspace.created");
      return view(result.rows[0]!);
    });
  }
  async get(actor: Principal, id: string) { return view(await this.own(this.db, actor, id)); }
  async sessionFiles(actor:Principal,id:string,sessionId:string,query:{after?:string;limit:number}) {
    await this.own(this.db,actor,id);
    const rows=(await this.db.query(
      "SELECT s.*,f.blob_id,f.size_bytes,f.media_type,f.updated_at AS file_updated_at,q.state AS summary_state,q.summary,q.partial FROM workspace.session_files s "+
      "LEFT JOIN workspace.files f ON f.workspace_id=s.workspace_id AND f.path=s.path "+
      "LEFT JOIN workspace.file_summaries q ON q.workspace_id=f.workspace_id AND q.path=f.path AND q.version=f.blob_id "+
      "WHERE s.workspace_id=$1 AND s.session_id=$2 AND ($3::text IS NULL OR s.path>$3 COLLATE \"C\") ORDER BY s.path LIMIT $4",
      [id,sessionId,query.after??null,query.limit+1])).rows;
    return {sessionId,workspaceId:id,items:rows.slice(0,query.limit).map(row=>({path:String(row.path),lastVersion:String(row.last_version),
      lastRunId:String(row.last_run_id),updatedAt:iso(row.updated_at),state:!row.blob_id?"deleted":row.blob_id===row.last_version?"current":"changed",
      current:row.blob_id?metadata({...row,updated_at:row.file_updated_at}):null,
      summary:row.blob_id?{state:String(row.summary_state??"pending"),text:row.summary_state==='ready'?String(row.summary):null,partial:row.partial===true}:null})),
      nextCursor:rows.length>query.limit?String(rows[query.limit-1]!.path):null};
  }
  async changes(actor:Principal,id:string,query:{runId?:string;after?:string;limit:number}) {
    await this.own(this.db,actor,id);
    const rows=(await this.db.query("SELECT "+CHANGE_COLUMNS+
      " FROM workspace.file_changes WHERE workspace_id=$1 AND ($2::uuid IS NULL OR run_id=$2) AND ($3::uuid IS NULL OR id<$3) ORDER BY id DESC LIMIT $4",
      [id,query.runId??null,query.after??null,query.limit+1])).rows;
    return {items:rows.slice(0,query.limit).map(changeView),nextCursor:rows.length>query.limit?String(rows[query.limit-1]!.id):null};
  }
  async diff(actor:Principal,id:string,changeId:string) {
    await this.own(this.db,actor,id);
    // JSON strings preserve leading BOM even with drivers that strip it from raw text fields (e.g. PGlite).
    const row=(await this.db.query("SELECT "+CHANGE_COLUMNS+",to_json(before_text) AS before_text,to_json(after_text) AS after_text FROM workspace.file_changes WHERE workspace_id=$1 AND id=$2",[id,changeId])).rows[0];
    if(!row)throw new WorkspaceError(404,"NOT_FOUND");
    return diffView(row);
  }
  private async changeBefore(tx:Sql,workspaceId:string,row:Record<string,unknown>|undefined) {
    if(!row)return null;
    const result={version:String(row.blob_id),bytes:Number(row.size_bytes),mediaType:String(row.media_type??TEXT_MEDIA_TYPE),content:null as string|null};
    if(result.mediaType===TEXT_MEDIA_TYPE){
      const blob=(await tx.query("SELECT object_key FROM workspace.blobs WHERE workspace_id=$1 AND id=$2",[workspaceId,result.version])).rows[0];
      try {
        if(!blob)throw new Error("Missing snapshot blob");
        const bytes=await this.blobs.get(String(blob.object_key),result.bytes);
        if(bytes.length!==result.bytes)throw new Error("Incomplete snapshot");
        result.content=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
      }catch{throw new WorkspaceError(503,"DEPENDENCY_UNAVAILABLE");}
    }
    return result;
  }
  async list(actor: Principal, id: string, query: { prefix?: string; after?: string; limit: number }, authorize?: () => Promise<void>) {
    await this.own(this.db, actor, id);
    const prefix = query.prefix ? path(query.prefix) + "/" : "";
    const after = query.after ? path(query.after) : null;
    const result = await this.db.query("/* dsh-cache:workspace.files;scope:1 */ SELECT * FROM workspace.files WHERE workspace_id=$1 " +
      "AND path >= $2 COLLATE \"C\" AND ($5::text IS NULL OR path < $5 COLLATE \"C\") " +
      "AND ($3::text IS NULL OR path > $3 COLLATE \"C\") ORDER BY path LIMIT $4",
      // prefix always ends in '/' (U+002F); '0' (U+0030) is its exclusive upper bound.
      [id, prefix, after, query.limit + 1, prefix ? prefix.slice(0, -1) + "0" : null]);
    await authorize?.();
    return { items: result.rows.slice(0, query.limit).map(metadata),
      nextCursor: result.rows.length > query.limit ? String(result.rows[query.limit - 1]!.path) : null };
  }
  async read(actor: Principal, id: string, input: string, authorize?: () => Promise<void>) {
    const filename = path(input);
    // 与覆盖/删除/垃圾回收使用同一工作区锁，读对象时不会被并发清理。
    return this.db.transaction(async tx => {
      await this.own(tx, actor, id, true);
      const result = await tx.query("SELECT f.*, b.object_key FROM workspace.files f JOIN workspace.blobs b " +
        "ON b.id=f.blob_id WHERE f.workspace_id=$1 AND f.path=$2", [id, filename]);
      const row = result.rows[0];
      if (!row) throw new WorkspaceError(404, "NOT_FOUND");
      if (row.media_type && row.media_type !== "text/plain; charset=utf-8" && row.media_type !== HTML_COURSEWARE_MEDIA_TYPE) throw new WorkspaceError(400,"INVALID_REQUEST");
      await authorize?.();
      let bytes: Uint8Array;
      try { bytes = await this.blobs.get(String(row.object_key), Number(row.size_bytes)); }
      catch { throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE"); }
      if (bytes.byteLength !== Number(row.size_bytes) || (typeof this.limits.fileBytes === "number" && bytes.byteLength > this.limits.fileBytes)) {
        throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE");
      }
      await authorize?.();
      try { return { ...metadata(row), content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
      catch { throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE"); }
    });
  }
  private async checkWrite(tx: Sql, workspace: Record<string, unknown>, filename: string, expected: string | null, size: number) {
    const id = String(workspace.id);
    const found = await tx.query("SELECT * FROM workspace.files WHERE workspace_id=$1 AND path=$2", [id, filename]);
    const old = found.rows[0];
    if ((old ? String(old.blob_id) : null) !== expected) throw new WorkspaceError(409, "VERSION_CONFLICT");
    // 文件与目录不得重名；目录只是路径前缀，没有符号链接和实体宿主目录。
    const collision = await tx.query("SELECT 1 FROM workspace.files WHERE workspace_id=$1 AND path<>$2 AND " +
      "(left(path,length($2)+1)=$2||'/' OR left($2,length(path)+1)=path||'/') LIMIT 1", [id, filename]);
    if (collision.rows.length) throw new WorkspaceError(409, "VERSION_CONFLICT");
    if (Number(workspace.used_bytes) - Number(old?.size_bytes ?? 0) + size > this.limits.workspaceBytes ||
      Number(workspace.file_count) + (old ? 0 : 1) > this.limits.files) throw new WorkspaceError(429, "QUOTA_EXCEEDED");
    return old;
  }
  async write(actor: Principal, id: string, input: unknown, authorize?: () => Promise<void>, origin?:ChangeOrigin) {
    const data = WriteTextFile.parse(input);
    const filename = path(data.path);
    if (!data.content.isWellFormed() || data.content.includes("\0")) throw new WorkspaceError(400, "INVALID_REQUEST");
    const bytes = Buffer.from(data.content, "utf8");
    if (typeof this.limits.fileBytes === "number" && bytes.length > this.limits.fileBytes) throw new WorkspaceError(400, "INVALID_REQUEST");
    return this.writeBytes(actor,id,filename,data.expectedVersion,bytes,"text/plain; charset=utf-8",authorize,undefined,origin);
  }
  async exportReceipt(actor: Principal, id: string, jobId: string, runScope: string) {
    await this.own(this.db,actor,id);
    const row=(await this.db.query("SELECT metadata,run_scope FROM workspace.presentation_exports WHERE workspace_id=$1 AND job_id=$2",[id,jobId])).rows[0];
    if (row && row.run_scope !== runScope) throw new WorkspaceError(404,"NOT_FOUND");
    return row ? FileMetadataSchema.parse(row.metadata) : undefined;
  }
  async prepareImage(actor: Principal, id: string, filename: string, expected: string | null) {
    await this.db.transaction(async tx => {
      const workspace = await this.own(tx, actor, id, true);
      await this.checkWrite(tx, workspace, path(filename), expected, 1);
    });
  }
  async writeImage(scope: import("@dsh-agent/contracts").WorkspaceAuthorization, filename: string,
    expected: string | null, bytes: Buffer, jobId: string, runScope: string, guard: () => Promise<void>) {
    if (!filename.endsWith(".png") || bytes.length > ARTIFACT_MAX_BYTES) throw new WorkspaceError(400,"INVALID_REQUEST");
    return this.writeBytes(scope.actor, scope.workspaceId, path(filename), expected, bytes, "image/png", guard, {jobId,runScope}, scope);
  }
  async writePresentation(actor: Principal,id:string, filename:string, expectedVersion:string|null,bytes:Buffer,jobId:string,runScope:string,authorize:()=>Promise<void>,origin?:ChangeOrigin) {
    if (!filename.endsWith(".pptx") || bytes.length < 4 || bytes.readUInt32LE(0)!==0x04034b50) throw new WorkspaceError(400,"INVALID_REQUEST");
    return this.writeBytes(actor,id,path(filename),expectedVersion,bytes,PPTX_MEDIA_TYPE,authorize,{jobId,runScope},origin);
  }
  async writeCourseware(actor: Principal, id: string, filename: string, expectedVersion: string | null, bytes: Buffer, jobId: string, runScope: string, authorize: () => Promise<void>, origin?: ChangeOrigin) {
    if (!filename.endsWith(".html") || bytes.length === 0) throw new WorkspaceError(400, "INVALID_REQUEST");
    return this.writeBytes(actor, id, path(filename), expectedVersion, bytes, HTML_COURSEWARE_MEDIA_TYPE, authorize, { jobId, runScope }, origin);
  }
  async cleanupCoursewareFragments(
    scope: WorkspaceAuthorization,
    input: Pick<CoursewareBuild, "slides" | "cleanFragments" | "outputPath">,
    authorize: () => Promise<void>,
  ): Promise<number> {
    if (input.cleanFragments === false || scope.tool !== "courseware.build" || !scope.sessionId) return 0;
    const { actor, workspaceId: id } = scope;
    const protectedPath = path(input.outputPath);
    const uniqueTargets = new Map<string, string>();
    for (const item of input.slides) {
      const normalized = path(item.path);
      if (/^slides\/[^/]+\.html$/.test(normalized) && normalized !== protectedPath && !uniqueTargets.has(normalized)) {
        uniqueTargets.set(normalized, item.version);
      }
    }
    if (uniqueTargets.size === 0) return 0;

    return this.db.transaction(async tx => {
      await this.own(tx, actor, id, true);
      await authorize();
      let cleaned = 0;
      for (const [filename, expectedVersion] of uniqueTargets) {
        // The slide reference only selects a candidate. Follow the exact version
        // chain back to creation, allowing repairs but never adopting an existing file.
        const row = (await tx.query(`
          WITH RECURSIVE writes AS (
            SELECT id, before_version, after_version, kind FROM workspace.file_changes
            WHERE workspace_id=$1 AND path=$2 AND source='agent' AND run_id=$5
              AND attempt=$6 AND after_media_type=$7
          ), lineage AS (
            SELECT w.* FROM writes w WHERE w.after_version=$3 AND w.id=(
              SELECT last_change_id FROM workspace.session_files
              WHERE workspace_id=$1 AND session_id=$4 AND path=$2 AND last_version=$3 AND last_run_id=$5
            )
            UNION
            SELECT w.* FROM writes w JOIN lineage l ON w.after_version=l.before_version
          )
          SELECT * FROM workspace.files WHERE workspace_id=$1 AND path=$2 AND blob_id=$3 AND media_type=$7
            AND EXISTS (SELECT 1 FROM lineage WHERE kind='added' AND before_version IS NULL)
        `, [id, filename, expectedVersion, scope.sessionId, scope.runId, scope.attempt, TEXT_MEDIA_TYPE])).rows[0];
        if (!row || !await this.deleteVersion(tx, actor, id, filename, row, scope)) continue;
        await tx.query("DELETE FROM workspace.file_summaries WHERE workspace_id=$1 AND path=$2 AND version=$3",
          [id, filename, expectedVersion]);
        await tx.query(
          "DELETE FROM workspace.session_files WHERE workspace_id=$1 AND session_id=$2 AND path=$3 AND last_version=$4 AND last_run_id=$5",
          [id, scope.sessionId, filename, expectedVersion, scope.runId],
        );
        cleaned++;
      }
      return cleaned;
    });
  }
  private async artifact(actor: Principal, id: string, filename: string, version: string, requiredType?: "image/png") {
    // Pin an immutable object version at authorization. Never hold a workspace
    // lock or a DB connection while a slow client is reading the object.
    const row = (await this.db.query(
      "SELECT f.*,b.object_key FROM workspace.files f JOIN workspace.workspaces w ON w.id=f.workspace_id " +
      "JOIN workspace.blobs b ON b.id=f.blob_id AND b.workspace_id=w.id " +
      "WHERE w.id=$1 AND w.tenant_id=$2 AND w.owner_uid=$3 AND f.path=$4 AND f.blob_id=$5",
      [id, actor.tenantId, actor.uid, path(filename), version])).rows[0];
    if (!row) throw new WorkspaceError(404, "NOT_FOUND");
    const mediaType = String(row.media_type ?? TEXT_MEDIA_TYPE);
    if (requiredType && mediaType !== requiredType) throw new WorkspaceError(400, "INVALID_REQUEST");
    if (![TEXT_MEDIA_TYPE,PPTX_MEDIA_TYPE,"image/png",HTML_COURSEWARE_MEDIA_TYPE].includes(mediaType) ||
        (mediaType === "image/png" && Number(row.size_bytes) > ARTIFACT_MAX_BYTES)) throw new WorkspaceError(400, "INVALID_REQUEST");
    return { key: String(row.object_key), file: { ...metadata(row), mediaType } };
  }
  private async bytes(key: string, size: number) {
    const data = await this.blobs.get(key, size);
    if (data.byteLength !== size) throw new Error("Object size mismatch");
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  async openDownload(actor: Principal, id: string, filename: string, version: string, signal: AbortSignal) {
    const { key, file } = await this.artifact(actor, id, filename, version);
    try {
      signal.throwIfAborted();
      const body = this.blobs.open
        ? await this.blobs.open(key, file.sizeBytes, signal)
        : Readable.from([await this.bytes(key, file.sizeBytes)]);
      if (signal.aborted) { body.destroy(); signal.throwIfAborted(); }
      return { file, body };
    } catch { throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE"); }
  }
  async download(actor: Principal, id: string, filename: string, version: string, requiredType?: "image/png") {
    const { key, file } = await this.artifact(actor, id, filename, version, requiredType);
    try { return { ...file, dataBase64: (await this.bytes(key, file.sizeBytes)).toString("base64") }; }
    catch { throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE"); }
  }
  private async writeBytes(actor:Principal,id:string,filename:string,expectedVersion:string|null,bytes:Buffer,mediaType:string,authorize?:()=>Promise<void>,receipt?:{jobId:string;runScope:string},origin?:ChangeOrigin) {
    if(receipt){const existing=await this.exportReceipt(actor,id,receipt.jobId,receipt.runScope);if(existing){await authorize?.();return existing;}}
    const version = uuid(), objectKey = id + "/" + version;
    // 持久化上传票据并预留额度。即使进程在对象上传后崩溃，垃圾回收仍可找到对象。
    const existingReceipt = await this.db.transaction(async tx => {
      const workspace = await this.own(tx, actor, id, true);
      if (receipt) {
        const prior = (await tx.query("SELECT metadata,run_scope FROM workspace.presentation_exports WHERE workspace_id=$1 AND job_id=$2", [id,receipt.jobId])).rows[0];
        if (prior) {
          await authorize?.();
          if (prior.run_scope !== receipt.runScope) throw new WorkspaceError(404,"NOT_FOUND");
          return FileMetadataSchema.parse(prior.metadata);
        }
      }
      await this.checkWrite(tx, workspace, filename, expectedVersion, bytes.length);
      const pending = await tx.query("SELECT count(*)::integer AS count FROM workspace.blobs WHERE workspace_id=$1 AND state='staged'", [id]);
      if (Number(pending.rows[0]!.count) >= 16) throw new WorkspaceError(429, "QUOTA_EXCEEDED");
      if (Number(workspace.reserved_bytes) + Math.max(1, bytes.length) > this.limits.stagingBytes) {
        throw new WorkspaceError(429, "QUOTA_EXCEEDED");
      }
      await authorize?.();
      await tx.query("INSERT INTO workspace.blobs(id,workspace_id,object_key,size_bytes,state) VALUES($1,$2,$3,$4,'staged')",
        [version, id, objectKey, bytes.length]);
      await tx.query("UPDATE workspace.workspaces SET reserved_bytes=reserved_bytes+$2 WHERE id=$1", [id, Math.max(1, bytes.length)]);
    });
    if (existingReceipt) return existingReceipt;
    try { await this.blobs.put(objectKey, bytes, mediaType); }
    catch { throw new WorkspaceError(503, "DEPENDENCY_UNAVAILABLE"); }
    return this.db.transaction(async tx => {
      const workspace = await this.own(tx, actor, id, true);
      if(receipt){
        const prior=(await tx.query("SELECT metadata,run_scope FROM workspace.presentation_exports WHERE workspace_id=$1 AND job_id=$2",[id,receipt.jobId])).rows[0];
        if(prior){await authorize?.();if(prior.run_scope!==receipt.runScope)throw new WorkspaceError(404,"NOT_FOUND");return FileMetadataSchema.parse(prior.metadata);}
      }
      const staged = await tx.query("SELECT id FROM workspace.blobs WHERE id=$1 AND state='staged' " +
        "AND created_at > now()-interval '1 hour' FOR UPDATE", [version]);
      if (!staged.rows.length) throw new WorkspaceError(409, "VERSION_CONFLICT");
      const old = await this.checkWrite(tx, workspace, filename, expectedVersion, bytes.length);
      const before = await this.changeBefore(tx,id,old);
      // 在不可变对象上传后、可见文件版本提交前再次授权；失败保留 staged 票据供回收。
      // 授权与本地提交不构成跨服务原子事务；即使随后发生取消，已获最终授权的在途提交仍可能完成。
      await authorize?.();
      await tx.query("UPDATE workspace.blobs SET state='live' WHERE id=$1", [version]);
      if (old) await tx.query("UPDATE workspace.blobs SET state='retired',retired_at=now() WHERE id=$1", [old.blob_id]);
      const result = await tx.query("INSERT INTO workspace.files(workspace_id,path,blob_id,size_bytes,media_type) VALUES($1,$2,$3,$4,$5) " +
        "ON CONFLICT(workspace_id,path) DO UPDATE SET blob_id=$3,size_bytes=$4,media_type=$5,updated_at=now() RETURNING *",
        [id, filename, version, bytes.length,mediaType]);
      await tx.query("UPDATE workspace.workspaces SET used_bytes=used_bytes+$2,file_count=file_count+$3," +
        "reserved_bytes=reserved_bytes-$4 WHERE id=$1",
        [id, bytes.length - Number(old?.size_bytes ?? 0), old ? 0 : 1, Math.max(1, bytes.length)]);
      await this.audit(tx, actor, id, "file.written", { version, sizeBytes: bytes.length, ...(old ? { previousVersion: String(old.blob_id) } : {}) });
      await recordChange(tx,id,filename,before,{version,bytes:bytes.length,mediaType,content:mediaType===TEXT_MEDIA_TYPE?bytes.toString("utf8"):null},origin);
      if(origin || (await tx.query("SELECT 1 FROM workspace.session_files WHERE workspace_id=$1 AND path=$2 LIMIT 1",[id,filename])).rows.length)
        await enqueueSummary(tx,id,filename,version);
      if(receipt)await tx.query("INSERT INTO workspace.presentation_exports(workspace_id,job_id,run_scope,metadata) VALUES($1,$2,$3,$4)",[id,receipt.jobId,receipt.runScope,JSON.stringify(metadata(result.rows[0]!))]);
      return metadata(result.rows[0]!);
    });
  }
  async delete(actor: Principal, id: string, input: string, expectedVersion: string) {
    const filename = path(input);
    await this.db.transaction(async tx => {
      await this.own(tx, actor, id, true);
      const result = await tx.query("SELECT * FROM workspace.files WHERE workspace_id=$1 AND path=$2", [id, filename]);
      const row = result.rows[0];
      if (!row) throw new WorkspaceError(404, "NOT_FOUND");
      if (String(row.blob_id) !== expectedVersion) throw new WorkspaceError(409, "VERSION_CONFLICT");
      if (!await this.deleteVersion(tx, actor, id, filename, row)) throw new WorkspaceError(409, "VERSION_CONFLICT");
    });
    return { deleted: true as const };
  }
  // Caller holds the workspace lock. Only a successful versioned delete retires the blob and changes accounting.
  private async deleteVersion(tx: Sql, actor: Principal, id: string, filename: string, row: Record<string, unknown>, origin?: ChangeOrigin) {
    const before = await this.changeBefore(tx, id, row);
    const deleted = await tx.query("DELETE FROM workspace.files WHERE workspace_id=$1 AND path=$2 AND blob_id=$3 RETURNING blob_id",
      [id, filename, row.blob_id]);
    if (!deleted.rows.length) return false;
    await tx.query("UPDATE workspace.blobs SET state='retired',retired_at=now() WHERE id=$1", [row.blob_id]);
    await tx.query("UPDATE workspace.workspaces SET used_bytes=used_bytes-$2,file_count=file_count-1 WHERE id=$1", [id, row.size_bytes]);
    await this.audit(tx, actor, id, "file.deleted", { version: String(row.blob_id), sizeBytes: Number(row.size_bytes) });
    await recordChange(tx, id, filename, before, null, origin);
    return true;
  }
  async collectOne() {
    return this.db.transaction(async tx => {
      const expired=(await tx.query("SELECT w.id FROM workspace.workspaces w WHERE EXISTS (SELECT 1 FROM workspace.file_changes c WHERE c.workspace_id=w.id AND c.diff_status='text' AND c.created_at<clock_timestamp()-interval '30 days') FOR UPDATE OF w SKIP LOCKED LIMIT 1")).rows[0];
      if(expired){
        await tx.query("UPDATE workspace.file_changes SET before_text=NULL,after_text=NULL,snapshot_bytes=0,diff_status='expired' WHERE workspace_id=$1 AND diff_status='text' AND created_at<clock_timestamp()-interval '30 days'",[expired.id]);
        return true;
      }
      // 所有路径采用 workspace → blob 的锁顺序；避免与提交和读取死锁。
      const chosen = await tx.query("SELECT w.id FROM workspace.workspaces w WHERE EXISTS " +
        "(SELECT 1 FROM workspace.blobs b WHERE b.workspace_id=w.id AND " +
        "((b.state='staged' AND b.created_at < now()-interval '1 hour') OR " +
        "(b.state='retired' AND b.retired_at < now()-interval '1 hour'))) FOR UPDATE OF w SKIP LOCKED LIMIT 1");
      if (!chosen.rows[0]) return false;
      const found = await tx.query("SELECT * FROM workspace.blobs WHERE workspace_id=$1 AND " +
        "((state='staged' AND created_at < now()-interval '1 hour') OR " +
        "(state='retired' AND retired_at < now()-interval '1 hour')) ORDER BY created_at FOR UPDATE LIMIT 1", [chosen.rows[0].id]);
      const blob = found.rows[0]!;
      await this.blobs.delete(String(blob.object_key));
      await tx.query("DELETE FROM workspace.blobs WHERE id=$1", [blob.id]);
      if (blob.state === "staged") await tx.query("UPDATE workspace.workspaces SET reserved_bytes=reserved_bytes-$2 WHERE id=$1",
        [blob.workspace_id, Math.max(1, Number(blob.size_bytes))]);
      return true;
    });
  }
  private async audit(tx: Sql, actor: Principal, workspaceId: string, action: WorkspaceAuditRecord["action"], extra: Partial<Pick<WorkspaceAuditRecord, "version" | "previousVersion" | "sizeBytes">> = {}) {
    await enqueueAudit(tx, { eventId: uuid(), occurredAt: new Date().toISOString(), producer: "dsh-agent-workspace",
      tenantId: actor.tenantId, ownerUid: actor.uid, workspaceId, action, ...extra });
  }
  publishAuditBatch(deliver: (record: WorkspaceAuditRecord) => Promise<void>) { return publishAuditBatch(this.db, deliver); }
  async metrics(): Promise<Record<string, number>> {
    const row = (await this.db.query("SELECT " +
      "(SELECT count(*) FROM workspace.audit_outbox WHERE delivered_at IS NULL) AS audit_pending," +
      "(SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM clock_timestamp()-min(created_at)),0),0) FROM workspace.audit_outbox WHERE delivered_at IS NULL) AS audit_oldest_age_seconds," +
      "(SELECT COALESCE(max(attempts),0) FROM workspace.audit_outbox WHERE delivered_at IS NULL) AS audit_max_attempts," +
      "(SELECT count(*) FROM workspace.blobs WHERE state='staged') AS blobs_staged," +
      "(SELECT count(*) FROM workspace.blobs WHERE (state='staged' AND created_at<clock_timestamp()-interval '1 hour') OR (state='retired' AND retired_at<clock_timestamp()-interval '1 hour')) AS blobs_gc_pending")).rows[0]!;
    return Object.fromEntries(Object.entries(row).map(([key,value]) => [key, Number(value)]));
  }
}
