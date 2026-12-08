import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
import type { residentExecutor } from "./resident-executor.js";

// Stop local writers before the server's ownership window can expire. A failed
// renewal never extends the last confirmed window, and never retries a user turn.
export async function maintainSessionAffinity(
  renew:(ids:string[],signal:AbortSignal)=>Promise<{sessionIds:string[];ttlMs:number}>,
  pool:Pick<ReturnType<typeof residentExecutor>,"sessionIds"|"retire">,signal:AbortSignal,
  health:(value:boolean)=>void,
){
  let deadline=0,healthy=false;
  const expire=()=>{if(!healthy)return;healthy=false;health(false);void pool.retire(pool.sessionIds()).catch(()=>{});};
  const timer=setInterval(()=>{if(performance.now()>=deadline)expire();},100);timer.unref();
  try{
    while(!signal.aborted){
      const ids=pool.sessionIds(),began=performance.now();let delay=1000;
      try{
        const result=await renew(ids,signal);
        if(!Number.isFinite(result.ttlMs) || result.ttlMs<10000)throw new Error("Invalid session ownership window");
        const until=began+result.ttlMs-Math.min(5000,result.ttlMs/3);
        if(performance.now()>=until)throw new Error("Session renewal arrived too late");
        await pool.retire(ids.filter(id=>!result.sessionIds.includes(id)));
        if(signal.aborted)break;
        if(performance.now()>=until)throw new Error("Session renewal window elapsed during retirement");
        deadline=until;healthy=true;health(true);delay=Math.min(5000,result.ttlMs/4);
      }catch{if(performance.now()>=deadline)expire();}
      await pause(delay,undefined,{signal}).catch(()=>{});
    }
  }finally{clearInterval(timer);health(false);await pool.retire(pool.sessionIds());}
}
