import { jwtVerify } from "jose";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { FileSummaryFinish } from "@dsh-agent/contracts";
import { WorkspaceError } from "./errors.js";
import type { FileSummaries } from "./summaries.js";
export function registerSummaryApi(app:FastifyInstance,queue:FileSummaries,secret:string){
  const key=new TextEncoder().encode(secret);if(key.length<32)throw new Error("Summary service secret requires 32 bytes");
  app.register(async routes=>{
    routes.addHook("onRequest",async req=>{
      try{
        const header=req.headers.authorization;if(!header?.startsWith("Bearer "))throw new Error();
        const {payload}=await jwtVerify(header.slice(7),key,{algorithms:["HS256"],issuer:"dsh-agent-file-summary",audience:"dsh-agent-workspace-summary",requiredClaims:["iat","exp"],maxTokenAge:"30s"});
        if(payload.exp!-payload.iat!>30)throw new Error();
      }catch{throw new WorkspaceError(401,"UNAUTHENTICATED");}
    });
    routes.post("/claim",async req=>{z.object({}).strict().parse(req.body);z.object({}).strict().parse(req.query);return queue.claim();});
    routes.post("/finish",async req=>{z.object({}).strict().parse(req.query);return queue.finish(FileSummaryFinish.parse(req.body));});
  },{prefix:"/summary/v1"});
}
