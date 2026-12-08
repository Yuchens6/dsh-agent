import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { SkillResourcePath, type SkillCallReport } from "@dsh-agent/contracts";
import type { ProgressReporter } from "./progress.js";

// Observe the pinned native loader API; never parse user prose or replace DSH invocation policy.
// Native tool-skill has two get() callers: its model tool and its explicit-user pre-step loader.
export function trackSkills(ctx:Context, report:ProgressReporter) {
  const modelCall = new AsyncLocalStorage<boolean>();
  const safeName=(name:unknown)=>typeof name==="string"&&name.length<=128&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)?name:null;
  async function start(name:unknown,operation:"load"|"resource",trigger:"model"|"user",path:unknown=null) {
    const invocationId=randomUUID(),resource=SkillResourcePath.safeParse(path);
    await report({kind:"skill",phase:"started",invocationId,name:safeName(name),operation,trigger,resourcePath:resource.success?resource.data:null});
    const began=performance.now();
    return async (errorCode:Extract<SkillCallReport,{phase:"finished"}>["errorCode"])=>report({kind:"skill",phase:"finished",invocationId,
      status:errorCode?"failed":"succeeded",durationMs:Math.min(3_600_000,Math.max(0,Math.round(performance.now()-began))),errorCode});
  }
  const registry=ctx.skills,original=registry.get;
  registry.get=async function(name,options) {
    if(modelCall.getStore())return original.call(this,name,options);
    const finish=await start(name,"load","user");
    let skill;
    try { skill=await original.call(this,name,options); }
    catch(error){await finish(options?.signal?.aborted?"CANCELED":"OPERATION_FAILED");throw error;}
    await finish(!skill?"SKILL_UNAVAILABLE":!skill.invocation.userInvocable?"SKILL_NOT_INVOCABLE":null);
    return skill;
  };
  ctx.effect(()=>()=>{registry.get=original;});
  ctx.on("tools/execute",async(exec,next)=>{
    if(exec.name!=="skill"&&exec.name!=="skill_resource")return next();
    const args=exec.arguments as {name?:unknown;path?:unknown}|null;
    const finish=await start(args?.name,exec.name==="skill"?"load":"resource","model",args?.path);
    let result;
    try { result=await modelCall.run(true,next); }
    catch(error){await finish(exec.signal.aborted?"CANCELED":"OPERATION_FAILED");throw error;}
    await finish(exec.signal.aborted?"CANCELED":result.isError?"OPERATION_FAILED":null);
    return result;
  });
}
