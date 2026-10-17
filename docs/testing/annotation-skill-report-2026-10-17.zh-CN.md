# 知识标注技能验收

日期：2026-10-17。技能名称：`knowledge-annotation`（知识标注助手）。

交付物：[ZIP（压缩包）](../examples/knowledge-annotation.zip)、[技能正文](../examples/knowledge-annotation/SKILL.md)、[字段规范](../examples/knowledge-annotation/references/schema.md)、[完整示例](../examples/knowledge-annotation/assets/example.json)。资源仅为只读文本，没有脚本、密钥或权限扩张。

## 检查结果

- `npm run typecheck`（类型检查）通过。
- `npx tsx --test tests/annotation-skill.test.ts`（专项测试）4 项通过、0 失败、0 跳过。
- 实际技能上传解析器接受最终 ZIP，包内资源与源文件一致；自动发现及手动调用保持默认启用。
- 示例通过当前统一标注校验器，可生成 PostgreSQL（关系型数据库）和 LightRAG（图谱检索服务）数据包；计划接入关系保留计划和未上线限定。
- 使用 PGlite（轻量 PostgreSQL 引擎）验证示例实际事务导入、幂等、完整新版本和旧发布保留。
- 错误端点标识、悬空证据、记录上的未知证据字段、读者权限及后端字段被标注校验器拒绝。

`skill-creator`（技能创建器）的通用校验脚本已尝试运行，但本机缺少 PyYAML（Python YAML 解析库），未执行其检查逻辑；没有安装依赖。采用项目真实上传解析器以及标注校验器进行替代验证，不将未执行的检查算作通过。

## 边界

本轮没有将技能上传到任何用户账号、安装到个人技能目录或修改智能体配置，没有发送真实资料给模型。没有进行真实模型行为评测；测试证明包和示例可用，不证明模型每次都能正确抽取事实。技能明确区分人工自检与程序校验；歧义需标注人员确认，不能由通过结构校验替代事实审阅。

没有新开放发布、数据库或资料外发权限。生成标注不代表已入库或上线。使用方法见[知识发布器](../knowledge-publisher.zh-CN.md#2-统一文件)。
