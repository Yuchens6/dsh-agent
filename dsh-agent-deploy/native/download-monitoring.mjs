// Fixed official releases only. Bounded parallel ranges support slow native downloads.
import { mkdir, stat, open, rename } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { root } from "./platform.mjs";
const releases=[
  {dir:"prometheus-3.15.0",name:"prometheus-3.15.0.windows-amd64.zip",url:"https://github.com/prometheus/prometheus/releases/download/v3.15.0/prometheus-3.15.0.windows-amd64.zip",size:114650144,hash:"5d333b385557d9adc2ff015d13da9809baccc52fb800a82d1e5c94b79258f87e"},
  {dir:"jaeger-2.22.0",name:"jaeger-2.22.0-windows-amd64.zip",url:"https://github.com/jaegertracing/jaeger/releases/download/v2.22.0/jaeger-2.22.0-windows-amd64.zip",size:64972765,hash:"0fe3343c49e44e3c1e86846767286a3d7d16c8f89fff6e285e7e5a8bd34442c8"},
];
async function hash(path){const digest=createHash("sha256");for await(const part of createReadStream(path))digest.update(part);return digest.digest("hex");}
async function download(spec){
  const dir=resolve(root,".tools",spec.dir),path=resolve(dir,spec.name);await mkdir(dir,{recursive:true});
  if((await stat(path).catch(()=>null))?.size===spec.size && await hash(path)===spec.hash){console.log(spec.dir+": verified archive already available");return;}
  const chunk=4*1024*1024,count=Math.ceil(spec.size/chunk);let next=0,done=0;
  async function worker(){while(next<count){const index=next++,start=index*chunk,end=Math.min(spec.size-1,start+chunk-1),part=path+".part"+index;
    if((await stat(part).catch(()=>null))?.size!==end-start+1){
      const response=await fetch(spec.url,{headers:{range:`bytes=${start}-${end}`},signal:AbortSignal.timeout(120000)});
      if(response.status!==206 || response.headers.get("content-range")!==`bytes ${start}-${end}/${spec.size}` || !response.body){await response.body?.cancel();throw new Error("Unexpected range response");}
      await pipeline(Readable.fromWeb(response.body),createWriteStream(part));
      if((await stat(part)).size!==end-start+1)throw new Error("Incomplete download range");
    }
    done++;console.log(`${spec.dir}: ${done}/${count} verified-size ranges`);
  }}
  await Promise.all(Array.from({length:8},worker));
  const merged=path+".verified",out=await open(merged,"w");
  try{for(let i=0;i<count;i++)for await(const part of createReadStream(path+".part"+i))await out.write(part);}finally{await out.close();}
  if(await hash(merged)!==spec.hash)throw new Error("SHA-256 mismatch; archive not promoted");
  await rename(merged,path);console.log(spec.dir+": official SHA-256 verified");
}
try{for(const release of releases)await download(release);}
catch{console.error("Monitoring download incomplete. Partial ranges retained for retry; no unverified archive executed.");process.exitCode=1;}
