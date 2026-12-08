// Native local publication / live acceptance. Credentials are never printed.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import {resolve} from "node:path";
import {parseEnv} from "node:util";
import {setTimeout as pause} from "node:timers/promises";
import {root,state,serviceEnvironment,settings} from "./platform.mjs";
import {webLogin,webRequest} from "./web-client.mjs";
import {postgres} from "../../dsh-agent-catalog/dist/database.js";
import {postgres as runDatabase} from "../../dsh-agent-run-control/dist/database.js";
import {CatalogRepository} from "../../dsh-agent-catalog/dist/repository.js";
import {SkillRepository} from "../../dsh-agent-catalog/dist/skills.js";
import {skillStorage} from "../../dsh-agent-catalog/dist/skill-storage.js";
import {AgentDefinition} from "../../dsh-agent-contracts/dist/index.js";
const usePptAgent = process.argv[3] === "--pptagent";
assert.ok(process.argv.length === (usePptAgent ? 4 : 3) && ["--publish","--live-test"].includes(process.argv[2]),"Use --publish or --live-test, optionally followed by --pptagent");
const report={checkedAt:new Date().toISOString(),complete:false,mode:process.argv[2]},sessions=[];
async function api(session,method,path,body,expected=200){
  const response=await webRequest(session,method,"/api/v1"+path,body,method==="POST"?{"idempotency-key":randomUUID()}:{});
  assert.equal(response.status,expected,`${method} ${path}: HTTP ${response.status}`);return response.json();
}
try{
  const env=await serviceEnvironment("catalog"),local=parseEnv(await readFile(resolve(root,".env"),"utf8"));
  const preset = usePptAgent ? "presentation-draft-agent" : "ppt-agent";
  const definition=AgentDefinition.parse({...JSON.parse(await readFile(resolve(root,`dsh-agent-catalog/definitions/${preset}.v${usePptAgent ? 1 : 4}.json`),"utf8")),model:{provider:"deepseek-official",name:local.LLM_MODEL||local.DEEPSEEK_MODEL}});
  if (!env.CATALOG_STUDIO_DATABASE_URL) throw new Error("Enable the native Studio before publishing the PPT assistant.");
  const connection=postgres(env.CATALOG_STUDIO_DATABASE_URL);
  try {
    if (!usePptAgent) {
      const admin = (await settings()).users.find(user => user.username === "studio-admin");
      assert.ok(admin?.roles?.includes("tenant-admin"), "The native Studio administrator is required");
      const blobs = skillStorage({endpoint:env.SKILL_S3_ENDPOINT,region:env.SKILL_S3_REGION,bucket:env.SKILL_S3_BUCKET,
        accessKeyId:env.SKILL_S3_ACCESS_KEY,secretAccessKey:env.SKILL_S3_SECRET_KEY});
      const skills = new SkillRepository(connection.db,blobs);
      for (const slug of ["ppt-master","slide-art-direction"]) {
        const archive = await readFile(resolve(root,`docs/examples/${slug}.zip`));
        const skill = await skills.publish({tenantId:"local-dev",uid:admin.uid,roles:admin.roles},
          {slug,visibility:"tenant",expectedVersion:0,archiveBase64:archive.toString("base64")});
        assert.ok(skill.active, `Enable ${slug} in the skill library before publishing`);
        (report.skills ??= []).push({name:skill.name,version:skill.version});
      }
    }
    await new CatalogRepository(connection.db).publish(definition,"local-dev",false);
  } finally { await connection.close(); }
  report.definition={id:definition.id,version:definition.version,model:definition.model.name};
  if(process.argv[2]==="--live-test"){
    const session=await webLogin(0);sessions.push(session);const other=await webLogin(1);sessions.push(other);
    const listed=await api(session,"GET","/definitions");assert.ok(listed.items.some(item=>item.id===definition.id&&item.version===definition.version));
    const startedName=`ppt-live-${Date.now()}`;
    const outputPath=`outputs/${startedName}.pptx`;
    const started=await api(session,"POST","/sessions/start",{title:usePptAgent ? "Windows PPTAgent 导出示例" : "通用 PPT 插件验收",definition:{id:definition.id,version:definition.version},
      content:usePptAgent ? `为本科生制作1页中文演示，主题为 KV Cache 如何避免重复计算。保存静态 HTML（body 宽1280高720像素，段落与标题使用p/h1），再调用 presentation_export 导出到 ${outputPath}。我接受草稿。` : `为初中生制作一页《出师表》语文课件，主题是诸葛亮出征前为何劝后主广开言路。保留原文“诚宜开张圣听”，给一句现代汉语释义。用有出版物质感的完整宽屏设计稿，保留一个可独立移动的插画和可编辑文字。设计稿保存到 designs/${startedName}/page-01.png，最终课件保存到 ${outputPath}。`},202);
    report.sessionId=started.session.id;const deadline=Date.now()+definition.execution.timeoutSeconds*1000+30000;let run;
    do {
      const response = await webRequest(session,"GET",`/api/v1/runs?sessionId=${report.sessionId}&limit=20`);
      if ([502,503,504].includes(response.status)) { await response.body?.cancel(); await pause(2000); continue; }
      assert.equal(response.status,200,"Could not read run status");
      run = (await response.json()).items[0];
      if (run && ["succeeded","failed","canceled"].includes(run.state)) break;
      await pause(1500);
    } while (Date.now()<deadline);
    report.runId=run?.id;report.runState=run?.state;assert.equal(run?.state,"succeeded",`PPT run: ${run?.failureCode??run?.state}`);
    if (!usePptAgent) {
      const calls=(await api(session,"GET",`/runs/${run.id}/skills`)).items.filter(item=>item.name==="slide-art-direction" && item.status==="succeeded");
      assert.ok(calls.some(item=>item.operation==="load") && calls.some(item=>item.resourcePath==="references/art-direction.md"),"Missing slide art direction skill or resource");
      report.skillCalls=calls.map(({operation,resourcePath})=>({operation,resourcePath}));
      const runEnv = await serviceEnvironment("run-control");
      const events = runDatabase(runEnv.DATABASE_URL);
      try {
        const result = await events.db.query("SELECT envelope->'payload'->>'tool' AS tool FROM run_control.outbox WHERE run_id=$1 AND envelope->'payload' ? 'tool' ORDER BY sequence", [run.id]);
        report.tools = result.rows.map(row => row.tool);
        let position = -1;
        for (const tool of ["skill","skill.resource","image.generate","image.inspect","presentation.create"]) {
          position = report.tools.indexOf(tool, position + 1);
          assert.ok(position >= 0, `Missing or out-of-order tool in the same run: ${tool}`);
        }
      } finally { await events.close(); }
    }
    const files=await api(session,"GET",`/sessions/${report.sessionId}/files?limit=100`),file=files.items.find(item=>item.path===outputPath)?.current;
    if (!usePptAgent) {
      const reference = files.items.find(item => item.path === `designs/${startedName}/page-01.png`)?.current;
      assert.ok(reference, "Missing complete page reference");
      const preview = await webRequest(session,"GET",`/api/v1/workspaces/${files.workspaceId}/download?path=${encodeURIComponent(reference.path)}&version=${reference.version}`);
      assert.equal(preview.status,200);
      report.reference = resolve(state,"test-reports",startedName+"-design.png");
      await writeFile(report.reference,Buffer.from(await preview.arrayBuffer()));
    }
    assert.ok(file,"Generated PPT missing from session file tree");report.file={path:file.path,version:file.version,sizeBytes:file.sizeBytes};
    const path=`/api/v1/workspaces/${files.workspaceId}/download?path=${encodeURIComponent(file.path)}&version=${file.version}`;
    const download=await webRequest(session,"GET",path);assert.equal(download.status,200);
    const bytes=Buffer.from(await download.arrayBuffer());assert.equal(bytes.readUInt32LE(0),0x04034b50);assert.equal(bytes.length,file.sizeBytes);
    const foreign=await webRequest(other,"GET",path);assert.equal(foreign.status,404);await foreign.body?.cancel();
    const destination=resolve(state,usePptAgent ? "test-reports/pptagent-windows-live.pptx" : `test-reports/${startedName}.pptx`);await writeFile(destination,bytes);report.artifact=destination;report.crossUserDownload="404";
  }
  report.complete=true;
}finally{
  for(const session of sessions){const response=await webRequest(session,"POST","/auth/logout",{}).catch(()=>null);await response?.body?.cancel();}
  await mkdir(resolve(state,"test-reports"),{recursive:true});await writeFile(resolve(state,usePptAgent ? "test-reports/pptagent-windows-latest.json" : "test-reports/ppt-plugin-latest.json"),JSON.stringify(report,null,2)+"\n");console.log(JSON.stringify(report));
}
