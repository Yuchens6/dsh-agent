import {TeachingState} from "@dsh-agent/contracts";
import type {ProjectLedger} from "@dsh-agent/database";
import type {decisions} from "./quality.js";
export type Counts=Awaited<ReturnType<typeof decisions>>;
type Header=Pick<TeachingState,"application"|"scope">&{layout:2;counts:Counts};

export function readProject(ledger:ProjectLedger){
  const binding=ledger.binding as Partial<Header>;
  const shared={revision:ledger.revision,nodes:ledger.entries("node"),tasks:ledger.entries("task")};
  if(binding.layout!==2)return {state:TeachingState.parse({...binding,...shared}),counts:undefined};
  const {scope,application,counts}=binding;
  const feedback=ledger.entries("feedback").map(row=>{
    const {id,artifactId,...other}=row as {id:string;artifactId:string};
    return {...other,ticketId:id,id:artifactId};
  });
  return {counts,state:TeachingState.parse({...shared,scope,application,
    evidence:ledger.entries("evidence"),classes:ledger.entries("class"),
    points:ledger.entries("point"),feedback,approvals:ledger.entries("approval")})};
}
export function header(state:TeachingState,counts:Counts):Header{
  return {layout:2,application:state.application,scope:state.scope,counts};
}
export function rows(s:TeachingState){
  return {nodes:s.nodes,tasks:s.tasks,collections:{
    class:s.classes,evidence:s.evidence,point:s.points??[],approval:s.approvals??[],
    feedback:(s.feedback??[]).map(({ticketId,id,...ticket})=>({...ticket,artifactId:id,id:ticketId}))
  }};
}
