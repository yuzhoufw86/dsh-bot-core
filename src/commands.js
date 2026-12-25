import { MEMORY_KINDS, MEMORY_STATUSES } from './store.js';

const HELP = [
  '/botcore help — 顯示這個說明',
  '/botcore status — 顯示目前對話綁定的 Bot、工作區、私有記憶配額與會議數',
  '/botcore memories [active|candidate|superseded|forgotten|all] — 查看此 Bot 的私有記憶',
  '/botcore search <關鍵詞> — 只搜尋此 Bot 的 active 私有記憶',
  '/botcore remember [fact|preference|commitment|experience] <內容> — 儲存明確的長期記憶',
  '/botcore correct <記憶ID> <新內容> — 以更正版本取代舊記憶',
  '/botcore confirm <記憶ID> — 由人類確認一個候選記憶',
  '/botcore forget <記憶ID> [原因] — 讓此 Bot 不再召回該記憶（不改原生日誌）',
  '/botcore meetings — 查看此 Bot 參與的進行中共享會議',
  '/botcore meeting <會議ID> — 查看此 Bot 有權讀取的會議訊息',
  '',
  '記憶操作僅能用於已綁定 Bot 的 DSH 對話；每個指令只作用於該對話的 Bot。',
  '會議訊息是共享資訊，不會自動寫入任何 Bot 的私有記憶。',
].join('\n');

function sessionIdOf(agent) {
  return agent?.session?.id ?? agent?.id;
}

function oneLine(value, max = 160) {
  const compact = String(value ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function formatMemory(memory) {
  const flags = [
    memory.kind,
    memory.status,
    memory.origin,
    memory.id,
    ...(memory.supersededBy ? [`supersededBy=${memory.supersededBy}`] : []),
    ...(memory.replaces ? [`replaces=${memory.replaces}`] : []),
  ];
  // Keep each memory as one unambiguous record. The UI may expose actions
  // keyed by the id in the header, so a line break in the text must not be
  // able to masquerade as another memory row.
  const text = String(memory.text).replace(/\r\n?/g, '\n').replace(/\n/g, '\n  ↳ ');
  return `- [${flags.join(' | ')}] ${text}`;
}

function memoryList(memories) {
  return memories.length ? memories.map(formatMemory).join('\n') : '（沒有符合條件的私有記憶）';
}

function formatMeeting(meeting) {
  return `- ${meeting.meetingId} | ${meeting.status} | ${meeting.title} | 參與：${meeting.participants.join(', ')} | ${meeting.messageCount ?? meeting.messages?.length ?? 0} 則`;
}

const LIFECYCLE_LABELS = Object.freeze({
  served: '啟用中',
  paused: '已暫停',
  configured: '已設定（未由宿主提供服務）',
  archived: '已歸檔',
});

/**
 * Native DSH human-command UI for the Bot-scoped core. These are human
 * commands, not model tools: the command registry invokes them, never an
 * agent tool call. Every mutation still goes through BotCore's validated
 * methods and records an explicit human source with the DSH command id.
 */
export function registerBotCommands(core, registry = core.ctx?.commands) {
  if (!registry || typeof registry.register !== 'function') return () => {};
  // Reads use the bound-session identity only; they never grant admission.
  // Status and private records of a paused, unserved or archived Bot remain
  // inspectable by a human in that Bot's own conversation. Every mutation
  // below still goes through the admission-checked actor.
  const reader = (agent) => core.inspectSessionBot(sessionIdOf(agent));
  const actor = (agent, commandId) => {
    const sessionId = sessionIdOf(agent);
    const { bot } = core.requireBot({ agent });
    const source = {
      ...core.sourceFor(sessionId, {}),
      interface: 'human-command',
      commandId: commandId == null ? null : String(commandId),
    };
    return { bot, source };
  };

  const handler = async ({ agent, rawInput, commandId }) => {
    const line = String(rawInput ?? '').trim();
    const firstSpace = line.search(/\s/);
    const subcommand = (firstSpace === -1 ? line : line.slice(0, firstSpace)).toLowerCase();
    const rest = firstSpace === -1 ? '' : line.slice(firstSpace).trim();
    try {
      if (!subcommand || subcommand === 'help' || subcommand === '?') {
        return { kind: 'success', text: HELP };
      }
      if (subcommand === 'status' || subcommand === 'whoami') {
        const { bot } = reader(agent);
        const lifecycle = core.botStatus(bot.id);
        const state = await core.store.read(bot.id);
        const counts = Object.fromEntries(MEMORY_STATUSES.map((status) => [
          status, state.memories.filter((memory) => memory.status === status).length,
        ]));
        const openMeetings = await core.inspectMeetings(sessionIdOf(agent), { status: 'open', limit: 50 });
        const label = LIFECYCLE_LABELS[lifecycle.status] ?? lifecycle.status;
        const reason = lifecycle.reasons.filter(Boolean).map((entry) => oneLine(entry, 240)).join('；');
        return {
          kind: 'success',
          text: [
            `Bot：${bot.displayName} (${bot.id}) — ${label}`,
            `生命週期：${lifecycle.status}${reason ? `（${reason}）` : ''}`,
            `工作區：${bot.workspace ?? '（未設定）'}`,
            `私有記憶：${Object.entries(counts).map(([status, count]) => `${status}=${count}`).join('，')}`,
            `本輪注入上限：${core.config.maxMemories} 則／${core.config.maxMemoryChars} 字元`,
            `共享 Hindsight：${core.config.hindsight.enabled ? '已啟用（僅按需召回）' : '未啟用'}`,
            `進行中共享會議：${openMeetings.length}${openMeetings.length === 50 ? '+' : ''}`,
            ...(lifecycle.admission ? [] : ['此 Bot 目前未獲准入：狀態與私有記錄僅供人類唯讀查看；模型工具、提示詞注入與所有寫入仍停用。']),
            '輸入 /botcore help 查看人類指令。',
          ].join('\n'),
        };
      }
      if (subcommand === 'memories') {
        const { bot } = reader(agent);
        const status = rest ? rest.toLowerCase() : 'active';
        if (status !== 'all' && !MEMORY_STATUSES.includes(status)) {
          return { kind: 'error', text: `狀態必須是 ${MEMORY_STATUSES.join('、')} 或 all。` };
        }
        return { kind: 'success', text: memoryList(await core.listMemories(bot.id, status, 20)) };
      }
      if (subcommand === 'search') {
        const { bot } = reader(agent);
        if (!rest) return { kind: 'error', text: '用法：/botcore search <關鍵詞>' };
        return { kind: 'success', text: memoryList(await core.searchMemories(bot.id, rest, 10)) };
      }
      if (subcommand === 'remember') {
        const { bot, source } = actor(agent, commandId);
        const match = rest.match(/^(fact|preference|commitment|experience)(?:\s+([\s\S]+))?$/i);
        if (!match?.[1]) return { kind: 'error', text: `用法：/botcore remember [${MEMORY_KINDS.join('|')}] <內容>` };
        if (!match[2]?.trim()) return { kind: 'error', text: '要儲存的記憶內容不可為空。' };
        const memory = await core.addMemory(bot.id, { kind: match[1].toLowerCase(), text: match[2] }, source, {
          status: 'active',
          origin: 'user_explicit',
        });
        return { kind: 'success', text: `已儲存到此 Bot 的私有記憶：\n${formatMemory(memory)}` };
      }
      if (subcommand === 'correct' || subcommand === 'forget' || subcommand === 'confirm') {
        const { bot, source } = actor(agent, commandId);
        const match = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/);
        if (!match) return { kind: 'error', text: `用法：/botcore ${subcommand} <記憶ID>${subcommand === 'confirm' ? '' : ' <內容或原因>'}` };
        const memoryId = match[1];
        const tail = match[2]?.trim() ?? '';
        if (subcommand === 'confirm') {
          if (tail) return { kind: 'error', text: '用法：/botcore confirm <記憶ID>' };
          const memory = await core.confirmCandidate(bot.id, { memoryId });
          return { kind: 'success', text: `已確認此 Bot 的候選記憶：\n${formatMemory(memory)}` };
        }
        if (!tail) return { kind: 'error', text: `用法：/botcore ${subcommand} <記憶ID> <${subcommand === 'correct' ? '新內容' : '原因'}>` };
        if (subcommand === 'correct') {
          const result = await core.correctMemory(bot.id, { memoryId, text: tail }, source);
          return { kind: 'success', text: `已更正此 Bot 的私有記憶：\n${formatMemory(result.new)}` };
        }
        const memory = await core.forgetMemory(bot.id, { memoryId, reason: tail });
        return { kind: 'success', text: `此 Bot 已不再召回該記憶（保留審計紀錄）：\n${formatMemory(memory)}` };
      }
      if (subcommand === 'meetings') {
        const meetings = await core.inspectMeetings(sessionIdOf(agent), { status: 'open', limit: 20 });
        return { kind: 'success', text: meetings.length ? meetings.map(formatMeeting).join('\n') : '（沒有進行中的共享會議）' };
      }
      if (subcommand === 'meeting') {
        const sessionId = sessionIdOf(agent);
        if (!rest || /\s/.test(rest)) return { kind: 'error', text: '用法：/botcore meeting <會議ID>' };
        const meeting = await core.inspectMeeting(sessionId, { meetingId: rest, limit: 50 });
        const lines = meeting.messages.map((message) => `#${message.seq} [${message.kind}] ${message.sender} (${message.id})：${oneLine(message.text, 500)}${message.replyTo ? ` ↪ ${message.replyTo}` : ''}`);
        return {
          kind: 'success',
          text: [
            `${meeting.meetingId}｜${meeting.status}｜${meeting.title}`,
            `主題：${meeting.topic}`,
            `參與者：${meeting.participants.join(', ')}`,
            meeting.hasMore ? '（僅顯示目前 50 則，尚有更多訊息）' : '',
            ...(lines.length ? lines : ['（還沒有訊息）']),
            '以上是共享會議內容，不屬於任何 Bot 的私有記憶。',
          ].filter(Boolean).join('\n'),
        };
      }
      return { kind: 'error', text: `未知子指令：${subcommand}\n\n${HELP}` };
    } catch (error) {
      return { kind: 'error', text: `Bot 指令失敗：${error?.message ?? error}` };
    }
  };

  return registry.register({
    name: 'botcore',
    description: '管理目前 DSH 對話所綁定 Bot 的私有記憶與共享會議（人類指令）',
    input: { hint: 'status | memories | search | remember | correct | confirm | forget | meetings' },
    handler,
  });
}

export const BOT_COMMAND_HELP = HELP;
