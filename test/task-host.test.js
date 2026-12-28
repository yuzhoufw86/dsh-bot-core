import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotTaskHost, assistantTextFromRecords } from '../src/task-host.js';

function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await check();
        if (value) { resolve(value); return; }
      } catch (error) { reject(error); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('condition timed out')); return; }
      setTimeout(tick, 20);
    };
    void tick();
  });
}

test('assistant final text is taken from the last committed assistant message only', () => {
  const records = [
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old' }] } } } },
    { event: { type: 'tool/result', data: {} } },
    { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'part' }, { type: 'text', text: 'two' }] } } } },
  ];
  assert.equal(assistantTextFromRecords(records).text, 'part\ntwo');
  assert.equal(assistantTextFromRecords([]).text, '');
});

test('TaskHost allocates a pre-bound Bot session, records a receipt, captures the answer and sends it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-task-host-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bindings = new Map();
  const created = [];
  let waits = 0;
  let forceRunning = false;
  let lastAssistantTime;
  const controller = {
    async create(request) {
      created.push(request);
      assert.equal(bindings.get(request.sessionId), 'alice', 'session must be bound before Agent creation');
      return { sessionId: request.sessionId, agentPreset: request.agentPreset };
    },
    async wait() {
      waits += 1;
      if (forceRunning) {
        forceRunning = false;
        return { reason: 'timeout', state: { running: true }, output: { records: [] } };
      }
      if (waits === 1) return { reason: 'idle', state: { running: false }, output: { records: [] } };
      lastAssistantTime = new Date().toISOString();
      return {
        reason: 'idle', state: { running: false }, output: { records: [{
          event: { type: 'assistant/message', time: lastAssistantTime, data: { message: {
            content: [{ type: 'text', text: '小秋的定时汇报' }],
          } } },
        }] },
      };
    },
  };
  let listener;
  const scheduleAdapter = {
    disposed: false,
    async ready() { this.ready = true; return this; },
    watchDeliveries(fn) { listener = fn; return () => { listener = null; }; },
    getController() { return controller; },
    async createTask(request) {
      assert.equal(request.target.sessionId, created.at(-1).sessionId);
      return { id: 'sched_test_1', updatedAt: new Date().toISOString() };
    },
    async deleteTask() { return { id: 'sched_test_1', deleted: true }; },
    dispose() { this.disposed = true; },
  };
  const sent = [];
  const delivery = {
    async resolveDefaultTarget(bot) {
      return bot.id === 'alice' ? 'feishu:chat:oc_1234567890' : undefined;
    },
    async sendText(args) {
      sent.push(args);
      return { ok: true, receipt: { verified: true, messageId: 'im-1' } };
    },
    async sendArtifact() { throw new Error('not used'); },
  };
  const core = {
    config: { bots: [{ id: 'alice', imBotId: 'alice-im' }] },
    store: { root },
    runtime: { root },
    logger: { info() {}, warn: (...args) => console.warn('TEST HOST:', ...args) },
    clock: () => new Date(),
    runtimePolicyFor() { return {}; },
    bindSession(id, botId) { bindings.set(id, botId); },
    unbindSession(id) { bindings.delete(id); },
    botStatus() { return { id: 'alice', status: 'served' }; },
    dshIm: undefined,
  };
  const host = new BotTaskHost(core, { scheduleAdapter, delivery });
  t.after(() => host.dispose());
  await host.start();
  const task = await host.createTask({
    botId: 'alice', title: '每日汇报', prompt: '检查结果并报告。',
    timing: { kind: 'every', every_seconds: 3600 },
  });
  assert.equal(task.botId, 'alice');
  assert.equal(task.deliveryPolicy.mode, 'default');
  assert.equal(bindings.get(task.sessionId), 'alice');
  assert.equal(created.length, 1);
  const deliveredAt = new Date().toISOString();
  // The listener is the real receipt boundary used by the TaskHost facade.
  assert.equal(typeof listener, 'function');
  listener({ receipt: {
    messageId: 'native-msg-1', targetSessionId: task.sessionId,
    scheduledAt: deliveredAt, deliveredAt,
  } });
  const sentPart = await waitFor(async () => {
    const parts = await host.listOutbox({ taskId: task.taskId });
    return parts.find((part) => part.status === 'sent');
  });
  assert.equal(sentPart.kind, 'text');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '小秋的定时汇报');
  assert.equal(sent[0].targetId, 'feishu:chat:oc_1234567890');
  const run = (await host.getRun(sentPart.runId));
  assert.equal(run.status, 'completed');
  assert.equal(run.finalReason, 'completed');
  assert.equal(run.finalText, '小秋的定时汇报');

  // A second occurrence reuses the Bot's execution Session. Its history still
  // contains the first answer: once the new turn is observed to finish with
  // no fresh committed assistant message, that old answer must not be resent.
  const secondDeliveredAt = new Date(Date.parse(lastAssistantTime) + 3000).toISOString();
  forceRunning = true;
  listener({ receipt: {
    messageId: 'native-msg-2', targetSessionId: task.sessionId,
    scheduledAt: secondDeliveredAt, deliveredAt: secondDeliveredAt,
  } });
  const secondRun = await waitFor(async () => {
    const runs = await host.listRuns({ taskId: task.taskId });
    return runs.find((candidate) => candidate.messageId === 'native-msg-2' && candidate.status === 'completed');
  });
  assert.equal(secondRun.finalText, '');
  assert.equal(secondRun.deliverableStatus, 'no_content');
  assert.equal(sent.length, 1, 'stale prior assistant answer must not be delivered again');
});

test('TaskHost retries the receipt baseline until the schedule adapter is ready', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-task-host-ready-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let attempts = 0;
  let watched = 0;
  const warnings = [];
  const scheduleAdapter = {
    async ready() {
      attempts += 1;
      if (attempts === 1) throw new Error('native Schedule service is still starting');
      return this;
    },
    watchDeliveries() { watched += 1; return () => {}; },
    dispose() {},
  };
  const core = {
    config: { bots: [] },
    store: { root },
    runtime: { root },
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')) },
    clock: () => new Date(),
    runtimePolicyFor() { return {}; },
    botStatus() { return null; },
  };
  const host = new BotTaskHost(core, { scheduleAdapter, delivery: {} });
  t.after(() => host.dispose());
  await host.start();
  assert.equal(attempts, 2, 'startup had to retry the baseline read');
  assert.equal(watched, 1, 'delivery watching is installed once the baseline succeeds');
  assert.ok(warnings.some((line) => line.includes('receipt baseline unavailable (attempt 1)')));
});
