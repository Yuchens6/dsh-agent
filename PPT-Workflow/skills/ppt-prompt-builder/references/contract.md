# 输入及索引约定

## 运行方式

从当前 Work 根目录执行。封面验证依赖 Pillow；没有图片输入时可使用纯 Python 做结构验收。

```powershell
python -B skills/ppt-prompt-builder/scripts/build.py --plan 'PPT模板规划/当前方案/template_plan.json' --cover 'PPT模板规划/素材/confirmed-cover.png' --style 'PPT模板规划/素材/visual-style.json'
python -B skills/ppt-prompt-builder/scripts/build.py --plan 'PPT模板规划/当前方案/template_plan.json' --style 'PPT模板规划/素材/visual-style.json' --preview
```

- 默认从 `template_plan.json` 的 `inputs.cover.path`、`inputs.style.path` 和 `inputs.index` 查找来源。规划文件和索引中的项目路径以 Work 根目录为起点。版式索引本身保存的规范路径以其所在目录为起点。
- `--style` 可指向 UTF-8 文本或 JSON。推荐 JSON 包含 `style_version`、`style_prompt` 和 `negative_prompt`。两个提示词字段可写字符串或字符串数组。标记 `preview_only: true` 的样例专供验收。Markdown 风格文件可以用 `--negative` 提供负面词文本，或由该参数覆盖 JSON 里的负面词。
- 将已确认封面直接作为首图风格参照。每页保留版式原图的来源路径，优先用文字。确实需要时，使用 `--use-layout-image PAGE-007` 加载原图作结构参照，或用 `--layout-reference 'PAGE-007=PPT模板规划/素材/structure-007.png'` 加入去风格示意图。一个页面只能指定一种结构附件。
- `--project` 默认等于规划文件所在目录，输出写入其 `prompts/`。项目内的知识库、原规划和素材全部作为输入读取。

## 样例覆盖与单页更新

默认主题为「一周学习计划」。文字、配图描述、虚构图表数据按实际计划槽位生成。用 `--examples` 主动覆盖某页的可替换元素，未给出的槽位沿用默认示例。

```json
{
  "pages": {
    "PAGE-007": {
      "S02": {"lines": ["集中注意", "先完成本轮最重要的一件事"]},
      "S01": {"images": ["计划卡与计时器", "练习记录与无字便笺"]}
    }
  }
}
```

`chart` 覆盖对象使用 `type`、`unit`、`categories`、`series`。每个系列包含 `name` 和 `values`。图表类别数与数据维度需要一致。堆叠比例图按类别核对 100%。文字槽、图片槽和表格对象的定义保留在索引，供后续代码使用。

同一组输入重复运行时复用相同提示词文件。传入 `--page PAGE-007` 仅重新组装该页，重复参数可指定多页。同一规划的单页运行沿用已登记的全局输入、文案覆盖表和该页的结构附件。需要清除附件时传入 `--no-layout-image PAGE-007`。其他页因全局风格、页面计划或版式规范变化而过期时，索引将其标记为 `stale`。已移除或重排列出的旧路径保留在 `orphaned_prompt_files`，供项目管理。

## 索引状态

| `status` | 用途 |
| --- | --- |
| `ready` | 正式提示词可提交，按 `references` 中 `use: true` 的顺序附图 |
| `preview` | 仅验收的独立完整提示词 |
| `reuse_cover` | 从索引直接引用已确认原封面 |
| `awaiting_cover` | 暂缺本次确认封面 |
| `awaiting_inputs` | 缺封面、风格或负面词 |
| `layout_gap` 或 `pending_plan` | 当前页位没有可用版式 |
| `blocked_conflict` 或 `blocked_layout` | 检查失败，查看本页 `issues` |
| `stale` 或 `not_built` | 当前输入下待重建或未组装 |

`sendable` 是下游提交门槛。`generation_status` 独立记录实际生图状态。组装器创建的新提示词记录 `not_generated`；确认封面不在任务队列内。索引的 `style_version` 带输入内容指纹，每行保留页号、版式号、提示词路径、原图出处、附件用途和可替换字段。

规则检查包括明确矛盾的画幅、文字、图片、图表限制、风格术语、配图数量、文字容量、图表数值与整页重复示例。对可能的术语重叠保留警告，明确矛盾的页面暂停提交。逐页风格建议仅使用与本次全局规范来源一致的审核内容。最终风格一致性在成图验收时结合图像核对。

## 内容模式接口

```powershell
python -B 'PPT模板规划/workflow.py' --project <项目名> build-prompts
python -B 'PPT模板规划/workflow.py' --project <项目名> build-prompts --page P07
```

使用已通过第三至第五阶段的当前 checkpoint。根据有效 `page_id` 对齐页序和内容版本。第六阶段在 `prompts/prompt_index.json` 发布既有 `ppt-prompt-index/v1` 格式，标记 `mode: production`、`production_mode: content`。同一文件承担素材槽位、真实数据、参考附件和校验回执。内容项目的索引需要由主入口登记。模板项目沿用原有参数和索引字段。

| 字段 | 用途 |
| --- | --- |
| `cover`、`cover_revision`、`basis` | 绑定当前确认封面、内容、版式、风格与适配记录 |
| `input_files`、`configuration_sha256` | 校验共享及页内依赖，生图配置使用合并默认值之后的哈希 |
| `pages[].order`、`content_ref`、`layout_plan_version`、`style_version` | 跟踪真实页序及依赖版本。风格版本后缀是现有生图接口使用的内容指纹 |
| `pages[].text_regions`、`display_text_sha256`、`facts`、`numbers` | 用正式文案行号或 JSON 指针校验字面一致性，内部核对信息与展示区分开 |
| `pages[].image_slots`、`asset_ids` | 记录相对坐标、等比可视区、原图路径、比例、裁切许可、哈希及替换方式 |
| `pages[].data_regions` | 记录图表或表格区域、准确数据、单位、原文位置及后续校正和原生重建 |
| `pages[].references` | `use: true` 按封面风格、可再创作内容素材、可选结构图的顺序传递。保真原图进入槽位映射，另供预览合成和后续重建 |
| `pages[].validation`、`issues` | 逐页文案、数据和素材校验及失败原因 |

默认使用文字描述版式。复杂页可指定 `--layout-reference P07=<去风格结构图>`，确实需要时使用 `--use-layout-image P07`。以 `--no-layout-image P07` 撤销已登记的结构图。结构图仅提供空间关系。用户原风格参考仅留在素材登记中，已确认的原创封面提供统一风格。

`preserve_original` 的槽内生成干净留白并保存原图传递参数。`allow_recreation` 使用各页明确授权的内容附件。原始数据重建素材跟随 `data_regions` 给出引用和后续用途。生图任务用当页输入指纹复核变更。单页模式会标记未选但已过期的页，整套通过后才进入 `awaiting_image_generation`。生图端在读取内容索引和复核任务时校验当前登记、文件哈希及页级版本。
