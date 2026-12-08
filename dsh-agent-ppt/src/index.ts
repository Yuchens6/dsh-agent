import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-tools";
import { PresentationCreate, type PresentationExportResult } from "@dsh-agent/contracts";
import { z } from "zod";
export const name="dsh-ppt";
export const inject=["tools"];
export interface Config { validate?: (input:PresentationCreate)=>string|undefined; create:(input:PresentationCreate,signal:AbortSignal)=>Promise<z.infer<typeof PresentationExportResult>> }
export function pageDesignIssue(deck:PresentationCreate, inspectedPages:ReadonlyMap<string,string>): string|undefined {
  const used = new Set<string>();
  for (const [index, slide] of deck.slides.entries()) {
    const ref = slide.pageReference;
    if (!ref || inspectedPages.get(ref.path) !== ref.version || used.has(ref.path))
      return `Slide ${index+1}: supply its own full-page PNG path/version after successful image_inspect in page-layout mode.`;
    used.add(ref.path);
    if (!slide.elements.some(e => ["text","bullets","chart","table"].includes(e.type)))
      return `Slide ${index+1}: rebuild the slide copy or data as editable PowerPoint objects.`;
    if (slide.elements.some(e => (e.type === "imageRef" || e.type === "framedImage") && e.path === ref.path &&
        (e.type === "framedImage" || !e.sourceCrop || (e.sourceCrop.w === 100 && e.sourceCrop.h === 100))))
      return `Slide ${index+1}: crop only artwork from the page reference, then rebuild its text and geometry.`;
  }
}
// Host supplies authorized persistence. The plugin never grants local filesystem or shell access.
export function apply(ctx:Context,config:Config){
  const parameters=z.toJSONSchema(PresentationCreate);delete parameters.$schema;
  ctx.effect(()=>ctx.tools.register({name:"presentation_create",
    description:"Create and save an editable PPTX from structured slides. Text, bullets, tables, charts, shapes and inline PNG/JPEG images are supported. For generated images use type=imageRef, path and version from image_generate with x/y/w/h. To reconstruct a page design, supply pageReference on the slide. Use imageRef.sourceCrop={x,y,w,h} in source-image percentages for an artwork-only crop and put it at the destination x/y/w/h. Rebuild text and simple shapes as native objects. For repeated layouts define named imageFrames once ({name,x,y,w,h}) and use {type:framedImage,frame,path,version} on each slide; the renderer centers the image proportionally within that slot. Set fit=contain on an imageRef to center the entire image at its natural aspect ratio within that box. All x/y/w/h coordinates are percentages (0-100) of the slide; keep each element within the canvas. Colors are six-digit RGB without #. Use expectedVersion=null for a new outputPath, or the exact current file version to replace it. No host paths, HTML, scripts or remote image URLs. Use short titles that fit their text column. Reserve vertical space for every title line before positioning the subtitle; keep accent rules outside the title box. Keep labels and exact counts in editable text or shapes, especially when generated art is schematic. Returns saved file metadata; quality is an unreviewed draft. This tool needs neither PPTAgent nor a vision model.",
    parameters,output:{schema:{type:"string"},render:(_args,value)=>[{type:"text",text:String(value)}]},
    async execute(args,exec){exec.signal.throwIfAborted();const input=PresentationCreate.parse(args);
      const issue=config.validate?.(input);
      if(issue)return JSON.stringify({error:"PAGE_DESIGN_REQUIRED",hint:issue});
      return JSON.stringify(await config.create(input,exec.signal));}
  }));
}
