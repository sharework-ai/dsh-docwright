# 动效渲染技术实现规范（渲染器实现依据）

本文档描述 shot-compose 动效渲染的完整技术方案。**新增渲染器（视频、Lottie、其他格式）以本文为唯一依据**：消费同一份关键帧计划，翻译成目标技术的原生动效原语，不做任何格式私有的动效决策。

代码位置（均在 `exporters/`）：

| 文件 | 职责 |
|---|---|
| `motion-lib.js` | 关键帧推导（纯函数）：`buildPlayback` 产出播放计划，`zoomFocus` 计算聚焦数学，`effectiveMotion` 合并参数 |
| `export-svg.js` | `renderMotionSvg` / `renderStaticSvg`：把关键帧翻译成 SMIL |
| `export-pptx.js` | `buildPptx`：把关键帧翻译成 OOXML timing 树（每步一页） |
| `record.mjs` | 录制管线：真实操作 → 截图 + 事件包围盒 → 草稿产物 |

## 1. 总体架构：三层，职责严格分离

```
产物 JSON (结构事实) ──► motion-lib.buildPlayback() ──► 关键帧计划 ──► 渲染器 ──► 目标格式
        (pack 校验)         (动效决策，唯一出处)           (纯数据)      (纯翻译)     (SMIL/OOXML/…)
```

**契约与校验**：关键帧计划的形状由 [plan.schema.json](plan.schema.json) 文档化，可执行校验为 motion-lib 导出的 `validatePlan(plan)`（零依赖、fail-loud）——渲染器入口调用它，坏计划立刻抛错而不是渲染出错误动画。selftest 同时校验"golden 计划通过校验"与"破坏的计划被拒绝"，防止 schema 与实现漂移。

**铁律：渲染器不做任何动效决策。** 什么时候动、动多久、动多少，全部由 `buildPlayback` 的关键帧计划给出；渲染器只负责"把这一段动画用目标技术的原语表达出来"。新增渲染器时，先确认关键帧计划能表达你要的效果；表达不了就扩展 motion-lib（并同步 selftest 断言），而不是在渲染器里私加逻辑。

**SMIL 不是中间层。** 中间层是关键帧计划（纯 JS 数据）。SMIL 只是 SVG 这一个目标格式的动画技术，仅存在于 `export-svg.js`；PPTX 用纯 OOXML timing（`animMotion`、`ppt_x/y/cw/ch` 属性动画），未来的 Lottie/视频渲染器翻译成各自的原生模型。SMIL 的能力限制（如不能动画化 rect 几何属性）因此只约束 SVG 渲染器，不约束其他格式——RENDERING.md 中的相关注意事项都归入 §4（SVG 渲染）。

**确定性**：同样的产物 + 同样的参数，两个渲染器输出必须字节一致。实现上禁止 `Date.now()`、随机数、遍历顺序不确定的结构。

## 2. 坐标系与单位（最容易出错，先读这节）

系统里有三套坐标，所有换算只发生在明确的边界上：

| 坐标系 | 单位 | 使用者 |
|---|---|---|
| 页面绝对英寸 | inch | `canvas`、`layout.big/small` 落位（静态排版） |
| 截图本地原生像素 | px（原点 = 截图左上角） | 产物 JSON 存归一化 regions；motion-lib 的 normalize05 在入口换成像素 boxes |
| 画布相对像素 | px（96 DPI，`画布英寸 × 96`） | SVG 视口、PPTX 幻灯片尺寸 |

换算边界：

- **入场适配（contain-fit）**：动效把整张截图等比缩放、居中放进画布。`displayRect(shot, cw, ch)` 返回 `{x, y, w, h, scale(=ds)}`，其中 `ds = min(cw/nativeW, ch/nativeH)`。截图与画布比例不同时会出现 letterbox（两侧或上下留白），这是预期行为。
- **截图像素 → 显示像素**：`显示坐标 = dRect.x/y + 截图坐标 × ds`。`disp(r)` 封装了矩形版本。
- **英寸 → 像素**：静态排版 `× 96`；动效参数一律毫秒 + 画布像素。

**历史教训**：平移/缩放的锚点曾直接用截图本地像素没乘 ds，导致聚焦错位（commit 8336382 的前序修复）。任何新渲染器接入时，先写一个"锚点落在目标元素上"的帧断言。

## 3. 关键帧计划（buildPlayback 的输出）

`buildPlayback(artifact, params)` 返回：

```js
{
  totalMs,                      // 全片时长
  shots: [                      // 按播放顺序扁平化的截图（跨步骤）
    {
      file, nativeW, nativeH, stepIndex,
      subtitle, description,            // 字幕条素材
      enter: { t0, dur, style } | null, // 首图无；其余 slideRight
      exit:  { t0, dur, style } | null, // 'slideRight' | 'fade' | 'holdBoxes'
      visibleFrom, visibleUntil,        // 字幕/停留计算用
      transforms: [                     // 图片级变换（顺序即执行顺序）
        { kind: 'pan',    t0, dur, pan: {x,y}, anchor: {x,y} },
        { kind: 'zoom',   t0, dur, scale, anchor: {x,y} },
        { kind: 'restore', t0, dur }
      ],
      boxEvents: [                      // 红框级事件
        { kind: 'fadeIn',   t0, dur, box },
        { kind: 'transfer', t0, dur, box, fromRect },
        { kind: 'blur',     t0, dur, box }
      ],
      captions: [ { t0, dur, text } ],  // 聚焦字幕（zoom 框的 desc）
      transformed,                      // 退出时刻是否仍处于平移/缩放态
      minShotMs, showCaptions, captionMinMs
    }
  ]
}
```

### 3.1 动效参数（effectiveMotion，pack 级默认 + 步骤 motion 覆盖）

| 参数 | 默认 | 语义 |
|---|---|---|
| transitionMs | 750 | 切图：旧图滑出、新图滑入（同时进行） |
| fadeInMs | 750 | 红框淡入 |
| fadeOutMs | 250 | 红框/图片淡出 |
| boxMoveMs | 750 | 红框转移的移动缩放时长 |
| imageMoveMs | 750 | 图片平移（聚焦锚点推出核心区） |
| imageZoomMs | 750 | 图片定点缩放 |
| zoomHoldMs | 1500 | 缩放聚焦后的停留（恢复之前） |
| minShotMs | 4000 | 每图最少滞留（含红框动画） |
| boxGapMs | 500 | 相邻红框动效之间的停顿 |
| captions | true | 是否渲染字幕条 |
| captionMinMs | 2000 | 每条字幕最少停留（含并行动画） |

### 3.2 编排语义（每个红框按自己的 present 驱动，数组顺序呈现）

- **`fadeIn`（淡入）**：红框原地淡入。若前一个框使图片处于平移/缩放态，先恢复（恢复的同时前框 `blur` 淡出），再淡入本框。
- **`zoom`（聚焦）**：红框淡入的同时图片平移/缩放框住它（见 §5 数学），停留 ≥ `zoomHoldMs`；恢复时红框随恢复一起淡出（`blur` 与恢复同步开始）。
- **同时只有一个可见焦点**：恢复时前框消失，下一个框才出现——不存在两框并显或跨框形态拖拽。
- **末图定格**：最后一张图及其红框、最后一条字幕永不消失（exit 用 `holdBoxes` 占位标记，渲染器不得对它做淡出）。
- **字幕条（captions playlist）**：`captionPlaylist(shot)` 返回单条播放清单 `{ text, t0, dur, hold? }`——有红框说明时只展示红框说明（段间空档留空），无红框说明时用步骤 description 铺满；每段 ≥ `captionMinMs`（短间隙并入前段）；**最后一段 `hold: true` 永不消失**。

### 3.3 zoom 聚焦数学（zoomFocus）

```
锚点 anchor = 红框中心
核心区 = 中心向四边各延伸「半宽/半高的一半」的中央矩形
锚点在核心区内 → 平移目标 = 中心 + sign(偏移) × 0.8 × 半宽/半高（不足的轴各自推）
锚点在核心区外 → 不平移
缩放倍数 s = 0.5 / max(boxW/nativeW, boxH/nativeH)；s ≤ 1（框已达标）则不缩放
```

注意：**平移与缩放独立判断**——锚点在核心区外但框已达标时，只平移不缩放；锚点在核心区内但框很大时，先推出再恢复原尺寸不缩放。恢复（restore）= 平移与缩放**并行**回到原位，`dur = max(imageMoveMs, imageZoomMs)`。

## 4. SVG 渲染（export-svg.js / renderMotionSvg）

目标：自包含 SMIL 动画 SVG，浏览器直接打开即播（无 JS 依赖也可播放；控制按钮除外）。

### 4.1 文档结构

```
<svg viewBox="0 0 cw ch" data-total-ms>
  <defs><clipPath id="cc">画布矩形</clipPath></defs>
  白底
  每张截图一个外层 <g data-shot>：
    外层组：enter/exit 动画（slide = animateTransform translate；fade = animate opacity）
    <g clip-path="url(#cc)">            ← 画布裁剪
      <g pan 组>                         ← pan/restore 的 animateTransform
        <g 锚点平移组>
          <g 缩放组>
            <g 反向平移组>               ← 三层嵌套实现定点缩放
              底图（base64 内嵌或虚线占位）
              红框 <g data-box>（初始 opacity=0）
            </g></g></g></g></g>
    字幕条 <g data-captionbar>（底条 + 徽标 + 按 playlist 切换的文字）
  控制按钮（重放/暂停，脚本仅在 SVG 作为文档打开时生效）
```

### 4.2 SMIL 原语映射表

| 关键帧 | SMIL 实现 | 要点 |
|---|---|---|
| enter slideRight | 外层组 `set opacity=1` + `animateTransform translate from="-cw 0" to="0 0"` | 静态 `transform="translate(-823 0)"` 起始属性 |
| exit slideRight | `animateTransform translate from="0 0" to="cw 0" additive="sum"` | additive 累加在 enter 之后 |
| exit fade | `animate opacity values="1;0"` | 与下一图 enter 同时开始 |
| pan | pan 组 `animateTransform translate from="0 0" to="dx dy"`（display 坐标，`pan × ds`） | keySplines 缓动 |
| zoom | 三层组：`translate(锚点)` / `scale(1→s)` / `translate(负锚点)`，三段同时 begin | 定点缩放的标准组合 |
| restore | 上述四组全部 `from=当前值 to=恒等`（当前值 = 最后一次 pan/zoom 事件的值） | 渲染器需记住各组的当前值 |
| box fadeIn/focus | `animate opacity 0;1`（上限 300ms） | 框组初始 opacity=0 |
| box blur | `animate opacity 1;0` begin=恢复起点 | 与图片恢复同时开始 |
| box transfer | 框画在**目标位置**，外层 `translate(from→0)` + `scale(from比例→1)` + `translate(目标→0)` 映射回起点；rect 加 `vector-effect="non-scaling-stroke"` | **Chromium SMIL 不能动 rect 的 x/y/width/height**（SVG2 里是 CSS 属性），这是形态移动的唯一可行方案 |
| caption playlist | 一条底条 + 一个徽标常驻；每段文字一个 `<text>`，`animate opacity 0;1;1;0` 按段切换 | 消除叠层闪烁（commit c115419） |
| 末段字幕/末图红框 | `set` 或省略淡出动画 → fill=freeze 永久定格 | 与红框定格语义一致 |

**SMIL 优先级规则**（依赖点）：同一属性上，后 begin 的动画在激活及冻结后覆盖先前的。恢复/blur 淡出都利用这一点。

### 4.3 已知约束

- Chromium/Firefox 的 SMIL **不能动画化 rect 的 x/y/width/height**（SVG2 几何属性归 CSS）——红框形态移动必须走变换链。
- `<script>` 仅在 SVG 作为**文档**打开（file:// 直开或 `<object>`）时执行；`<img>` 内嵌不执行（安全模型，无解）。
- 非等比 scale 插值会拉伸描边 → transfer 的 rect 必须加 `vector-effect="non-scaling-stroke"`。

## 5. PPTX 渲染（export-pptx.js / buildPptx）

目标：OOXML 包（store-only ZIP + 手写 CRC32），每步一页幻灯片，页内所有截图按关键帧出入。

| 关键帧 | OOXML 实现 |
|---|---|
| enter/exit slideRight | `p:animMotion path="M ±1 0 L 0 0"`（路径为幻灯片宽度的分数） |
| exit fade | `p:animEffect transition="out" filter="fade"` |
| pan / zoom / restore | 对图片形状同时动画 `ppt_x / ppt_y / ppt_cw / ppt_ch` 四属性（幻灯片分数；`#ppt_x` 起始公式引用当前值） |
| box fadeIn/focus | `p:animEffect transition="in" filter="fade"` + visibility set |
| box transfer | 同四属性动画，从 fromRect 到自身 |
| blur / hold 淡出 | `p:animEffect transition="out" filter="fade"` |
| 字幕条 | 常驻底条 + 徽标形状；每段播放清单文字一个形状，`setVisible` + fade 进出 |

timing 树骨架：`tmRoot → mainSeq（delay=indefinite，点击一次后整页自动播）→ par(delay=关键帧相对页首的毫秒)`。延迟全部来自关键帧 `t0 - slideStart`。

## 6. 静态排版渲染（renderStaticSvg）

无动画：按 `layout.big/small` 落位（页面英寸 → 画布像素 `(pageInches - canvas.x) × 96`），画 `scope ≠ motion` 的红框与数字圆（`circleDiameter` 换算）。`--static` 或 `renderSvg(..., 'static')`。

## 7. 新渲染器实现清单

1. 只消费 `buildPlayback` 的计划与 `captionPlaylist`；发现表达力不足 → 扩展 motion-lib + selftest 断言，不在渲染器里加逻辑。
2. 单位换算只在入场适配与 §2 的两处边界发生；先写锚点落点的帧断言（历史 bug 教训）。
3. 动效原语映射照 §3.2 语义逐条对齐：同时只有一个焦点、恢复带前框淡出、zoomHold 停留、末图定格不淡出、末条字幕不消失。
4. 输出确定性：两遍渲染字节一致；XML/ZIP 经外部解析器验证。
5. CLI 约定：`node export-xxx.js <artifact.json> [--images-dir <dir>] [--out <file>]`；默认图片目录 `<artifactDir>/assets/`，默认输出 `<artifactDir>/generate/`。
6. 在 selftest.mjs 增加结构断言 + 对齐渲染两遍一致性；sample-output/ 留样供人工目检。
