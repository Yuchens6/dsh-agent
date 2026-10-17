// Real Keycloak + Mailpit acceptance. Never prints codes, cookies, tokens or credentials.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { state, settings } from "./platform.mjs";
import { iamAdmin, provisionFlow, emailPolicy } from "./email-login.mjs";
import { login, call } from "./client.mjs";
import { webLogin, webRequest } from "./web-client.mjs";
const issuer="http://127.0.0.1:8081/realms/agent-local", redirect="http://localhost:3000/callback";
const pause=ms=>new Promise(done=>setTimeout(done,ms));
const unescape=s=>s.replaceAll("&amp;","&").replaceAll("&#x3d;","=").replaceAll("&quot;",'"');
const results=[], users=[], temporaryFlows=[];
const run=async(name,work)=>{ const started=Date.now(); try {await work();results.push({name,status:"pass",ms:Date.now()-started});console.log("PASS "+name);} catch(e){results.push({name,status:"fail",ms:Date.now()-started});throw new Error(name+": "+e.message,{cause:e});} };
let admin, mailHeaders;
async function mailbox(path) {
  const response=await fetch("http://127.0.0.1:8025/api/v1"+path,{headers:mailHeaders,redirect:"error",signal:AbortSignal.timeout(5000)});
  assert.equal(response.status,200,"Mailpit API failed");return response.json();
}
async function mails(email) { const data=await mailbox("/messages?limit=100");return data.messages.filter(m=>m.To.some(to=>to.Address===email)); }
async function latestCode(email, exclude=[]) {
  for(let i=0;i<30;i++) {
    const message=(await mails(email)).find(m=>!exclude.includes(m.ID));
    if(message) {const full=await mailbox("/message/"+message.ID);const code=full.Text.match(/\b\d{6}\b/)?.[0];assert.ok(code,"Email has no six-digit code");return {code,id:message.ID};}
    await pause(100);
  }
  throw new Error("Expected local OTP email was not received");
}
async function user(label, options={}) {
  const username="email-test-"+label+"-"+randomBytes(5).toString("hex");
  await admin("/users","POST",{username,email:username+"@example.invalid",emailVerified:true,enabled:true,firstName:"Email",lastName:"Test",requiredActions:[],...options});
  const created=(await admin(`/users?username=${username}&exact=true`))[0];users.push(created.id);
  const role=await admin("/roles/user");await admin(`/users/${created.id}/role-mappings/realm`,"POST",[role]);return created;
}
async function flow(clientId="agent-web-email") {
  const verifier=randomBytes(32).toString("base64url"),oauthState=randomUUID(),cookies=new Map();
  let current,html="",callback,action;
  const request=async(url,init={})=>{
    assert.equal(new URL(url).origin,new URL(issuer).origin,"Unexpected credential destination");
    const response=await fetch(url,{...init,redirect:"manual",signal:AbortSignal.timeout(15000),headers:{...init.headers,cookie:[...cookies].map(([k,v])=>k+"="+v).join("; ")}});
    for(const cookie of response.headers.getSetCookie()){const pair=cookie.split(";")[0],at=pair.indexOf("=");cookies.set(pair.slice(0,at),pair.slice(at+1));}
    return response;
  };
  const consume=async(response)=>{
    for(let i=0;i<10;i++) {
      const location=response.headers.get("location");
      if(location) {
        const next=new URL(location,current);await response.body?.cancel();
        if(next.origin+next.pathname===redirect) {assert.equal(next.searchParams.get("state"),oauthState);callback=next;html="";return;}
        current=next.href;response=await request(current);continue;
      }
      html=await response.text();
      const form=[...html.matchAll(/<form\b[^>]*\baction="([^"]+)"[^>]*>/gi)].find(m=>m[1].includes("login-actions"));
      action=form ? new URL(unescape(form[1]),current).href : null;return;
    }
    throw new Error("Too many IAM redirects");
  };
  const url=new URL(issuer+"/protocol/openid-connect/auth");url.search=new URLSearchParams({client_id:clientId,response_type:"code",scope:"openid",redirect_uri:redirect,state:oauthState,prompt:"login",code_challenge_method:"S256",code_challenge:createHash("sha256").update(verifier).digest("base64url")}).toString();
  current=url.href;await consume(await request(url));
  return {
    get authorized(){return Boolean(callback?.searchParams.get("code"));},get otpForm(){return html.includes('name="email-otp"');},
    get action(){return action;},
    async submit(body){assert.ok(action,"Expected IAM form missing");current=action;await consume(await request(current,{method:"POST",body:new URLSearchParams(body)}));},
    async replay(url,code){current=url;callback=null;await consume(await request(url,{method:"POST",body:new URLSearchParams({"email-otp":code})}));},
    async exchange(overrides={}){assert.ok(callback,"No OAuth callback");return fetch(issuer+"/protocol/openid-connect/token",{method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),body:new URLSearchParams({grant_type:"authorization_code",client_id:clientId,code:callback.searchParams.get("code"),code_verifier:verifier,redirect_uri:redirect,...overrides})});}
  };
}
async function start(u,client){const f=await flow(client);await f.submit({username:u.email});assert.ok(f.otpForm,"OTP form missing");return f;}
try {
  const config=await settings();assert.equal(config.mailMode,"local","Acceptance never sends real email; configure local Mailpit first");
  const creds=JSON.parse(await readFile(resolve(state,"mail-login.json"),"utf8"));mailHeaders={authorization:"Basic "+Buffer.from(`local:${creds.mailpitPassword}`).toString("base64")};
  admin=await iamAdmin();
  await run("mailbox requires authentication",async()=>{const r=await fetch("http://127.0.0.1:8025/api/v1/messages");assert.equal(r.status,401);await r.body?.cancel();});
  await run("existing password login unchanged",async()=>{const actor=await call(await login(),"GET","/me");assert.equal(actor.uid,config.users[0].uid);});
  await run("email OTP through BFF cookie, restored identity and logout",async()=>{
    const email=config.users[0].username+"@example.invalid", before=(await mails(email)).map(m=>m.ID);
    const session=await webLogin(0,{method:"email",emailCode:async()=> (await latestCode(email,before)).code});
    try { const response=await webRequest(session,"GET","/api/v1/me");assert.equal(response.status,200);assert.equal((await response.json()).uid,config.users[0].uid); }
    finally { const logout=await webRequest(session,"POST","/auth/logout",{});assert.equal(logout.status,200);assert.equal((await logout.json()).identityLogout,"complete"); }
  });
  await run("email OTP, wrong code, PKCE, refresh and unchanged identity",async()=>{
    // Negative credential checks must not lock the operator's persistent local account.
    const u=await user("protocol"), email=u.email, before=(await mails(email)).map(m=>m.ID);
    const f=await start({email}), {code}=await latestCode(email,before), action=f.action;
    await f.submit({"email-otp":"incorrect"});assert.ok(!f.authorized,"Wrong code accepted");
    await f.submit({"email-otp":code});assert.ok(f.authorized,"Correct code rejected");
    const r=await f.exchange();assert.equal(r.status,200,"PKCE token exchange failed");const tokens=await r.json();
    const actor=await call(tokens.access_token,"GET","/me");assert.equal(actor.uid,u.id);assert.equal(actor.tenantId,"local-dev");assert.ok(!actor.roles.includes("tenant-admin"));
    const refreshed=await fetch(issuer+"/protocol/openid-connect/token",{method:"POST",body:new URLSearchParams({grant_type:"refresh_token",client_id:"agent-web-email",refresh_token:tokens.refresh_token})});assert.equal(refreshed.status,200);await refreshed.body?.cancel();
    const duplicate=await f.exchange();assert.equal(duplicate.status,400,"Authorization code replay accepted");await duplicate.body?.cancel();
    await f.replay(action,code);assert.ok(!f.authorized,"OTP replay accepted");
  });
  await run("unknown, disabled and unverified users cannot receive codes",async()=>{
    for(const u of [{email:randomUUID()+"@example.invalid"},await user("disabled",{enabled:false}),await user("unverified",{emailVerified:false})]) {
      const f=await flow();await f.submit({username:u.email});assert.ok(!f.authorized && !f.otpForm);assert.equal((await mails(u.email)).length,0);
    }
  });
  await run("code bound to authentication session; resend cooldown preserves current code",async()=>{
    const u=await user("binding"),first=await start(u),a=await latestCode(u.email);
    const second=await start(u),b=await latestCode(u.email,[a.id]);
    await second.submit({"email-otp":a.code});assert.ok(!second.authorized);
    await first.submit({"resend-email":"true"});assert.equal((await mails(u.email)).length,2,"Cooldown sent extra mail");
    await first.submit({"email-otp":a.code});assert.ok(first.authorized);
    await second.submit({"email-otp":b.code});assert.ok(second.authorized);
  });
  await run("per-account issuance limit spans new login sessions",async()=>{
    const u=await user("limit");for(let i=0;i<6;i++)await start(u);assert.equal((await mails(u.email)).length,5);
  });
  await run("five failures block further code submissions",async()=>{
    const u=await user("attempts"),f=await start(u),{code}=await latestCode(u.email);
    for(let i=0;i<5;i++)await f.submit({"email-otp":"incorrect"});
    await f.submit({"email-otp":code});assert.ok(!f.authorized,"Code accepted after attempt limit");
  });
  await run("expiry and resend invalidation in isolated short-lived test flow",async()=>{
    const suffix=randomBytes(5).toString("hex"),alias="dsh-email-test-"+suffix,client="dsh-email-test-"+suffix;
    const temporary=await provisionFlow(admin,alias,client,{...emailPolicy,"code-lifetime":"2","resend-cooldown":"1"});temporaryFlows.push(temporary);
    const u=await user("expiry"),f=await start(u,client),a=await latestCode(u.email);
    await pause(3100);await f.submit({"email-otp":a.code});assert.ok(!f.authorized,"Expired code accepted");
    const b=await latestCode(u.email,[a.id]);await pause(1100);await f.submit({"resend-email":"true"});
    const c=await latestCode(u.email,[a.id,b.id]);await f.submit({"email-otp":b.code});assert.ok(!f.authorized,"Old code accepted after resend");
    await f.submit({"email-otp":c.code});assert.ok(f.authorized,"Resent code rejected");
  });
} catch(e) { console.error("Email acceptance failed: "+e.message);process.exitCode=1; }
finally {
  // Remove only the synthetic users/flows created by this run; retain the user's accounts.
  if(admin) {
    for(const id of users)try{await admin(`/users/${id}`,"DELETE");}catch{console.error("Synthetic user cleanup failed");process.exitCode=1;}
    for(const f of temporaryFlows)try{await admin(`/clients/${f.clientId}`,"DELETE");await admin(`/authentication/flows/${f.flowId}`,"DELETE");}catch{console.error("Test flow cleanup failed");process.exitCode=1;}
  }
  const directory=resolve(state,"test-reports");await mkdir(directory,{recursive:true});
  const report={at:new Date().toISOString(),mailMode:"local",results,success:process.exitCode!==1};
  await writeFile(resolve(directory,"email-login-latest.json"),JSON.stringify(report,null,2)+"\n",{mode:0o600});
  console.log(`Email acceptance: ${results.filter(r=>r.status==="pass").length}/${results.length} passed. Private report: .local/native/test-reports/email-login-latest.json`);
}
