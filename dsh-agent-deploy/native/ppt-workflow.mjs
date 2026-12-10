// Publish a separate operator-managed preset. Never replaces ppt-agent.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { root,state,serviceEnvironment } from "./platform.mjs";
import { postgres } from "../../dsh-agent-catalog/dist/database.js";
import { CatalogRepository } from "../../dsh-agent-catalog/dist/repository.js";
import { AgentDefinition } from "../../dsh-agent-contracts/dist/index.js";
if(process.argv.length!==3 || process.argv[2]!=="--publish")throw new Error("Use --publish after installing workflow dependencies and building services");
const env=await serviceEnvironment("catalog");
if(!env.CATALOG_STUDIO_DATABASE_URL)throw new Error("Native catalog writer required");
const definition=AgentDefinition.parse(JSON.parse(await readFile(resolve(root,"dsh-agent-catalog/definitions/ppt-workflow-agent.v4.json"),"utf8")));
const connection=postgres(env.CATALOG_STUDIO_DATABASE_URL);
try{await new CatalogRepository(connection.db).publish(definition,"local-dev",false);}
finally{await connection.close();}
await mkdir(resolve(state,"test-reports"),{recursive:true});
const report={id:definition.id,version:definition.version,name:definition.name,publishedAt:new Date().toISOString()};
await writeFile(resolve(state,"test-reports/ppt-workflow-publication.json"),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
