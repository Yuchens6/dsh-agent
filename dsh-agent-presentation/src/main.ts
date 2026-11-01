import { z } from "zod";
import { flushTelemetry } from "@dsh-agent/observability";
import { createPresentationApp } from "./app.js";
import { PresentationJobs } from "./jobs.js";
import { isolatedRenderer } from "./runner.js";
const env=z.object({WORKSPACE_PRESENTATION_SECRET:z.string().min(32),PPTAGENT_RUNTIME:z.string().min(1),
  HOST:z.enum(["127.0.0.1","0.0.0.0"]).default("127.0.0.1"),PORT:z.coerce.number().int().min(1).max(65535).default(8093)}).parse(process.env);
const runner=isolatedRenderer(env.PPTAGENT_RUNTIME,"/var/lib/dsh-presentation/jobs");
await runner.ready();
const jobs=new PresentationJobs(runner.render);
const app=createPresentationApp({jobs,secret:env.WORKSPACE_PRESENTATION_SECRET,ready:runner.ready,logger:true});
await app.listen({host:env.HOST,port:env.PORT});
let stopping=false;
async function stop(){if(stopping)return;stopping=true;await app.close();await flushTelemetry();}
process.once("SIGTERM",()=>void stop());process.once("SIGINT",()=>void stop());
