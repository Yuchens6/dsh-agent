import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, writeFile, rm, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import type { Renderer } from "./jobs.js";
import type { VisualRequest } from "./visual-model.js";
import { visualChannel } from "./visual-channel.js";

// Runtime is a dedicated, administrator-owned, secret-free /opt tree, NOT the platform repo/home.
// Entire child process tree runs with a private mount/network/PID namespace. No host fallback.
export function isolatedRenderer(runtime:string, jobsRoot:string,visual?:VisualRequest) {
  const root=resolve(runtime), jobs=resolve(jobsRoot);
  if(process.platform!=="linux" || !/^\/opt\/dsh-pptagent-[A-Za-z0-9_-]+$/.test(root) || jobs!=="/var/lib/dsh-presentation/jobs") throw new Error("Linux isolated runtime paths required");
  async function ready() {
    if(await realpath(root)!==root || await realpath(jobs)!==jobs)throw new Error("Symlink runtime paths refused");
    await access("/usr/bin/bwrap",constants.X_OK);await access(join(root,"venv/bin/python"),constants.X_OK);
    await access(join(root,"skill/scripts/pptagent_runtime/core.py"));await access(join(root,"bridge.py"));
    await access(join(root,".runtime-ready"));
    if(visual)await access(join(root,".visual-broker-v1"));
    const info=await lstat(root);if(info.uid!==0 || (info.mode&0o022)!==0)throw new Error("Runtime must be root owned and not group/world writable");
  }
  const render:Renderer=async(input,signal)=>{
    await ready();signal.throwIfAborted();
    const dir=await mkdtemp(join(jobs,"job-"));
    try {
      await mkdir(join(dir,"slides"));
      await writeFile(join(dir,"answer.pptx"),Buffer.alloc(0),{mode:0o600});
      await writeFile(join(dir,"task.json"),JSON.stringify({slides:input.html.length,aspect_ratio:input.input.aspectRatio,language:"zh",visual_review:!!visual}),{mode:0o600});
      for(let i=0;i<input.html.length;i++)await writeFile(join(dir,"slides",`slide${String(i+1).padStart(2,"0")}.html`),input.html[i]!,{mode:0o600});
      const args=["--die-with-parent","--unshare-all","--new-session","--cap-drop","ALL","--clearenv",
        "--ro-bind","/usr","/usr","--symlink","usr/bin","/bin","--symlink","usr/lib","/lib","--symlink","usr/lib64","/lib64",
        "--dir","/etc","--ro-bind","/etc/fonts","/etc/fonts","--ro-bind","/etc/ld.so.cache","/etc/ld.so.cache",
        "--proc","/proc","--dev","/dev","--size","268435456","--tmpfs","/tmp","--size","268435456","--tmpfs","/work",
        "--ro-bind",join(dir,"slides"),"/input/slides","--ro-bind",join(dir,"task.json"),"/input/task.json",
        "--dir","/output","--bind",join(dir,"answer.pptx"),"/output/answer.pptx","--ro-bind",root,root,"--chdir","/work",
        "--setenv","PATH","/usr/bin:/bin","--setenv","LANG","C.UTF-8","--setenv","HOME","/tmp",
        "--setenv","PLAYWRIGHT_BROWSERS_PATH",join(root,"browsers"),"--setenv","PYTHONDONTWRITEBYTECODE","1",
        join(root,"venv/bin/python"),"-I",join(root,"bridge.py"),join(root,"skill/scripts")];
      await new Promise<void>((done,reject)=>{
        const child=spawn("/usr/bin/bwrap",args,{detached:true,stdio:["pipe","pipe","pipe"],env:{PATH:"/usr/bin:/bin"}});
        const modelStop=new AbortController();
        let output=0,aborted=false;
        const kill=()=>{aborted=true;modelStop.abort();if(child.pid)try{process.kill(-child.pid,"SIGKILL");}catch{/* already exited */}};
        const timer=setTimeout(kill,180_000);signal.addEventListener("abort",kill,{once:true});
        if(signal.aborted)kill();
        const drain=(chunk:Buffer)=>{output+=chunk.length;if(output>256*1024)kill();};
        child.stdout.on("data",visualChannel(visual,input.html.length,modelStop.signal,line=>{child.stdin.write(line);},kill));child.stderr.on("data",drain);
        child.stdin.on("error",kill);
        child.once("error",error=>{modelStop.abort();clearTimeout(timer);signal.removeEventListener("abort",kill);reject(error);});
        child.once("close",code=>{modelStop.abort();clearTimeout(timer);signal.removeEventListener("abort",kill);if(code===0&&!aborted)done();else reject(new Error("PPTAgent conversion failed"));});
      });
      const file=join(dir,"answer.pptx"),info=await lstat(file);
      if(!info.isFile() || info.isSymbolicLink())throw new Error("Invalid artifact");
      return await readFile(file);
    } finally {
      // dir is exclusively allocated by mkdtemp under the validated dedicated jobs root.
      const suffix=relative(jobs,dir);
      if(!suffix || suffix.startsWith("..") || isAbsolute(suffix))throw new Error("Unsafe cleanup target");
      await rm(dir,{recursive:true,force:true});
    }
  };
  return {ready,render};
}
