import { allowedTool } from "./memory.js";
import { fork } from "node:child_process";
import { startOperation, recordDiagnostic, diagnostic } from "@dsh-agent/observability";
import { fileURLToPath } from "node:url";
import { ChildMessage } from "./protocol.js";
import type { Executor } from "./worker.js";
import { RuntimeError } from "./client.js";
import type { ModelRetry } from "./retry.js";
import type { ModelCatalog } from "./model-catalog.js";
import { MODEL_OUTPUT_MAX_CHARS } from "@dsh-agent/contracts";

export function processExecutor(config: { apiKey: string; baseUrl: string; maxToolCalls: number; modelRetry?: ModelRetry; modelCatalog?: ModelCatalog;attachmentRoot?:string;sessionRoot?:string }): Executor {
  return async (input, tool, signal, reportUsage = async () => {}, reportProgress = async () => {}) => {
    signal.throwIfAborted();
    const env: Record<string, string> = {};
    for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH", "LANG", "LC_ALL"]) {
      if (process.env[name]) env[name] = process.env[name]!;
    }
    const child = fork(fileURLToPath(new URL("../dist/child.js", import.meta.url)), [], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env, execArgv: ["--max-old-space-size=1024"],
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json",
    });
    return new Promise<string>((resolve, reject) => {
      let finished = false, output: string | undefined, failed = false, active = false, lastId = 0;
      let failureCode = "EXECUTION_FAILED";
      let usageActive = false, lastUsageId = 0;
      let progressActive = false, lastProgressId = 0, progressBytes = 0;
      let diagnosticCount=0;
      const models=new Map<number,ReturnType<typeof startOperation>>();
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (finished) return;
        child.kill("SIGTERM");
        killTimer ??= setTimeout(() => child.kill("SIGKILL"), 1000);
      };
      const fail = () => { failed = true; stop(); };
      signal.addEventListener("abort", fail, { once: true });
      child.on("error", error=>{diagnostic("dsh.spawn",error);fail();});
      child.on("message", raw => {
        const parsed = ChildMessage.safeParse(raw);
        if (failed || output !== undefined || !parsed.success) { fail(); return; }
        const message = parsed.data;
        if(message.kind==="diagnostic"){if(++diagnosticCount>16){fail();return;}recordDiagnostic("dsh.child",message.detail,{runId:input.runId});return;}
        if (message.kind === "failed") { failureCode = message.code ?? "EXECUTION_FAILED"; fail(); return; }
        if (message.kind === "result") {
          if (active || usageActive || progressActive || output !== undefined) { fail(); return; }
          output = message.output; stop(); return;
        }
        if (message.kind === "progress") {
          if(message.report.kind==="text")models.get(message.report.call)?.firstText();
          if (progressActive || active || usageActive || message.id !== lastProgressId + 1) { fail(); return; }
          progressBytes += message.report.kind === "text" ? Buffer.byteLength(message.report.text) : 0;
          if (progressBytes > MODEL_OUTPUT_MAX_CHARS * 8) { fail(); return; }
          lastProgressId = message.id; progressActive = true;
          void reportProgress(message.report).then(() => {
            progressActive = false;
            if (!finished && !failed && child.connected) child.send({ kind: "progress-ack", id: message.id }, error => { if (error) fail(); });
          }, () => { progressActive = false; fail(); });
          return;
        }
        if (message.kind === "usage") {
          if(message.report.phase==="started") {models.get(message.report.call)?.end(true);models.set(message.report.call,startOperation("model.call",{"run.id":input.runId,"model.call":message.report.call}));}
          else {models.get(message.report.call)?.end();models.delete(message.report.call);}
          if (usageActive || active || progressActive || message.id !== lastUsageId + 1 || message.id > input.definition.execution.maxTurns * 2) { fail(); return; }
          lastUsageId = message.id; usageActive = true;
          void reportUsage(message.report).then(() => {
            usageActive = false;
            if (!finished && !failed && child.connected) child.send({ kind: "usage-ack", id: message.id }, error => { if (error) fail(); });
          }, () => { usageActive = false; fail(); });
          return;
        }
        if (active || usageActive || progressActive || message.id !== lastId + 1 || message.id > config.maxToolCalls || !allowedTool(input, message.call)) { fail(); return; }
        lastId = message.id; active = true;
        void tool(message.call).then(result => {
          active = false;
          if (!finished && !failed && child.connected) child.send({ kind: "tool-result", id: message.id, result }, error => { if (error) fail(); });
        }, () => { active = false; fail(); });
      });
      // close 也覆盖启动失败（可能只有 error，没有 exit），且此时通信通道已经关闭。
      child.once("close", () => {
        for(const model of models.values())model.end(true);models.clear();
        finished = true; clearTimeout(killTimer); signal.removeEventListener("abort", fail);
        if (!failed && !signal.aborted && output !== undefined) resolve(output);
        else reject(new RuntimeError(failureCode));
      });
      if (signal.aborted) fail();
      else child.send({ kind: "start", input, ...config }, error => { if (error) fail(); });
    });
  };
}
