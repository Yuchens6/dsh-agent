# 先设计、携带视觉参考生成整页底图的 PPT 工作流

新任务默认用 `command=design`。旧 `workflow/images/r28` 仅用于用户明确要求的旧项目续作或图片重建。无需阅读旧生产流程或查找测量模板。

## 一个数据源

在生成任何图片之前，写入整套页面的设计 JSON（结构化数据）。所有可见文字，包括标题、正文、图注、图中标签和页码，都写成 text（文本）对象。默认以 backgroundImage（整页背景图）生成连贯的全页无字画面，再叠加可编辑文字。背景图在所有对象下层，允许覆盖文字所在坐标；这些位置需要安静、低细节并适合文字颜色。前景 image（图片）仍避免遮挡文字。不要默认拆成一排卡片和几块孤立插画，也不要添加未要求的投影。预览直接从最终原生 PPT 渲染，因此预览和 PPT 使用同一份布局、文字与素材，不做 OCR（光学文字识别）、擦字或背景修补。

画布固定 1920×1080。**box 为 `[x,y,width,height]`，即左上角坐标、宽、高**。fontSize（字号）单位为画布像素；48 像素对应 PPT 的 24 磅。明确 font（字体），中文推荐使用本机已安装字体。元素数组按从后到前的层级顺序绘制；程序不擅自缩小字体或改写文案。排版时留足空间，长行主动换行。

```json
{
  "format": "ppt-design/v1",
  "style": "温暖宣纸肌理，竹青与赭石，细腻水墨，画面自然融合，留白有层次",
  "visualReference": {"path":"inbox/style.png"},
  "pages": [{
    "id": "P01",
    "background": "F8F4EA",
    "backgroundImage": {
      "assetId":"cover",
      "prompt":"整页连贯的水墨画面，诸葛亮持羽扇位于右侧，远山和竹叶自然融入米色宣纸底。左侧标题与正文位置保留浅色低细节区域，人物不侵入文字区域。不画字，不画卡片，不画边框。"
    },
    "elements": [
      {"id":"title","type":"text","box":[140,180,880,180],"text":"出师表","font":"Microsoft YaHei","fontSize":96,"bold":true,"color":"183D37"},
      {"id":"body","type":"text","box":[140,440,880,300],"text":"理解劝谏的思路\n体会忠诚与担当","font":"Microsoft YaHei","fontSize":48,"color":"333333"}
    ]
  }]
}
```

## 视觉参考是实际图片输入

visualReference（视觉参考）二选一，整套课件固定使用同一个参考，不沿着上一页逐页传递：

- `{"path":"inbox/style.png"}`：将用户认可的旧页面或风格参考先 import（导入）到项目。允许参考图带字，但只参考配色、笔触、纹理和氛围，不能照抄文字或排版。
- `{"assetId":"cover"}`：没有外部参考时，使用本设计中封面的素材标识。封面只接收自身布局草图，登记封面回图后，其余页面才允许生成，并始终参考这同一张封面。首次封面仍依赖文字风格描述，不声称已匹配某张未提供的参考图。

新整页背景必须指定视觉参考；旧版仅含独立素材的设计仍兼容。backgroundImage（整页背景图）每页使用独立 assetId（素材标识），宽高比固定 16:9，构建时铺满画布，源图比例略有偏差时居中裁切，不拉伸。

plan（保存设计）根据每页实际 text（文字）坐标生成 layout（布局）PNG 草图：蓝色区域为文字留白区，棕色区域为可选前景插画预留区。草图不含正文，不是美术模板；生图指令明确要求不要复制这些色块和边框。任务同时提供文字区坐标和未来文字颜色。构图主题必须由当前页教学内容决定，例如“亲贤远佞”应指定两个有意义的对照场景，标签仍由 text 对象叠加。

claim（领取任务）返回 references（参考图）数组，顺序为 style（风格图）、layout（布局图）；首次生成风格封面时只有布局图。**必须 export（导出）这些项目路径到工作区，并使用真实导出结果的 path/version（路径/版本）填入 image_generate.references。** 不能把项目相对路径直接当工作区路径，更不能只把参考图名称写进提示词。共享风格图导出一次后复用版本，每页只导出自己的布局图。当前 Qwen 原生接口接收实际图片字节，本流程最多使用两张参考图。

外部参考图的内容摘要参与设计指纹。参考图变更需重新 plan 和确认；已用于后续页面的生成封面禁止原地替换，需要修订设计重新生成相关页面。这样恢复任务时不会悄悄混用两套风格。


前景插画的同一个 assetId（素材标识）可跨页复用，但提示词和宽高比必须相同。前景 fit（适配方式）默认为 contain（完整展示）；cover（填满裁切）只在允许裁切插画时使用。文本不得被放进图片提示词充当图片文字。整页背景不参与前景图片与文字的重叠禁用检查，使用原生文字覆盖底图是预期行为。

## 固定操作顺序

工具 `operation=run, command=design`，args（参数数组）只传下列动作和参数，省略脚本名和 `--project`。路径相对当前项目，不需要宿主路径或文件哈希。

1. 一次 `write inbox/design.json` 写整套设计；运行 `plan --spec inbox/design.json`。返回设计指纹、素材清单和下一步。设计变更立即使旧确认及预览失效。
2. 展示设计内容，请用户发送 `确认 <fingerprint>`。收到真实确认后运行 `approve-design --fingerprint <fingerprint> --user-confirmed`。
3. 对每个 ready（待生成）素材运行 `claim --id <assetId>`。只有返回 `generate:true` 才调用一次 image_generate，完整使用返回的 prompt（提示词）和按顺序导出的 references（参考图）。整页底图使用 `purpose=slide-background, aspectRatio=16:9`，前景素材用 illustration/icon（插画/图标），不使用会要求文字的 slide-design。若 state=blocked（阻塞），先完成 blockedBy（依赖列表）的风格封面并登记，再继续；不要轮询或生成阻塞素材。随后 import 实际返回的工作区文件到 inbox。默认并发为 2，出现 429 降低并发；不为每页重复生成共享参考图。
4. 一次写素材登记数组到 inbox/assets.json：`[{"id":"cover","token":"claim返回的token","path":"inbox/cover.png"}]`；运行 `assets --manifest inbox/assets.json`。可分批登记以保存进度。
5. 运行一次 `build`，程序批量构建全部页面并调用 PowerPoint 渲染实际 PPT。没有逐页模型测量，没有文件搜索，没有逐页 R28 操作。返回整套 PPT、预览页路径和 preview_fingerprint（预览指纹）。缺少渲染器时已生成 PPT 保留；修好渲染器后重试 build，不能重新生图。
6. export 预览图片供用户查看。用户确认当前预览指纹后运行 `approve-preview --fingerprint <preview_fingerprint> --user-confirmed`。返回 stage=done（已完成），然后 export 返回的 pptx 到用户工作区。

## 续作与循环控制

- 中断时只调用一次 `status`。按返回的 next（下一步）和 pending_assets（待处理素材）继续。
- 已领取但未登记的素材返回 recover_existing_response（找回已有结果），不会再次允许生成；先找回已有回图并登记。无法找回时明确告知用户，不能偷偷重付费生成。
- 同一个设计重复 plan 不重置进度；同一素材重复登记不清除预览；重复 build 复用同版本实际输出。
- 不调用 list 查找内部目录、不读工作流源码、不循环查询 help；接口与数据格式以本文为准。
- 相同输入失败后，先修正明确字段再重试。连续 3 次相同失败由平台熔断，必须改变输入或恢复依赖再继续。不得通过换项目名逃避错误，也不得降低门限或编造成功。

此路线当前输出静态原生 PPT：文字、色块可编辑，背景与插画为独立可替换位图。预览依赖 Windows PowerPoint。新路线暂不继承旧 R28 路线的动画步骤，不能宣称自动附带动画。
