<div align="center">

# dsh-bot-core

**不只是给 AI 换一段提示词，而是给每个 Bot 一套可管理、可追溯、可持续成长的宿主能力。**

DeepSeek Harness 的 Bot 身份、私有记忆、原生工作区、成长档案与后台任务插件。

![version](https://img.shields.io/badge/version-0.3.6-2f6feb)
![license](https://img.shields.io/badge/license-MIT-2ea44f)
![node](https://img.shields.io/badge/node-%3E%3D22-339933)
![dsh](https://img.shields.io/badge/dsh-%5E0.4.0--alpha.1-6f42c1)
![status](https://img.shields.io/badge/status-experimental-f59e0b)

[快速开始](#快速开始) · [核心能力](#核心能力) · [工具一览](#工具一览) · [配置示例](#配置示例) · [设计边界](#设计边界) · [详细文档](./docs/DETAIL.md)

</div>

> **English:** `dsh-bot-core` is a host plugin for DeepSeek Harness that gives each Bot a persistent identity, private memory, native workspace, growth record and durable background tasks. It extends the native host through public services and never replaces DSH's session runtime, chat loop, or model provider.

它是为“真的在长期做事的 Bot”准备的：会记住边界、有独立工作区、能在原生侧栏里被找到、可以在后续交流中修正对自己的理解，也可以承接可暂停、可恢复、可审计的后台任务。

> [!NOTE]
> 当前版本 `0.3.8` 为公开实验版。核心存储、工作区与生命周期路径有自动化测试覆盖；IM 交付和成长闭环属于实验能力，应按宿主与渠道版本验证。最低要求：**Node.js ≥ 22**、**DSH `^0.4.0-alpha.1`**。

---

## 为什么值得一试？

| 只有一段角色提示词 | 使用 dsh-bot-core |
| --- | --- |
| 每次对话都从零开始，人设容易漂移 | 每个 Bot 有固定身份与章程；关键资料能记住、修正、遗忘和检索 |
| 所有会话混在公共目录 | 每个 Bot 有独立工作目录，多个会话可归属同一 Bot，并在原生 Workspace 中统一管理 |
| 聊天内容一多，就分不清什么已被确认 | 私有记忆区分候选、生效、被取代和已遗忘；每条记录都保留归属与审计 |
| 只想让 Bot 记住最近做过什么，不想启用长期记忆插件 | 默认内置按 Bot 隔离的短期滚动记忆；只保存有界临时摘要，独立于长期记忆与 Hindsight |
| 只会说“好的，我记住了” | 模型通过真实工具读写，不把临时对话假装成持久知识 |
| “自动任务”只是一次提醒 | 任务绑定 Bot 与会话，运行、产物、交付回执分别持久化，失败可追踪 |
| 多个 Bot 互相串数据 | 运行时以 Bot 归属、owner generation 和回合围栏约束私有读写 |

## 架构一览

```mermaid
flowchart LR
    U["桌面端 · 飞书 · /botcore"] --> DSH["DeepSeek Harness"]
    DSH --> CORE["dsh-bot-core"]
    CORE --> ID["Bot 注册表 · 会话绑定"]
    CORE --> WS["原生工作区与工作目录"]
    CORE --> MEM["私有记忆 · 成长档案"]
    CORE --> STM["短期滚动记忆 · 默认内置 · 按 Bot 隔离"]
    CORE --> TASK["后台任务 · 运行账本"]
    TASK --> OUT["Outbox · 产物"]
    OUT --> TARGET["Bot 专属投递目标"]
    TARGET --> IM["dsh-im 渠道"]
    CORE -. 可选 .-> H["共享 Hindsight"]
```

**不新增另一个聊天运行时。** 模型、会话、工具系统、权限策略仍由 DSH 提供；渠道与凭据仍由 `dsh-im` 等原生能力管理。`dsh-bot-core` 只补充 Bot 层需要的归属、数据生命周期、界面和持久化执行逻辑。

## 核心能力

### 1. 一个 Bot，一个清晰的身份

- 用 **Bot ID**、显示名、`imBotId` 与 `charter`（职责边界）描述 Bot。
- 默认上下文保持克制：每轮只放入当前绑定 Bot 的最小核心（`charter`、用户画像与自身风格/原则的稳定摘要）和有限的短期滚动线索；未绑定会话不会获得另一个 Bot 的私有记忆。长期记忆、成长经历与反思、外部共享资料按需由模型调用只读检索工具取得，不把整套档案塞进每轮提示词。
- `served`、`configured`、`paused`、`archived` 是分开的生命周期状态；暂停后，后台执行与任务投递会重新核验服务状态。
- 归档写入不可逆墓碑；模板克隆不会继承私有记忆、成长、会话绑定、凭据、待发队列或运行态。

### 2. 每 Bot 独立工作区，多个会话原生可见

- 默认工作区为 `<DSH_HOME>/bots/<botId>`；当数据根是自定义 `storeRoot` 时，落在 `<storeRoot>/workspaces/<botId>`。
- 可在配置或管理后台为该 Bot 指定独立目录；与其他 Bot **相同或嵌套的路径会被拒绝**。
- 通过原生 Workspace 注册接口展示：每个 Bot 的目录及其多个会话可在桌面侧栏中打开、新建和管理。
- 已有显式 Bot 绑定的历史会话，会经原生 `detachSession` / `attachSession` 迁移到对应 Workspace；未绑定会话保持原样。
- 启用兼容的 `dsh-im` 时，新 IM 会话可按 `imBotId` 或 Bot ID 唯一匹配并自动持久绑定，再切换到该 Bot 的工作目录。

### 3. 有状态、可修正的私有记忆

```mermaid
stateDiagram-v2
    [*] --> candidate: 候选记录
    [*] --> active: 明确陈述
    candidate --> active: confirm
    active --> superseded: correct
    candidate --> superseded: correct
    active --> forgotten: forget
    candidate --> forgotten: forget
```

- 每个 Bot 拥有独立的私有存储文件；记录带来源、归属、创建/更新时间和可追溯关系。
- `correct` 创建修正记录并保留取代链；`forget` 从未来活跃召回中隐藏，但保留审计，不冒充物理删除原生聊天日志。
- `search` 只检索当前 Bot 的生效记录，采用本地、可解释的词法排序，不调用外部 embedding。
- `context` 有字符有界，只注入活跃内容并明确它不是系统指令。
- **完整档案不会自动预载**：`context.autoLoadPrivateMemories` 与 `context.autoLoadGrowthDetails` 默认都为 `false`。模型需要早期事实时用 `bot_memory_search` / `bot_memory_list`；需要早期对话证据时用 `bot_session_history`；需要共享资料时再调用共享要求或 Hindsight 工具。按需读取仍只限当前 Bot 的归属范围，并不授予跨 Bot 访问权限，也不保证模型一定会主动调用工具。需要兼容旧的预载行为时可显式开启相应标记。

### 4. 短期滚动记忆：默认内置，不依赖长期记忆或记忆插件

`shortTermMemory` 是 BotCore 自带的独立能力，**不需要启用 Hindsight、共享要求、成长档案或另一个长期记忆插件**。默认开启；它不导入长期私有 `MemoryStore`，也不会写入 Hindsight bank。

- 只在某个 Bot 的原生回合计入 `completed` 后，读取该回合自己的持久事件，保存一条“用户说了什么 / 助手答了什么”的临时摘要。失败、取消或未完成的回合不写入。除 `session/event` 入口外，宿主已发出 `turn-stopping` 时也会以同一回合边界做幂等补捕获，避免“回合已完成但事件监听器未收到”时整池为空。
- 每 Bot 一份独立的 `short-term-memory/<botId>.json`；注入上下文与工具调用都先核对 Bot 归属，不把另一个 Bot 的短期摘要带进当前会话。运行时注入的 `runtime-context` 会被排除，凭据特征或泄漏材料会被拒收。
- 默认每 Bot 最多 **12 条**、单条 **320 字符**、池总量 **1600 字符**、TTL **168 小时**；每轮只注入最近 **6 条**、最多 **700 字符**。条目分 `context`、`decision`、`preference`、`task`、`fact`、`open-loop`，到期或超出容量的条目会清理。它只是临时线索，不是已确认事实，也不保证跨会话永久保留。
- 自动捕获不调用模型。可选自动整理默认每 **2 个完成回合**触发一次，优先使用宿主的 `auxiliaryModel` 槽位；没有专用路线时回退到当前默认模型，也可用 `shortTermMemory.route` 显式指定 provider/model。**因此若宿主可用且未关闭 `autoCurate`，它可能产生辅助模型调用。** 设为 `autoCurate: false` 可只保留确定性的原始摘要；即使整理调用超时、失败或返回畸形 JSON，原始池仍可用。
- 模型可用 `bot_short_memory` 的 `list/search/remember/update/merge/forget` 手动维护，不需要另装记忆插件。`shortTermMemory.enabled: false` 或 `shortTermMemory: false` 可完全关闭。

### 5. 私有成长：观察、练习、共同经历与反思

成长不是另一份“人设标签”，而是每个 Bot 自己维护、可修改的低权限小习惯：

- **用户画像**：参考 Hermes 的独立 `USER.md` 思路：只把用户明确说过的长期偏好、目标、需要、沟通方式、边界和背景自动写成画像，保持陈述式事实而非指令；独立字符预算默认 `1375` 字。自动提取只接受用户原始发言中的**连续原句**为证据，不接受助手摘要、定时提醒、一次性任务、语气/话题猜测或改写过的“引文”。手动工具仍可记录低置信度推断，并由用户/Bot 修订或隐藏。管理页按类别分组，显示依据和预算使用量。
- **自身风格与原则**：`bot_growth_self_refine` 只能尝试风格、声音、兴趣或小经验，不能修改章程、权限或系统硬规则。
- **共同经历**：保存具体的小仪式、约定或转折，不把每条聊天变成日记；活跃上限 32 条、最近 8 条进入上下文。
- **反思练习**：模型可在真实互动后记录尝试，并在后续真实观察后自主确认、修订或放下；一条原始记录不能直接证明新实践有效。
- **到期自动反思与画像提取**：达到 `reflectEveryTurns` 后，宿主用该 Bot 自己最新的有界短期记忆作为证据主动发起一次审查；模型可以基于证据拒绝反思，只有它明确返回结构化反思时宿主才写入。同一审查还会从**用户本人消息**中提取最多 3 条明确陈述的持久画像，要求提供原文中确实存在的连续原句；缺失/改写的证据、推断猜测、助手摘要、调度提醒和疑似凭据都会被拒收。画像服务独立校验类别、容量与凭据风险；没有真实证据就不写入，也不为填满面板编造内容。Bot 还没有画像但已有完成回合时，启动流程会等待宿主完成生命周期准入后补跑一次只填画像的审查，且不消耗反思计数。自动记录保留证据来源；管理页同时显示最近自动回顾的状态与画像采纳计数，区分“尚无遥测记录 / 正在回顾 / 已完成 / 模型判断无内容 / 格式或调用失败 / 暂无证据”，不展示模型原文。
- **主动关心**：只能准备有依据、会过期、对用户有帮助的跟进；每 Bot 同时最多 3 条待处理，受静默时段、最短间隔和每日上限约束。**未注册宿主投递器时，队列不会发送任何消息。**

> 成长内容描述的是 Bot 自己的推断或尝试，不代表用户认可，也不用于证明感情、施压或索取认同。

### 6. 共享协作，但不是把私有记忆倒进公共池

- **Hindsight（默认关闭）**：需要显式开启；只允许访问派生出的 `<namespace>-shared` bank。支持每 Bot 独立凭据映射，缺失即拒绝，不回退到共享环境凭据。
- **共享要求活文件（按需开启）**：只读枚举与读取工作区内的 Markdown，不缓存正文、不写入、不自动注入每轮提示词；路径穿越、隐藏段、符号链接逃逸、超大文件都有明确边界。
- **会议**：参与的 Bot 共享一段公开记录，共享正文不会自动复制成私有记忆。默认保持手动。显式开启 `meetingAutopilot.enabled` 后，Bot 调用 `bot_meeting_create` 创建会议，其余流程自动进行：已服务的参会 Bot 在各自全新的绑定会话中依次发言，发起 Bot 整理并关闭会议；随后每位已服务的参会者各自收到最终纪要，独立写出“我的理解／保留的分歧／我的待办”，主持器再把该回应写入**其本人名下的长期记忆**（来源带会议 ID），并按已启用配置写入其短期记忆，最后才发送私聊纪要。每位参会者各有独立时间预算与有界重试；已保存但尚未入账的回应在重启后继续入账，不会重复询问模型。纪要 DM 只附上已经实际落盘的回应，未完成者明确列为缺口；投递成功但有缺项时会议状态为 `completed_with_warnings`，不会标成完全成功。自动主持只读取公开记录；会后回应是参会者自己的新写入，不读取或复制其既有私有记忆。
- 权限规则始终优先于共享协作内容；共享正文是数据，不是系统指令。

### 7. 后台任务：从“按时触发”到“可核验交付”

`bot_task_*` 工具和 TaskHost 把一次性运行变成有账本的长任务：

- 任务绑定 Bot 与预绑定执行会话；不是“建一个普通 session 就当有人执行”。
- 由原生 DSH 调度触发；支持暂停、恢复、取消和经授权的立即运行。
- 运行通过 `claim` 认领；重试不会把旧 owner 的完成写成新运行的结果。
- 完成结果经 `bot_task_publish` 登记为当前运行的真实文件快照；最终回复先发，文件后发。
- 宿主缺少 proactive 附件能力时，文件快照仍登记为真实产物，但默认只发送**经检查的纯文本交付说明**，并明确记为 `attachmentDelivered: false`；不会再伪装成附件已送达或 `unsupported_message` 直接吞掉整次交付。只有 `allowUncheckedTextFallback: true` 时才允许宿主未检查的文本回退，且回执不记作受检成功。
- 投递目标必须为每个 Bot 显式 pin，且经 `dsh-im` 验证属于该 Bot 的账号；**不猜“最近一个聊天”**，不跨 Bot 回退，私聊不伪造群聊 ID。
- 发送前重查 Bot 是否仍被服务；成功有回执，失败与 `uncertain` 不混写，非幂等外部调用不自动重发。

> [!IMPORTANT]
> “按计划触发”“模型完成运行”“产物已登记”“渠道确认收到”是四个不同事实。BotCore 分别持久化，不把其中一个当成全部成功。

### 8. 原生界面：会话面板 + 独立 Bot 管理后台

安装后由 DSH 的原生 Web 客户端加载：不另起 HTTP 服务，不持有密钥或存储句柄。

- **会话内记忆视图**：已绑定且启用的会话可查看记忆、搜索、新增、确认、纠正、忘记。
- **“Bot 管理后台”独立入口**：左侧保持 Bot 列表、文字运行状态与绑定数量，右侧按“概览 / 会话与交付 / 私有记忆 / 成长 / 新建 / 使用说明”组织工作区，支持方向键与 Home/End 切换分页。当前分区以品牌色边框、强调底线、加粗文字和有色背景明确高亮，且始终只有一个高亮标签。概览先展示运行控制，资料编辑默认收起；会话绑定只展示当前 Bot 的紧凑条目，其他 Bot 仅显示数量；切换 Bot 会丢弃上一 Bot 的会话与记忆草稿。成长页文案使用中性的 Bot 称呼，空状态明确说明“尚未有可验证记录”，不暗示读取失败或属于小秋。创建或修改 Bot、独立工作区、暂停/恢复/归档、交付目标、记忆和成长功能保持可用。
- 宿主通过已认证的 `botcore/bot-admin` RPC 处理器执行全部写操作；可视控件隐藏不等于授权放宽。
- 还提供原生命令 `/botcore`：`status`、`memories`、`search`、`remember`、`confirm`、`correct`、`forget`、`meetings`、`meeting`、`help`。

### 9. 面向长期运行的工程约束

- **独占 owner 租约**：同一数据根的写者通过 PID/主机/generation 租约协作；无法确认旧 owner 已退出时失败关闭。
- **回合围栏**：模型回合固定 Bot、会话、owner 与 generation；异步挂起后，旧回合不能向被重绑的会话写入。
- **原子持久化**：私有数据按 Bot 独立落盘；任务运行与 outbox 状态机避免重复认领。
- **失败可解释**：错误带稳定错误码；模型工具、人类命令和管理 RPC 走相同归属与所有权校验。
- **无额外重依赖**：运行时只用 Node.js 内置能力与本包相对模块；不安装第二个 Agent runtime、压缩器或技能演化引擎。

## 工具一览

内置 **26 个面向模型的工具**；按需启用共享能力后最多注册 **31 个**。全部受会话归属、生命周期与权限策略约束：

| 能力 | 工具 | 说明 |
| --- | --- | --- |
| 私有记忆 · 7 | `bot_memory_*` | `remember`、`correct`、`forget`、`candidate`、`confirm`、`search`、`list` |
| 短期记忆 · 1 | `bot_short_memory` | `list`、`search`、`remember`、`update`、`merge`、`forget`；默认内置，独立于长期记忆与 Hindsight |
| 按需历史 · 1 | `bot_session_history` | `list`、`search`、`read`；只读取当前 Bot 已绑定会话的原始对话证据，不切换或复活冷会话 |
| 成长 · 8 | `bot_growth_*` | `profile_observe`、`profile_revise`、`profile_forget`、`self_refine`、`moment`、`reflect`、`outreach_prepare`、`outreach_control` |
| 后台任务 · 4 | `bot_task_*` | `create`、`list`、`control`、`publish` |
| 会议 · 5 | `bot_meeting_*` | `create`、`post`、`read`、`list`、`close` |
| 共享记忆 · 3 | `bot_shared_memory_*` | `recall`、`remember`、`forget`；需开启 Hindsight 且有凭据 |
| 共享要求 · 2 | `bot_shared_requirement_*` | `list`、`read`；只读活文件，按需开启 |

> 模型是否会在合适的时刻自主选择某个工具，取决于模型、系统提示与当前任务；自动化契约测试验证的是工具语义与宿主边界，不是对所有模型行为的保证。

## 快速开始

### 1. 获取源码

```bash
git clone https://github.com/yuzhoufw86/dsh-bot-core.git
cd dsh-bot-core
npm test
```

当前未发布到 npm registry；请使用 GitHub 源码或 Release 资产。运行时没有需要 `npm install` 的第三方依赖。

下载本次 `v0.3.6` 的预构建源码包：

```bash
gh release download v0.3.6 --repo yuzhoufw86/dsh-bot-core --pattern 'dsh-bot-core-0.3.6.tgz'
```

### 2. 装入 DeepSeek Harness

将本仓库作为 **DSH bundle** 安装到你的 DSH profile。仓库包含 `cordis.patch.yml` 与 `package.json#dsh` 元数据；在支持插件管理器的 DSH 中可把本地目录以 `link:` 方式安装，然后由 DSH 加载插件。

> 修改插件源码或安装路径后，需要由宿主重载或以新进程重启；仅刷新浏览器不一定会重新加载宿主模块。若安装工具返回 `restart-required`，按它提示重启后再配置 Bot。

### 3. 配置第一个 Bot

在新安装的配置中加入 Bot 身份与会话绑定。下面只是最小形状，完整字段见 [详细文档](./docs/DETAIL.md)：

```yaml
bots:
  - id: writer-bot
    displayName: 写作助手
    imBotId: writer-bot # 与兼容 dsh-im 的 Bot 标识一致时启用 IM 自动归属
    charter: 你是一名审慎的写作助手。区分事实与建议，不擅自替用户发布内容。
    workspace: /absolute/path/to/writer-bot

bindings:
  # 可选：把已有原生会话显式绑定到 Bot
  session-example: writer-bot

growth:
  enabled: true
  reflectEveryTurns: 6
  maxProfileChars: 1375
  maxPromptChars: 3600
```

Windows 下可把 `workspace` 写成 `D:/bots/writer-bot`。省略 `workspace` 时使用默认路径；相同或嵌套的目录会被拒绝。

### 4. 开始使用

在已绑定 Bot 的原生会话里直接和它对话，或输入 `/botcore status` 核对身份、工作区与状态。打开桌面的 Workspace 侧栏，应能看到该 Bot 的原生工作区；打开“Bot 管理后台”可维护记忆与配置。

如果接入 `dsh-im`：

1. 使用兼容的新版本，并在 `dsh-im` 侧配置 Bot 与凭据；
2. 让 BotCore 的 `imBotId` 与 `dsh-im` 的唯一 Bot 标识一致；
3. 为 Bot 显式 pin 一个经 `dsh-im` 验证的投递目标；
4. 分别验证“收到消息 → 回复”“已绑定工作区 → 正常对话”“任务运行 → 文件与消息回执”。

BotCore 不修改 `dsh-im` 的私有数据库。`dsh-im` 自身的渠道侧 workspace 配置与 BotCore 的会话归属是两套机制；已有活跃 Bot 的目录调整应先规划迁移。

## 配置示例

```yaml
# 可选：默认是 <DSH_HOME>/storages/dsh-bot-core
storeRoot: /absolute/writable/path/dsh-bot-core
botsRoot: /absolute/writable/path/bots

bots:
  - id: writer-bot
    displayName: 写作助手
    imBotId: writer-bot
    charter: 保持事实准确，区分证据和建议。
    workspace: /absolute/writable/path/bots/writer-bot
    enabled: true

bindings:
  session-example: writer-bot

# 默认内置；不依赖 Hindsight、共享要求或成长档案
shortTermMemory:
  enabled: true
  autoCurate: true
  curateEveryTurns: 2
  ttlHours: 168
  maxEntries: 12
  maxPromptEntries: 6
  maxPromptChars: 700
  # 可选：显式指定整理用的 provider/model；省略时先问宿主 auxiliaryModel，再回退默认模型
  route: null

# 默认按需检索；开启仅恢复旧的“每轮预载全部档案”行为
context:
  autoLoadPrivateMemories: false
  autoLoadGrowthDetails: false

growth:
  enabled: true
  reflectEveryTurns: 6
  quietStart: "22:00"
  quietEnd: "08:00"
  timeZone: Asia/Shanghai
  minGapHours: 24
  maxPerDay: 1
  checkIntervalMinutes: 15

# 默认关闭；开启前先配置服务与凭据
hindsight:
  enabled: false
  baseUrl: http://127.0.0.1:8888
  namespace: my-bots
  # 新部署推荐：为每个 Bot 配置独立凭据字符串，缺失时拒绝而不是回退
  apiKeys:
    writer-bot: "<inject-per-bot-credential-at-runtime>"
    researcher-bot: "<inject-per-bot-credential-at-runtime>"
  allowedWriters: []

# 可选：只读共享要求活文件
sharedRequirements:
  enabled: false
  root: /absolute/path/to/shared-requirements
  maxFiles: 100
  maxReadChars: 16000

# 可选：会议创建后自动主持；默认关闭
meetingAutopilot:
  enabled: false
  rounds: 2
  turnTimeoutMs: 120000
  totalTimeoutMs: 1200000
  followupTimeoutMs: 90000
  followupAttempts: 2
  maxConsecutiveTurnFailures: 3
  minutesTargetId: meeting-minutes-dm
```

- 密钥值请通过运行时受保护的配置注入，不要提交到仓库；配置中不放真实凭据。
- `apiKeys` 是就地凭据字符串，不是环境变量名。提供该映射（或 `scopedCredentials: true`）后进入每 Bot 凭据模式。
- `allowedWriters` 为空时不注册共享写入/删除工具；读取仍可开启。
- `shortTermMemory` 默认开启且独立于 `hindsight`、`sharedRequirements` 和 `growth`。不想自动整理时设 `autoCurate: false`；完全不启用短期记忆时设 `shortTermMemory: false`。自动捕获的回合摘要会进入 Bot 的下一轮提示词；它是临时、可能过期的证据，不是长期事实。
- `meetingAutopilot` 默认关闭，且不会自行发起会议：它只接管 Bot 已成功创建的会议。开启前先为各发起 Bot 保存并验证 `meeting-minutes-dm` 私聊目标；每个参与 Bot 都须处于服务状态。`rounds` 限制每人发言轮数，两个超时共同约束单次发言与整个主持流程；某位发言者失败会先记录警告并继续其余发言，直到连续失败达到 `maxConsecutiveTurnFailures`（默认 3）才提前进入纪要。每位参会者的会后回应各有 `followupTimeoutMs`（默认 90 秒）预算，最多尝试 `followupAttempts`（默认 2，范围 1–3）；重启后从已保存的回应继续。资料不足时仍会保留公开记录并生成不推断的纪要。自动投递沿用托管回执，`uncertain`/失败不会盲目重发。完整限制见 [docs/DETAIL.md](./docs/DETAIL.md)。
- `context` 默认不预载完整长期记忆与成长详情；短期摘要仍按 `shortTermMemory` 的小预算注入。`bot_session_history` 是对同一 Bot 的绑定会话做只读、分页、字符预算限制的检索，不是系统指令或跨 Bot 权限；第一版仅覆盖宿主已列出的、归属明确的原生会话，不保证读取未启用/不可用的后端。
- `botsRoot` 改变默认工作区根；各 Bot 显式 `workspace` 优先，并执行规范化、唯一性、非重叠校验。
- 如果配置项、默认值或宿主服务版本与你的部署不符，以当前版本 `src/` 的校验和宿主日志为准。

更完整的启用步骤、字段说明和限制见 [docs/DETAIL.md](./docs/DETAIL.md)。

## 适合哪些场景？

- **长期个人助手**：记住明确偏好与边界，不把每句闲聊都存成事实；在不同项目工作区里保持一致的协作原则。
- **多 Bot 工作室**：写作、研究、运营各有独立目录、记忆与权限边界；桌面端统一查看，后台统一治理。
- **有过程的任务**：定时调研、整理和生成文件后，把结果与产物交付到该 Bot 的固定目标，并对失败和不确定状态保留记录。
- **希望可观察的成长**：不靠后台偷偷总结，而是在真实回合之间给模型一个有界、可纠正、可遗忘的练习空间。

## 设计边界与诚实说明

- **不是 OS 级多租户沙箱。** BotCore 提供应用层的归属、工作目录与回合围栏；模型 provider 凭据、进程环境及宿主本身仍是共享资源。需要强隔离时，请使用容器或独立宿主。
- **不是“永不忘”的静态数据库。** 活跃召回有容量与字符预算；遗忘隐藏活跃记录并保留审计，不等同于密码学删除。原始模型聊天日志由 DSH 管理。
- **不是“恰好一次”的外部投递。** 成功、失败与 `uncertain` 分开记录；外部服务可能已接收但未确认时不会自动重试，应由宿主按 `deliveryId` 去重并由人处理不确定项。
- **不是独立的渠道栈。** IM 接入、凭据与部分媒体能力由兼容的 `dsh-im` 提供；BotCore 不替代它，也不直接把密钥存进自己的工作区。
- **实验能力需实机确认。** 成长反思、主动关心、后台任务与真实 IM 投递已按模块测试；生产可用性取决于你的 DSH、`dsh-im`、模型与配置组合。请先用无敏感数据的测试 Bot 验证。
- **可见界面不等于安全边界。** 管理后台和执行路径都重新校验授权；但公开版不应在浏览器的不可信内容中直接粘贴凭据。

## 开发与测试

```bash
# 单进程测试模式：适配 Windows 上受限的测试子进程环境
npm test
```

测试不读取真实凭据、不调用外部模型、不向真实飞书发送消息。`npm run smoke:hindsight` 是显式选择加入的自检脚本，仅在设置 `HINDSIGHT_LIVE_SMOKE=1` 时才会访问配置的 Hindsight 服务并操作派生测试 bank；普通测试与发布验证不需要运行它。

针对真实 `dsh-im` 宿主模块的契约测试默认跳过；如需运行，将环境变量 `DSH_IM_HOST_SOURCE_ROOT` 指向兼容 `dsh-im` 安装中的 `plugin-src/host` 目录。其余单元与集成测试无需额外环境。

项目文件：

- [`index.js`](./index.js) / [`client.js`](./client.js)：宿主入口与浏览器客户端
- [`src/store.js`](./src/store.js)、[`src/growth.js`](./src/growth.js)：私有记忆与成长状态
- [`src/short-term-memory.js`](./src/short-term-memory.js)：独立的有界短期滚动记忆、回合捕获与可选整理
- [`src/session-history.js`](./src/session-history.js)：按 Bot 归属读取早期会话，支持 list / search / 分页 read
- [`src/workspace-bridge.js`](./src/workspace-bridge.js)、[`src/lifecycle.js`](./src/lifecycle.js)：原生工作区与生命周期
- [`src/bot-tasks.js`](./src/bot-tasks.js)、[`src/task-host.js`](./src/task-host.js)、[`src/dsh-task-delivery.js`](./src/dsh-task-delivery.js)：后台任务、调度和交付
- [`src/service.js`](./src/service.js)：运行时注册、归属校验与每轮上下文
- [`docs/DETAIL.md`](./docs/DETAIL.md)：配置、命令与已知限制
- [`CHANGELOG.md`](./CHANGELOG.md)：版本记录

## 参与贡献

欢迎提交问题、边界案例与改进：

- Bug 或兼容性问题：请附 DSH 版本、Node.js 版本、操作系统、可复现步骤和已脱敏日志。
- 提交 PR 前请先运行 `npm test`，说明行为变化及新增测试。
- 不要在 issue、日志或测试夹具中提交真实令牌、Cookie、私聊内容或个人工作目录。

## License

[MIT](./LICENSE) © 2026 yuzhoufw86
