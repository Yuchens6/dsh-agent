/**
 * Provider adapter / 发信提供方适配接口.
 * Pure configuration only: no network, filesystem, process.env or mail delivery.
 * Keycloak owns SMTP, OTP generation/verification and identity issuance.
 * @typedef {'local'|'resend'|'aliyun'} MailProvider
 * @typedef {{provider: MailProvider, smtp: Record<string, string>}} MailConfiguration
 */
export class MailConfigurationError extends Error {
  constructor(code, field) {
    // Never interpolate input values: a misplaced key must not appear in diagnostics.
    super(`${code}: ${field}`);
    this.name = "MailConfigurationError";
    this.code = code;
    this.field = field;
  }
}
const invalid = field => { throw new MailConfigurationError("MAIL_CONFIG_INVALID", field); };
const providers = new Set(["local", "resend", "aliyun"]);
const aliyunHosts = new Set(["smtpdm.aliyun.com", "smtpdm.ap-southeast-1.aliyuncs.com", "smtpdm.ap-southeast-2.aliyuncs.com"]);

function required(env, field) {
  const value = env[field];
  if (typeof value !== "string" || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) invalid(field);
  return value;
}
function sender(env, field = "MAIL_FROM") {
  const value = required(env, field);
  // One ASCII addr-spec only; display names are a separate field, not header syntax.
  if (value.length > 254 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(value)) invalid(field);
  const [local, domain] = value.split("@");
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..") ||
    domain.split(".").some(label => label.length > 63) || /\.(invalid|example|localhost|test)$/i.test(domain)) invalid(field);
  return value;
}
function secret(env, field) {
  const value = required(env, field);
  if (value.length > 512 || /\s/.test(value) || /CHANGE_ME|YOUR_API_KEY|YOUR_SMTP_PASSWORD|REPLACE_ME/i.test(value)) invalid(field);
  return value;
}
function fromName(env, defaultValue) {
  const value = env.MAIL_FROM_NAME ?? defaultValue;
  if (typeof value !== "string" || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) invalid("MAIL_FROM_NAME");
  return value;
}
function timeouts(env, defaultValue = "10000") {
  const value = env.MAIL_TIMEOUT_MS ?? defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) < 1000 || Number(value) > 60000) invalid("MAIL_TIMEOUT_MS");
  return { connectionTimeout: value, timeout: value, writeTimeout: value };
}
function fixed(env, field, expected) {
  if (env[field] !== undefined && env[field] !== expected) invalid(field);
}

/** Resend official SMTP: username resend, API key as password, implicit TLS 465. */
export function resendSmtp(env) {
  fixed(env, "RESEND_SMTP_HOST", "smtp.resend.com");
  fixed(env, "RESEND_SMTP_PORT", "465");
  fixed(env, "RESEND_SMTP_USERNAME", "resend");
  const password = secret(env, "RESEND_API_KEY");
  if (!/^re_[A-Za-z0-9_-]{8,}$/.test(password)) invalid("RESEND_API_KEY");
  return { host: "smtp.resend.com", port: "465", user: "resend", password,
    from: sender(env), fromDisplayName: fromName(env, "DSH Agent"),
    auth: "true", authType: "basic", ssl: "true", starttls: "false", debug: "false", ...timeouts(env) };
}

/** Aliyun Direct Mail / 阿里云邮件推送. Legacy ALIYUN_SMTP_FROM remains supported. */
export function aliyunSmtp(env) {
  const host = env.ALIYUN_SMTP_HOST ?? "smtpdm.aliyun.com";
  if (!aliyunHosts.has(host)) invalid("ALIYUN_SMTP_HOST");
  fixed(env, "ALIYUN_SMTP_PORT", "465");
  if (env.MAIL_FROM !== undefined && env.ALIYUN_SMTP_FROM !== undefined && env.MAIL_FROM !== env.ALIYUN_SMTP_FROM) invalid("MAIL_FROM");
  const from = sender(env, env.MAIL_FROM === undefined ? "ALIYUN_SMTP_FROM" : "MAIL_FROM");
  const user = required(env, "ALIYUN_SMTP_USERNAME");
  if (user !== from) invalid("ALIYUN_SMTP_USERNAME");
  return { host, port: "465", user, password: secret(env, "ALIYUN_SMTP_PASSWORD"), from,
    fromDisplayName: fromName(env, "DSH Agent"), auth: "true", authType: "basic", ssl: "true", starttls: "false", debug: "false", ...timeouts(env) };
}

/**
 * Select exactly one provider. Unknown/mismatched providers fail, never fall back.
 * @param {Record<string, string>} env Explicit private config, never the process environment.
 * @param {MailProvider} [requestedProvider] CLI intent must agree with MAIL_PROVIDER when present.
 * @returns {MailConfiguration} Sensitive! Only hand smtp to the IAM administrator API.
 */
export function createMailConfiguration(env, requestedProvider) {
  const provider = requestedProvider ?? env.MAIL_PROVIDER;
  if (!providers.has(provider)) invalid("MAIL_PROVIDER");
  if (env.MAIL_PROVIDER !== undefined && env.MAIL_PROVIDER !== provider) throw new MailConfigurationError("MAIL_PROVIDER_MISMATCH", "MAIL_PROVIDER");
  if (provider === "local") return { provider, smtp: {
    host: "127.0.0.1", port: "1025", from: "login@example.invalid", fromDisplayName: "DSH Local",
    auth: "false", ssl: "false", starttls: "false", debug: "false", ...timeouts(env, "5000")
  } };
  return { provider, smtp: provider === "resend" ? resendSmtp(env) : aliyunSmtp(env) };
}

/** Allowlisted diagnostic projection: do not serialize the credential-bearing configuration. */
export function describeMailConfiguration({ provider, smtp }) {
  return { provider, transport: "smtp", host: smtp.host, port: Number(smtp.port),
    tls: smtp.ssl === "true", authentication: smtp.auth === "true", senderConfigured: Boolean(smtp.from),
    timeoutMs: Number(smtp.timeout), deliveryTested: false };
}
