import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("原生启动：监控配置动态加载不能循环等待正在执行的启动器",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dsh-native-import-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const native=join(root,"dsh-agent-deploy/native"),state=join(root,".local/native");
  await mkdir(native,{recursive:true});await mkdir(state,{recursive:true});
  for(const file of ["paths.mjs","observability.mjs"])
    await copyFile(new URL("../dsh-agent-deploy/native/"+file,import.meta.url),join(native,file));
  await writeFile(join(state,"observability.json"),JSON.stringify({secrets:{api:"test-only-"+"x".repeat(40)}}));
  // Reproduce the real launcher's unfinished top-level await. An import back to
  // platform.mjs in the helper would deadlock and make Node exit with code 13.
  await writeFile(join(native,"platform.mjs"),`
    import assert from "node:assert/strict";
    export {root,state,ports} from "./paths.mjs";
    const {observabilityEnvironment}=await import("./observability.mjs");
    const env=await observabilityEnvironment("api");
    assert.equal(env.OBS_SERVICE_NAME,"dsh-agent-api");
    assert.ok(env.OBS_METRICS_SECRET.startsWith("test-only-"));
    console.log("native-monitoring-ready");
  `);
  const result=await promisify(execFile)(process.execPath,[join(native,"platform.mjs")],{timeout:10000});
  assert.match(result.stdout,/native-monitoring-ready/);
  assert.doesNotMatch(result.stderr,/unsettled top-level await/);
});
