import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { jwtVerify } from "jose";
import { z } from "zod";
import { PresentationJobInput,PresentationJobPoll } from "@dsh-agent/contracts";
import { instrumentHttp, requestLogging } from "@dsh-agent/observability";
import { PresentationJobs,PresentationError } from "./jobs.js";

export function createPresentationApp(options:{jobs:PresentationJobs;secret:string;ready:()=>Promise<void>;logger?:boolean}) {
  const key=new TextEncoder().encode(options.secret);if(key.length<32)throw new Error("Presentation secret too short");
  const app=Fastify({bodyLimit:1536*1024,genReqId:()=>randomUUID(),logController:requestLogging(),
    logger:options.logger?{redact:["req.headers.authorization","req.headers.cookie"]}:false});
  instrumentHttp(app,"dsh-agent-presentation");
  app.setErrorHandler((error,req,reply)=>{
    const status=error instanceof PresentationError?error.statusCode:error instanceof z.ZodError?400:
      error instanceof Error && "statusCode" in error && typeof error.statusCode==="number"?error.statusCode:500;
    reply.code(status).send({error:{code:error instanceof PresentationError?error.code:status<500?"INVALID_REQUEST":"PRESENTATION_FAILED",requestId:req.id}});
  });
  app.addHook("onSend",async(req,reply)=>{reply.header("cache-control","no-store").header("x-request-id",req.id);});
  app.get("/health/live",async()=>({status:"ok"}));
  app.get("/health/ready",async(_req,reply)=>{try{await options.ready();return{status:"ok"};}catch{return reply.code(503).send({status:"unavailable"});}});
  app.register(async routes=>{
    routes.addHook("onRequest",async req=>{
      try {
        const header=req.headers.authorization;if(!header?.startsWith("Bearer "))throw new Error();
        const {payload}=await jwtVerify(header.slice(7),key,{algorithms:["HS256"],issuer:"dsh-agent-workspace",audience:"dsh-agent-presentation",requiredClaims:["iat","exp"],maxTokenAge:"30s"});
        if(payload.exp!-payload.iat!>30)throw new Error();
      }catch{throw new PresentationError(401,"UNAUTHENTICATED");}
      z.object({}).strict().parse(req.query);
    });
    routes.post("/jobs",async(req,reply)=>{await options.ready();return reply.code(202).send(options.jobs.start(PresentationJobInput.parse(req.body)));});
    routes.post("/jobs/poll",async req=>options.jobs.poll(PresentationJobPoll.parse(req.body)));
    routes.get("/metrics",async()=>options.jobs.metrics());
  },{prefix:"/internal/v1"});
  const timer=setInterval(()=>options.jobs.sweep(),1000);timer.unref();
  app.addHook("onClose",async()=>{clearInterval(timer);options.jobs.close();});
  return app;
}
