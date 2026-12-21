import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { bindTeachingResources } from "../dsh-agent-deploy/native/qinghe.mjs";

const json=async path=>JSON.parse(await readFile(new URL(path,import.meta.url),"utf8"));
test("青禾资源绑定默认空白，固定技能版本并仅授权资料依据步骤检索",async()=>{
  const template=await json("../dsh-agent-catalog/definitions/qinghe-teaching.v1.json");
  const empty=await json("../dsh-agent-deploy/native/qinghe.bindings.example.json");
  const base=bindTeachingResources(template,empty);
  assert.deepEqual(base.skills,[]);
  assert.equal(base.skillLibrary.mode,"off");
  assert.deepEqual(base.tools,["teaching.design"]);
  const skills=[{id:"example",version:3}];
  const bound=bindTeachingResources(template,{version:2,skills,knowledgeSources:["approved"]});
  assert.deepEqual(bound.skillLibrary,{mode:"selected",skills});
  assert.deepEqual(bound.workflow.steps.filter(s=>s.tools.includes("knowledge.search")).map(s=>s.id),["evidence"]);
  assert.equal(bound.version,2);
  assert.equal(template.version,1);
  assert.deepEqual(template.tools,["teaching.design"]);
  for (const unsupported of [{skills:[...skills,...skills]},{skills:[{id:"x"}]},{knowledgeSources:["a","a"]},
    {knowledgeSources:["https://example.org"]},{tools:["workspace.write"]},{systemPrompt:"untrusted"}])
    assert.throws(()=>bindTeachingResources(template,{...empty,...unsupported}));
});

test("青禾第二版按角色授权检索，允许步骤改名，拒绝资源版本回退",async()=>{
  const template=await json("../dsh-agent-catalog/definitions/qinghe-teaching.v2.json");
  const bindings={version:3,skills:[],knowledgeSources:["approved"]};
  template.workflow.steps.find(step=>step.access.knowledge).id="research";
  const configured=bindTeachingResources(template,bindings);
  assert.deepEqual(configured.workflow.steps.filter(step=>step.tools.includes("knowledge.search")).map(step=>step.id),["research"]);
  assert.throws(()=>bindTeachingResources(template,{...bindings,version:1}));
  template.workflow.steps.find(step=>step.id==="research").access.knowledge=false;
  assert.throws(()=>bindTeachingResources(template,bindings));
});
