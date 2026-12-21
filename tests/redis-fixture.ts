import type { TestContext } from "node:test";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "redis";

export async function isolatedRedis(t: TestContext) {
  const server = createServer();
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  const port = (server.address() as {port:number}).port;
  await new Promise<void>(resolve => server.close(()=>resolve()));
  const directory = await mkdtemp(join(tmpdir(),"dsh-redis-test-"));
  const proc = spawn(process.env.REDIS_SERVER_BIN!,["--bind","127.0.0.1","--port",String(port),"--save","","--appendonly","no"],
    {cwd: directory, windowsHide:true, stdio:"ignore"});
  const url = "redis://127.0.0.1:"+port;
  const client = createClient({url,socket:{reconnectStrategy:n=>n<40?75:false}}).on("error",()=>{});
  t.after(async () => {
    if(client.isOpen) client.destroy();
    if(proc.exitCode===null){const exit=once(proc,"exit");proc.kill();await exit;}
    await rm(directory,{recursive:true,force:true,maxRetries:3});
  });
  await client.connect();
  return { url, client };
}
