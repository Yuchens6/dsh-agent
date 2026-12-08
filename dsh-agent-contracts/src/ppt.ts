import { z } from "zod";
import { WorkspacePath } from "./workspace-path.js";
const text=z.string().max(16000).refine(v=>v.isWellFormed()&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v));
const color=z.string().regex(/^[0-9a-fA-F]{6}$/);
const box={x:z.number().min(0).max(100),y:z.number().min(0).max(100),w:z.number().positive().max(100),h:z.number().positive().max(100)};
const frameName=z.string().trim().min(1).max(80);
function outsideSlide(value:{x:number;y:number;w:number;h:number}){
  return value.x+value.w>100.001 || value.y+value.h>100.001;
}
const sourceCrop = z.object(box).strict().refine(value => !outsideSlide(value), "Crop exceeds source image");
export type SourceCrop = z.infer<typeof sourceCrop>;
const font={fontSize:z.number().min(8).max(96).default(20),color:color.optional(),bold:z.boolean().default(false),align:z.enum(["left","center","right"]).default("left")};
const element=z.discriminatedUnion("type",[
  z.object({type:z.literal("text"),...box,...font,text}).strict(),
  z.object({type:z.literal("bullets"),...box,...font,items:z.array(text).min(1).max(40)}).strict(),
  z.object({type:z.literal("shape"),...box,shape:z.enum(["rect","roundRect","ellipse","line"]),fill:color.optional(),line:color.optional()}).strict(),
  z.object({type:z.literal("table"),...box,fontSize:font.fontSize,rows:z.array(z.array(text).min(1).max(16)).min(1).max(40),header:z.boolean().default(true)}).strict(),
  z.object({type:z.literal("chart"),...box,chart:z.enum(["bar","line","pie"]),categories:z.array(text).min(1).max(40),
    series:z.array(z.object({name:text,values:z.array(z.number().finite()).min(1).max(40)}).strict()).min(1).max(8)}).strict(),
  z.object({type:z.literal("imageRef"),...box,sourceCrop:sourceCrop.optional().describe("Rectangle of the source PNG in percentages of its original width and height. Only these pixels are embedded."),fit:z.enum(["contain","stretch"]).optional(),path:WorkspacePath,version:z.uuid()}).strict(),
  z.object({type:z.literal("framedImage"),frame:frameName,path:WorkspacePath,version:z.uuid()}).strict(),
  z.object({type:z.literal("image"),...box,data:z.string().max(4*1024*1024).regex(/^data:image\/(?:png|jpeg);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)}).strict(),
]).superRefine((value,ctx)=>{
  if(value.type!=="framedImage" && outsideSlide(value))ctx.addIssue({code:"custom",message:"Element extends outside slide"});
  if(value.type==="table"&&value.rows.some(row=>row.length!==value.rows[0]!.length))ctx.addIssue({code:"custom",message:"Table rows must have equal column counts"});
  if(value.type==="chart"&&(value.series.some(s=>s.values.length!==value.categories.length)||(value.chart==="pie"&&value.series.length!==1)))ctx.addIssue({code:"custom",message:"Chart category/series mismatch"});
});
export const PresentationDeck=z.object({title:text,aspectRatio:z.enum(["16:9","4:3"]).default("16:9"),
  imageFrames:z.array(z.object({name:frameName,...box}).strict().refine(frame=>!outsideSlide(frame),"Frame extends outside slide")).max(80).optional(),
  theme:z.object({fontFace:z.string().min(1).max(100).default("Microsoft YaHei"),background:color.default("FFFFFF"),foreground:color.default("172B4D"),accent:color.default("2563EB")}).strict().default({fontFace:"Microsoft YaHei",background:"FFFFFF",foreground:"172B4D",accent:"2563EB"}),
  slides:z.array(z.object({pageReference:z.object({path:WorkspacePath,version:z.uuid()}).strict().optional().describe("The complete slide design PNG used as this slide’s blueprint; metadata only."),elements:z.array(element).min(1).max(80),notes:text.optional(),background:color.optional()}).strict()).min(1).max(50),
}).strict().superRefine((deck,ctx)=>{
  const names=new Set<string>();
  deck.imageFrames?.forEach((frame,i)=>{
    if(names.has(frame.name))ctx.addIssue({code:"custom",path:["imageFrames",i,"name"],message:"Duplicate image frame name"});
    names.add(frame.name);
  });
  deck.slides.forEach((slide,s)=>slide.elements.forEach((item,i)=>{
    if(item.type==="framedImage"&&!names.has(item.frame))ctx.addIssue({code:"custom",path:["slides",s,"elements",i,"frame"],message:"Unknown image frame"});
  }));
});
export type PresentationDeck=z.infer<typeof PresentationDeck>;
