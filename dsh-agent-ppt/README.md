# DSH 通用 PPT 插件

## 给普通智能体接入生图

普通 Agent（智能体）可独立授权 `image.generate` 和 `presentation.create`。本地平台提供“图文创作智能体”预设，也可在工作台以它为基础创建智能体。模型调用 `image_generate` 时给出插图描述、宽高比（`landscape`、`portrait` 或 `square`）、工作区内的 PNG 路径和目标版本，新文件使用 `expectedVersion: null`。

例如，生图返回了 `images/cache.png` 及其版本。Agent 在 `presentation_create` 的幻灯片元素数组里放入下面的对象，并用工具实际返回的版本替换示例占位符。坐标和尺寸使用页面百分比。

“通用 PPT 助手”第 2 版和“图文创作智能体”第 4 版可以为同一套幻灯片复用视觉规范。首张配图在 `slideVisual` 中指定最终的 `deckPath`、共同的 `style` 和本页的 `composition`。例如某套 KV Cache 课件可选择“白底平面教材插图，已缓存块用青色、新增块用金色，同一视角”。后续图片沿用该 PPT 路径，逐张描述主体、动作及留白，例如“旧块保持排列，金色块接在队尾”。运行时在本次执行内将该套风格传给每次生图请求。跨次执行续做时需再次提供风格说明。

在 `presentation_create` 的 `imageFrames` 中定义通用图片位置，例如 `{"name":"右侧机制图","x":52,"y":22,"w":42,"h":60}`。同类页面使用 `{"type":"framedImage","frame":"右侧机制图","path":"images/cache.png","version":"<工具返回的 UUID>"}` 将真实图片等比居中放入该区域。不同版式可以另设图框；单页也可以自行指定图片坐标。

智能体逐页选择插画、小图标、原生形状、图表或纯文字。使用 `purpose: "icon"` 生成小图标，`aspectRatio` 可选 `square`、`landscape` 或 `portrait`，省略时默认方形。`IMAGE_GENERATION_ICON_SIZE` 只控制方形图标的请求尺寸。工作区按返回图片的实际比例缩小到最长边 256 像素，保留已有透明通道。PPT 中可复用同一图标的路径和版本。设置 `imageRef.fit: "contain"` 即可让图标在指定区域内等比居中。

```json
{"type":"imageRef","path":"images/cache.png","version":"<生图工具返回的 UUID>","x":50,"y":20,"w":45,"h":53.33}
```

工作区服务要求路径和版本同时匹配，并在读取图片和保存 PPTX 时使用当前运行的工作区权限。生成的 PNG 和 PPTX 均可在会话文件树下载。图片的二进制内容在运行时与工作区之间传输，模型只收到文件元数据。

Windows 原生部署读取根目录的 `.env.image-generation`。从 `image-generation.env.example` 复制后填写完整的生成接口 URL、模型 ID 和服务端 API Key，将 `IMAGE_GENERATION_ENABLED` 设置为 `true`，然后运行：

```powershell
.\dsh-agent-deploy\native\platform.ps1 -Action Restart -Services runtime-dsh
```

适配器通过 HTTP POST 发送 `model`、`prompt`、`size` 和 `n:1`，读取 `data[0].b64_json` 中的 PNG。三种尺寸对应 1536×1024、1024×1536 和 1024×1024。远程服务使用 HTTPS 和 Bearer 密钥，本机回环地址支持 HTTP 和免密。单图上限为 8 MiB，生成的 PPTX 占用工作区存储额度。生图服务独立计费，平台当前尚未将这笔费用折算成用户积分。

已有本地部署升级时先构建项目，启动数据库，运行 `node dsh-agent-deploy/native/platform.mjs migrate` 和 `node dsh-agent-deploy/native/platform.mjs publish-illustrated`，再重启已运行的平台服务。新部署的 Setup 会自动迁移和发布预设。

`@dsh-agent/ppt` 通过 Cordis（插件运行框架）注册 DSH（DeepSeek 智能体执行框架）原生工具 `presentation_create`。PptxGenJS（演示文稿生成库）将结构化页面转成可编辑 PPTX（演示文稿文件），支持 Windows 和 Linux，无需 PPTAgent、WSL（适用于 Linux 的 Windows 子系统）、浏览器或视觉模型。

支持文字、项目符号、表格、柱状/折线/饼图、矩形/圆角矩形/椭圆/线条、内嵌 PNG/JPEG（图片格式）、讲稿备注、16:9 与 4:3 页面及主题字体颜色。图表包含可编辑工作簿。图片仅接受已有 Base64（文本编码）数据，不接受 URL（网络地址）、文件路径、SVG（可缩放矢量图形）、代码或任意库选项。

## 插件接入

本机使用 Qwen-Image 3.0 时，在 `.env.qwen-image` 配置启用开关、模型、端点和密钥，然后重启 `runtime-dsh`。启用的 Qwen 配置优先于通用生图配置。对于以 `/services/aigc/multimodal-generation/generation` 结尾的 DashScope 同步端点，运行时发送 `input.messages` 和 `parameters`，再从返回的阿里云对象存储签名地址下载图片。若本机代理的 DNS 解析影响此链路，可用 `IMAGE_GENERATION_DNS_OVER_HTTPS` 指定支持 JSON A 记录查询的 HTTPS 解析服务，作用范围仅限生图请求和结果下载。

先在 DSH 上下文中安装工具运行时，再注册插件：

```ts
import * as PptPlugin from "@dsh-agent/ppt";
await ctx.plugin(PptPlugin, {
  create: async (input, signal) => {
    // 宿主实现鉴权、生成及持久化，成功后返回真实文件元数据。
    return authorizedPresentationService(input, signal);
  },
});
```

插件不隐式开放宿主文件系统。生成函数单独导出，可用于其他 DSH 宿主：

```ts
import { renderPresentation } from "@dsh-agent/ppt/render";
const { outputPath, expectedVersion, ...deck } = input;
const bytes = await renderPresentation(deck, signal);
// 此后由宿主保存 bytes，并确认持久化成功。
```

平台已完成上述回调：运行服务注册插件 → 原有能力令牌和在线租约授权 → 工作区生成与保存 → 返回文件路径、版本和草稿标识。工具名在平台协议中为 `presentation.create`；必须列入智能体或当前 Workflow（工作流）步骤的授权工具清单才会注册。

页面元素的 `x/y/w/h` 是画布百分比；字体大小以磅计，颜色为不带 `#` 的六位 RGB（红绿蓝）值。`expectedVersion=null` 创建文件；覆盖须提供当前真实版本。输入示例见 `examples/basic.json`。

## 边界与验证

- 当前支持新建及按整份结构重建覆盖，不解析或增量修改用户已有 PPTX 模板；不支持 HTML（超文本标记语言）转换、视频和动画。
- 字体不嵌入，打开文件的设备需安装对应字体。自动缩小文字不等于排版质量验收，输出统一为未经视觉审核的草稿。
- 当前生成接口最多 50 页、每页 80 元素，图片数据字符串最多 4 MiB（约 3 MiB 原始字节）；工作区工具请求正文最多 12 MiB。图片路径引用不会向请求正文写入图片字节。PPTX 输出可超过 8 MiB，按原图嵌入，写入时核对工作区剩余额度。
- 每个工作区服务进程同时最多生成两份，超载返回 429；请求生成和保存保护时间为 12 秒，运行器请求为 15 秒。不是持久任务队列；同步布局计算不能被立即抢占，取消后在提交文件前再次检查。
- 同一工作区、运行租约及规范化参数计算确定性收据，重复请求返回同一版本；不同内容的创建或过期版本覆盖返回冲突。复用对象存储、版本事务、审计、差异记录和会话文件树。取消与最终提交仍遵循原有跨服务授权边界。
- 生成后复用文件总结队列；已有总结器可以提取幻灯片文字，图片、布局和讲稿不在文字总结范围内，需运行总结后台进程。文件树和鉴权下载可用，不将图片或文件内容写入普通日志。

依赖固定为 PptxGenJS 4.0.1；`image-size`（图片尺寸库）覆盖到 2.1.0，以避开旧版本解析缺陷。使用仓库声明的 npm（包管理器）版本安装。

运行 `node --import tsx --test tests/ppt-plugin.test.ts tests/runtime.test.ts tests/workspace-execution.test.ts` 验证包结构、可编辑对象、DSH 工具执行、租约、幂等、隔离及下载数据。
