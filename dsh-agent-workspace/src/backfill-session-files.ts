import pg from "pg";
import { backfillSessionFiles } from "./session-files-backfill.js";
const workspaceUrl=process.env.SESSION_FILES_WORKSPACE_DATABASE_URL,runUrl=process.env.SESSION_FILES_RUN_CONTROL_DATABASE_URL;
if(!workspaceUrl || !runUrl)throw new Error("SESSION_FILES_WORKSPACE_DATABASE_URL and SESSION_FILES_RUN_CONTROL_DATABASE_URL are required");
const workspace=new pg.Pool({connectionString:workspaceUrl,max:1,connectionTimeoutMillis:3000,statement_timeout:30000});
const runs=new pg.Pool({connectionString:runUrl,max:1,connectionTimeoutMillis:3000,statement_timeout:30000});
try{console.log(JSON.stringify(await backfillSessionFiles(workspace,runs)));}
catch{console.error("Session file backfill failed; verify migration, database access and retry. No file contents were changed.");process.exitCode=1;}
finally{await Promise.all([workspace.end(),runs.end()]);}
