import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';
import { MeetingAutopilot, resolveMeetingAutopilotConfig } from '../src/meeting-autopilot.js';

const TARGET_ID = 'meeting-minutes-dm';

class FakeCtx {
  constructor() {
    this.tools = {
      registered: new Map(),
      register: (tool) => {
        this.tools.registered.set(tool.name, tool);
        return () => this.tools.registered.delete(tool.name);
      },
    };
    this.systemPrompt = { context: () => () => {} };
    this.disposers = [];
    this.logger = { info() {}, warn() {} };
  }
  effect(factory) { this.disposers.push(factory()); }
  dispose() { for (const dispose of this.disposers) dispose?.(); }
  get(name) {
    if (name === 'dshIm') return this.dshIm;
    if (name === 'sessionController') return this.sessionController;
    return undefined;
  }
}

class FakeDshIm {
  constructor(botIds) {
    this.botIds = new Set(botIds);
    this.sends = [];
    this.contractVersion = 1;
    this.receiptVersion = 1;
    this.fingerprint = 'f'.repeat(64);
  }
  async describeBot(imBotId) {
    if (!this.botIds.has(imBotId)) throw new Error('no such account');
    return {
      version: 1,
      channel: 'feishu',
      botId: imBotId,
      account: { fingerprint: this.fingerprint },
      capabilities: ['proactive-text-checked'],
    };
  }
  async listTargets(imBotId) {
    if (!this.botIds.has(imBotId)) throw new Error('no such account');
    return [{ targetId: TARGET_ID, kind: 'user', route: { openId: `ou_${imBotId}` } }];
  }
  async sendChecked(imBotId, targetId, text, options) {
    this.sends.push({ imBotId, targetId, text, options });
    return { sent: true };
  }
}

class FakeSessionController {
  constructor(responder, core) {
    this.responder = responder;
    this.core = core;
    this.created = [];
    this.prompts = [];
    this.waitCalls = 0;
    this.sessions = new Map();
  }
  async create(request) {
    if (this.sessions.has(request.sessionId)) throw new Error('duplicate session');
    this.sessions.set(request.sessionId, { reply: null });
    this.created.push({
      sessionId: request.sessionId,
      request,
      boundBotId: this.core.config.bindings[request.sessionId] ?? null,
    });
    return { sessionId: request.sessionId, ...(request.agentPreset ? { agentPreset: request.agentPreset } : {}) };
  }
  async prompt(request, signal) {
    if (signal?.aborted) throw new Error('prompt cancelled');
    const session = this.sessions.get(request.sessionId);
    if (!session) throw new Error('unknown session');
    const text = request.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    this.prompts.push({
      sessionId: request.sessionId,
      text,
      mode: request.mode,
      boundBotId: this.core.config.bindings[request.sessionId] ?? null,
      requestId: request.requestId,
    });
    session.reply = await this.responder(text);
    return { accepted: true };
  }
  async wait(request) {
    this.waitCalls += 1;
    const session = this.sessions.get(request.sessionId);
    if (!session) throw new Error('unknown session');
    if (session.reply === null) return { reason: 'timeout', state: { running: true, active: true }, output: { records: [], truncated: false } };
    return {
      reason: 'idle',
      state: { running: false, active: false, queue: [], pendingInput: [], cursor: 2 },
      output: {
        records: [{
          type: 'event',
          event: {
            type: 'assistant/message',
            seq: 1,
            time: Date.now(),
            data: { message: { role: 'assistant', content: [{ type: 'text', text: session.reply }] } },
          },
        }],
        truncated: false,
      },
    };
  }
}

function defaultBots() {
  return [
    { id: 'alice', displayName: 'Alice', imBotId: 'im_alice' },
    { id: 'bob', displayName: 'Bob', imBotId: 'im_bob' },
    { id: 'charlie', displayName: 'Charlie', imBotId: 'im_charlie' },
  ];
}

async function fixture(t, {
  autopilot = { enabled: true, rounds: 2, turnTimeoutMs: 5000, totalTimeoutMs: 30000 },
  responder,
  bots = defaultBots(),
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-meeting-autopilot-'));
  const ctx = new FakeCtx();
  const im = new FakeDshIm(bots.map((bot) => bot.imBotId));
  ctx.dshIm = im;
  const bindings = Object.fromEntries(bots.map((bot) => [`session-${bot.id}`, bot.id]));
  const config = resolveConfig({
    storeRoot: root,
    bots,
    bindings,
    meetingAutopilot: autopilot,
  });
  const store = new MemoryStore({ root });
  const core = new BotCore({ ctx, config, store, clock: () => new Date(), logger: ctx.logger }).start();
  const controller = new FakeSessionController(responder, core);
  ctx.sessionController = controller;
  core.sessionController = controller;
  t.after(() => { core.dispose(); ctx.dispose(); });
  const call = async (name, sessionId, args = {}) => {
    const tool = ctx.tools.registered.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.execute(args, { agent: { session: { id: sessionId } }, callId: 'test-call' });
  };
  return { root, ctx, im, controller, config, store, core, call, bindings };
}

const readableMinutes = '核心结论\n自动纪要正文已生成：保留讨论中的共识与待定事项。\n\n待办事项\n- 无（测试用）';

function discussionResponder(text) {
  if (text.includes('【自动会议 · 发起人整理纪要】')) return readableMinutes;
  if (text.includes('【自动会议 · 参会者会后回应 · ')) {
    const botId = text.match(/你是：.*?（([a-z0-9_-]+)）/i)?.[1];
    assert.ok(botId, 'follow-up prompt should identify the speaking Bot');
    return `${botId} 理解：已读取最终纪要；保留自己会上的观点；待办无。`;
  }
  const round = text.match(/第 (\d+)\/(\d+) 轮/);
  const speaker = text.match(/你是：.*?（([a-z0-9_-]+)）/i);
  assert.ok(round && speaker, 'discussion prompt should declare round and speaker');
  return `${speaker[1]} 在第 ${round[1]} 轮的公开测试发言`;
}

test('configuration is opt-in, bounded, and validates the explicit minutes target', () => {
  const off = resolveMeetingAutopilotConfig();
  assert.equal(off.enabled, false);
  assert.equal(off.rounds, 2);
  assert.equal(off.minutesTargetId, TARGET_ID);
  const clamped = resolveMeetingAutopilotConfig({
    enabled: true, rounds: 99, turnTimeoutMs: 1, totalTimeoutMs: 999999999,
  });
  assert.equal(clamped.enabled, true);
  assert.equal(clamped.rounds, 5);
  assert.equal(clamped.turnTimeoutMs, 5000);
  assert.equal(clamped.totalTimeoutMs, 7200000);
  assert.throws(() => resolveMeetingAutopilotConfig({ minutesTargetId: 'not a saved id' }), /saved target id/);
  assert.throws(() => resolveMeetingAutopilotConfig('on'), /must be an object/);
});

test('a created meeting automatically runs bounded public turns, creator minutes, close, and checked private delivery', async (t) => {
  const { core, controller, im, call, store, ctx, bindings } = await fixture(t, { responder: discussionResponder });
  await call('bot_memory_remember', 'session-alice', { text: 'ALICE-PRIVATE-SECRET-MUST-NOT-LEAK', kind: 'preference' });
  assert.equal((await store.read('alice')).memories.length, 1, 'private memory exists before the meeting');

  const created = await call('bot_meeting_create', 'session-alice', {
    title: '自动会议测试',
    topic: '验证三位 Bot 自动轮流发言并由发起人交付纪要。',
    participants: ['alice', 'bob', 'charlie'],
  });
  const id = created.meeting.meetingId;
  assert.equal(created.meeting.status, 'open');
  await core.meetingAutopilot.waitForIdle();
  assert.deepEqual(core.meetingAutopilot.readState(id).warnings, []);

  const read = await call('bot_meeting_read', 'session-bob', { meetingId: id });
  assert.equal(read.meeting.status, 'closed');
  assert.deepEqual(read.meeting.messages.map((message) => message.sender),
    ['alice', 'bob', 'charlie', 'alice', 'bob', 'charlie']);
  assert.deepEqual(read.meeting.messages.map((message) => message.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(read.meeting.messages.map((message) => message.text),
    [1, 1, 1, 2, 2, 2].map((round, index) => `${['alice', 'bob', 'charlie'][index % 3]} 在第 ${round} 轮的公开测试发言`));
  for (const [botId, count] of [['alice', 2], ['bob', 1], ['charlie', 1]]) {
    const memories = (await store.read(botId)).memories;
    assert.equal(memories.length, count, `${botId} keeps only its own follow-up memory`);
    if (botId === 'alice') continue;
    assert.equal(memories[0].text, `【会议《自动会议测试》会后回应】${botId} 理解：已读取最终纪要；保留自己会上的观点；待办无。`);
    assert.equal(memories[0].status, 'active');
    assert.equal(memories[0].source.meetingId, id);
  }

  assert.equal(controller.prompts.length, 10, 'six discussion turns, creator minutes, then three participant follow-ups');
  assert.deepEqual(controller.prompts.map((prompt) => prompt.boundBotId),
    ['alice', 'bob', 'charlie', 'alice', 'bob', 'charlie', 'alice', 'alice', 'bob', 'charlie']);
  assert.deepEqual(controller.created.map((entry) => entry.boundBotId),
    ['alice', 'bob', 'charlie', 'alice', 'bob', 'charlie', 'alice', 'alice', 'bob', 'charlie']);
  assert.equal(new Set(controller.created.map((entry) => entry.sessionId)).size, 10, 'every turn has a fresh Session');
  assert.equal(new Set(controller.prompts.map((prompt) => prompt.sessionId)).size, 10, 'no model context is reused between turns');
  assert.ok(controller.prompts.every((prompt) => prompt.mode === 'queue'));
  assert.ok(controller.prompts.every((prompt) => !prompt.text.includes('ALICE-PRIVATE-SECRET-MUST-NOT-LEAK')),
    'Bot private memories must never enter the public meeting prompts');
  assert.equal(controller.prompts[6].boundBotId, 'alice', 'only the creator drafts the minutes');
  assert.ok(controller.prompts[6].text.includes('alice 在第 1 轮的公开测试发言'));
  assert.deepEqual(Object.keys(core.config.bindings).sort(), Object.keys(bindings).sort(),
    'temporary per-turn Session bindings must all be released');

  const state = core.meetingAutopilot.readState(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.phase, 'done');
  assert.equal(state.round, 2);
  assert.equal(state.speakerIndex, 0);
  assert.equal(state.turns.length, 6);
  assert.deepEqual(state.warnings, []);
  assert.equal(state.minutesGenerated, true);
  assert.equal(state.closedAt !== null, true);
  assert.equal(state.completedAt !== null, true);

  assert.equal(im.sends.length, 1, 'one meeting produces exactly one minutes direct message');
  const [send] = im.sends;
  assert.equal(send.imBotId, 'im_alice', 'delivery uses the creator Bot identity');
  assert.equal(send.targetId, TARGET_ID);
  assert.ok(send.text.startsWith(state.minutesText), 'the checked DM begins with the complete approved minutes');
  for (const botId of ['alice', 'bob', 'charlie']) {
    assert.ok(controller.prompts.slice(7).some((prompt) => prompt.boundBotId === botId && prompt.text.includes(state.minutesText)),
      `${botId} receives the final minutes in its own fresh session`);
    assert.match(send.text, new RegExp(`${botId} 理解：已读取最终纪要`));
  }
  assert.deepEqual(state.followups.map((entry) => [entry.botId, entry.status, Boolean(entry.memoryId)]),
    [['alice', 'stored', true], ['bob', 'stored', true], ['charlie', 'stored', true]]);
  assert.equal((await core.shortTermMemory.list('alice')).filter((entry) => entry.source.channel === 'meeting').length, 1);
  assert.match(send.text, /^【会议纪要】自动会议测试/);
  assert.match(send.text, /核心结论\n自动纪要正文已生成/);
  assert.match(send.text, /发起人：Alice/);
  assert.match(send.text, /参会：Alice、Bob、Charlie/);
  assert.ok(!send.text.includes('ALICE-PRIVATE-SECRET-MUST-NOT-LEAK'));
  assert.equal(send.options.expectedFingerprint, im.fingerprint);
  assert.match(send.options.expectedTargetDigest, /^[a-f0-9]{64}$/);
});

test('a failed speaker turn degrades to a deterministic minutes draft and still closes and delivers', async (t) => {
  const bots = defaultBots().slice(0, 2);
  let failedDiscussion = false;
  let failedMinutes = false;
  const responder = (text) => {
    if (text.includes('【自动会议 · 参会者会后回应 · ')) return discussionResponder(text);
    if (text.includes('【自动会议 · 发起人整理纪要】')) {
      failedMinutes = true;
      throw new Error('simulated minutes model outage');
    }
    if (text.includes('你是：Bob（bob）')) {
      failedDiscussion = true;
      throw new Error('simulated speaker model outage');
    }
    return discussionResponder(text);
  };
  const { core, controller, im, call, bindings } = await fixture(t, {
    bots,
    responder,
    autopilot: { enabled: true, rounds: 2, turnTimeoutMs: 5000, totalTimeoutMs: 30000, maxConsecutiveTurnFailures: 1 },
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '故障降级测试', topic: '个别模型失败时仍收束并留下公开记录。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await core.meetingAutopilot.waitForIdle();
  assert.equal(failedDiscussion, true);
  assert.equal(failedMinutes, true);

  const read = await call('bot_meeting_read', 'session-alice', { meetingId: id });
  assert.equal(read.meeting.status, 'closed');
  assert.equal(read.meeting.messages.length, 1, 'the failed turn must not create an empty or fabricated public message');
  assert.equal(read.meeting.messages[0].sender, 'alice');

  assert.equal(controller.prompts.length, 5, 'discussion and minutes attempts, then two independent follow-up responses');
  assert.equal(controller.created.length, 5);
  assert.equal(new Set(controller.created.map((entry) => entry.sessionId)).size, 5);
  assert.deepEqual(Object.keys(core.config.bindings).sort(), Object.keys(bindings).sort());

  const state = core.meetingAutopilot.readState(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.minutesGenerated, false);
  assert.equal(state.turns.length, 1);
  assert.equal(state.warnings.length, 2);
  assert.deepEqual(state.warnings.map((warning) => [warning.stage, warning.botId]),
    [['discussion', 'bob'], ['minutes', 'alice']]);
  assert.match(state.warnings[0].message, /simulated speaker model outage/);
  assert.match(state.warnings[1].message, /simulated minutes model outage/);
  assert.match(state.minutesText, /核心结论\n自动主持已收束本轮会议/);
  assert.match(state.minutesText, /alice 在第 1 轮的公开测试发言/);
  assert.match(state.minutesText, /【自动主持提示】/);

  assert.equal(im.sends.length, 1);
  assert.equal(im.sends[0].imBotId, 'im_alice');
  assert.ok(im.sends[0].text.startsWith(state.minutesText));
});

test('one failed speaker is skipped and the remaining discussion continues', async (t) => {
  const bots = defaultBots().slice(0, 2);
  let bobFailures = 0;
  const responder = (text) => {
    if (!text.includes('参会者会后回应') && !text.includes('发起人整理纪要') && text.includes('你是：Bob（bob）')) {
      bobFailures += 1;
      throw new Error('simulated transient speaker outage');
    }
    return discussionResponder(text);
  };
  const { core, controller, im, call } = await fixture(t, { bots, responder });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '单发言者故障继续测试', topic: 'Bob 两次发言失败，Alice 仍完成自己的两轮。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await core.meetingAutopilot.waitForIdle();
  assert.equal(bobFailures, 2);
  const read = await call('bot_meeting_read', 'session-alice', { meetingId: id });
  assert.equal(read.meeting.messages.length, 2, 'Alice speaks in both rounds instead of stopping after Bob fails');
  assert.deepEqual(read.meeting.messages.map((message) => message.sender), ['alice', 'alice']);
  const state = core.meetingAutopilot.readState(id);
  assert.equal(state.turns.length, 2);
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.warnings.filter((entry) => entry.stage === 'discussion').map((entry) => entry.botId), ['bob', 'bob']);
  assert.equal(controller.prompts.filter((prompt) => prompt.text.includes('轮 ·')).length, 4, 'both rounds attempted both speakers');
  assert.equal(im.sends.length, 1);
});

test('a participant follow-up gets its own retry budget and failed responses are reported honestly', async (t) => {
  const bots = defaultBots().slice(0, 2);
  const responder = (text) => {
    if (text.includes('参会者会后回应 · Bob】')) throw new Error('simulated persistent follow-up outage');
    return discussionResponder(text);
  };
  const { core, controller, im, call } = await fixture(t, {
    bots,
    responder,
    autopilot: { enabled: true, rounds: 1, turnTimeoutMs: 5000, totalTimeoutMs: 30000, followupAttempts: 2 },
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '会后回应失败状态测试', topic: '纪要仍要发送，但失败必须显式呈现。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await core.meetingAutopilot.waitForIdle();
  const state = core.meetingAutopilot.readState(id);
  assert.equal(state.status, 'completed_with_warnings');
  assert.equal(state.lastError.code, 'followup_incomplete');
  assert.deepEqual(state.followups.map((entry) => [entry.botId, entry.status, entry.attempts]), [['alice', 'stored', 1], ['bob', 'failed', 2]]);
  assert.equal(state.delivery.status, 'sent');
  assert.equal(im.sends.length, 1);
  assert.match(im.sends[0].text, /未完成会后回应的参会者：Bob/);
  assert.equal(controller.prompts.filter((prompt) => prompt.text.includes('参会者会后回应 · Bob】')).length, 2);
  assert.equal(state.warnings.filter((entry) => entry.stage === 'followup').length, 1);
  assert.equal((await core.shortTermMemory.list('alice')).some((entry) => entry.text.includes('会后回应')), true);
});

test('autopilot is disabled by default and leaves manual meetings untouched', async (t) => {
  const { core, controller, im, call } = await fixture(t, {
    autopilot: { enabled: false },
    responder: discussionResponder,
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '手工会议', topic: '没有开启自动主持。', participants: ['alice', 'bob'],
  });
  await core.meetingAutopilot.waitForIdle();
  assert.equal(controller.created.length, 0);
  assert.equal(controller.prompts.length, 0);
  assert.equal(im.sends.length, 0);
  assert.equal(controller.waitCalls, 0);
  assert.equal(core.meetingAutopilot.readState(created.meeting.meetingId), null);
  const read = await call('bot_meeting_read', 'session-alice', { meetingId: created.meeting.meetingId });
  assert.equal(read.meeting.status, 'open');
  assert.equal(read.meeting.messages.length, 0);
});

async function writeRecoveryState(core, meetingId, status, overrides = {}) {
  const now = new Date().toISOString();
  const path = core.meetingAutopilot.pathFor(meetingId);
  await mkdir(core.meetingAutopilot.root, { recursive: true });
  await writeFile(path, `${JSON.stringify({
    version: 1,
    meetingId,
    status: 'running',
    phase: 'delivery',
    creatorId: 'alice',
    participants: ['alice', 'bob'],
    rounds: 2,
    round: 1,
    speakerIndex: 0,
    transcriptSeq: 0,
    turns: [],
    warnings: [],
    minutesText: '【会议纪要】重启发送测试\n\n核心结论\n已整理好的纪要。',
    minutesGenerated: true,
    delivery: { targetId: TARGET_ID, status: status === 'pending' ? 'pending' : 'sending', attemptedAt: now },
    startedAt: now,
    updatedAt: now,
    closedAt: now,
    completedAt: null,
    lastError: null,
    ...overrides,
  }, null, 2)}\n`, 'utf8');
}

test('restart resumes a pending minutes send on an already closed meeting without more model turns', async (t) => {
  const { core, controller, im, call, root } = await fixture(t, {
    autopilot: { enabled: false },
    responder: discussionResponder,
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '重启发送测试', topic: '模型阶段已经结束，只剩投递。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await call('bot_meeting_close', 'session-alice', { meetingId: id });
  await writeRecoveryState(core, id, 'pending');

  const recovered = new MeetingAutopilot(core, {
    root: join(root, 'meeting-autopilot'),
    config: resolveMeetingAutopilotConfig({ enabled: true }),
  });
  recovered.start();
  await recovered.waitForIdle();
  recovered.stop();

  assert.equal(controller.created.length, 0, 'saved minutes must not be regenerated after restart');
  assert.equal(controller.prompts.length, 0);
  assert.equal(im.sends.length, 1);
  assert.equal(im.sends[0].imBotId, 'im_alice');
  assert.equal(im.sends[0].targetId, TARGET_ID);
  assert.match(im.sends[0].text, /重启发送测试/);
  const state = recovered.readState(id);
  assert.equal(state.status, 'completed');
  assert.equal(state.phase, 'done');
  assert.equal(state.delivery.status, 'sent');
  assert.equal(state.delivery.verified, true);
});

test('restart never blindly resends a minutes attempt interrupted in the sending state', async (t) => {
  const { core, controller, im, call, root } = await fixture(t, {
    autopilot: { enabled: false },
    responder: discussionResponder,
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '防重复私聊测试', topic: '发送状态未确认时不能再次发送。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await call('bot_meeting_close', 'session-alice', { meetingId: id });
  await writeRecoveryState(core, id, 'sending');

  const recovered = new MeetingAutopilot(core, {
    root: join(root, 'meeting-autopilot'),
    config: resolveMeetingAutopilotConfig({ enabled: true }),
  });
  recovered.start();
  await recovered.waitForIdle();
  recovered.stop();

  assert.equal(controller.created.length, 0);
  assert.equal(controller.prompts.length, 0);
  assert.equal(im.sends.length, 0, 'an in-flight/uncertain DM must never be replayed automatically');
  const state = recovered.readState(id);
  assert.equal(state.status, 'delivery_failed');
  assert.equal(state.delivery.status, 'uncertain');
  assert.equal(state.lastError.code, 'delivery_uncertain');
  assert.match(state.lastError.message, /无法确认/);
});

test('restart resumes unfinished follow-ups without asking an already-persisted participant again', async (t) => {
  const { core, controller, im, call, root } = await fixture(t, {
    autopilot: { enabled: false },
    responder: discussionResponder,
  });
  const created = await call('bot_meeting_create', 'session-alice', {
    title: '会后回应恢复测试', topic: '已经回答的成员不重问，未回答的成员继续并各自入账。', participants: ['alice', 'bob'],
  });
  const id = created.meeting.meetingId;
  await call('bot_meeting_close', 'session-alice', { meetingId: id });
  const now = new Date().toISOString();
  const aliceResponse = 'Alice 上一次已经落盘的回应正文。';
  const bobResponse = 'Bob 在恢复后完成的新回应。';
  await writeRecoveryState(core, id, 'pending', {
    phase: 'followup',
    round: 1,
    followups: [
      { botId: 'alice', status: 'responded', response: aliceResponse, memoryId: null, attempts: 1, error: null, respondedAt: now },
      { botId: 'bob', status: 'pending', response: null, memoryId: null, attempts: 0, error: null },
    ],
  });
  const responder = (text) => {
    assert.doesNotMatch(text, /参会者会后回应 · Alice】/, 'a persisted response must not be regenerated');
    if (text.includes('参会者会后回应 · Bob】')) return bobResponse;
    throw new Error('unexpected model turn during follow-up recovery');
  };
  const recovered = new MeetingAutopilot(core, {
    root: join(root, 'meeting-autopilot'),
    config: resolveMeetingAutopilotConfig({ enabled: true, rounds: 2, turnTimeoutMs: 5000, followupTimeoutMs: 15000 }),
  });
  const fixtureController = new FakeSessionController(responder, core);
  core.ctx.get = (name) => name === 'sessionController' ? fixtureController : (name === 'dshIm' ? im : undefined);
  delete core.sessionController;
  recovered.start();
  await recovered.waitForIdle();
  recovered.stop();

  assert.equal(fixtureController.prompts.length, 1);
  assert.equal(fixtureController.prompts[0].boundBotId, 'bob');
  const state = recovered.readState(id);
  assert.equal(state.status, 'completed');
  assert.deepEqual(state.followups.map((entry) => [entry.botId, entry.status, Boolean(entry.memoryId)]),
    [['alice', 'stored', true], ['bob', 'stored', true]]);
  assert.equal(state.delivery.status, 'sent');
  assert.equal(im.sends.length, 1);
  assert.match(im.sends[0].text, new RegExp(aliceResponse));
  assert.match(im.sends[0].text, new RegExp(bobResponse));
  assert.ok((await core.store.read('alice')).memories.some((memory) => memory.text.includes(aliceResponse)));
  assert.ok((await core.store.read('bob')).memories.some((memory) => memory.text.includes(bobResponse)));
  assert.ok((await core.shortTermMemory.list('alice')).some((entry) => entry.text.includes(aliceResponse)));
  assert.ok((await core.shortTermMemory.list('bob')).some((entry) => entry.text.includes(bobResponse)));
});
