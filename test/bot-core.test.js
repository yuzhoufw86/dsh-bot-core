import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, resolveConfig } from '../index.js';
import { MemoryStore, assertBotId } from '../src/store.js';
import { BotCore, queryTokens, rankMemories } from '../src/service.js';

class FakeCtx {
  constructor() {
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

  effect(factory) {
    this.disposers.push(factory());
  }

  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => this.listeners.get(name)?.delete(fn);
  }

  emit(name, payload) {
    for (const fn of this.listeners.get(name) ?? []) fn(payload);
  }

  get(name) {
    return name === 'dshIm' ? this.dshIm : undefined;
  }

  dispose() {
    for (const dispose of this.disposers) dispose?.();
  }
}

async function fixture(t, { bots, bindings, ...rest } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-test-'));
  let sequence = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 19, 0, 0, sequence++));
  const store = new MemoryStore({ root, clock, idFactory: () => `mem_${++sequence}` });
  const ctx = new FakeCtx();
  const config = resolveConfig({
    storeRoot: root,
    bots: bots ?? [
      { id: 'alice', displayName: 'Alice', charter: 'You are Alice.' },
      { id: 'bob', displayName: 'Bob', charter: 'You are Bob.' },
    ],
    bindings: bindings ?? { 'session-alice': 'alice', 'session-bob': 'bob' },
    ...rest,
  });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  const tool = (name) => {
    const found = ctx.tools.registered.get(name);
    assert.ok(found, `tool ${name} should be registered`);
    return found;
  };
  const call = (name, sessionId, args = {}) => tool(name).execute(args, {
    agent: { session: { id: sessionId } },
    callId: 'test-call',
  });
  return { root, store, ctx, core, config, tool, call };
}

test('configuration validates Bot identity and unique IM attribution', () => {
  assert.throws(() => assertBotId('bad id'), /ASCII/);
  assert.throws(() => assertBotId(''), /ASCII/);
  assert.throws(() => resolveConfig({ bots: [{ id: 'same' }, { id: 'same' }] }), /Duplicate Bot id/);
  assert.throws(() => resolveConfig({
    bots: [{ id: 'a', imBotId: 'im-1' }, { id: 'b', imBotId: 'im-1' }],
  }), /Duplicate or empty imBotId/);
  assert.throws(() => resolveConfig({
    bots: [{ id: 'a' }], bindings: { 'session-1': 'missing' },
  }), /Invalid native session binding/);
  const config = resolveConfig({
    bots: [{ id: 'a', imBotId: 'im-a', enabled: false }],
    bindings: { 'session-1': 'a' },
    maxMemoryChars: 3,
    maxMemories: 500,
  });
  assert.equal(config.bots[0].imBotId, 'im-a');
  assert.equal(config.bots[0].enabled, false);
  assert.equal(config.maxMemoryChars, 200);
  assert.equal(config.maxMemories, 20);
  assert.equal(config.bindings['session-1'], 'a');
});

test('remember / candidate / confirm / correct / forget stays inside one Bot', async (t) => {
  const { root, store, call } = await fixture(t);
  assert.equal(store.pathFor('alice') === store.pathFor('bob'), false);
  assert.equal(store.readSync('alice').botId, 'alice');

  const remembered = await call('bot_memory_remember', 'session-alice', {
    text: '用户喜欢喝美式咖啡', kind: 'preference',
  });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.memory.status, 'active');
  assert.equal(remembered.memory.origin, 'user_explicit');
  assert.equal(remembered.memory.source.channel, 'native');
  assert.equal(remembered.memory.source.sessionId, 'session-alice');
  const firstId = remembered.memory.id;

  assert.equal((await call('bot_memory_search', 'session-bob', { query: '咖啡' })).memories.length, 0);
  assert.equal((await call('bot_memory_list', 'session-bob', {})).memories.length, 0);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '咖啡' })).memories[0].id, firstId);
  assert.match((await call('bot_memory_list', 'session-alice', {})).report, /美式咖啡/);

  const candidate = await call('bot_memory_candidate', 'session-alice', {
    text: '用户可能也喜欢乌龙茶',
  });
  assert.equal(candidate.memory.status, 'candidate');
  assert.equal(candidate.memory.origin, 'assistant_inferred');
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '乌龙茶' })).memories.length, 0);
  assert.equal((await call('bot_memory_list', 'session-alice', {})).memories.length, 1);
  assert.equal((await call('bot_memory_list', 'session-alice', { status: 'candidate' })).memories.length, 1);
  assert.equal((await call('bot_memory_search', 'session-bob', { query: '乌龙茶' })).memories.length, 0);
  await assert.rejects(() => call('bot_memory_confirm', 'session-bob', { memoryId: candidate.memory.id }), /belongs to this Bot/);

  const confirmed = await call('bot_memory_confirm', 'session-alice', { memoryId: candidate.memory.id });
  assert.equal(confirmed.memory.status, 'active');
  assert.equal(confirmed.memory.origin, 'assistant_inferred');
  assert.ok(confirmed.memory.confirmedAt);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '乌龙茶' })).memories[0].id, candidate.memory.id);

  const corrected = await call('bot_memory_correct', 'session-alice', {
    memoryId: firstId, text: '用户喜欢喝拿铁咖啡',
  });
  assert.equal(corrected.old.status, 'superseded');
  assert.equal(corrected.old.supersededBy, corrected.new.id);
  assert.equal(corrected.new.replaces, firstId);
  assert.equal(corrected.new.origin, 'user_explicit');
  assert.equal(corrected.new.kind, 'preference');
  const afterCorrection = await call('bot_memory_search', 'session-alice', { query: '美式' });
  assert.equal(afterCorrection.memories.length, 0);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '拿铁' })).memories[0].id, corrected.new.id);
  await assert.rejects(() => call('bot_memory_correct', 'session-bob', {
    memoryId: firstId, text: 'cross Bot overwrite',
  }), /belongs to this Bot/);

  const forgotten = await call('bot_memory_forget', 'session-alice', {
    memoryId: corrected.new.id, reason: '用户要求忘记',
  });
  assert.equal(forgotten.memory.status, 'forgotten');
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '拿铁' })).memories.length, 0);
  assert.match((await call('bot_memory_forget', 'session-alice', { memoryId: corrected.new.id })).report, /forgotten/i);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: '乌龙茶' })).memories.length, 1);
  const persisted = await store.read('alice');
  assert.equal(persisted.memories.find((entry) => entry.id === firstId).status, 'superseded');
  assert.equal(persisted.memories.find((entry) => entry.id === corrected.new.id).status, 'forgotten');

  const reopened = new MemoryStore({ root });
  assert.deepEqual((await reopened.read('alice')).memories.map((entry) => entry.id), persisted.memories.map((entry) => entry.id));
  assert.equal((await reopened.read('bob')).memories.length, 0);
});

test('prompt injection is bounded, bot-local, and excludes non-active records', async (t) => {
  const { call, ctx, core } = await fixture(t, {
    maxMemories: 3,
    maxMemoryChars: 1000,
    context: { autoLoadPrivateMemories: true },
    bots: [
      { id: 'alice', charter: 'ALICE CHARTER' },
      { id: 'bob', charter: 'BOB CHARTER' },
    ],
  });
  for (const [index, phrase] of ['ALPHA oldest', 'BETA', 'GAMMA new', 'DELTA'].entries()) {
    await call('bot_memory_remember', 'session-alice', {
      text: `${phrase} ${'x'.repeat(index === 3 ? 380 : 40)}`,
    });
  }
  await call('bot_memory_remember', 'session-bob', { text: 'BOB SECRET ONLY' });
  await call('bot_memory_candidate', 'session-alice', { text: 'ALICE CANDIDATE HIDDEN' });
  const prompt = ctx.promptContext;
  assert.equal(typeof prompt.text, 'function');
  assert.equal(prompt.name, 'dsh-bot-core.identity-and-private-memory');
  assert.equal(prompt.order, 900);
  const rendered = prompt.text({ agent: { session: { id: 'session-alice' } } });
  assert.match(rendered, /ALICE CHARTER/);
  assert.doesNotMatch(rendered, /BOB CHARTER|BOB SECRET|ALICE CANDIDATE/);
  assert.doesNotMatch(rendered, /ALPHA oldest/);
  assert.equal((rendered.match(/^- \[[^\]]+\]/gm) ?? []).length, 3);
  assert.match(rendered, /BETA/);
  assert.match(rendered, /GAMMA new/);
  assert.match(rendered, /DELTA/);
  const bodyStart = rendered.indexOf('### Stable charter');
  assert.ok(rendered.length - bodyStart <= core.config.maxMemoryChars);
  assert.ok(rendered.length <= core.config.maxMemoryChars + bodyStart);
  const headingTail = rendered.slice(0, bodyStart);
  assert.equal(prompt.text({ agent: { session: { id: 'unbound' } } }), '');

  const bobRendered = prompt.text({ agent: { session: { id: 'session-bob' } } });
  assert.match(bobRendered, /BOB SECRET ONLY/);
  assert.doesNotMatch(bobRendered, /Alice|ALICE CHARTER|GAMMA|DELTA|ALICE CANDIDATE/);
  assert.equal(headingTail.startsWith('\n\n## Bot-scoped context (alice)'), true);
});

test('unbound calls fail; optional dshIm public lookup supports IM attribution; disabled Bot is paused', async (t) => {
  const { call, ctx, core } = await fixture(t, {
    bindings: { 'session-alice': 'alice' },
    context: { autoLoadPrivateMemories: true },
    bots: [
      { id: 'alice', imBotId: 'feishu-alice', charter: 'ALICE FEISHU' },
      { id: 'paused', enabled: false },
    ],
  });
  await assert.rejects(() => call('bot_memory_list', 'native-unknown', {}), /only in a session bound/);
  await assert.rejects(() => call('bot_memory_remember', 'feishu-session-1', { text: '用户喜欢在周五复盘' }), /only in a session bound/);

  ctx.dshIm = {
    describeConversationSync(sessionId) {
      if (sessionId === 'feishu-session-1') return { botId: 'feishu-alice', channel: 'feishu' };
      if (sessionId === 'paused-session') return { botId: 'paused', channel: 'feishu' };
      return null;
    },
  };
  const remembered = await call('bot_memory_remember', 'feishu-session-1', { text: '用户喜欢在周五复盘' });
  assert.equal(remembered.memory.source.channel, 'feishu');
  assert.equal((await call('bot_memory_list', 'feishu-session-1', {})).memories.length, 1);
  const afterLookup = await call('bot_memory_remember', 'feishu-session-1', { text: 'Only feishu attributed memory ZETA' });
  assert.equal(afterLookup.memory.source.channel, 'feishu');
  assert.equal(afterLookup.memory.source.sessionId, 'feishu-session-1');
  assert.equal((await call('bot_memory_search', 'feishu-session-1', { query: 'ZETA' })).memories.length, 1);
  await assert.rejects(() => call('bot_memory_list', 'paused-session', {}), /paused/);
  const prompt = ctx.promptContext.text({ agent: { session: { id: 'feishu-session-1' } } });
  assert.match(prompt, /ALICE FEISHU/);
  assert.match(prompt, /周五复盘/);
  assert.match(prompt, /Only feishu attributed memory ZETA/);
  assert.equal(ctx.promptContext.text({ agent: { session: { id: 'paused-session' } } }), '');

  ctx.dshIm = { describeConversationSync() { throw new Error('service unavailable'); } };
  await assert.rejects(() => call('bot_memory_list', 'feishu-session-1', {}), /only in a session bound/);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: 'ZETA' })).memories.length, 1);
  core.dispose();
});

test('tool declarations expose strict input schemas and rendered output', async (t) => {
  const { tool, ctx, call } = await fixture(t);
  const names = [...ctx.tools.registered.keys()].sort();
  assert.deepEqual(names, [
    'bot_growth_moment',
    'bot_growth_outreach_control', 'bot_growth_outreach_prepare', 'bot_growth_profile_forget',
    'bot_growth_profile_observe', 'bot_growth_profile_revise', 'bot_growth_reflect', 'bot_growth_self_refine',
    'bot_meeting_close', 'bot_meeting_create', 'bot_meeting_list', 'bot_meeting_post', 'bot_meeting_read',
    'bot_memory_candidate', 'bot_memory_confirm', 'bot_memory_correct', 'bot_memory_forget',
    'bot_memory_list', 'bot_memory_remember', 'bot_memory_search',
    'bot_session_history',
    'bot_short_memory',
    'bot_task_control', 'bot_task_create', 'bot_task_list', 'bot_task_publish',
  ]);
  const remember = tool('bot_memory_remember');
  assert.equal(remember.parameters.additionalProperties, false);
  assert.deepEqual(remember.parameters.required, ['text']);
  const result = await call('bot_memory_search', 'session-alice', { query: 'anything' });
  assert.equal(result.ok, true);
  assert.match(result.report, /No active memory/);
  assert.match(remember.output.render({}, { ok: true, report: 'rendered report' })[0].text, /rendered report/);
  assert.equal(remember.output.render({}, {})[0].text, '');
});

test('memory store serializes concurrent writers and rolls back failed mutations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-store-'));
  let sequence = 0;
  const store = new MemoryStore({
    root,
    clock: () => new Date(Date.UTC(2026, 11, 19, 0, 0, sequence++)),
    idFactory: () => `mem_${++sequence}`,
  });
  const revisions = await Promise.all(Array.from({ length: 24 }, (_, index) => store.mutate('alice', (draft) => {
    const seen = draft.revision;
    draft.memories.push({ id: `record-${index}` });
    return { result: seen };
  })));
  assert.deepEqual(revisions.sort((a, b) => a - b), Array.from({ length: 24 }, (_, index) => index));
  assert.equal((await store.read('alice')).memories.length, 24);
  assert.equal((await store.read('alice')).revision, 24);

  const before = await store.read('alice');
  await assert.rejects(() => store.mutate('alice', (draft) => {
    draft.memories.push({ id: 'must-not-land' });
    throw new Error('user write failed');
  }), /user write failed/);
  assert.deepEqual(await store.read('alice'), before);
  assert.throws(() => assertBotId('../escape'), /ASCII/);
  assert.equal(store.pathFor('alice').includes('..'), false);
});

test('query tokenizer and ranking are local, source-preserving, and active-only', () => {
  assert.deepEqual(queryTokens('咖啡'), ['咖啡']);
  assert.deepEqual(queryTokens('用户 喜欢 Coffee!'), ['coffee', '用户', '户喜', '喜欢']);
  const base = {
    kind: 'fact', origin: 'user_explicit', source: { sessionId: 'session-alice', channel: 'native', at: '2026-12-19T00:00:00.000Z' },
    updatedAt: '2026-12-19T00:01:00.000Z',
  };
  const memories = [
    { ...base, id: 'a', text: 'User likes coffee', status: 'active' },
    { ...base, id: 'b', text: 'User likes coffee and tea', status: 'candidate' },
    { ...base, id: 'c', text: 'User forgot coffee', status: 'forgotten' },
    { ...base, id: 'd', text: '咖啡偏好', status: 'active' },
  ];
  assert.deepEqual(rankMemories(memories, 'coffee').map(({ id }) => id), ['a']);
  assert.deepEqual(rankMemories(memories, '咖啡').map(({ id }) => id), ['d']);
  const [hit] = rankMemories(memories, 'coffee');
  assert.equal(hit.source.sessionId, 'session-alice');
  assert.equal(hit.score > 0, true);
  assert.deepEqual(rankMemories(memories, '   '), []);
});

test('entrypoint mounts without a live profile and detects corrupted state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-entry-'));
  const ctx = new FakeCtx();
  const mounted = apply(ctx, { storeRoot: root, bots: [{ id: 'alice' }], bindings: { 'session-alice': 'alice' } });
  assert.equal(mounted, undefined, 'Cordis plugin apply must return undefined, not an arbitrary runtime object');
  t.after(() => { ctx.dispose(); });
  assert.equal(ctx.tools.registered.size, 26);
  assert.equal(typeof ctx.promptContext.text, 'function');
  // Exercise the mounted service behavior on its own data root; the plugin
  // mounted above owns `root` and must not be double-leased in this process.
  const directRoot = await mkdtemp(join(tmpdir(), 'dsh-bot-core-entry-direct-'));
  const store = new MemoryStore({ root: directRoot });
  const directCtx = new FakeCtx();
  const directConfig = resolveConfig({ storeRoot: directRoot, bots: [{ id: 'alice' }], bindings: { 'session-alice': 'alice' } });
  const core = new BotCore({ ctx: directCtx, config: directConfig, store, logger: directCtx.logger }).start();
  t.after(() => { core.dispose(); directCtx.dispose(); });
  await writeFile(store.pathFor('alice'), '{broken json');
  await assert.rejects(() => store.read('alice'), SyntaxError);
  assert.match(core.renderBotContext('session-alice'), /Evolving profile unavailable/);
  core.config.context.autoLoadPrivateMemories = true;
  assert.match(core.renderBotContext('session-alice'), /Private memory unavailable this turn/);
  assert.match(core.renderBotContextFromAssembly({ agent: { session: { id: 'session-alice' } } }), /Private memory unavailable this turn/);
});

test('completed turns passively raise a private reflection cue and growth tools connect moments, trial lessons and confirmation', async (t) => {
  const { core, ctx, call, store } = await fixture(t, {
    growth: { reflectEveryTurns: 2, maxPromptChars: 6000 },
    context: { autoLoadGrowthDetails: true },
  });
  const settle = async (predicate) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await predicate()) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.fail('growth turn count did not settle');
  };
  assert.doesNotMatch(core.renderBotContext('session-alice'), /Growth checkpoint due/);
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-unknown' } } });
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } }, aborted: true });
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } }, interrupted: true });
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } }, stopReason: 'interrupted' });
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } }, stopReason: 'aborted' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await core.growth.read('alice')).review.totalTurns, 0, 'unbound or aborted turns are not counted');
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } } });
  await settle(async () => (await core.growth.read('alice')).review.totalTurns === 1);
  assert.doesNotMatch(core.renderBotContext('session-alice'), /Growth checkpoint due/);
  ctx.emit('agent/turn-stopping', { agent: { session: { id: 'session-alice' } } });
  await settle(async () => (await core.growth.read('alice')).review.turnsSinceReflection === 2);
  assert.match(core.renderBotContext('session-alice'), /Growth checkpoint due/);
  assert.equal((await core.growth.read('bob')).review.totalTurns, 0);

  const moment = await call('bot_growth_moment', 'session-alice', {
    action: 'record', title: '第一次一起选歌', detail: '她发来三首歌，让我挑一首当周末背景音乐。', meaning: '她喜欢有参与感的小选择',
  });
  assert.equal(moment.ok, true);
  assert.equal(moment.item.status, 'active');
  assert.equal(ctx.tools.registered.get('bot_growth_moment').parameters.additionalProperties, false);
  const reflected = await call('bot_growth_reflect', 'session-alice', {
    action: 'record', trigger: 'valuable-exchange', situation: '她让我直接挑背景音乐。',
    response: '我挑了一首并说明适合哪种时刻，同时问她周六想不想换一首。',
    outcome: '她说这个选择刚好，后来主动发了另一首。', lesson: '遇到让她参与的小选择，给出一个明确选择和一句轻松理由。',
  });
  assert.equal(reflected.ok, true);
  assert.equal(reflected.item.status, 'learning');
  const afterReflection = await core.growth.read('alice');
  assert.equal(afterReflection.review.turnsSinceReflection, 0);
  assert.equal(afterReflection.review.totalReflections, 1);
  let prompt = core.renderBotContext('session-alice');
  assert.match(prompt, /第一次一起选歌/);
  assert.match(prompt, /### Tentative lessons/);
  assert.match(prompt, /给出一个明确选择和一句轻松理由/);
  assert.match(prompt, /no user approval is needed/);
  assert.doesNotMatch(reflected.report, /until the user explicitly validates/);
  assert.doesNotMatch(prompt, /Growth checkpoint due/);
  const trialOutcome = '下一晚她又让我替她选歌，我给了明确的一首和轻松理由；她笑着说这样最省心，还主动分享给了朋友。';
  await assert.rejects(() => call('bot_growth_reflect', 'session-bob', { action: 'confirm', reflectionId: reflected.item.id, trialOutcome }), /belongs to this Bot/);
  const confirmed = await call('bot_growth_reflect', 'session-alice', { action: 'confirm', reflectionId: reflected.item.id, trialOutcome });
  assert.equal(confirmed.item.status, 'confirmed');
  assert.equal(confirmed.item.confirmedBy, 'self-review');
  assert.equal(confirmed.item.trials[0].outcome, trialOutcome);
  assert.match(confirmed.report, /self-validated small practice/);
  prompt = core.renderBotContext('session-alice');
  assert.match(prompt, /### Self-adopted practices/);
  assert.doesNotMatch(prompt, /### Tentative lessons/);
  const forgotten = await call('bot_growth_moment', 'session-alice', { action: 'forget', momentId: moment.item.id, reason: '用户不想保留这个片刻' });
  assert.equal(forgotten.item.status, 'forgotten');
  assert.equal(core.renderBotContext('session-alice').includes('第一次一起选歌'), false);
  assert.equal(JSON.stringify((await store.read('bob')).growth ?? {}).includes('第一次一起选歌'), false);
});
