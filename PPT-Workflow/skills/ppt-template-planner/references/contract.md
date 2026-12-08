# 输入与交付数据

## 内容生产模式

从 Work 根目录执行。

```powershell
python -B "PPT模板规划/workflow.py" --project <项目名> plan-layout
```

工作流依据已确认大纲和通过校验的最新版内容包规划。必需文件为 `content/slide_content.json`、`content/asset_usage.json`、`content/content_validation.json`、`inputs/asset_index.json`、`inputs/input_manifest.json` 和通用版式索引。前一版内容或素材的发布回执变动后，`status` 返回当前有效节点，使用 `plan-layout` 发布更新。封面和风格规范可选。没有确认封面时按 16:9 作结构规划。

输出沿用 `ppt-template-plan/v1`，使用 `mode: content` 区分。内容模式的 `coverage` 是实测覆盖统计。

| 字段 | 读取方式 |
| --- | --- |
| `version`、`fingerprint`、`inputs` | 计划版本、规划器版本、已确认大纲、逐页包、素材索引、版式索引和可选风格依据。工作流回执为 `checkpoint.layout`。 |
| `pages[].page_id`、`order`、`content_ref` | 保留大纲页号与顺序。按页号定位 `slide_content.json` 的页面对象，检查内容版本与指纹。 |
| `layout_id`、`spec_path`、`source_spec_sha256`、`reference_image_path` | 核对源版式。规范和参考图路径相对于 Work。 |
| `replaceable_elements`、`text_regions`、`text_capacity`、`content_groups` | 使用规划后的实际坐标、文字指针和逐框估算行数。`source_layout_slots` 记录来源。正文与关键数字仍以逐页包为准。 |
| `image_slots` | 使用独立等比框、原图可视范围、图片位置、素材编号、原件路径、原比例和裁切许可。原件路径相对于当前项目。常见位置约定由程序校验，完整素材约定随槽位透传。 |
| `visual_regions`、`data_reconstruction` | 逐页视觉类型、区域、数据指针、单位、原始块编号以及图表重建与原图的关联。指针从当前页面对象开始。 |
| `status`、`layout_adjustments`、`issues` | `selected` 表示已匹配，`adapted` 表示库内结构有明确的区域调整，`library_gap` 表示该页需处理且版式编号留空。 |
| `library_gaps`、`selection_checks`、`duplicates` | 查看缺口诊断、实际读到的候选、复用或重匹配页号和相邻结构检查。 |

容量按文字、分组和图表所需区域估算。正式字体与行宽随风格适配核对。相同关系和结构可以复用版式。修改一页时先验证原版式，页序变更时沿用有效结构并重算相邻关系。JSON 和 Markdown 发布到同一项目，版本归档在 `layout/versions/`。

## 模板生产运行示例

从 Work 根目录执行。结构验收可以省略封面和风格参数。

```powershell
python -B skills/ppt-template-planner/scripts/plan.py shortlist
python -B skills/ppt-template-planner/scripts/plan.py plan --output 'PPT模板规划/验收'
python -B skills/ppt-template-planner/scripts/plan.py plan --cover 'PPT模板规划/素材/confirmed-cover.png' --style 'PPT模板规划/素材/visual-style.md' --output 'PPT模板规划/当前方案'
```

- `--index` 默认为 `PPT版式知识库/layout_index.json`。读取 `ppt-layout-analyzer/v1` 的 `layouts`。用 `primary_type` 或 `secondary_types` 检索，保留 `layout_id` 与来源路径。
- `--cover` 指向本次经确认的原创封面。封面位直接引用原图。支持 Pillow 可识别的图像，以原图尺寸确定目标画幅。缺封面时，画幅暂用 16:9。
- `--style` 接受 UTF-8 文本或 JSON。规范应覆盖配色角色、字体层级、材质、插画与辅助图形规则。JSON 可以额外提供 `planning_preferences`，如 `{"prefer_tags":["中轴","通栏"],"avoid_tags":["满高图"]}`。偏好只影响版式排序。具体装饰和样式以规范与确认封面为依据。
- `--count` 单独使用时调整总规模。数量小于基础配置时，优先给封面、图文、纯文字、目录、章节和结束各保留一个位置，然后覆盖其他类型。超出基础配置时主要增加内容页。要精确控制每个页型，可通过 `--brief` 提供完整配额表，例如 `{"target_count":5,"page_types":{"封面页":1,"图文页":2,"多栏内容页":1,"结束页":1}}`。总数须与配额相符，封面最多 1 页。

默认 20 种版式覆盖封面、目录、章节、纯文字、图文、多图展示、多栏内容、对比分析、数据图表、流程图、总结和结束。实际数量依次为 1、1、1、3、5、2、2、1、1、1、1、1。

## 结构和风格怎么评审

1. 先检查候选规范的视觉复核记录，以及构图、空间关系、信息层级、阅读路径和容量是否齐全。若有 PDF 或备用渲染的可疑结构，只打开少量需要核实的原图。
2. 判断结构差异时看信息分区、主要视觉位置、区域层级和数量关系。互换文案、照片或装饰仍沿用同一结构。不同主次区域、对齐关系、叠压和跨栏逻辑才值得保留为不同版式。脚本检查版式编号及高相似槽位排布，最后用实际的页面用途与结构差异确认。
3. 封面与规范齐备时，选型理由要说明为什么容得下内容，并具体说明封面的视觉方法如何落到这页。例如依据封面的留白规则调整标题周围的空间，依据规范的图片区裁切规则确认主体安全区。库内的主题、参考图色彩、字体和插画内容不得作为风格来源。
4. 确认独立文本、图片裁切、图表数据、形状和连线等在后续可分层还原。保留有设计价值的叠压与复杂构图，并注明对象关系。文字预算要与页型和槽位尺寸相符。成组图片只有一个整体边界时，给出初始选材比例并标注待逐框复核。

需要覆盖自动选型或补充风格审核时，将最终候选写入 `--selection` 指定的 JSON。下面是字段示例。

```json
{
  "choices": [
    {
      "page_type": "图文页",
      "layout_id": "使用索引中的真实编号",
      "selection_reason": "说明构图如何承载实际内容类型和数量。",
      "structure_difference": "描述与同型其他页面在槽位、视觉重心和阅读路径上的具体差异。",
      "style_adaptation": "记录根据本次确认封面和规范得到的逐页适配建议。"
    }
  ]
}
```

`style_adaptation` 只在打开并核对两个设计输入后填写。它为空时会保留待核状态。自动补足已登记页型的剩余计划位。缺口保持空编号，等待库中出现真实可用的规范。高相似候选或重复编号会被拦截。

## 输出状态

| 状态 | 含义 |
| --- | --- |
| `selected` | 已为计划位选定经视觉复核的库内结构 |
| `reuse_confirmed_cover` | 引用已确认的原创封面图 |
| `awaiting_confirmed_cover` | 预留封面，等待明确指定文件 |
| `library_gap` | 合格且彼此有结构差异的候选不足 |

`template_plan.json` 的 `format` 为 `ppt-template-plan/v1`。相对路径以 Work 根目录为起点。`page_id` 标识本方案的页位，`layout_id` 对应库内记录。`bbox_ltrb` 原点在左上，坐标顺序为左、上、右、下，范围 0 到 1。槽位类型与拆分方式在设计图交付后复核。`image_count` 统计内容配图，封面直接引用一份已确认原图。图表和装饰图标按独立对象定义。`image_ratios` 用宽比高表示，并用 `slot_ids` 指向可测或成组素材的区域。文字总量和各角色预算互相约束，封面独立文字容量按实际画面在后续还原时核定。

`coverage` 记录各页型目标、已选数量、封面状态和库缺口。`duplicates` 报告版式编号与几何重复检查。`selection_checks` 记录读取的规范数及不合格候选。`limitations` 记录输入与视觉审核欠缺。`template_plan.md` 供人工审阅，采用同一计划生成。
