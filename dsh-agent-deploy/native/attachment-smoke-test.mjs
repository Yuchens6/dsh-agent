// Explicit local deployment acceptance. Uses synthetic files; --live-model incurs one real agent run.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {writeFile,stat} from "node:fs/promises";
import {resolve} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {settings,state,serviceEnvironment} from "./platform.mjs";
import {webLogin,webRequest} from "./web-client.mjs";
import {docx} from "../../tests/document-fixtures.mjs";
import {NativeAttachments,attachmentScope} from "../../dsh-agent-chat/dist/attachments.js";
import {postgres} from "../../dsh-agent-chat/dist/database.js";
import {withNativeAttachments} from "../../dsh-agent-runtime-dsh/dist/attachments.js";
assert.deepEqual(process.argv.slice(2),["--live-model"]);
const report={checkedAt:new Date().toISOString(),complete:false,checks:[]},sessions=[];
const env=await serviceEnvironment("chat"),{db,close}=postgres(env.DATABASE_URL);
async function api(session,method,path,body,expected=200){
 const response=await webRequest(session,method,"/api/v1"+path,body,method==="POST"?{"idempotency-key":randomUUID()}:{});
 const result=await response.json();assert.equal(response.status,expected,`${method} ${path.split('?')[0]}: ${response.status} ${result.error?.code??''}`);return result;
}
try{
 const page=await fetch("http://localhost:3000/");assert.equal(page.status,200);assert.match(await page.text(),/html/i);
 const admin=await webLogin(0);sessions.push(admin);const other=await webLogin(1);sessions.push(other);
 const me=await api(admin,"GET","/me");
 assert.ok(Number((await db.query("SELECT max(version) AS version FROM chat.schema_migrations")).rows[0].version) >= 12);
 const config=await api(admin,"GET","/attachments/config");assert.equal(config.enabled,true);assert.equal(config.maxDocumentBytes,null);assert.equal(config.retentionSeconds,604800);
 report.retentionSeconds=config.retentionSeconds;report.checks.push("网页、真实Cookie登录、Chat迁移12和7天配置生效");
 const bytes=docx(),file=await api(admin,"POST","/attachments",{name:"本机验收-合同.docx",mediaType:"",data:bytes.toString("base64")},201);
 assert.ok(Math.abs(Date.parse(file.expiresAt)-Date.now()-604800000)<15000);
 const downloaded=await webRequest(admin,"GET",`/api/v1/attachments/${file.id}/download`);assert.equal(downloaded.status,200);assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),bytes);
 const denied=await webRequest(other,"GET",`/api/v1/attachments/${file.id}/download`);assert.equal(denied.status,404);await denied.body?.cancel();
 report.fileId=file.id;report.checks.push("Word原文件上传下载一致、到期时间正确、跨用户拒绝");
 const definitions=await api(admin,"GET","/definitions"),definition=definitions.items.filter(d=>d.id==="local-agent").sort((a,b)=>b.version-a.version)[0];assert.ok(definition);
 const started=await api(admin,"POST","/sessions/start",{title:"附件部署验收 · "+report.checkedAt,definition:{id:definition.id,version:definition.version},content:"请调用文档读取工具阅读所附 Word 文件，报告其中表格的金额。只依据文件内容，简短回答。",attachmentIds:[file.id]},202);
 report.sessionId=started.session.id;const deadline=Date.now()+180000;let run;
 do{run=(await api(admin,"GET",`/runs?sessionId=${started.session.id}&limit=20`)).items[0];if(run&&["succeeded","failed","canceled"].includes(run.state))break;await pause(1500);}while(Date.now()<deadline);
 report.runId=run?.id;report.runState=run?.state;
 assert.equal(run?.state,"succeeded",`Model run failed: ${run?.failureCode??run?.state}`);assert.match(run.output,/42/);
 const runEnv=await serviceEnvironment("run-control"),pg=(await import("pg")).default,runDb=new pg.Client({connectionString:runEnv.DATABASE_URL});
 await runDb.connect();try{const events=(await runDb.query("SELECT envelope FROM run_control.outbox WHERE run_id=$1",[run.id])).rows;assert.ok(events.some(r=>r.envelope.payload?.tool==="attachment.read"));}finally{await runDb.end();}
 report.checks.push("真实DeepSeek与DSH原生文档工具成功读取Word金额并完成对话");
 const expiring=await api(admin,"POST","/attachments",{name:"仅用于过期验收.txt",mediaType:"",data:Buffer.from("synthetic expiry "+randomUUID()).toString("base64")},201);
 // Only backdate this newly created synthetic draft; never update existing user files.
 const changed=await db.query("UPDATE chat.attachments SET expires_at=clock_timestamp()-interval '3 hours' WHERE id=$1 AND tenant_id=$2 AND owner_uid=$3 AND created_at>$4::timestamptz RETURNING id",[expiring.id,me.tenantId,me.uid,report.checkedAt]);assert.equal(changed.rows.length,1);
 const expired=await webRequest(admin,"GET",`/api/v1/attachments/${expiring.id}/download`);assert.equal(expired.status,410);assert.equal((await expired.json()).error.code,"ATTACHMENT_EXPIRED");
 const actor={...me,roles:me.roles??[]},path=await withNativeAttachments(env.DSH_ATTACHMENT_ROOT,attachmentScope(actor),async({store})=>store.fileHostPath(expiring.file));
 // Same cleanup implementation as Chat's running scheduler, invoked once against real storage.
 await new NativeAttachments(db,env.DSH_ATTACHMENT_ROOT,undefined,env).cleanupExpired();
 assert.ok((await db.query("SELECT purged_at FROM chat.attachments WHERE id=$1",[expiring.id])).rows[0].purged_at);await assert.rejects(stat(path),{code:"ENOENT"});
 report.expiryTestId=expiring.id;report.checks.push("真实HTTP过期410、同一后台清理实现回收测试原文件、元数据保留");
 report.complete=true;
}catch(error){report.error=error.code??error.message;process.exitCode=1;}
finally{
 for(const session of sessions){const response=await webRequest(session,"POST","/auth/logout",{}).catch(()=>null);await response?.body?.cancel();}
 await close();await writeFile(resolve(state,"test-reports/attachment-live-latest.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});console.log(JSON.stringify(report));
}
