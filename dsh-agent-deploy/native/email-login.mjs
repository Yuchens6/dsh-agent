// Explicit native Keycloak email setup. No SMTP credential is exposed to the web service.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile, access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { state, root, settings } from "./platform.mjs";
import { createMailConfiguration, describeMailConfiguration, MailConfigurationError } from "../../dsh-agent-iam/mail-providers.mjs";
// Compatibility export for callers of the original Aliyun-only adapter.
export { aliyunSmtp } from "../../dsh-agent-iam/mail-providers.mjs";
const save = (name, value) => writeFile(resolve(state,name),JSON.stringify(value,null,2)+"\n",{mode:0o600});
export const emailPolicy = {
  "code-alphabet":"0123456789","code-length":"6","code-lifetime":"300",
  "resend-cooldown":"60","issuance-limit":"5","issuance-limit-window":"900",
  "ip-trust-enabled":"false","device-trust-enabled":"false","user-role":""
};
export async function iamAdmin() {
  const config = await settings();
  const response = await fetch("http://127.0.0.1:8081/realms/master/protocol/openid-connect/token",{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),
    body:new URLSearchParams({grant_type:"password",client_id:"admin-cli",username:config.admin.username,password:config.admin.password})
  });
  assert.equal(response.status,200,"Local IAM administrator login failed");
  const {access_token} = await response.json();
  return async (path,method="GET",data) => {
    assert.ok(path === "" || path.startsWith("/"));
    const reply = await fetch("http://127.0.0.1:8081/admin/realms/agent-local"+path,{
      method,redirect:"error",signal:AbortSignal.timeout(20000),
      headers:{authorization:`Bearer ${access_token}`,...(data === undefined ? {} : {"content-type":"application/json"})},
      ...(data === undefined ? {} : {body:JSON.stringify(data)})
    });
    if (!reply.ok) { await reply.body?.cancel(); throw new Error(`IAM operation failed: ${method} ${path.split("?")[0]} HTTP ${reply.status}`); }
    if (reply.status === 204 || reply.status === 201) { await reply.body?.cancel(); return null; }
    return reply.json();
  };
}
export async function provisionFlow(admin, alias, clientId, policy=emailPolicy) {
  const flows = await admin("/authentication/flows");
  if (!flows.some(f=>f.alias === alias)) await admin("/authentication/flows","POST",{
    alias,description:"DSH managed verified-email passwordless login v1",providerId:"basic-flow",topLevel:true,builtIn:false
  });
  const flow = (await admin("/authentication/flows")).find(f=>f.alias === alias);
  assert.equal(flow.description,"DSH managed verified-email passwordless login v1","Refusing to modify an unmanaged flow");
  let executions = await admin(`/authentication/flows/${alias}/executions`);
  const providers = ["auth-username-form","dsh-verified-email-otp"];
  assert.ok(executions.every(e=>providers.includes(e.providerId)),"Unexpected execution in managed flow");
  for (const provider of providers) {
    if (!executions.some(e=>e.providerId === provider)) await admin(`/authentication/flows/${alias}/executions/execution`,"POST",{provider});
  }
  executions = await admin(`/authentication/flows/${alias}/executions`);
  assert.deepEqual(executions.map(e=>e.providerId),providers,"Email flow order mismatch");
  for (const e of executions) await admin(`/authentication/flows/${alias}/executions`,"PUT",{...e,requirement:"REQUIRED"});
  const otp = executions[1];
  if (otp.authenticationConfig) await admin(`/authentication/config/${otp.authenticationConfig}`,"PUT",{alias:alias+"-policy",config:policy});
  else await admin(`/authentication/executions/${otp.id}/config`,"POST",{alias:alias+"-policy",config:policy});
  const template = JSON.parse(await readFile(resolve(root,"dsh-agent-iam/realm-local.json"),"utf8")).clients[0];
  const representation = {...template,clientId,name:"DSH email code login",description:"DSH managed email client v1",
    authenticationFlowBindingOverrides:{browser:flow.id}};
  const clients = await admin(`/clients?clientId=${encodeURIComponent(clientId)}`);
  assert.ok(clients.length <= 1);
  if (clients.length) {
    assert.equal(clients[0].description,representation.description,"Refusing to overwrite unmanaged client");
    await admin(`/clients/${clients[0].id}`,"PUT",representation);
  } else await admin("/clients","POST",representation);
  return {flowId:flow.id,clientId:(await admin(`/clients?clientId=${encodeURIComponent(clientId)}`))[0].id};
}
export async function readMailConfiguration(requestedProvider, { read = readFile, directory = state } = {}) {
  // Explicit local selection is a recovery operation; do not inspect cloud credentials.
  if (requestedProvider === "local") return createMailConfiguration({}, "local");
  if (requestedProvider !== undefined && !["resend","aliyun"].includes(requestedProvider))
    throw new MailConfigurationError("MAIL_CONFIG_INVALID", "MAIL_PROVIDER");
  let source;
  try { source = await read(resolve(directory,"mail.env"),"utf8"); }
  catch (e) {
    // Backward compatibility only if the unified file does not exist. Never mask malformed config or access errors.
    if (e.code !== "ENOENT" || requestedProvider !== "aliyun") throw e;
    source = await read(resolve(directory,"aliyun-mail.env"),"utf8");
  }
  return createMailConfiguration(parseEnv(source),requestedProvider);
}
export async function configure(mode) {
  // Validate all credentials before any IAM writes. Validation never sends a message.
  const configuration = await readMailConfiguration(mode);
  const { smtp } = configuration; mode = configuration.provider;
  if (mode === "local") {
    const response = await fetch("http://127.0.0.1:8025/readyz",{signal:AbortSignal.timeout(3000)});
    assert.equal(response.status,200,"Start Mailpit before enabling local email login");
  }
  const admin = await iamAdmin(), realm = await admin("");
  try { await access(resolve(state,"mail-realm-backup.json")); }
  catch (e) { if(e.code !== "ENOENT") throw e; await save("mail-realm-backup.json",{smtpServer:realm.smtpServer ?? {},bruteForceProtected:realm.bruteForceProtected,
    failureFactor:realm.failureFactor,permanentLockout:realm.permanentLockout,waitIncrementSeconds:realm.waitIncrementSeconds,maxFailureWaitSeconds:realm.maxFailureWaitSeconds}); }
  await provisionFlow(admin,"dsh-email-login-v1","agent-web-email");
  await admin("","PUT",{smtpServer:smtp,bruteForceProtected:true,failureFactor:5,permanentLockout:false,waitIncrementSeconds:60,maxFailureWaitSeconds:900});
  const config = await settings(); config.emailLoginEnabled = true; config.mailMode = mode; await save("platform.json",config);
  console.log(`Email login configured (${mode}); external delivery NOT tested. Existing users, passwords, roles and default password flow unchanged. Restart web only when enabling the login entry for the first time.`);
}
async function prepare() {
  try { await access(resolve(state,"mail-login.json")); }
  catch (e) { if(e.code !== "ENOENT") throw e; await save("mail-login.json",{mailpitUsername:"local",mailpitPassword:randomBytes(24).toString("base64url")}); }
  console.log("Mailpit credentials ready in private .local/native/mail-login.json; not printed.");
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, provider] = process.argv.slice(2);
    if (command === "prepare") await prepare();
    else if (command === "check") console.log(JSON.stringify(describeMailConfiguration(await readMailConfiguration(provider))));
    else if (command === "configure") await configure(provider);
    else if (["local","resend","aliyun"].includes(command)) await configure(command);
    else throw new Error("Usage: email-login.mjs prepare | check [local|resend|aliyun] | configure [local|resend|aliyun]");
  } catch (e) {
    // Avoid raw driver/HTTP errors or filesystem content in operator-visible diagnostics.
    console.error("Email setup failed: "+(e instanceof MailConfigurationError ? e.message :
      e.code === "ENOENT" ? "required private configuration is missing" : "operation failed; inspect private configuration and IAM availability"));
    process.exitCode=1;
  }
}
