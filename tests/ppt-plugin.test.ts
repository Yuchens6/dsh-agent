import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { fromBuffer, fromBufferPromise } from "yauzl";
import { PresentationCreate,PresentationDeck,ImageGenerate } from "@dsh-agent/contracts";
import { renderPresentation } from "../dsh-agent-ppt/src/render.js";
import { pageDesignIssue } from "../dsh-agent-ppt/src/index.js";
import { pptCreator } from "../dsh-agent-workspace/src/ppt.js";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { serviceDatabase,MemoryBlobs } from "./workspace-catalog-helpers.js";
import { alice,bob,otherTenant } from "./helpers.js";
import { pptFixture } from "./ppt-fixture.js";
import sharp from "sharp";
import { imageProvider } from "../dsh-agent-runtime-dsh/src/image-provider.js";
import { generatedImage } from "../dsh-agent-workspace/src/generated-image.js";
async function unpack(bytes:Buffer):Promise<Map<string,string>>{
  return new Promise((resolve,reject)=>fromBuffer(bytes,{lazyEntries:true},(error,zip)=>{
    if(error||!zip){reject(error);return;}const entries=new Map<string,string>();zip.on("error",reject);zip.on("end",()=>resolve(entries));
    zip.on("entry",entry=>{zip.openReadStream(entry,(error,stream)=>{if(error||!stream){reject(error);return;}const chunks:Buffer[]=[];
      stream.on("data",chunk=>chunks.push(chunk));stream.on("error",reject);stream.on("end",()=>{entries.set(entry.fileName,Buffer.concat(chunks).toString("utf8"));zip.readEntry();});});});zip.readEntry();
  }));
}
const deck=()=>{const {outputPath,expectedVersion,...d}=pptFixture();return PresentationDeck.parse(d);};
test("图文课件超过 8 MiB 仍可保存及下载，保留原图", async t => {
  const {db,pg}=await serviceDatabase("workspace"); t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()), ws=await repo.ensure(alice);
  const scope={actor:alice,workspaceId:ws.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,
    leaseId:randomUUID(),workerId:"test",tool:"image.generate" as const,leaseExpiresAt:new Date(Date.now()+60000).toISOString()};
  const guard=async()=>{};
  const source=await sharp(randomBytes(1024*768*3),{raw:{width:1024,height:768,channels:3}}).png().toBuffer();
  const {file}=await generatedImage(repo,{action:"save",input:{prompt:"test",outputPath:"art.png",expectedVersion:null},
    dataBase64:source.toString("base64")},scope,guard);
  assert.ok(file);
  const slide={elements:[{type:"imageRef",x:0,y:0,w:50,h:50,path:file.path,version:file.version}]};
  const args=PresentationCreate.parse({title:"Illustrated lesson",slides:Array(5).fill(slide),outputPath:"lesson.pptx",expectedVersion:null});
  assert.ok(file.sizeBytes*5>8*1024*1024);
  const result=await pptCreator(repo)(args,{...scope,tool:"presentation.create"},guard,new AbortController().signal);
  assert.ok(result.file.sizeBytes>8*1024*1024);
  const deckFile=await repo.download(alice,ws.id,result.file.path,result.file.version);
  assert.equal(Buffer.from(deckFile.dataBase64,"base64").length,result.file.sizeBytes);
  const saved=await repo.download(alice,ws.id,file.path,file.version);
  assert.deepEqual(await sharp(Buffer.from(saved.dataBase64,"base64")).raw().toBuffer(),await sharp(source).raw().toBuffer());
});
test("整页设计稿按实测区域裁像素，标题保留为独立文本框", async t => {
  const {db,pg}=await serviceDatabase("workspace"); t.after(()=>pg.close());
  const repo=new WorkspaceRepository(db,new MemoryBlobs()), ws=await repo.ensure(alice);
  const scope={actor:alice,workspaceId:ws.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID(),
    workerId:"test",tool:"image.generate" as const,leaseExpiresAt:new Date(Date.now()+60000).toISOString()};
  const pixels=await sharp(randomBytes(160*90*3),{raw:{width:160,height:90,channels:3}}).png().toBuffer();
  const {file}=await generatedImage(repo,{action:"save",input:{purpose:"slide-design",prompt:"complete page",outputPath:"design.png",expectedVersion:null},
    dataBase64:pixels.toString("base64")},scope,async()=>{});
  assert.ok(file);
  const pageReference={path:file.path,version:file.version};
  const crop={x:50,y:0,w:50,h:100};
  const image={type:"imageRef",...pageReference,...crop,sourceCrop:crop};
  const text={type:"text",x:5,y:10,w:40,h:20,text:"可编辑标题"};
  const make=(elements:unknown[])=>PresentationCreate.parse({title:"test",slides:[{pageReference,elements}],outputPath:"test.pptx",expectedVersion:null});
  const deck=make([image,text]), inspected=new Map([[file.path,file.version]]);
  assert.ok(pageDesignIssue(deck,new Map()));
  assert.ok(pageDesignIssue(make([image]),inspected));
  assert.ok(pageDesignIssue(make([{...image,sourceCrop:undefined},text]),inspected));
  assert.equal(pageDesignIssue(deck,inspected),undefined);
  const result=await pptCreator(repo)(deck,{...scope,tool:"presentation.create"},async()=>{},new AbortController().signal);
  const ppt=await repo.download(alice,ws.id,result.file.path,result.file.version);
  const zip=await fromBufferPromise(Buffer.from(ppt.dataBase64,"base64"));
  let verified=false;
  try {
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.startsWith("ppt/media/") || !entry.fileName.endsWith(".png")) continue;
      const stream=await zip.openReadStreamPromise(entry), chunks:Buffer[]=[];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const actual=await sharp(Buffer.concat(chunks)).raw().toBuffer();
      assert.deepEqual(actual,await sharp(pixels).extract({left:80,top:0,width:80,height:90}).raw().toBuffer());
      verified=true;
    }
  } finally {zip.close();}
  assert.ok(verified);
  assert.match((await unpack(Buffer.from(ppt.dataBase64,"base64"))).get("ppt/slides/slide1.xml")!,/可编辑标题/);
});
test("DashScope 原生协议下载签名图片，下载时不携带模型密钥", async () => {
  const endpoint = "https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation";
  const image = "https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/image.png?signature=test";
  const png = await sharp({create:{width:4,height:4,channels:3,background:"teal"}}).png().toBuffer();
  const generate = imageProvider({IMAGE_GENERATION_ENABLED:"true",IMAGE_GENERATION_MODEL:"qwen-image-3.0",
    IMAGE_GENERATION_API_KEY:"test-key",IMAGE_GENERATION_URL:endpoint}, async (url, init) => {
    if (String(url) === endpoint) {
      assert.deepEqual(JSON.parse(String(init?.body)), {model:"qwen-image-3.0",input:{messages:[{role:"user",content:[{text:"chip\n整套演示文稿的共同视觉规范：teal line art\n本张图的构图与表达：chip on right"}]}]},
        parameters:{prompt_extend:true,size:"1536*1024",n:1}});
      assert.equal(new Headers(init?.headers).get("authorization"),"Bearer test-key");
      return Response.json({output:{choices:[{message:{content:[{image}]}}]}});
    }
    assert.equal(String(url),image);
    assert.equal(new Headers(init?.headers).has("authorization"),false);
    return new Response(new Uint8Array(png));
  })!;
  const data = await generate({prompt:"chip",slideVisual:{deckPath:"deck.pptx",style:"teal line art",composition:"chip on right"},
    outputPath:"chip.png",expectedVersion:null},new AbortController().signal);
  assert.equal(data,png.toString("base64"));
});
test("整页无字底图将真实风格图与布局图按顺序传给 Qwen，不注入带字指令", async () => {
  const endpoint="https://example.test/api/v1/services/aigc/multimodal-generation/generation";
  const result="https://result.oss-cn-beijing.aliyuncs.com/test.png";
  const refs=[Buffer.from("style-bytes").toString("base64"),Buffer.from("layout-bytes").toString("base64")];
  let calls=0;
  const provider=imageProvider({IMAGE_GENERATION_ENABLED:"true",IMAGE_GENERATION_URL:endpoint,IMAGE_GENERATION_MODEL:"qwen-image-3.0",IMAGE_GENERATION_API_KEY:"test"},async(url,init)=>{
    calls++;
    if(String(url)===endpoint){
      const body=JSON.parse(String(init?.body)),content=body.input.messages[0].content;
      assert.deepEqual(content.slice(0,2),refs.map(image=>({image:`data:image/png;base64,${image}`})));
      assert.match(content[2].text,/slide BACKGROUND/);assert.match(content[2].text,/No text/);
      assert.doesNotMatch(content[2].text,/Include the exact requested headline/);
      assert.equal(body.parameters.size,"1792*1008");
      return Response.json({output:{choices:[{message:{content:[{image:result}]}}]}});
    }
    assert.equal(new Headers(init?.headers).has("authorization"),false);
    return new Response(new Uint8Array([1,2,3]));
  })!;
  const input=ImageGenerate.parse({purpose:"slide-background",prompt:"reference 1 style, reference 2 layout",outputPath:"bg.png",expectedVersion:null,
    references:[{path:"style.png",version:randomUUID()},{path:"layout.png",version:randomUUID()}]});
  await provider(input,new AbortController().signal,refs);assert.equal(calls,2);
});
test("图标可指定画布，工作区和跨页嵌入保留实际宽高比", async t => {
  const {db,pg} = await serviceDatabase("workspace"); t.after(() => pg.close());
  const repo = new WorkspaceRepository(db, new MemoryBlobs()), ws = await repo.ensure(alice);
  const scope = {actor:alice, workspaceId:ws.id, sessionId:randomUUID(), runId:randomUUID(), attempt:1,
    leaseId:randomUUID(), workerId:"test", tool:"image.generate" as const, leaseExpiresAt:new Date(Date.now()+30000).toISOString()};
  const input = {prompt:"Cache chip",purpose:"icon" as const,aspectRatio:"landscape" as const,outputPath:"icons/chip.png",expectedVersion:null};
  const source = await sharp({create:{width:512,height:256,channels:4,background:{r:255,g:0,b:0,alpha:0.5}}}).png().toBuffer();
  const requestedSizes: string[] = [];
  const provider = imageProvider({IMAGE_GENERATION_ENABLED:"true",IMAGE_GENERATION_MODEL:"fixture",IMAGE_GENERATION_ICON_SIZE:"512x512",
    IMAGE_GENERATION_URL:"http://localhost/images"}, async (_url, options) => {
      const body = JSON.parse(String(options!.body));
      requestedSizes.push(body.size); assert.match(body.prompt,/Cache chip/);
      return Response.json({data:[{b64_json:source.toString("base64")}]});
    })!;
  const signal = new AbortController().signal, guard = async () => {};
  const {file} = await generatedImage(repo,{action:"save",input,dataBase64:await provider(input,signal)},scope,guard);
  assert.ok(file);
  const {aspectRatio, ...defaultIcon} = input;
  await provider(defaultIcon,signal);
  await provider({...input,aspectRatio:"portrait"},signal);
  await provider({...defaultIcon,purpose:"illustration"},signal);
  assert.deepEqual(requestedSizes,["1536x1024","512x512","1024x1536","1536x1024"]);
  const icon = await repo.download(alice,ws.id,file.path,file.version);
  const {data,info} = await sharp(Buffer.from(icon.dataBase64,"base64")).raw().toBuffer({resolveWithObject:true});
  assert.deepEqual([info.width,info.height,info.channels],[256,128,4]);
  assert.equal(data[3],128);
  const frame = {name:"chip",x:5,y:10,w:4.5,h:8};
  const element = {type:"framedImage",path:file.path,version:file.version,frame:"chip"};
  const ppt = PresentationCreate.parse({title:"课件",imageFrames:[frame],outputPath:"课件.pptx",expectedVersion:null,slides:[{elements:[element]},{elements:[element]}]});
  for(const imageFrames of [[],[frame,frame],[{...frame,x:99}]]) {
    assert.equal(PresentationCreate.safeParse({...ppt,imageFrames}).success,false);
  }
  const saved = await pptCreator(repo)(ppt,{...scope,tool:"presentation.create"},guard,signal);
  const output = await repo.download(alice,ws.id,saved.file.path,saved.file.version);
  const entries = await unpack(Buffer.from(output.dataBase64,"base64"));
  for (const n of [1,2]) {
    const xml = entries.get(`ppt/slides/slide${n}.xml`)!;
    const picture = xml.match(/<p:pic>[\s\S]*?<\/p:pic>/)?.[0] ?? "";
    assert.match(picture, /<a:ext cx="548640" cy="274320"/);
  }
});
test("普通智能体用生图服务的 PNG 版本创建演示，拒绝失效版本和其他工作区的图片", async t => {
  const {db,pg} = await serviceDatabase("workspace"); t.after(() => pg.close());
  const repo = new WorkspaceRepository(db, new MemoryBlobs());
  const workspace = await repo.ensure(alice);
  const scope = {actor:alice, workspaceId:workspace.id, sessionId:randomUUID(), runId:randomUUID(), attempt:1,
    leaseId:randomUUID(), workerId:"test", tool:"image.generate" as const, leaseExpiresAt:new Date(Date.now()+30000).toISOString()};
  const guard = async () => {};
  const input = {prompt:"Draw a cache diagram", aspectRatio:"landscape" as const, outputPath:"images/cache.png", expectedVersion:null};
  const png = await sharp({create:{width:16,height:12,channels:3,background:"#336699"}}).png().toBuffer();
  const provider = imageProvider({IMAGE_GENERATION_ENABLED:"true", IMAGE_GENERATION_MODEL:"fixture",
    IMAGE_GENERATION_URL:"https://provider.invalid/v1/images/generations", IMAGE_GENERATION_API_KEY:"fixture-key"}, async (_url, init) => {
    assert.deepEqual(JSON.parse(String(init!.body)), {model:"fixture",prompt:input.prompt,size:"1536x1024",n:1});
    return Response.json({data:[{b64_json:png.toString("base64")}]});
  })!;
  const signal = new AbortController().signal;
  assert.equal((await generatedImage(repo,{action:"prepare",input},scope,guard)).file,null);
  const dataBase64 = await provider(input,signal);
  const image = (await generatedImage(repo,{action:"save",input,dataBase64},scope,guard)).file!;
  assert.equal(image.mediaType,"image/png");
  assert.deepEqual((await generatedImage(repo,{action:"prepare",input},scope,guard)).file,image);
  const deck = PresentationCreate.parse({title:"KV", outputPath:"deck.pptx", expectedVersion:null,
    slides:[{elements:[{type:"imageRef",path:image.path,version:image.version,x:0,y:0,w:50,h:50}]}]});
  const create = pptCreator(repo), pptScope = {...scope,tool:"presentation.create" as const};
  const {file} = await create(deck,pptScope,guard,signal);
  const download = await repo.download(alice,workspace.id,file.path,file.version);
  const entries = await unpack(Buffer.from(download.dataBase64,"base64"));
  assert.match(entries.get("ppt/slides/slide1.xml")!, /<p:pic>/);
  assert.ok([...entries.keys()].some(k => /^ppt\/media\/.*\.png$/.test(k)));
  assert.equal((await repo.sessionFiles(alice,workspace.id,scope.sessionId,{limit:20})).items.length,2);
  const foreign = await repo.ensure(bob);
  await assert.rejects(create(deck,{...pptScope,actor:bob,workspaceId:foreign.id},guard,signal),/NOT_FOUND/);
  await generatedImage(repo,{action:"save",input:{...input,expectedVersion:image.version},dataBase64},scope,guard);
  await assert.rejects(create({...deck,outputPath:"other.pptx"},pptScope,guard,signal),/NOT_FOUND/);
});
test("通用 PPT：生成真实可编辑文字、表格、图表和讲稿，支持宽屏与标准屏",async()=>{
  for(const aspectRatio of ["16:9","4:3"] as const){
    const bytes=await renderPresentation({...deck(),aspectRatio},new AbortController().signal),entries=await unpack(bytes);
    assert.equal([...entries.keys()].filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name)).length,3);
    assert.match(entries.get("ppt/slides/slide1.xml")!,/DSH 智能体平台/);assert.match(entries.get("ppt/slides/slide2.xml")!,/<a:tbl>/);
    assert.ok([...entries].some(([name,xml])=>/^ppt\/charts\/chart\d+\.xml$/.test(name)&&xml.includes("<c:barChart>")));assert.match(entries.get("ppt/notesSlides/notesSlide1.xml")!,/介绍系统背景/);
    assert.ok([...entries.keys()].some(name=>name.endsWith(".xlsx")),"Chart has editable workbook");
    assert.match(entries.get("ppt/presentation.xml")!,new RegExp(aspectRatio==="16:9"?'cx="12192000"':'cx="9144000"'));
    for(const [name,xml]of entries)if(name.endsWith(".rels"))assert.doesNotMatch(xml,/TargetMode="External"/);
  }
});
test("通用 PPT：只接受结构化内容与内嵌图片，拒绝越界、脚本、URL 和宿主路径",async()=>{
  const base=pptFixture();for(const outputPath of ["../x.pptx","C:/x.pptx","/x.pptx","x.html"])assert.equal(PresentationCreate.safeParse({...base,outputPath}).success,false);
  for(const element of [{type:"text",text:"bad",x:95,y:0,w:10,h:10},{type:"image",x:0,y:0,w:10,h:10,data:"https://example.com/image.png"},{type:"text",text:"bad",x:0,y:0,w:10,h:10,script:"evil"}])
    assert.equal(PresentationCreate.safeParse({...base,slides:[{elements:[element]}]}).success,false);
  const image="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
  const bytes=await renderPresentation({...deck(),slides:[{elements:[{type:"image",x:10,y:10,w:50,h:50,data:image}]}]},new AbortController().signal);
  assert.ok([...(await unpack(bytes)).keys()].some(name=>name.startsWith("ppt/media/")));
  await assert.rejects(renderPresentation({...deck(),slides:[{elements:[{type:"image",x:10,y:10,w:50,h:50,data:"data:image/png;base64,YQ=="}]}]},new AbortController().signal),/Invalid embedded image/);
  const abort=new AbortController();abort.abort();await assert.rejects(renderPresentation(deck(),abort.signal));
});
test("通用 PPT：保存、幂等、版本冲突、租户隔离、取消与会话文件关联",async t=>{
  const {db,pg}=await serviceDatabase("workspace");t.after(()=>pg.close());const blobs=new MemoryBlobs(),repo=new WorkspaceRepository(db,blobs),workspace=await repo.ensure(alice),create=pptCreator(repo);
  const scope={actor:alice,workspaceId:workspace.id,sessionId:randomUUID(),runId:randomUUID(),attempt:1,leaseId:randomUUID(),workerId:"test",tool:"presentation.create" as const,leaseExpiresAt:new Date(Date.now()+30000).toISOString()};
  let allowed=true;const guard=async()=>{if(!allowed)throw Error("LEASE_LOST");};const signal=new AbortController().signal;
  const first=await create(pptFixture(),scope,guard,signal),puts=blobs.puts;
  assert.deepEqual(await create(pptFixture(),scope,guard,signal),first);assert.equal(blobs.puts,puts);
  const download=await repo.download(alice,workspace.id,first.file.path,first.file.version);assert.ok((await unpack(Buffer.from(download.dataBase64,"base64"))).has("ppt/presentation.xml"));
  for(const actor of [bob,otherTenant])await assert.rejects(repo.download(actor,workspace.id,first.file.path,first.file.version),/NOT_FOUND/);
  assert.equal((await repo.sessionFiles(alice,workspace.id,scope.sessionId,{limit:20})).items[0]!.path,first.file.path);
  await assert.rejects(create({...pptFixture(),title:"changed"},scope,guard,signal),/VERSION_CONFLICT/);
  const second=await create({...pptFixture(),expectedVersion:first.file.version,title:"changed"},scope,guard,signal);assert.notEqual(first.file.version,second.file.version);
  allowed=false;await assert.rejects(create(pptFixture(),scope,guard,signal),/LEASE_LOST/);
  assert.equal((await repo.get(alice,workspace.id)).fileCount,1);
});
