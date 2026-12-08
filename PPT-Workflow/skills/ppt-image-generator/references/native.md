# 原生工具调用

使用平台当前提供的真实工具。先确认有没有办法把指定参考图传给工具，并把返回像素写回模板目录。把工具名、检测结果和限制放进当前项目的能力 JSON 用于 `--capabilities`。字段为 `tool`、`image_generation`、`reference_read`、`reference_input`、`multiple_references`、`aspect_control`、`result_access`、`local_save`、`batch_execution`，可附 `reference_transport`、`reason`。能力值用布尔值或 `"unknown"`。对当前会话逐项核对后再使用。

## Codex Work 的附件与保存

1. 在支持本地参考图的会话，按当前工具文档上传 `effective_references` 中的本机绝对路径。先打开需要的图片以核对它的身份和角色。
2. 当 `referenced_image_paths` 无法读取本机文件、且工具支持对话图片时，可先将本次实际附件依序呈现为图像，再通过工具的 `num_last_images_to_include` 使用这些图像。一次只准备一页附件。重新呈现已确认封面，不让前一页生成图成为下一页参照。只有能识别最近图像确为本次附件时才使用这条路径。
3. 优先使用工具提供的真实落盘文件。仅返回图像 data URL 时，可在工具编排环境取得其 Base64 部分，批量写入任务目录内的临时文本，再严格解码到 `begin` 返回的 `raw_path`。保留原始图像字节，不把编码文本放进对话或索引。校验解码图并清理临时编码文本。Windows 避免通过命令行参数传超长 Base64。原图可用后，执行 `record`。参考传输方式可用 `--transport conversation_images` 或工具实测的方式登记。
4. 内容项目在 `record` 中按顺序为每张实际传入的图重复传 `--reference-sha <sha256>`，并用 `--transport` 记录附件通道。此记录是 Agent 对实际提交的确认。尚未登记时保留原图，补交同一次任务凭据和附件信息即可恢复。
5. 如果无法确认实际附件或无法取回图片，记录对应失败原因。按模式选择规则继续。本地程序负责准备、索引、验图和归档，原生生图由 Agent 调用。
