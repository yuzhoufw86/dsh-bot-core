import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';
import { normalizeSessionHistory } from '../src/session-history.js';

class FakeCtx {
  constructor(sessionQuery) {
    this.sessionQuery = sessionQuery;
    this.tools = {
      registered: new Map(),
      register: (tool) => {
        this.tools.registered.set(tool.name, tool);
        return () => this.tools.registered.delete(tool.name);
      },
    };
    this.systemPrompt = {
      context: (entry) => {
        this.promptContext = entry;
        return () => { this.promptContext = null; };
      },
    };
    this.listeners = new Map();
    this.disposers = [];
    this.logger = { info() {}, warn() {} };
  }

  effect(factory) { this.disposers.push(factory()); }

  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => this.listeners.get(name)?.delete(fn);
  }

  get(name) {
    if (name === 'sessionQuery') return this.sessionQuery;
    return undefined;
  }

  dispose() {
    for (const dispose of this.disposers) dispose?.();
  }
}

async function fixture(t, { sessionQuery, context } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-history-test-'));
  const store = new MemoryStore({ root });
  const ctx = new FakeCtx(sessionQuery);
  const config = resolveConfig({
    storeRoot: root,
    bots: [
      { id: 'alice', displayName: 'Alice', charter: 'ALICE_CHARTER' },
      { id: 'bob', displayName: 'Bob', charter: 'BOB_CHARTER' },
    ],
    bindings: {
      'session-alice-old': 'alice',
      'session-alice-now': 'alice',
      'session-bob': 'bob',
    },
    ...(context ? { context } : {}),
  });
  const core = new BotCore({ ctx, config, store, logger: ctx.logger }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  const call = (name, sessionId, args = {}) => {
    const tool = ctx.tools.registered.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.execute(args, { agent: { session: { id: sessionId } }, callId: 'test-call' });
  };
  return { ctx, config, core, call };
}

test('normalizing history keeps only visible human and model dialogue', () => {
  const messages = normalizeSessionHistory([
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真正的人类消息' }] } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'INJECTED_REMINDER' }] } },
    { seq: 3, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'HIDDEN_REASONING' }, { type: 'text', text: '可见回复' }, { type: 'tool-call', id: 'x' }] } } },
    { seq: 4, type: 'tool/result', data: { content: 'TOOL_PAYLOAD' } },
  ]);
  assert.deepEqual(messages.map((message) => [message.seq, message.role, message.text]), [
    [1, 'user', '真正的人类消息'],
    [3, 'assistant', '可见回复'],
  ]);
  assert.equal(JSON.stringify(messages).includes('INJECTED_REMINDER'), false);
  assert.equal(JSON.stringify(messages).includes('HIDDEN_REASONING'), false);
  assert.equal(JSON.stringify(messages).includes('TOOL_PAYLOAD'), false);
});

test('bot_session_history lists, searches and reads only this Bot and never exposes hidden context', async (t) => {
  const sessions = new Map([
    ['session-alice-old', {
      session: { id: 'session-alice-old', title: '周末烘焙', cwd: 'D:/workspace/bots/alice', createdAt: 1000 },
      events: [
        { seq: 1, time: 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '周末想给妈妈做烘焙，做一个草莓蛋糕。' }] } },
        { seq: 2, time: 1100, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'HIDDEN_REASONING_OLD' }, { type: 'text', text: '可以先列草莓蛋糕清单，并提醒低温慢烤。' }, { type: 'tool-call', id: 'hidden-tool' }] } } },
        { seq: 3, time: 1200, type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'INJECTED_REMINDER_OLD' }] } },
        { seq: 4, time: 1300, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '还可以提前冷藏奶油。' }] } } },
      ],
    }],
    ['session-alice-now', {
      session: { id: 'session-alice-now', title: '南京旅行', cwd: 'D:/workspace/bots/alice', createdAt: 2000 },
      events: [
        { seq: 1, time: 2000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '现在继续昨天的南京旅行计划。' }] } },
        { seq: 2, time: 2100, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '把南京博物院放在周六上午。' }] } } },
      ],
    }],
    ['session-bob', {
      session: { id: 'session-bob', title: 'Bob only', cwd: 'D:/workspace/bots/bob', createdAt: 3000 },
      events: [
        { seq: 1, time: 3000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'BOB_SECRET 妈妈烘焙和南京旅行' }] } },
      ],
    }],
  ]);
  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 'session-alice-old', updatedAt: 1000 } },
      { header: { id: 'session-alice-now', updatedAt: 2100 } },
      { header: { id: 'session-bob', updatedAt: 3000 } },
      { header: { id: 'session-unbound', updatedAt: 4000 } },
    ],
    readSession: async (id) => {
      const found = sessions.get(id);
      if (!found) throw new Error('missing');
      return found;
    },
  };
  const { call } = await fixture(t, { sessionQuery });
  let history = await call('bot_session_history', 'session-alice-now', { action: 'list' });
  assert.deepEqual(history.sessions.map((session) => session.sessionId), ['session-alice-now', 'session-alice-old']);
  assert.equal(history.totalOwned, 2);
  assert.equal(history.report.includes('BOB_SECRET'), false);
  assert.equal(history.report.includes('HIDDEN_REASONING'), false);

  const search = await call('bot_session_history', 'session-alice-now', { action: 'search', query: '妈妈烘焙' });
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].sessionId, 'session-alice-old');
  assert.equal(search.report.includes('草莓蛋糕'), true);
  assert.equal(search.report.includes('BOB_SECRET'), false);
  assert.equal(search.report.includes('HIDDEN_REASONING'), false);
  const crossBotSearch = await call('bot_session_history', 'session-alice-now', { action: 'search', query: '妈妈烘焙', sessionId: 'session-bob' });
  assert.equal(crossBotSearch.results.length, 0);
  assert.equal(crossBotSearch.unavailableSessions, 1);
  assert.equal(crossBotSearch.report.includes('BOB_SECRET'), false);

  history = await call('bot_session_history', 'session-alice-now', { action: 'read', sessionId: 'session-alice-old', maxChars: 300 });
  assert.deepEqual(history.messages.map((message) => message.seq), [1, 2, 4]);
  assert.equal(history.report.includes('HIDDEN_REASONING'), false);
  assert.equal(history.report.includes('INJECTED_REMINDER'), false);
  assert.equal(JSON.stringify(history).includes('hidden-tool'), false);
  assert.equal(history.hasMore, false);
  await assert.rejects(() => call('bot_session_history', 'session-alice-now', { action: 'read', sessionId: 'session-bob' }), /Session history not found for this Bot/);
  await assert.rejects(() => call('bot_session_history', 'session-unknown', { action: 'list' }), /only in a session bound/);
});

test('missing native session query is explicit rather than fabricated', async (t) => {
  const { call } = await fixture(t);
  await assert.rejects(() => call('bot_session_history', 'session-alice-now', { action: 'list' }), /Native session history is unavailable/);
});

test('default Bot context is minimal: deeper private notes are available on demand only', async (t) => {
  const { config, core, call } = await fixture(t);
  assert.equal(config.context.autoLoadPrivateMemories, false);
  assert.equal(config.context.autoLoadGrowthDetails, false);
  await call('bot_memory_remember', 'session-alice-now', { text: 'LONG_TERM_PRIVATE_MARKER 喜欢乌龙茶', kind: 'preference' });
  await call('bot_growth_profile_observe', 'session-alice-now', { text: 'PROFILE_CORE_MARKER 喜欢先看结论', category: 'preference', basis: 'stated' });
  await call('bot_growth_moment', 'session-alice-now', { action: 'record', title: 'MOMENT_ONLY_MARKER', detail: '一起挑过周末歌单' });
  const prompt = core.renderBotContext('session-alice-now');
  assert.match(prompt, /ALICE_CHARTER/);
  assert.match(prompt, /Minimal context, with deeper context on demand/);
  assert.match(prompt, /PROFILE_CORE_MARKER/);
  assert.doesNotMatch(prompt, /LONG_TERM_PRIVATE_MARKER/);
  assert.doesNotMatch(prompt, /MOMENT_ONLY_MARKER/);
  assert.doesNotMatch(prompt, /### Private shared moments/);
  const remembered = await call('bot_memory_search', 'session-alice-now', { query: '乌龙茶' });
  assert.equal(remembered.memories.length, 1);
  assert.match(remembered.report, /LONG_TERM_PRIVATE_MARKER/);
});
