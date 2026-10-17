import test from "node:test";
import assert from "node:assert/strict";
import { aliyunSmtp, emailPolicy, readMailConfiguration } from "../dsh-agent-deploy/native/email-login.mjs";
import { createMailConfiguration, describeMailConfiguration, MailConfigurationError, resendSmtp } from "../dsh-agent-iam/mail-providers.mjs";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
test("Email: Aliyun enforces sender credentials, official endpoint and TLS", () => {
  const env = {ALIYUN_SMTP_HOST:"smtpdm.aliyun.com",ALIYUN_SMTP_PORT:"465",ALIYUN_SMTP_FROM:"login@example.com",ALIYUN_SMTP_USERNAME:"login@example.com",ALIYUN_SMTP_PASSWORD:"fixture-only"};
  const config = aliyunSmtp(env);
  assert.equal(config.ssl,"true"); assert.equal(config.auth,"true"); assert.equal(config.starttls,"false");
  for (const override of [{ALIYUN_SMTP_HOST:"evil.test"},{ALIYUN_SMTP_PORT:"25"},{ALIYUN_SMTP_USERNAME:"other@example.com"},
    {ALIYUN_SMTP_PASSWORD:"CHANGE_ME"},{ALIYUN_SMTP_PASSWORD:"bad\r\npassword"},{ALIYUN_SMTP_FROM:"login@example.invalid"}]) {
    assert.throws(()=>aliyunSmtp({...env,...override}));
  }
});

const resendEnv = {MAIL_PROVIDER:"resend",MAIL_FROM:"login@example.com",RESEND_API_KEY:"re_unit_test_key_not_real"};
test("Email: Resend uses the official SMTP contract without new SDK or HTTP transport", () => {
  const selected = createMailConfiguration(resendEnv);
  assert.equal(selected.provider,"resend");
  assert.deepEqual(selected.smtp,{
    host:"smtp.resend.com",port:"465",user:"resend",password:resendEnv.RESEND_API_KEY,
    from:"login@example.com",fromDisplayName:"DSH Agent",auth:"true",authType:"basic",ssl:"true",starttls:"false",debug:"false",
    connectionTimeout:"10000",timeout:"10000",writeTimeout:"10000"
  });
});
test("Email: Resend rejects missing credentials, placeholder keys, endpoint injection and TLS downgrade", () => {
  for (const override of [{RESEND_API_KEY:undefined},{RESEND_API_KEY:""},{RESEND_API_KEY:"CHANGE_ME"},
    {RESEND_API_KEY:"re_short"},{RESEND_API_KEY:"not-a-resend-key"},{RESEND_API_KEY:"re_key\r\nInjected:value"},
    {RESEND_SMTP_HOST:"evil.test"},{RESEND_SMTP_PORT:"25"},{RESEND_SMTP_PORT:"587"},{RESEND_SMTP_USERNAME:"other"}]) {
    assert.throws(()=>resendSmtp({...resendEnv,...override}),MailConfigurationError);
  }
});
test("Email: sending address and display name reject header injection, multiple recipients and placeholders", () => {
  for(const address of [undefined,"", "Name <login@example.com>","a@example.com,b@example.com","a@example.com\r\nBcc:other@example.com",
    "a@example.invalid","a@example.INVALID","a@your-domain.example","a@localhost",".a@example.com","a..b@example.com","a@example-.com","a@-example.com","a@@example.com"]) {
    assert.throws(()=>resendSmtp({...resendEnv,MAIL_FROM:address}),MailConfigurationError);
  }
  for(const name of ["","x\r\nBcc:x","x\u0000y","a".repeat(101)]) assert.throws(()=>resendSmtp({...resendEnv,MAIL_FROM_NAME:name}),MailConfigurationError);
  assert.equal(resendSmtp({...resendEnv,MAIL_FROM_NAME:"智能体登录"}).fromDisplayName,"智能体登录");
});
test("Email: all SMTP timeouts are bounded; no infinite wait option", () => {
  for(const value of ["0","999","60001","Infinity","NaN","1000junk","1e4","-1"]) assert.throws(()=>resendSmtp({...resendEnv,MAIL_TIMEOUT_MS:value}),MailConfigurationError);
  for(const value of ["1000","12000","60000"]) {
    const smtp=resendSmtp({...resendEnv,MAIL_TIMEOUT_MS:value});
    assert.deepEqual([smtp.timeout,smtp.connectionTimeout,smtp.writeTimeout],[value,value,value]);
  }
});
test("Email: provider selection fails closed and never falls back after an invalid cloud configuration", () => {
  for(const provider of [undefined,"", "smtp","RESEND","resnd"]) assert.throws(()=>createMailConfiguration({...resendEnv,MAIL_PROVIDER:provider}),MailConfigurationError);
  assert.throws(()=>createMailConfiguration(resendEnv,"aliyun"),{code:"MAIL_PROVIDER_MISMATCH"});
  assert.throws(()=>createMailConfiguration({...resendEnv,RESEND_API_KEY:""}),MailConfigurationError);
  const local=createMailConfiguration({MAIL_PROVIDER:"local",RESEND_API_KEY:"unused-cloud-secret",ALIYUN_SMTP_PASSWORD:"unused-cloud-secret"});
  assert.equal(local.smtp.host,"127.0.0.1");assert.equal(local.smtp.from,"login@example.invalid");
  assert.equal(local.smtp.auth,"false");assert.ok(!("password" in local.smtp));
});
test("Email: Aliyun supports the common interface and detects conflicting legacy sender configuration", () => {
  const env={MAIL_PROVIDER:"aliyun",MAIL_FROM:"login@example.com",ALIYUN_SMTP_USERNAME:"login@example.com",ALIYUN_SMTP_PASSWORD:"fixture-only"};
  assert.equal(createMailConfiguration(env).smtp.host,"smtpdm.aliyun.com");
  assert.throws(()=>createMailConfiguration({...env,ALIYUN_SMTP_FROM:"different@example.com"}),MailConfigurationError);
  assert.ok(!("RESEND_API_KEY" in createMailConfiguration({...env,RESEND_API_KEY:"unused-cloud-secret"}).smtp));
});
test("Email: diagnostic projection and validation errors do not expose secrets or sender addresses", () => {
  const description=describeMailConfiguration(createMailConfiguration(resendEnv));
  assert.deepEqual(description,{provider:"resend",transport:"smtp",host:"smtp.resend.com",port:465,tls:true,
    authentication:true,senderConfigured:true,timeoutMs:10000,deliveryTested:false});
  assert.ok(!JSON.stringify(description).includes(resendEnv.RESEND_API_KEY));
  assert.ok(!JSON.stringify(description).includes(resendEnv.MAIL_FROM));
  for(const field of ["MAIL_PROVIDER","MAIL_FROM","MAIL_FROM_NAME","MAIL_TIMEOUT_MS","RESEND_SMTP_HOST","RESEND_SMTP_PORT"]) {
    const sentinel="secret-value-that-must-not-leak\r\n";
    try {createMailConfiguration({...resendEnv,[field]:sentinel});assert.fail("Expected rejection");}
    catch(e) {assert.ok(e instanceof MailConfigurationError);assert.ok(!e.message.includes(sentinel));assert.ok(!String(e.stack).includes(sentinel));}
  }
});
test("Email: unified config loader uses only the private file, not process-wide environment", async () => {
  const paths=[];
  const configuration=await readMailConfiguration("resend",{read:async path=>{paths.push(basename(path));return "MAIL_PROVIDER=resend\nMAIL_FROM=login@example.com\nRESEND_API_KEY=re_unit_test_key_not_real\n";}});
  assert.equal(configuration.provider,"resend");assert.deepEqual(paths,["mail.env"]);
  await assert.rejects(readMailConfiguration("aliyun",{read:async()=>"MAIL_PROVIDER=resend"}),{code:"MAIL_PROVIDER_MISMATCH"});
  await assert.rejects(readMailConfiguration(undefined,{read:async()=>"MAIL_PROVIDER=unknown"}),{code:"MAIL_CONFIG_INVALID"});
});
test("Email: legacy Aliyun fallback only for missing unified file; no fallback on parse/access/provider errors", async () => {
  const paths=[];
  const read=async path=>{paths.push(basename(path));if(basename(path)==="mail.env")throw Object.assign(new Error("missing"),{code:"ENOENT"});
    return "ALIYUN_SMTP_FROM=login@example.com\nALIYUN_SMTP_USERNAME=login@example.com\nALIYUN_SMTP_PASSWORD=fixture-only";};
  assert.equal((await readMailConfiguration("aliyun",{read})).provider,"aliyun");assert.deepEqual(paths,["mail.env","aliyun-mail.env"]);
  for(const provider of ["resend",undefined]) {const calls=[];await assert.rejects(readMailConfiguration(provider,{read:async path=>{calls.push(path);throw Object.assign(new Error("missing"),{code:"ENOENT"});}}),{code:"ENOENT"});assert.equal(calls.length,1);}
  let count=0;
  await assert.rejects(readMailConfiguration("aliyun",{read:async()=>{count++;throw Object.assign(new Error("denied"),{code:"EACCES"});}}),{code:"EACCES"});assert.equal(count,1);
  await assert.rejects(readMailConfiguration("aliyun",{read:async()=>"MAIL_PROVIDER=aliyun\nALIYUN_SMTP_PASSWORD="}),MailConfigurationError);
});
test("Email: explicit local recovery does not read any external credentials", async () => {
  const result=await readMailConfiguration("local",{read:async()=>{assert.fail("Local mode must not read cloud credentials");}});
  assert.equal(result.provider,"local");assert.equal(result.smtp.host,"127.0.0.1");
});
test("Email: committed template defaults to Resend but cannot be applied with empty credentials", async () => {
  const template=await readFile(new URL("../dsh-agent-iam/mail.env.example",import.meta.url),"utf8");
  await assert.rejects(readMailConfiguration(undefined,{read:async()=>template}),MailConfigurationError);
  assert.match(template,/^MAIL_PROVIDER=resend$/m);
});
test("Email: passwordless policy disables credential bypass and enables bounded codes", () => {
  assert.equal(emailPolicy["ip-trust-enabled"],"false"); assert.equal(emailPolicy["device-trust-enabled"],"false");
  assert.equal(emailPolicy["user-role"],""); assert.equal(emailPolicy["code-lifetime"],"300");
  assert.equal(emailPolicy["issuance-limit"],"5"); assert.equal(emailPolicy["resend-cooldown"],"60");
});
