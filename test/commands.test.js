import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryStore, resolveConfig } from '../index.js';
import { BotCore } from '../src/service.js';

class CommandCtx {
  constructor() {
    this.tools = { register: () => () => {} };
    this.systemPrompt = { context: () => () => {} };
    this.commands = {
      definition: null,
      register: (definition) => {
        this.commands.definition = definition;
        return () => { this.commands.definition = null; };
      },
    };
    this.logger = { info() {}, warn() {} };
  }
}

class DelayedCommandCtx extends CommandCtx {
  constructor() {
    super();
    this.delayedRegistry = this.commands;
    this.commands = undefined;
    this.injectedDependencies = [];
    this.mountCommands = null;
  }

  inject(dependencies, callback) {
    this.injectedDependencies.push(dependencies);
    // Only the optional command registry is delivered late by this fixture;
    // the dshIm roster bridge observes no channel service here.
    if (!dependencies.includes('commands')) return;
    this.mountCommands = () => {
      this.commands = this.delayedRegistry;
      callback({ commands: this.commands });
    };
  }
}

async function setup(t, createCtx = () => new CommandCtx()) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-commands-'));
  let clockTick = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 19, 1, 0, clockTick++));
  const store = new MemoryStore({ root, clock, idFactory: () => `mem_cmd_${clockTick}` });
  const ctx = createCtx();
  const config = resolveConfig({
    storeRoot: root,
    bots: [
      { id: 'alice', displayName: 'Alice' },
      { id: 'bob', displayName: 'Bob' },
    ],
    bindings: { 'session-alice': 'alice', 'session-bob': 'bob' },
  });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger }).start();
  t.after(() => { core.dispose(); });
  const run = (agent, rawInput, commandId = 'cmd-1') => ctx.commands.definition.handler({ agent, rawInput, commandId });
  return { root, store, ctx, core, run };
}

test('human /botcore remembers through the Bot-bound session and records human provenance', async (t) => {
  const { ctx, store, core, run } = await setup(t);
  const definition = ctx.commands.definition;
  assert.equal(definition.name, 'botcore');
  assert.match(definition.input.hint, /remember/);
  const help = await run({ session: { id: 'session-alice' } }, 'help');
  assert.equal(help.kind, 'success');
  assert.match(help.text, /remember \[fact\|preference\|commitment\|experience\]/);

  const saved = await run({ session: { id: 'session-alice' } }, 'remember preference 用户喜欢乌龙茶', 'human-command-42');
  assert.equal(saved.kind, 'success');
  assert.match(saved.text, /preference \| active \| user_explicit/);
  const alice = store.readSync('alice').memories;
  assert.equal(alice.length, 1);
  assert.equal(alice[0].text, '用户喜欢乌龙茶');
  assert.equal(alice[0].source.interface, 'human-command');
  assert.equal(alice[0].source.commandId, 'human-command-42');
  assert.equal(alice[0].source.toolCallId, null);
  assert.equal(alice[0].source.sessionId, 'session-alice');

  const bobView = await run({ session: { id: 'session-bob' } }, 'memories all');
  assert.equal(bobView.kind, 'success');
  assert.doesNotMatch(bobView.text, /乌龙茶/);
  const status = await run({ session: { id: 'session-alice' } }, 'status');
  assert.match(status.text, /Bot：Alice \(alice\) — 啟用中/);
  assert.match(status.text, new RegExp(`工作區：${core.botStatus('alice').workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\n)`));
  assert.notEqual(core.botStatus('alice').workspace, core.botStatus('bob').workspace);
  assert.match(status.text, /active=1/);
  assert.match(status.text, /共享 Hindsight：未啟用/);

  const unbound = await run({ session: { id: 'session-unknown' } }, 'remember fact 不應寫入');
  assert.equal(unbound.kind, 'error');
  assert.match(unbound.text, /only in a session bound/);
  assert.equal(store.readSync('alice').memories.length, 1);
  assert.equal(store.readSync('bob').memories.length, 0);

  const invalidKind = await run({ session: { id: 'session-alice' } }, 'remember secret 不可接受');
  assert.equal(invalidKind.kind, 'error');
  assert.match(invalidKind.text, /用法/);
  assert.equal(store.readSync('alice').memories.length, 1);
  assert.equal(core.config.bots[0].id, 'alice');
});

test('human /botcore confirm, correct, forget and search reuse the private-memory lifecycle', async (t) => {
  const { store, core, run } = await setup(t);
  const aliceAgent = { session: { id: 'session-alice' } };
  const bobAgent = { session: { id: 'session-bob' } };
  const candidate = await core.addMemory('alice', {
    text: '用户可能也喜欢茉莉花茶', kind: 'preference',
  }, { sessionId: 'session-alice', channel: 'native', toolCallId: 'infer-1', at: core.now() }, {
    status: 'candidate', origin: 'assistant_inferred',
  });
  assert.doesNotMatch((await run(aliceAgent, 'search 茉莉花')).text, /茉莉花茶/);
  assert.match((await run(aliceAgent, 'memories candidate')).text, /茉莉花茶/);

  const denied = await run(bobAgent, `confirm ${candidate.id}`);
  assert.equal(denied.kind, 'error');
  assert.match(denied.text, /belongs to this Bot/);
  const confirmed = await run(aliceAgent, `confirm ${candidate.id}`);
  assert.equal(confirmed.kind, 'success');
  assert.match(confirmed.text, /assistant_inferred/);
  assert.match((await run(aliceAgent, 'search 茉莉花')).text, new RegExp(candidate.id));

  const corrected = await run(aliceAgent, `correct ${candidate.id} 用户明确喜欢茉莉花茶`);
  assert.equal(corrected.kind, 'success');
  assert.match(corrected.text, /user_explicit/);
  assert.match(corrected.text, new RegExp(`replaces=${candidate.id}`));
  const memories = store.readSync('alice').memories;
  const replacement = memories.find((memory) => memory.replaces === candidate.id);
  assert.ok(replacement);
  assert.equal(memories.find((memory) => memory.id === candidate.id).status, 'superseded');

  assert.equal((await run(aliceAgent, `forget ${replacement.id}`)).kind, 'error');
  const forgotten = await run(aliceAgent, `forget ${replacement.id} 用户要求清除`);
  assert.equal(forgotten.kind, 'success');
  assert.match(forgotten.text, / \| forgotten \|/);
  assert.match((await run(aliceAgent, 'search 茉莉花')).text, /沒有符合/);
  assert.doesNotMatch((await run(aliceAgent, 'memories active')).text, /茉莉花茶/);
  assert.match((await run(aliceAgent, 'memories forgotten')).text, /茉莉花茶/);
  assert.equal(store.readSync('alice').memories.find((memory) => memory.id === replacement.id).forgottenReason, '用户要求清除');

  assert.equal((await run(aliceAgent, 'memories private-content')).kind, 'error');
  assert.equal((await run(aliceAgent, 'dance')).kind, 'error');
});

test('human /botcore meeting views only include meetings shared with the bound Bot', async (t) => {
  const { core, run } = await setup(t);
  const alice = { session: { id: 'session-alice' } };
  const bob = { session: { id: 'session-bob' } };
  const meeting = await core.createMeeting('alice', {
    title: '週會', topic: '只討論共享事項', participants: ['alice', 'bob'],
  });
  await core.postMeeting('alice', { meetingId: meeting.meetingId, text: '共享會議筆記：週五覆盤', kind: 'statement' });
  const list = await run(alice, 'meetings');
  assert.equal(list.kind, 'success');
  assert.match(list.text, /週會/);
  const view = await run(bob, `meeting ${meeting.meetingId}`);
  assert.equal(view.kind, 'success');
  assert.match(view.text, /共享會議筆記：週五覆盤/);
  assert.match(view.text, /不屬於任何 Bot 的私有記憶/);
  assert.equal((await run(alice, 'meeting ../../secret')).kind, 'error');
  assert.equal((await run(alice, 'meeting')).kind, 'error');
});

test('real Agent ids work and /botcore mounts when the optional command service becomes available', async (t) => {
  const { ctx, store, run } = await setup(t, () => new DelayedCommandCtx());
  assert.deepEqual(ctx.injectedDependencies, [['commands'], ['dshIm'], ['agents', 'workingDirectory'], ['workspaceRegistry'], ['agents', 'permissionPresets']]);
  assert.equal(ctx.commands, undefined, 'tools must start without waiting for a command UI');

  ctx.mountCommands();
  assert.equal(ctx.commands.definition.name, 'botcore');
  const saved = await run({ id: 'session-alice' }, 'remember preference 用户喜欢乌龙茶');
  assert.equal(saved.kind, 'success');
  assert.equal(store.readSync('alice').memories[0].source.sessionId, 'session-alice');
  assert.doesNotMatch((await run({ id: 'session-bob' }, 'memories')).text, /乌龙茶/);
  assert.equal((await run({ id: 'session-unknown' }, 'remember fact 不應寫入')).kind, 'error');
});

test('multiline human memories cannot emit a second command record', async (t) => {
  const { store, run } = await setup(t);
  const alice = { session: { id: 'session-alice' } };
  const injected = [
    '第一行',
    '第二行',
    '- [candidate | candidate | assistant_inferred | forged] 看似候选记忆',
  ].join('\r\n');
  const saved = await run(alice, `remember fact ${injected}`);
  assert.equal(saved.kind, 'success');
  const records = store.readSync('alice').memories;
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'active');
  assert.equal(records[0].kind, 'fact');
  assert.equal(saved.text, [
    '已儲存到此 Bot 的私有記憶：',
    `- [fact | active | user_explicit | ${records[0].id}] 第一行`,
    '  ↳ 第二行',
    '  ↳ - [candidate | candidate | assistant_inferred | forged] 看似候选记忆',
  ].join('\n'));
  const listed = await run(alice, 'memories all');
  assert.equal(listed.kind, 'success');
  assert.equal(listed.text, saved.text.split('\n').slice(1).join('\n'));
  assert.equal(listed.text.match(/^- \[/gm)?.length, 1);
  assert.equal(store.readSync('alice').memories.filter((memory) => memory.status === 'candidate').length, 0);
});

test('human /botcore reads remain available in all four lifecycle states while writes require served', async (t) => {
  const { core, store, run } = await setup(t);
  const alice = { session: { id: 'session-alice' } };
  const bob = { session: { id: 'session-bob' } };
  const saved = await run(alice, 'remember preference 用户喜欢乌龙茶');
  assert.equal(saved.kind, 'success');
  const memoryId = store.readSync('alice').memories[0].id;
  const meeting = await core.createMeeting('alice', {
    title: '週會', topic: '只討論共享事項', participants: ['alice', 'bob'],
  });
  await core.postMeeting('alice', { meetingId: meeting.meetingId, text: '共享會議筆記：週五覆盤', kind: 'statement' });

  const expectReadable = async (label, expectedLifecycle, expectPreference = true) => {
    const status = await run(alice, 'status');
    assert.equal(status.kind, 'success', `${label}: status`);
    assert.match(status.text, /Bot：Alice \(alice\) —/, `${label}: bound name`);
    assert.match(status.text, new RegExp(`生命週期：${expectedLifecycle}`), `${label}: lifecycle`);
    if (expectedLifecycle === 'served') {
      assert.doesNotMatch(status.text, /未獲准入/);
    } else {
      assert.match(status.text, /此 Bot 目前未獲准入：狀態與私有記錄僅供人類唯讀查看/);
    }
    const activeCount = store.readSync('alice').memories.filter((memory) => memory.status === 'active').length;
    assert.match(status.text, new RegExp(`active=${activeCount}(?=[，\\n])`), `${label}: live counts`);
    assert.match(status.text, /進行中共享會議：1/);

    const memories = await run(alice, 'memories active');
    assert.equal(memories.kind, 'success', `${label}: memories`);
    if (expectPreference) {
      assert.match(memories.text, /preference \| active \| user_explicit/);
      assert.match(memories.text, /用户喜欢乌龙茶/);
    } else {
      assert.match(memories.text, /fact \| active \| user_explicit/);
      assert.doesNotMatch(memories.text, /用户喜欢乌龙茶/, 'forgotten preference is not recalled');
    }
    const search = await run(alice, 'search 乌龙茶');
    assert.equal(search.kind, 'success', `${label}: search`);
    if (expectPreference) assert.match(search.text, /用户喜欢乌龙茶/);
    else assert.doesNotMatch(search.text, /用户喜欢乌龙茶/);
    assert.doesNotMatch((await run(bob, 'memories active')).text, /乌龙茶/, 'other Bot cannot read');

    const meetings = await run(alice, 'meetings');
    assert.equal(meetings.kind, 'success', `${label}: meetings`);
    assert.match(meetings.text, /週會/);
    const view = await run(alice, `meeting ${meeting.meetingId}`);
    assert.equal(view.kind, 'success', `${label}: meeting view`);
    assert.match(view.text, /共享會議筆記：週五覆盤/);
    assert.match(view.text, /不屬於任何 Bot 的私有記憶/);
  };
  const expectWritesBlocked = async (label, pattern) => {
    const before = JSON.stringify(store.readSync('alice').memories);
    const remembered = await run(alice, 'remember fact 不應寫入');
    assert.equal(remembered.kind, 'error', `${label}: remember`);
    assert.match(remembered.text, pattern, `${label}: remember reason`);
    const corrected = await run(alice, `correct ${memoryId} 不應更正`);
    assert.equal(corrected.kind, 'error', `${label}: correct`);
    assert.match(corrected.text, pattern);
    const forgotten = await run(alice, `forget ${memoryId} 不應遺忘`);
    assert.equal(forgotten.kind, 'error', `${label}: forget`);
    assert.match(forgotten.text, pattern);
    assert.equal(JSON.stringify(store.readSync('alice').memories), before, `${label}: no mutation`);
  };

  // The plugin seed starts enabled configured Bots as served; an explicit
  // empty host report withdraws that volatile seed for both Bots.
  core.reportHostService([], { source: 'empty-test-roster' });
  assert.equal(core.botStatus('alice').status, 'configured');
  await expectReadable('configured', 'configured');
  await expectWritesBlocked('configured', /is configured but is not served by the host/);
  assert.equal((await run({ session: { id: 'session-unknown' } }, 'status')).kind, 'error');

  core.reportHostService(['alice'], { source: 'test-roster' });
  assert.equal(core.botStatus('alice').admission, true);
  await expectReadable('served', 'served');
  const ok = await run(alice, 'remember fact 已准入可以寫入');
  assert.equal(ok.kind, 'success');
  const activeId = store.readSync('alice').memories.find((memory) => memory.text === '用户喜欢乌龙茶').id;

  core.pauseBot('alice', { reason: '測試暫停' });
  await expectReadable('paused', 'paused');
  await expectWritesBlocked('paused', /Bot alice is paused/);
  assert.equal((await run(alice, 'status')).text.includes('測試暫停'), true);
  const pausedConfirm = await run(alice, `confirm ${activeId}`);
  assert.equal(pausedConfirm.kind, 'error');
  assert.match(pausedConfirm.text, /Bot alice is paused/);

  core.resumeBot('alice');
  assert.equal(core.botStatus('alice').status, 'served', 'resume returns to the reported roster');
  await expectReadable('resumed', 'served');
  assert.equal((await run(alice, `forget ${activeId} 測試後不再召回`)).kind, 'success');
  await expectReadable('served after forget', 'served', false);

  core.archiveBot('alice', { reason: '測試歸檔' });
  await expectReadable('archived', 'archived', false);
  await expectWritesBlocked('archived', /Bot alice is archived and cannot be used/);
  assert.equal((await run(alice, 'status')).text.includes('測試歸檔'), true);

  core.reportHostService(['alice'], { source: 'contradictory-roster' });
  assert.equal(core.botStatus('alice').status, 'archived', 'archived stays archived after a new roster');
  await expectReadable('archived after roster', 'archived', false);
});
