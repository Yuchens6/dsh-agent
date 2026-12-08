# 使用和配置

## 命令

从 Work 根目录运行，使用 Python 3.10 或更新版本，安装所需的 Pillow。

```powershell
$generator = 'skills/ppt-image-generator/scripts/generate.py'
$project = 'PPT模板规划/生图验收'
python -B $generator --project $project init
python -B $generator --project $project status
python -B $generator --project $project run --page PAGE-002 --page PAGE-004 --page PAGE-007
python -B $generator --project $project preview
```

- `prepare` 校验输入并同步状态，给出 `queued`、`skipped`、`waiting` 和 `blocked` 列表。`run` 同时分发人工任务或运行 API，原生模式由 Agent 接手执行。
- `--page` 与 `--page-type` 可重复，合并所选页面。两者省略时处理全套。传 `--regenerate` 时明确指定页面或页型。已有版本原位保留，新图进入候选目录。
- `--mode agent_native --capabilities <JSON>` 可显式指定原生模式，API 或人工同理。能力文件例子可以参考试跑目录的 `generation_logs/codex-capabilities.json`。重新运行时按当前会话能力生成或核对该文件。
- `run --mode manual --page-type 图文页` 导出人工生图包。每个任务包含提示词快照、建议图名、画幅和实际参考图副本。按建议文件名保存，允许改图片扩展名。多个同名版本、旧凭据或误命名文件由 `import` 标记为待确认。已知归属可以读取 `task.json` 后用 `record <页号> <token> --image <路径>` 明确归档。
- `record` 使用任务凭据，重复提交同一凭据复用已归档版本。归档图缺失时，按原图和已登记哈希恢复同一版本。中断后用 `prepare` 查看 `waiting` 和 `recoveries`，取回或登记同一次回图。非 16:9 原图保留为待处理，确认裁切后使用 `record <页号> <token> --crop`。等待超时仍保留原任务，核实上一次调用已结束且获取不到可用回图后，用 `fail <页号> <token> --reason '<已核实的失败原因>' --temporary` 释放。有回图或下载记录且已核实无法使用时，可加 `--discard-return` 释放，原文件保留。
- 检查响应中的阻塞及失败原因。CLI 退出码 0 表示流程执行成功，2 表示有阻塞、失败或待确认。人工等待导入与待裁切是可恢复状态，以索引为准。

### 整套人工确认

- 生图完成后，`generation_report.md` 列出本地缩略图总览。用 `preview` 读取同一组图的路径和指纹。每页使用与当前输入匹配的最新有效版本，沿规划顺序展示页号和版本。缺页时返回待处理页号。
- 按用户指定的页号执行 `run --regenerate --page PAGE-004`。已有版本保留，新版本归档后重新出总览。
- 总入口同时传入 `--regeneration-request <请求凭据>`。同一请求继续运行时复用已领取任务和已归档版本。
- 用户明确确认展示的整套图片后，执行 `confirm --fingerprint <总览指纹>`。确认绑定这次的页序、版本和图片哈希。缺页、任务进行中或图片已变更时拒绝确认。
- 图片转可编辑 PPT 从 `handoff` 取得当前 `approved_images.json`。有效清单使用 `confirmation_mode: manual_batch` 和 `set_status: passed`。逐页读取 `final_image_path`、`final_image_version`、`image_sha256`、`replaceable_elements`、`visual_spec` 和 `editable_notes`。封面路径可为绝对路径，其余图片路径相对模板项目。

## 正式输入

默认读取模板项目中的 `prompts/prompt_index.json`，规划从其 `plan_path` 得到。上游已有路径以 Work 根目录解释。生成配置中的 `prompt_index` 和可选 `plan` 相对模板项目解释，也支持绝对路径。覆盖 `plan` 时须匹配索引记录。

正式内页使用 `production / ready` 且 `sendable: true`。封面使用 `reuse_cover`。解析上游封面、风格、负面词、对应页面规划、独立版式规范、完整提示词及附件。仅校验本次选中页需要的规范和图片。全局视觉规范、逐页提示词及版式来源发生变化时，先重新组装上游提示词。保留 `layout_provenance` 作为出处，实际发送以 `references[].use` 为准。

### 内容项目的观察记录

内容项目优先读取当前 `workflow_state.json` 的 `checkpoint.prompt_build`。生产入口先登记首批内页，审核期间只允许分发首批。索引中 `references[].use` 为真的附件均须实际传递。原生归档用 `record ... --transport <方式> --reference-sha <哈希>` 登记已发送的附件顺序。

`inspect-content P03 --observation <JSON>` 的字段如下。位置一律使用正式归档底图的归一化左、上、右、下坐标。

| 字段 | 内容 |
| --- | --- |
| `image_sha256`、`method` | 本次测量使用的归档底图哈希和实际观察方式 |
| `image_slots` | 每个保真槽位号对应一组实测净空坐标 |
| `protected_regions` | 正文、图注或其他实际受保护区域，防止合成覆盖 |
| `data_regions` | 每个数据槽位对应 `bbox_ltrb`、`issues` 和可选的 `observed_data`。未发现时填写空坐标和原因 |
| `observed_data` | 实际看到的 `rows` 与 `unit`，或 `values` 中的 `label`、`value`、`unit`。只有逐项匹配时才标记目视转录一致 |
| `text_issues` | 文案缺失、误字或需后续修复的事项 |

改变原图位置可提交新测量记录在同一底图上重新合成。完成正式素材替换后，如底图、文案、数据、其他图形和风格仍匹配，可用 `--reuse-base`。过小、重叠或含正文的槽位需要校准，无法腾出空间时点名重生。

确认 B 完成后，`handoff` 提供 `final_image_path`、`design_image_path`、`raw_image_path` 及相应哈希，另含正式 `content_ref`、原图 `image_slots` 和结构化 `data_regions`。坐标以 `size` 所示归档画布为基准。确认指纹包含页序、图像版本、哈希与核对记录。处于待重建状态的数据随清单传递。

## 配置字段

`init` 在项目中写入[默认配置](generation_config.json)。主要字段如下。

| 字段 | 用途 |
| --- | --- |
| `mode` | `auto`、`agent_native`、`api`、`manual` |
| `output.width`、`output.height` | 最终目标分辨率，默认 1920×1080。精确 16:9 的更大图保留原像素 |
| `output.min_width`、`output.min_height` | 默认原有效画面至少 1280×720。合格的小图可等比例放大 |
| `native.lease_seconds`、`native.retries` | 等待提示时长和已明确释放的临时失败重试次数 |
| `api.endpoint`、`api.model`、`api.key_env` | HTTPS 完整端点、服务商模型名、密钥环境变量名 |
| `api.size`、`api.quality`、`api.max_reference_images` | 按服务商支持配置，参考图数量不足时优先保留确认封面 |
| `api.workers`、`api.timeout_seconds`、`api.retries`、`api.request_interval_seconds` | 并发、单次网络等待、临时失败上限和全批次请求发起间隔 |
| `api.budget_limit`、`api.cost_ceiling_per_request`、`api.currency` | 同币种的批次预算、服务商单次费用上限。建议用十进制字符串配置 |

设置密钥时仅使用环境变量或在启动环境中注入。配置和日志只记录变量名。已核实服务商、附件、计费和预算且得到用户确认后，运行 `run --mode api --allow-paid-api`。预算在每次发起请求前预留，费用未知时占用预留全额，并记录为未知。已发出请求可能已扣费。上限基于配置的服务商报价，本地程序检测到实收超过单次上限后停止新请求。

### API 适配器

- `json_base64` 发送 JSON，含 `model`、`prompt`、`size`、`quality`、`n=1`、`aspect_ratio="16:9"` 和按用途排列的 `references[]`。每个参考项含 `role`、`purpose`、`mime_type` 与纯 `base64`。
- `multipart_images` 发送 `multipart/form-data`，带同样的模型、提示词、尺寸、质量和数量字段，按顺序用 `image[]` 附件上传参考图。使用已核对支持该协议的编辑端点。
- 两者均使用 Bearer 认证，并读取 `data` 中一张图片的 `b64_json` 或 HTTPS `url`。服务商若提供 `cost: {amount, currency}`，记录同币种费用。增加协议时参考 `scripts/api.py` 的 `ADAPTERS` 注册点，按目标服务商契约扩展请求和解析。
- 生图 POST 超时或结果不明时，保留本次任务，先核实结果。返回图片地址后会先保存下载记录。下载失败时，在已授权的 API 模式续跑，继续下载同一结果。

## 索引与文件

`generation_index.json` 的 `pages` 按唯一页号取值。生成图片和本项目历史路径相对模板项目，输入和引用路径相对 Work。确认封面的当前路径可为绝对路径。当前引用图从 `current_image_path` 读取，候选从 `versions` 中按版本号读取。

| 目录或字段 | 约定 |
| --- | --- |
| `generated_images/` | 页面首版，使用例如 `002_toc_v001.png` 的不覆盖命名 |
| `candidate_images/` | 重生成的后续版本。当前图片仍由索引独立指向 |
| `page_previews/` | 整套页面的编号缩略图。大型文稿会分成多张图片 |
| `approved_images.json` | 人工确认后的正式交付清单 |
| `generation_tasks/` | 每页任务、执行快照、收到的原图及逐次尝试信息 |
| `generation_logs/` | 任务事件、能力记录。API 请求与实际费用在索引的 `api_runs` |
| `input_hash`、`result_input_hash` | 当前请求与最近成功结果的指纹，配合文件哈希识别复用 |
| `status` | `pending`、`generating`、`awaiting_import`、`generated`、`retry_pending`、`failed`、`stale`、`reused` |

生图器校验格式、像素、比例、透明度和文件哈希。历史审核状态随原任务和版本留档。用户确认总览后，生图器更新采用版本，转换环节通过 `handoff` 复核正式清单。
