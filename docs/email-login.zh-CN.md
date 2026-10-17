# 邮箱验证码登录与可切换发信接口

更新日期：2026-10-15。当前交付：本地 Mailpit（邮件捕获服务）、Resend（邮件发送服务）、阿里云 Direct Mail（邮件推送）三个配置适配器；Resend 是新配置模板的默认选择。真实云邮件投递尚未验证，不会因增加适配器而自动改变正在使用的提供方。

## 1. 职责边界

```text
网页的“邮箱验证码登录”
  → Keycloak（身份与访问管理平台）的 agent-web-email 客户端
  → 已有用户识别 → 已验证邮箱策略 → OTP（一次性验证码）插件
  → Keycloak 原生 SMTP（简单邮件传输协议）发送器
      ├─ local：Mailpit，仅本地捕获
      ├─ resend：Resend，经 TLS（传输层安全协议）加密发送
      └─ aliyun：阿里云邮件推送，经 TLS 加密发送
  → 验证成功 → 授权码与 PKCE（代码交换证明）→ 原有业务访问令牌
```

| 项目／文件 | 职责 |
| --- | --- |
| `dsh-agent-iam/mail-providers.mjs` | 纯配置适配接口，校验提供方、凭据、发件地址、加密和超时；不读文件、不联网、不发送邮件 |
| `dsh-agent-deploy/native/email-login.mjs` | 管理员配置入口：读取私有文件，校验后通过 Keycloak 管理接口配置发信与独立登录流程 |
| `dsh-agent-deploy/native/email-login.ps1` | Windows（视窗操作系统）原生安装、启动、配置校验、提供方切换和验收命令 |
| Keycloak 与邮件验证码插件 | 用户查找、验证码生成、邮件模板、投递、校验、过期、限流、身份令牌签发 |
| `dsh-agent-iam/email-login/` | 插件策略适配：只允许已有且已验证邮箱的启用用户，禁用信任设备／IP 跳过，限制尝试并防止并发重复消费 |
| `dsh-agent-web` | 展示密码／验证码两个入口；服务器完成授权码交换、令牌加密保存及刷新，浏览器只持 HttpOnly（脚本不可读）会话 Cookie（浏览器会话标识），不接触发信凭据 |

这里的“接口”是提供方适配器与受控配置入口，不是面向匿名用户的通用发邮件 HTTP（超文本传输协议）接口。没有新建独立邮件微服务、业务验证码数据库、Resend SDK（软件开发工具包）或第二套登录令牌体系。后续切换提供方不需要修改网页、会话服务或验证码流程。

2026-10-15 后续登录会话修复已重新启动本机服务，完成 9/9 项真实 Keycloak（身份平台）＋Mailpit（测试邮件收件服务）验收，包括新增的邮箱 Cookie 登录与注销。之前“服务停止、未执行验收”的记录属于邮件接口阶段，不代表本次最终状态。详细结果见[登录会话修复报告](testing/web-session-report-2026-10-15.zh-CN.md)。本次仍未使用 Resend 或阿里云向真实邮箱发信。

## 2. 配置适配接口

```javascript
import {
  createMailConfiguration,
  describeMailConfiguration,
} from "./dsh-agent-iam/mail-providers.mjs";

// privateEnv 是调用方明确读取的私有配置，不应直接传入全部 process.env。
const configuration = createMailConfiguration(privateEnv);
// configuration = { provider: "resend", smtp: { ...Keycloak 所需配置... } }
// smtp.password 含敏感凭据，只交给受保护的 Keycloak 管理接口，禁止输出。

const diagnostic = describeMailConfiguration(configuration);
// 只返回提供方、主机、端口、加密、超时等白名单元数据。
// deliveryTested 固定为 false：配置合法不等于邮件已投递。
```

`createMailConfiguration(env, requestedProvider?)` 支持 `local`、`resend`、`aliyun`。如果显式指定的提供方与文件内 `MAIL_PROVIDER` 不一致，拒绝操作。未知提供方或缺失凭据也拒绝，不自动降级到其他服务。

配置异常为 `MailConfigurationError`（邮件配置错误），包含 `code`（错误码）和 `field`（配置字段名），不包含输入值。错误码目前为 `MAIL_CONFIG_INVALID`（配置不合法）和 `MAIL_PROVIDER_MISMATCH`（提供方不一致）。

## 3. 先接入 Resend

### 3.1 准备私有配置

从仓库根目录执行。已有文件时不要覆盖，先检查本机配置：

```powershell
if (!(Test-Path -LiteralPath .local/native/mail.env)) {
    Copy-Item -LiteralPath dsh-agent-iam/mail.env.example -Destination .local/native/mail.env
}
```

在 `.local/native/mail.env` 填写：

```dotenv
MAIL_PROVIDER=resend
MAIL_FROM=login@你的已验证发信域名
MAIL_FROM_NAME=DSH Agent
MAIL_TIMEOUT_MS=10000
RESEND_API_KEY=填写真实密钥
```

上例地址和密钥是说明文字，不能原样使用。发件地址须为单一英文邮箱地址，国际化域名需先转换为 Punycode（国际化域名编码）。建议使用仅允许发信、限制到发信域名的 API Key（应用接口密钥）。不要把真实值提交到 Git（版本控制系统）、发到聊天中或放入浏览器配置。

Resend 映射固定为 `smtp.resend.com:465`、用户名 `resend`、密码为 API Key、启用隐式 TLS。只需一份发信密钥，不需要另购 SMTP 账号。域名是否已验证、配额是否充足、密钥权限是否正确，需要在 Resend 侧确认；本地校验无法证明这些事项。[Resend 官方 SMTP 文档](https://resend.com/docs/send-with-smtp)

### 3.2 仅校验，不联网、不改运行配置

```powershell
./dsh-agent-deploy/native/email-login.ps1 -Action Check -Provider resend
```

也可以使用跨命令行环境的 JavaScript（脚本语言）入口：

```text
node dsh-agent-deploy/native/email-login.mjs check resend
```

返回脱敏配置摘要，退出码为 `0` 表示本地格式校验通过；不代表真实认证、网络连通或收信成功。密钥和发信地址都不会显示在摘要中。

### 3.3 显式应用到 Keycloak

确认本地基础设施和邮件验证码插件已启用后执行：

```powershell
./dsh-agent-deploy/native/email-login.ps1 -Action Configure -Provider resend
# 等价快捷入口：
# ./dsh-agent-deploy/native/email-login.ps1 -Action ConfigureResend
```

省略 `-Provider` 时读取文件内的 `MAIL_PROVIDER`。应用会修改 `agent-local` 身份域的 SMTP 配置，因此影响该身份域所有使用此发送器的邮件，不只是验证码；密码登录客户端不变。新提供方配置整体替换旧 SMTP 设置，避免残留旧密码、用户名或发送器认证方式。

首次启用验证码入口需要重启网页服务；仅更换发信提供方不必重启网页或 Keycloak：

```powershell
./dsh-agent-deploy/native/platform.ps1 -Action Restart -Services web
```

真正发送验证码发生在用户发起邮箱登录时，配置命令本身不发送测试邮件。现有本地用户绑定的是 `@example.invalid` 测试地址，不能投递到公网；不要自动改成任意真实地址或直接将未经验证的地址标记为已验证。真实验收应使用已按身份管理流程绑定并验证邮箱的账号。

## 4. 后续切换阿里云

在同一私有文件中改成：

```dotenv
MAIL_PROVIDER=aliyun
MAIL_FROM=login@你的阿里云已配置发信域名
MAIL_FROM_NAME=DSH Agent
MAIL_TIMEOUT_MS=10000
ALIYUN_SMTP_HOST=smtpdm.aliyun.com
ALIYUN_SMTP_PORT=465
ALIYUN_SMTP_USERNAME=与MAIL_FROM相同的发信地址
ALIYUN_SMTP_PASSWORD=该发信地址的SMTP密码
```

然后执行：

```powershell
./dsh-agent-deploy/native/email-login.ps1 -Action Check -Provider aliyun
./dsh-agent-deploy/native/email-login.ps1 -Action Configure -Provider aliyun
```

阿里云密码是发信地址配置的 SMTP 密码，不是云账号密码或 AccessKey（云接口访问密钥）。杭州默认端点为 `smtpdm.aliyun.com`；其他已支持端点见适配器白名单，必须与实际邮件推送区域一致。

兼容旧配置：仅在统一 `mail.env` 不存在且显式选择 `aliyun` 时，才读取 `.local/native/aliyun-mail.env` 和旧 `ALIYUN_SMTP_FROM`。统一文件存在但无效或无权读取时，不回退旧文件。切换成功后可自行删除不再使用的旧提供方密钥；程序不会自动删除用户的配置。

## 5. 本地 Mailpit 与首次安装

已完成原生基础设施安装的本机，可按以下顺序启用验证码插件：

```powershell
./dsh-agent-deploy/native/email-login.ps1 -Action Install
# 显式许可本地 IAM（身份与访问管理）进程重启，短时中断登录。
./dsh-agent-deploy/native/platform.ps1 -Action Restart -Services iam -AllowIamRestart
./dsh-agent-deploy/native/email-login.ps1 -Action Start
./dsh-agent-deploy/native/email-login.ps1 -Action ConfigureLocal
./dsh-agent-deploy/native/platform.ps1 -Action Restart -Services web
./dsh-agent-deploy/native/email-login.ps1 -Action Test
```

安装固定 Mailpit `1.31.5` 和邮件验证码插件 `1.7.0`，下载时核对 SHA-256（安全散列校验值），再使用本机 JDK（Java 开发工具包）编译薄策略适配器。插件制品针对 Keycloak `26.7.3` 构建，此项目在实际 `26.7.4` 上完成过本机登录验收；升级任一版本后必须重新测试，不能把跨补丁兼容视为永久保证。[上游插件及许可](https://github.com/for-keycloak/email-otp-authenticator/tree/v1.7.0)

Mailpit 只监听 `127.0.0.1:1025` 和 `127.0.0.1:8025`，无外部转发，只接受 `@example.invalid` 收件人。网页／接口需要 Basic Auth（基本认证），凭据在受保护的 `.local/native/mail-login.json`。邮件含登录验证码，数据库及日志都应保持仅本机管理员可读。停止使用 `email-login.ps1 -Action Stop`，不会删除邮件数据库；不要将 Mailpit 作为生产发信服务。

显式 `ConfigureLocal` 可用于恢复本地捕获模式，忽略云配置文件并要求 Mailpit 就绪；它不是投递故障时的自动回退。恢复 Resend 或阿里云需要再次显式配置。首次创建的 `mail-realm-backup.json` 仅用于排查原身份域设置，不能保证恢复被 Keycloak 管理接口脱敏的旧密码；恢复云提供方应使用私有配置中的真实凭据重新应用。

## 6. 安全策略与边界

- 默认 6 位验证码、有效期 300 秒；同一认证会话重发冷却 60 秒，同一用户跨会话最多 900 秒内发送 5 次。新会话仍受总发送配额约束，但不继承另一会话的 60 秒冷却。
- 每个认证会话最多 5 次验证码提交；身份域开启暴力尝试防护。验证码绑定认证会话，不作为跨会话通用凭据。
- 只有已存在、已启用且邮箱已验证的账号可通过。不会自动注册、分配租户或升级角色；uid（用户标识）、tenantId（租户标识）、角色和受众仍来自 Keycloak。
- 云提供方仅允许指定 SMTP 主机和 465 加密端口，不允许任意 URL（统一资源定位符）、明文降级或凭据重定向。不设置跳过证书校验选项；身份服务器的信任库仍须正确配置。
- 连接、读和写超时均默认 10 秒，允许统一设置为 1–60 秒。超时是协议阶段超时，不是整个登录请求的绝对总时限。映射使用安装版本 Keycloak 实际读取的配置字段。[Keycloak 26.7.4 原生邮件发送器](https://github.com/keycloak/keycloak/blob/26.7.4/services/src/main/java/org/keycloak/email/DefaultEmailSenderProvider.java)
- 云端认证失败、配额耗尽或投递超时不自动切换其他供应商，也不向平台签发“替代登录”令牌。超时可能发生在对方已接受邮件之后，不承诺恰好投递一次。
- 此 SMTP 适配未添加 Resend 专有幂等邮件头，未实现退信／送达 Webhook（事件回调）、全局发信队列或云供应商配额同步。SMTP 接受不代表最终进入收件箱；Resend 的 SMTP 也受 API 速率限制。[官方 SMTP 限制](https://resend.com/docs/send-with-smtp)
- 本地用户名表单会区分有效用户进入验证码步骤与无效用户返回错误，因此尚不提供完整的账号存在性隐藏。公开上线前应补充身份入口的按来源限流、自动化滥用拦截和必要的人机验证，不能仅靠验证码发送频次限制。
- 原生脚本固定 `agent-local`、回环管理地址和本地租户映射，只用于本机联调；不是可直接公网部署的生产身份配置。

## 7. 当前验证结果

2026-10-15 本轮：类型检查通过；151 项自动化回归全部通过，其中邮件适配／配置 13 项、网页认证代理 2 项。测试覆盖提供方选择、固定端点、TLS 降级拒绝、敏感值脱敏、配置缺失、发件头注入、超时范围、旧文件兼容和无自动回退。

本轮尝试重新执行本机邮件登录验收，因 Keycloak、PostgreSQL（关系型数据库）、Mailpit 及网页服务均未监听而在准备阶段失败，未执行用例；没有为接口开发自动启动整套服务。此前已完成的 8 组 Keycloak + Mailpit 真实登录验收仍是历史结果，不能当作本轮重跑结果。Resend 与阿里云均未提供真实发信凭据、未验证公网投递，当前只完成可配置接口接入。
