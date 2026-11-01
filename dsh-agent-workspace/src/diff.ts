import type { FileDiff } from "@dsh-agent/contracts";
type Line = {text:string;noNewline:boolean};
type Row = FileDiff["lines"][number];
function split(text:string):Line[] {
  if(!text)return [];
  const values=text.split("\n"),ended=values.at(-1)==="";
  if(ended)values.pop();
  return values.map((text,i)=>({text,noNewline:!ended && i===values.length-1}));
}
const same=(a:Line,b:Line)=>a.text===b.text && a.noNewline===b.noNewline;
// Bounded LCS. Large edit regions fall back to an explicitly labeled replacement,
// never unbounded quadratic allocation. CR is preserved; final newline is significant.
export function textDiff(before:string,after:string):Omit<FileDiff,"change"> {
  const a=split(before),b=split(after);let prefix=0,suffix=0;
  while(prefix<a.length && prefix<b.length && same(a[prefix]!,b[prefix]!))prefix++;
  while(suffix<a.length-prefix && suffix<b.length-prefix && same(a[a.length-suffix-1]!,b[b.length-suffix-1]!))suffix++;
  const rows:Row[]=[];let old=1,next=1,addedLines=0,removedLines=0;
  const emit=(kind:"context"|"added"|"removed",line:Line)=>{
    rows.push({kind,text:line.text,noNewline:line.noNewline,oldLine:kind==="added"?null:old++,newLine:kind==="removed"?null:next++});
    if(kind==="added")addedLines++;if(kind==="removed")removedLines++;
  };
  for(let i=0;i<prefix;i++)emit("context",a[i]!);
  const x=a.slice(prefix,a.length-suffix),y=b.slice(prefix,b.length-suffix);
  const coarse=(x.length+1)*(y.length+1)>1_000_000;
  if(coarse){for(const line of x)emit("removed",line);for(const line of y)emit("added",line);}
  else {
    const width=y.length+1,table=new Uint32Array((x.length+1)*width);
    for(let i=x.length-1;i>=0;i--)for(let j=y.length-1;j>=0;j--)
      table[i*width+j]=same(x[i]!,y[j]!)?1+table[(i+1)*width+j+1]!:Math.max(table[(i+1)*width+j]!,table[i*width+j+1]!);
    let i=0,j=0;
    while(i<x.length || j<y.length){
      if(i<x.length && j<y.length && same(x[i]!,y[j]!)){emit("context",x[i++]!);j++;}
      else if(i<x.length && (j===y.length || table[(i+1)*width+j]!>=table[i*width+j+1]!))emit("removed",x[i++]!);
      else emit("added",y[j++]!);
    }
  }
  for(let i=a.length-suffix;i<a.length;i++)emit("context",a[i]!);
  // Three context lines around each change; never silently hide changed lines.
  const selected=new Uint8Array(rows.length);
  for(let i=0;i<rows.length;i++)if(rows[i]!.kind!=="context")for(let j=Math.max(0,i-3);j<=Math.min(rows.length-1,i+3);j++)selected[j]=1;
  const visible:Row[]=[];let inGap=false;
  for(let i=0;i<rows.length;i++){
    if(selected[i]){visible.push(rows[i]!);inGap=false;}
    else if(!inGap){visible.push({kind:"gap",text:"…",oldLine:null,newLine:null,noNewline:false});inGap=true;}
  }
  return {lines:addedLines || removedLines?visible.slice(0,2000):[],addedLines,removedLines,algorithm:coarse?"coarse":"lcs",truncated:visible.length>2000};
}
