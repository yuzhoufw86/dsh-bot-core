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

const validDecision = JSON.stringify({
  reflect: true,
  situation: 'A user asked for a review while a deadline was close.',
  response: 'The Bot proposed a short checklist and asked what mattered most.',
  outcome: 'The user used the checklist to choose the next step.',
  lesson: 'Ask which constraint matters most before offering a long plan.',
  profile: [{
    text: 'User has asked for a review and prefers a checklist before a long plan.',
    category: 'communication', basis: 'stated', confidence: 1,
    evidence: 'A user asked for a review. I offered a checklist.',
  }],
});

test('a due turn threshold performs a real model-authored reflection once, with its own evidence', async (t) => {
  let calls = 0;
  let captured;
  const { core, review } = await fixture(t, async (request) => { calls += 1; captured = request; return validDecision; });
  await core.shortTermMemory.remember('alice', { text: 'User: A user asked for a review. I offered a checklist.\nAssistant: I asked what mattered most.' }, { channel: 'auto' });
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
  assert.equal(g.profile.length, 1, 'the same evidence-backed review also records the supported profile item');
  assert.equal(g.autoReview.totalReviews, 1);
  assert.equal(g.autoReview.totalProfileReviews, 1);
  assert.equal(g.autoReview.totalProfileItems, 1);
  assert.equal(g.autoReview.lastStatus, 'completed');
  assert.equal(typeof g.autoReview.lastReviewAt, 'string');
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
    assert.equal(g.autoReview.lastStatus, reply === 'not json' ? 'invalid-json' : 'declined');
    assert.equal(g.autoReview.totalReviews, 1, 'the attempt outcome is observable without storing malformed content');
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
  await core.shortTermMemory.remember('alice', { text: 'User: A user asked for a review. I offered a checklist.\nAssistant: I asked what mattered most.' }, { channel: 'auto' });
  for (let i = 0; i < 3; i += 1) await core.growth.noteTurn('alice');
  assert.equal(await review.resumeDue(), 1, 'an overdue Bot is caught up after startup');
  await review.waitForIdle();
  assert.equal(calls, 1);
  assert.match(captured.evidence, /I offered a checklist/);
  const reflected = await core.growth.read('alice');
  assert.equal(reflected.reflections.length, 1);
  assert.equal(reflected.review.turnsSinceReflection, 0);
  assert.equal((await core.store.read('alice')).growth.reflections[0].source.evidenceEntries, 1);
  assert.equal(await review.resumeDue(), 0, 'a completed review is no longer due on the next startup cue');
});

test('profile bootstrap extracts only evidenced observations without consuming the reflection counter', async (t) => {
  let calls = 0;
  let captured;
  const { core } = await fixture(t);
  core.growthReview.stop();
  const review = new GrowthReviewAutopilot(core, {
    debounceMs: 10,
    complete: async (request) => {
      calls += 1;
      captured = request;
      return JSON.stringify({
        reflect: true,
        situation: 'The user stated a stable communication preference.',
        response: 'The Bot noted it.',
        outcome: 'The user did not confirm a reflection here.',
        lesson: 'Use the user preference in later explanations.',
        profile: [
          { text: '用户偏好先看结论，再看支撑数据。', category: 'communication', basis: 'stated', confidence: 1, evidence: '我偏好先看结论再看数据' },
          { text: '用户明确表达过对未证实内容的边界。', category: 'boundary', basis: 'inferred', confidence: 0.55, evidence: '不要猜测我没说过的内容' },
          { text: '没有证据的猜测。', category: 'preference', basis: 'stated', evidence: '' },
        ],
      });
    },
  });
  t.after(() => review.stop());
  const source = '我偏好先看结论再看数据。不要猜测我没说过的内容。';
  await core.shortTermMemory.remember('alice', { text: `User: ${source}` }, { channel: 'auto' });
  await core.growth.noteTurn('alice');
  core.growth.setAdmissionCheck(() => false);
  const originalBot = core.config.bots[0];
  const servedStatus = core.lifecycle.status.call(core.lifecycle, 'alice');
  let admitted = false;
  core.config.bots[0] = { ...originalBot, enabled: false };
  core.lifecycle.status = () => admitted ? servedStatus : { ...servedStatus, status: 'registered', admission: false };
  const promote = setTimeout(() => { admitted = true; core.config.bots[0] = originalBot; }, 30);
  t.after(() => clearTimeout(promote));
  assert.equal(core.growth.readSync('alice').review.totalTurns, 0, 'the host roster may not be reported during startup');
  assert.equal(await review.resumeDue(), 1, 'an empty profile is bootstrapped even before the reflection threshold');
  await review.waitForIdle();
  clearTimeout(promote);
  delete core.lifecycle.status;
  core.config.bots[0] = originalBot;
  assert.equal(calls, 1);
  assert.match(captured.evidence, /先看结论/);
  assert.equal(captured.existingProfile, '');
  const growth = await core.growth.read('alice');
  assert.equal(growth.profile.length, 1, 'automatic profiles accept explicit user-stated facts with an exact quote only');
  assert.deepEqual(growth.profile.map((item) => [item.category, item.basis, item.confidence]), [
    ['communication', 'stated', 1],
  ]);
  assert.equal(growth.profile[0].source.origin, 'model-authored-grounded-profile');
  assert.equal(growth.profile[0].source.evidenceEntries, 1);
  assert.equal(growth.reflections.length, 0, 'bootstrap alone must not record an early reflection');
  assert.equal(growth.review.turnsSinceReflection, 1, 'bootstrap alone must not reset the reflection cadence');
  assert.equal(growth.autoReview.lastStatus, 'completed');
  assert.equal(growth.autoReview.totalProfileReviews, 1);
  assert.equal(growth.autoReview.totalProfileItems, 1, 'only the evidenced, explicitly stated item counts as accepted');
  assert.equal(await review.resumeDue(), 0, 'a populated profile no longer needs bootstrapping at startup');
});

test('assistant summaries, reminders and inexact quotes cannot become automatic user-profile facts', async (t) => {
  let calls = 0;
  const { core } = await fixture(t);
  core.growthReview.stop();
  const review = new GrowthReviewAutopilot(core, {
    debounceMs: 10,
    complete: async (request) => {
      calls += 1;
      assert.match(request.userEvidence, /普通问候/);
      assert.doesNotMatch(request.userEvidence, /detailed reports|SCHEDULE REMINDER/);
      return JSON.stringify({
        reflect: false,
        profile: [
          { text: 'User prefers detailed reports.', category: 'preference', basis: 'stated', confidence: 1, evidence: 'The user prefers detailed reports.' },
          { text: 'User prefers an invented paraphrase.', category: 'preference', basis: 'stated', confidence: 1, evidence: '普通问候且偏好完整报告' },
        ],
      });
    },
  });
  t.after(() => review.stop());
  await core.shortTermMemory.remember('alice', {
    text: 'User: 普通问候。\nAssistant: The user prefers detailed reports.\nUser: [SCHEDULE REMINDER BATCH] scheduled reminder text',
  }, { channel: 'auto' });
  await core.growth.noteTurn('alice');
  assert.equal(await review.resumeDue(), 1);
  await review.waitForIdle();
  assert.equal(calls, 1);
  const growth = await core.growth.read('alice');
  assert.equal(growth.profile.length, 0, 'assistant prose and paraphrases are not user-authored evidence');
  assert.equal(growth.autoReview.totalProfileItems, 0);
  assert.equal(growth.autoReview.lastStatus, 'completed');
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
  assert.deepEqual({ provider: preparedConfig.provider, model: preparedConfig.model, maxTokens: preparedConfig.maxTokens, reasoningEffort: preparedConfig.reasoningEffort }, { ...route, maxTokens: 1200 });
  assert.equal(streamedRequest.prepared, true);
  assert.equal(streamedRequest.purpose, 'bot-growth-review');
  assert.equal(streamedRequest.signal instanceof AbortSignal, true);
  assert.equal((await core.growth.read('alice')).reflections[0].lesson, 'Ask which constraint matters most before offering a long plan.');
});
