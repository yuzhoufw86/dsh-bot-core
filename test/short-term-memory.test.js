import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../src/service.js';
import { BotCore } from '../src/service.js';
import { MemoryStore } from '../src/store.js';
import {
  ShortTermMemoryService,
  resolveShortTermMemoryConfig,
  normalizeShortTermText,
  looksLikeCredentialMaterial,
} from '../src/short-term-memory.js';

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
      context: (entry) => { this.promptContext = entry; return () => { this.promptContext = null; }; },
    };
    this.listeners = new Map();
    this.disposers = [];
    this.logger = { info() {}, warn: (...args) => { this.warnings.push(args.join(' ')); } };
    this.warnings = [];
    this.llm = undefined;
  }
  effect(factory) { this.disposers.push(factory()); }
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
    return () => this.listeners.get(name)?.delete(fn);
  }
  emit(name, ...payload) { for (const fn of this.listeners.get(name) ?? []) fn(...payload); }
  get(name) {
    if (name === 'llm') return this.llm;
    if (name === 'dshIm') return this.dshIm;
    return undefined;
  }
  dispose() { for (const dispose of this.disposers) dispose?.(); }
}

async function fixture(t, { shortTermMemory = {}, llm, bots, bindings } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-stm-test-'));
  let now = Date.UTC(2026, 11, 26, 0, 0, 0);
  const clock = () => new Date(now);
  const store = new MemoryStore({ root, clock });
  const ctx = new FakeCtx();
  ctx.llm = llm;
  const config = resolveConfig({
    storeRoot: root,
    bots: bots ?? [{ id: 'alice', displayName: 'Alice', charter: 'ALICE CHARTER' }, { id: 'bob', displayName: 'Bob', charter: 'BOB CHARTER' }],
    bindings: bindings ?? { 'session-alice': 'alice', 'session-bob': 'bob' },
    shortTermMemory,
  });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger }).start();
  core.reportHostService(config.bots.map((bot) => bot.id), { source: 'stm-test-host' });
  t.after(() => { core.dispose(); ctx.dispose(); });
  const tool = (name) => {
    const found = ctx.tools.registered.get(name);
    assert.ok(found, `tool ${name} should be registered`);
    return found;
  };
  const call = (name, sessionId, args = {}) => tool(name).execute(args, {
    agent: { session: { id: sessionId } }, callId: 'stm-test-call',
  });
  return {
    root, store, ctx, core, config, tool, call,
    advance(ms) { now += ms; },
    sessionEvent(sessionId, event) {
      for (const fn of ctx.listeners.get('session/event') ?? []) fn({ id: sessionId }, event);
    },
  };
}

test('short-term configuration is opt-out, bounded, and validates an explicit route', () => {
  const off = resolveShortTermMemoryConfig(false);
  assert.equal(off.enabled, false);
  const c = resolveShortTermMemoryConfig({
    maxEntries: 999, maxEntryChars: 2, maxTotalChars: 1, ttlHours: 0, curateEveryTurns: 0,
    route: { provider: ' p ', model: ' m ' },
  });
  assert.equal(c.enabled, true);
  assert.equal(c.autoCurate, true);
  assert.equal(c.injectPrompt, true);
  assert.equal(c.maxEntries, 100);
  assert.equal(c.maxEntryChars, 40);
  assert.equal(c.maxTotalChars, 100);
  assert.equal(c.ttlHours, 1);
  assert.equal(c.curateEveryTurns, 1);
  assert.deepEqual(c.route, { provider: 'p', model: 'm' });
  assert.throws(() => resolveShortTermMemoryConfig({ route: { provider: 'p' } }), /requires non-empty/);
  assert.throws(() => resolveShortTermMemoryConfig('yes'), /object or false/);
  assert.equal(resolveConfig({ shortTermMemory: false }).shortTermMemory.enabled, false);
  assert.equal(normalizeShortTermText('  one\n\t two  ', 100), 'one two');
  assert.equal(looksLikeCredentialMaterial('Authorization: Bearer abcdefghijklmnop'), true);
});

test('Bot-scoped manual pool supports list/search/remember/update/merge/forget and prompt injection', async (t) => {
  const { call, core, ctx, tool } = await fixture(t, {
    shortTermMemory: { maxEntries: 6, maxPromptEntries: 4, maxPromptChars: 500, autoCurate: false },
  });
  assert.ok(tool('bot_short_memory'));
  const empty = await call('bot_short_memory', 'session-alice', { action: 'list' });
  assert.equal(empty.entries.length, 0);
  assert.match(empty.report, /Do not infer/);

  const a = await call('bot_short_memory', 'session-alice', { action: 'remember', text: 'Alice is coordinating the migration rollout', kind: 'task' });
  const b = await call('bot_short_memory', 'session-alice', { action: 'remember', text: 'Rollout review is scheduled for Friday', kind: 'open-loop' });
  const bob = await call('bot_short_memory', 'session-bob', { action: 'remember', text: 'BOB ONLY PRIVATE CONTEXT' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(bob.entry.source.sessionId, 'session-bob');

  const aliceList = await call('bot_short_memory', 'session-alice', { action: 'list' });
  assert.equal(aliceList.entries.length, 2);
  assert.ok(aliceList.entries.every((entry) => entry.source.sessionId !== 'session-bob'));
  const search = await call('bot_short_memory', 'session-alice', { action: 'search', query: 'Friday rollout' });
  assert.ok(search.entries.length >= 1);
  assert.match(search.entries[0].text, /rollout|Friday/i);

  const updated = await call('bot_short_memory', 'session-alice', { action: 'update', memoryId: a.entry.id, text: 'Alice coordinates migration rollout v2', kind: 'task' });
  assert.equal(updated.entry.text, 'Alice coordinates migration rollout v2');
  const merged = await call('bot_short_memory', 'session-alice', { action: 'merge', memoryIds: [a.entry.id, b.entry.id], text: 'Migration rollout v2 is coordinated by Alice; review is due Friday.', kind: 'task' });
  assert.equal(merged.removed, 2);
  assert.equal((await call('bot_short_memory', 'session-alice', { action: 'list' })).entries.length, 1);
  await assert.rejects(() => call('bot_short_memory', 'session-alice', { action: 'update', memoryId: bob.entry.id, text: 'cross-bot write' }), /not found for this Bot/);

  // A Bot with no long-term memories and no growth still gets its own pool.
  const pa = core.renderBotContext('session-alice');
  assert.match(pa, /Short-term rolling memory/);
  assert.match(pa, /Migration rollout v2/);
  assert.doesNotMatch(pa, /BOB ONLY/);
  const pb = core.renderBotContext('session-bob');
  assert.match(pb, /BOB ONLY PRIVATE CONTEXT/);
  assert.doesNotMatch(pb, /Migration rollout v2/);

  const forgotten = await call('bot_short_memory', 'session-alice', { action: 'forget', memoryId: merged.entry.id });
  assert.equal(forgotten.forgotten, true);
  assert.equal((await call('bot_short_memory', 'session-alice', { action: 'list' })).entries.length, 0);
  assert.doesNotMatch(core.renderBotContext('session-alice'), /Migration rollout v2/);
  // Long-term private memory was never touched.
  assert.equal((await core.listMemories('alice', 'all')).length, 0);
});

test('pool bounds, expiry, dedupe, and credential blocking are deterministic', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-stm-bound-'));
  let now = Date.UTC(2026, 11, 26, 0, 0, 0);
  const service = new ShortTermMemoryService({
    root,
    bots: [{ id: 'alice' }, { id: 'bob' }],
    config: resolveShortTermMemoryConfig({ maxEntries: 3, maxEntryChars: 60, maxTotalChars: 110, ttlHours: 1 }),
    ctx: new FakeCtx(),
    clock: () => new Date(now),
  });
  for (const text of ['first ' + 'a'.repeat(59), 'second fact', 'third fact', 'fourth newest fact']) {
    await service.remember('alice', { text });
  }
  let entries = await service.list('alice');
  assert.ok(entries.length <= 3);
  assert.match(entries[0].text, /fourth newest/);
  assert.equal(entries.some((entry) => /first/.test(entry.text)), false);
  assert.ok(entries.every((entry) => entry.text.length <= 60));
  assert.ok(entries.reduce((sum, entry) => sum + entry.text.length, 0) <= 110);
  await service.remember('alice', { text: 'second fact', kind: 'fact' });
  assert.equal((await service.list('alice')).filter((entry) => entry.text === 'second fact').length, 1);
  await assert.rejects(() => service.remember('alice', { text: 'api key = supersecretvalue123' }), /credential-like/);
  await assert.rejects(() => service.remember('bob', { text: 'auth token: abcdef123456789' }), /credential-like/);
  assert.equal((await service.list('bob')).length, 0);
  assert.equal((await service.list('alice')).some((entry) => /supersecret/.test(entry.text)), false);
  now += 2 * 3600000;
  assert.deepEqual(await service.list('alice'), []);
  assert.equal(service.renderPromptSync('alice'), '');
  await assert.rejects(() => service.list('unknown'), /configured Bot/);
});

test('durable completed turns are captured from only their own turn, without an LLM', async (t) => {
  const { core, ctx, sessionEvent } = await fixture(t, { shortTermMemory: { autoCurate: false, maxScanEvents: 80 } });
  assert.equal(ctx.tools.registered.has('bot_short_memory'), true);
  const calls = [];
  const session = {
    id: 'session-alice',
    async readEvents(from, to) {
      calls.push([from, to]);
      return [
        { type: 'turn/start', seq: 2, data: { turn: 1 } },
        { type: 'user/message', seq: 3, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RUNTIME CONTEXT MUST NOT ENTER POOL' }] } },
        { type: 'user/message', seq: 4, data: { content: [{ type: 'text', text: 'Please track the migration review.' }] } },
        { type: 'assistant/message', seq: 5, data: { turn: 1, message: { content: [{ type: 'text', text: 'I will keep track of it.' }, { type: 'tool-call', id: 't', name: 'noop', input: {} }] } } },
        { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } },
      ];
    },
  };
  ctx.emit('session/event', session, { type: 'turn/end', seq: 6, data: { reason: { kind: 'error' } } });
  await core.shortTermMemory.idle();
  assert.equal(calls.length, 0, 'failed turns are ignored before reading durable events');
  ctx.emit('session/event', session, { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } });
  ctx.emit('session/event', session, { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } });
  await core.shortTermMemory.idle();
  const entries = await core.shortTermMemory.list('alice');
  assert.equal(entries.length, 1);
  assert.match(entries[0].text, /Please track the migration review/);
  assert.match(entries[0].text, /I will keep track of it/);
  assert.doesNotMatch(entries[0].text, /RUNTIME CONTEXT|tool-call|noop/);
  assert.equal(entries[0].curated, false);
  assert.equal(entries[0].source.channel, 'auto');
  assert.equal(entries[0].source.sessionId, 'session-alice');
  assert.deepEqual(calls[0], [0, 7]);
  assert.equal((await core.shortTermMemory.list('bob')).length, 0);

  const stored = JSON.parse(await readFile(core.shortTermMemory.root + '/alice.json', 'utf8'));
  assert.equal(stored.schema, 1);
  assert.equal(stored.turnCount, 1, 'the duplicate session/event delivery must not advance the turn count twice');
  assert.equal(stored.pending.length, 1, 'pending follows the retained digest');
  assert.equal(ctx.warnings.some((line) => /curation/.test(line)), false, 'autoCurate=false makes no model call');
  const manuallyReviewed = await core.shortTermMemory.update('alice', entries[0].id, { text: entries[0].text, kind: 'fact' });
  assert.equal(manuallyReviewed.entry.kind, 'fact');
  assert.equal(manuallyReviewed.entry.curated, true);
  assert.equal(JSON.parse(await readFile(core.shortTermMemory.root + '/alice.json', 'utf8')).pending.length, 0, 'a manual edit removes the raw digest from automatic review');
});

test('turn-stopping safety hook captures the newest durable completed turn once without session/event delivery', async (t) => {
  const { core, ctx } = await fixture(t, { shortTermMemory: { autoCurate: false } });
  const session = {
    id: 'session-alice', seq: 7,
    async readEvents(from, to) {
      return [
        { type: 'turn/start', seq: 2, data: { turn: 1 } },
        { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: 'No event subscription in this test.' }] } },
        { type: 'assistant/message', seq: 4, data: { turn: 1, message: { content: [{ type: 'text', text: 'The durable log is enough.' }] } } },
        { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } },
      ].filter((event) => event.seq >= from && event.seq < to);
    },
  };
  ctx.emit('agent/turn-stopping', { agent: { session }, stopReason: 'end_turn' });
  await new Promise((resolve) => setTimeout(resolve, 180));
  await core.shortTermMemory.idle();
  ctx.emit('agent/turn-stopping', { agent: { session }, stopReason: 'end_turn' });
  await new Promise((resolve) => setTimeout(resolve, 180));
  await core.shortTermMemory.idle();
  const entries = await core.shortTermMemory.list('alice');
  assert.equal(entries.length, 1);
  assert.match(entries[0].text, /No event subscription/);
  assert.match(entries[0].text, /durable log is enough/);
  assert.equal(entries[0].source.eventSeq, 5);
  const stored = JSON.parse(await readFile(core.shortTermMemory.root + '/alice.json', 'utf8'));
  assert.equal(stored.turnCount, 1);
});

test('turn-stopping safety hook waits for the turn it stopped instead of capturing the previous completed turn', async (t) => {
  const { core, ctx } = await fixture(t, { shortTermMemory: { autoCurate: false } });
  let appended = false;
  const events = [
    { type: 'turn/start', seq: 2, data: { turn: 1 } },
    { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: 'Old turn.' }] } },
    { type: 'assistant/message', seq: 4, data: { turn: 1, message: { content: [{ type: 'text', text: 'Old answer.' }] } } },
    { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 6, data: { turn: 2 } },
    { type: 'user/message', seq: 7, data: { content: [{ type: 'text', text: 'Current turn.' }] } },
  ];
  const session = {
    id: 'session-alice', seq: 8,
    async readEvents(from, to) {
      if (appended) {
        events.push(
          { type: 'assistant/message', seq: 8, data: { turn: 2, message: { content: [{ type: 'text', text: 'Current answer.' }] } } },
          { type: 'turn/end', seq: 9, data: { turn: 2, reason: { kind: 'completed' } } },
        );
        appended = false;
      }
      return events.filter((event) => event.seq >= from && event.seq < to);
    },
  };
  ctx.emit('agent/turn-stopping', { turn: 2, agent: { session }, stopReason: 'end_turn' });
  await new Promise((resolve) => setTimeout(resolve, 180));
  await core.shortTermMemory.idle();
  assert.equal((await core.shortTermMemory.list('alice')).length, 0, 'the previous turn is not evidence that this turn ended');
  session.seq = 10;
  appended = true;
  await new Promise((resolve) => setTimeout(resolve, 500));
  await core.shortTermMemory.idle();
  const entries = await core.shortTermMemory.list('alice');
  assert.equal(entries.length, 1);
  assert.match(entries[0].text, /Current turn/);
  assert.doesNotMatch(entries[0].text, /Old turn/);
  assert.equal(entries[0].source.turn, 2);
  assert.equal(entries[0].source.eventSeq, 9);
});

test('auxiliary curator proactively consolidates one turn and keeps malformed replies from corrupting the pool', async (t) => {
  const requests = [];
  let malformed = false;
  const llm = {
    async prepareCall(options, signal, configure) {
      assert.equal(options.provider, 'test-provider');
      assert.equal(options.model, 'tiny-curator');
      assert.ok(signal instanceof AbortSignal);
      assert.equal(configure, undefined);
      return {
        config: { ...options, maxTokens: 444, reasoningEffort: 'low' },
        async *stream(request) {
          requests.push(request);
          const prompt = request.messages[0].content[0].text;
          const id = prompt.match(/\[(stm_[0-9a-f-]+)\][^\n]*unreviewed/)?.[1];
          assert.ok(id, 'curator sees the raw turn id');
          if (malformed) {
            yield { type: 'text-delta', text: 'not-json' };
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          const json = JSON.stringify({ operations: [{
            op: 'update', id, kind: 'open-loop', reason: 'keep only working context',
            text: 'User is tracking the migration review next Friday.',
          }] });
          // Real DSH streams both deltas and block-end. Only one copy is used.
          yield { type: 'text-delta', text: json };
          yield { type: 'block-end', block: { type: 'text', text: json } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const { core, ctx, sessionEvent } = await fixture(t, {
    llm,
    shortTermMemory: {
      autoCurate: true, curateEveryTurns: 1, maxOutputTokens: 700,
      route: { provider: 'test-provider', model: 'tiny-curator' },
    },
  });
  let revision = 0;
  const session = {
    id: 'session-alice',
    async readEvents() {
      revision += 1;
      return [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: revision === 1 ? 'Track the migration review next Friday for me.' : 'Second completed turn adds detail.' }] } },
        { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'Noted.' }] } } },
      ];
    },
  };
  ctx.emit('session/event', session, { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } });
  await core.shortTermMemory.idle();
  let entries = await core.shortTermMemory.list('alice');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].purpose, 'bot-short-memory-curation');
  assert.equal(requests[0].system, (await import('../src/short-term-memory.js')).CURATOR_SYSTEM_PROMPT);
  assert.equal(requests[0].maxTokens, 444, 'prepared model caps are retained');
  assert.match(requests[0].messages[0].content[0].text, /unreviewed/);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].curated, true);
  assert.match(entries[0].text, /migration review next Friday/);
  assert.doesNotMatch(entries[0].text, /Real DSH|not-json/);

  malformed = true;
  ctx.emit('session/event', session, { type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } });
  await core.shortTermMemory.idle();
  entries = await core.shortTermMemory.list('alice');
  assert.equal(entries.length, 2, 'invalid model JSON leaves the deterministic raw digest in place');
  assert.ok(ctx.warnings.some((line) => /invalid JSON/.test(line)));
  const stored = JSON.parse(await readFile(core.shortTermMemory.root + '/alice.json', 'utf8'));
  assert.equal(stored.pending.length, 1, 'the malformed review stays pending for a later retry');
  // A manual retry after the model recovers processes the pending digest.
  malformed = false;
  const retried = await core.shortTermMemory.curate('alice');
  assert.equal(retried.applied, 1);
  assert.equal((await core.shortTermMemory.list('alice')).length, 1);
  assert.equal(ctx.tools.registered.has('bot_short_memory'), true);
});

test('Bot membership follows the runtime roster populated after service construction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-stm-dynamic-'));
  const bots = [];
  const service = new ShortTermMemoryService({
    root,
    bots,
    config: resolveShortTermMemoryConfig({ autoCurate: false }),
    logger: { warn() {} },
  });
  // BotCore.start() causes the lifecycle registry to fill this same array.
  bots.push({ id: 'alice', displayName: 'Alice' });
  const saved = await service.remember('alice', { kind: 'fact', text: 'Runtime roster membership is live.' }, { channel: 'test' });
  assert.ok(saved.entry?.id);
  assert.equal((await service.list('alice')).length, 1);
  await assert.rejects(() => service.remember('stranger', { text: 'Must be refused.' }), (error) => error?.code === 'UNKNOWN_BOT');
});
