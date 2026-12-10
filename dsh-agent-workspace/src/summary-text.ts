import yauzl from "yauzl";
import { PPTX_MEDIA_TYPE, HTML_COURSEWARE_MEDIA_TYPE } from "@dsh-agent/contracts";
const limit=65_536;
function entities(text:string){return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,(_all,key:string)=>{
  if(key.startsWith("#")){const n=key[1]?.toLowerCase()==="x"?parseInt(key.slice(2),16):Number(key.slice(1));return n>0 && n<=0x10ffff && !(n>=0xd800 && n<=0xdfff)?String.fromCodePoint(n):"\uFFFD";}
  return ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" "} as Record<string,string>)[key.toLowerCase()]??"";
});}
function stripHtmlText(fragment: string): string {
  const withoutCode = fragment
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  return entities(withoutCode.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}
function extractHtmlCoursewareText(bytes: Uint8Array): { content: string; partial: boolean } {
  const html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const blocks = [...html.matchAll(/<!--cw-slide-start-->([\s\S]*?)<!--cw-slide-end-->/g)];
  const lines: string[] = [];
  if (blocks.length > 0) {
    blocks.forEach((match, index) => {
      const text = stripHtmlText(match[1]!);
      if (text) lines.push(`幻灯片 ${index + 1}: ${text}`);
    });
  } else {
    const fallback = stripHtmlText(html);
    if (fallback) lines.push(fallback);
  }
  if (!lines.length) throw new Error("No slide text");
  let content = lines.join("\n").slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(content)) content = content.slice(0, -1);
  return { content, partial: true };
}
export async function summaryText(bytes:Uint8Array,mediaType:string):Promise<{content:string;partial:boolean}> {
  if(mediaType==="text/plain; charset=utf-8"){
    const decoded=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
    if(decoded.length<=limit)return {content:decoded,partial:false};
    let content=decoded.slice(0,limit);
    if(/[\uD800-\uDBFF]$/.test(content))content=content.slice(0,-1);
    return {content,partial:true};
  }
  if(mediaType===HTML_COURSEWARE_MEDIA_TYPE)return extractHtmlCoursewareText(bytes);
  if(mediaType!==PPTX_MEDIA_TYPE)throw new Error("Unsupported summary format");
  // Only slide text. Never extract files, resolve URLs, parse entities or execute macros.
  return new Promise((resolve,reject)=>yauzl.fromBuffer(Buffer.from(bytes),{lazyEntries:true,validateEntrySizes:true},(error,zip)=>{
    if(error || !zip){reject(new Error("Invalid presentation"));return;}
    const slides:Array<{number:number;text:string}>=[];let count=0,total=0,done=false;
    const timer=setTimeout(()=>fail(),5000);
    function fail(){if(done)return;done=true;clearTimeout(timer);zip!.close();reject(new Error("Presentation extraction unavailable"));}
    zip.on("error",fail);zip.on("entry",entry=>{
      if(++count>4096){fail();return;}
      const match=/^ppt\/slides\/slide(\d+)\.xml$/.exec(entry.fileName);
      if(!match){zip.readEntry();return;}
      if(entry.uncompressedSize>1024*1024 || total+entry.uncompressedSize>8*1024*1024){fail();return;}
      total+=entry.uncompressedSize;
      zip.openReadStream(entry,(err,stream)=>{
        if(err || !stream){fail();return;}const chunks:Buffer[]=[];let size=0;
        stream.on("error",fail);stream.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>entry.uncompressedSize){stream.destroy();fail();}else chunks.push(chunk);});
        stream.on("end",()=>{if(done)return;const xml=Buffer.concat(chunks).toString("utf8");
          const text=[...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(m=>entities(m[1]!)).join(" ");
          slides.push({number:Number(match[1]),text});zip.readEntry();});
      });
    });
    zip.on("end",()=>{if(done)return;done=true;clearTimeout(timer);zip.close();
      const text=slides.sort((a,b)=>a.number-b.number).map(s=>`幻灯片 ${s.number}: ${s.text}`).join("\n");
      if(!slides.length || !slides.some(s=>s.text.trim())){reject(new Error("No slide text"));return;}
      // Mark slide-text summaries partial: they omit images, layout and speaker notes.
      let content=text.slice(0,limit);if(/[\uD800-\uDBFF]$/.test(content))content=content.slice(0,-1);
      resolve({content,partial:true});
    });zip.readEntry();
  }));
}
