# 统一标注与知识发布器

日期：2026-10-17。模块：`dsh-agent-knowledge`（知识访问服务）中的 `knowledge-publisher`（知识发布器）。

实现统一 JSON（结构化数据格式）标注、校验、双后端数据生成、PostgreSQL（关系型数据库）版本化导入和 LightRAG（轻量图谱检索增强生成服务）Python（脚本语言）导入桥。人工不再分别编写两套后端数据。默认命令只生成发布包，不联网、不连接数据库。

## 1. 架构与职责

```text
统一标注 → 校验／规范化 → 不可变发布包
                           ├─ PostgreSQL 独立版本语料 → 数量读回检查
                           └─ LightRAG 独立目录 → 图谱导入 → 关闭重开读回
                                               ↓
                                     暂存报告，不自动切换在线来源
```

发布器是可信运维命令和可复用 TypeScript（类型化脚本语言）接口，不是浏览器公开接口、DSH（DeepSeek 智能体执行框架）工具或 MCP（模型上下文协议）写工具。在线知识服务继续只读，不持有发布管理凭据。

**自动化范围：**标注后的格式转换、分片、导入和验证自动完成。首次仍需准备数据库账号、LightRAG 环境和向量服务。当前不含上传页面、任务调度、自动部署查询服务或线上来源自动切换。它解决“不再人工整理两套数据”，不是宣称无人值守的完整运维。

## 2. 统一文件

标注人员也可上传[知识标注助手技能包](examples/knowledge-annotation.zip)到网页技能库，名称填写 `knowledge-annotation`，再在智能体中选择该技能。对话示例：`/knowledge-annotation 请把以下原文整理为统一知识标注JSON，知识库id为company-handbook，新建版本1。原文：……`。修改旧文件时同时提供完整旧JSON与修改要求。技能没有额外抽取／向量调用，但对话本身仍使用已配置聊天模型；敏感资料应先确认有权交给该模型处理。

技能默认生成文本并说明自检状态，不假装执行程序校验；若要保存文件，需用户明确指定路径且智能体具有工作区写权限。需要发布时另走下文运维命令，不因使用技能自动获得数据库或读者管理权限。

可运行示例：[annotation.example.json](../dsh-agent-knowledge/annotation.example.json)。旧 [corpus.example.json](../dsh-agent-knowledge/corpus.example.json) 也可直接输入。

| 字段 | 中文及用途 |
| --- | --- |
| `schemaVersion` | 格式版本，目前为 1；未知版本拒绝 |
| `id` / `version` | 逻辑语料标识／内容版本；内容更新应递增版本 |
| `documents` | 证据文档；每项 `id/title/content` 为标识／标题／正文 |
| `records` | 结构化记录；`attributes` 为标量属性集合 |
| `entities` | 实体；`id/name/type/description/aliases` 为标识／名称／类型／说明／别名 |
| `relationships` | 有向关系；`source/target/relation` 为起点实体／终点实体／谓词 |
| `evidence` | 实体和关系的证据文档标识列表，缺省为空，必须引用本文件文档 |

证据为空代表人工直接提供的事实，不伪造原始资料。关系两端必须存在，各类标识不得重复。未知字段、路径型标识、空库、无效文本和悬空引用拒绝。文件最大 16 MiB（二进制兆字节），沿用现有语料字段及数量上限。编码为 UTF-8（八位统一字符编码）。

标注文件不写后端、端点、密钥或权限。逻辑语料标识不是租户安全边界；以后做用户上传时必须由可信服务绑定租户和发布目标，不能直接公开此运维命令。

## 3. 发布包与映射

目录名由逻辑语料摘要、内容版本、适配器版本和内容摘要构成，不将用户标识当作任意路径。发布文件如下：

| 文件 | 作用 |
| --- | --- |
| `annotation.json` | 规范化标注，是源数据真本，保留稳定标识与证据关联 |
| `postgres.json` | 现有 PostgreSQL 导入格式，使用独立发布语料标识 |
| `lightrag.json` | LightRAG 自定义图谱格式，包含片段、实体和关系 |
| `mapping.json` | 原始实体／关系标识与上游内部名、证据的映射 |
| `manifest.json` | 清单、数量、SHA-256（安全哈希算法）摘要及差异提示，最后写入 |
| `receipt-*.json` | 命令阶段和各后端结果，不包含凭据或正文 |

同一输出根目录内，同语料、同版本不同内容拒绝；重复输入幂等。版本认领文件不跨机器协调。生成物读取时重新计算并完整比对，篡改拒绝。

PostgreSQL 保留名称、别名、方向和平行关系；证据关联保存在真本／发布包，既有在线关系协议没有新增文档关联字段。

LightRAG 中，实体内部名使用稳定摘要，业务名称、别名和原标识保留在描述与证据片段，避免同名合并。每条有向关系转为独立“关系事实节点”，再连接主语与宾语；原方向和谓词保留在描述中，平行、反向、自环事实不被无向边覆盖。查询可能显示内部名，业务名称可从片段获得。此表示增加图跳数，不保证与 PostgreSQL 召回或排序一致。

文档与结构化记录自动按 Unicode（统一字符编码）码点分片，不切断代理项。记录在 LightRAG 中是文本证据，不提供 PostgreSQL 等值过滤。片段包含事实标注和证据标识，原始文档另存可检索片段；不声称把多个证据文档完整映射为上游原生来源边，也没有跨后端统一的历史引用下载接口。

## 4. 命令

以下在仓库根目录运行，先执行 `npm run build`（构建）。

### 4.1 默认只生成数据，不接触后端

```powershell
node dsh-agent-knowledge/dist/publish.js `
  --file dsh-agent-knowledge/annotation.example.json `
  --out .local/knowledge-publications
```

报告 `phase: prepared`（已准备）不代表已导入。

### 4.2 PostgreSQL 自动导入

将 [publisher.env.example](../dsh-agent-knowledge/publisher.env.example) 复制到私有目录，填写 `KNOWLEDGE_PUBLISH_DATABASE_URL`（知识模式管理账号连接地址），预先完成现有知识模式迁移。不要使用只读账号或超级用户。

```powershell
node --env-file=.local/knowledge/publisher.env `
  dsh-agent-knowledge/dist/publish.js `
  --file dsh-agent-knowledge/annotation.example.json `
  --out .local/knowledge-publications --targets postgres --publish
```

复用原有事务导入；只写新发布语料，不覆盖正在使用的 `company-handbook`。相同包重试幂等，报告 `corpusId` 是新发布语料标识。

### 4.3 LightRAG 自动导入

独立 Python 环境预先安装 `dsh-agent-deploy/knowledge/requirements.txt`，锁定 `lightrag-hku[api]==1.5.7`。本轮没有安装或调用真实服务。发布配置增加：

| 配置 | 中文及要求 |
| --- | --- |
| `KNOWLEDGE_PUBLISH_EMBEDDING_BASE_URL` | 向量服务基础地址，追加 `/embeddings`（向量生成接口）；非回环地址必须使用 HTTPS（加密超文本传输协议） |
| `KNOWLEDGE_PUBLISH_EMBEDDING_API_KEY` | 向量服务凭据，不自动复用聊天密钥 |
| `KNOWLEDGE_PUBLISH_EMBEDDING_MODEL` | 向量模型名 |
| `KNOWLEDGE_PUBLISH_EMBEDDING_DIM` | 实际输出维度，逐批验证维度及数值有效性 |
| `KNOWLEDGE_PUBLISH_EMBEDDING_MAX_TOKENS` | 单条向量输入词元容量，默认 8192，应按模型填写 |

```powershell
node --env-file=.local/knowledge/publisher.env `
  dsh-agent-knowledge/dist/publish.js `
  --file dsh-agent-knowledge/annotation.example.json `
  --out .local/knowledge-publications --targets lightrag --publish `
  --python .tools/lightrag-venv/Scripts/python.exe `
  --lightrag-state .local/knowledge-lightrag `
  --allow-embedding-egress
```

`--allow-embedding-egress` 是本次允许向配置的向量服务发送资料的显式开关，可能产生费用。桥接器禁止语言模型调用，不会重新抽取人工图谱。

使用 `--targets postgres,lightrag` 可一次发布两侧；没有分布式事务。一侧失败时已完成部分仅暂存，不自动上线；重试验证已有结果并补齐未完成后端。

桥接器仅创建独立本地 JSON（结构化数据）、NetworkX（网络图算法库）、NanoVectorDB（轻量向量数据库）存储，不修改既有 LightRAG 实例。每次构建使用新目录，失败目录保留且不原地重试。关闭存储后重开逐项读回实体、关系和片段，成功才原子写完成回执；此检查不是完整向量索引一致性扫描。同发布文件锁不自动抢占，异常退出遗留锁需要运维确认旧进程结束后清理。

### 4.4 接到在线智能体

`phase: staged`（已暂存）不等于已激活：

1. PostgreSQL：可信源配置 `corpusId` 改为报告中的新语料标识，保留读者权限，重启知识服务。
2. LightRAG：`--lightrag-state/releases/` 成功回执包含 `workingDir`（工作目录）、`workspace`（工作区命名空间）。查询服务使用匹配的目录、存储类型、工作区和向量模型；不要让在线服务与离线写入器并发写相同存储。
3. 查询服务实际验收后，再配置受控端点和读权限。智能体继续通过原有知识源标识调用，不需处理导入细节。

本轮不自动改 `.local/native/knowledge-sources.json`、重启平台或扩大权限。以后若需要自动激活，应增加受控绑定、查询验收和原子切换，不让标注文件携带端点或授权。

## 5. 恢复、安全与验证

发布包和失败目录可能包含完整资料，应存私有目录，禁止提交真实包。Windows（视窗操作系统）需设置目录访问控制，文件模式不能替代系统权限。写包中断缺少清单时读取拒绝；确认没有写入者后将残缺目录移出再重建，程序不自动删除资料。旧库和已完成版本保留。

当前没有跨机器版本注册、持久任务调度、自动清理、线上自动切换、远程 LightRAG 写入接口或生产容量结论。

验证使用 PostgreSQL 兼容引擎执行真实 SQL（结构化查询语言），LightRAG 使用持久化假 SDK（软件开发工具包）。假 SDK 测试不能替代真实 LightRAG／向量模型验收。Windows 受限环境可能阻止 Python 本机异步句柄初始化，离线测试需获得本机句柄权限。

详见[本轮测试报告](testing/knowledge-publisher-report-2026-10-17.zh-CN.md)。实现依据：[LightRAG 固定版自定义图谱导入与恢复边界](https://github.com/HKUDS/LightRAG/blob/v1.5.7/lightrag/lightrag.py)、[官方初始化示例](https://github.com/HKUDS/LightRAG/blob/v1.5.7/examples/lightrag_openai_demo.py)。
