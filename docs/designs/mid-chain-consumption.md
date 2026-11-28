# 链中取材：通用消费方与产物清单

Status: 定稿（2026-11-29），随本提交实施。起因是真实使用场景：用户 A 把简历包发到市场，用户 B 装上后想用自己的模板渲染输出。这不是渲染特例——串行链的**任何阶段产物**都可能被别的 pack 拿去加工，本设计把这类用法规范化为「通用消费方」，并补齐它需要的引擎支持。

## 问题

B 的用法是「移花接木」：从 B 自己的 pack 起跑，把 A 包的产物作为输入，A 包全程不感知。逐条核对引擎现状后，结论是大部分已经可用，只有三处缺：

1. **产物发现没有工具**。B 的调用者要知道 `<topic>/output/` 下有哪些 green 产物、各属哪个 pack、版本多少，现在只能翻目录拼路径。`doc_chain_status` 干不了这件事——它强制要求一份扇出 plan 产物（没有 `functions[]` 就直接报错），而接木场景常常根本没有 plan pack。
2. **工具描述比实现严**。`doc_generate` 的 `upstream` 参数描述写着 "at least one consumed-type artifact is required"，但实现里这条链契约只在 `consumes` 非空时强制（`tools.ts` 的 `verifyUpstreamReceipts` 尾部检查有 `consumes.length > 0` 前置）；`consumes` 为空的链头可以接 rider 产物，四道校验（JSON 可读、green 回执、内容哈希、安装且版本一致）照跑。描述会误导想写通用消费包的人。
3. **「通用消费方」没有名分**。引擎行为支持，但 authoring guide 没有这个模式：什么时候用固定 `consumes`、什么时候做通用消费方、规则如何容忍上游缺失，全靠猜。

明确不需要做的（讨论中排除）：`doc_render` 之类的重渲染专用通道——模板变化走 B 自己的 pack 重跑即可，A 段重跑在素材落盘的前提下命中 `reused: true` 零模型轮次，没有引擎缺口；复用预检也不需要感知模板变化。

## 引擎改动

| 位置 | 改动 |
|---|---|
| `tools.ts` | 新增 `doc_artifacts` 工具（确定性，无 LLM）：入参 `dir`（workspace 相对目录，惯例是 `<topic>/output/`），扫该目录**顶层**的 `*.json`（排除 `*.receipt.json`），读 sidecar 回执，列出产物清单：路径、pack、pack 版本、green 与否、语言、内容哈希、markdown 路径（存在才给）。没有回执的 json 也列出（`receipt: false`）——裸文件对上游校验必定过不了，看见它就知道还没跑 `doc_generate`。目录不存在或为空返回空清单（层级缺席是常态，不是错误）。排序按文件名，输出路径全部是 workspace 相对（可直接填进 `upstream`） |
| `tools.ts`（doc_generate upstream 描述） | 改为如实描述：`consumes` 非空的包要求至少一个消费类型的产物；链头只接受 rider |
| `src/index.ts` | 注册 `doc_artifacts` |

不做的事：

- **不改 `doc_chain_status`**。它的语义是「扇出覆盖矩阵」，输入是 plan 产物；产物清单是另一个语义，塞进去会让一个工具两种输入契约。接木场景没有 plan，覆盖矩阵也无从谈起。
- **不在 `doc_generate` 里做自动发现**。调用者仍显式传路径——产物路径是模型可见信息，必须可从会话重建；发现是拉模式（先 `doc_artifacts` 再 `doc_generate`），与 `doc_packs` 同构。
- **不扫 `output/generate/`、`output/assets/`**。引擎从不枚举这两个子目录的约定不变，清单只看产物根。
- **不给清单加过滤参数**（只看 green 之类）。话题目录产物量小，全量列出、`isValid` 字段自己看。

## 校验与测试

- `doc-artifacts.spec`：green 回执与 red 回执的行字段；无回执的 json 标 `receipt: false`；`*.receipt.json` 与子目录不进清单；markdown 存在才给路径；空目录与不存在目录返回空清单；输出为 workspace 相对路径且按文件名排序。
- 既有测试全绿；`doc_generate` 描述变更不影响任何断言（纯文案）。

## pack-authoring guide 增补（同一提交）

Stage 5 的链设计里加一条「通用消费方（rider 包）」：加工"递来什么就处理什么"（换模板渲染、转格式、评审）的包声明 `consumes: []`，把调用者给的 upstream 路径当 rider 收——引擎照样做四道校验，但不要求特定 pack；规则必须容忍 upstream 缺失，prompt 写明对每份 rider 做什么。专属于某条链的阶段保持 `consumes`：引擎替你强制上游在场且类型正确（缺失/类型不对就报错）。调用者用 `doc_artifacts` 找 rider 候选，不翻目录。

## 迁移与兼容

- 纯新增工具 + 纯文案修改，无存量行为变化；`doc_chain_status`、`doc_generate` 的执行路径一行未动。
- 新工具对旧话题立即可用（产物和回执格式未变）。

## 风险与取舍

- **清单暴露 red 草稿**是特性不是漏洞：red 草稿本来就在磁盘上，`upstream` 校验会拦住它们进下游，清单让人提前看见"这里还挂着一份没跑绿的"。
- **只扫顶层**意味着子目录里的产物不进清单。引擎产物本来就写在产物根，子目录属于 generate/assets 约定层；真有深层需求再议（rule of three）。
- **`consumes: []` 的通用消费方绕过了引擎的"上游在场"强制**，这是有意的松耦合：通用包的契约是"给我产物就加工"，没给就由它自己的规则决定是报错还是降级。要硬契约就声明 `consumes`，两者都是被支持的正确用法。

## 已定事项

1. 新增 `doc_artifacts` 工具；`doc_chain_status` 保持不变。
2. `doc_generate` 的 upstream 描述改成与实现一致。
3. guide Stage 5 增补通用消费方模式；固定 consumes 与 rider 消费的取舍写清。
4. 不做重渲染专用通道；不做复用预检的模板感知。
