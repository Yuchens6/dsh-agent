// Lossless image-slide export; independent of DSH and all model APIs.
import {createRequire} from 'node:module';
import {readFile,mkdir,access} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import sharp from 'sharp';
const PptxGenJS=createRequire(import.meta.url)('pptxgenjs');
const folder=dirname(fileURLToPath(import.meta.url));
const {values}=parseArgs({options:{project:{type:'string'},output:{type:'string'}}});
if(!values.project||!/^[\w-]{1,80}$/.test(values.project))throw Error('--project required');
const root=join(folder,'runs',values.project),manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
if(manifest.state!=='complete')throw Error('Wait for the image run to complete');
const plan=JSON.parse(await readFile(join(root,'plan.json'),'utf8'));
const output=values.output?resolve(values.output):join(root,manifest.topic+'-课件预览.pptx');
try{await access(output);throw Error('Output already exists; choose another filename');}catch(e){if(e.code!=='ENOENT')throw e;}
const pptx=new PptxGenJS();pptx.layout='LAYOUT_WIDE';pptx.title=manifest.topic+'课件';pptx.author='PPT-Workflow';
pptx.subject='完整页面预览图合成；图片保留原始像素，文字在页面图内。';
for(let i=0;i<manifest.pages;i++){
  const path=join(root,'pages',`page-${String(i+1).padStart(2,'0')}.png`);
  const {width,height}=await sharp(path).metadata();
  const scale=Math.min((40/3)/width,7.5/height),w=width*scale,h=height*scale;
  const slide=pptx.addSlide();slide.background={color:'F5F0E6'};
  slide.addImage({path,x:((40/3)-w)/2,y:(7.5-h)/2,w,h,altText:plan.pages[i].title});
  slide.addNotes(plan.pages[i].title+'\n\n'+plan.pages[i].copy);
}
await mkdir(dirname(output),{recursive:true});await pptx.writeFile({fileName:output,compression:true});console.log(output);
