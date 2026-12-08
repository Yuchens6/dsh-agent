# Word、PDF 文档插件调研与接入建议

日期：2026-11-06。范围：核对社区仓库、源码和依赖声明，并对照本项目；尚未安装或运行候选插件，不代表兼容验收通过。

## 结论

社区已有实现。建议优先复用解析引擎与 DSH 原生工具插件，平台补充用户授权、版本化文件访问、会话关联和转换隔离。无需自行编写 PDF 或 Office 文件解析器。

研究时项目锁定 DSH `0.1.1-rc.2`（2026-11-13 已升级至 `0.2.2-rc.2`），其图片附件限制不能推广为所有 DSH 版本的限制。上游当前 `AttachmentStore` 已提供 `FileAttachmentRef`、`admitEncodedFile`、`saveFile`、`saveFileStream`、`readFileStream` 等通用文件接口。通用文件能保存原始字节，不表示模型能直接理解 PDF 或 Word；仍需要文档读取工具。

来源：[上游附件接口源码](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/attachment/attachment/src/index.ts)。该链接是变化中的主分支，正式升级必须固定版本并验证完整依赖组合。

## 候选

| 候选 | 已核对能力 | 本项目的适配判断 |
|---|---|---|
| `@jiaoqsh/dsh-document` 0.1.3 | `read_document` 原生工具；Word、PDF 等转 Markdown（轻量标记文本）；分页读取，PDF 页码及扫描页提示；通过 `ctx.fs` 文件服务读取 | 最适合首先实现“上传后分析”。提供转换器导出，可适配本项目授权文件入口；不含 OCR（光学字符识别） |
| `taxueseek/dsh-files` | PDF、DOC、DOCX、XLSX 解析，以及附件列表、导出和网页附件面板；使用较新 DSH 原生上传 | 适合参考新版原生附件完整生命周期。网页部分依赖官方 DSH 客户端，不能直接出现在本项目自建前端；当前依赖要求包含较新文件服务接口 |
| `@yadsh/dsh-documents` 0.8.1 | 文档读取、创建、转换、比较、表格；可配置 Pandoc（文档转换器）、LibreOffice（办公套件）、Docling（文档解析工具）等后端 | 适合后续“生成 Word/PDF 与文档比较”。需要额外部署后端，并审查其自身文件系统写入和工作流状态，避免重复平台现有职责 |
| `dsh-doc-attach` | 上传入口及 `document_outline/search/read`（文档大纲、检索、读取）工具，支持 PDF、Word、PowerPoint | 文档问答交互值得参考。其上传入口按本机回环、无认证场景设计，不能原样作为平台多用户入口；不含 OCR |

源码依据：

- [jiaoqsh 文档插件](https://github.com/jiaoqsh/dsh-document)，核对提交 `b99076f1eba6653a9cd5da5897bddada46f98ceb`；[工具实现](https://github.com/jiaoqsh/dsh-document/blob/b99076f1eba6653a9cd5da5897bddada46f98ceb/src/tool.ts)。声明兼容范围覆盖 `0.1.1-rc.2`，但开发依赖使用 `0.2.0-rc.2`，仍需实际测试。
- [taxueseek 文件插件](https://github.com/taxueseek/dsh-files)，核对提交 `900d4b4904ab81e9c63f534db6d7937c8b2386d9`；README（项目说明）与包声明的版本要求需要一起核对。作者明确提醒 npm 上裸名 `dsh-files` 并非该仓库的包，不应按裸名安装。
- [yadsh 文档插件](https://github.com/xarleyn/dsh-plugins/tree/ac434a1855deb6736f48da5c3d95e8f71f29698a/plugins/dsh-documents)，固定提交核对版本为 `0.8.1`。网页搜索缓存的旧包元数据可能仍显示 `0.5.1`，不能据此选版本。
- [文档拖放插件](https://github.com/kkc97328-ship-it/dsh-doc-attach)。

这些都是社区项目。市场收录、版本范围及上游自测不能替代在本平台的验证。

## 与 PPTAgent 接入方式的关系

本项目现有 PPTAgent（演示文稿智能体）接入是：DSH 原生工具 → 运行授权 → 工作区版本化读取 → 独立转换服务 → 工作区提交产物。可复用这种职责划分，不能把演示文稿渲染器直接当作 Word/PDF 解析器。

建议未来项目划分：

- `dsh-plugin-documents`：DSH 原生文档工具插件，按需读取、返回页码或段落位置、传播取消信号；不管理登录、队列或模型上下文。
- `dsh-agent-document`：文档解析与转换服务，封装选定社区解析引擎；不持有用户数据库、模型或对象存储密钥。转换作业只接收已授权版本字节。
- 现有 `dsh-agent-workspace`：源文件与结果存储、用户归属、版本、会话文件树、下载和文件总结任务。
- 现有 `dsh-agent-run-control`：工具权限、工作流步骤授权、运行状态、取消与调用记录。
- 现有 Chat/API/Web：上传入口与消息附件关联；继续延迟创建会话，不因为选择文档就创建空会话。

DSH 决定何时调用工具、如何继续分析、压缩上下文及执行工作流。文档服务只转换数据；不能另起一套模型对话编排。

## 推荐顺序

1. 先做 DSH 版本升级兼容验证，使通用上传沿用原生文件接口；不只升级单个附件包混用接口版本。
2. 使用 `@jiaoqsh/dsh-document` 做 DOCX 与有文本层 PDF 的读取验证。它依赖的 anydoc（文档转换引擎）发布了 Windows x64 二进制包，PDF 使用 WASM（可移植二进制执行格式）；是否能在本机完整运行仍需测试。
3. 为插件挂载受限的 `ctx.fs` 文件服务适配器，只提供经当前运行授权的文件字节；或者在独立服务调用其导出的转换器。两种方式均不开放任意宿主路径。
4. 增加扫描件 OCR 后端。未开启时明确返回需要 OCR 的页，不能将空结果当作阅读完成。
5. 再增加 Word/PDF 生成与修订比较，可参考 `@yadsh/dsh-documents`，复用现有 PPTAgent 转换服务模式。

文本层 PDF 与 DOCX 提取为文本后可以由纯文本模型分析，不必使用视觉模型。扫描图像中的文字需要 OCR；对图表或版面作视觉理解时另用视觉模型。

## 接入验收条件

需要实测：中文段落与表格、PDF 页码、Word 段落定位、加密与损坏文档、扫描件提示、长文档分页、上传重试、跨用户拒绝、取消与超时、产物版本及下载、插件调用追踪。Word 原文件没有固定打印页码，未排版渲染时应引用标题/段落/表格，不能伪造页码。

本轮只完成调研与选型建议，没有修改依赖锁文件、升级 DSH、启用社区代码或变更正在运行的服务。
