import { PresentationCreate } from "@dsh-agent/contracts";
export function pptFixture(){return PresentationCreate.parse({title:"项目介绍",outputPath:"outputs/项目介绍.pptx",expectedVersion:null,slides:[
  {notes:"介绍系统背景和目标。",elements:[{type:"shape",shape:"rect",x:0,y:0,w:100,h:100,fill:"172B4D"},
    {type:"text",text:"DSH 智能体平台",x:8,y:18,w:84,h:16,fontSize:40,color:"FFFFFF",bold:true},
    {type:"bullets",items:["原生工具调用","工作区文件隔离","可编辑 PPT 输出"],x:8,y:48,w:84,h:36,color:"FFFFFF",fontSize:24}]},
  {elements:[{type:"text",text:"服务职责",x:6,y:5,w:88,h:12,fontSize:32,bold:true},
    {type:"table",x:6,y:25,w:88,h:55,fontSize:18,rows:[["服务","职责"],["DSH","内容生成与工具执行"],["工作区","版本管理与文件下载"]]}]},
  {elements:[{type:"text",text:"演示数据（非实际指标）",x:6,y:5,w:88,h:12,fontSize:30},
    {type:"chart",chart:"bar",x:8,y:25,w:84,h:62,categories:["A","B","C"],series:[{name:"样例",values:[10,20,15]}]}]},
]});}
