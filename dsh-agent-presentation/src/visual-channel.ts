import type { VisualRequest } from "./visual-model.js";

export const VISUAL_PREFIX="DSH_VISUAL_REQUEST ";
// One request per slide, sequential; no URL, headers or credentials cross this channel.
export function visualChannel(request:VisualRequest|undefined,slides:number,signal:AbortSignal,
  respond:(line:string)=>void,fail:()=>void){
  let buffer=Buffer.alloc(0),busy=false,count=0,noise=0,failed=false;
  const stop=()=>{if(!failed){failed=true;fail();}};
  return (chunk:Buffer)=>{
    if(failed || signal.aborted)return;
    buffer=Buffer.concat([buffer,chunk]);
    if(buffer.length>12*1024*1024){stop();return;}
    let at:number;
    while((at=buffer.indexOf(10))>=0){
      const line=buffer.subarray(0,at).toString("utf8");buffer=buffer.subarray(at+1);
      if(!line.startsWith(VISUAL_PREFIX)){noise+=Buffer.byteLength(line)+1;if(noise>256*1024)stop();continue;}
      if(!request || busy || ++count>slides){stop();return;}
      let body:unknown;try{body=JSON.parse(line.slice(VISUAL_PREFIX.length));}catch{stop();return;}
      busy=true;
      void request(body,signal).then(result=>{if(!failed&&!signal.aborted)respond(JSON.stringify(result)+"\n");}).catch(stop).finally(()=>{busy=false;});
    }
  };
}
