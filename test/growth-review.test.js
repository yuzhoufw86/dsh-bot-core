import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotCore, resolveConfig } from '../src/service.js';
import { MemoryStore } from '../src/store.js';
import { GrowthReviewAutopilot } from '../src/growth-review.js';

class FakeCtx {
  constructor() {
    this.tools = { register: (tool) => { (this.tools.map ??= new Map()).set(tool.name, tool); return () => {}; } };
    this.systemPrompt = { context: () => () => {}, section: () => () => {} };
    this.warnings = [];
    this.logger = { info() {}, warn: (...args) => this.warnings.push(args.join(' ')) };
  }
  effect(factory) { return factory(); }
  on() { return () => {}; }
  get() { return undefined; }
}

async function fixture(t, complete, { autoCurate = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-growth-review-'));
  const store = new MemoryStore({ root });
  const ctx = new FakeCtx();
  const config = resolveConfig({ storeRoot: root, bots: [{ id: 'alice', displayName: 'Alice', charter: 'Alice charter.' }], bindings: {}, growth: { reflectEveryTurns: 3 }, shortTermMemory: { autoCurate, curateEveryTurns: 2 } });
  const core = new BotCore({ ctx, config, store, logger: ctx.logger }).start();
  const review = new GrowthReviewAutopilot(core, { complete, debounceMs: 10 });
  t.after(() => { review.stop(); core.dispose(); });
  return { core, review, ctx };
}

const validDecision = JSON.stringify({ reflect: true, situation: 'A user asked for a review while a deadline was close.', response: 'The Bot proposed a short checklist and asked what mattered most.', outcome: 'The user used the checklist to choose the next step.', lesson: 'Ask which constraint matters most before offering a long plan.' });

test('a due turn threshold performs a real model-authored reflection once, with its own evidence', async (t) => {
  let calls = 0;
  let captured;
  const { core, review } = await fixture(t, async (request) => { calls += 1; captured = request; return validDecision; });
  await core.shortTermMemory.remember('alice', { text: 'A user asked for a review. I offered a checklist. The user chose the next step.' }, { channel: 'auto' });
  assert.equal((await core.growth.noteTurn('alice')).due, false);
  assert.equal((await core.growth.noteTurn('alice')).due, false);
  assert.equal(review.kick('alice'), true);
  await review.waitForIdle();
  assert.equal(calls, 0, 'below-threshold kick must not call the model');
  assert.equal((await core.growth.read('alice')).reflections.length, 0);
  assert.equal((await core.growth.noteTurn('alice')).due, true);
  assert.equal(review.kick('alice'), true);
  assert.equal(review.kick('alice'), false, 'duplicate due signals coalesce');
  await review.waitForIdle();
  assert.equal(calls, 1);
  assert.match(captured.evidence, /user asked for a review/);
  const g = await core.growth.read('alice');
  assert.equal(g.reflections.length, 1);
  assert.equal(g.reflections[0].status, 'learning');
  assert.equal(g.reflections[0].trigger, 'periodic');
  assert.equal(g.reflections[0].lesson, 'Ask which constraint matters most before offering a long plan.');
  assert.equal(g.reflections[0].source.channel, 'growth-auto-review');
  assert.equal(g.review.turnsSinceReflection, 0);
});

test('a declining or malformed model decision is not fabricated into a reflection', async (t) => {
  for (const reply of ['{"reflect":false}', 'not json']) {
    const { core, review } = await fixture(t, async () => reply);
    await core.shortTermMemory.remember('alice', { text: 'Only a trivial greeting happened.' }, { channel: 'auto' });
    for (let i = 0; i < 3; i += 1) await core.growth.noteTurn('alice');
    review.kick('alice');
    await review.waitForIdle();
    const g = await core.growth.read('alice');
    assert.equal(g.reflections.length, 0, `reply ${reply} must not create an invented lesson`);
    assert.equal(g.review.turnsSinceReflection, 3, 'the review stays due for a later supported attempt');
  }
});

test('startup catch-up queues an already-due Bot exactly once and records its evidence count', async (t) => {
  let calls = 0;
  let captured;
  const { core } = await fixture(t);
  core.growthReview.stop();
  const review = new GrowthReviewAutopilot(core, {
    debounceMs: 10,
    complete: async (request) => { calls += 1; captured = request; return validDecision; },
  });
  t.after(() => review.stop());
  await core.shortTermMemory.remember('alice', { text: 'A user asked for a review. The Bot offered a checklist.' }, { channel: 'auto' });
  for (let i = 0; i < 3; i += 1) await core.growth.noteTurn('alice');
  assert.equal(review.resumeDue(), 1, 'an overdue Bot is caught up after startup');
  await review.waitForIdle();
  assert.equal(calls, 1);
  assert.match(captured.evidence, /Bot offered a checklist/);
  const reflected = await core.growth.read('alice');
  assert.equal(reflected.reflections.length, 1);
  assert.equal(reflected.review.turnsSinceReflection, 0);
  assert.equal((await core.store.read('alice')).growth.reflections[0].source.evidenceEntries, 1);
  assert.equal(review.resumeDue(), 0, 'a completed review is no longer due on the next startup cue');
});

test('growth review reads raw turn evidence without waiting for a curator that will forget it', async (t) => {
  const { core, review, ctx } = await fixture(t, async ({ evidence }) => {
    assert.match(evidence, /raw turn evidence/);
    return validDecision;
  }, { autoCurate: true });
  let releaseCurator;
  const curatorGate = new Promise((resolve) => { releaseCurator = resolve; });
  const safety = setTimeout(() => releaseCurator(), 1500);
  t.after(() => { clearTimeout(safety); releaseCurator(); });
  const llm = {
    async prepareCall(config) {
      return {
        config,
        async *stream(request) {
          await curatorGate;
          const prompt = request.messages[0].content[0].text;
          const ids = [...prompt.matchAll(/\[(stm_[^\]]+)\][^\n]*unreviewed/g)].map((match) => match[1]);
          yield { type: 'text-delta', text: JSON.stringify({ operations: ids.map((id) => ({ op: 'forget', id, reason: 'low-value task status' })) }) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  ctx.get = (name) => name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'fixture-provider', model: 'fixture-model' }) } : undefined;
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'First raw turn evidence.' }] } },
    { type: 'assistant/message', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'First answer.' }] } } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: 'Second raw turn evidence.' }] } },
    { type: 'assistant/message', seq: 7, data: { turn: 2, message: { content: [{ type: 'text', text: 'Second answer.' }] } } },
    { type: 'turn/end', seq: 8, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  const session = { id: 'session-alice', seq: 9, async readEvents(from, to) { return events.filter((event) => event.seq >= from && event.seq < to); } };
  await core.shortTermMemory.captureCompletedTurn('alice', session, events[3]);
  await core.shortTermMemory.captureCompletedTurn('alice', session, events[7]);
  for (let i = 0; i < 3; i += 1) await core.growth.noteTurn('alice');
  review.kick('alice');
  await review.waitForIdle();
  assert.equal((await core.growth.read('alice')).reflections.length, 1, 'review completes while the optional curator is still in flight');
  releaseCurator();
  await core.shortTermMemory.idleCuration();
  assert.equal((await core.shortTermMemory.list('alice')).length, 0, 'the curator can still forget the ephemeral pool afterward');
  assert.equal((await core.growth.read('alice')).reflections.length, 1, 'the durable model-authored reflection remains');
});

test('the real host route prepares the default model call before streaming its reflection', async (t) => {
  const { core, review, ctx } = await fixture(t);
  let preparedConfig;
  let streamedRequest;
  const llm = {
    async prepareCall(config) {
      preparedConfig = config;
      return {
        config: { ...config, prepared: true },
        async *stream(request) {
          streamedRequest = request;
          yield { type: 'text-delta', text: validDecision.slice(0, 20) };
          yield { type: 'text-delta', text: validDecision.slice(20) };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
    async *stream() { throw new Error('unprepared fallback must not be used'); },
  };
  const route = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'low' };
  ctx.get = (name) => name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => route } : undefined;
  await core.shortTermMemory.remember('alice', { text: 'A user asked for a review; the Bot offered a checklist.' }, { channel: 'auto' });
  for (let i = 0; i < 3; i += 1) await core.growth.noteTurn('alice');
  review.kick('alice');
  await review.waitForIdle();
  assert.deepEqual({ provider: preparedConfig.provider, model: preparedConfig.model, maxTokens: preparedConfig.maxTokens, reasoningEffort: preparedConfig.reasoningEffort }, { ...route, maxTokens: 700 });
  assert.equal(streamedRequest.prepared, true);
  assert.equal(streamedRequest.purpose, 'bot-growth-review');
  assert.equal(streamedRequest.signal instanceof AbortSignal, true);
  assert.equal((await core.growth.read('alice')).reflections[0].lesson, 'Ask which constraint matters most before offering a long plan.');
});
