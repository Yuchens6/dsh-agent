import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { state, root, ports } from "./paths.mjs";
const services=["api","chat","workspace","catalog","run-control","quota","audit","knowledge","runtime-dsh","stream","web"];
export async function observabilityEnvironment(name) {
  let config;
  try {config=JSON.parse(await readFile(resolve(state,"observability.json"),"utf8"));}
  catch(error){if(error.code==="ENOENT")return {};throw error;}
  if(!services.includes(name))return {};
  if(typeof config.secrets[name]!=="string" || config.secrets[name].length<32)throw new Error("Missing observability credential");
  return {OBS_ENABLED:"true",OBS_SERVICE_NAME:"dsh-agent-"+name,OBS_METRICS_SECRET:config.secrets[name],
    OBS_LOG_DIR:resolve(state,"observability/logs"),OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:"http://127.0.0.1:4318/v1/traces"};
}
async function setup(){
  await access(resolve(state,"settings.json"));
  const dir=resolve(state,"observability");await mkdir(dir,{recursive:true,mode:0o700});
  let config;try{config=JSON.parse(await readFile(resolve(state,"observability.json"),"utf8"));}catch(error){if(error.code!=="ENOENT")throw error;config={secrets:{}};}
  for(const name of services)config.secrets[name]??=randomBytes(32).toString("hex");
  await writeFile(resolve(state,"observability.json"),JSON.stringify(config,null,2)+"\n",{mode:0o600});
  const jobs=[];
  for(const name of services){
    const path=resolve(dir,name+".token");await writeFile(path,config.secrets[name],{mode:0o600});
    jobs.push({job_name:"dsh-"+name,metrics_path:"/observability/metrics",follow_redirects:false,
      authorization:{type:"Bearer",credentials_file:path},static_configs:[{targets:[`127.0.0.1:${ports[name]}`]}]});
  }
  const platform = JSON.parse(await readFile(resolve(state, "platform.json"), "utf8"));
  for (const name of ["chat", "run-control", "workspace"]) {
    const key = name.toUpperCase().replaceAll("-", "_") + "_METRICS_SECRET";
    const credential = platform.secrets[key];
    if (typeof credential !== "string" || credential.length < 32) throw new Error("Missing business metrics credential: " + name);
    const path = resolve(dir, name + "-business.token");
    await writeFile(path, credential, { mode: 0o600 });
    jobs.push({ job_name: "dsh-" + name + "-business", metrics_path: "/metrics", follow_redirects: false,
      authorization: { type: "Bearer", credentials_file: path },
      static_configs: [{ targets: ["127.0.0.1:" + ports[name]] }] });
  }
  await writeFile(resolve(dir,"prometheus.yaml"),JSON.stringify({global:{scrape_interval:"5s",scrape_timeout:"3s",evaluation_interval:"5s"},
    rule_files:["http-rules.yaml","alerts.yaml"].map(file => resolve(root,"dsh-agent-deploy/monitoring",file)),scrape_configs:jobs},null,2)+"\n",{mode:0o600});
  const jaeger={extensions:{jaeger_storage:{backends:{local:{memory:{max_traces:5000}}}},jaeger_query:{storage:{traces:"local"},http:{endpoint:"127.0.0.1:16686"}}},
    receivers:{otlp:{protocols:{http:{endpoint:"127.0.0.1:4318"},grpc:{endpoint:"127.0.0.1:4317"}}}},processors:{batch:{timeout:"1s",send_batch_size:128,send_batch_max_size:256}},
    exporters:{jaeger_storage_exporter:{trace_storage:"local"}},service:{extensions:["jaeger_storage","jaeger_query"],pipelines:{traces:{receivers:["otlp"],processors:["batch"],exporters:["jaeger_storage_exporter"]}},telemetry:{logs:{level:"warn"},metrics:{level:"none"}}}};
  await writeFile(resolve(dir,"jaeger.yaml"),JSON.stringify(jaeger,null,2)+"\n",{mode:0o600});
  console.log("Observability configuration ready; per-service credentials remain private.");
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{if(process.argv[2]!=="setup")throw new Error("Expected setup");await setup();}
  catch{console.error("Observability setup failed; private configuration retained.");process.exitCode=1;}
}
