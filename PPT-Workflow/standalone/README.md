# 独立模型预览入口

直接读取本机模型配置，生成逐页课件图片和编号总览。不导入 DSH（智能体执行框架）包，不依赖平台服务、数据库或消息队列。

这是独立的**课件预览模式**：直接生成内容计划、完整页面图片和观察记录，不写入原生产工作流的批准状态，也不自动批准封面或转换 PPT。原 `workflow.py` 生产模式、用户确认和 R28（可编辑重建）流程保持独立。

## 准备与运行

Node.js（运行环境）24 或更新版本。仓库已安装依赖时可直接运行；独立复制本目录后先执行 `npm ci`（按锁文件安装依赖）。

在仓库根目录执行：

```powershell
node PPT-Workflow/standalone/preview.mjs --project my-lesson --topic 出师表 --pages 10 --source D:/materials/出师表.md
```

默认使用仓库根目录 `.env`（文本配置文件）及 `.env.qwen-image`（图片配置文件）；可用 `--env` 和 `--image-env` 指定其他文件。密钥不会写入输出清单或日志。

| 配置 | 读取字段 |
| --- | --- |
| 文本与视觉 | `DEEPSEEK_API_KEY` 或 `LLM_API_KEY`；`LLM_MODEL` 或 `DEEPSEEK_MODEL`；`DEEPSEEK_BASE_URL` 或 `LLM_BASE_URL` |
| 生图 | `IMAGE_GENERATION_API_KEY`、`IMAGE_GENERATION_MODEL`、`IMAGE_GENERATION_URL` |
| 可选 DNS（域名解析） | `IMAGE_GENERATION_DNS_OVER_HTTPS` |

视觉与文本使用完全相同的模型、地址和密钥；不读取 `.env.multimodal`（原视觉模型配置），也没有备用视觉模型。首次运行发送实际图片文字识别探针，不能读图时停止。

当前生图适配器使用千问原生多模态接口，以真实首页图片作为其余页面的参考。每次调用生成一张完整课件图。直接使用供应商支持的 1664×928 画布并保存原图，不拉伸至 1920×1080，不做图片转可编辑 PPT 的擦字处理。

输出位于 `runs/<项目名>/`：

- `pages/`：原始页面图片。
- `overview.png`：带编号的全套预览。
- `index.html`：可在浏览器中打开的逐页预览。
- `plan.json`：模型生成的文案与视觉计划。
- `calls/`：提示词、真实模型调用和视觉观察记录。
- `manifest.json`：本次配置中的模型名、输入指纹与完成状态，不含密钥。

同样命令可以续作，已保存的图片不会重复收费生成。图像请求发出但结果不明确时保留 `started`（已发出）记录并停止，不自动重试；收到图片地址但下载失败时，可以续作下载原回图。进程硬退出留下 `.running`（运行锁）时，应先确认旧进程已经结束再移除锁。更改文案、模型或素材需换项目名。

此命令实际调用远程模型，会产生供应商费用。默认串行生图，不自动重画质量不佳的图片；视觉结果如实保存为预览观察，不等于成品质量保证。

## 图片转 PPT

完整预览生成后，可以直接合成 PowerPoint（演示文稿）文件：

```powershell
node PPT-Workflow/standalone/to-ppt.mjs --project my-lesson --output D:/output/课件.pptx
```

每张原图对应一页，按编号顺序嵌入，保持比例和原始图片像素，不擦字、不重新生图。文案同时放入演讲者备注。此导出为图片型 PPT，图片里的文字不能逐字编辑；需要原生可编辑对象时应使用生产工作流的 R28 转换。命令拒绝覆盖已有输出文件。
