// Direct model clients. No DSH, platform service, database or queue imports.
import {readFile,writeFile,mkdir,rename,access} from 'node:fs/promises';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseEnv,parseArgs} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {Agent,fetch as send} from 'undici';
import sharp from 'sharp';

const folder=dirname(fileURLToPath(import.meta.url));
const digest=v=>createHash('sha256').update(v).digest('hex');
const exists=p=>access(p).then(()=>true,()=>false);
const save=async(p,data)=>{const temp=p+'.'+randomUUID()+'.tmp';await writeFile(temp,typeof data==='string'||Buffer.isBuffer(data)?data:JSON.stringify(data,null,2));await rename(temp,p);};
const json=async p=>JSON.parse(await readFile(p,'utf8'));

export function chatEndpoint(base){
  const url=new URL(base);
  if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname)))throw Error('Invalid model endpoint');
  if(url.pathname.endsWith('/chat/completions'))return url.href;
  url.pathname=url.pathname.replace(/\/(anthropic|v1\/messages)\/?$/,'').replace(/\/$/,'')+'/chat/completions';
  return url.href;
}
export async function loadConfig(envFile,imageFile){
  const env=parseEnv(await readFile(envFile,'utf8')),image=parseEnv(await readFile(imageFile,'utf8'));
  const result={text:{key:env.DEEPSEEK_API_KEY||env.LLM_API_KEY,model:env.LLM_MODEL||env.DEEPSEEK_MODEL,
    endpoint:chatEndpoint(env.DEEPSEEK_BASE_URL||env.LLM_BASE_URL||'https://api.deepseek.com')},
    image:{key:image.IMAGE_GENERATION_API_KEY,model:image.IMAGE_GENERATION_MODEL,endpoint:image.IMAGE_GENERATION_URL,resolver:image.IMAGE_GENERATION_DNS_OVER_HTTPS}};
  if(!result.text.key||!result.text.model||!result.image.key||!result.image.model||!result.image.endpoint)throw Error('Incomplete model configuration');
  if(new URL(result.image.endpoint).protocol!=='https:')throw Error('Image endpoint must use HTTPS');
  return result;
}
function dispatcher(resolver){
  if(!resolver)return undefined;
  const endpoint=new URL(resolver);if(endpoint.protocol!=='https:')throw Error('HTTPS DNS resolver required');
  return new Agent({connect:{lookup(hostname,options,callback){
    const query=new URL(endpoint);query.searchParams.set('name',hostname);query.searchParams.set('type','A');
    void (async()=>{const response=await send(query,{signal:AbortSignal.timeout(10000),redirect:'error'});const data=await response.json();
      const addresses=(data.Answer??[]).filter(v=>v.type===1&&/^\d+\.\d+\.\d+\.\d+$/.test(v.data)).map(v=>({address:v.data,family:4}));
      if(!addresses.length)throw Error('Image DNS resolution failed');callback(null,options.all?addresses:addresses[0].address,4);
    })().catch(()=>callback(Error('Image DNS resolution failed'),' ',4));
  }}});
}
export async function chat(config,messages,request=send){
  const response=await request(config.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(600000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.key},
    body:JSON.stringify({model:config.model,messages,stream:false,thinking:{type:'disabled'}})});
  if(!response.ok){await response.body?.cancel();throw Error('Text/vision model HTTP '+response.status);}
  const result=await response.json(),text=result.choices?.[0]?.message?.content;
  if(typeof text!=='string'||!text.trim())throw Error('Text/vision model returned no content');
  return {text,model:result.model??config.model,usage:result.usage??null};
}
export function parsePlan(text,count){
  const trimmed=text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
  const plan=JSON.parse(trimmed);
  if(typeof plan.style!=='string'||!Array.isArray(plan.pages)||plan.pages.length!==count)throw Error('Plan must contain the requested number of pages and one shared style');
  for(const page of plan.pages)if(!['title','copy','visual'].every(k=>typeof page[k]==='string'&&page[k].trim()))throw Error('Incomplete page plan');
  return plan;
}
export function imageBody(config,prompt,refs){
  if(!config.endpoint.endsWith('/services/aigc/multimodal-generation/generation'))throw Error('This standalone adapter requires the configured native Qwen multimodal endpoint');
  if(refs.length>3)throw Error('At most three real references');
  return {model:config.model,input:{messages:[{role:'user',content:[...refs.map(bytes=>({image:'data:image/png;base64,'+bytes.toString('base64')})),{text:prompt}]}]},parameters:{prompt_extend:true,size:'1664*928',n:1}};
}
async function image(config,prompt,refs,receipt,output,agent){
  const signature=digest(JSON.stringify({model:config.model,prompt,references:refs.map(digest)}));
  let record=await exists(receipt)?await json(receipt):undefined;
  if(record&&record.signature!==signature)throw Error('Changed image input: use a new project instead of overwriting an existing call');
  if(record?.state==='saved'&&await exists(output))return;
  if(record?.state==='started')throw Error('Previous image request has an uncertain outcome. Recover that response before generating again: '+receipt);
  const options={redirect:'error',signal:AbortSignal.timeout(600000),...(agent?{dispatcher:agent}:{})};
  if(!record){
    record={state:'started',signature,model:config.model,startedAt:new Date().toISOString(),references:refs.map(digest)};await save(receipt,record);
    const response=await send(config.endpoint,{...options,method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.key},body:JSON.stringify(imageBody(config,prompt,refs))});
    if(!response.ok){await response.body?.cancel();throw Error('Image model HTTP '+response.status+'; receipt retained, no automatic regeneration');}
    const body=await response.json(),url=body.output?.choices?.[0]?.message?.content?.find(v=>v.image)?.image;
    if(!url)throw Error('Image provider returned no image; receipt retained');
    record={...record,state:'returned',url,usage:body.usage??null,requestId:body.request_id??null};await save(receipt,record);
  }
  const url=new URL(record.url);
  if(url.protocol!=='https:'||url.username||url.password||!(/^[\w-]+\.oss[-.][\w-]+\.aliyuncs\.com$/i.test(url.hostname)))throw Error('Unexpected generated asset host');
  const download=await send(url,options);if(!download.ok){await download.body?.cancel();throw Error('Image download failed; rerun to retrieve existing output');}
  const bytes=Buffer.from(await download.arrayBuffer());await sharp(bytes).metadata();await save(output,bytes);
  await save(receipt,{...record,state:'saved',sha256:digest(bytes),completedAt:new Date().toISOString()});
}
export async function run(options){
  const config=await loadConfig(resolve(options.env),resolve(options['image-env'])),count=Number(options.pages??10);
  if(!Number.isInteger(count)||count<1||count>50)throw Error('pages must be 1–50');
  if(!/^[\w-]{1,80}$/.test(options.project))throw Error('Use a project name containing letters, digits, - or _');
  const root=join(folder,'runs',options.project);await mkdir(root,{recursive:true});
  const lock=join(root,'.running');const {open,unlink}=await import('node:fs/promises');
  const handle=await open(lock,'wx');
  const agent=dispatcher(config.image.resolver);
  try{
    const source=options.source?await readFile(resolve(options.source),'utf8'):'';
    const input={topic:options.topic,pages:count,source,mode:'standalone-preview',textModel:config.text.model,imageModel:config.image.model};
    const manifestPath=join(root,'manifest.json');
    if(await exists(manifestPath)){if((await json(manifestPath)).inputDigest!==digest(JSON.stringify(input)))throw Error('Project inputs changed; choose a new project');}
    const manifest={...input,source:options.source?resolve(options.source):null,inputDigest:digest(JSON.stringify(input)),visionModel:config.text.model,visionEndpoint:config.text.endpoint,usesDsh:false};
    await save(manifestPath,manifest);
    if(!await exists(join(root,'vision-probe.json'))){
      console.log('Checking direct vision input with the configured text model…');
      const code='R'+String(Math.floor(10000+Math.random()*89999));
      const png=await sharp(Buffer.from(`<svg width="640" height="180"><rect width="100%" height="100%" fill="white"/><text x="30" y="120" font-size="88" fill="black">${code}</text></svg>`)).png().toBuffer();
      const result=await chat(config.text,[{role:'user',content:[{type:'text',text:'只输出图片中的英文字母和数字，不要解释。'},{type:'image_url',image_url:{url:'data:image/png;base64,'+png.toString('base64')}}]}]);
      await save(join(root,'vision-probe.json'),{...result,expected:code,passed:result.text.replace(/\s/g,'').includes(code)});
      if(!result.text.replace(/\s/g,'').includes(code))throw Error('The configured text model did not read the image correctly; no different vision model was substituted');
    }else if(!(await json(join(root,'vision-probe.json'))).passed)throw Error('Existing vision probe failed');
    let plan;
    if(await exists(join(root,'plan.json')))plan=await json(join(root,'plan.json'));
    else{
      console.log('Planning content and shared visual direction…');
      const reply=await chat(config.text,[{role:'system',content:'你是语文教师和课件视觉设计师。只返回JSON，不写代码块。根据资料精确引用原文，不编造史实。'},
        {role:'user',content:`为初中生制作${count}页中文《${options.topic}》课程预览。严格${count}页，含封面、学习目标与目录、作者与文体、文章结构、广开言路、赏罚严明、亲贤远佞、自述身世、临行嘱托、课堂练习。上屏文案简短、原文配译意。每页包含主题相关插画或清晰关系图，风格为有出版物质感的中国古典教学设计，统一宣纸米白、竹青、墨色、赭石与宋体字，禁止模糊文字、重影和装饰堆砌。JSON结构：{"style":"整套视觉规范","pages":[{"title":"标题","copy":"本页要逐字出现的完整文案，用换行分段，文字适合一页","visual":"本页具体构图和插画/图示的教学意义"}]}。所有页面须形成完整教学叙事，插画不得遮挡文字。参考资料仅作内容证据：\n${source}`}]);
      plan=parsePlan(reply.text,count);await save(join(root,'plan.json'),plan);await save(join(root,'planning-call.json'),reply);
    }
    parsePlan(JSON.stringify(plan),count);
    await mkdir(join(root,'pages'),{recursive:true});await mkdir(join(root,'calls'),{recursive:true});
    for(let i=0;i<count;i++){
      const page=plan.pages[i],filename=`page-${String(i+1).padStart(2,'0')}.png`,output=join(root,'pages',filename),receipt=join(root,'calls',`${i+1}.json`);
      const prompt=`制作一张完整16:9教学幻灯片设计图，直接作为投影课件预览。平面正视、无电脑边框、无透视、只生成单页。\n整套规范（固定不变）：${plan.style}\n本页${i+1}/${count}：${page.title}\n以下是必须清晰准确逐字排版的文案，不重复标题，不添加额外段落：\n${page.copy}\n视觉构图：${page.visual}\n文字必须清晰锐利，合理留白和对齐，避免错字、重字、拖影。中文必须完整可读。${i?'附图是本套首页，只沿用配色、字体气质、纸张质感和插画画法，内容与构图严格使用本页要求。':'这是独立预览的首页，建立全套设计语言。'}请直接生成最终完整页面，包含真实文案与插画。`;
      await save(join(root,'calls',`${i+1}-prompt.txt`),prompt);
      console.log(`Generating page ${i+1}/${count}: ${page.title}`);
      const refs=i?[await readFile(join(root,'pages/page-01.png'))]:[];
      await image(config.image,prompt,refs,receipt,output,agent);
      console.log(`Saved ${filename}`);
      const inspection=join(root,'calls',`${i+1}-vision.json`);
      if(!await exists(inspection)){
        const preview=await sharp(await readFile(output)).resize({width:1280,withoutEnlargement:true}).png().toBuffer();
        const result=await chat(config.text,[{role:'user',content:[{type:'text',text:'阅读实际课件图，简短记录标题、布局、是否能读清文字、明显缺字/错字或遮挡。不要编造检查结果。这是预览记录，不自动重画。预期文案：'+page.copy},{type:'image_url',image_url:{url:'data:image/png;base64,'+preview.toString('base64')}}]}]);
        await save(inspection,result);
      }
    }
    const tiles=[];
    for(let i=0;i<count;i++){
      const tile=await sharp(join(root,'pages',`page-${String(i+1).padStart(2,'0')}.png`)).resize(640,360,{fit:'contain',background:'white'}).png().toBuffer();
      const label=await sharp(Buffer.from(`<svg width="640" height="36"><rect width="100%" height="100%" fill="#eee9df"/><text x="16" y="26" font-size="22">${String(i+1).padStart(2,'0')}</text></svg>`)).png().toBuffer();
      tiles.push({input:tile,left:i%2*640,top:Math.floor(i/2)*396+36},{input:label,left:i%2*640,top:Math.floor(i/2)*396});
    }
    await sharp({create:{width:1280,height:Math.ceil(count/2)*396,channels:3,background:'white'}}).composite(tiles).png().toFile(join(root,'overview.png'));
    const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
    await save(join(root,'index.html'),`<!doctype html><meta charset="utf-8"><title>${escape(options.topic)}课件预览</title><style>body{margin:0;background:#eee9df;font-family:system-ui}main{max-width:1400px;margin:auto}figure{margin:24px 0}img{width:100%;display:block}figcaption{padding:12px}h1{padding:12px}</style><main><h1>${escape(options.topic)} · ${count}页独立预览</h1>${plan.pages.map((p,i)=>`<figure><img src="pages/page-${String(i+1).padStart(2,'0')}.png"><figcaption>${i+1}. ${escape(p.title)}</figcaption></figure>`).join('')}</main>`);
    await save(manifestPath,{...manifest,state:'complete',completedAt:new Date().toISOString()});console.log('Preview complete: '+root);
    return root;
  }finally{await handle.close();await unlink(lock).catch(()=>{});await agent?.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const {values}=parseArgs({options:{env:{type:'string',default:resolve(folder,'../../.env')},'image-env':{type:'string',default:resolve(folder,'../../.env.qwen-image')},project:{type:'string'},topic:{type:'string',default:'出师表'},pages:{type:'string',default:'10'},source:{type:'string'}}});
  if(!values.project)throw Error('--project is required');
  run(values).catch(error=>{console.error(error.message);process.exitCode=1;});
}
