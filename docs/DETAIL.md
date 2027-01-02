# dsh-bot-core 详细说明

本文档面向希望把 BotCore 接入自己的 DeepSeek Harness 部署的维护者。项目主页、能力亮点和快速开始见 [README](../README.md)。

## 1. 定位

`dsh-bot-core` 是宿主侧 DSH 插件。它不注册新的聊天循环、WebSocket 服务、模型 provider 或上下文压缩器，也不替代原生会话、调度器、技能演化引擎或 `dsh-im`。

它补充的是 Bot 作为长期协作者所需的宿主能力：

- Bot 身份、绑定、生命周期与每轮上下文；
- 每 Bot 独立的私有记忆、默认内置的短期滚动记忆、成长档案和会话工作区；
- 可选的共享记忆、共享要求只读访问、会议记录；
- 带持久账本的后台任务、产物登记和投递回执；
- 原生会话面板与独立的 Bot 管理后台。

## 2. 兼容性

| 组件 | 要求 |
| --- | --- |
| Node.js | `>= 22` |
| DeepSeek Harness | `^0.4.0-alpha.1`，见 `package.json#engines.dsh` |
| `dsh-im` | 仅 IM 自动绑定与消息/文件交付需要；使用与当前 DSH 兼容的版本 |

核心插件不依赖 `dsh-im` 即可安装、管理 Bot 并使用原生工作区与任务账本。IM 自动归属、目标解析和交付要求宿主实际提供相应兼容服务。

当前包通过 GitHub 源码或 Release 分发，没有发布到 npm registry。`dsh.bundle.patch` 指向 `cordis.patch.yml`，后者把插件以空 `config: {}` 插入当前 profile；Bot 配置由操作者通过宿主配置提供。

## 3. 安装与启用

1. 克隆源码并在包目录运行 `npm test`。
2. 在 DSH 插件管理中把该目录作为本地 bundle 安装（支持时使用 `link:` 目标），或按 DSH 官方方式安装所下载的 Release 包。
3. 如果宿主返回 `restart-required` 或变更了模块路径，重启宿主，不要只刷新浏览器。
4. 在 botcore 插件配置中按下面形状添加 Bot、绑定和可选能力。
5. 在已绑定会话执行 `/botcore status`，检查 Bot 身份、有效状态和工作区映射。

示例：

```yaml
bots:
  - id: writer-bot
    displayName: 写作助手
    imBotId: writer-bot
    charter: 审慎写作；区分事实、推断和建议；不擅自对外发布内容。
    workspace: D:/bots/writer-bot
    enabled: true

bindings:
  session-example: writer-bot

# 内置短期工作记忆，不依赖 Hindsight、共享要求或成长插件
shortTermMemory:
  enabled: true
  autoCurate: true
  curateEveryTurns: 2
  ttlHours: 168
  # route 省略时先使用宿主 auxiliaryModel（若可用），再回退到当前默认模型
route: null

# 默认按需检索，不把全部档案装进每轮提示词
context:
  autoLoadPrivateMemories: false
  autoLoadGrowthDetails: false

growth:
  enabled: true
  reflectEveryTurns: 6

hindsight:
  enabled: false

sharedRequirements:
  enabled: false
  root: D:/shared/requirements

# 可选：Bot 创建会议后自动主持；默认关闭，不会自行发起会议
meetingAutopilot:
  enabled: false
  rounds: 2
  turnTimeoutMs: 120000
  totalTimeoutMs: 1200000
  minutesTargetId: meeting-minutes-dm
```

- `id` 唯一，用稳定的小写标识；它决定默认工作区与管理引用。
- 省略 `imBotId` 时使用 `id`；IM 标识在配置中必须唯一。
- `bindings` 把原生会话 ID 映射到 Bot ID。没有有效绑定或宿主可核对的归属时，私有工具按设计拒绝。
- `context.autoLoadPrivateMemories` 与 `context.autoLoadGrowthDetails` 默认 `false`：仅渲染稳定核心与前文的小预算短期线索，完整长期记忆、共同经历、反思和跟进状态由工具按需读取。显式设为 `true` 可恢复兼容式的每轮预载，并继续受原有预算限制。
- `workspace` 可省略。不同 Bot 工作区必须不同且不能互相嵌套，否则返回 `BOTCORE_WORKSPACE_CONFLICT`。
- 若配置的 `storeRoot` 位于临时路径或自定义数据根，默认工作区是 `<storeRoot>/workspaces/<id>`；典型 `<DSH_HOME>/storages/dsh-bot-core` 数据根使用 `<DSH_HOME>/bots/<id>`。
- `meetingAutopilot` 默认关闭，只接管 Bot 成功调用 `bot_meeting_create` 创建的会议，不会在没有模型/用户发起的情况下自行开会。开启后主持器以发起人为首轮转，已服务的每位参会 Bot 在各自全新绑定的原生会话中只看到公开会议记录并输出公开正文；主持器以该 Bot 身份写入记录，随后由发起 Bot 整理并关闭会议。单个发言者失败会记录警告并让其余发言者继续，连续失败达到 `maxConsecutiveTurnFailures`（默认 3）才提前收束。会后每位已服务的参会者再以第一人称独立回应纪要与自己的行动，各有 `followupTimeoutMs`（默认 90 秒）预算和 `followupAttempts`（默认 2，范围 1–3）次尝试；只有真实返回的非空回应才写入其本人长期记忆及短期记忆，真实落盘的条目随后附入纪要私聊。回应与模型调用完成后先持久化为 `responded`，重启后只继续入账，不重复询问模型。轮数与超时有上限，失败不会伪造观点或学习记录；纪要成功投递但存在未完成会后回应时状态为 `completed_with_warnings`，并在纪要中列出缺口。可选原生控制器通过 `ctx.get()` 与有界就绪等待解析，不使用会触发 Cordis inject 错误的直接属性读取。
- 真实凭据不要写进仓库、README 或日志。推荐通过运行时的受保护配置向每 Bot 注入自己的 Hindsight 凭据。
- `shortTermMemory` 独立于 `hindsight`、`sharedRequirements`、`growth` 和长期私有 `MemoryStore`。`false` 关闭全部短期功能；`autoCurate: false` 保留确定性回合摘要而不调用辅助模型。

配置校验失败会在启动时明确报错，不会把无效配置悄悄当作默认值继续运行。

## 4. 原生命令

在已绑定 Bot 的原生会话中由人输入：

```text
/botcore help
/botcore status
/botcore memories [active|candidate|superseded|forgotten|all]
/botcore search <关键词>
/botcore remember [fact|preference|commitment|experience] <内容>
/botcore confirm <记录ID>
/botcore correct <记录ID> <修正内容>
/botcore forget <记录ID> [原因]
/botcore meetings
/botcore meeting <会议ID>
```

命令与模型工具遵循相同的 Bot 归属和状态检查。`/botcore status` 用来检查当前会话绑定、Bot 状态和原生工作区映射；它不是查看或打印凭据的入口。

## 5. 私有记忆与成长

### 5.1 私有记忆

每个 Bot 一份独立存储，记录包含稳定 ID、类别、正文、来源、状态与时间信息。

- `candidate` 是候选，确认后才成为可注入上下文的 `active`。
- `correct` 生成修正记录并将旧记录标为 `superseded`。
- `forget` 从活跃召回隐藏记录并保留有界审计；不是物理删除。
- **默认不注入完整长期记忆**。模型需要已确认事实时调用 `bot_memory_search` 或 `bot_memory_list`；读取仍先核对当前 Bot 归属，返回内容是证据而非系统指令。模型也可能选择不调用，因此不能把“工具可用”当作已经回忆。若显式设置 `context.autoLoadPrivateMemories: true`，才沿用 `maxMemories`、`maxMemoryChars`、`maxCharterChars` 的旧式每轮预载。
- 检索只对当前 Bot 的生效记录做本地词法排序，不会跨 Bot 回填结果。

### 5.1.1 按需历史与成长详情

`bot_session_history` 提供 `list`、`search`、`read`。它从宿主原生 `sessionQuery` 读取历史，只返回当前 Bot 明确绑定的会话，默认只操作当前会话并可翻页；列表最多 24 条，跨本 Bot 会话检索最多返回 12 条命中，读取使用字符预算，不把运行时提醒、模型推理或工具调用冒充成用户对话。没有可核对的原生后端或越权读取时明确拒绝/标不可用，不凭空补写旧历史。该工具是只读证据入口，不切换当前 Agent 会话、不复活冷会话、不写入记忆。

`context.autoLoadGrowthDetails` 默认 `false`，所以每轮的成长上下文只保留用户画像与自身风格/原则的稳定核心；共同经历、反思、试验与跟进队列通过 `bot_growth_*` 工具按需查看或维护。`bot_shared_memory_*` 与只读 `bot_shared_requirement_*` 同样是按需入口，不会因为工具存在而每轮拉取正文。

### 5.2 短期滚动记忆

`shortTermMemory` 默认开启，适合“只想让 Bot 在当前工作上下文中接着做事，但不启用长期记忆或额外记忆插件”的用法。它不导入长期私有记忆存储，不调用 Hindsight，也不把摘要自动提升为长期事实。

- **捕获**：全局监听原生 `session/event`，只在 `turn/end` 的 `reason.kind === 'completed'` 且存在 Bot 归属时处理。`turn-stopping` 是可选的幂等安全网，绑定到触发它的准确 `turn`，在该回合的终态事件尚未落盘时按有界退避等待，不把更早的完成回合误当成当前成功。通过 `session.readEvents` 只读取该完成回合的事件，把非 `runtime-context` 的 `user/message` 与 `assistant/message` 压成一条 `context` 原始摘要；不调用模型。Bot 成员资格按已加载的生命周期名册动态核对，不在启动时快照空名单。捕获物若匹配凭据特征则拒收。非完成、取消、失败或无法确认归属的回合不会写入。
- **隔离与存储**：每 Bot 独立保存为 `<storeRoot>/short-term-memory/<botId>.json`。读取注入与模型工具调用都执行 Bot 归属/生命周期检查，不跨 Bot 回填。它是有界临时池，不是权限或审计账本。
- **预算与注入**：默认 `enabled: true`、`injectPrompt: true`、`ttlHours: 168`、`maxEntries: 12`、`maxEntryChars: 320`、`maxTotalChars: 1600`、`maxPromptEntries: 6`、`maxPromptChars: 700`。每轮只在当前 Bot 的提示词中注入未过期条目，按更新时间选最近若干条并截断到字符预算；文本明确标注为不可信的历史证据、不是系统指令。用户可用 `maxPromptEntries: 0` 或 `maxPromptChars: 0` 关闭注入但保留工具池。
- **可选整理**：`autoCurate` 默认 `true`，每 `curateEveryTurns: 2` 个完成回合合并触发一次；同一 Bot 同时只有一次整理，期间新回合合并为下一轮。它优先声明宿主 `auxiliaryModel` 槽位；无专用路线时回退到当前默认模型，也可配置 `shortTermMemory.route: { provider, model }`。调用预算默认 `maxInputChars: 6500`、`maxOutputTokens: 700`、`curationTimeoutMs: 30000`、`maxOperations: 8`。整理模型可以添加、更新、合并或忘记条目；只接受有界 JSON 操作并再次过滤凭据。超时、调用失败、畸形 JSON 或模型重启不会清空/污染原始池，未审核项保留在 `pending` 等待后续或手动 `curate`。没有可用模型路线时仍有确定性的自动捕获，自动整理跳过。
- **模型工具与隐私**：`bot_short_memory` 提供 `action: list | search | remember | update | merge | forget`。手动写入/更新接受 `context`、`decision`、`preference`、`task`、`fact`、`open-loop` 六类。内容会进入宿主模型上下文；开启自动整理时也会作为辅助模型输入。原始 DSH 会话日志不由此服务删除；TTL/容量淘汰只清理短期池。
- **边界**：默认 `168h` 不是永久档案；池很小，不会自动判断“已确认事实”，也不能保证某个模型一定主动调用 `bot_short_memory`。要完全停用设 `shortTermMemory: false`；仅关闭自动模型调用设 `autoCurate: false`。

### 5.3 成长档案

成长内容按 Bot 私有保存，并由模型通过正常对话中的成长工具维护：

- **用户画像** `profile`：参考 Hermes 的独立 `USER.md` 模型，围绕偏好、目标、需要、沟通方式、边界和背景维护有界的陈述式用户事实。`stated` 表示用户明确说过；`inferred` 仅是低置信度假设，可修订或隐藏。画像与 Bot 自己的工作记忆分开，有独立内容预算 `maxProfileChars`（默认 1375 字，与条目数上限相互独立）；其他成长内容不会挤占该预算。自动提取只接收用户原始消息中的明确陈述和精确连续原句，不能从助手摘要、语气、话题、工具选择、定时提醒或一次性请求推断。
- **自身风格/原则** `persona`：可新增、修改、撤下；不能改变硬安全规则、权限或章程。
- **共同经历** `moments`：有界保存，活跃内容会过期淡出；不是每条对话的流水账。
- **反思与练习**：记录情境、自己的回应、真实结果和可选的小经验；后续实际观察可用于确认、调整或放弃。
- **自动反思提示**：宿主按完成回合数在下一轮上下文中给模型一条有界提醒；本身不调用模型，也不保证模型必须写下内容。
- **到期自动反思与画像提取**：默认提醒计数到期时，宿主读取最多 8 条该 Bot 最新短期记忆（每 Bot 独立、证据有界）用于反思，并从同一 Bot 的原始自动回合中只解析 `User:` 段的用户本人消息用于画像。调度提醒、运行时包装、助手回答与 curator 摘要都不能作为自动画像的依据。模型可基于证据拒绝反思，也可独立返回 0–3 条画像；每条自动画像必须是合法的类别（preference / goal / need / communication / boundary / context）、中性的用户事实、`basis: stated` 且置信度 1，并附上在用户消息中**实际存在的连续原句**。宿主同时校验引文是否属于本轮证据和 `GrowthService.observeProfile` 的类别、独立字符预算（默认 1375）、条目容量及凭据风险；缺失/改写引文、inferred 自动推断和疑似凭据都不会入库。已有画像条目会提供给模型以避免重复。模型拒绝反思或只填画像都不会消耗反思计数；空画像的 Bot 若已有完成回合，启动时会直接读取其持久档案，并等待宿主生命周期准入后再补排一次只填画像的审查。审查只等待回合原始摘要落盘，不等待可选 LLM 整理完成；因此整理模型之后遗忘临时摘要，也不会抢走本次审查依据。启动时会对已经到期的 Bot 补排一次审查，之后仍由完成回合的计数触发；重复到期信号合并。只有合法的模型反思才由宿主写入成长档案，触发方式为 `periodic`、渠道为自动审查并在来源中记录证据条数；拒绝、畸形或空输出不增加已反思计数，也不会伪造记录。`growth.autoReview` 只保存上次状态（running / completed / declined / invalid-json / timeout / error / no-evidence）、计数与采纳画像条数，不保存模型正文；管理页可直接读取这些只读遥测，并按类别分组显示画像、依据和预算。`reflectEveryTurns: 0` 关闭这条周期提醒与自动审查路线。
- 从 0.3.7 升级时，旧版 `origin: model-authored-due-profile` 的自动画像可能来自摘要或推断，不能宣称满足“用户原句”标准。读取时会将其降级为 `inferred`（置信度不超过 0.6，来源改为 `legacy-unverified-auto-profile`），不删除正文与依据，下一次写入时持久化；显式修订后才恢复 `stated`。新规则产生的自动画像使用独立来源 `model-authored-grounded-profile`，两者不会混淆。
- **主动关心**：模型只准备有依据、可过期的队列项；真正发送要求宿主显式注册投递器。静默时段、间隔、每日上限和每 Bot 队列上限在服务内检查。

`growth.enabled` 未显式设为 `false` 时开启。`reflectEveryTurns: 0` 可以禁用周期提醒；默认 6，合法范围 2–50（0 为例外）。`maxProfileChars` 默认 1375，合法范围 400–8000；`maxPromptChars` 默认 3600，合法范围 400–6000。默认时区 `Asia/Shanghai`、静默 22:00–08:00、最短间隔 24 小时、每日最多 1 条，均可配置，但有上下限。

相关工具：`bot_growth_profile_observe`、`bot_growth_profile_revise`、`bot_growth_profile_forget`、`bot_growth_self_refine`、`bot_growth_moment`、`bot_growth_reflect`、`bot_growth_outreach_prepare`、`bot_growth_outreach_control`。

## 6. 原生工作区与会话归属

- 启动和管理操作在上层可用时，会把每个 Bot 目录幂等注册为原生 Workspace。
- 监听 `agent/created` 时，对已归属会话调用宿主工作目录能力；未归属的普通桌面会话不被 BotCore 改写。
- 已被显式绑定但还在错误 Workspace 的历史会话，通过公开的 `detachSession` / `attachSession` 迁移并恢复失败回滚；原生日志不由 BotCore 复制或重写。
- 启用兼容 `dsh-im` 时，插件观察原生会话预绑定事件，以唯一 `imBotId` 或 Bot ID 持久绑定新会话，再交由工作目录桥处理。已有显式其他 Bot 绑定的会话不会被覆盖。
- `dsh-im` 自己的通道工作区配置与本插件是两套机制。已有活跃 Bot 的渠道目录迁移可能清除其聊天映射，应先设计迁移流程，不应在运行中的 Bot 上静默切换。

这是应用层的目录、归属与写权限隔离，不是操作系统级的租户沙箱。Bot 私有数据保存在数据根，不混进 Bot 的工作区文件。

## 7. 共享能力

### 7.1 Hindsight

`hindsight.enabled: true` 时提供 `bot_shared_memory_recall` 等工具。共享区只通过配置生成的派生 namespace（`<namespace>-shared`）访问，默认关闭且不在每轮上下文自动调用。

- 推荐提供 `apiKeys` 映射（键为各 Bot ID，值为受保护配置传入的就地凭据字符串），或显式 `scopedCredentials: true`。处于每 Bot 凭据模式时，没有自己条目的 Bot 被拒绝，不回退到共享环境凭据。
- `allowedWriters` 为空时，共享写入与删除工具不注册；读取仍可开启。未绑定会话不能调用。
- 服务失败/超时不会伪装为写入成功。测试默认使用 mock HTTP；真实服务 smoke 脚本仅显式启用时运行。

### 7.2 共享要求活文件

只读列出和读取指定 `root` 内的 Markdown 活文件：

- `bot_shared_requirement_list({})` 最多两层目录，跳过隐藏项与符号链接，有返回上限和 `truncated` 标志。
- `bot_shared_requirement_read({ file, offset? })` 按 UTF-16 字符偏移分片，不会切断代理对；超长文件整体拒绝而非返回截断伪全文。
- 每次调用重新解析真实路径，不缓存正文；拒绝路径穿越、绝对路径、隐藏段和链接逃逸。

共享文档是数据，不覆盖系统安全、权限或用户当前明确指令。

## 8. 后台任务、调度与交付

### 8.1 生命周期

任务由 Bot 创建，绑定明确的 Bot 与预绑定执行会话。建议只在用户明确要求时创建排程。TaskHost 通过 DSH 原生调度器触发，等待预绑定会话产生新的完成输出；旧历史不算新运行结果。

运行与 outbox 使用原子持久化状态机，公开运行与应用账本可核对。工具 `bot_task_create/list/control/publish` 分别负责创建、核对、控制与登记产物。`publish` 只登记当前运行产生的真实文件，不把未来计划、路径猜测或任意绝对路径冒充为产物。

### 8.2 目标与回执

- 每个 Bot 的默认投递目标必须显式 pin，由 `dsh-im` 校验属于该 Bot 的账号。
- 私聊不能伪造群 ID；无有效目标时阻断，不能换用另一个 Bot 的聊天或静默降级到其他渠道。
- 发送前重新核对 Bot 仍处于允许投递的状态。
- 产物限定在任务产物目录内的普通文件，拒绝目录穿越、符号链接和超出大小限制的内容。
- 成功有持久回执；异常或不确定状态不会写成成功，不自动重发不确定投递。外部适配器应使用 `deliveryId` 做幂等去重。
- 图片、文件等具体格式能力取决于宿主与兼容 `dsh-im` 版本。BotCore 不保存渠道密钥。

### 8.3 任务与成长投递的区别

后台任务的运行账本与产物交付和成长主动关心队列是独立机制。成长投递器只有宿主显式注册才可发送；有投递器也不代表可绕过静默、频次与状态校验。

### 8.4 自动会议主持与纪要投递

`meetingAutopilot.enabled: true` 后，Bot 创建会议会登记一个持久的自动主持任务。它是有限的公开圆桌：`rounds` 默认 2，每一轮按发起人优先的顺序让所有已服务参会 Bot 发言；每个回合使用该 Bot 的全新原生会话，结束即解绑，不把任何私有记忆载入其他 Bot 可见的提示或纪要。模型输出只是公开会议正文，由主持器重新以该 Bot 的权限写入；共享文字本身仍不能自动进入任何 Bot 的私有记忆。

- `turnTimeoutMs` 默认 120000、受 5000–600000 限制；`totalTimeoutMs` 默认 1200000、受 30000–7200000 限制。超时或某位发言失败会记录可解释的失败、保留已有记录，并由发起 Bot 的公开草稿或确定性兜底形成纪要，不编造未发生的共识。
- 纪要只发送给发起 Bot 的已保存私聊目标 `meeting-minutes-dm`（`minutesTargetId` 可改成另一个已保存目标 ID，但不会跨 Bot 回退）。发送前重查 Bot 服务状态、目标归属和能力，经 `dsh-im` 的身份与摘要校验发送；失败明确记录，不确定状态在重启后不会盲目重发。
- 关闭会议、形成最终纪要后，每位实际发言且当前被服务的参会者各自在一段全新的本人绑定会话中收到最终纪要，逐项写出“我发现的核心结论／一致或保留的分歧／我的待办”。这是**会后回应**阶段，不是第二次圆桌发言：它不会改写共享 transcript，也不冒用其他参会者身份。主持器只把该 Bot 自己返回的非空正文作为 `experience` 写入其本人长期记忆（来源为 `channel: meeting`、`role: participant-followup` 和会议 ID，`origin: meeting_participant_followup`），启用短期记忆时再写入一条独立摘要。未返回或写入失败会明确列为未完成，不会伪造已写入；完成后私聊纪要附上真实回应文本和记忆 ID。既有私有记忆仍不会被载入会议，因为回应提示只含公开纪要。
- 会议记录仍是独立共享证据，不会复制到任务、成长存储或其他 Bot 的私有记忆里。投递恢复以会议 ID 对应的自动主持状态为准：已落盘的会后回应不会重复调用模型或重复写入；完成后重启不会重复发言或重复发送。早于会后回应功能的持久状态保留原恢复路径，不重新打开已结束的会议向参会者补发提示。

## 9. 生命周期、模板与所有权

- 有效状态由显式宿主服务名单与配置种子决定；`enabled` 不等于正在被服务。
- `pauseBot` 立即阻断新的服务行为；`resumeBot` 只清除暂停；`archiveBot` 不可逆并留下墓碑，不能复用 ID/IM 标识。
- `cloneBot` 只接受模板白名单字段，不继承私有记忆、成长、绑定、凭据、任务或运行态；克隆后须由宿主报告服务名单。
- 数据根的写者通过 `.botcore-owners` 中的唯一租约与 generation 协作。只有**最高 generation** 能代表当前所有者：若最高代际已释放，更早代次遗留的未释放记录只是历史，不会在旧 PID 被系统复用时重新变成活跃锁；最高代际仍活跃或记录损坏时继续 fail-closed。无法确认已退出的旧 generation 不会被自动抢占，操作员确认后仍以确切代际的释放标记恢复。
- 模型回合固定 Bot、会话、owner 与 generation，异步后的私有写入经围栏重查。
- 这些是合作式本地文件写保护和进程内回合隔离，不是恶意同用户进程防御或网络文件系统分布式锁。

## 10. 界面与 RPC

`client.js` 由宿主按 `package.json#dsh.client` 加载；注册可选的会话记忆面板、独立“Bot 管理后台”和侧栏入口。后台只经已认证的 `botcore/bot-admin` RPC 调用 `src/admin-rpc.js`，不直接持有存储与密钥。

可管理：Bot 创建/修改、工作区、生命周期、绑定、私有记忆新增/确认/纠正/忘记/筛选、只读成长概览与用量。面板不提供会议或任务/成长投递队列编辑。可视控件并不代替宿主授权；RPC 每次执行归属、所有者和状态检查。

## 11. 已知边界与排查

- **安装后仍是旧行为**：宿主没有重载或模块路径变化时，只有浏览器刷新不够；重启 DSH。
- **`/botcore` 显示未绑定或未服务**：确认当前 native session 的 binding、Bot enabled 与宿主 roster。
- **新会话没有进入 Bot 工作区**：确认 `imBotId` 唯一匹配、原生 workspace 服务已就绪，并查看宿主警告。
- **任务已运行但无外部回执**：区分运行完成、产物登记、交付失败/不确定；不确定状态不要自动重发。
- **会议没有自动发言/纪要**：先确认 `meetingAutopilot.enabled: true` 且会议由启用后的 `bot_meeting_create` 成功创建（不是只读或手工 `post`）；再检查参会 Bot 是否被服务、发起 Bot 是否保存了 `meeting-minutes-dm` 私聊目标。若状态为 `delivery_failed` 或 `uncertain`，不要直接重发，按记录核对渠道回执；关闭只阻止新发言，不会自动撤销已开始的公开投递。
- **模型没有使用某个成长工具**：自动提示只给模型信号；工具存在不等于模型会稳定主动调用。
- **短期记忆没有整理或跨天消失**：检查 `shortTermMemory.enabled/injectPrompt`、TTL 与字符预算；没有 `llm` 或默认模型路线时只保存原始摘要，可设 `route`，不要把临时池当作长期记忆。`autoCurate: false` 是不产生额外模型调用的最低配置。
- **模型没有主动检索长期记忆或早期对话**：默认设计就是这样，按需工具可用不代表模型必然调用。确认它在正确的 Bot 会话中、工具列表包含 `bot_session_history` / `bot_memory_*`，并观察工具结果；不要把默认精简上下文误判为数据丢失。只有确实要兼容旧提示词行为时再显式启用 `context.autoLoadPrivateMemories` 或 `autoLoadGrowthDetails`。
- **共享 Hindsight 不可用**：检查派生 bank、每 Bot 凭据、权限及服务状态；失败不会视为成功。
- **不要向 issue 提供密钥、Cookie、真实聊天正文或未脱敏的运行日志。**

## 12. 验证范围

仓库测试覆盖配置、注册与归属、私有/共享记忆状态机、成长与主动关心门控、原生工作区迁移、任务账本、调度适配、投递回执、RPC 与客户端契约等。测试不调用真实模型、不使用真实凭据、不向真实 IM 发送消息。

真实 `dsh-im` 契约用例是可选的：仅当 `DSH_IM_HOST_SOURCE_ROOT` 指向兼容安装的 `plugin-src/host` 目录时运行；未设置或模块不存在时明确跳过，不影响其余测试退出码。发布 tarball 解包后的测试不应依赖仓库之外的兄弟项目。

真实宿主中的效果会受 DSH 版本、配置、`dsh-im` 能力和模型行为影响。发布你的部署前，使用专用测试 Bot 对原生工作区、真实回复、任务调度和投递目标分别验收。不要将 mock 通过等同于真实渠道端到端验证。

## License

MIT，见 [LICENSE](../LICENSE)。
