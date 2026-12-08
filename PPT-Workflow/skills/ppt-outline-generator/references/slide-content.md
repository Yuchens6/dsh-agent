# 逐页展示内容与素材规划

读取已确认的大纲和第一阶段四份产物。优先处理 `content_task.requested_page_ids`。`reusable_page_ids` 由工作流按证据、原图和页面指纹判定。用户定向改文案时只提交更改页。仅需对齐新页序或刷新汇总时提交空 `pages`。

展示内容用可以直接上屏的正式文字写成，保留原有页序、核心观点、专有名称、日期、数字、单位与必要限定。围绕该页受众和问题选择信息关系。该页缺少可靠数据时写明缺口。发现已确认大纲有实质冲突时把原因写进 `blockers`，请用户改大纲。仅有主题时允许创作解释或教学文案，具体统计数据必须有资料依据。

将资料出处登记在 `source_block_ids` 和对应事实、数字或图表的来源字段。常规 PPT 的上屏文案及图表标签只写观众需要的信息。用户明确要求或交付规范要求引注时，按指定格式展示；详细的 Word 章节、原文位置和解析标记保留在项目记录。

## 提交结构

根对象为 `pages` 和 `blockers`。`pages` 是页号到逐页草稿的映射。`blockers` 是字符串数组。每个提交页面有以下字段，空项使用空数组、空映射或 `null`。

| 字段 | 写法 |
| --- | --- |
| `title`、`subtitle` | 完整正式标题和可选副标题。 |
| `body`、`highlights` | 上屏句子的数组。重点信息应为独立展示文字。 |
| `groups` | `[{"heading": "分组标题或 null", "body": ["展示正文"]}]`。 |
| `facts`、`numbers` | 事实项含 `text` 和 `source_block_ids`。数值项含 `label`、`value`（保持原字符串）、`unit` 和 `source_block_ids`。原文没有单位时用 `null`。 |
| `source_block_ids` | 页内实际用到的全部资料块，包含数字、图表及单位引用。 |
| `relationships` | `primary` 是主关系，`secondary` 为辅助关系数组。可用 `parallel`、`comparison`、`progression`、`cause_effect`、`chronology`、`process`、`hierarchy`、`part_to_whole`、`trend`、`composition`、`problem_solution`、`claim_evidence`、`definition`。 |
| `page_type`、`density` | 推荐页型如 `analysis`、`comparison`、`data_trend`、`data_breakdown`、`data_table`、`source_note`、`process`、`mixed_content`。密度为 `low`、`medium` 或 `high`。其他页型见 `slide_content.py`。 |
| `must_keep`、`gaps`、`notes` | 必须保留且已展示的原句片段、缺口和注意事项。标题、正文、分组、重点和原始表格数据可承载必须保留的信息。 |
| `assets`、`omit_assets` | 素材编号到用途说明或省略原因的映射。默认沿用已确认的大纲搭配。用 `omit_assets` 记录证据不足或无使用理由的图片。 |
| `visuals` | 数组。表格、折线图、柱状图等包含 `kind`、`purpose` 和 `source_block_id`、零基 `rows`、`columns`、`unit`、`unit_source_ids`，或用 `number_indices` 指向已引用的数值。选表格行时把表头列为首行。流程图、时间轴、关系图和装饰用 `kind`、`purpose`、`subject`。`ai_image` 再记录 `count`。 |

图表类型为 `table`、`line_chart`、`bar_chart`、`pie_chart`、`scatter_chart` 或 `area_chart`。其他视觉需求用 `flowchart`、`timeline`、`relationship_diagram`、`ai_image` 或 `decoration`。以原文关系记录用途、内容及需要的数量。

## 图片判断

读取角色、图注、附近正文、文档章节和页主题。优先用现成记录确认含义，无法判断时再查看原图。只有确有内容价值才重复引用。统计数据与原图口径不同的情形写清各自单位。

把用户明确指定的页号、必用条件、素材用途、特殊说明及裁切许可写入 `set-content-asset` 的 JSON。原图、真实截图和 Logo 默认原样保留，风格参考图仅做视觉依据。裁切、再创作和按数据重建分别由用户授权。用户明确允许再创作或重建才设置 `allow_recreation` 或 `data_reconstruction`。使用重建图需同时给出可校验的原始数据。

来源、比例、独立图片槽位要求、素材统计和未使用原因由发布器汇总。正式文案、来源、数据和可视需求使用同一份 JSON 发布，再渲染成 Markdown。
