import { createRequire } from "node:module";
// Upstream 4.x publishes CJS declarations alongside its ESM entry; select CJS explicitly.
const PptxGenJS:typeof import("pptxgenjs").default=createRequire(import.meta.url)("pptxgenjs");
import { PresentationDeck, type SourceCrop } from "@dsh-agent/contracts";

/** In-memory OOXML generation. Never accepts paths, URLs, scripts or library option bags. */
export async function renderPresentation(raw:PresentationDeck,signal:AbortSignal,
  resolveImage?: (path: string, version: string, crop?: SourceCrop) => Promise<string>):Promise<Buffer>{
  const deck=PresentationDeck.parse(raw);signal.throwIfAborted();
  const frames=new Map(deck.imageFrames?.map(frame=>[frame.name,frame]));
  const pptx=new PptxGenJS();
  const width=deck.aspectRatio==="16:9"?13.333333:10,height=7.5;
  pptx.defineLayout({name:"DSH",width:deck.aspectRatio==="16:9"?40/3:10,height});pptx.layout="DSH";
  pptx.title=deck.title;pptx.author="DSH";pptx.subject=deck.title;
  pptx.theme={headFontFace:deck.theme.fontFace,bodyFontFace:deck.theme.fontFace};
  for(const data of deck.slides){
    signal.throwIfAborted();const slide=pptx.addSlide();slide.background={color:data.background??deck.theme.background};
    if(data.notes)slide.addNotes(data.notes);
    for(const element of data.elements){
      const item=element.type==="framedImage"
        ? {...frames.get(element.frame)!, type:"imageRef" as const, fit:"contain" as const, path:element.path, version:element.version}
        : element;
      const box={x:item.x*width/100,y:item.y*height/100,w:item.w*width/100,h:item.h*height/100};
      if(item.type==="text"||item.type==="bullets"){
        const options={...box,fontFace:deck.theme.fontFace,fontSize:item.fontSize,color:item.color??deck.theme.foreground,bold:item.bold,align:item.align,margin:0,breakLine:false,fit:"shrink" as const,valign:"top" as const};
        if(item.type==="text")slide.addText(item.text,options);
        else slide.addText(item.items.map(text=>({text,options:{bullet:{indent:item.fontSize},breakLine:true}})),options);
      }else if(item.type==="shape")slide.addShape(pptx.ShapeType[item.shape],{...box,fill:{color:item.fill??deck.theme.accent},line:{color:item.line??item.fill??deck.theme.accent}});
      else if(item.type==="table")slide.addTable(item.rows.map((row,index)=>row.map(text=>({text,options:index===0&&item.header?{bold:true,color:"FFFFFF",fill:{color:deck.theme.accent}}:{color:deck.theme.foreground}}))),
        {...box,fontFace:deck.theme.fontFace,fontSize:item.fontSize,border:{type:"solid",pt:0.5,color:"CBD5E1"},margin:4,autoPage:false});
      else if(item.type==="chart")slide.addChart(pptx.ChartType[item.chart],item.series.map(series=>({name:series.name,labels:item.categories,values:series.values})),
        {...box,showLegend:item.series.length>1,showTitle:false,showValue:item.chart==="pie",chartColors:[deck.theme.accent,"0D9488","F59E0B","9333EA"]});
      else if (item.type === "imageRef") {
        if (!resolveImage) throw new Error("Workspace image resolver required");
        const data = await resolveImage(item.path, item.version, "sourceCrop" in item ? item.sourceCrop : undefined);
        if (item.fit === "contain") {
          // Workspace image references always resolve to validated PNG data URLs.
          const header = Buffer.from(data.slice(data.indexOf(",") + 1, data.indexOf(",") + 33), "base64");
          const pixelWidth = header.readUInt32BE(16), pixelHeight = header.readUInt32BE(20);
          const scale = Math.min(box.w / pixelWidth, box.h / pixelHeight);
          const w = pixelWidth * scale, h = pixelHeight * scale;
          slide.addImage({data, x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h});
        } else {
          slide.addImage({...box, data});
        }
      } else {
        const comma=item.data.indexOf(","),bytes=Buffer.from(item.data.slice(comma+1),"base64"),png=item.data.startsWith("data:image/png;");
        if(bytes.toString("base64")!==item.data.slice(comma+1)||!(png?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):bytes[0]===255&&bytes[1]===216&&bytes[2]===255))throw new Error("Invalid embedded image");
        slide.addImage({...box,data:item.data});
      }
    }
  }
  const bytes=Buffer.from(await pptx.write({outputType:"nodebuffer",compression:true}) as Buffer);
  signal.throwIfAborted();return bytes;
}
