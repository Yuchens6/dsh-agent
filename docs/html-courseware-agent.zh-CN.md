# HTML 交互渲染课件 Agent（`html-courseware-agent`）设计说明

## 1. 社区开源方案调研与核心模式提炼

在设计本方案前，我们调研了 GitHub 与 AI Agent 社区中代表性的交互式 HTML 演示与课件生成项目，归纳出四项成熟的可复用工程范式：

| 社区代表项目 | 核心可复用机制 | 在 `dsh-agent` 中的工程吸收与改进 |
| --- | --- | --- |
| **`zarazhangrui/frontend-slides`** | 单文件零依赖 `.html`；锁定 `1920×1080`（`16:9`）基准舞台并通过 `transform: scale(...)` 等比适配任意视口，杜绝页面内部滚动条与响应式错位。 | 由服务端 `courseware.build` 统一注入 `1920×1080` `ResizeObserver` 等比缩放舞台、主题 CSS 变量令牌与 `@media print` 16:9 矢量 PDF 打印规则，模型无需重复消耗输出 token 手写底层外壳。 |
| **`THU-MAIC/OpenMAIC`** & **Explorable Explanations (`transformer-explainer`)** | 先做教学弧线与认知机制规划，再按页生成参数化 Canvas/SVG 实验沙盒、分步状态推演与即时诊断测验，而非把静态文字搬上网页。 | 抽象为零预设的认知机制映射（`simulation` 参数实验、`stepper` 分步推演、`explorer` 热点/句段精读、`comparison` 对照辨析、`quiz` 诊断测验），并内置 `Courseware.setupCanvas` / `Courseware.bindControls` / `Courseware.animate` 生命周期 API。 |
| **`bluedusk/html-slides`** / **`guizang-ppt-skill`** | 零第三方框架的轻量声明式交互微组件（选项卡、翻转揭示卡、步进器、测验）及课堂演示 HUD（讲义抽屉、总览网格、键盘快捷键）。 | 内置五大零脚本声明式组件（`data-cw-tabs`、`data-cw-stepper`、`data-cw-inspector`、`data-cw-reveal`、`data-cw-quiz`）及课堂导览栏（`←/→` 翻页、`R` 重置交互、`G` 目录网格、`N` 讲义备注、`F` 全屏）。 |
| **`ryanbbrown/revealjs-skill`** & **`MiniAppBench`** | 交付前执行静态质量门禁（对比度、溢出密度、脚本语法与真实交互组件检查），失败时定向回传结构化错误驱动模型自愈。 | `courseware.build` 在服务端做确定性校验（WCAG 2.1 对比度、零外部 CDN/零网络请求、V8 `vm.Script` 语法解析校验、跨页 CSS 作用域隔离与 IIFE 变量沙盒、多页必含真实交互），返回结构化 `issues` 支持单页定向修复。 |

---

## 2. 为什么采用「模块化分片编写 + `courseware.build` 编译交付」架构？

平台现已取消单文件文本大小上限（`workspace.write` / `workspace.read` / `PUT /file` / `file_changes` 均不再限制 64 KiB，仅受工作区总存储配额约束，Agent 亦可直接读写任意体积的文本或 `.html` 文件）。在此基础上，采用按页分片 + `courseware.build` 编译架构兼具以下优势：

1. **大幅节省输出 Token 与局部修改成本，且构建后自动清理中间分片**：生成阶段 `slides/01-*.html` 每页仅需输出 `3～15 KiB` 业务内容，1920×1080 缩放外壳、HiDPI Canvas 适配、声明式交互引擎与打印样式由 `courseware.build` 确定性注入；当静态校验返回 `ok: false` 时保留分片供单页定向修复，当 `ok: true` 时，Workspace 默认仅清理本次构建引用的 `slides/*.html` 临时文本分片。会话关联须匹配当前版本和运行，且从创建至当前版本的全部写入均须来自本次运行的同一次尝试。版本变化、来源不明或设置 `cleanFragments: false` 时保留文件和关联。仅在实际删除成功后移除匹配的会话关联，`cleanedFragments` 返回本次清理数。
2. **服务端确定性静态质量门禁**：在产物落盘前自动完成 WCAG 对比度审查、零外部 CDN/网络请求纯净性校验、V8 语法静态解析与跨页 CSS/JS 沙盒隔离，避免交付白屏或报错页面。
3. **严格维持 Web 同源安全隔离**：所有生成的 `.html` 课件继续遵循平台 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff` 附件下载策略，不在平台已登录 Web 同源下直接渲染不可信模型脚本；用户从「会话文件树」一键下载后即可在任意浏览器中 100% 离线打开交互。

## 3. 视觉美学与教育学深度交互增强（方案 1）

为杜绝“千篇一律的灰卡片后台面板”与“为了点而点的翻牌子伪交互”，编译器与内置运行时进一步固化了以下设计体系：

1. **视觉质感与空间版式轮换**：
   - 支持从课题气质实时推导舞台氛围肌理 `theme.backdrop`（`soft-glow`、`dot-grid`、`line-grid`、`editorial-frame`、`clean`）及等宽跳动读数（`tabular-nums`）；
   - 提供八大空间版式母版（`hero-focus`、`split-stage-left`、`split-stage-right`、`top-stage-bottom-console`、`bento-asymmetric`、`dual-contrast`、`annotated-canvas`、`diagnostic-focus`）与结构化流程图节点（`.cw-diagram-flow` / `.cw-node`），服务端自动拦截连续 3 页重复版式或 5 页以上版式单一（`MONOTONOUS_LAYOUT`）。
2. **高教育价值交互组件与防伪交互门禁**：
   - **反伪交互门禁（`SHALLOW_INTERACTIVITY`）**：4 页及以上课件若仅使用浅层点击切换（`data-cw-tabs` / `data-cw-reveal`）而无深层认知交互，服务端直接打回重构；
   - **POE 预测—观察—解释闭环（`data-cw-poe`）**：引导学生先做直觉预测，再拖动参数或切换预设触发实时对比与机理解析；
   - **多表征公式联动与临界提示**：`Courseware.bindControls` 自动脉冲高亮公式条中关联的 `[data-cw-var]` 符号，`Courseware.setThreshold` 在进入临界区时点亮警示横幅；
   - **反事实 / 双态对照开关（`data-cw-compare`）**：支持「原文 / 反事实删改 / 同屏并排对比（`both`）」，直观呈现修辞论证张力或对照实验差异；
   - **迷思概念诊断测验（`data-cw-quiz`）**：支持 `data-cw-misconception` 典型误区标签与 `data-cw-goto-slide` 一键跳回前序实验页现场验证。

---

## 4. 核心模块清单

- **协议契约层**：[html-courseware.ts](file:///d:/code/dsh/dsh-agent-contracts/src/html-courseware.ts)、[index.ts](file:///d:/code/dsh/dsh-agent-contracts/src/index.ts)
  - 新增 `HTML_COURSEWARE_MEDIA_TYPE`（`text/html; charset=utf-8`）、`CoursewareBuild` 输入契约与 `CoursewareBuildResult`（`ok: true | false` 可自愈校验结果）。
- **工作区编译器、校验器与摘要提取**：
  - [html-courseware.ts](file:///d:/code/dsh/dsh-agent-workspace/src/html-courseware.ts)：实现 WCAG 2.1 对比度校验、100% 离线零外部依赖审查、CSS 逐页 `#cw-slide-N` 作用域隔离、V8 `new vm.Script` 语法静态解析（绝不在服务端执行模型脚本）、交互活跃度门禁及幂等导出回执。
  - [repository.ts](file:///d:/code/dsh/dsh-agent-workspace/src/repository.ts) & [summary-text.ts](file:///d:/code/dsh/dsh-agent-workspace/src/summary-text.ts)：支持 `.html` 课件存储、下载与按页可见文本自动摘要提取。
- **权限与运行时注册**：
  - [repository.ts](file:///d:/code/dsh/dsh-agent-run-control/src/repository.ts)（Run-Control 工作区令牌授权）与 [engine.ts](file:///d:/code/dsh/dsh-agent-runtime-dsh/src/engine.ts)（`courseware_build` 工具暴露）。
- **Agent 定义与本地发布脚本**：
  - [html-courseware-agent.v1.json](file:///d:/code/dsh/dsh-agent-catalog/definitions/html-courseware-agent.v1.json)（零预设风格推导系统提示词 + 内联技能 `interactive-courseware-kit`）。
  - [html-courseware.mjs](file:///d:/code/dsh/dsh-agent-deploy/native/html-courseware.mjs)（构建服务后执行 `node dsh-agent-deploy/native/html-courseware.mjs --publish`）。课件卡片按最新授权版本新建会话。若租户尚无默认定义或默认定义已是课件，发布新版会同步更新租户默认版本。其他默认定义保持不变。已有会话沿用绑定版本，只有显式撤权才移除该版本的执行授权。
