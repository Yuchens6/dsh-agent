# PPT 自动化生产工作流

新课件默认采用[先设计后生图](PPT模板规划/DESIGN.md)：生图前确定完整文字和布局，使用固定视觉参考和各页布局草图生成整页无字底图，再叠加文字；同一设计直接构建原生可编辑 PPT，再从该 PPT 渲染预览。平台入口为 `command=design`，本地入口为 `PPT模板规划/design_pipeline.py`。下面的整页图片预览与 R28 重建保留为旧路线，不是新助手的默认流程。

## 独立模型预览（无需 DSH）

可直接读取本机文本和生图配置生成课件预览图；看图与文本使用同一个模型，不依赖平台服务。入口为 `standalone/preview.mjs`，使用说明见[独立预览入口](standalone/README.md)。它只产出预览图片、编号总览与读图记录，不自动推进下文生产工作流的用户审批或 PPTX 转换。

支持用参考封面做可编辑 PPT 模板，也支持从主题或资料制作带动画的内容型 PPT。项目状态和新产物会写入 PPT模板规划/runs/。

## 解压与启动

需要 Python 3.10 或更新版本，以及可在终端调用的 Node.js。ZIP 内附 R28 的 Node 依赖。用 PowerShell 在 ZIP 所在目录执行下面的命令。

~~~powershell
Expand-Archive -LiteralPath '.\PPT-Workflow.zip' -DestinationPath .
Set-Location .\PPT-Workflow
python -m pip install -r requirements.txt
python -B 'PPT模板规划/workflow.py' --help
~~~

在 Codex 中打开解压后的 PPT-Workflow 文件夹。制作模板时可提供参考封面并要求生成一套可编辑 PPTX。制作内容型 PPT 时可以直接给主题、受众和页数，例如「给小学三年级做一套 8 页植物观察课 PPT」，也可以附上本次资料。

也可从命令行新建内容项目。

~~~powershell
python -B 'PPT模板规划/workflow.py' --project my-deck start-content --topic '植物观察课' --count 8
python -B 'PPT模板规划/workflow.py' --project my-deck advance
~~~

详细的阶段操作、确认和恢复方式见 [生产流程](PPT模板规划/生产流程.md)。整套页图确认后，由 R28 重建为可编辑幻灯片，合并后通过 PPT Master 添加页面切换和对象入场动画。内容模式需要完成渲染复核再发布。

生图阶段需要可接收参考图并保存回图的工具，也可按流程导入回图。最终渲染复核需要 PowerPoint 或兼容渲染器。若要分析新 PDF 以扩充版式库，另需安装 Poppler。

## 目录

| 位置 | 内容 |
| --- | --- |
| [PPT模板规划](PPT模板规划/生产流程.md) | 工作流入口、生产说明和 PPT Master 动画引擎 |
| [PPT版式知识库](PPT版式知识库/使用说明.md) | 245 条通用版式、提示词、结构示意图和可增量使用的索引 |
| skills/ | 版式分析、大纲生成、版式规划、提示词组装和批量生图 |
| ppt-rebuilder-king-test/work/compat-runtime/ | R28 转换引擎 |
| dependencies/r28/ | R28 的 Node 依赖与锁定版本 |

随包的版式示意图只展示区域位置和大小。要扩充版式库，可将自己的素材放进 PPT版式知识库/00_待处理PPT/ 后按说明处理。
