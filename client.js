/*
 * Optional Web client for dsh-bot-core.
 *
 * This is intentionally a plain ESM bundle loaded through DSH's official
 * __ModuleLoader__. It consumes React from the host and calls the already
 * registered /botcore human command through the official session command RPC.
 * It owns no files, credentials, routes, DOM roots, or Bot storage handles.
 */
(function () {
  'use strict';

  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined;
  if (!loader || typeof loader.load !== 'function') return;

  loader.load({
    id: 'dsh-bot-core',
    factory: function factory(require) {
      const React = require('react');
      const { useState, useEffect, useRef } = React;
      const h = React.createElement;
      const NS = 'dsh-bot-core.client';
      const SLOT = 'conversation.session.panel.section';

      const MESSAGES = {
        zh: {
          'section.label': 'Bot 私有记忆',
          'panel.aria': '当前对话所绑定 Bot 的私有记忆',
          'panel.title': 'Bot 私有记忆',
          'panel.brand': 'BotCore',
          'panel.scope': '仅显示当前对话所绑定 Bot 的私有记忆。',
          'refresh': '刷新',
          'refreshing': '正在刷新…',
          'loading': '正在读取此 Bot 的记忆…',
          'bot.active': '启用中',
          'bot.paused': '已暂停',
          'bot.configured': '已设定（未提供服务）',
          'bot.archived': '已归档',
          'readonly.notice': '此 Bot 目前未获准入。以下状态与私有记忆仅供只读查看；模型工具、提示词注入和记忆修改仍停用。',
          'count.active': '生效',
          'count.candidate': '候选',
          'count.superseded': '已被取代',
          'count.forgotten': '已忘记',
          'status.details': '查看状态详情',
          'tabs.label': 'Bot 记忆视图',
          'tabs.memories': '记忆',
          'tabs.search': '搜索',
          'tabs.add': '新增',
          'filters.label': '按状态筛选',
          'filter.active': '生效中',
          'filter.candidate': '候选',
          'filter.all': '全部',
          'list.loading': '正在加载记忆…',
          'list.empty': '这个视图中没有符合条件的私有记忆。',
          'list.error': '无法读取这个 Bot 的私有记忆。',
          'kind.fact': '事实',
          'kind.preference': '偏好',
          'kind.commitment': '承诺',
          'kind.experience': '经验',
          'status.active': '生效中',
          'status.candidate': '候选',
          'status.superseded': '已被取代',
          'status.forgotten': '已忘记',
          'origin.user_explicit': '你明确保存',
          'origin.assistant_inferred': '助手建议',
          'actions.confirm': '确认候选',
          'actions.confirming': '正在确认…',
          'actions.correct': '更正',
          'actions.forget': '忘记',
          'actions.save': '保存更正',
          'actions.saving': '正在保存…',
          'actions.cancel': '取消',
          'actions.confirmForget': '确认忘记',
          'actions.forgetting': '正在忘记…',
          'actions.working': '正在处理…',
          'actions.correctLabel': '更正后的记忆内容',
          'actions.correctNote': '保存后新内容生效，旧版本会保留为已被取代的审计记录。',
          'actions.forgetLabel': '忘记原因（必填）',
          'actions.forgetNote': '忘记后此 Bot 不会再召回该记忆，但审计记录仍会保留。',
          'placeholder.correction': '输入更正后的内容',
          'placeholder.forgetReason': '说明为什么不再需要这条记忆',
          'search.label': '搜索仅限此 Bot 的生效中私有记忆',
          'placeholder.search': '输入关键词…',
          'search.submit': '搜索',
          'search.searching': '正在搜索…',
          'search.hint': '搜索只在此 Bot 的生效中私有记忆里进行，不会查询其他 Bot 或共享会议。',
          'search.results': '搜索结果',
          'search.empty': '没有找到匹配的生效中私有记忆。',
          'add.kindLabel': '记忆类型',
          'add.textLabel': '记忆内容',
          'placeholder.addText': '写下希望这个 Bot 长期记住的明确事实…',
          'add.submit': '保存到此 Bot',
          'add.saving': '正在保存…',
          'add.note': '保存后立即生效，仅属于当前对话所绑定的 Bot。',
          'error.title': '无法读取此 Bot 的记忆',
          'error.unknown': '操作失败，未返回错误详情。',
          'blocked.title': '此 Bot 已暂停',
          'retry': '重试',

          'admin.sidebar': 'Bot 管理后台',
          'admin.sidebar.aria': '打开 Bot 管理后台',
          'admin.title': 'Bot 管理后台',
          'admin.eyebrow': 'BOTCORE · 控制台',
          'admin.subtitle': '集中管理 Bot 的身份、运行状态、会话归属与私有记忆。',
          'admin.scope': '这是独立的 Bot 管理页面，不属于某一条对话。状态改动会立即写入宿主生命周期注册表并同步到模型准入；绑定改写当前进程内的会话归属。',
          'admin.tabs.label': 'Bot 管理分区',
          'admin.tab.overview': '概览',
          'admin.tab.sessions': '会话与交付',
          'admin.tab.memory': '私有记忆',
          'admin.tab.growth': '成长',
          'admin.tab.create': '新建 Bot',
          'admin.tab.guide': '使用说明',
          'admin.new': '新建 Bot',
          'admin.empty.title': '还没有 Bot',
          'admin.empty.body': '创建第一个 Bot 后，可以在这里管理它的身份、运行状态、会话归属与私有记忆。',
          'admin.empty.cta': '创建第一个 Bot',
          'admin.empty.select': '从左侧选择一个 Bot 开始管理，或新建一个 Bot。',
          'admin.selection.current': '当前 Bot',
          'admin.bind.current': '当前 Bot 的会话绑定',
          'admin.bind.noneForBot': '这个 Bot 还没有绑定会话。',
          'admin.bind.other': '其他 Bot 的绑定（切换左侧 Bot 管理）',
          'admin.bind.focusHint': '只列出当前 Bot 的会话；长会话 ID 单行显示，悬停可查看完整值。',
          'admin.loading': '正在读取 Bot 注册表…',
          'admin.refreshing': '正在刷新…',
          'admin.error.title': '无法加载 Bot 注册表',
          'admin.error.unknown': '操作失败，未返回错误详情。',
          'admin.error.malformed': '宿主返回了无法识别的 Bot 注册表快照。',
          'admin.error.unreachable': '无法连接到宿主的 Bot 管理通道，请检查服务状态后重试。',
          'admin.error.rejected': '请求被拒绝：',
          'admin.error.registry': 'Bot 注册表更新失败：',
          'admin.error.exists': '这个 Bot ID 已存在（包括已归档的 Bot），不能再次使用。',
          'admin.error.imConflict': '这个 IM 标识（imBotId）已经属于另一个 Bot，请换一个。',
          'admin.error.workspaceConflict': '这个工作区与另一个 Bot 的工作区相同或互相包含（不能嵌套或共用目录），请换一个独立的路径。',
          'admin.error.notFound': '注册表中找不到这个 Bot，请刷新列表。',
          'admin.error.archived': '这个 Bot 已归档，不能再修改、暂停或恢复。',
          'admin.error.paused': '这个 Bot 当前已暂停。',
          'admin.error.notServed': '这个 Bot 已配置但未由宿主提供服务。',
          'admin.refreshed': '已刷新 Bot 注册表。',
          'admin.unavailable': '宿主未提供 Bot 管理通道（需要 DSH Connection 服务）。Bot 本身仍可正常工作。',
          'admin.revision': '注册表版本',
          'admin.count': 'Bot 总数',
          'admin.bindingsCount': '会话绑定',
          'admin.list.title': 'Bot 列表',
          'admin.list.empty': '还没有 Bot。创建一个后，它会出现在这里。',
          'admin.kind.config': '配置 Bot',
          'admin.kind.template': '自建 Bot',
          'admin.status.served': '服务中',
          'admin.status.configured': '已配置未服务',
          'admin.status.paused': '已暂停',
          'admin.status.archived': '已归档',
          'admin.edit.title': '修改当前 Bot',
          'admin.edit.open': '编辑资料',
          'admin.edit.close': '收起',
          'admin.edit.collapsedHint': '名称、IM 标识、工作区与职责说明可在此修改；Bot ID 创建后不可更改。',
          'admin.edit.hint': '选择左侧的 Bot 查看并修改它的名称、IM 标识、工作区与职责说明。Bot ID 创建后不可更改。',
          'admin.edit.idLabel': 'Bot ID（不可改）',
          'admin.edit.displayName': '显示名称',
          'admin.edit.imBotId': 'IM 标识（imBotId）',
          'admin.workspace.label': '工作区',
          'admin.edit.workspace': '工作区（独立目录）',
          'admin.edit.charter': '职责说明（charter）',
          'admin.edit.placeholderDisplayName': '例如：研究助手',
          'admin.edit.placeholderIm': '留空表示不修改；每个 Bot 必须唯一且不能与其他 Bot 冲突',
      'admin.edit.placeholderWorkspace': '例如 D:\\bots\\writer-bot（绝对路径；留空表示保持默认/当前工作区）',
          'admin.edit.placeholderCharter': '描述这个 Bot 的角色、边界与回答风格…',
          'admin.edit.save': '保存修改',
          'admin.edit.saving': '正在保存…',
          'admin.edit.saved': '已保存 Bot 的公开定义与工作区设置。',
          'admin.edit.unchanged': '没有变更需要保存。',
          'admin.edit.archived': '已归档的 Bot 是只读记录：不能编辑、暂停或恢复，但可查看它的信息。',
          'admin.edit.missing': '请先在左侧选择一个 Bot。',
          'admin.edit.requiredName': '显示名称不能为空。',
          'admin.edit.requiredWorkspace': '工作区不能为空：请填写一个绝对路径，或保留默认工作区。',
          'admin.edit.workspaceHint': '工作区是 Bot 在原生会话中的工作目录。留空保存表示沿用默认工作区；修改后对该 Bot 新开始的会话生效，已有会话保持当前目录。',
          'admin.control.title': '运行控制',
          'admin.control.reasonLabel': '原因（可选）',
          'admin.control.placeholderReason': '例如：暂时下线检查；归档原因会记录为墓碑',
          'admin.control.pause': '暂停',
          'admin.control.pausing': '正在暂停…',
          'admin.control.resume': '恢复',
          'admin.control.resuming': '正在恢复…',
          'admin.control.archive': '归档',
          'admin.control.archiving': '正在归档…',
          'admin.control.archiveConfirm': '确认归档',
          'admin.control.paused': '已暂停此 Bot。模型准入立即停用。',
          'admin.control.resumed': '已恢复此 Bot。',
          'admin.control.archived': '已归档此 Bot。归档身份以后不能再被复用。',
          'admin.control.archiveWarning': '归档是永久的：Bot ID 和 IM 标识不能再次使用，已归档 Bot 不能编辑或恢复。',
          'admin.control.startNote': '新创建的 Bot 由本宿主直接提供服务；暂停或归档始终优先于服务状态。',
          'admin.create.title': '创建新 Bot',
          'admin.create.hint': '填写的字段就是新 Bot 的全部公开定义；它不会继承任何已有 Bot 的记忆、成长或会话绑定。',
          'admin.create.id': 'Bot ID',
          'admin.create.placeholderId': '小写字母、数字、- 或 _，例如 writer-bot',
          'admin.create.idNote': '只能使用 ASCII 字母、数字、点、连字符和下划线，最长 64 个字符，且必须以字母或数字开头。',
          'admin.create.displayName': '显示名称',
          'admin.create.placeholderDisplayName': '例如：写作助手',
          'admin.create.imBotId': 'IM 标识（可选）',
          'admin.create.placeholderIm': '留空则与 Bot ID 相同',
          'admin.create.workspace': '工作区（可选）',
          'admin.create.placeholderWorkspace': '留空则使用默认工作区：Bots 根目录下以 Bot ID 命名的独立目录',
      'admin.create.workspaceNote': '填写绝对路径可为这个 Bot 指定独立工作区；它必须与其他 Bot 的工作区不同且互不嵌套。留空时使用默认目录（位于 DSH_HOME 的 bots/<Bot ID>，可配置 botsRoot）。',
          'admin.create.charter': '职责说明（可选）',
          'admin.create.placeholderCharter': '这个 Bot 的角色、边界与工作方式…',
          'admin.create.submit': '创建 Bot',
          'admin.create.creating': '正在创建…',
          'admin.create.created': '已创建 Bot，并已加入宿主服务名单。',
          'admin.create.invalidId': 'Bot ID 不合法：必须以字母或数字开头，只能包含 ASCII 字母、数字、点、连字符和下划线，最长 64 个字符。',
          'admin.create.required': 'Bot ID 与显示名称不能为空。',
          'admin.bind.title': '会话绑定',
          'admin.bind.hint': '把原生会话归属到指定 Bot，优先于 IM 会话描述，且仅在当前宿主进程内生效。',
          'admin.bind.session': '原生会话 ID',
          'admin.bind.placeholderSession': '粘贴会话 ID，例如 session-…',
          'admin.bind.bot': '所属 Bot',
          'admin.bind.submit': '绑定会话',
          'admin.bind.binding': '正在绑定…',
          'admin.bind.unbind': '解绑',
          'admin.bind.unbinding': '正在解绑…',
          'admin.bind.unbound': '尚未绑定任何原生会话。',
          'admin.bind.bound': '已把会话绑定到此 Bot。',
          'admin.bind.bindingRemoved': '已解除该会话的绑定。',
          'admin.bind.invalid': '会话 ID 与目标 Bot 都必须填写。',
          'admin.bind.none': '没有可绑定的 Bot。',
          'admin.bind.empty': '还没有任何会话绑定。',
          'admin.delivery.title': '定时任务交付目标',
          'admin.delivery.hint': '为当前 Bot 明确指定 dsh-im 已保存群聊或私聊目标。定时任务只使用这里保存的 pin；未指定时会阻止默认交付，不会从最近聊天或其他 Bot 推断。',
          'admin.delivery.label': '已保存目标 ID',
          'admin.delivery.placeholder': '粘贴 dsh-im 中该 Bot 对应的已保存目标 ID',
          'admin.delivery.save': '保存交付目标',
          'admin.delivery.saving': '正在保存…',
          'admin.delivery.saved': '已保存此 Bot 的默认交付目标。',
          'admin.delivery.clear': '清除目标',
          'admin.delivery.clearing': '正在清除…',
          'admin.delivery.cleared': '已清除默认交付目标；需要默认交付的定时任务将不会发送。',
          'admin.delivery.required': '请填写已保存目标 ID。',
          'admin.delivery.current': '当前 pin',
          'admin.delivery.none': '尚未指定。需要默认交付的定时任务会被阻止。',
          'admin.delivery.select': '请先在上方选择一个 Bot。',
          'admin.delivery.unavailable': '当前宿主未提供交付目标存储；请确认 BotCore 服务已启动并刷新。',
          'admin.delivery.archived': '已归档的 Bot 不能再设置交付目标。',
          'admin.plugins.title': '其他插件管理',
          'admin.plugins.hint': '通道、IM 账号与消息投递等设置仍由对应插件自己的页面管理；这里只管理本插件的 Bot 定义、生命周期与会话归属。',
          'admin.plugins.open': '打开 IM 机器人',
          'admin.plugins.unavailable': '当前宿主没有注册 IM 机器人页面。',
          'admin.usage.title': '如何使用这个 Bot',
          'admin.usage.hint': '创建或修改后，Bot 定义立即生效。要让一个原生会话以这个 Bot 的身份工作，在「会话绑定」里填入会话 ID 并选择它；绑定只影响当前宿主进程。',
          'admin.usage.step1': '创建或修改 Bot：填写显示名称、IM 标识与职责说明，Bot ID 创建后不可改。',
          'admin.usage.step2': '绑定会话：在「会话与交付」页填入原生会话 ID 并选择 Bot；IM 渠道与账号仍由对应的 IM 插件页面管理。',
          'admin.usage.step3': '在绑定会话里使用 /botcore status、/botcore memories、/botcore remember 等命令；也可以在本页直接查看、新增、更正、确认和忘记这个 Bot 的私有记忆。',
          'admin.usage.step4': '暂停会立即停止模型准入，可随时恢复；归档是永久操作，归档后只读，Bot ID 与 IM 标识不可复用。',
          'admin.memory.title': '私有记忆',
          'admin.memory.hint': '查看并维护这个 Bot 的私有记忆。新增、更正、确认候选与遗忘都会立即写入它的私有记忆文件；归档 Bot 只读。',
          'admin.memory.filter': '筛选状态',
          'admin.memory.status.all': '全部',
          'admin.memory.status.active': '生效中',
          'admin.memory.status.candidate': '候选',
          'admin.memory.status.superseded': '已被替代',
          'admin.memory.status.forgotten': '已遗忘',
          'admin.memory.error': '无法读取私有记忆：',
          'admin.memory.empty': '这个 Bot 还没有符合条件的私有记忆。',
          'admin.memory.select': '先在 Bot 列表中选择一个 Bot，再管理它的私有记忆。',
          'admin.memory.archived': '已归档的 Bot 是只读记录，不能修改私有记忆。',
          'admin.memory.add.title': '新增私有记忆',
          'admin.memory.add.kind': '类型',
          'admin.memory.add.text': '内容',
          'admin.memory.add.placeholder': '例如：用户偏好简短、直接的回答。',
          'admin.memory.add.submit': '保存记忆',
          'admin.memory.add.saving': '正在保存…',
          'admin.memory.add.saved': '已写入这个 Bot 的私有记忆。',
          'admin.memory.add.required': '记忆内容不能为空。',
          'admin.memory.corrected': '已更正这条私有记忆，旧记录标记为已被替代。',
          'admin.memory.forgotten': '已遗忘这条私有记忆，保留审计记录。',
          'admin.memory.confirmed': '已确认候选记忆，它现在会参与提示词注入。',
          'admin.growth.title': '成长档案概览',
          'admin.growth.hint': '只读概览：当前 Bot 对用户的理解、自己的成长、共同经历、反思与主动跟进。',
          'admin.growth.loading': '正在读取成长档案…',
          'admin.growth.error': '无法读取成长档案：',
          'admin.growth.profiles': '用户画像',
          'admin.growth.profile.preference': '偏好',
          'admin.growth.profile.goal': '目标',
          'admin.growth.profile.need': '需要',
          'admin.growth.profile.communication': '沟通方式',
          'admin.growth.profile.boundary': '边界',
          'admin.growth.profile.context': '背景与情境',
          'admin.growth.profile.stated': '用户明确表达',
          'admin.growth.profile.inferred': '推断待验证',
          'admin.growth.profile.evidence': '依据',
          'admin.growth.profile.budget': '画像已用',
          'admin.growth.profile.chars': '字',
          'admin.growth.profile.items': '条画像',
          'admin.growth.profile.empty': '暂无可验证用户画像；只有用户明确说过的长期偏好、目标或边界会进入这里。',
          'admin.growth.persona': '自我风格',
          'admin.growth.moments': '共同经历',
          'admin.growth.reflections': '反思与练习',
          'admin.growth.review.turns': '个已计数回合',
          'admin.growth.review.reflections': '次反思记录',
          'admin.growth.review.since': '距上次反思',
          'admin.growth.autoReflection': '自动开始反思',
          'admin.growth.autoReflection.on': '已开启',
          'admin.growth.autoReflection.off': '已关闭',
          'admin.growth.autoReflection.everyPrefix': '每隔',
          'admin.growth.autoReflection.everySuffix': '个已完成回合提示一次成长回顾',
          'admin.growth.autoReview': '最近自动回顾',
          'admin.growth.autoReview.none': '尚无自动回顾遥测记录',
          'admin.growth.autoReview.running': '正在自动回顾…',
          'admin.growth.autoReview.completed': '已完成',
          'admin.growth.autoReview.declined': '模型判断暂无可记录内容',
          'admin.growth.autoReview.invalid-json': '模型返回格式无效，将稍后重试',
          'admin.growth.autoReview.timeout': '模型调用超时，将稍后重试',
          'admin.growth.autoReview.error': '模型调用失败，将稍后重试',
          'admin.growth.autoReview.no-evidence': '暂无可用短期证据',
          'admin.growth.autoReview.reviews': '次自动回顾',
          'admin.growth.autoReview.profileReviews': '次画像审查',
          'admin.growth.autoReview.profileItems': '条画像采纳',
          'admin.growth.learning': '试探中的做法',
          'admin.growth.confirmed': '已认可的做法',
          'admin.growth.open': '仅记录，尚未形成经验',
          'admin.growth.situation': '当时',
          'admin.growth.response': '这个 Bot 的做法',
          'admin.growth.outcome': '后来的观察',
          'admin.growth.tentativeNote': '试探性理解',
          'admin.growth.outreach': '主动跟进',
          'admin.growth.empty': '暂无可验证记录；Bot 尚未在真实对话中记录这一项。',
          'admin.growth.muted': '主动跟进已暂停',
          'admin.growth.refresh': '刷新成长档案',
          'admin.footnote': '所有管理调用都经过宿主带认证的 /api/botcore/bot-admin 通道；页面不持有文件路径、密钥或存储句柄。',
        },
        en: {
          'section.label': 'Bot private memory',
          'panel.aria': 'Private memory of the Bot bound to this conversation',
          'panel.title': 'Bot private memory',
          'panel.brand': 'BotCore',
          'panel.scope': 'Only private memories of the Bot bound to this conversation are shown.',
          'refresh': 'Refresh',
          'refreshing': 'Refreshing…',
          'loading': 'Reading this Bot’s memory…',
          'bot.active': 'Active',
          'bot.paused': 'Paused',
          'bot.configured': 'Configured (not served)',
          'bot.archived': 'Archived',
          'readonly.notice': 'This Bot is not admitted to service. Its status and private memories are shown read-only; model tools, prompt injection and memory changes remain disabled.',
          'count.active': 'active',
          'count.candidate': 'candidates',
          'count.superseded': 'superseded',
          'count.forgotten': 'forgotten',
          'status.details': 'Show status details',
          'tabs.label': 'Bot memory views',
          'tabs.memories': 'Memories',
          'tabs.search': 'Search',
          'tabs.add': 'Add',
          'filters.label': 'Filter by status',
          'filter.active': 'Active',
          'filter.candidate': 'Candidates',
          'filter.all': 'All',
          'list.loading': 'Loading memories…',
          'list.empty': 'No private memories match this view.',
          'list.error': 'Could not read this Bot’s private memories.',
          'kind.fact': 'Fact',
          'kind.preference': 'Preference',
          'kind.commitment': 'Commitment',
          'kind.experience': 'Experience',
          'status.active': 'Active',
          'status.candidate': 'Candidate',
          'status.superseded': 'Superseded',
          'status.forgotten': 'Forgotten',
          'origin.user_explicit': 'Saved by you',
          'origin.assistant_inferred': 'Suggested by assistant',
          'actions.confirm': 'Confirm candidate',
          'actions.confirming': 'Confirming…',
          'actions.correct': 'Edit',
          'actions.forget': 'Forget',
          'actions.save': 'Save correction',
          'actions.saving': 'Saving…',
          'actions.cancel': 'Cancel',
          'actions.confirmForget': 'Confirm forget',
          'actions.forgetting': 'Forgetting…',
          'actions.working': 'Working…',
          'actions.correctLabel': 'Corrected memory text',
          'actions.correctNote': 'The correction becomes active; the old version remains as a superseded audit record.',
          'actions.forgetLabel': 'Reason for forgetting (required)',
          'actions.forgetNote': 'This Bot will stop recalling the memory. The audit record is retained.',
          'placeholder.correction': 'Enter the corrected text',
          'placeholder.forgetReason': 'Explain why this memory is no longer needed',
          'search.label': 'Search only this Bot’s active private memories',
          'placeholder.search': 'Enter a keyword…',
          'search.submit': 'Search',
          'search.searching': 'Searching…',
          'search.hint': 'Search is limited to this Bot’s active private memories. It does not query other Bots or shared meetings.',
          'search.results': 'Search results',
          'search.empty': 'No matching active private memories.',
          'add.kindLabel': 'Memory type',
          'add.textLabel': 'Memory text',
          'placeholder.addText': 'Write an explicit fact this Bot should remember long-term…',
          'add.submit': 'Save to this Bot',
          'add.saving': 'Saving…',
          'add.note': 'Saved immediately and visible only to the Bot bound to this conversation.',
          'error.title': 'Could not read this Bot’s memory',
          'error.unknown': 'The operation failed without an error detail.',
          'blocked.title': 'This Bot is paused',
          'retry': 'Retry',

          'admin.sidebar': 'Bot admin',
          'admin.sidebar.aria': 'Open the Bot admin panel',
          'admin.title': 'Bot admin',
          'admin.eyebrow': 'BOTCORE · CONTROL CENTER',
          'admin.subtitle': 'Manage Bot identities, runtime state, session ownership and private memory in one place.',
          'admin.scope': 'This is a standalone Bot management page, not part of any conversation. Status changes are written immediately to the host lifecycle registry and the model admission gate; binding rewrites session attribution inside the current host process.',
          'admin.tabs.label': 'Bot admin sections',
          'admin.tab.overview': 'Overview',
          'admin.tab.sessions': 'Sessions & delivery',
          'admin.tab.memory': 'Memory',
          'admin.tab.growth': 'Growth',
          'admin.tab.create': 'New Bot',
          'admin.tab.guide': 'Guide',
          'admin.new': 'New Bot',
          'admin.empty.title': 'No Bots yet',
          'admin.empty.body': 'Create your first Bot to manage its identity, runtime state, session ownership and private memory here.',
          'admin.empty.cta': 'Create the first Bot',
          'admin.empty.select': 'Select a Bot on the left, or create a new one.',
          'admin.selection.current': 'Current Bot',
          'admin.bind.current': 'Bindings for this Bot',
          'admin.bind.noneForBot': 'This Bot has no bound sessions yet.',
          'admin.bind.other': 'Bindings for other Bots (switch Bots on the left to manage)',
          'admin.bind.focusHint': 'Only this Bot’s sessions are listed. Long session IDs stay on one line; hover to see the full value.',
          'admin.loading': 'Reading the Bot registry…',
          'admin.refreshing': 'Refreshing…',
          'admin.error.title': 'Could not load the Bot registry',
          'admin.error.unknown': 'The operation failed without an error detail.',
          'admin.error.malformed': 'The host returned an unrecognised Bot registry snapshot.',
          'admin.error.unreachable': 'Could not reach the host Bot admin channel. Check the service and retry.',
          'admin.error.rejected': 'The request was rejected:',
          'admin.error.registry': 'The Bot registry could not be updated:',
          'admin.error.exists': 'That Bot ID already exists, including archived identities, so it cannot be reused.',
          'admin.error.imConflict': 'That IM identity (imBotId) is already owned by another Bot. Choose a different one.',
          'admin.error.workspaceConflict': 'That workspace is the same as, inside, or contains another Bot’s workspace. Choose an independent directory.',
          'admin.error.notFound': 'That Bot is no longer in the registry. Refresh the list.',
          'admin.error.archived': 'This Bot is archived and can no longer be edited, paused or resumed.',
          'admin.error.paused': 'This Bot is currently paused.',
          'admin.error.notServed': 'This Bot is configured but is not served by the host.',
          'admin.refreshed': 'Refreshed the Bot registry.',
          'admin.unavailable': 'The host does not expose the Bot admin channel (a DSH Connection service is required). Bots still keep working without it.',
          'admin.revision': 'Registry revision',
          'admin.count': 'Bots',
          'admin.bindingsCount': 'Session bindings',
          'admin.list.title': 'Bots',
          'admin.list.empty': 'No Bots yet. Create one and it will appear here.',
          'admin.kind.config': 'Configured Bot',
          'admin.kind.template': 'Operator-created Bot',
          'admin.status.served': 'Served',
          'admin.status.configured': 'Configured, not served',
          'admin.status.paused': 'Paused',
          'admin.status.archived': 'Archived',
          'admin.edit.title': 'Edit selected Bot',
          'admin.edit.open': 'Edit details',
          'admin.edit.close': 'Close',
          'admin.edit.collapsedHint': 'Edit the name, IM identity, workspace and charter here. The Bot ID is immutable once created.',
          'admin.edit.hint': 'Select a Bot on the left to review and edit its display name, IM identity, workspace and charter. The Bot ID is immutable once created.',
          'admin.edit.idLabel': 'Bot ID (immutable)',
          'admin.edit.displayName': 'Display name',
          'admin.edit.imBotId': 'IM identity (imBotId)',
          'admin.workspace.label': 'Workspace',
          'admin.edit.workspace': 'Workspace (own directory)',
          'admin.edit.charter': 'Charter',
          'admin.edit.placeholderDisplayName': 'e.g. Research assistant',
          'admin.edit.placeholderIm': 'Leave blank to keep the current value; must be unique across Bots',
      'admin.edit.placeholderWorkspace': 'e.g. D:\\bots\\writer-bot (absolute path; leave blank to keep the default/current workspace)',
          'admin.edit.placeholderCharter': 'Describe this Bot’s role, boundaries and answering style…',
          'admin.edit.save': 'Save changes',
          'admin.edit.saving': 'Saving…',
          'admin.edit.saved': 'Saved the Bot’s public definition and workspace setting.',
          'admin.edit.unchanged': 'No changes to save.',
          'admin.edit.archived': 'Archived Bots are closed records: they cannot be edited, paused or resumed, but their details stay readable.',
          'admin.edit.missing': 'Select a Bot on the left first.',
          'admin.edit.requiredName': 'Display name must not be empty.',
          'admin.edit.requiredWorkspace': 'Workspace must not be empty: enter an absolute path or keep the default workspace.',
          'admin.edit.workspaceHint': 'The workspace is this Bot’s working directory in native sessions. Saving it blank keeps the default workspace; a change applies to new sessions for this Bot, existing sessions keep their current directory.',
          'admin.control.title': 'Lifecycle controls',
          'admin.control.reasonLabel': 'Reason (optional)',
          'admin.control.placeholderReason': 'e.g. temporarily offline; archive reasons are kept as a tombstone',
          'admin.control.pause': 'Pause',
          'admin.control.pausing': 'Pausing…',
          'admin.control.resume': 'Resume',
          'admin.control.resuming': 'Resuming…',
          'admin.control.archive': 'Archive',
          'admin.control.archiving': 'Archiving…',
          'admin.control.archiveConfirm': 'Confirm archive',
          'admin.control.paused': 'Bot paused. Model admission is disabled immediately.',
          'admin.control.resumed': 'Bot resumed.',
          'admin.control.archived': 'Bot archived. Its identity can never be reused.',
          'admin.control.archiveWarning': 'Archiving is permanent: the Bot ID and IM identity can never be reused, and an archived Bot cannot be edited or resumed.',
          'admin.control.startNote': 'A newly created Bot is served directly by this host; pause and archive always override service.',
          'admin.create.title': 'Create a new Bot',
          'admin.create.hint': 'The fields you enter are the whole public definition. The new Bot inherits no memory, growth profile or session binding from any existing Bot.',
          'admin.create.id': 'Bot ID',
          'admin.create.placeholderId': 'lowercase letters, digits, - or _, e.g. writer-bot',
          'admin.create.idNote': 'ASCII letters, digits, dot, hyphen or underscore only, up to 64 characters, starting with a letter or digit.',
          'admin.create.displayName': 'Display name',
          'admin.create.placeholderDisplayName': 'e.g. Writing assistant',
          'admin.create.imBotId': 'IM identity (optional)',
          'admin.create.placeholderIm': 'Leave empty to use the Bot ID',
          'admin.create.workspace': 'Workspace (optional)',
          'admin.create.placeholderWorkspace': 'Leave empty for the default workspace: an own directory named after the Bot ID under the Bots root',
      'admin.create.workspaceNote': 'Enter an absolute path to give this Bot its own directory; it must differ from and not nest with other Bots’ workspaces. Blank uses the default directory (bots/<Bot ID> under DSH_HOME, configurable via botsRoot).',
          'admin.create.charter': 'Charter (optional)',
          'admin.create.placeholderCharter': 'This Bot’s role, boundaries and way of working…',
          'admin.create.submit': 'Create Bot',
          'admin.create.creating': 'Creating…',
          'admin.create.created': 'Bot created and added to the host service roster.',
          'admin.create.invalidId': 'Invalid Bot ID: it must start with a letter or digit and use only ASCII letters, digits, dot, hyphen or underscore, up to 64 characters.',
          'admin.create.required': 'Bot ID and display name are required.',
          'admin.bind.title': 'Session binding',
          'admin.bind.hint': 'Attribute a native session to the selected Bot. It takes priority over IM conversation descriptions and applies only inside the current host process.',
          'admin.bind.session': 'Native session ID',
          'admin.bind.placeholderSession': 'Paste a session ID, e.g. session-…',
          'admin.bind.bot': 'Bot',
          'admin.bind.submit': 'Bind session',
          'admin.bind.binding': 'Binding…',
          'admin.bind.unbind': 'Unbind',
          'admin.bind.unbinding': 'Unbinding…',
          'admin.bind.unbound': 'No native session is bound yet.',
          'admin.bind.bound': 'Session bound to this Bot.',
          'admin.bind.bindingRemoved': 'Session binding removed.',
          'admin.bind.invalid': 'Both a session ID and a target Bot are required.',
          'admin.bind.none': 'No Bot can be bound.',
          'admin.bind.empty': 'There are no session bindings yet.',
          'admin.delivery.title': 'Scheduled-task delivery targets',
          'admin.delivery.hint': 'Pin this Bot to a saved dsh-im group or private-chat target. Scheduled tasks use only this stored pin; without it default delivery is blocked and never inferred from another conversation or Bot.',
          'admin.delivery.label': 'Saved target ID',
          'admin.delivery.placeholder': 'Paste the saved delivery target ID for this Bot from dsh-im',
          'admin.delivery.save': 'Save delivery target',
          'admin.delivery.saving': 'Saving…',
          'admin.delivery.saved': 'Default delivery target saved for this Bot.',
          'admin.delivery.clear': 'Clear target',
          'admin.delivery.clearing': 'Clearing…',
          'admin.delivery.cleared': 'Default delivery target cleared; scheduled tasks that need default delivery will not send.',
          'admin.delivery.required': 'Enter a saved target ID.',
          'admin.delivery.current': 'Current pin',
          'admin.delivery.none': 'Not pinned. Scheduled tasks that need default delivery are blocked.',
          'admin.delivery.select': 'Select a Bot above first.',
          'admin.delivery.unavailable': 'This host did not provide the delivery target store; start BotCore and refresh.',
          'admin.delivery.archived': 'An archived Bot cannot be assigned a delivery target.',
          'admin.plugins.title': 'Other plugin management',
          'admin.plugins.hint': 'Channels, IM accounts and message delivery stay on each plugin’s own page. This page only manages this plugin’s Bot definitions, lifecycle and session attribution.',
          'admin.plugins.open': 'Open IM bots',
          'admin.plugins.unavailable': 'This host has not registered the IM bots page.',
          'admin.usage.title': 'How to use this Bot',
          'admin.usage.hint': 'A created or edited Bot definition takes effect immediately. To make a native session work as this Bot, enter its session ID in “Session binding” and pick the Bot; binding only applies inside the current host process.',
          'admin.usage.step1': 'Create or edit a Bot: fill in its display name, IM identity and charter. The Bot ID cannot be changed after creation.',
          'admin.usage.step2': 'Bind a session: enter a native session ID and choose a Bot on “Sessions & delivery”. IM channels and accounts remain managed on the corresponding IM plugin page.',
          'admin.usage.step3': 'In the bound session use /botcore status, /botcore memories, /botcore remember and related commands; you can also review, add, correct, confirm and forget this Bot’s private memories directly on this page.',
          'admin.usage.step4': 'Pausing stops model admission immediately and can be resumed at any time; archiving is permanent, leaves a read-only record, and its Bot ID and IM identity can never be reused.',
          'admin.memory.title': 'Private memory',
          'admin.memory.hint': 'Review and maintain this Bot’s private memories. Adding, correcting, confirming candidates and forgetting write immediately to its private memory file; archived Bots are read-only.',
          'admin.memory.filter': 'Status filter',
          'admin.memory.status.all': 'All',
          'admin.memory.status.active': 'Active',
          'admin.memory.status.candidate': 'Candidate',
          'admin.memory.status.superseded': 'Superseded',
          'admin.memory.status.forgotten': 'Forgotten',
          'admin.memory.error': 'Could not read private memory: ',
          'admin.memory.empty': 'This Bot has no private memories matching the filter.',
          'admin.memory.select': 'Select a Bot in the list first to manage its private memories.',
          'admin.memory.archived': 'Archived Bots are read-only records; their private memories cannot be changed.',
          'admin.memory.add.title': 'Add a private memory',
          'admin.memory.add.kind': 'Kind',
          'admin.memory.add.text': 'Content',
          'admin.memory.add.placeholder': 'e.g. The user prefers short, direct answers.',
          'admin.memory.add.submit': 'Save memory',
          'admin.memory.add.saving': 'Saving…',
          'admin.memory.add.saved': 'Saved to this Bot’s private memory.',
          'admin.memory.add.required': 'Memory content must not be empty.',
          'admin.memory.corrected': 'Memory corrected; the old record is marked superseded.',
          'admin.memory.forgotten': 'Memory forgotten; the audit record is kept.',
          'admin.memory.confirmed': 'Candidate confirmed; it now participates in prompt injection.',
          'admin.growth.title': 'Growth overview',
          'admin.growth.hint': 'Read-only overview of this Bot’s understanding, self-growth, shared experiences, reflections and proactive follow-up queue.',
          'admin.growth.loading': 'Reading the growth record…',
          'admin.growth.error': 'Could not read the growth record: ',
          'admin.growth.profiles': 'User profile',
          'admin.growth.profile.preference': 'Preferences',
          'admin.growth.profile.goal': 'Goals',
          'admin.growth.profile.need': 'Needs',
          'admin.growth.profile.communication': 'Communication',
          'admin.growth.profile.boundary': 'Boundaries',
          'admin.growth.profile.context': 'Context',
          'admin.growth.profile.stated': 'Explicitly stated',
          'admin.growth.profile.inferred': 'Inferred, verify',
          'admin.growth.profile.evidence': 'Evidence',
          'admin.growth.profile.budget': 'Profile usage',
          'admin.growth.profile.chars': 'characters',
          'admin.growth.profile.items': 'profile items',
          'admin.growth.profile.empty': 'No verifiable user-profile facts yet; only durable preferences, goals or boundaries the user explicitly stated are added here.',
          'admin.growth.persona': 'Self-style',
          'admin.growth.moments': 'Shared experiences',
          'admin.growth.reflections': 'Reflections & practice',
          'admin.growth.review.turns': 'counted turns',
          'admin.growth.review.reflections': 'recorded reflections',
          'admin.growth.review.since': 'turns since last reflection',
          'admin.growth.autoReflection': 'Automatic reflection',
          'admin.growth.autoReflection.on': 'On',
          'admin.growth.autoReflection.off': 'Off',
          'admin.growth.autoReflection.everyPrefix': 'Check in after every',
          'admin.growth.autoReflection.everySuffix': 'completed exchanges',
          'admin.growth.autoReview': 'Last automatic review',
          'admin.growth.autoReview.none': 'No automatic-review telemetry yet',
          'admin.growth.autoReview.running': 'Automatic review in progress…',
          'admin.growth.autoReview.completed': 'Completed',
          'admin.growth.autoReview.declined': 'Model found nothing supported to record',
          'admin.growth.autoReview.invalid-json': 'Invalid model response; will retry later',
          'admin.growth.autoReview.timeout': 'Model call timed out; will retry later',
          'admin.growth.autoReview.error': 'Model call failed; will retry later',
          'admin.growth.autoReview.no-evidence': 'No usable short-term evidence yet',
          'admin.growth.autoReview.reviews': 'automatic reviews',
          'admin.growth.autoReview.profileReviews': 'profile reviews',
          'admin.growth.autoReview.profileItems': 'profile items accepted',
          'admin.growth.learning': 'Practice the Bot is trying',
          'admin.growth.confirmed': 'Practice the Bot has adopted',
          'admin.growth.open': 'Recorded, no lesson yet',
          'admin.growth.situation': 'Situation',
          'admin.growth.response': 'What this Bot did',
          'admin.growth.outcome': 'Observed outcome',
          'admin.growth.tentativeNote': 'Tentative note',
          'admin.growth.outreach': 'Proactive follow-ups',
          'admin.growth.empty': 'No verifiable record yet; this Bot has not recorded this section from a real exchange.',
          'admin.growth.muted': 'Proactive follow-ups are paused',
          'admin.growth.refresh': 'Refresh growth record',
          'admin.footnote': 'Every admin call travels over the host-authenticated /api/botcore/bot-admin channel; the page never holds file paths, secrets or storage handles.',
        },
      };

      const KINDS = ['fact', 'preference', 'commitment', 'experience'];
      const FILTERS = ['active', 'candidate', 'all'];
      const EMPTY_MEMORIES = '（沒有符合條件的私有記憶）';

      const COLOR = {
        text: 'var(--dsw-alias-label-primary)',
        muted: 'var(--dsw-alias-label-secondary)',
        accent: 'var(--dsw-alias-brand-primary)',
        error: 'var(--dsw-alias-state-error-primary)',
        success: 'var(--dsw-alias-state-success-primary)',
        warn: 'var(--dsw-alias-state-warn-primary)',
        base: 'var(--dsw-alias-bg-base)',
        layer1: 'var(--dsw-alias-bg-layer-1)',
        layer2: 'var(--dsw-alias-bg-layer-2)',
        border: 'var(--dsw-alias-border-l1)',
        borderStrong: 'var(--dsw-alias-border-l2)',
      };

      const styles = {
        section: {
          boxSizing: 'border-box', margin: '8px 0', padding: '12px', width: '100%',
          border: `1px solid ${COLOR.border}`, borderRadius: '12px',
          background: COLOR.layer1, color: COLOR.text, fontFamily: 'inherit',
          fontSize: '13px', lineHeight: 1.5, textAlign: 'left', overflow: 'hidden',
        },
        header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px' },
        headerMain: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
        titleRow: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' },
        title: { margin: 0, fontSize: '13px', fontWeight: 650, lineHeight: 1.4, overflowWrap: 'anywhere' },
        brand: {
          display: 'inline-flex', alignItems: 'center', padding: '0 6px', borderRadius: '999px',
          border: `1px solid ${COLOR.border}`, color: COLOR.accent, fontSize: '11px', lineHeight: '18px',
          fontWeight: 600, letterSpacing: '0.02em',
        },
        refresh: {
          flex: '0 0 auto', width: '28px', height: '28px', padding: 0, borderRadius: '8px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer2, color: COLOR.text,
          cursor: 'pointer', fontFamily: 'inherit', fontSize: '16px', lineHeight: 1,
        },
        muted: { color: COLOR.muted, fontSize: '12px', lineHeight: 1.45 },
        badges: { display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' },
        badge: {
          display: 'inline-flex', alignItems: 'center', padding: '0 6px', borderRadius: '999px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer2,
          fontSize: '11px', lineHeight: '18px', fontWeight: 500, whiteSpace: 'nowrap',
        },
        tabs: { display: 'flex', flexWrap: 'wrap', gap: '2px', marginTop: '10px', borderBottom: `1px solid ${COLOR.border}` },
        tab: {
          appearance: 'none', border: 'none', borderBottom: '2px solid transparent', background: 'transparent',
          color: COLOR.muted, padding: '5px 9px 6px', borderRadius: '6px 6px 0 0', cursor: 'pointer',
          fontFamily: 'inherit', fontSize: '12px', fontWeight: 550, lineHeight: 1.4,
        },
        tabActive: { color: COLOR.text, borderBottomColor: COLOR.accent, background: COLOR.layer2 },
        body: { paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
        filters: { display: 'flex', flexWrap: 'wrap', gap: '4px' },
        filter: {
          appearance: 'none', border: `1px solid ${COLOR.border}`, borderRadius: '999px', padding: '2px 8px',
          background: COLOR.layer2, color: COLOR.muted, cursor: 'pointer', fontFamily: 'inherit', fontSize: '12px',
          lineHeight: '18px',
        },
        filterActive: { color: COLOR.text, borderColor: COLOR.accent, background: COLOR.layer1 },
        details: { marginTop: '8px', color: COLOR.muted, fontSize: '12px' },
        summary: { cursor: 'pointer', width: 'fit-content', maxWidth: '100%' },
        pre: {
          margin: '6px 0 0', padding: '8px', borderRadius: '8px', background: COLOR.layer2,
          border: `1px solid ${COLOR.border}`, color: COLOR.text, fontFamily: 'inherit', fontSize: '12px',
          lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '168px', overflow: 'auto',
        },
        notice: {
          borderLeftWidth: '3px', borderLeftStyle: 'solid', borderRadius: '6px', padding: '6px 8px',
          background: COLOR.layer2, fontSize: '12px', lineHeight: 1.45, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        },
        list: { listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '8px' },
        item: {
          padding: '8px', borderRadius: '8px', border: `1px solid ${COLOR.border}`, background: COLOR.layer2,
          display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0,
        },
        itemMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px', minWidth: 0 },
        itemId: {
          marginLeft: 'auto', color: COLOR.muted, fontSize: '11px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          overflowWrap: 'anywhere', maxWidth: '100%',
        },
        itemText: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.55 },
        actions: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' },
        button: {
          appearance: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
          border: `1px solid ${COLOR.borderStrong}`, borderRadius: '7px', padding: '4px 9px',
          background: COLOR.layer1, color: COLOR.text, cursor: 'pointer', fontFamily: 'inherit',
          fontSize: '12px', fontWeight: 550, lineHeight: 1.4, whiteSpace: 'nowrap',
        },
        buttonPrimary: { borderColor: COLOR.accent, color: COLOR.accent },
        form: { display: 'flex', flexDirection: 'column', gap: '7px', marginTop: '2px' },
        field: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: COLOR.muted, minWidth: 0 },
        input: {
          boxSizing: 'border-box', width: '100%', minWidth: 0, border: `1px solid ${COLOR.border}`,
          borderRadius: '8px', background: COLOR.base, color: COLOR.text, padding: '6px 8px',
          fontFamily: 'inherit', fontSize: '13px', lineHeight: 1.45,
        },
        textarea: { resize: 'vertical', minHeight: '64px', maxHeight: '240px' },
        inlineRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '6px' },
        inlineInput: { flex: '1 1 180px', minWidth: '0' },
        errorTitle: { margin: 0, fontSize: '13px', fontWeight: 650 },

        adminPage: {
          boxSizing: 'border-box', width: '100%', maxWidth: '1360px', margin: '0 auto', padding: '4px 0 24px',
          display: 'flex', flexDirection: 'column', gap: '14px', color: COLOR.text, fontFamily: 'inherit',
          fontSize: '13px', lineHeight: 1.5, textAlign: 'left',
        },
        adminHero: {
          boxSizing: 'border-box', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
          gap: '18px', padding: '20px 22px', borderRadius: '16px', border: `1px solid ${COLOR.border}`,
          background: `linear-gradient(135deg, ${COLOR.layer2} 0%, ${COLOR.layer1} 78%)`,
        },
        adminHeroText: { display: 'flex', flexDirection: 'column', gap: '5px', minWidth: '260px', flex: '1 1 420px', maxWidth: '720px' },
        adminEyebrow: { color: COLOR.accent, fontSize: '11px', fontWeight: 700, letterSpacing: '0.1em', lineHeight: 1.2 },
        adminHeroTitleRow: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' },
        adminHeroTitle: { margin: 0, fontSize: '24px', fontWeight: 700, lineHeight: 1.25, letterSpacing: '-0.015em' },
        adminHeroSide: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '10px', flex: '1 1 360px', minWidth: '280px' },
        adminStats: { display: 'flex', flexWrap: 'wrap', gap: '6px', justifyContent: 'flex-end' },
        adminStat: {
          display: 'flex', flexDirection: 'column', gap: '1px', minWidth: '74px', padding: '7px 11px',
          borderRadius: '10px', border: `1px solid ${COLOR.border}`, background: COLOR.layer1,
        },
        adminStatValue: { fontSize: '17px', fontWeight: 650, lineHeight: 1.25, color: COLOR.text, fontVariantNumeric: 'tabular-nums' },
        adminStatLabel: { fontSize: '10px', lineHeight: 1.3, color: COLOR.muted, whiteSpace: 'nowrap' },
        adminLayout: { display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-start', width: '100%', minWidth: 0 },
        adminSidebar: {
          boxSizing: 'border-box', flex: '0 1 254px', minWidth: '224px', maxWidth: '100%', display: 'flex', flexDirection: 'column',
          gap: '9px', padding: '12px', borderRadius: '14px', border: `1px solid ${COLOR.border}`, background: COLOR.layer1,
        },
        adminSidebarHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', padding: '0 2px' },
        adminSectionLabel: { margin: 0, fontSize: '12px', fontWeight: 650, color: COLOR.muted, letterSpacing: '0.02em' },
        adminBotList: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
        adminBotButton: {
          appearance: 'none', display: 'flex', alignItems: 'center', gap: '9px', width: '100%', minWidth: 0, padding: '7px 8px',
          border: '1px solid transparent', borderRadius: '10px', background: 'transparent', color: COLOR.text,
          cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', boxSizing: 'border-box',
        },
        adminBotButtonActive: { background: COLOR.layer2, borderColor: COLOR.accent },
        adminBotButtonArchived: { opacity: 0.68 },
        adminBotMonogram: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '30px', height: '30px',
          borderRadius: '9px', border: `1px solid ${COLOR.border}`, background: COLOR.layer2, color: COLOR.accent,
          fontSize: '13px', fontWeight: 700, lineHeight: 1,
        },
        adminBotText: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0, flex: '1 1 auto' },
        adminBotNameRow: { display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 },
        adminBotName: { fontWeight: 600, fontSize: '13px', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        adminStatusDot: { flex: '0 0 auto', width: '7px', height: '7px', borderRadius: '50%', background: 'currentColor' },
        adminStatusText: { flex: '0 0 auto', fontSize: '10px', fontWeight: 600, lineHeight: 1.3, whiteSpace: 'nowrap' },
        adminBotMeta: { color: COLOR.muted, fontSize: '11px', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        adminCountPill: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', minWidth: '20px', height: '20px',
          padding: '0 6px', borderRadius: '999px', background: COLOR.layer2, border: `1px solid ${COLOR.border}`,
          color: COLOR.muted, fontSize: '11px', fontWeight: 600, lineHeight: 1, boxSizing: 'border-box',
        },
        adminEmpty: {
          display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '8px', padding: '26px 22px',
          borderRadius: '14px', border: `1px dashed ${COLOR.borderStrong}`, background: COLOR.layer1,
        },
        adminWorkbench: { flex: '1 1 580px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '12px' },
        adminWorkbenchContext: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', padding: '0 2px',
          color: COLOR.muted, fontSize: '12px', lineHeight: 1.4,
        },
        adminContextName: { color: COLOR.text, fontWeight: 600 },
        adminSelection: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '11px', padding: '12px 14px', borderRadius: '14px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer1, minWidth: 0,
        },
        adminSelectionAvatar: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '38px', height: '38px',
          borderRadius: '11px', border: `1px solid ${COLOR.border}`, background: COLOR.layer2, color: COLOR.accent,
          fontSize: '16px', fontWeight: 700, lineHeight: 1,
        },
        adminSelectionText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '160px', flex: '1 1 auto' },
        adminSelectionNameRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px', minWidth: 0 },
        adminSelectionName: { margin: 0, fontSize: '16px', fontWeight: 650, lineHeight: 1.3, overflowWrap: 'anywhere' },
        adminSelectionFacts: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '2px', flex: '1 1 220px', minWidth: 0, color: COLOR.muted, fontSize: '11px' },
        adminMonoEllipsis: {
          display: 'block', maxWidth: '100%', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        },
        adminTabBar: {
          display: 'flex', flexWrap: 'wrap', gap: '3px', padding: '4px', borderRadius: '11px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer2,
        },
        adminTab: {
          appearance: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          border: '1px solid transparent', borderRadius: '8px', background: 'transparent',
          color: COLOR.muted, padding: '6px 11px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '12px',
          fontWeight: 550, lineHeight: 1.4, whiteSpace: 'nowrap', outline: 'none',
          transition: 'background-color 120ms ease, border-color 120ms ease, color 120ms ease',
        },
        adminTabActive: {
          background: `color-mix(in srgb, ${COLOR.accent} 16%, ${COLOR.layer1})`,
          borderColor: COLOR.accent,
          color: COLOR.text,
          fontWeight: 700,
          boxShadow: `inset 0 -2px 0 ${COLOR.accent}`,
        },
        adminTabDisabled: { opacity: 0.42, cursor: 'default' },
        adminTabPanel: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 },
        adminBlock: {
          boxSizing: 'border-box', width: '100%', minWidth: 0, padding: '16px', borderRadius: '14px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer1, color: COLOR.text, fontSize: '13px',
          lineHeight: 1.5, textAlign: 'left',
        },
        adminBlockTitle: { margin: 0, fontSize: '15px', fontWeight: 650, lineHeight: 1.35, overflowWrap: 'anywhere' },
        adminSubheading: { color: COLOR.muted, fontSize: '12px', fontWeight: 600, lineHeight: 1.4 },
        adminDivider: { height: '1px', background: COLOR.border, margin: '2px 0' },
        adminBindingRow: {
          display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, padding: '7px 9px', borderRadius: '9px',
          border: `1px solid ${COLOR.border}`, background: COLOR.layer2,
        },
        adminBindingId: { flex: '1 1 auto', minWidth: 0 },
        adminBindingList: { listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'flex', flexDirection: 'column', gap: '5px', maxHeight: '228px', overflowY: 'auto' },
        adminGuideBlock: { display: 'flex', flexDirection: 'column', gap: '10px' },
        adminFootnote: { color: COLOR.muted, fontSize: '11px', lineHeight: 1.45, padding: '0 2px' },
      };

      function message(t, key, fallback) {
        try {
          const value = t(key);
          if (typeof value === 'string' && value && value !== key) return value;
        } catch (_) { /* fall through to the packaged fallback */ }
        return fallback ?? key;
      }

      /**
       * Normalize both layers of failure: transport/RPC failures and a real
       * /botcore error CommandResult. Neither is ever converted into success.
       */
      async function executeBotCommand(commandClient, sessionId, line) {
        if (!commandClient || typeof commandClient.execute !== 'function') {
          return { kind: 'error', text: 'Session command RPC is unavailable.', transport: true };
        }
        let response;
        try {
          response = await commandClient.execute(sessionId, line, []);
        } catch (error) {
          return { kind: 'error', text: String(error?.message ?? error), transport: true };
        }
        if (!response || response.ok !== true) {
          const error = response?.error;
          const text = typeof error === 'string' ? error : error?.message;
          return { kind: 'error', text: String(text || 'Session command RPC failed without an error detail.'), transport: true };
        }
        const result = response.value?.result;
        if (!result || typeof result !== 'object') {
          return { kind: 'error', text: 'Session command RPC returned no CommandResult.', transport: true };
        }
        if (result.kind === 'success') {
          return { kind: 'success', text: typeof result.text === 'string' ? result.text : '', transport: false };
        }
        if (result.kind === 'error') {
          return { kind: 'error', text: typeof result.text === 'string' && result.text ? result.text : 'Bot command failed without an error detail.', transport: false };
        }
        return { kind: 'error', text: 'Session command RPC returned an unknown CommandResult kind.', transport: true };
      }

      function parseStatus(text) {
        const raw = String(text ?? '');
        const lines = raw.split(/\r?\n/);
        const match = (lines[0] ?? '').match(/^Bot：(.*) \(([^()\s]+)\) — ([^\r\n]+)$/);
        const labels = { '啟用中': 'served', '已暫停': 'paused', '已設定（未由宿主提供服務）': 'configured', '已歸檔': 'archived' };
        const lifecycleLine = lines.find((line) => line.startsWith('生命週期：'));
        const declared = lifecycleLine?.slice('生命週期：'.length).match(/^(served|configured|paused|archived)(?:$|[（(])/)?.[1];
        const lifecycle = declared ?? (match ? labels[match[3]] : null) ?? null;
        const counts = {};
        const countLine = lines.find((line) => line.startsWith('私有記憶：'));
        if (countLine) {
          for (const part of countLine.slice('私有記憶：'.length).split(/[，,]/)) {
            const entry = part.trim().match(/^([a-z]+)=(\d+)$/);
            if (entry) counts[entry[1]] = Number(entry[2]);
          }
        }
        return {
          raw,
          bot: match && lifecycle ? { name: match[1], id: match[2], enabled: lifecycle === 'served' } : null,
          // Only an explicitly served Bot is writable. Unknown status text
          // degrades to a read-only view with no action buttons.
          lifecycle: match && lifecycle ? lifecycle : null,
          counts,
        };
      }

      /** The official handler throws these exact English messages via its catch. */
      function classifyStatusFailure(result) {
        const text = String(result?.text ?? '');
        if (result?.kind === 'error' && /only in a session bound to a configured Bot/i.test(text)) return 'unbound';
        if (result?.kind === 'error' && /Bot .+ is paused/i.test(text)) return 'blocked';
        return 'error';
      }

      /**
       * Parse the stable text emitted by src/commands.js formatMemory. If a
       * future output no longer matches, the UI falls back to showing raw text
       * and never invents rows, ids, or action buttons.
       */
      function parseMemoryList(text) {
        const raw = String(text ?? '');
        const trimmed = raw.trim();
        if (!trimmed || trimmed === EMPTY_MEMORIES) return { recognized: true, items: [], raw };
        const items = [];
        for (const line of raw.split(/\r?\n/)) {
          const match = line.match(/^- \[([^\]]+)\] ([\s\S]*)$/);
          if (match) {
            const flags = match[1].split(' | ');
            if (flags.length < 4 || flags.slice(0, 4).some((flag) => !flag)) {
              return { recognized: false, items: [], raw };
            }
            const item = { kind: flags[0], status: flags[1], origin: flags[2], id: flags[3], text: match[2] };
            for (const flag of flags.slice(4)) {
              if (flag.startsWith('supersededBy=')) item.supersededBy = flag.slice('supersededBy='.length);
              else if (flag.startsWith('replaces=')) item.replaces = flag.slice('replaces='.length);
              else return { recognized: false, items: [], raw };
            }
            items.push(item);
          } else if (items.length && line.startsWith('  ↳ ')) {
            // src/commands.js prefixes every continuation with this marker,
            // so a newline followed by "- [candidate | ...]" stays inert text.
            items[items.length - 1].text += `\n${line.slice(4)}`;
          } else {
            return { recognized: false, items: [], raw };
          }
        }
        return { recognized: true, items, raw };
      }

      const BOT_ADMIN_METHOD = 'botcore/bot-admin';
      const ADMIN_PANEL_ID = 'dsh-bot-core.admin';
      const IM_PANEL_ID = 'xmanrui-dsh-im';
      const ADMIN_TABS = [
        { id: 'overview', label: 'admin.tab.overview', needsBot: false },
        { id: 'sessions', label: 'admin.tab.sessions', needsBot: true },
        { id: 'memory', label: 'admin.tab.memory', needsBot: true },
        { id: 'growth', label: 'admin.tab.growth', needsBot: true },
        { id: 'create', label: 'admin.tab.create', needsBot: false },
        { id: 'guide', label: 'admin.tab.guide', needsBot: false },
      ];

      /** Keep the bindings workspace scoped to one Bot and summarize the rest without listing their long IDs. */
      function adminBindingsSummary(bindings, botId) {
        const owned = [];
        let otherCount = 0;
        for (const binding of Array.isArray(bindings) ? bindings : []) {
          if (!binding || typeof binding.sessionId !== 'string' || typeof binding.botId !== 'string') continue;
          if (botId && binding.botId === botId) owned.push(binding);
          else otherCount += 1;
        }
        return { owned, otherCount };
      }

      function botInitial(bot) {
        const value = String(bot?.displayName || bot?.id || '?').trim();
        return value ? value.slice(0, 1).toUpperCase() : '?';
      }

      /**
       * Call the host-routed Bot admin channel. Mirrors dsh-im's client
       * convention: the Connection RPC resolves to { ok, value } or
       * { ok:false, error }, and transport failures become a stable local code
       * instead of being mistaken for a successful mutation.
       */
      async function callBotAdminRpc(connection, method, payload, signal) {
        let rpc;
        try { rpc = connection?.rpc; } catch { rpc = undefined; }
        if (!rpc || typeof rpc.call !== 'function') {
          return { ok: false, error: { code: 'botcore-admin/unavailable', message: 'The host Bot admin channel is unavailable.', details: {} } };
        }
        let result;
        try {
          result = await rpc.call('/api', BOT_ADMIN_METHOD, { method, payload: payload ?? {} }, signal);
        } catch (cause) {
          if (signal?.aborted || cause?.name === 'AbortError') throw cause;
          return { ok: false, error: { code: 'botcore-admin/unreachable', message: String(cause?.message ?? cause ?? 'unreachable'), details: {} } };
        }
        if (result?.ok === true) return { ok: true, value: result.value };
        const error = result?.error;
        return {
          ok: false,
          error: {
            code: typeof error?.code === 'string' && error.code ? error.code : 'botcore-admin/failed',
            message: typeof error?.message === 'string' && error.message ? error.message : 'The Bot admin request failed.',
            details: error?.details && typeof error.details === 'object' ? error.details : {},
          },
        };
      }

      /** Validate the snapshot shape defensively: a malformed reply never renders as an empty registry. */
      function normalizeBotSnapshot(value) {
        if (!value || typeof value !== 'object' || !Array.isArray(value.bots)) return null;
        const bots = value.bots.filter((bot) => bot && typeof bot === 'object' && typeof bot.id === 'string' && bot.id);
        if (bots.length !== value.bots.length) return null;
        const bindings = Array.isArray(value.bindings)
          ? value.bindings.filter((entry) => entry && typeof entry.sessionId === 'string' && typeof entry.botId === 'string')
          : [];
        let deliveryTargets = null;
        if (value.deliveryTargets !== undefined && value.deliveryTargets !== null) {
          const candidate = value.deliveryTargets;
          if (typeof candidate !== 'object' || Array.isArray(candidate) || !Number.isFinite(candidate.revision)
            || !candidate.targets || typeof candidate.targets !== 'object' || Array.isArray(candidate.targets)) return null;
          const targets = {};
          for (const [botId, targetId] of Object.entries(candidate.targets)) {
            if (typeof targetId !== 'string' || !targetId) return null;
            targets[botId] = targetId;
          }
          deliveryTargets = { revision: candidate.revision, targets };
        }
        return {
          revision: Number.isFinite(value.revision) ? value.revision : null,
          bots,
          bindings,
          hostService: value.hostService && typeof value.hostService === 'object' ? value.hostService : null,
          deliveryTargets,
        };
      }

      /** Map a rejected admin call onto a short operator-facing sentence. */
      function adminErrorText(t, error) {
        const code = error?.code ?? '';
        if (code === 'botcore-admin/unavailable') return message(t, 'admin.unavailable');
        if (code === 'botcore-admin/unreachable' || code === 'botcore-admin/transport') return message(t, 'admin.error.unreachable');
        if (code === 'BOTCORE_BOT_EXISTS') return message(t, 'admin.error.exists');
        if (code === 'BOTCORE_WORKSPACE_CONFLICT') return message(t, 'admin.error.workspaceConflict');
        if (code === 'BOTCORE_LIFECYCLE_INPUT' || code === 'BOTCORE_IM_ID_CONFLICT') {
          return code === 'BOTCORE_IM_ID_CONFLICT' ? message(t, 'admin.error.imConflict') : `${message(t, 'admin.error.rejected')} ${error?.message ?? ''}`.trim();
        }
        if (code === 'BOTCORE_BOT_NOT_FOUND') return message(t, 'admin.error.notFound');
        if (code === 'BOTCORE_BOT_ARCHIVED') return message(t, 'admin.error.archived');
        if (code === 'BOTCORE_BOT_PAUSED') return message(t, 'admin.error.paused');
        if (code === 'BOTCORE_BOT_NOT_SERVED') return message(t, 'admin.error.notServed');
        if (code === 'BOTCORE_NOT_RUNNING') return `${message(t, 'admin.error.registry')} ${error?.message ?? ''}`.trim();
        const detail = error?.message || message(t, 'admin.error.unknown');
        return error?.code ? `${detail} (${error.code})` : detail;
      }
      function Button({ children, onClick, disabled = false, primary = false, style, title, ariaLabel, type = 'button' }) {
        return h('button', {
          type, onClick, disabled, title, 'aria-label': ariaLabel,
          style: {
            ...styles.button, ...(primary ? styles.buttonPrimary : {}),
            ...(disabled ? { opacity: 0.55, cursor: 'default' } : {}),
            ...style,
          },
        }, children);
      }

      function Badge({ children, tone, title }) {
        return h('span', {
          title,
          style: { ...styles.badge, ...(tone ? { color: tone } : {}) },
        }, children);
      }

      function MemoryList({ state, t, pending, action, editable, onConfirm, onCorrect, onForget, onUpdateAction, onSubmitCorrection, onSubmitForget = () => {}, onCancelAction, emptyKey = 'list.empty' }) {
        if (state.phase === 'loading') {
          return h('div', { style: styles.muted, role: 'status' }, message(t, 'list.loading'));
        }
        if (state.phase === 'error') {
          return h('div', { role: 'alert', style: { ...styles.notice, borderLeftColor: COLOR.error } },
            `${message(t, 'list.error')} ${state.text || message(t, 'error.unknown')}`);
        }
        if (state.phase === 'idle') return null;
        if (!state.recognized && state.raw.trim()) {
          return h('pre', { style: styles.pre }, state.raw);
        }
        if (!state.items.length) {
          return h('div', { style: styles.muted, role: 'status' }, message(t, emptyKey));
        }
        return h('ul', { style: styles.list }, state.items.map((item) => {
          const actionable = item.status === 'active' || item.status === 'candidate';
          const activeAction = action && action.id === item.id ? action : null;
          const disabled = pending !== null;
          const statusTone = item.status === 'active' ? COLOR.success : item.status === 'candidate' ? COLOR.warn : COLOR.muted;
          const originLabel = message(t, `origin.${item.origin}`, item.origin);
          return h('li', { key: item.id, style: styles.item, 'data-memory-status': item.status },
            h('div', { style: styles.itemMeta },
              h(Badge, { tone: COLOR.muted }, message(t, `kind.${item.kind}`, item.kind)),
              h(Badge, { tone: statusTone }, message(t, `status.${item.status}`, item.status)),
              h(Badge, { tone: COLOR.muted }, originLabel),
              h('span', { style: styles.itemId, title: item.id }, item.id),
            ),
            h('div', { style: styles.itemText }, item.text),
            editable && actionable && !activeAction ? h('div', { style: styles.actions },
              item.status === 'candidate' ? h(Button, {
                primary: true, disabled, title: message(t, 'actions.confirm'),
                onClick: () => onConfirm(item.id),
              }, pending === `confirm:${item.id}` ? message(t, 'actions.confirming') : message(t, 'actions.confirm')) : null,
              h(Button, { disabled, onClick: () => onCorrect(item) }, message(t, 'actions.correct')),
              h(Button, { disabled, onClick: () => onForget(item) }, message(t, 'actions.forget')),
            ) : null,
            editable && activeAction?.type === 'correct' ? h('form', {
              style: styles.form, onSubmit: (event) => { event.preventDefault(); onSubmitCorrection(); },
            },
              h('label', { style: styles.field }, message(t, 'actions.correctLabel'),
                h('textarea', {
                  style: { ...styles.input, ...styles.textarea }, rows: 3, maxLength: 4000,
                  value: activeAction.text, disabled, placeholder: message(t, 'placeholder.correction'),
                  onChange: (event) => onUpdateAction('text', event.target.value),
                })),
              h('div', { style: styles.muted }, message(t, 'actions.correctNote')),
              h('div', { style: styles.actions },
                h(Button, {
                  type: 'submit', primary: true, disabled: disabled || !activeAction.text.trim(),
                }, pending === `correct:${item.id}` ? message(t, 'actions.saving') : message(t, 'actions.save')),
                h(Button, { disabled, onClick: onCancelAction }, message(t, 'actions.cancel')),
              ),
            ) : null,
            editable && activeAction?.type === 'forget' ? h('form', {
              style: styles.form, onSubmit: (event) => { event.preventDefault(); onSubmitForget(); },
            },
              h('label', { style: styles.field }, message(t, 'actions.forgetLabel'),
                h('input', {
                  style: styles.input, type: 'text', maxLength: 500, value: activeAction.reason,
                  disabled, placeholder: message(t, 'placeholder.forgetReason'),
                  onChange: (event) => onUpdateAction('reason', event.target.value),
                })),
              h('div', { style: styles.muted }, message(t, 'actions.forgetNote')),
              h('div', { style: styles.actions },
                h(Button, {
                  type: 'submit', disabled: disabled || !activeAction.reason.trim(),
                }, pending === `forget:${item.id}` ? message(t, 'actions.forgetting') : message(t, 'actions.confirmForget')),
                h(Button, { disabled, onClick: onCancelAction }, message(t, 'actions.cancel')),
              ),
            ) : null,
          );
        }));
      }

      function BotCorePanel({ sessionId, commandClient, t }) {
        const [status, setStatus] = useState({ phase: 'loading' });
        const [view, setView] = useState('memories');
        const [memoryFilter, setMemoryFilter] = useState('active');
        const [memories, setMemories] = useState({ phase: 'loading', items: [], raw: '', recognized: true });
        const [notice, setNotice] = useState(null);
        const [pending, setPending] = useState(null);
        const [action, setAction] = useState(null);
        const [searchText, setSearchText] = useState('');
        const [search, setSearch] = useState({ phase: 'idle', query: '', items: [], raw: '', recognized: true });
        const [addKind, setAddKind] = useState('fact');
        const [addText, setAddText] = useState('');
        const requests = useRef({ status: 0, memories: 0, search: 0, action: 0 });
        const pendingRef = useRef(false);
        const usableSession = typeof sessionId === 'string' && sessionId.length > 0;

        async function readStatus({ initial = false } = {}) {
          const token = ++requests.current.status;
          if (initial) setStatus({ phase: 'loading' });
          else setStatus((previous) => previous.phase === 'ready' ? { ...previous, refreshing: true } : { phase: 'loading' });
          const result = await executeBotCommand(commandClient, sessionId, '/botcore status');
          if (token !== requests.current.status) return null;
          if (result.kind === 'success') {
            const parsed = parseStatus(result.text);
            setStatus({ phase: 'ready', ...parsed, refreshing: false });
            return parsed.lifecycle ?? 'unknown';
          }
          const phase = classifyStatusFailure(result);
          setStatus({ phase, text: result.text || message(t, 'error.unknown'), refreshing: false });
          return null;
        }

        async function loadMemories(filter = memoryFilter) {
          const token = ++requests.current.memories;
          setMemories({ phase: 'loading', items: [], raw: '', recognized: true });
          const result = await executeBotCommand(commandClient, sessionId, `/botcore memories ${filter}`);
          if (token !== requests.current.memories) return;
          if (result.kind !== 'success') {
            setMemories({ phase: 'error', text: result.text || message(t, 'error.unknown'), items: [], raw: '', recognized: false });
            return;
          }
          setMemories({ phase: 'ready', ...parseMemoryList(result.text) });
        }

        async function refreshAll() {
          if (pendingRef.current) return;
          setNotice(null);
          setAction(null);
          const ok = await readStatus({ initial: status.phase !== 'ready' });
          if (!ok) return;
          if (ok !== 'served' && view === 'add') setView('memories');
          if (view === 'memories') await loadMemories(memoryFilter);
        }

        useEffect(() => {
          const current = requests.current;
          current.status += 1;
          current.memories += 1;
          current.search += 1;
          current.action += 1;
          pendingRef.current = false;
          setView('memories');
          setMemoryFilter('active');
          setStatus({ phase: 'loading' });
          setMemories({ phase: 'loading', items: [], raw: '', recognized: true });
          setNotice(null);
          setPending(null);
          setAction(null);
          setSearch({ phase: 'idle', query: '', items: [], raw: '', recognized: true });
          setSearchText('');
          setAddKind('fact');
          setAddText('');
          if (!usableSession) return undefined;
          void (async () => {
            const ok = await readStatus({ initial: true });
            if (ok) await loadMemories('active');
          })();
          return () => {
            current.status += 1;
            current.memories += 1;
            current.search += 1;
            current.action += 1;
            pendingRef.current = false;
          };
          // The session identity is the ownership boundary. Reinitialize on any change.
          // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [sessionId]);

        function selectView(next) {
          if (pendingRef.current) return;
          setView(next);
          setNotice(null);
          setAction(null);
          if (next === 'memories') void loadMemories(memoryFilter);
        }

        function selectFilter(next) {
          if (pendingRef.current) return;
          setMemoryFilter(next);
          setAction(null);
          setNotice(null);
          void loadMemories(next);
        }

        async function runMutation({ pendingKey, line, onSuccess }) {
          if (pendingRef.current || !usableSession) return;
          pendingRef.current = true;
          const token = ++requests.current.action;
          setPending(pendingKey);
          setNotice(null);
          const result = await executeBotCommand(commandClient, sessionId, line);
          if (token !== requests.current.action) return;
          if (result.kind === 'success') {
            setNotice({ kind: 'success', text: result.text || message(t, 'actions.working') });
            setAction(null);
            if (onSuccess) onSuccess();
            await loadMemories(memoryFilter);
            if (requests.current.action === token) await readStatus({ initial: false });
          } else {
            setNotice({ kind: 'error', text: result.text || message(t, 'error.unknown') });
          }
          if (token === requests.current.action) {
            pendingRef.current = false;
            setPending(null);
          }
        }

        function confirmCandidate(id) {
          void runMutation({ pendingKey: `confirm:${id}`, line: `/botcore confirm ${id}` });
        }

        function beginCorrect(item) {
          if (pendingRef.current) return;
          setNotice(null);
          setAction({ type: 'correct', id: item.id, text: item.text });
        }

        function beginForget(item) {
          if (pendingRef.current) return;
          setNotice(null);
          setAction({ type: 'forget', id: item.id, reason: '' });
        }

        function updateAction(field, value) {
          setAction((previous) => previous ? { ...previous, [field]: value } : previous);
        }

        function submitCorrection() {
          if (!action || action.type !== 'correct' || !action.text.trim()) return;
          void runMutation({ pendingKey: `correct:${action.id}`, line: `/botcore correct ${action.id} ${action.text.trim()}` });
        }

        function submitForget() {
          if (!action || action.type !== 'forget' || !action.reason.trim()) return;
          void runMutation({ pendingKey: `forget:${action.id}`, line: `/botcore forget ${action.id} ${action.reason.trim()}` });
        }

        async function submitSearch(event) {
          event.preventDefault();
          const query = searchText.trim();
          if (!query) return;
          const token = ++requests.current.search;
          setSearch({ phase: 'loading', query, items: [], raw: '', recognized: true });
          const result = await executeBotCommand(commandClient, sessionId, `/botcore search ${query}`);
          if (token !== requests.current.search) return;
          if (result.kind !== 'success') {
            setSearch({ phase: 'error', query, text: result.text || message(t, 'error.unknown'), items: [], raw: '', recognized: false });
            return;
          }
          setSearch({ phase: 'ready', query, ...parseMemoryList(result.text) });
        }

        function submitRemember(event) {
          event.preventDefault();
          const text = addText.trim();
          if (!text) return;
          void runMutation({
            pendingKey: 'add', line: `/botcore remember ${addKind} ${text}`,
            onSuccess: () => { setAddText(''); },
          });
        }

        if (!usableSession) return null;
        // Unbound conversations should not carry a persistent BotCore card.
        if (status.phase === 'loading' || status.phase === 'unbound') return null;

        if (status.phase === 'blocked' || status.phase === 'error') {
          const blocked = status.phase === 'blocked';
          return h('section', { 'data-botcore': 'panel', 'data-state': status.phase, 'aria-label': message(t, 'panel.aria'), style: styles.section },
            h('div', { style: styles.titleRow },
              h('h3', { style: styles.title }, message(t, blocked ? 'blocked.title' : 'error.title')),
              h('span', { style: styles.brand }, message(t, 'panel.brand')),
            ),
            h('div', { role: 'alert', style: { ...styles.notice, borderLeftColor: COLOR.error, marginTop: '8px' } }, status.text || message(t, 'error.unknown')),
            h('div', { style: { ...styles.actions, marginTop: '8px' } },
              h(Button, { primary: true, onClick: () => { void refreshAll(); } }, message(t, 'retry')),
            ),
          );
        }

        const bot = status.bot;
        const counts = status.counts || {};
        const lifecycle = status.lifecycle ?? (bot?.enabled ? 'served' : 'paused');
        const canWrite = bot?.enabled === true && lifecycle === 'served';
        const shownView = canWrite || view !== 'add' ? view : 'memories';
        const countLabels = ['active', 'candidate', 'superseded', 'forgotten']
          .filter((key) => Number.isFinite(counts[key]))
          .map((key) => `${message(t, `count.${key}`)} ${counts[key]}`);

        const tabs = h('div', { style: styles.tabs, role: 'tablist', 'aria-label': message(t, 'tabs.label') }, [
          ['memories', 'tabs.memories'], ['search', 'tabs.search'], ...(canWrite ? [['add', 'tabs.add']] : []),
        ].map(([id, key]) => h('button', {
          key: id, type: 'button', role: 'tab', 'aria-selected': shownView === id,
          disabled: pending !== null,
          onClick: () => selectView(id),
          style: { ...styles.tab, ...(shownView === id ? styles.tabActive : {}), ...(pending !== null ? { cursor: 'default' } : {}) },
        }, message(t, key))));

        let body = null;
        if (shownView === 'memories') {
          body = h(React.Fragment, null,
            h('div', { style: styles.filters, role: 'group', 'aria-label': message(t, 'filters.label') }, FILTERS.map((key) => h('button', {
              key, type: 'button', 'aria-pressed': memoryFilter === key, disabled: pending !== null,
              onClick: () => selectFilter(key),
              style: { ...styles.filter, ...(memoryFilter === key ? styles.filterActive : {}) },
            }, message(t, `filter.${key}`)))),
            h(MemoryList, {
              state: memories, t, pending, action, editable: canWrite,
              onConfirm: confirmCandidate, onCorrect: beginCorrect, onForget: beginForget,
              onUpdateAction: updateAction, onSubmitCorrection: submitCorrection, onSubmitForget: submitForget,
              onCancelAction: () => setAction(null),
            }),
          );
        } else if (shownView === 'search') {
          let searchOutput = null;
          if (search.phase === 'idle') searchOutput = h('div', { style: styles.muted }, message(t, 'search.hint'));
          else if (search.phase === 'loading') searchOutput = h('div', { style: styles.muted, role: 'status' }, message(t, 'search.searching'));
          else if (search.phase === 'error') searchOutput = h('div', { role: 'alert', style: { ...styles.notice, borderLeftColor: COLOR.error } }, search.text || message(t, 'error.unknown'));
          else {
            searchOutput = h(React.Fragment, null,
              h('div', { style: styles.muted }, `${message(t, 'search.results')} · “${search.query}”`),
              h(MemoryList, { state: search, t, pending, editable: false, emptyKey: 'search.empty' }),
            );
          }
          body = h(React.Fragment, null,
            h('form', { role: 'search', style: styles.inlineRow, onSubmit: submitSearch },
              h('input', {
                type: 'search', value: searchText, maxLength: 500, disabled: pending !== null,
                'aria-label': message(t, 'search.label'), placeholder: message(t, 'placeholder.search'),
                style: { ...styles.input, ...styles.inlineInput },
                onChange: (event) => setSearchText(event.target.value),
              }),
              h(Button, { type: 'submit', primary: true, disabled: pending !== null || search.phase === 'loading' || !searchText.trim() },
                search.phase === 'loading' ? message(t, 'search.searching') : message(t, 'search.submit')),
            ),
            searchOutput,
          );
        } else {
          body = h('form', { style: styles.form, onSubmit: submitRemember },
            h('label', { style: styles.field }, message(t, 'add.kindLabel'),
              h('select', {
                value: addKind, disabled: pending !== null, style: styles.input,
                onChange: (event) => setAddKind(event.target.value),
              }, KINDS.map((kind) => h('option', { key: kind, value: kind }, message(t, `kind.${kind}`)))),
            ),
            h('label', { style: styles.field }, message(t, 'add.textLabel'),
              h('textarea', {
                value: addText, rows: 3, maxLength: 4000, disabled: pending !== null,
                placeholder: message(t, 'placeholder.addText'), style: { ...styles.input, ...styles.textarea },
                onChange: (event) => setAddText(event.target.value),
              }),
            ),
            h('div', { style: styles.muted }, message(t, 'add.note')),
            h('div', { style: styles.actions },
              h(Button, { type: 'submit', primary: true, disabled: pending !== null || !addText.trim() },
                pending === 'add' ? message(t, 'add.saving') : message(t, 'add.submit')),
            ),
          );
        }

        return h('section', {
          'data-botcore': 'panel', 'data-state': 'ready', 'data-lifecycle': lifecycle, 'aria-label': message(t, 'panel.aria'),
          'aria-busy': status.refreshing ? 'true' : 'false', style: styles.section,
        },
          h('div', { style: styles.header },
            h('div', { style: styles.headerMain },
              h('div', { style: styles.titleRow },
                h('h3', { style: styles.title }, bot?.name || message(t, 'panel.title')),
                h('span', { style: styles.brand }, message(t, 'panel.brand')),
                bot ? h(Badge, { tone: canWrite ? COLOR.success : lifecycle === 'archived' ? COLOR.muted : COLOR.warn },
                  message(t, `bot.${lifecycle}`, message(t, canWrite ? 'bot.active' : 'bot.paused'))) : null,
              ),
              h('div', { style: styles.badges },
                bot ? h('span', { style: styles.muted }, bot.id) : null,
                ...countLabels.map((label) => h(Badge, { key: label, tone: COLOR.muted }, label)),
              ),
            ),
            h('button', {
              type: 'button', title: message(t, status.refreshing ? 'refreshing' : 'refresh'),
              'aria-label': message(t, status.refreshing ? 'refreshing' : 'refresh'),
              disabled: pending !== null, onClick: () => { void refreshAll(); },
              style: { ...styles.refresh, ...(pending !== null ? { opacity: 0.55, cursor: 'default' } : {}) },
            }, h('span', { 'aria-hidden': true }, '↻')),
          ),
          h('div', { style: styles.muted, marginTop: '5px' }, message(t, 'panel.scope')),
          tabs,
          h('div', { style: styles.body, role: 'tabpanel' },
            !canWrite ? h('div', {
              'data-botcore-readonly': 'true', role: 'status',
              style: { ...styles.notice, borderLeftColor: COLOR.warn, marginBottom: '8px' },
            }, message(t, 'readonly.notice')) : null,
            notice ? h('div', {
              role: notice.kind === 'error' ? 'alert' : 'status',
              style: { ...styles.notice, borderLeftColor: notice.kind === 'error' ? COLOR.error : COLOR.success },
            }, notice.text || message(t, notice.kind === 'error' ? 'error.unknown' : 'actions.working')) : null,
            body,
          ),
          status.raw ? h('details', { style: styles.details },
            h('summary', { style: styles.summary }, message(t, 'status.details')),
            h('pre', { style: styles.pre }, status.raw),
          ) : null,
        );
      }

      const STATUS_TONES = {
        served: COLOR.success,
        configured: COLOR.muted,
        paused: COLOR.warn,
        archived: COLOR.muted,
      };

      function statusTone(bot) {
        return STATUS_TONES[bot.status] ?? COLOR.muted;
      }

      function BotAdminCard({ bot, selected, onSelect, t, bindingsCount = 0 }) {
        const archived = bot.status === 'archived';
        const statusLabel = message(t, `admin.status.${bot.status}`, bot.status);
        const bindingsLabel = message(t, 'admin.bindingsCount');
        return h('button', {
          type: 'button', onClick: () => onSelect(bot.id), 'data-bot-id': bot.id, 'data-status': bot.status,
          'aria-pressed': selected,
          'aria-label': `${bot.displayName || bot.id} (${bot.id}) · ${statusLabel} · ${bindingsLabel}: ${bindingsCount}`,
          style: {
            ...styles.adminBotButton,
            ...(selected ? styles.adminBotButtonActive : {}),
            ...(archived ? styles.adminBotButtonArchived : {}),
          },
        },
          h('span', { 'aria-hidden': true, style: styles.adminBotMonogram }, botInitial(bot)),
          h('span', { style: styles.adminBotText },
            h('span', { style: styles.adminBotNameRow },
              h('span', { style: styles.adminBotName }, bot.displayName || bot.id),
              h('span', {
                title: statusLabel,
                'data-status-dot': bot.status,
                style: { ...styles.adminStatusDot, color: statusTone(bot) },
              }),
              h('span', {
                'data-status-text': bot.status,
                style: { ...styles.adminStatusText, color: statusTone(bot) },
              }, statusLabel),
            ),
            h('span', { style: styles.adminBotMeta, title: `${bot.id}${bot.workspace ? ` · ${bot.workspace}` : ''}` },
              `${bot.id}${bot.workspace ? ` · ${bot.workspace}` : ''}`),
          ),
          h('span', {
            'data-binding-count': bindingsCount,
            style: styles.adminCountPill,
            title: `${bindingsLabel}: ${bindingsCount}`,
          }, String(bindingsCount)),
        );
      }

      function BotAdminPanel({ rpcCall, t }) {
        const [state, setState] = useState({ phase: 'loading', snapshot: null, error: null });
        const [selectedId, setSelectedId] = useState(null);
        const [adminView, setAdminView] = useState('overview');
        const [editOpen, setEditOpen] = useState(false);
        const [notice, setNotice] = useState(null);
        const [busy, setBusy] = useState(null);
        const [confirmArchive, setConfirmArchive] = useState(false);
        const [createForm, setCreateForm] = useState({ id: '', displayName: '', imBotId: '', workspace: '', charter: '' });
        const [editForm, setEditForm] = useState({ displayName: '', imBotId: '', workspace: '', charter: '' });
        const [bindForm, setBindForm] = useState({ sessionId: '', botId: '' });
        const [deliveryTarget, setDeliveryTarget] = useState('');
        const [reason, setReason] = useState('');
        const [memoryFilter, setMemoryFilter] = useState('active');
        const [memories, setMemories] = useState({ phase: 'idle', items: [], raw: '', recognized: true });
        const [memoryPending, setMemoryPending] = useState(null);
        const [memoryAction, setMemoryAction] = useState(null);
        const [memoryNotice, setMemoryNotice] = useState(null);
        const [addKind, setAddKind] = useState('fact');
        const [addText, setAddText] = useState('');
        const [growth, setGrowth] = useState({ phase: 'idle', data: null, error: null });
        const mounted = useRef(true);
        const memoryRequest = useRef(0);
        const growthRequest = useRef(0);
        const adminTabRefs = useRef({});

        useEffect(() => {
          memoryRequest.current += 1;
          growthRequest.current += 1;
          return () => { memoryRequest.current += 1; growthRequest.current += 1; };
        }, []);

        useEffect(() => {
          mounted.current = true;
          return () => { mounted.current = false; };
        }, []);

        const applySnapshot = (value) => {
          const snapshot = normalizeBotSnapshot(value);
          if (!snapshot) {
            setState({ phase: 'error', snapshot: null, error: message(t, 'admin.error.malformed') });
            return null;
          }
          setState({ phase: 'ready', snapshot, error: null });
          setSelectedId((previous) => {
            if (previous && snapshot.bots.some((bot) => bot.id === previous)) return previous;
            return snapshot.bots[0]?.id ?? null;
          });
          return snapshot;
        };

        const failWith = (error) => {
          setNotice({ kind: 'error', text: adminErrorText(t, error) });
        };

        const run = async (method, payload, { success } = {}) => {
          setBusy(method);
          try {
            const result = await rpcCall(method, payload);
            if (!mounted.current) return null;
            if (!result?.ok) {
              failWith(result?.error ?? {});
              return null;
            }
            const snapshot = applySnapshot(result.value);
            if (snapshot && success) setNotice({ kind: 'success', text: success });
            return snapshot;
          } catch (error) {
            if (mounted.current) {
              if (error?.name === 'AbortError') return null;
              failWith({ code: 'botcore-admin/unreachable', message: String(error?.message ?? error) });
            }
            return null;
          } finally {
            if (mounted.current) setBusy(null);
          }
        };

        const load = async () => {
          setState({ phase: 'loading', snapshot: null, error: null });
          await run('snapshot');
        };

        useEffect(() => { void load(); }, []);

        const loadMemories = async (botId, filter) => {
          const token = ++memoryRequest.current;
          setMemories({ phase: 'loading', items: [], raw: '', recognized: true });
          try {
            const result = await rpcCall('memories', { botId, status: filter, limit: 50 });
            if (!mounted.current || token !== memoryRequest.current) return;
            if (!result?.ok) {
              setMemories({ phase: 'error', text: adminErrorText(t, result?.error ?? {}), items: [], raw: '', recognized: false });
              return;
            }
            const items = Array.isArray(result.value?.items) ? result.value.items : [];
            setMemories({ phase: 'ready', items, raw: '', recognized: true });
          } catch (error) {
            if (mounted.current && token === memoryRequest.current) {
              setMemories({ phase: 'error', text: String(error?.message ?? error), items: [], raw: '', recognized: false });
            }
          }
        };

        const loadGrowth = async (botId) => {
          const token = ++growthRequest.current;
          setGrowth({ phase: 'loading', data: null, error: null });
          try {
            const result = await rpcCall('growth', { botId });
            if (!mounted.current || token !== growthRequest.current) return;
            if (!result?.ok) {
              setGrowth({ phase: 'error', data: null, error: adminErrorText(t, result?.error ?? {}) });
              return;
            }
            setGrowth({ phase: 'ready', data: result.value ?? null, error: null });
          } catch (error) {
            if (mounted.current && token === growthRequest.current) setGrowth({ phase: 'error', data: null, error: String(error?.message ?? error) });
          }
        };

        useEffect(() => {
          setMemoryAction(null);
          setMemoryNotice(null);
          if (!selectedId) {
            memoryRequest.current += 1;
            setMemories({ phase: 'idle', items: [], raw: '', recognized: true });
            return;
          }
          void loadMemories(selectedId, memoryFilter);
        }, [selectedId, memoryFilter]);

        useEffect(() => {
          if (!selectedId) {
            growthRequest.current += 1;
            setGrowth({ phase: 'idle', data: null, error: null });
            return;
          }
          void loadGrowth(selectedId);
        }, [selectedId]);

        const runMemory = async (pendingKey, method, payload, successText) => {
          setMemoryPending(pendingKey);
          setMemoryNotice(null);
          try {
            const result = await rpcCall(method, payload);
            if (!mounted.current) return null;
            if (!result?.ok) {
              setMemoryNotice({ kind: 'error', text: adminErrorText(t, result?.error ?? {}) });
              return null;
            }
            setMemoryNotice({ kind: 'success', text: successText });
            return result.value ?? {};
          } catch (error) {
            if (mounted.current) {
              setMemoryNotice({ kind: 'error', text: adminErrorText(t, { code: 'botcore-admin/unreachable', message: String(error?.message ?? error) }) });
            }
            return null;
          } finally {
            if (mounted.current) setMemoryPending(null);
          }
        };

        const reloadMemories = async () => {
          if (selectedId) await loadMemories(selectedId, memoryFilter);
        };

        const confirmMemoryRecord = async (memoryId) => {
          if (memoryPending !== null || !selectedId) return;
          const saved = await runMemory(`confirm:${memoryId}`, 'memoryConfirm', { botId: selectedId, memoryId },
            message(t, 'admin.memory.confirmed'));
          if (saved) await reloadMemories();
        };

        const beginMemoryCorrect = (item) => {
          if (memoryPending !== null) return;
          setMemoryNotice(null);
          setMemoryAction({ type: 'correct', id: item.id, text: item.text });
        };

        const beginMemoryForget = (item) => {
          if (memoryPending !== null) return;
          setMemoryNotice(null);
          setMemoryAction({ type: 'forget', id: item.id, reason: '' });
        };

        const updateMemoryAction = (field, value) => {
          setMemoryAction((previous) => (previous ? { ...previous, [field]: value } : previous));
        };

        const submitMemoryCorrection = async () => {
          if (memoryPending !== null || !selectedId || memoryAction?.type !== 'correct') return;
          const text = memoryAction.text.trim();
          if (!text) return;
          const saved = await runMemory(`correct:${memoryAction.id}`, 'memoryCorrect',
            { botId: selectedId, memoryId: memoryAction.id, text }, message(t, 'admin.memory.corrected'));
          if (saved) {
            setMemoryAction(null);
            await reloadMemories();
          }
        };

        const submitMemoryForget = async () => {
          if (memoryPending !== null || !selectedId || memoryAction?.type !== 'forget') return;
          const reason = memoryAction.reason.trim();
          if (!reason) return;
          const saved = await runMemory(`forget:${memoryAction.id}`, 'memoryForget',
            { botId: selectedId, memoryId: memoryAction.id, reason }, message(t, 'admin.memory.forgotten'));
          if (saved) {
            setMemoryAction(null);
            await reloadMemories();
          }
        };

        const submitMemoryAdd = async (event) => {
          event.preventDefault();
          if (memoryPending !== null || !selectedId) return;
          const text = addText.trim();
          if (!text) {
            setMemoryNotice({ kind: 'error', text: message(t, 'admin.memory.add.required') });
            return;
          }
          const saved = await runMemory('add', 'memoryAdd', { botId: selectedId, kind: addKind, text },
            message(t, 'admin.memory.add.saved'));
          if (saved) {
            setAddText('');
            await reloadMemories();
          }
        };

        const snapshot = state.snapshot;
        const bots = snapshot?.bots ?? [];
        const selected = bots.find((bot) => bot.id === selectedId) ?? null;

        useEffect(() => {
          // Drafts belong to the Bot that was selected when they were typed.
          // Switch identity and view together so a late submit cannot leak them
          // into a different Bot.
          setBindForm({ sessionId: '', botId: '' });
          setAddText('');
          setAddKind('fact');
          setEditOpen(false);
        }, [selectedId]);

        useEffect(() => {
          if (!selected && ['sessions', 'memory', 'growth'].includes(adminView)) setAdminView('overview');
        }, [selectedId, adminView, state.phase]);

        useEffect(() => {
          if (!selected) return;
          setEditForm({ displayName: selected.displayName ?? '', imBotId: selected.imBotId ?? '', workspace: selected.workspace ?? '', charter: selected.charter ?? '' });
          setReason('');
          setConfirmArchive(false);
          setDeliveryTarget((snapshot?.deliveryTargets?.targets ?? {})[selected.id] ?? '');
        }, [selectedId, selected?.updatedAt, snapshot?.deliveryTargets?.revision]);

        if (state.phase === 'loading') {
          return h('div', { style: { ...styles.muted, padding: '16px 0' }, role: 'status' }, message(t, 'admin.loading'));
        }
        if (state.phase === 'error') {
          return h('div', { role: 'alert', style: { ...styles.notice, borderLeftColor: COLOR.error } },
            h('p', { style: styles.errorTitle }, message(t, 'admin.error.title')),
            h('div', null, state.error || message(t, 'admin.error.unknown')),
            h('div', { style: { marginTop: '8px' } },
              h(Button, { onClick: () => { setNotice(null); void load(); } }, message(t, 'retry'))),
          );
        }

        const canBind = bots.filter((bot) => bot.status !== 'archived');
        const bindable = canBind.length > 0;

        const stat = (key, value, label) => h('div', { key, style: styles.adminStat },
          h('span', { style: styles.adminStatValue }, value),
          h('span', { style: styles.adminStatLabel }, label));
        const header = h('header', { style: styles.adminHero },
          h('div', { style: styles.adminHeroText },
            h('div', { style: styles.adminEyebrow }, message(t, 'admin.eyebrow')),
            h('div', { style: styles.adminHeroTitleRow },
              h('h2', { style: styles.adminHeroTitle }, message(t, 'admin.title')),
              h('span', { style: styles.brand }, 'BotCore'),
            ),
            h('div', { style: styles.muted }, message(t, 'admin.subtitle')),
          ),
          h('div', { style: styles.adminHeroSide },
            h('div', { style: styles.actions },
              h(Button, {
                primary: true, disabled: busy !== null,
                onClick: () => { setAdminView('create'); setNotice(null); },
              }, '+ ' + message(t, 'admin.new')),
              h(Button, { onClick: () => void run('refresh', {}, { success: message(t, 'admin.refreshed') }), disabled: busy !== null },
                busy === 'refresh' ? message(t, 'admin.refreshing') : '↻ ' + message(t, 'refresh')),
            ),
            h('div', { style: styles.adminStats },
              stat('revision', snapshot?.revision ?? '—', message(t, 'admin.revision')),
              stat('bots', bots.length, message(t, 'admin.count')),
              stat('served', bots.filter((bot) => bot.status === 'served').length, message(t, 'admin.status.served')),
              stat('bindings', snapshot?.bindings?.length ?? 0, message(t, 'admin.bindingsCount')),
            ),
          ),
        );

        const noticeBar = notice ? h('div', {
          role: notice.kind === 'error' ? 'alert' : 'status', 'data-botcore-admin-notice': notice.kind,
          style: { ...styles.notice, borderLeftColor: notice.kind === 'error' ? COLOR.error : COLOR.success },
        }, notice.text) : null;

        const botList = h('div', { style: styles.adminBotList, 'aria-label': message(t, 'admin.list.title'), role: 'group' },
          bots.length === 0
            ? h('div', { style: { ...styles.muted, padding: '12px 4px' } }, message(t, 'admin.list.empty'))
            : bots.map((bot) => h(BotAdminCard, {
                key: bot.id, bot, selected: bot.id === selectedId, t,
                bindingsCount: adminBindingsSummary(snapshot?.bindings, bot.id).owned.length,
                onSelect: (id) => {
                  setSelectedId(id); setNotice(null);
                  if (adminView === 'create' || adminView === 'guide') setAdminView('overview');
                },
              })));

        const sidebar = h('aside', { style: styles.adminSidebar, 'data-botcore-admin': 'bots' },
          h('div', { style: styles.adminSidebarHead },
            h('div', { style: styles.titleRow },
              h('h3', { style: styles.adminSectionLabel }, message(t, 'admin.list.title')),
              h('span', { style: styles.adminCountPill }, String(bots.length)),
            ),
            h(Button, {
              ariaLabel: message(t, 'admin.new'),
              style: { padding: '3px 8px', fontSize: '11px' },
              onClick: () => { setAdminView('create'); setNotice(null); },
            }, '+'),
          ),
          botList,
        );

        const editSection = h('section', {
          style: styles.adminBlock, 'data-botcore-admin': 'edit',
          'data-open': selected && editOpen ? 'true' : 'false',
        },
          h('div', { style: { ...styles.titleRow, justifyContent: 'space-between' } },
            h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.edit.title')),
            selected ? h('button', {
              type: 'button', 'data-botcore-edit-toggle': 'true',
              'aria-expanded': editOpen, 'aria-controls': 'botcore-edit-body',
              onClick: () => setEditOpen((open) => !open),
              style: { ...styles.button, padding: '3px 9px', fontSize: '11px' },
            }, message(t, editOpen ? 'admin.edit.close' : 'admin.edit.open')) : null,
          ),
          !selected
            ? h('div', { style: { ...styles.muted, marginTop: '6px' } }, message(t, 'admin.edit.hint'))
            : h('div', { id: 'botcore-edit-body' },
              !editOpen
                ? h('div', { style: { ...styles.muted, marginTop: '6px' } }, message(t, 'admin.edit.collapsedHint'))
                : h('form', {
              style: styles.form, onSubmit: async (event) => {
                event.preventDefault();
                if (selected.status === 'archived') return;
                if (!editForm.displayName.trim()) { setNotice({ kind: 'error', text: message(t, 'admin.edit.requiredName') }); return; }
                const workspace = editForm.workspace.trim();
                if (!workspace) { setNotice({ kind: 'error', text: message(t, 'admin.edit.requiredWorkspace') }); return; }
                const payload = { botId: selected.id, displayName: editForm.displayName };
                if (editForm.charter !== (selected.charter ?? '')) payload.charter = editForm.charter;
                if (editForm.imBotId.trim() && editForm.imBotId.trim() !== selected.imBotId) payload.imBotId = editForm.imBotId.trim();
                if (workspace !== (selected.workspace ?? '')) payload.workspace = workspace;
                const saved = await run('update', payload, { success: message(t, 'admin.edit.saved') });
                if (saved) setEditOpen(false);
                if (saved && Object.keys(payload).length === 1) setNotice({ kind: 'success', text: message(t, 'admin.edit.unchanged') });
              },
            },
              h('label', { style: styles.field }, message(t, 'admin.edit.idLabel'),
                h('input', { style: styles.input, value: selected.id, readOnly: true, disabled: true })),
              h('label', { style: styles.field }, message(t, 'admin.edit.displayName'),
                h('input', {
                  style: styles.input, value: editForm.displayName, maxLength: 80, disabled: busy !== null || selected.status === 'archived',
                  placeholder: message(t, 'admin.edit.placeholderDisplayName'),
                  onChange: (event) => setEditForm({ ...editForm, displayName: event.target.value }),
                })),
              h('label', { style: styles.field }, message(t, 'admin.edit.imBotId'),
                h('input', {
                  style: styles.input, value: editForm.imBotId, maxLength: 128, disabled: busy !== null || selected.status === 'archived',
                  placeholder: message(t, 'admin.edit.placeholderIm'),
                  onChange: (event) => setEditForm({ ...editForm, imBotId: event.target.value }),
                })),
              h('label', { style: styles.field }, message(t, 'admin.edit.workspace'),
                h('input', {
                  style: styles.input, value: editForm.workspace, maxLength: 512, disabled: busy !== null || selected.status === 'archived',
                  placeholder: message(t, 'admin.edit.placeholderWorkspace'),
                  onChange: (event) => setEditForm({ ...editForm, workspace: event.target.value }),
                })),
              h('div', { style: styles.muted }, message(t, 'admin.edit.workspaceHint')),
              h('label', { style: styles.field }, message(t, 'admin.edit.charter'),
                h('textarea', {
                  style: { ...styles.input, ...styles.textarea }, rows: 5, maxLength: 4000,
                  value: editForm.charter, disabled: busy !== null || selected.status === 'archived',
                  placeholder: message(t, 'admin.edit.placeholderCharter'),
                  onChange: (event) => setEditForm({ ...editForm, charter: event.target.value }),
                })),
              selected.status === 'archived'
                ? h('div', { style: { ...styles.notice, borderLeftColor: COLOR.muted } }, message(t, 'admin.edit.archived'))
                : h('div', { style: styles.actions },
                  h(Button, { type: 'submit', primary: true, disabled: busy !== null },
                    busy === 'update' ? message(t, 'admin.edit.saving') : message(t, 'admin.edit.save')),
                ),
            )),
        );

        const controlSection = !selected || selected.status === 'archived' ? null : h('section', {
          style: styles.adminBlock, 'data-botcore-admin': 'control',
        },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.control.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.control.startNote')),
          h('label', { style: { ...styles.field, marginTop: '8px' } }, message(t, 'admin.control.reasonLabel'),
            h('input', {
              style: styles.input, value: reason, maxLength: 240, disabled: busy !== null,
              placeholder: message(t, 'admin.control.placeholderReason'),
              onChange: (event) => setReason(event.target.value),
            })),
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            selected.status === 'paused'
              ? h(Button, { primary: true, disabled: busy !== null, onClick: () => void run('resume', { botId: selected.id }, { success: message(t, 'admin.control.resumed') }) },
                busy === 'resume' ? message(t, 'admin.control.resuming') : message(t, 'admin.control.resume'))
              : h(Button, {
                disabled: busy !== null,
                onClick: () => void run('pause', { botId: selected.id, ...(reason.trim() ? { reason: reason.trim() } : {}) }, { success: message(t, 'admin.control.paused') }),
              }, busy === 'pause' ? message(t, 'admin.control.pausing') : message(t, 'admin.control.pause')),
            confirmArchive
              ? h(Button, {
                disabled: busy !== null,
                onClick: () => void run('archive', { botId: selected.id, ...(reason.trim() ? { reason: reason.trim() } : {}) }, { success: message(t, 'admin.control.archived') }),
              }, busy === 'archive' ? message(t, 'admin.control.archiving') : message(t, 'admin.control.archiveConfirm'))
              : h(Button, { disabled: busy !== null, onClick: () => setConfirmArchive(true) }, message(t, 'admin.control.archive')),
          ),
          h('div', { style: { ...styles.muted, marginTop: '8px' } }, message(t, 'admin.control.archiveWarning')),
        );

        const createSection = h('section', { style: styles.adminBlock },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.create.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.create.hint')),
          h('form', {
            style: styles.form, onSubmit: async (event) => {
              event.preventDefault();
              const id = createForm.id.trim();
              if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || !createForm.displayName.trim()) {
                setNotice({ kind: 'error', text: message(t, !createForm.displayName.trim() ? 'admin.create.required' : 'admin.create.invalidId') });
                return;
              }
              const payload = { id, displayName: createForm.displayName };
              if (createForm.imBotId.trim()) payload.imBotId = createForm.imBotId.trim();
              if (createForm.workspace.trim()) payload.workspace = createForm.workspace.trim();
              if (createForm.charter.trim()) payload.charter = createForm.charter;
              const created = await run('create', payload, { success: message(t, 'admin.create.created') });
              if (created) {
                setCreateForm({ id: '', displayName: '', imBotId: '', workspace: '', charter: '' });
                setSelectedId(id);
                setAdminView('overview');
              }
            },
          },
            h('div', { style: styles.inlineRow },
              h('label', { style: { ...styles.field, ...styles.inlineInput } }, message(t, 'admin.create.id'),
                h('input', {
                  style: styles.input, value: createForm.id, maxLength: 64, disabled: busy !== null,
                  placeholder: message(t, 'admin.create.placeholderId'),
                  onChange: (event) => setCreateForm({ ...createForm, id: event.target.value }),
                })),
              h('label', { style: { ...styles.field, ...styles.inlineInput } }, message(t, 'admin.create.displayName'),
                h('input', {
                  style: styles.input, value: createForm.displayName, maxLength: 80, disabled: busy !== null,
                  placeholder: message(t, 'admin.create.placeholderDisplayName'),
                  onChange: (event) => setCreateForm({ ...createForm, displayName: event.target.value }),
                })),
              h('label', { style: { ...styles.field, ...styles.inlineInput } }, message(t, 'admin.create.imBotId'),
                h('input', {
                  style: styles.input, value: createForm.imBotId, maxLength: 128, disabled: busy !== null,
                  placeholder: message(t, 'admin.create.placeholderIm'),
                  onChange: (event) => setCreateForm({ ...createForm, imBotId: event.target.value }),
                })),
            ),
            h('div', { style: styles.muted }, message(t, 'admin.create.idNote')),
            h('label', { style: styles.field }, message(t, 'admin.create.workspace'),
              h('input', {
                style: styles.input, value: createForm.workspace, maxLength: 512, disabled: busy !== null,
                placeholder: message(t, 'admin.create.placeholderWorkspace'),
                onChange: (event) => setCreateForm({ ...createForm, workspace: event.target.value }),
              })),
            h('div', { style: styles.muted }, message(t, 'admin.create.workspaceNote')),
            h('label', { style: styles.field }, message(t, 'admin.create.charter'),
              h('textarea', {
                style: { ...styles.input, ...styles.textarea }, rows: 4, maxLength: 4000,
                value: createForm.charter, disabled: busy !== null,
                placeholder: message(t, 'admin.create.placeholderCharter'),
                onChange: (event) => setCreateForm({ ...createForm, charter: event.target.value }),
              })),
            h('div', { style: styles.actions },
              h(Button, { type: 'submit', primary: true, disabled: busy !== null },
                busy === 'create' ? message(t, 'admin.create.creating') : message(t, 'admin.create.submit'))),
          ),
        );

        const bindSummary = adminBindingsSummary(snapshot?.bindings, selectedId);
        const bindTargetId = bindForm.botId || (selected && selected.status !== 'archived' ? selected.id : (bindable ? canBind[0].id : ''));
        const bindSection = h('section', { style: styles.adminBlock, 'data-botcore-admin': 'bind' },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.bind.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.bind.hint')),
          h('form', {
            style: styles.form, onSubmit: async (event) => {
              event.preventDefault();
              const sessionId = bindForm.sessionId.trim();
              const botId = bindTargetId;
              if (!sessionId || !botId) { setNotice({ kind: 'error', text: message(t, 'admin.bind.invalid') }); return; }
              const bound = await run('bind', { sessionId, botId }, { success: message(t, 'admin.bind.bound') });
              if (bound) setBindForm({ sessionId: '', botId });
            },
          },
            h('div', { style: styles.inlineRow },
              h('label', { style: { ...styles.field, ...styles.inlineInput } }, message(t, 'admin.bind.session'),
                h('input', {
                  style: styles.input, value: bindForm.sessionId, maxLength: 512, disabled: busy !== null,
                  placeholder: message(t, 'admin.bind.placeholderSession'),
                  onChange: (event) => setBindForm({ ...bindForm, sessionId: event.target.value }),
                })),
              h('label', { style: { ...styles.field, ...styles.inlineInput } }, message(t, 'admin.bind.bot'),
                h('select', {
                  style: styles.input, value: bindTargetId, disabled: busy !== null || !bindable,
                  onChange: (event) => setBindForm({ ...bindForm, botId: event.target.value }),
                },
                  h('option', { value: '' }, '—'),
                  canBind.map((bot) => h('option', { key: bot.id, value: bot.id }, `${bot.displayName} (${bot.id})`)),
                )),
              h('div', { style: { ...styles.field, flex: '0 0 auto' } }, ' ',
                h(Button, { type: 'submit', primary: true, disabled: busy !== null || !bindable },
                  busy === 'bind' ? message(t, 'admin.bind.binding') : message(t, 'admin.bind.submit'))),
            ),
            !bindable ? h('div', { ...{ style: styles.muted } }, message(t, 'admin.bind.none')) : null,
          ),
          h('div', { style: styles.adminDivider }),
          h('div', { style: styles.titleRow },
            h('h4', { style: { ...styles.adminSubheading, margin: 0 } }, message(t, 'admin.bind.current')),
            h('span', { style: styles.adminCountPill }, String(bindSummary.owned.length)),
            selected ? h('span', { style: { ...styles.muted, marginLeft: 'auto', overflowWrap: 'anywhere' } }, `${selected.displayName} (${selected.id})`) : null,
          ),
          h('div', { style: { ...styles.muted, marginTop: '2px' } }, message(t, 'admin.bind.focusHint')),
          !selected
            ? h('div', { style: { ...styles.muted, marginTop: '6px' } }, message(t, 'admin.empty.select'))
            : bindSummary.owned.length === 0
              ? h('div', { style: { ...styles.muted, marginTop: '6px' } }, message(t, 'admin.bind.noneForBot'))
              : h('ul', { style: styles.adminBindingList }, bindSummary.owned.map((binding) => h('li', {
                key: binding.sessionId, style: styles.adminBindingRow, 'data-binding-bot': binding.botId,
              },
                h('span', { style: { ...styles.adminMonoEllipsis, flex: '1 1 auto', minWidth: 0 }, title: binding.sessionId }, binding.sessionId),
                h(Button, {
                  disabled: busy !== null,
                  style: { flex: '0 0 auto', padding: '3px 8px', fontSize: '11px' },
                  onClick: () => void run('unbind', { sessionId: binding.sessionId }, { success: message(t, 'admin.bind.bindingRemoved') }),
                }, busy === 'unbind' ? message(t, 'admin.bind.unbinding') : message(t, 'admin.bind.unbind')),
              ))),
          bindSummary.otherCount > 0
            ? h('div', { style: { ...styles.muted, marginTop: '8px' }, 'data-botcore-other-bindings': bindSummary.otherCount },
              `${message(t, 'admin.bind.other')}: ${bindSummary.otherCount}`)
            : null,
        );

        const selectedPin = selected ? snapshot?.deliveryTargets?.targets?.[selected.id] ?? null : null;
        const deliverySection = h('section', { style: styles.adminBlock, 'data-botcore-admin': 'delivery' },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.delivery.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.delivery.hint')),
          !selected
            ? h('div', { style: { ...styles.muted, marginTop: '8px' }, role: 'status' }, message(t, 'admin.delivery.select'))
            : !snapshot?.deliveryTargets
              ? h('div', { style: { ...styles.notice, borderLeftColor: COLOR.muted, marginTop: '8px' }, role: 'status' }, message(t, 'admin.delivery.unavailable'))
              : selected.status === 'archived'
                ? h('div', { style: { ...styles.notice, borderLeftColor: COLOR.muted, marginTop: '8px' }, role: 'status' }, message(t, 'admin.delivery.archived'))
                : h(React.Fragment, null,
                  h('div', { style: { ...styles.muted, marginTop: '8px', overflowWrap: 'anywhere' }, 'data-botcore-delivery-current': selectedPin ? 'pinned' : 'none' },
                    h('strong', null, `${message(t, 'admin.delivery.current')}: `),
                    selectedPin ? h('code', { style: styles.itemId, title: selectedPin }, selectedPin) : message(t, 'admin.delivery.none')),
                  h('form', {
                    style: styles.form, onSubmit: async (event) => {
                      event.preventDefault();
                      const targetId = deliveryTarget.trim();
                      if (!targetId) { setNotice({ kind: 'error', text: message(t, 'admin.delivery.required') }); return; }
                      const saved = await run('deliveryTarget', { botId: selected.id, targetId }, { success: message(t, 'admin.delivery.saved') });
                      if (saved) setDeliveryTarget(targetId);
                    },
                  },
                    h('label', { style: styles.field }, message(t, 'admin.delivery.label'),
                      h('input', {
                        style: styles.input, value: deliveryTarget, maxLength: 128, disabled: busy !== null,
                        placeholder: message(t, 'admin.delivery.placeholder'),
                        onChange: (event) => setDeliveryTarget(event.target.value),
                      })),
                    h('div', { style: styles.actions },
                      h(Button, { type: 'submit', primary: true, disabled: busy !== null || !deliveryTarget.trim() },
                        busy === 'deliveryTarget' ? message(t, 'admin.delivery.saving') : message(t, 'admin.delivery.save')),
                      h(Button, {
                        disabled: busy !== null || !selectedPin,
                        onClick: async () => {
                          const saved = await run('clearDeliveryTarget', { botId: selected.id }, { success: message(t, 'admin.delivery.cleared') });
                          if (saved) setDeliveryTarget('');
                        },
                      }, busy === 'clearDeliveryTarget' ? message(t, 'admin.delivery.clearing') : message(t, 'admin.delivery.clear')),
                    ),
                  ),
                ),
        );

        const usageSection = h('section', { style: styles.adminBlock, 'data-botcore-admin': 'usage' },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.usage.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.usage.hint')),
          h('ol', { style: { ...styles.muted, margin: '6px 0 0', paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '4px' } },
            ['admin.usage.step1', 'admin.usage.step2', 'admin.usage.step3', 'admin.usage.step4'].map((key) =>
              h('li', { key }, message(t, key)))),
        );

        const memoryNoticeBar = memoryNotice ? h('div', {
          role: memoryNotice.kind === 'error' ? 'alert' : 'status', 'data-botcore-admin-notice': memoryNotice.kind,
          style: { ...styles.notice, borderLeftColor: memoryNotice.kind === 'error' ? COLOR.error : COLOR.success },
        }, memoryNotice.text) : null;

        const memoryFilterBar = h('div', { style: styles.filters, role: 'group', 'aria-label': message(t, 'admin.memory.filter') },
          ['active', 'candidate', 'superseded', 'forgotten', 'all'].map((key) => h('button', {
            key, type: 'button', 'aria-pressed': memoryFilter === key, disabled: memoryPending !== null,
            onClick: () => { if (memoryPending === null && memoryFilter !== key) setMemoryFilter(key); },
            style: { ...styles.filter, ...(memoryFilter === key ? styles.filterActive : {}), ...(memoryPending !== null ? { cursor: 'default' } : {}) },
          }, message(t, `admin.memory.status.${key}`))));

        const memorySection = h('section', { style: styles.adminBlock, 'data-botcore-admin': 'memory' },
          h('div', { style: styles.titleRow },
            h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.memory.title')),
            selected ? h(Badge, { tone: COLOR.muted }, selected.displayName || selected.id) : null,
          ),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.memory.hint')),
          !selected
            ? h('div', { style: { ...styles.muted, marginTop: '8px' }, role: 'status' }, message(t, 'admin.memory.select'))
            : h(React.Fragment, null,
              selected.status === 'archived'
                ? h('div', { style: { ...styles.notice, borderLeftColor: COLOR.muted, marginTop: '8px' }, role: 'status' }, message(t, 'admin.memory.archived'))
                : null,
              h('div', { style: { marginTop: '8px' } }, memoryFilterBar),
              h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' } },
                memoryNoticeBar,
                h(MemoryList, {
                  state: memories, t, pending: memoryPending, action: memoryAction,
                  editable: selected.status !== 'archived',
                  onConfirm: confirmMemoryRecord, onCorrect: beginMemoryCorrect, onForget: beginMemoryForget,
                  onUpdateAction: updateMemoryAction, onSubmitCorrection: submitMemoryCorrection,
                  onSubmitForget: submitMemoryForget, onCancelAction: () => setMemoryAction(null),
                  emptyKey: 'admin.memory.empty',
                }),
              ),
              selected.status === 'archived'
                ? null
                : h('form', { style: { ...styles.form, marginTop: '10px' }, onSubmit: submitMemoryAdd },
                  h('div', { style: styles.title }, message(t, 'admin.memory.add.title')),
                  h('label', { style: styles.field }, message(t, 'admin.memory.add.kind'),
                    h('select', {
                      style: styles.input, value: addKind, disabled: memoryPending !== null,
                      onChange: (event) => setAddKind(event.target.value),
                    }, KINDS.map((kind) => h('option', { key: kind, value: kind }, message(t, `kind.${kind}`, kind))))),
                  h('label', { style: styles.field }, message(t, 'admin.memory.add.text'),
                    h('textarea', {
                      style: { ...styles.input, ...styles.textarea }, rows: 3, maxLength: 4000, value: addText,
                      disabled: memoryPending !== null, placeholder: message(t, 'admin.memory.add.placeholder'),
                      onChange: (event) => setAddText(event.target.value),
                    })),
                  h('div', { style: styles.actions },
                    h(Button, { type: 'submit', primary: true, disabled: memoryPending !== null || !addText.trim() },
                      memoryPending === 'add' ? message(t, 'admin.memory.add.saving') : message(t, 'admin.memory.add.submit')),
                  ),
                ),
            ),
        );

        const growthItems = (items, render) => items.length === 0
          ? h('div', { style: styles.muted }, message(t, 'admin.growth.empty'))
          : h('ul', { style: styles.list }, items.map((item, index) => h('li', { key: item?.id ?? index, style: styles.item },
              render(item))));

        const growthBody = growth.phase === 'loading'
          ? h('div', { style: styles.muted, role: 'status' }, message(t, 'admin.growth.loading'))
          : growth.phase === 'error'
            ? h('div', { role: 'alert', style: { ...styles.notice, borderLeftColor: COLOR.error } },
              `${message(t, 'admin.growth.error')} ${growth.error || message(t, 'admin.error.unknown')}`)
            : growth.data
              ? h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '10px' } },
                growth.data.outreachMuted
                  ? h('div', { style: { ...styles.notice, borderLeftColor: COLOR.warn }, role: 'status' }, message(t, 'admin.growth.muted'))
                  : null,
                growth.data.review
                  ? h('div', { style: styles.muted, 'data-botcore-growth': 'review' },
                    `${growth.data.review.totalTurns} ${message(t, 'admin.growth.review.turns')} · ${growth.data.review.totalReflections} ${message(t, 'admin.growth.review.reflections')} · ${message(t, 'admin.growth.review.since')} ${growth.data.review.turnsSinceReflection}`)
                  : null,
                growth.data.autoReview
                  ? h('div', { style: styles.muted, 'data-botcore-growth': 'auto-review' },
                    `${message(t, 'admin.growth.autoReview')}: ${message(t, growth.data.autoReview.lastStatus ? `admin.growth.autoReview.${growth.data.autoReview.lastStatus}` : 'admin.growth.autoReview.none', growth.data.autoReview.lastStatus ?? '')} · ${growth.data.autoReview.totalReviews} ${message(t, 'admin.growth.autoReview.reviews')} · ${growth.data.autoReview.totalProfileReviews} ${message(t, 'admin.growth.autoReview.profileReviews')} · ${growth.data.autoReview.totalProfileItems} ${message(t, 'admin.growth.autoReview.profileItems')}`)
                  : null,
                growth.data.autoReflection
                  ? h('div', { style: styles.muted, 'data-botcore-growth': 'auto-reflection' },
                    `${message(t, 'admin.growth.autoReflection')}: ${message(t, growth.data.autoReflection.enabled ? 'admin.growth.autoReflection.on' : 'admin.growth.autoReflection.off')}${growth.data.autoReflection.enabled && growth.data.autoReflection.everyTurns ? ` · ${message(t, 'admin.growth.autoReflection.everyPrefix')} ${growth.data.autoReflection.everyTurns} ${message(t, 'admin.growth.autoReflection.everySuffix')}` : ''}`)
                  : null,
                (() => {
                  const categories = ['preference', 'goal', 'need', 'communication', 'boundary', 'context'];
                  const profiles = Array.isArray(growth.data.profiles) ? growth.data.profiles : [];
                  const budget = growth.data.profileBudget;
                  return h('div', { 'data-botcore-profile': 'list' },
                    h('div', { style: { ...styles.titleRow, justifyContent: 'space-between', gap: '8px', marginBottom: '5px' } },
                      h('div', { style: styles.title }, message(t, 'admin.growth.profiles')),
                      budget
                        ? h('span', { style: styles.muted, 'data-botcore-profile-budget': `${budget.used}/${budget.limit}` },
                          `${message(t, 'admin.growth.profile.budget')} ${budget.used}/${budget.limit} ${message(t, 'admin.growth.profile.chars')} · ${profiles.length} ${message(t, 'admin.growth.profile.items')}`)
                        : null),
                    profiles.length === 0
                      ? h('div', { style: styles.muted }, message(t, 'admin.growth.profile.empty'))
                      : categories.map((category) => {
                        const group = profiles.filter((item) => item?.category === category);
                        if (!group.length) return null;
                        return h('div', { key: category, 'data-botcore-profile-category': category, style: { marginTop: '7px' } },
                          h('div', { style: { ...styles.adminSubheading, marginBottom: '4px' } }, message(t, `admin.growth.profile.${category}`, category)),
                          growthItems(group, (item) =>
                            h(React.Fragment, null,
                              h('div', { style: styles.itemMeta },
                                item.basis
                                  ? h(Badge, { tone: item.basis === 'stated' ? COLOR.accent : COLOR.muted },
                                    message(t, item.basis === 'stated' ? 'admin.growth.profile.stated' : 'admin.growth.profile.inferred', item.basis))
                                  : null,
                                item.basis !== 'stated' && Number.isFinite(item.confidence)
                                  ? h(Badge, { tone: COLOR.muted }, `${Math.round(item.confidence * 100)}%`)
                                  : null,
                                item.updatedAt ? h('span', { style: styles.muted }, String(item.updatedAt).slice(0, 10)) : null,
                              ),
                              h('div', { style: styles.itemText }, item.text ?? ''),
                              item.evidence
                                ? h('div', { style: { ...styles.muted, overflowWrap: 'anywhere' } },
                                  `${message(t, 'admin.growth.profile.evidence')}: ${item.evidence}`)
                                : null,
                            )),
                        );
                      })
                    );
                })(),
                h('div', null,
                  h('div', { style: { ...styles.title, marginBottom: '4px' } }, message(t, 'admin.growth.persona')),
                  growthItems(Array.isArray(growth.data.persona) ? growth.data.persona : [], (item) =>
                    h(React.Fragment, null,
                      h('div', { style: styles.itemMeta }, item.facet ? h(Badge, { tone: COLOR.muted }, item.facet) : null),
                      h('div', { style: styles.itemText }, item.text ?? ''),
                    )),
                ),
                h('div', { 'data-botcore-growth': 'moments' },
                  h('div', { style: { ...styles.title, marginBottom: '4px' } }, message(t, 'admin.growth.moments')),
                  growthItems(Array.isArray(growth.data.moments) ? growth.data.moments : [], (item) =>
                    h(React.Fragment, null,
                      h('div', { style: styles.itemMeta },
                        item.createdAt ? h('span', { style: styles.muted }, String(item.createdAt).slice(0, 10)) : null,
                      ),
                      h('div', { style: styles.itemText }, h('strong', null, item.title ?? ''), ' — ', item.detail ?? ''),
                      item.meaning
                        ? h('div', { style: { ...styles.muted, overflowWrap: 'anywhere' } }, `${message(t, 'admin.growth.tentativeNote')}: ${item.meaning}`)
                        : null,
                    )),
                ),
                h('div', { 'data-botcore-growth': 'reflections' },
                  h('div', { style: { ...styles.title, marginBottom: '4px' } }, message(t, 'admin.growth.reflections')),
                  growthItems(Array.isArray(growth.data.reflections) ? growth.data.reflections : [], (item) => {
                    const labelKey = item.status === 'confirmed' ? 'admin.growth.confirmed'
                      : item.status === 'learning' ? 'admin.growth.learning' : 'admin.growth.open';
                    const tone = item.status === 'confirmed' ? COLOR.success : item.status === 'learning' ? COLOR.warn : COLOR.muted;
                    return h(React.Fragment, null,
                      h('div', { style: styles.itemMeta },
                        h(Badge, { tone }, message(t, labelKey)),
                        item.updatedAt ? h('span', { style: styles.muted }, String(item.updatedAt).slice(0, 10)) : null,
                      ),
                      item.lesson ? h('div', { style: styles.itemText }, h('strong', null, item.lesson)) : null,
                      h('div', { style: { ...styles.muted, overflowWrap: 'anywhere' } }, `${message(t, 'admin.growth.situation')}: ${item.situation ?? ''}`),
                      h('div', { style: { ...styles.muted, overflowWrap: 'anywhere' } }, `${message(t, 'admin.growth.response')}: ${item.response ?? ''}`),
                      h('div', { style: { ...styles.muted, overflowWrap: 'anywhere' } }, `${message(t, 'admin.growth.outcome')}: ${item.outcome ?? ''}`),
                    );
                  }),
                ),
                h('div', null,
                  h('div', { style: { ...styles.title, marginBottom: '4px' } }, message(t, 'admin.growth.outreach')),
                  growthItems(Array.isArray(growth.data.outreach) ? growth.data.outreach : [], (item) =>
                    h(React.Fragment, null,
                      h('div', { style: styles.itemMeta },
                        item.status ? h(Badge, { tone: COLOR.muted }, item.status) : null,
                        item.earliestAt ? h('span', { style: styles.muted }, item.earliestAt) : null,
                        item.expiresAt ? h('span', { style: styles.muted }, `→ ${item.expiresAt}`) : null,
                      ),
                      h('div', { style: styles.itemText }, item.message ?? ''),
                    )),
                ),
              )
              : null;

        const growthSection = selected ? h('section', { style: styles.adminBlock, 'data-botcore-admin': 'growth' },
          h('div', { style: { ...styles.titleRow, justifyContent: 'space-between' } },
            h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.growth.title')),
            h(Button, {
              disabled: growth.phase === 'loading',
              title: message(t, 'admin.growth.refresh'),
              onClick: () => { if (growth.phase !== 'loading') void loadGrowth(selected.id); },
            }, growth.phase === 'loading' ? message(t, 'admin.growth.loading') : '↻ ' + message(t, 'refresh')),
          ),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.growth.hint')),
          growthBody,
        ) : null;

        const pluginsSection = h('section', { style: styles.adminBlock },
          h('h3', { style: styles.adminBlockTitle }, message(t, 'admin.plugins.title')),
          h('div', { style: { ...styles.muted, marginTop: '4px' } }, message(t, 'admin.plugins.hint')),
        );

        const resolvedView = !selected && ADMIN_TABS.some((tab) => tab.needsBot && tab.id === adminView) ? 'overview' : adminView;
        const selectionSummary = selected
          ? h('section', { style: styles.adminSelection, 'data-botcore-admin': 'selection' },
            h('span', { style: styles.adminSelectionAvatar, 'aria-hidden': 'true' }, botInitial(selected)),
            h('div', { style: styles.adminSelectionText },
              h('div', { style: styles.adminEyebrow }, message(t, 'admin.selection.current')),
              h('div', { style: styles.adminSelectionNameRow },
                h('h3', { style: styles.adminSelectionName }, selected.displayName || selected.id),
                h(Badge, { tone: statusTone(selected) }, message(t, `admin.status.${selected.status}`, selected.status)),
              ),
              h('div', { style: { ...styles.muted, ...styles.adminMonoEllipsis }, title: selected.id }, selected.id),
            ),
            h('div', { style: styles.adminSelectionFacts },
              h('span', { style: { ...styles.adminMonoEllipsis, maxWidth: '100%' }, title: selected.workspace || '—' },
                `${message(t, 'admin.edit.workspace')}: ${selected.workspace || '—'}`),
              h('span', { style: styles.adminMonoEllipsis, title: selected.imBotId || '—' },
                `${message(t, 'admin.edit.imBotId')}: ${selected.imBotId || '—'}`),
            ),
          )
          : h('section', { style: styles.adminEmpty, 'data-botcore-admin': 'empty' },
            h('strong', { style: styles.adminBlockTitle }, message(t, 'admin.empty.title')),
            h('div', { style: styles.muted }, message(t, 'admin.empty.body')),
            h(Button, { primary: true, onClick: () => { setAdminView('create'); setNotice(null); } }, message(t, 'admin.empty.cta')),
          );

        const tabbableTabs = ADMIN_TABS.filter((tab) => !(tab.needsBot && !selected));
        const onAdminTabKeyDown = (event, currentId) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const current = tabbableTabs.findIndex((tab) => tab.id === currentId);
          let next = current;
          if (event.key === 'Home') next = 0;
          else if (event.key === 'End') next = tabbableTabs.length - 1;
          else {
            const step = event.key === 'ArrowRight' ? 1 : -1;
            next = (current + step + tabbableTabs.length) % tabbableTabs.length;
          }
          const target = tabbableTabs[next];
          if (!target) return;
          setAdminView(target.id);
          setNotice(null);
          const node = adminTabRefs.current[target.id];
          if (typeof node?.focus === 'function') node.focus();
        };
        const botContext = selected && ['sessions', 'memory', 'growth'].includes(resolvedView)
          ? h('div', { style: styles.adminWorkbenchContext, 'data-botcore-admin': 'scope' },
              h('span', { style: styles.adminEyebrow }, message(t, 'admin.selection.current')),
              h('span', { style: styles.adminContextName }, selected.displayName || selected.id),
              h('span', { style: styles.adminMonoEllipsis, title: selected.id }, selected.id),
              h(Badge, { tone: statusTone(selected) }, message(t, `admin.status.${selected.status}`, selected.status)),
            )
          : null;
        const tabBar = h('div', { role: 'tablist', 'aria-label': message(t, 'admin.tabs.label'), style: styles.adminTabBar },
          ADMIN_TABS.map((tab) => {
            const disabled = tab.needsBot && !selected;
            const active = tab.id === resolvedView;
            return h('button', {
              key: tab.id, type: 'button', role: 'tab', disabled,
              ref: (node) => {
                if (node) adminTabRefs.current[tab.id] = node;
                else delete adminTabRefs.current[tab.id];
              },
              id: `botcore-admin-tab-${tab.id}`,
              'aria-selected': active, 'aria-controls': 'botcore-admin-panel',
              tabIndex: active ? 0 : -1,
              'data-botcore-admin-tab': tab.id,
              style: {
                ...styles.adminTab,
                ...(active ? styles.adminTabActive : {}),
                ...(disabled ? styles.adminTabDisabled : {}),
              },
              onClick: () => {
                if (disabled) return;
                setAdminView(tab.id); setNotice(null);
              },
              onKeyDown: (event) => onAdminTabKeyDown(event, tab.id),
            }, message(t, tab.label));
          }));

        let activeContent = null;
        if (resolvedView === 'overview') {
          activeContent = selected
            ? h(React.Fragment, null, selectionSummary, controlSection, editSection)
            : selectionSummary;
        } else if (resolvedView === 'sessions') {
          activeContent = h(React.Fragment, null, bindSection, deliverySection);
        } else if (resolvedView === 'memory') {
          activeContent = memorySection;
        } else if (resolvedView === 'growth') {
          activeContent = growthSection ?? selectionSummary;
        } else if (resolvedView === 'create') {
          activeContent = createSection;
        } else {
          activeContent = h(React.Fragment, null, usageSection, pluginsSection);
        }

        return h('div', { 'data-botcore-admin': 'panel', 'data-state': state.phase, style: styles.adminPage },
          header,
          noticeBar,
          h('div', { style: styles.adminLayout },
            sidebar,
            h('div', { style: styles.adminWorkbench },
              tabBar,
              botContext,
              h('div', {
                id: 'botcore-admin-panel', role: 'tabpanel',
                'aria-labelledby': `botcore-admin-tab-${resolvedView}`,
                'data-botcore-admin-view': resolvedView,
                style: styles.adminTabPanel,
              }, activeContent),
            ),
          ),
          h('div', { style: styles.adminFootnote }, message(t, 'admin.footnote')),
        );
      }

      function BotAdminShell({ rpcCall, t }) {
        return h('div', { className: 'dim-pluginPage' },
          h('div', { className: 'dim-pluginPageContent' },
            h(BotAdminPanel, { rpcCall, t })));
      }

      function BotAdminSidebarIcon({ size }) {
        return h('svg', {
          className: 'dim-sidebarIcon', 'aria-hidden': true, focusable: false,
          width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round',
        },
        h('circle', { cx: 5, cy: 5, r: 2.2 }),
        h('path', { d: 'M1.6 13.2c0-2 1.6-3.2 3.4-3.2s3.4 1.2 3.4 3.2' }),
        h('circle', { cx: 11.4, cy: 6.2, r: 1.7 }),
        h('path', { d: 'M9.2 12.6c.2-1.5 1.1-2.3 2.2-2.3 1.3 0 2.4 1 2.6 2.7' }),
        h('path', { d: 'M12.6 3.1v1.6M11.8 3.9h1.6' }));
      }

      function apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, MESSAGES), 'bot-core: client dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'dsh-bot-core.memory-panel',
          order: 20,
          label: () => t('section.label'),
        }, (props) => h(BotCorePanel, { sessionId: props.sessionId, commandClient: ctx.remote.commands, t })));

        // Bot 管理后台：独立主面板 + 侧边栏入口。宿主没有 layout 服务时（例如
        // 测试桩或不提供工作台的客户端）静默跳过，会话内记忆面板不受影响。
        if (typeof ctx.inject !== 'function') return;
        ctx.inject(['layout'], (pageCtx) => pageCtx.slots.inject('main', () => {
          const rpcCall = (method, payload, signal) => callBotAdminRpc(ctx.connection, method, payload, signal);
          const unregisterPage = pageCtx.slots.register({
            name: 'main',
            key: ADMIN_PANEL_ID,
            locale: NS,
            inject: () => ({ rpcCall }),
          }, BotAdminShell);
          const stopSidebar = pageCtx.slots.inject('sidebar.panellist', () => pageCtx.slots.register({
            name: 'sidebar.panellist',
            id: ADMIN_PANEL_ID,
            order: 30,
            label: () => t('admin.sidebar'),
            locale: NS,
          }, BotAdminSidebarIcon));
          return () => {
            try { if (typeof stopSidebar === 'function') stopSidebar(); } catch { /* host teardown */ }
            try { if (typeof unregisterPage === 'function') unregisterPage(); } catch { /* host teardown */ }
          };
        }));
      }

      // Test-only pure functions live on the factory object, not the plugin API.
      factory.__test = {
        executeBotCommand, parseStatus, classifyStatusFailure, parseMemoryList, MESSAGES, NS, SLOT,
        callBotAdminRpc, normalizeBotSnapshot, adminErrorText, BOT_ADMIN_METHOD, ADMIN_PANEL_ID, IM_PANEL_ID,
        ADMIN_TABS, adminBindingsSummary, botInitial, BotAdminCard, BotAdminPanel,
      };

      // `remote.commands` is a nested Cordis service: reading ctx.remote.commands
      // requires it to be named explicitly in the inject list, otherwise the
      // slot entry throws "cannot get property remote.commands without inject".
      return { inject: ['slots', 'remote', 'remote.commands', 'locale', 'connection'], apply };
    },
    meta() { return {}; },
  });
})();
