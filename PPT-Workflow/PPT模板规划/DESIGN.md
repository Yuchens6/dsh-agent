# 先设计、信息拓扑构图与零预设风格推导的 PPT 工作流

新任务默认使用 `command=design` 与 `"format": "ppt-design/v2"`（旧项目 `"ppt-design/v1"` 继续兼容）。旧 `workflow/images/r28` 仅用于用户明确要求的旧项目续作。无需读取旧生产流程或查找测量模板。

## 第一性原理：零预设视觉推导 + 信息拓扑决定空间构图

在生成任何图片之前，一次性写入整套页面的结构化设计 JSON。画布固定 `1920×1080`，`box` 为 `[x, y, width, height]`，`fontSize` 为画布像素（`48` 像素 = PPT `24` 磅），明确指定本机已安装字体（如 `Microsoft YaHei`），长行主动换行，元素按从后到前层级绘制。整页底图严禁包含任何文字，不做带字生图与 OCR 擦字重建。

工作流**不预设任何固定画风或学科风格清单**，所有视觉与排版决策直接从当前输入内容推导：

1. **视觉风格零预设推导（`style` & `background`）**：
   - 从本次主题的**内容本质、目标受众与表达语境**实时推导最契合的渲染媒介、材质纹理、光影氛围、背景明度（浅底或深底）与色彩体系。
   - 通过全套唯一 `visualReference` 锁定统一的媒介质感与色调；每页必须声明不少于 6 个字符且全套不重复的具象 `visualMetaphor`（提炼本页核心信息的具体视觉载体），**严禁跨页克隆参考图中的具体物体，也严禁套用与当前主题无关的固定风格套路**。
2. **按页面“信息逻辑拓扑”选择空间构图母版（`page.composition` 必填）**：
   - 构图只取决于本页信息之间的逻辑关系，**相邻两页严禁重复同一母版**；`4～5` 页至少使用 **3 种**不同母版，`6` 页及以上至少使用 **4 种**不同母版，且真实坐标必须符合母版几何定义：
   - **单核心统摄 / 抽象多观点列表** → `"split-right-stage"`（左文右景）或 `"split-left-stage"`（左景右文）：用一幅占 38%～52% 宽度的完整主视觉统摄全页语义（舞台与主文案重心左右分离），另一侧留白区通过字号反差、序号、细分割线组织结构化文本。**严禁把多个抽象观点硬拆成一排零碎小图标配字**。
   - **序列 / 流程 / 阶段 / 因果演进** → `"continuous-flow"`：在一张整页底图中呈现不断开的连续视觉空间来串联各阶段（横向舞台跨度 `≥ 1050px` 或 2～4 个衔接 `focalZones`）；锚定 `anchorTextId` 的 3 段及以上阶段文案**必须在 `y` 坐标上高低错落（差值 `≥ 60px`）**嵌入留白气口，避免死板等高一字横排。
   - **整体与局部要素解构** → `"focal-callout"`：中央或偏置摆放 1 个无字核心主体 `focalZones`，四周留白区空间展开至少 2 组批注文本，可按需搭配原生 `type: "line"` 矢量指引线关联主体对应部位。
   - **二元对照 / 转折 / 正反比照** → `"dual-contrast"`：同一幅画面通过光影、空间或状态自然呈现两端差异（2 个 `focalZones` 或横向跨度 `≥ 1000px`），文案非对称嵌入各自留白区。
   - **多独立实体外观横向比对** → `"parallel-grid"`：仅当各并列项**确有必须独立呈现的具体视觉外观**时使用（2 个及以上前景 `image` 或舞台，搭配 `decorativeOnly: true` 共享低细节底面与 `blend: "auto-matte"` 无框去底；相邻页禁止连续使用多图网格）。
   - **开篇定调 / 核心表达 / 终章收束** → `"horizon-bleed"`（顶部或底部横贯全幅 `≥ 1100px` 的视觉带，与主文案纵向中心间距 `≥ 140px`，另一半大面积留白）或 `"framed-focus"`（2 个及以上边缘/对角视觉舞台环抱中心或偏置文案留白区）。
3. **视觉舞台预算与原生图形排版原语**：
   - 每页视觉舞台面积（`focalZones` 与前景 `image` 并集，不与 `text`/`wordmark` 重叠）占画布 **≥ 18%**（推荐 **32%～48%**）。
   - `text`：所有标题、正文、标签、数据与页码的默认载体，支持 `letterSpacing`（字间距，画布像素 `-4~60`）、`lineSpacing`（行距倍数 `0.9~2.5`，推荐 `1.3~1.45`）、`italic`、`opacity`（`0~1`）。
   - `rect`：支持 `fill` 与 `opacity`（用于 `1~3px` 细分割线，或按当前风格需要设置低透明度轻量信息底衬）。
   - `line`：原生矢量直线 `{"id": "p1", "type": "line", "from": [x1, y1], "to": [x2, y2], "color": "HEX6", "width": 2, "opacity": 0.65}`，用于 `focal-callout` 等解构导览连线。
   - `wordmark`（**可选主标题独立透明艺术字**）：仅当富有表现力的材质/造型字形能显著提升当前推导风格的封面或篇章短题（严格限**单行 1～8 个字符**，每页最多 1 个，6 页最多 2 个）时按需选用；若当前主题更适合克制利落的现代排版字体，则直接使用原生 `text`。`wordmark` 自动在纯平 `#<page.background>` 单色底上独立生成（`references=[]`），由引擎四分位边缘采样抠成透明 RGBA 图层（自适应浅底与深底）并写入 PPT Alt Text。

## 中性结构契约示例（仅示意字段与几何关系，不代表任何预设风格）

```json
{
  "format": "ppt-design/v2",
  "style": "<根据当前主题本质、受众与语境实时推导的统一视觉媒介、表面肌理、光影氛围与主辅配色描述>",
  "visualReference": {"assetId": "p01-bg"},
  "pages": [
    {
      "id": "P01",
      "background": "F5F6F8",
      "composition": "split-right-stage",
      "visualMetaphor": "<提炼封面核心主题的唯一具象视觉主体描述>",
      "focalZones": [
        {"id": "hero", "box": [1020, 80, 820, 920], "subject": "<右侧主视觉舞台的具体构图与主体细节，向左侧留白区自然过渡>", "anchorTextId": "title"}
      ],
      "backgroundImage": {
        "assetId": "p01-bg",
        "prompt": "<与 style 一致的整页无字画面描述：右侧呈现核心主体，左侧保持平整低细节背景以衬托文字，无文字无边框>"
      },
      "elements": [
        {"id": "kicker", "type": "text", "box": [140, 220, 760, 44], "text": "SECTION / 导引眉题", "font": "Microsoft YaHei", "fontSize": 24, "letterSpacing": 4, "color": "556070"},
        {"id": "title", "type": "wordmark", "assetId": "p01-wm", "box": [136, 280, 600, 170], "text": "核心短标题", "color": "1A2230", "stylePrompt": "<与整套 style 媒介材质完全一致的艺术字造型与质感描述>"},
        {"id": "rule", "type": "rect", "box": [140, 470, 120, 3], "fill": "3A506B", "opacity": 0.5},
        {"id": "sub", "type": "text", "box": [140, 505, 760, 180], "text": "副标题或核心导语第一行\n副标题或核心导语第二行", "font": "Microsoft YaHei", "fontSize": 34, "lineSpacing": 1.4, "color": "2C3540"}
      ]
    },
    {
      "id": "P02",
      "background": "F5F6F8",
      "composition": "focal-callout",
      "visualMetaphor": "<被解构的核心主体及各局部特征的具象视觉描述>",
      "focalZones": [
        {"id": "core", "box": [580, 220, 760, 680], "subject": "<居中核心无字主体，四周保留干净背景供批注与指引线使用>", "anchorTextId": "c1"}
      ],
      "backgroundImage": {
        "assetId": "p02-bg",
        "prompt": "<中央呈现核心无字主体结构，左右与顶部保持纯净低细节背景，无任何文字标签>"
      },
      "elements": [
        {"id": "h", "type": "text", "box": [100, 80, 960, 80], "text": "核心主体解构页标题", "font": "Microsoft YaHei", "fontSize": 48, "bold": true, "color": "1A2230"},
        {"id": "c1", "type": "text", "box": [90, 320, 430, 180], "text": "01 · 局部要素一\n该要素的核心特征与作用说明。", "font": "Microsoft YaHei", "fontSize": 26, "lineSpacing": 1.35, "color": "2C3540"},
        {"id": "ptr1", "type": "line", "from": [525, 380], "to": [630, 430], "color": "3A506B", "width": 2, "opacity": 0.6},
        {"id": "c2", "type": "text", "box": [1400, 420, 430, 180], "text": "02 · 局部要素二\n该要素的核心特征与作用说明。", "font": "Microsoft YaHei", "fontSize": 26, "lineSpacing": 1.35, "color": "2C3540"},
        {"id": "ptr2", "type": "line", "from": [1390, 480], "to": [1260, 520], "color": "3A506B", "width": 2, "opacity": 0.6}
      ]
    },
    {
      "id": "P03",
      "background": "F5F6F8",
      "composition": "continuous-flow",
      "visualMetaphor": "<三个连续演进阶段在同一空间内首尾贯通的具象视觉描述>",
      "focalZones": [
        {"id": "s1", "box": [60, 500, 560, 500], "subject": "<左段起点视觉状态，向右自然衔接>", "anchorTextId": "t1"},
        {"id": "s2", "box": [680, 170, 560, 410], "subject": "<中段过渡/转化视觉状态，承左启右>", "anchorTextId": "t2"},
        {"id": "s3", "box": [1300, 470, 560, 530], "subject": "<右段终点/结果视觉状态>", "anchorTextId": "t3"}
      ],
      "backgroundImage": {
        "assetId": "p03-bg",
        "prompt": "<一整幅连续贯通的画面串联左中右三段状态，左上、中下、右上保留干净低细节区域，严禁画成分格边框或孤立贴纸>"
      },
      "elements": [
        {"id": "h", "type": "text", "box": [80, 55, 860, 80], "text": "连续演进页标题", "font": "Microsoft YaHei", "fontSize": 48, "bold": true, "color": "1A2230"},
        {"id": "t1", "type": "text", "box": [80, 200, 520, 230], "text": "阶段一标题\n对应阶段的说明文案。", "font": "Microsoft YaHei", "fontSize": 27, "lineSpacing": 1.35, "color": "2C3540"},
        {"id": "t2", "type": "text", "box": [680, 640, 560, 230], "text": "阶段二标题\n对应阶段的说明文案。", "font": "Microsoft YaHei", "fontSize": 27, "lineSpacing": 1.35, "color": "2C3540"},
        {"id": "t3", "type": "text", "box": [1300, 165, 540, 230], "text": "阶段三标题\n对应阶段的说明文案。", "font": "Microsoft YaHei", "fontSize": 27, "lineSpacing": 1.35, "color": "2C3540"}
      ]
    }
  ]
}
```

## 双色布局草图、深浅底自适应抠图与柔光护字

- **双色语义布局草图（`layout_guide`）**：`plan` 自动为非 `decorativeOnly` 的整页底图生成结构草图：暖琥珀色（`#FDE6B8` / `#C97A2B`，`continuous-flow` 与 `dual-contrast` 自动绘制连贯流向带）标示主视觉舞台，冷蓝色（`#CFE9FA`）标示严禁景物侵入的静音文案留白区。
- **深浅双色背景自适应抠图与双向柔光护字**：前景 `blend`（`"auto-matte"` / `"paper-ink"` / `"paper-multiply"`）与 `wordmark` 采用周边 12 点四分位采样，自适应浅底与深底透明提取；`build` 时 `readabilityVeil` 自动检测浅底深字与深底浅字下的底图压字风险，按需合成高斯羽化护字雾化层。

## 参考图导出与固定操作顺序

`claim` 返回的 `references` 顺序固定为 `style`、`layout`（首次生成风格封面时只有 `layout`；`wordmark` 为 `[]`）。**必须先 `export` 这些项目相对路径到工作区，把真实返回的 `path/version` 填入 `image_generate.references`**。共享风格图导出一次复用版本，各页 `layout` 分别导出。

工具调用固定为 `operation=run, command=design`，`args` 省略脚本名和 `--project`：

1. 一次 `write inbox/design.json` 写入整套 `ppt-design/v2` 设计；运行 `plan --spec inbox/design.json`。
2. 展示逐页文案、推导的视觉风格、视觉隐喻与信息拓扑母版节奏，请用户发送独立一行 `确认 <fingerprint>`。收到真实确认后运行 `approve-design --fingerprint <fingerprint> --user-confirmed`。
3. 对每个 `ready` 素材运行 `claim --id <assetId>`。仅当 `generate: true` 时调用一次 `image_generate`，完整传入返回的 `prompt` 和按顺序导出的 `references`。整页底图传 `purpose=slide-background, aspectRatio=16:9`；独立前景素材或 `wordmark`（`references=[]`）传 `purpose=illustration`（禁止使用整页带字的 `slide-design`）。`state=blocked` 时先完成并登记 `blockedBy` 中的风格锚点。默认并发上限为 2，遇 429 降并发。将回图 `import` 到 `inbox/`。
4. 将回图清单写入 `inbox/assets.json`，运行 `assets --manifest inbox/assets.json`。
5. 运行一次 `build` 批量生成原生 PPT 并调用 PowerPoint 渲染真实预览 PNG。缺少渲染器时 PPT 已保存，修复渲染器后重试 `build`，绝不重新生图。
6. `export` 预览图供用户查看。收到当前 `preview_fingerprint` 确认后运行 `approve-preview --fingerprint <preview_fingerprint> --user-confirmed`，最后将 `stage=done` 返回的 `pptx` 导出交付。

## 续作与循环控制

- 中断恢复只调用一次 `status`，按返回的 `next` 和 `pending_assets` 继续。
- 已领取未登记素材返回 `recover_existing_response`，找回已有回图登记，禁止偷偷重复付费生图。
- 不调用 `list` 探查内部目录、不读源码、不循环查 `help`；字段校验报错只修正对应设计字段后重试，连续 3 次相同失败会触发熔断。
- 输出为静态原生可编辑 PPT，不承诺自动附带动画。
