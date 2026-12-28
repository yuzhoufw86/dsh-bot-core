import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile,
} from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { tmpdir } from 'node:os';
import {
  BOT_TASK_LIMITS, BOT_TASKS_SCHEMA_VERSION, BotTaskError, BotTaskService,
  DELIVERY_MODES, DeliveryRejectedError, OUTBOX_STATUSES, RUN_STATUSES, SAFE_REJECTION_CODES,
  TASK_STATES, TIMING_KINDS, createScheduleAdapter,
} from '../src/bot-tasks.js';

const BASE_TIME = Date.parse('2026-12-24T00:00:00.000Z');
const SCHEDULED_AT = '2026-12-24T09:00:00.000Z';
const DELIVERED_AT = '2026-12-24T09:00:01.000Z';

class FakeCore {
  constructor() {
    this.config = {
      bots: [
        { id: 'alpha', imBotId: 'cli_alpha', status: 'active' },
        { id: 'beta', imBotId: 'cli_beta', status: 'active' },
      ],
    };
    this.bindings = {};
    this.generation = 7;
    this.ownershipError = null;
    this.archived = new Set();
    this.bindCalls = [];
    this.unbindCalls = [];
    this.bindError = null;
  }

  get ownershipGeneration() {
    if (this.ownershipError) throw this.ownershipError;
    return this.generation;
  }

  bot(id) {
    return this.config.bots.find((bot) => bot.id === id);
  }

  botStatus(id) {
    const bot = this.bot(id);
    if (!bot) {
      const error = new Error(`unknown bot ${id}`);
      error.code = 'BOT_NOT_FOUND';
      throw error;
    }
    return { id, status: this.archived.has(id) ? 'archived' : (bot.status ?? 'active') };
  }

  listBotStatuses() {
    return this.config.bots.map((bot) => this.botStatus(bot.id));
  }

  bindSession(sessionId, botId) {
    this.bindCalls.push([sessionId, botId]);
    if (this.bindError) throw this.bindError;
    const bot = this.bot(botId);
    if (!bot) throw new Error('unknown bot');
    if (this.archived.has(botId)) throw new Error('archived bot');
    this.bindings[sessionId] = botId;
    return { bound: true };
  }

  unbindSession(sessionId, botId) {
    this.unbindCalls.push([sessionId, botId]);
    delete this.bindings[sessionId];
    return true;
  }
}

class FakeSchedule {
  constructor() {
    this.entries = new Map();
    this.counter = 0;
    this.revision = 0;
    this.creates = [];
    this.edits = [];
    this.runCalls = [];
    this.pendingRunIds = new Set();
    this.failCreate = null;
    this.failEdit = null;
    this.failRun = null;
  }

  async create(request) {
    this.creates.push(structuredClone(request));
    if (this.failCreate) throw this.failCreate;
    const id = `schedule-${++this.counter}`;
    const now = `sched-rev-${++this.revision}`;
    const entry = {
      id, title: request.title, prompt: request.prompt, timing: structuredClone(request.timing),
      target: structuredClone(request.target), active: true, updatedAt: now, createdAt: now,
    };
    this.entries.set(id, entry);
    return structuredClone(entry);
  }

  async edit(request) {
    this.edits.push(structuredClone(request));
    if (this.failEdit) throw this.failEdit;
    const entry = this.entries.get(request.id);
    if (!entry) return { id: request.id, code: 'schedule_not_found' };
    if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== entry.updatedAt) {
      return { id: request.id, code: 'schedule_conflict' };
    }
    if (request.action === 'delete') {
      this.entries.delete(request.id);
      return { id: request.id, deleted: true };
    }
    if (request.action !== 'update' || !request.patch) {
      return { id: request.id, code: 'schedule_invalid_patch' };
    }
    for (const key of ['title', 'prompt', 'timing', 'target', 'active']) {
      if (Object.hasOwn(request.patch, key)) entry[key] = structuredClone(request.patch[key]);
    }
    entry.updatedAt = `sched-rev-${++this.revision}`;
    return structuredClone(entry);
  }

  async run(request) {
    this.runCalls.push(structuredClone(request));
    if (this.failRun) throw this.failRun;
    if (this.pendingRunIds.has(request.id)) return { id: request.id, code: 'schedule_execution_pending' };
    const entry = this.entries.get(request.id);
    if (!entry) return { id: request.id, code: 'schedule_not_found' };
    return structuredClone(entry);
  }

  async view(request) {
    const entry = this.entries.get(request.id);
    return entry ? structuredClone(entry) : { id: request.id, code: 'schedule_not_found' };
  }

  async list(request = {}) {
    return { items: [...this.entries.values()].map((entry) => structuredClone(entry)), total: this.entries.size };
  }
}

class FakeController {
  constructor() {
    this.sessions = new Set();
    this.counter = 0;
    this.requests = [];
  }

  async create(request) {
    this.requests.push(structuredClone(request));
    const sessionId = `session-${++this.counter}`;
    this.sessions.add(sessionId);
    return { sessionId };
  }
}

class FakeDelivery {
  constructor(defaults = { alpha: 'oc_alpha_default', beta: 'oc_beta_default' }) {
    this.defaultTargets = new Map(Object.entries(defaults));
    this.resolveCalls = [];
    this.calls = [];
    this.behavior = null;
  }

  async resolveDefaultTarget(bot) {
    this.resolveCalls.push(bot.id);
    const value = this.defaultTargets.get(bot.id);
    return typeof value === 'function' ? value(bot) : value;
  }

  async sendText(args) {
    return this.#send('text', args);
  }

  async sendArtifact(args) {
    return this.#send('artifact', args);
  }

  async #send(kind, args) {
    const call = { kind, args: structuredClone(args) };
    this.calls.push(call);
    if (this.behavior) return this.behavior(kind, args, call);
    return { ok: true, receipt: { messageId: `om_${this.calls.length}`, kind, targetId: args.targetId } };
  }
}

async function cleanTree(path) {
  let info;
  try { info = await lstat(path); } catch { return; }
  if (info.isDirectory()) {
    let entries = [];
    try { entries = await readdir(path, { withFileTypes: true }); } catch { /* ignore */ }
    for (const entry of entries) await cleanTree(join(path, entry.name));
    await chmod(path, 0o700).catch(() => {});
  } else {
    await chmod(path, 0o600).catch(() => {});
  }
}

async function makeFixture(t, options = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-bot-tasks-'));
  const core = options.core ?? new FakeCore();
  const schedule = options.schedule ?? new FakeSchedule();
  const controller = options.controller ?? new FakeController();
  const delivery = options.delivery ?? new FakeDelivery();
  const policyMap = new Map();
  const releaseCalls = [];
  const warnings = [];
  let tick = 0;
  const clock = options.clock ?? (() => new Date(BASE_TIME + tick++ * 1_000));
  const shared = {
    root, core, schedule, controller, delivery, clock, policyMap, releaseCalls, warnings,
  };
  const serviceOptions = {
    root, core, schedule, controller, delivery, clock,
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
    applyRuntimePolicy: async (sessionId, policy) => { policyMap.set(sessionId, structuredClone(policy)); },
    readRuntimePolicy: async (sessionId) => (policyMap.has(sessionId)
      ? structuredClone(policyMap.get(sessionId)) : undefined),
    releaseExecutionSession: async (sessionId, context) => {
      releaseCalls.push({ sessionId, context });
      policyMap.delete(sessionId);
      controller.sessions.delete(sessionId);
    },
    scheduleAdapter: options.useAdapter ? createScheduleAdapter(schedule) : undefined,
    ...(options.serviceOptions ?? {}),
  };
  // Do not replace a real adapter with `undefined` when the fixture was asked
  // to supply its own serviceOptions.scheduleAdapter.
  if (serviceOptions.scheduleAdapter === undefined) delete serviceOptions.scheduleAdapter;
  let first = new BotTaskService(serviceOptions);
  if (options.serviceOptions?.scheduleAdapter !== undefined || options.serviceOptions?.schedule !== undefined) {
    // Caller supplied a replacement explicitly through serviceOptions.
  }
  const fixture = {
    ...shared, first,
    openService(overrides = {}) {
      return new BotTaskService({ ...serviceOptions, ...overrides });
    },
  };
  if (options.adapterFromService) {
    fixture.openService = (overrides = {}) => {
      const service = new BotTaskService({ ...serviceOptions,
        scheduleAdapter: undefined, ...overrides });
      return service;
    };
  }
  t.after(async () => {
    await cleanTree(root);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });
  return fixture;
}

async function newTask(service, overrides = {}) {
  return service.createTask({
    botId: 'alpha',
    title: 'Daily summary',
    prompt: 'Summarize the latest workspace status.',
    timing: { kind: 'daily', at: '09:00' },
    ...overrides,
  });
}

function receiptFor(task, messageId = 'message-1', scheduledAt = SCHEDULED_AT) {
  return {
    scheduledAt,
    deliveredAt: DELIVERED_AT,
    messageId,
    targetSessionId: task.sessionId,
  };
}

async function writeRunFile(service, runId, relativePath, contents) {
  const work = await service.prepareArtifactDirectory(runId);
  const path = join(work, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  return { work, path };
}

async function completedRun(service, options = {}) {
  const task = options.task ?? await newTask(service, { botId: options.botId ?? 'alpha' });
  const messageId = options.messageId ?? 'message-1';
  const receipt = await service.noteScheduleDelivery(receiptFor(task, messageId));
  assert.equal(receipt.accepted, true);
  const runId = receipt.run.runId;
  if (options.writeArtifact !== false) {
    const artifactText = options.artifactText ?? 'stable artifact bytes\n';
    await writeRunFile(service, runId, 'report.txt', artifactText);
    if (options.publishArtifact !== false) {
      await service.publishArtifact({
        sessionId: task.sessionId, relativePath: 'report.txt', title: 'Daily report',
        mediaType: 'text/plain',
      });
    }
  }
  await service.noteTurnStarted(task.sessionId, { messageId });
  const result = await service.noteTurnCompleted(task.sessionId, {
    runId, finalText: options.finalText ?? 'All done.', finalReason: options.finalReason ?? 'completed',
    ...(options.interrupted ? { interrupted: true } : {}),
  });
  assert.equal(result.accepted, true);
  return { task, runId, run: result.run, completion: result };
}

test('exports describe the supported task, run, outbox and timing contracts', () => {
  assert.equal(BOT_TASKS_SCHEMA_VERSION, 1);
  assert.deepEqual([...TASK_STATES], ['active', 'paused', 'cancelled', 'blocked']);
  assert.ok(RUN_STATUSES.includes('uncertain'));
  assert.deepEqual([...OUTBOX_STATUSES], ['pending', 'sending', 'sent', 'failed-safe', 'uncertain']);
  assert.deepEqual([...DELIVERY_MODES], ['default', 'targetId']);
  assert.ok(TIMING_KINDS.includes('every'));
  assert.ok(Object.isFrozen(RUN_STATUSES));
  assert.ok(Object.isFrozen(BOT_TASK_LIMITS));
  assert.ok(SAFE_REJECTION_CODES.includes('invalid_target'));
  const error = new DeliveryRejectedError('not sent', { code: 'invalid_target' });
  assert.equal(error.safe, true);
  assert.equal(error.retryable, false);
  assert.equal(error.code, 'invalid_target');
  const denied = new BotTaskError('no', 'BOTTASK_TEST');
  assert.equal(denied.code, 'BOTTASK_TEST');
});

test('createTask reserves a dedicated session, binds the Bot, stores the prompt and survives reload', async (t) => {
  const f = await makeFixture(t);
  const alpha = await newTask(f.first, {
    runtimePolicy: { model: 'snapshot-model', tools: ['read'] },
    timing: { kind: 'every', every_seconds: 3600 },
  });
  const beta = await newTask(f.first, {
    botId: 'beta', title: 'Beta digest', timing: { kind: 'cron', expression: '0 9 * * *' },
  });
  assert.notEqual(alpha.sessionId, beta.sessionId);
  assert.equal(alpha.botId, 'alpha');
  assert.equal(alpha.state, 'active');
  assert.equal(alpha.hasPrompt, true);
  assert.equal(Object.hasOwn(alpha, 'prompt'), false);
  assert.equal(f.core.bindings[alpha.sessionId], 'alpha');
  assert.equal(f.core.bindings[beta.sessionId], 'beta');
  assert.equal(f.schedule.entries.get(alpha.scheduleId).prompt, 'Summarize the latest workspace status.');
  assert.deepEqual(
    f.schedule.entries.get(alpha.scheduleId).target,
    { kind: 'session', sessionId: alpha.sessionId },
  );
  assert.deepEqual(f.policyMap.get(alpha.sessionId), { model: 'snapshot-model', tools: ['read'] });
  const stored = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  assert.equal(stored.revision, 2);
  assert.equal(stored.tasks.length, 2);
  assert.equal(stored.tasks[0].prompt, 'Summarize the latest workspace status.');
  assert.deepEqual(stored.runs, []);
  assert.deepEqual(stored.outbox, []);
  assert.equal(f.schedule.creates[0].target.kind, 'session');
  assert.equal(f.schedule.creates[0].target.sessionId, alpha.sessionId);
  assert.equal(f.controller.requests.length, 2);

  const reopened = f.openService({ schedule: new FakeSchedule() });
  const listed = await reopened.listTasks();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].sessionId, alpha.sessionId);
  assert.equal(Object.hasOwn(listed[0], 'prompt'), false);
  assert.equal((await reopened.getTask(alpha.taskId)).scheduleId, alpha.scheduleId);
  assert.equal(await reopened.getTask('missing-task'), null);
  assert.deepEqual((await reopened.listTasks({ botId: 'beta' })).map((task) => task.taskId), [beta.taskId]);
  assert.deepEqual(await reopened.listTasks({ state: 'cancelled' }), []);
});

test('input validation rejects malformed definitions before allocating sessions or schedules', async (t) => {
  const f = await makeFixture(t);
  const base = { botId: 'alpha', title: 'Valid', prompt: 'Valid prompt', timing: { kind: 'daily', at: '09:00' } };
  const invalid = [
    [{ ...base, botId: '../alpha' }, 'botId'],
    [{ ...base, botId: 'x'.repeat(65) }, 'botId'],
    [{ ...base, title: ' ' }, 'title'],
    [{ ...base, title: 'x'.repeat(BOT_TASK_LIMITS.title + 1) }, 'title'],
    [{ ...base, prompt: ' \n ' }, 'prompt'],
    [{ ...base, prompt: 'x'.repeat(BOT_TASK_LIMITS.prompt + 1) }, 'prompt'],
    [{ ...base, timing: { kind: 'sometimes' } }, 'timing.kind'],
    [{ ...base, timing: null }, 'timing'],
    [{ ...base, timing: { kind: 'daily', at: { seconds: 1 } } }, 'timer'],
    [{ ...base, timing: { kind: 'daily', at: '09:00', unexpected: true } }, 'timing'],
    [{ ...base, unknownField: true }, 'unknownField'],
    [{ ...base, deliveryPolicy: { mode: 'targetId' } }, 'targetId'],
    [{ ...base, deliveryPolicy: { mode: 'targetId', targetId: 'has spaces or /' } }, 'targetId'],
    [{ ...base, deliveryPolicy: { mode: 'targetId', targetId: 'oc_1', botId: 'beta' } }, 'deliveryPolicy'],
    [{ ...base, deliveryPolicy: { mode: 'default', targetId: 'oc_1' } }, 'targetId'],
    [{ ...base, deliveryPolicy: { mode: 'webhook' } }, 'mode'],
    [{ ...base, runtimePolicy: [] }, 'runtimePolicy'],
    [{ ...base, runtimePolicy: { temperature: Number.NaN } }, 'runtimePolicy'],
    [{ ...base, runtimePolicy: { nested: { fn: () => {} } } }, 'runtimePolicy'],
  ];
  for (const [index, [input, fragment]] of invalid.entries()) {
    await assert.rejects(f.first.createTask(input), (error) => {
      assert.ok(error instanceof BotTaskError, `case ${index}: ${String(error)}`);
      assert.match(error.message + JSON.stringify(error), new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return true;
    }, `case ${index} (${fragment}) should be rejected`);
  }
  await assert.rejects(newTask(f.first, { botId: 'missing' }), { code: 'BOTTASK_BOT_NOT_FOUND' });
  f.core.archived.add('alpha');
  await assert.rejects(newTask(f.first), { code: 'BOTTASK_BOT_ARCHIVED' });
  assert.equal(f.schedule.creates.length, 0);
  assert.equal(f.controller.sessions.size, 0);
  assert.equal(f.core.bindCalls.length, 0);
});

test('missing composition adapters are explicit errors', async (t) => {
  const f = await makeFixture(t, {
    serviceOptions: { schedule: undefined, controller: undefined, deliver: undefined },
  });
  // The fixture always supplies controller/delivery; build a minimal service
  // directly to exercise the two missing-path errors.
  const root = join(f.root, 'minimal');
  const service = new BotTaskService({ root, core: f.core, schedule: f.schedule });
  await assert.rejects(service.createTask({
    botId: 'alpha', title: 'Title', prompt: 'Prompt', timing: { kind: 'every', every_seconds: 60 },
  }), { code: 'BOTTASK_ADAPTER_MISSING' });
  const noSchedule = new BotTaskService({ root: join(f.root, 'nosched'), core: f.core, controller: f.controller });
  await assert.rejects(newTask(noSchedule), { code: 'BOTTASK_ADAPTER_MISSING' });
});

test('runtime policy is verified by read-back and every creation failure rolls back', async (t) => {
  const f = await makeFixture(t);
  const success = await newTask(f.first, { runtimePolicy: { reasoning: 'high' } });
  assert.deepEqual(f.policyMap.get(success.sessionId), { reasoning: 'high' });
  assert.equal(f.core.bindings[success.sessionId], 'alpha');

  const root2 = join(f.root, 'rollback');
  f.schedule.failCreate = new Error('schedule storage unavailable');
  const failed = await (async () => {
    try { return await newTask(f.first); } catch (error) { return error; }
  })();
  assert.ok(failed instanceof BotTaskError);
  assert.equal(f.schedule.creates.length >= 1, true);
  const before = f.controller.counter;
  await assert.rejects(newTask(f.first), /schedule storage unavailable|schedule/i);
  assert.equal(f.schedule.entries.size, 1);
  assert.equal(Object.keys(f.core.bindings).length, 1);
  const released = f.releaseCalls.map((entry) => entry.sessionId);
  assert.ok(released.length >= 2);
  assert.equal(f.policyMap.size, 1);
  assert.equal(f.warnings.some((line) => line.includes('schedule cleanup failed')), false);
  assert.equal(f.controller.counter >= before, true);
  f.schedule.failCreate = null;

  // Read-back mismatch: the transient policy/session must be released, and
  // no binding or schedule may remain.
  const badPolicyRoot = await mkdtemp(join(tmpdir(), 'dsh-bot-tasks-policy-'));
  t.after(async () => {
    await cleanTree(badPolicyRoot);
    await rm(badPolicyRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  });
  const localCore = new FakeCore();
  const localSchedule = new FakeSchedule();
  const localController = new FakeController();
  const localReleased = [];
  let scheduleCalls = 0;
  const local = new BotTaskService({
    root: badPolicyRoot, core: localCore, schedule: localSchedule, controller: localController,
    applyRuntimePolicy: async () => {},
    readRuntimePolicy: async () => ({ wrong: true }),
    releaseExecutionSession: async (sessionId) => { localReleased.push(sessionId); },
  });
  await assert.rejects(newTask(local, { runtimePolicy: { model: 'snapshot' } }),
    { code: 'BOTTASK_POLICY_MISMATCH' });
  assert.equal(scheduleCalls, 0);
  assert.equal(localSchedule.creates.length, 0);
  assert.equal(Object.keys(localCore.bindings).length, 0);
  assert.equal(localReleased.length, 1);
  await assert.rejects(readFile(join(badPolicyRoot, 'bot-tasks', 'state.json'), 'utf8'), { code: 'ENOENT' });
  assert.ok(Buffer.byteLength('x') > 0);
  assert.equal(root2.includes('rollback'), true);
});

test('bind failure and release failure during rollback are both contained', async (t) => {
  const f = await makeFixture(t, {
    serviceOptions: {
      releaseExecutionSession: async (sessionId, context) => {
        f.releaseCalls.push({ sessionId, context });
        f.policyMap.delete(sessionId);
        if (context.reason === 'create_rollback') throw new Error('release unavailable');
      },
    },
  });
  f.core.bindError = new Error('binding database locked');
  const original = await newTask(f.first).catch((error) => error);
  assert.ok(original instanceof BotTaskError);
  assert.match(original.message, /binding database locked/);
  assert.equal(f.schedule.creates.length, 0);
  assert.equal(f.releaseCalls.length, 1);
  assert.equal(Object.keys(f.core.bindings).length, 0);
  assert.equal(f.warnings.some((line) => line.includes('session release failed')), true);
  await assert.rejects(readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'), { code: 'ENOENT' });
});

test('pause, resume, run-now and cancel drive the schedule with revision checks and are idempotent', async (t) => {
  const f = await makeFixture(t, { useAdapter: true });
  const task = await newTask(f.first);
  const paused = await f.first.pauseTask(task.taskId);
  assert.equal(paused.state, 'paused');
  assert.equal(f.schedule.entries.get(task.scheduleId).active, false);
  const editCount = f.schedule.edits.length;
  const pausedAgain = await f.first.pauseTask(task.taskId);
  assert.equal(pausedAgain.state, 'paused');
  assert.equal(f.schedule.edits.length, editCount, 'idempotent pause must not edit schedule again');
  await assert.rejects(f.first.runNow(task.taskId), { code: 'BOTTASK_STATE_INVALID' });
  const resumed = await f.first.resumeTask(task.taskId);
  assert.equal(resumed.state, 'active');
  assert.equal(f.schedule.entries.get(task.scheduleId).active, true);
  assert.ok(resumed.scheduleUpdatedAt);
  const afterResumeEdits = f.schedule.edits.length;
  await f.first.resumeTask(task.taskId);
  assert.equal(f.schedule.edits.length, afterResumeEdits);
  const ran = await f.first.runNow(task.taskId);
  assert.deepEqual(ran, { taskId: task.taskId, scheduleId: task.scheduleId, admitted: true });
  assert.equal(f.schedule.runCalls.length, 1);
  assert.equal(f.schedule.runCalls[0].id, task.scheduleId);
  f.schedule.pendingRunIds.add(task.scheduleId);
  const pending = await f.first.runNow(task.taskId);
  assert.equal(pending.admitted, false);
  assert.equal(pending.code, 'schedule_execution_pending');
  f.schedule.pendingRunIds.delete(task.scheduleId);

  const cancelled = await f.first.cancelTask(task.taskId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(f.schedule.entries.has(task.scheduleId), false);
  const cancelEdits = f.schedule.edits.length;
  await f.first.cancelTask(task.taskId);
  assert.equal(f.schedule.edits.length, cancelEdits);
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_STATE_INVALID' });
  await assert.rejects(f.first.resumeTask(task.taskId), { code: 'BOTTASK_STATE_INVALID' });
  await assert.rejects(f.first.runNow(task.taskId), { code: 'BOTTASK_STATE_INVALID' });
  const reopened = f.openService();
  assert.equal((await reopened.getTask(task.taskId)).state, 'cancelled');
});

test('schedule conflicts leave local state unchanged and archived Bots cannot mutate tasks', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const entry = f.schedule.entries.get(task.scheduleId);
  entry.updatedAt = 'sched-rev-external';
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_SCHEDULE_CONFLICT' });
  assert.equal((await f.first.getTask(task.taskId)).state, 'active');
  assert.equal(f.schedule.entries.get(task.scheduleId).active, true);
  entry.updatedAt = task.scheduleUpdatedAt;
  const paused = await f.first.pauseTask(task.taskId);
  assert.equal(paused.state, 'paused');
  f.core.archived.add('alpha');
  await assert.rejects(f.first.resumeTask(task.taskId), { code: 'BOTTASK_BOT_ARCHIVED' });
  assert.equal((await f.first.getTask(task.taskId)).state, 'paused');
  assert.equal(f.schedule.entries.get(task.scheduleId).active, false);
  await assert.rejects(f.first.cancelTask(task.taskId), { code: 'BOTTASK_BOT_ARCHIVED' });
  assert.equal((await f.first.getTask(task.taskId)).state, 'paused');
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_BOT_ARCHIVED' });
});

test('schedule edit/run failures do not produce local transitions', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  f.schedule.failEdit = new Error('schedule service offline');
  await assert.rejects(f.first.pauseTask(task.taskId), /schedule service offline/);
  assert.equal((await f.first.getTask(task.taskId)).state, 'active');
  f.schedule.failEdit = null;
  await f.first.pauseTask(task.taskId);
  f.schedule.failEdit = new Error('still offline');
  await assert.rejects(f.first.resumeTask(task.taskId), /still offline/);
  assert.equal((await f.first.getTask(task.taskId)).state, 'paused');
  f.schedule.failEdit = null;
  await f.first.resumeTask(task.taskId);
  f.schedule.failRun = new Error('runner unavailable');
  await assert.rejects(f.first.runNow(task.taskId), /runner unavailable/);
  assert.equal((await f.first.getTask(task.taskId)).state, 'active');
});

test('runNow and missing schedule records are explicit', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  f.schedule.entries.delete(task.scheduleId);
  await assert.rejects(f.first.runNow(task.taskId), { code: 'BOTTASK_SCHEDULE_FAILED' });
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_SCHEDULE_FAILED' });
});

test('schedule delivery receipts create once-only runs and quarantine overlapping deliveries', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  await assert.rejects(f.first.noteScheduleDelivery({ ...receiptFor(task), messageId: '' }));
  await assert.rejects(f.first.noteScheduleDelivery({ ...receiptFor(task), scheduledAt: 'not-a-date' }));
  assert.deepEqual(await f.first.noteScheduleDelivery({ ...receiptFor(task), targetSessionId: 'other' }),
    { accepted: false, reason: 'unknown_session' });
  assert.deepEqual(await f.first.noteScheduleDelivery({ ...receiptFor(task), targetSessionId: 'unknown-session' }),
    { accepted: false, reason: 'unknown_session' });
  const first = await f.first.noteScheduleDelivery(receiptFor(task, 'message-1'));
  assert.equal(first.accepted, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.run.status, 'pending');
  assert.equal(first.run.messageId, 'message-1');
  assert.equal(first.run.occurrenceAt, SCHEDULED_AT);
  assert.equal(first.run.deliveredAt, DELIVERED_AT);
  assert.equal(first.run.botId, 'alpha');
  const duplicate = await f.first.noteScheduleDelivery(receiptFor(task, 'message-1'));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.run.runId, first.run.runId);
  assert.equal((await f.first.listRuns()).length, 1);

  const overlap = await f.first.noteScheduleDelivery(receiptFor(task, 'message-2'));
  assert.equal(overlap.accepted, false);
  assert.equal(overlap.quarantined, true);
  assert.equal(overlap.reason, 'delivery_while_run_active');
  assert.equal((await f.first.listRuns()).length, 1);
  assert.equal((await f.first.listQuarantine())[0].reason, 'delivery_while_run_active');

  const wrong = await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-wrong' });
  assert.equal(wrong.accepted, false);
  assert.equal(wrong.reason, 'message_mismatch');
  assert.equal((await f.first.getRun(first.run.runId)).status, 'pending');

  const started = await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-1' });
  assert.equal(started.accepted, true);
  assert.equal(started.duplicate, false);
  assert.equal(started.run.status, 'running');
  assert.ok(started.run.startedAt);
  const startedAgain = await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-1' });
  assert.equal(startedAgain.duplicate, true);
  assert.equal(startedAgain.run.startedAt, started.run.startedAt);
  assert.equal(await f.first.getActiveRunForSession(task.sessionId).then((run) => run.status), 'running');
  assert.equal(await f.first.getActiveRunForSession('unknown'), null);
  assert.deepEqual(await f.first.noteTurnStarted('unknown'), { accepted: false, reason: 'unknown_session' });
  assert.equal((await f.first.noteScheduleDelivery(receiptFor({ sessionId: 'unknown-session' }))).reason, 'unknown_session');
});

test('completed runs deliver final text first, then immutable artifact metadata', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const receipt = await f.first.noteScheduleDelivery(receiptFor(task));
  const runId = receipt.run.runId;
  const bytes = 'stable artifact bytes\n';
  const { path: source } = await writeRunFile(f.first, runId, 'report.txt', bytes);
  const artifact = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', title: 'Daily report',
    mediaType: 'text/plain',
  });
  assert.equal(artifact.name, 'report.txt');
  assert.equal(artifact.size, Buffer.byteLength(bytes));
  assert.equal(artifact.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(artifact.title, 'Daily report');
  assert.equal(artifact.mediaType, 'text/plain');
  assert.equal(Object.hasOwn(artifact, 'snapshotPath'), false);
  const state = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  const storedSnapshot = state.runs[0].artifacts[0].snapshotPath;
  assert.equal(await readFile(storedSnapshot, 'utf8'), bytes);
  assert.notEqual(storedSnapshot, source);
  // Editing the source after publish cannot alter the snapshot selected for delivery.
  await writeFile(source, 'changed later\n');
  assert.equal(await readFile(storedSnapshot, 'utf8'), bytes);
  assert.equal((await f.first.getRun(runId)).artifacts[0].sha256, artifact.sha256);
  assert.equal((await f.first.listOutbox()).length, 0, 'artifacts are not deliverable before completion');

  const started = await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-1' });
  assert.equal(started.run.status, 'running');
  const completed = await f.first.noteTurnCompleted(task.sessionId, {
    runId, finalText: 'Here is the finished report.', finalReason: 'completed',
  });
  assert.equal(completed.duplicate, false);
  assert.equal(completed.run.status, 'completed');
  assert.equal(completed.run.finalReason, 'completed');
  assert.equal(completed.run.finalText, 'Here is the finished report.');
  assert.equal(completed.run.outboxIds.length, 2);
  const outbox = await f.first.listOutbox({ runId });
  assert.deepEqual(outbox.map((part) => part.kind), ['text', 'artifact']);
  assert.equal(outbox[0].text, 'Here is the finished report.');
  assert.equal(outbox[1].sha256, artifact.sha256);
  assert.equal(outbox[1].size, artifact.size);
  assert.equal(outbox[1].status, 'pending');
  assert.equal(Object.hasOwn(outbox[1], 'snapshotPath'), false);
  assert.equal(outbox.every((part) => part.status === 'pending' && part.attempts === 0), true);
  assert.equal(outbox[0].idempotencyKey, `${runId}:text`);
  assert.equal(outbox[1].idempotencyKey, `${runId}:artifact:${artifact.artifactId}`);
  const duplicate = await f.first.noteTurnCompleted(task.sessionId, { runId, finalText: 'different late text' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.ignored, true);
  const afterDuplicate = await f.first.getRun(runId);
  assert.equal(afterDuplicate.finalText, 'Here is the finished report.');
  assert.equal((await f.first.listOutbox()).length, 2);
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', title: 'Too late',
  }), { code: 'BOTTASK_NO_ACTIVE_RUN' });
  await assert.rejects(f.first.prepareArtifactDirectory(runId), { code: 'BOTTASK_ARTIFACT_REJECTED' });
  assert.equal((await f.first.getRun(runId)).artifacts.length, 1);
});

test('interrupted and failed runs are terminal without creating follow-up documents', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const first = (await f.first.noteScheduleDelivery(receiptFor(task, 'message-interrupted'))).run;
  await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-interrupted' });
  await writeRunFile(f.first, first.runId, 'partial.txt', 'partial');
  const published = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'partial.txt', title: 'Partial output', mediaType: 'text/plain',
  });
  const interrupted = await f.first.noteTurnCompleted(task.sessionId, {
    runId: first.runId, finalText: 'Some partial text', finalReason: 'interrupted', interrupted: true,
  });
  assert.equal(interrupted.run.status, 'interrupted');
  assert.equal(interrupted.run.deliverableStatus, 'not_deliverable');
  assert.equal(interrupted.run.finalText, 'Some partial text');
  assert.equal(interrupted.run.outboxIds.length, 0);
  assert.equal(interrupted.run.artifacts[0].artifactId, published.artifactId);
  assert.equal((await f.first.listOutbox()).length, 0);
  const after = await f.first.noteTurnCompleted(task.sessionId, { runId: first.runId, finalText: 'late' });
  assert.equal(after.duplicate, true);
  assert.equal(after.run.status, 'interrupted');

  const second = (await f.first.noteScheduleDelivery(receiptFor(task, 'message-failed'))).run;
  await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-failed' });
  const failed = await f.first.noteTurnCompleted(task.sessionId, {
    runId: second.runId, finalText: 'error trace', finalReason: 'error',
  });
  assert.equal(failed.run.status, 'failed');
  assert.equal(failed.run.outboxIds.length, 0);
  assert.equal((await f.first.listOutbox()).length, 0);

  const third = (await f.first.noteScheduleDelivery(receiptFor(task, 'message-cancel'))).run;
  await f.first.noteTurnStarted(task.sessionId, { messageId: 'message-cancel' });
  const cancelled = await f.first.cancelTask(task.taskId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal((await f.first.getRun(third.runId)).status, 'cancelled');
  const lateCompletion = await f.first.noteTurnCompleted(task.sessionId, {
    runId: third.runId, finalText: 'late text after cancel',
  });
  assert.equal(lateCompletion.duplicate, true);
  assert.equal(lateCompletion.ignored, true);
  assert.equal((await f.first.listOutbox()).length, 0);
});

test('publishArtifact imports an absolute tool-produced source into an immutable run snapshot', async (t) => {
  const f = await makeFixture(t, { serviceOptions: { artifactMaxBytes: 32, totalArtifactMaxBytes: 64 } });
  const task = await newTask(f.first);
  const run = (await f.first.noteScheduleDelivery(receiptFor(task))).run;
  const exportsDir = join(f.root, 'tool-exports');
  await mkdir(exportsDir, { recursive: true });
  const source = join(exportsDir, 'morning.html');
  const bytes = '<h1>morning</h1>\n';
  await writeFile(source, bytes);

  // The model tool receives an absolute path from its file-producing tool.
  const artifact = await f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: source, title: 'Morning brief', mediaType: 'text/html',
  });
  assert.equal(artifact.name, 'morning.html');
  assert.equal(artifact.size, Buffer.byteLength(bytes));
  assert.equal(artifact.sha256, createHash('sha256').update(bytes).digest('hex'));
  const state = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  const snapshotPath = state.runs[0].artifacts[0].snapshotPath;
  assert.equal(relative(f.root, snapshotPath).startsWith('..'), false, 'snapshot lives inside the service root');
  assert.notEqual(snapshotPath, source);
  await writeFile(source, 'overwritten upstream\n');
  assert.equal(await readFile(snapshotPath, 'utf8'), bytes, 'delivery uses the private copied snapshot, not the live source');
  assert.equal((await f.first.getRun(run.runId)).artifacts.length, 1);

  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', sourcePath: source, title: 'Both',
  }), { code: 'BOTTASK_INPUT_INVALID' });
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: 'relative-only.html', title: 'Relative',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'absolute_path');
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: join(f.root, 'missing.html'), title: 'Missing',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'not_found');
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: exportsDir, title: 'Folder',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'not_regular_file');
  const oversized = join(f.root, 'oversized.bin');
  await writeFile(oversized, Buffer.alloc(33));
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: oversized, title: 'Oversized',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'artifact_too_large');
  assert.equal((await f.first.getRun(run.runId)).artifacts.length, 1);
});

test('absolute sourcePath rejects symlinks at any path component', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const run = (await f.first.noteScheduleDelivery(receiptFor(task))).run;
  const real = join(f.root, 'real-source.txt');
  const link = join(f.root, 'linked-source.txt');
  await writeFile(real, 'source contents');
  try {
    await symlink(real, link, 'file');
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'EINVAL'].includes(error.code)) {
      t.skip(`symlinks are not available in this environment (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, sourcePath: link, title: 'Linked source',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'symlink');
  assert.equal((await f.first.getRun(run.runId)).artifacts.length, 0);
  await unlink(real);
});

test('paused and cancelled tasks quarantine new native deliveries; resume allows them again', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  await f.first.pauseTask(task.taskId);
  const ignored = await f.first.noteScheduleDelivery(receiptFor(task, 'message-paused'));
  assert.equal(ignored.accepted, false);
  assert.equal(ignored.reason, 'task_not_active');
  assert.equal((await f.first.listRuns()).length, 0);
  await f.first.resumeTask(task.taskId);
  const accepted = await f.first.noteScheduleDelivery(receiptFor(task, 'message-paused'));
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.run.status, 'pending');
});

test('a synthetic turn start is reconciled with the following unique schedule receipt', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const started = await f.first.noteTurnStarted(task.sessionId);
  assert.equal(started.accepted, true);
  assert.equal(started.run.messageId, null);
  assert.equal(started.run.status, 'running');
  const receipt = await f.first.noteScheduleDelivery(receiptFor(task, 'message-after-start'));
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.duplicate, false);
  assert.equal(receipt.syntheticStartReconciled, true);
  assert.equal(receipt.run.runId, started.run.runId);
  assert.equal(receipt.run.messageId, 'message-after-start');
  assert.equal(receipt.run.occurrenceAt, SCHEDULED_AT);
  assert.equal((await f.first.listRuns()).length, 1);
  const completion = await f.first.handleAgentEvent({
    type: 'turn.completed', sessionId: task.sessionId, runId: receipt.run.runId,
    finalText: 'via normalized event', finalReason: 'completed',
  });
  assert.equal(completion.run.status, 'completed');
  assert.equal((await f.first.listOutbox())[0].text, 'via normalized event');
  const unsupported = await f.first.handleAgentEvent({ type: 'tool/called', sessionId: task.sessionId });
  assert.deepEqual(unsupported, { accepted: false, reason: 'unsupported_event' });
});

test('artifact paths are contained, regular and non-symlinked; files are bounded', async (t) => {
  const f = await makeFixture(t, { serviceOptions: { artifactMaxBytes: 32, totalArtifactMaxBytes: 48 } });
  const task = await newTask(f.first, { botId: 'alpha' });
  const run = (await f.first.noteScheduleDelivery(receiptFor(task))).run;
  const { work, path: source } = await writeRunFile(f.first, run.runId, 'report.txt', 'hello');
  const outside = join(f.root, 'outside.txt');
  await writeFile(outside, 'outside');
  for (const [relativePath, reason] of [
    ['../outside.txt', 'path_traversal'],
    ['..\\outside.txt', 'path_traversal'],
    ['../outside.txt', 'path_traversal'],
    ['nested/../../outside.txt', 'path_traversal'],
    [outside, 'absolute_path'],
    ['C:\\outside.txt', 'absolute_path'],
    ['/etc/passwd', 'absolute_path'],
    ['missing.txt', 'not_found'],
    ['folder', 'not_regular_file'],
  ]) {
    if (relativePath === 'folder') await mkdir(join(work, 'folder'), { recursive: true });
    const error = await f.first.publishArtifact({
      sessionId: task.sessionId, relativePath, title: 'Bad artifact',
    }).catch((caught) => caught);
    assert.ok(error instanceof BotTaskError, `${relativePath}: ${error}`);
    assert.equal(error.code, 'BOTTASK_ARTIFACT_REJECTED');
    if (error.details?.reason) assert.equal(error.details.reason, reason, relativePath);
    else assert.match(error.message, /absolute|relative|regular|escape|symbolic|unavailable/i);
  }
  assert.equal(Object.hasOwn((await f.first.getRun(run.runId)).artifacts[0] ?? {}, 'artifactId'), false);

  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', title: '   ',
  }), { code: 'BOTTASK_INPUT_INVALID' });
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', title: 'Bad', mediaType: 'text/plain\r\nX: no',
  }), { code: 'BOTTASK_INPUT_INVALID' });
  await assert.rejects(f.first.publishArtifact({
    sessionId: 'wrong-session', relativePath: 'report.txt', title: 'Bad',
  }), { code: 'BOTTASK_ARTIFACT_REJECTED' });

  const first = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'report.txt', title: 'small', mediaType: 'text/plain',
  });
  assert.equal(first.size, 5);
  assert.equal(first.name, 'report.txt');
  await writeFile(join(work, 'too-large.bin'), Buffer.alloc(33));
  const tooLarge = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'too-large.bin', title: 'large',
  }).catch((error) => error);
  assert.equal(tooLarge.code, 'BOTTASK_ARTIFACT_REJECTED');
  assert.equal(tooLarge.details.reason, 'artifact_too_large');
  await writeFile(join(work, 'second.txt'), 'y'.repeat(28)); // total 5 + 28 = 33
  const second = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'second.txt', title: 'second', mediaType: 'text/plain',
  });
  assert.equal(second.size, 28);
  await writeFile(join(work, 'third.txt'), 'z'.repeat(16)); // total would be 49 > 48
  const totalTooLarge = await f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'third.txt', title: 'third',
  }).catch((error) => error);
  assert.equal(totalTooLarge.code, 'BOTTASK_ARTIFACT_REJECTED');
  assert.equal(totalTooLarge.details.reason, 'total_too_large');
  const saved = await f.first.listRuns();
  assert.equal(saved[0].artifacts.length, 2);

  await assert.rejects(f.first.prepareArtifactDirectory('missing-run'), { code: 'BOTTASK_RUN_NOT_FOUND' });
  assert.equal(source.endsWith('report.txt'), true);
});

test('symlinked artifact files and directories are rejected', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const run = (await f.first.noteScheduleDelivery(receiptFor(task))).run;
  const work = await f.first.prepareArtifactDirectory(run.runId);
  const outside = join(f.root, 'outside-artifact.txt');
  await writeFile(outside, 'outside contents');
  try {
    await symlink(outside, join(work, 'link.txt'), 'file');
    await symlink(f.root, join(work, 'linked-dir'), 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN', 'EINVAL'].includes(error.code)) {
      t.skip(`symlinks are not available in this environment (${error.code})`);
      return;
    }
    throw error;
  }
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'link.txt', title: 'Linked file',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED' && error.details?.reason === 'symlink');
  await assert.rejects(f.first.publishArtifact({
    sessionId: task.sessionId, relativePath: 'linked-dir/outside-artifact.txt', title: 'Linked dir',
  }), (error) => error.code === 'BOTTASK_ARTIFACT_REJECTED');
  assert.equal((await f.first.getRun(run.runId)).artifacts.length, 0);
  await unlink(outside);
});

test('pumpOutbox routes text and artifact to the Bot default target and never resends sent parts', async (t) => {
  const f = await makeFixture(t);
  const { task, run, runId } = await completedRun(f.first);
  assert.equal((await f.first.listOutbox())[0].status, 'pending');
  const summary = await f.first.pumpOutbox();
  assert.deepEqual(summary, { attempted: 2, sent: 2, failedSafe: 0, uncertain: 0, blocked: 0, skipped: 0 });
  assert.deepEqual(f.delivery.calls.map((call) => call.kind), ['text', 'artifact']);
  const [textCall, artifactCall] = f.delivery.calls;
  assert.equal(textCall.args.text, 'All done.');
  assert.equal(textCall.args.targetId, 'oc_alpha_default');
  assert.equal(textCall.args.imBotId, 'cli_alpha');
  assert.equal(textCall.args.botId, task.botId);
  assert.equal(textCall.args.bot.id, 'alpha');
  assert.equal(textCall.args.idempotencyKey, `${runId}:text`);
  assert.equal(artifactCall.args.targetId, 'oc_alpha_default');
  assert.equal(artifactCall.args.name, 'report.txt');
  assert.equal(artifactCall.args.sha256, createHash('sha256').update('stable artifact bytes\n').digest('hex'));
  assert.equal(artifactCall.args.size, 22);
  assert.equal(artifactCall.args.runId, runId);
  assert.equal(artifactCall.args.taskId, task.taskId);
  assert.equal(artifactCall.args.artifactId, run.artifacts[0].artifactId);
  assert.equal(await readFile(artifactCall.args.snapshotPath, 'utf8'), 'stable artifact bytes\n');
  const outbox = await f.first.listOutbox();
  assert.deepEqual(outbox.map((part) => part.status), ['sent', 'sent']);
  assert.ok(outbox.every((part) => part.attempts === 1 && part.sentAt && part.receipt));
  assert.equal(outbox[0].receipt.messageId, 'om_1');
  assert.equal(Object.hasOwn(outbox[1], 'snapshotPath'), false);

  const again = await f.first.pumpOutbox();
  assert.equal(again.attempted, 0);
  assert.equal(again.sent, 0);
  assert.equal(f.delivery.calls.length, 2);
  assert.equal((await f.first.listOutbox({ status: 'sent' })).length, 2);
  assert.equal(await f.first.getOutboxPart('missing-outbox'), null);
});

test('different Bots deliver to their own defaults, and explicit targets bypass the default resolver', async (t) => {
  const f = await makeFixture(t);
  // Complete alpha first and beta second, then filter to one Bot at a time.
  const alpha = await completedRun(f.first, { botId: 'alpha', messageId: 'alpha-1', writeArtifact: false });
  const beta = await completedRun(f.first, { botId: 'beta', messageId: 'beta-1', writeArtifact: false,
    finalText: 'Beta is finished.' });
  const explicit = await completedRun(f.first, { botId: 'alpha', messageId: 'alpha-explicit', writeArtifact: false,
    finalText: 'Explicit target.', task: await newTask(f.first, {
      botId: 'alpha', deliveryPolicy: { mode: 'targetId', targetId: 'oc_ops_room_1' },
    }) });
  assert.notEqual(alpha.run.botId, beta.run.botId);
  assert.notEqual(explicit.run.messageId, alpha.run.messageId);
  const onlyBeta = await f.first.pumpOutbox({ botId: 'beta' });
  assert.equal(onlyBeta.sent, 1);
  assert.equal(f.delivery.calls[0].args.targetId, 'oc_beta_default');
  assert.equal(f.delivery.calls[0].args.text, 'Beta is finished.');
  assert.deepEqual((await f.first.listOutbox({ botId: 'alpha' })).map((part) => part.status),
    ['pending', 'pending']);
  const before = f.delivery.resolveCalls.length;

  const explicitSummary = await f.first.pumpOutbox({ taskId: explicit.task.taskId });
  assert.equal(explicitSummary.sent, 1);
  const explicitCall = f.delivery.calls.find((call) => call.args.text === 'Explicit target.');
  assert.equal(explicitCall.args.targetId, 'oc_ops_room_1');
  assert.equal(explicitCall.args.imBotId, 'cli_alpha');
  // Default resolver is never consulted for an explicit task.
  assert.equal(f.delivery.resolveCalls.length, before);

  const alphaSummary = await f.first.pumpOutbox({ botId: 'alpha' });
  assert.equal(alphaSummary.sent, 1);
  const alphaCall = f.delivery.calls.find((call) => call.args.text === 'All done.');
  assert.equal(alphaCall.args.targetId, 'oc_alpha_default');
  assert.equal(f.delivery.calls.length, 3);
  assert.equal((await f.first.listOutbox({ status: 'pending' })).length, 0);
});

test('a delivery rejection is safe and only explicitly retryable; an unknown failure is never retried', async (t) => {
  const f = await makeFixture(t);
  const safe = await completedRun(f.first, { messageId: 'safe-1', writeArtifact: false });
  f.delivery.behavior = async (kind, args) => {
    if (args.text === 'Safe rejected.') {
      throw new DeliveryRejectedError('Feishu Chat ID not found', { code: 'invalid_target' });
    }
    return { ok: true, receipt: { messageId: 'om_retry_ok' } };
  };
  // Re-run the same safe task with the rejection-triggering final text.
  // (The first run is terminal, so create a fresh occurrence on it.)
  const firstSafe = await f.first.noteTurnCompleted(safe.task.sessionId, { runId: safe.runId });
  // The helper already completed it; instead exercise rejection on another task.
  assert.equal(firstSafe.duplicate, true);
  const safe2 = await completedRun(f.first, { messageId: 'safe-2', writeArtifact: false, finalText: 'Safe rejected.' });
  const rejected = await f.first.pumpOutbox({ taskId: safe2.task.taskId });
  assert.deepEqual(rejected, { attempted: 1, sent: 0, failedSafe: 1, uncertain: 0, blocked: 0, skipped: 0 });
  let part = (await f.first.listOutbox({ runId: safe2.runId }))[0];
  assert.equal(part.status, 'failed-safe');
  assert.equal(part.attempts, 1);
  assert.match(part.lastError, /invalid_target/);
  const idle = await f.first.pumpOutbox({ taskId: safe2.task.taskId });
  assert.equal(idle.attempted, 0);
  assert.equal(idle.skipped, 1);
  const retried = await f.first.retryOutboxPart(part.outboxId);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.lastError, null);
  const secondAttempt = await f.first.pumpOutbox({ taskId: safe2.task.taskId });
  assert.equal(secondAttempt.attempted, 1);
  // The behavior still rejects, so it is safe again and preserves attempts.
  part = await f.first.getOutboxPart(part.outboxId);
  assert.equal(part.status, 'failed-safe');
  assert.equal(part.attempts, 2);
  f.delivery.behavior = async () => ({ ok: true, receipt: { messageId: 'om_after_explicit_retry' } });
  await f.first.retryOutboxPart(part.outboxId);
  const third = await f.first.pumpOutbox({ taskId: safe2.task.taskId });
  assert.equal(third.sent, 1);
  part = await f.first.getOutboxPart(part.outboxId);
  assert.equal(part.status, 'sent');
  assert.equal(part.attempts, 3);
  assert.equal(part.receipt.messageId, 'om_after_explicit_retry');

  const unknown = await completedRun(f.first, { messageId: 'unknown-1', writeArtifact: false, finalText: 'Unknown failure.' });
  f.delivery.behavior = async (kind, args) => {
    if (args.text === 'Unknown failure.') throw new Error('socket closed after bytes were written');
    return { ok: true, receipt: { messageId: 'unused' } };
  };
  const uncertainSummary = await f.first.pumpOutbox({ taskId: unknown.task.taskId });
  assert.equal(uncertainSummary.attempted, 1);
  assert.equal(uncertainSummary.uncertain, 1);
  const uncertainPart = (await f.first.listOutbox({ runId: unknown.runId }))[0];
  assert.equal(uncertainPart.status, 'uncertain');
  assert.equal(uncertainPart.attempts, 1);
  const beforeCalls = f.delivery.calls.length;
  const secondPump = await f.first.pumpOutbox({ taskId: unknown.task.taskId });
  assert.equal(secondPump.attempted, 0);
  assert.equal(f.delivery.calls.length, beforeCalls);
  await assert.rejects(f.first.retryOutboxPart(uncertainPart.outboxId), { code: 'BOTTASK_OUTBOX_STATE' });
  assert.equal((await f.first.getOutboxPart(uncertainPart.outboxId)).status, 'uncertain');
});

test('adapter failure classification accepts safe result shapes and treats malformed results as uncertain', async (t) => {
  const f = await makeFixture(t);
  const task = await completedRun(f.first, { messageId: 'shapes-1', writeArtifact: false, finalText: 'Shape one.' });
  f.delivery.behavior = async () => ({ ok: false, safe: true, code: 'unsupported_message', error: 'not supported' });
  await f.first.pumpOutbox({ taskId: task.task.taskId });
  let part = (await f.first.listOutbox({ runId: task.runId }))[0];
  assert.equal(part.status, 'failed-safe');
  assert.match(part.lastError, /unsupported_message/);

  await f.first.retryOutboxPart(part.outboxId);
  f.delivery.behavior = async () => ({ ok: false, retryable: false, message: 'forbidden chat' });
  await f.first.pumpOutbox({ taskId: task.task.taskId });
  part = await f.first.getOutboxPart(part.outboxId);
  assert.equal(part.status, 'failed-safe');
  await f.first.retryOutboxPart(part.outboxId);
  f.delivery.behavior = async () => ({ ok: false, code: 'network_hiccup' });
  await f.first.pumpOutbox({ taskId: task.task.taskId });
  part = await f.first.getOutboxPart(part.outboxId);
  assert.equal(part.status, 'uncertain');
  await assert.rejects(f.first.retryOutboxPart(part.outboxId), { code: 'BOTTASK_OUTBOX_STATE' });

  // Generic thrown adapter errors with an unrecognised code are uncertain.
  const other = await completedRun(f.first, { messageId: 'shapes-2', writeArtifact: false, finalText: 'Shape two.' });
  f.delivery.behavior = async () => { const error = new Error('rate limit'); error.code = 'rate_limited'; throw error; };
  await f.first.pumpOutbox({ taskId: other.task.taskId });
  assert.equal((await f.first.getOutboxPart((await f.first.listOutbox({ runId: other.runId }))[0].outboxId)).status, 'uncertain');

  // A null/undefined receipt is unknown outcome, even though the call returned.
  const third = await completedRun(f.first, { messageId: 'shapes-3', writeArtifact: false, finalText: 'Shape three.' });
  f.delivery.behavior = async () => null;
  await f.first.pumpOutbox({ taskId: third.task.taskId });
  assert.equal((await f.first.getOutboxPart((await f.first.listOutbox({ runId: third.runId }))[0].outboxId)).status, 'uncertain');
});

test('sending status is persisted before the network call and crashes reconcile to uncertain', async (t) => {
  const f = await makeFixture(t);
  const task = await completedRun(f.first, { messageId: 'sending-1', writeArtifact: false });
  let observed;
  f.delivery.behavior = async (kind, args) => {
    const persisted = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
    observed = persisted.outbox[0];
    return { ok: true, receipt: { messageId: 'om_sending_ok' } };
  };
  await f.first.pumpOutbox({ taskId: task.task.taskId });
  assert.equal(observed.status, 'sending');
  assert.equal(observed.attempts, 1);
  assert.equal((await f.first.listOutbox())[0].status, 'sent');

  // Simulate a crash between the durable `sending` commit and its outcome:
  // persist sending + a restored pending/running run, then reload a new service.
  const second = await completedRun(f.first, { messageId: 'crash-1', writeArtifact: false, finalText: 'Never auto-sent.' });
  await f.first.prepareArtifactDirectory(second.runId).catch(() => {});
  const statePath = join(f.root, 'bot-tasks', 'state.json');
  let persisted = JSON.parse(await readFile(statePath, 'utf8'));
  const secondPart = persisted.outbox.find((part) => part.runId === second.runId);
  secondPart.status = 'sending';
  secondPart.attempts = 1;
  const secondRun = persisted.runs.find((run) => run.runId === second.runId);
  secondRun.status = 'running';
  secondRun.finalText = '';
  secondRun.endedAt = null;
  persisted.outbox = persisted.outbox.filter((part) => part.outboxId !== secondPart.outboxId || part.runId === second.runId);
  persisted.runs = persisted.runs.filter((run) => run.runId !== second.runId || run.runId === second.runId);
  persisted.revision += 1;
  await writeFile(statePath, `${JSON.stringify(persisted, null, 2)}\n`);
  const reopened = f.openService();
  const reconciled = await reopened.reconcile();
  assert.equal(reconciled.sendingMarkedUncertain >= 1, true);
  assert.equal(reconciled.runsReconciled >= 1, true);
  const afterPart = (await reopened.listOutbox({ runId: second.runId }))[0];
  assert.equal(afterPart.status, 'uncertain');
  assert.equal(afterPart.attempts, 1);
  assert.equal(afterPart.lastError, 'interrupted_while_sending');
  const afterRun = await reopened.getRun(second.runId);
  assert.equal(afterRun.status, 'uncertain');
  assert.equal(afterRun.deliverableStatus, 'not_deliverable');
  assert.equal(afterRun.endedAt !== null, true);
  const beforeCalls = f.delivery.calls.length;
  const pump = await reopened.pumpOutbox({ taskId: second.task.taskId });
  assert.equal(pump.attempted, 0);
  assert.equal(f.delivery.calls.length, beforeCalls);
  await assert.rejects(reopened.retryOutboxPart(afterPart.outboxId), { code: 'BOTTASK_OUTBOX_STATE' });
  const again = await reopened.reconcile();
  assert.deepEqual(again, { sendingMarkedUncertain: 0, runsReconciled: 0, runStatus: 'uncertain' });
});

test('operator reconciliation can mark a known outcome but cannot overwrite a sent receipt', async (t) => {
  const f = await makeFixture(t);
  const completed = await completedRun(f.first, { messageId: 'manual-1', writeArtifact: false });
  f.delivery.behavior = async () => { throw new Error('connection dropped'); };
  await f.first.pumpOutbox({ taskId: completed.task.taskId });
  let part = (await f.first.listOutbox())[0];
  assert.equal(part.status, 'uncertain');
  await assert.rejects(f.first.markDelivery(part.outboxId, { status: 'sent' }), { code: 'BOTTASK_INPUT_INVALID' });
  const receipt = { messageId: 'om_found_in_history', targetId: 'oc_alpha_default' };
  const sent = await f.first.markDelivery(part.outboxId, { status: 'sent', receipt });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(sent.receipt, receipt);
  assert.ok(sent.sentAt);
  await assert.rejects(f.first.markDelivery(part.outboxId, { status: 'failed-safe' }), { code: 'BOTTASK_OUTBOX_STATE' });
  await assert.rejects(f.first.markDelivery(part.outboxId, { status: 'sent', receipt: { messageId: 'different' } }), { code: 'BOTTASK_OUTBOX_STATE' });
  assert.deepEqual((await f.first.markDelivery(part.outboxId, { status: 'sent', receipt })).receipt, receipt);
  await assert.rejects(f.first.retryOutboxPart(part.outboxId), { code: 'BOTTASK_OUTBOX_STATE' });

  const other = await completedRun(f.first, { messageId: 'manual-2', writeArtifact: false });
  f.delivery.behavior = async () => ({ ok: true, receipt: { messageId: 'om_ok' } });
  await f.first.pumpOutbox({ taskId: other.task.taskId });
  const done = (await f.first.listOutbox({ runId: other.runId }))[0];
  await assert.rejects(f.first.retryOutboxPart(done.outboxId), { code: 'BOTTASK_OUTBOX_STATE' });
});

test('missing Bot identity and default target block only that task without sending', async (t) => {
  // Only alpha lacks a default target; beta remains deliverable so the test
  // proves that a blocked task does not hold the whole outbox.
  const f = await makeFixture(t, { delivery: new FakeDelivery({ beta: 'oc_beta_default' }) });
  const alpha = await completedRun(f.first, { botId: 'alpha', messageId: 'block-1', writeArtifact: false });
  const beta = await completedRun(f.first, { botId: 'beta', messageId: 'block-2', writeArtifact: false, finalText: 'Beta continues.' });
  const blocked = await f.first.pumpOutbox({ botId: 'alpha' });
  assert.equal(blocked.blocked, 1);
  assert.equal(blocked.attempted, 0);
  assert.equal((await f.first.getTask(alpha.task.taskId)).state, 'blocked');
  assert.equal((await f.first.getTask(alpha.task.taskId)).blockedReason, 'default_target_unavailable');
  assert.equal((await f.first.getTask(beta.task.taskId)).state, 'active');
  assert.equal(f.delivery.calls.length, 0);
  assert.equal((await f.first.listOutbox({ runId: alpha.runId }))[0].status, 'pending');
  // A blocked task's new native delivery is not accepted as a run.
  const newDelivery = await f.first.noteScheduleDelivery(receiptFor(alpha.task, 'block-new'));
  assert.equal(newDelivery.reason, 'task_not_active');
  // Beta can send while alpha stays held.
  const betaSent = await f.first.pumpOutbox({ botId: 'beta' });
  assert.equal(betaSent.sent, 1);
  assert.equal(f.delivery.calls[0].args.targetId, 'oc_beta_default');
  // Fixing the default target and resuming the blocked task releases the
  // already-created documents; resume does not edit the native schedule.
  f.delivery.defaultTargets.set('alpha', { targetId: 'oc_alpha_restored', botId: 'alpha' });
  const editsBefore = f.schedule.edits.length;
  const resumed = await f.first.resumeTask(alpha.task.taskId);
  assert.equal(resumed.state, 'active');
  assert.equal(resumed.blockedReason, null);
  assert.equal(f.schedule.edits.length, editsBefore);
  const final = await f.first.pumpOutbox({ botId: 'alpha' });
  assert.equal(final.sent, 1);
  assert.equal(f.delivery.calls[1].args.targetId, 'oc_alpha_restored');

  // A task blocked by a mismatched default target can be resumed after the
  // Bot's target is repaired.
  const third = await completedRun(f.first, { botId: 'beta', messageId: 'block-3', writeArtifact: false });
  f.delivery.defaultTargets.set('alpha', { targetId: 'oc_wrong_bot', botId: 'beta' });
  const wrongBot = await completedRun(f.first, { botId: 'alpha', messageId: 'block-4', writeArtifact: false });
  const mismatch = await f.first.pumpOutbox({ taskId: wrongBot.task.taskId });
  assert.equal(mismatch.blocked, 1);
  assert.equal((await f.first.getTask(wrongBot.task.taskId)).blockedReason, 'default_target_bot_mismatch');
  assert.equal(f.delivery.calls.length, 2);
  f.delivery.defaultTargets.set('alpha', 'oc_alpha_after_unarchive');
  await f.first.resumeTask(wrongBot.task.taskId);
  await f.first.pumpOutbox({ taskId: wrongBot.task.taskId });
  assert.equal(f.delivery.calls[2].args.targetId, 'oc_alpha_after_unarchive');

  // Archiving alpha afterwards must not hold beta's completed delivery or
  // allow further mutation through the archived Bot.
  f.core.archived.add('alpha');
  const archivedTask = third.task;
  const archived = await f.first.noteScheduleDelivery(receiptFor(archivedTask, 'beta-archived-delivery'));
  // beta is still active; archiving alpha does not affect it.
  assert.equal(archived.accepted, true);
  await assert.rejects(f.first.pauseTask(alpha.task.taskId), { code: 'BOTTASK_BOT_ARCHIVED' });
});

test('missing imBotId blocks delivery and can be repaired without losing the outbox', async (t) => {
  const f = await makeFixture(t);
  const bot = f.core.bot('alpha');
  const original = bot.imBotId;
  bot.imBotId = '';
  const task = await completedRun(f.first, { messageId: 'identity-1', writeArtifact: false });
  const blocked = await f.first.pumpOutbox({ taskId: task.task.taskId });
  assert.equal(blocked.blocked, 1);
  assert.equal(blocked.attempted, 0);
  assert.equal((await f.first.getTask(task.task.taskId)).blockedReason, 'bot_identity_missing');
  assert.equal(f.delivery.calls.length, 0);
  bot.imBotId = original;
  await f.first.resumeTask(task.task.taskId);
  const sent = await f.first.pumpOutbox({ taskId: task.task.taskId });
  assert.equal(sent.sent, 1);
  assert.equal(f.delivery.calls[0].args.imBotId, original);
  bot.imBotId = 'cli_new_identity';
  const next = await completedRun(f.first, { task: task.task, messageId: 'identity-2', writeArtifact: false,
    finalText: 'After identity rotation.' });
  await f.first.pumpOutbox({ taskId: next.task.taskId });
  assert.equal(f.delivery.calls[1].args.imBotId, 'cli_new_identity');
  assert.equal((await f.first.getTask(next.task.taskId)).state, 'active');
});

test('archived Bot after completion blocks the task and resume sends once unarchived', async (t) => {
  const f = await makeFixture(t);
  const task = await completedRun(f.first, { messageId: 'archive-1', writeArtifact: false });
  f.core.archived.add('alpha');
  const blocked = await f.first.pumpOutbox({ taskId: task.task.taskId });
  assert.equal(blocked.blocked, 1);
  assert.equal((await f.first.getTask(task.task.taskId)).state, 'blocked');
  assert.equal((await f.first.getTask(task.task.taskId)).blockedReason, 'bot_archived');
  assert.equal(f.delivery.calls.length, 0);
  f.core.archived.delete('alpha');
  await f.first.resumeTask(task.task.taskId);
  const sent = await f.first.pumpOutbox({ taskId: task.task.taskId });
  assert.equal(sent.sent, 1);
  assert.equal(f.delivery.calls.length, 1);
});

test('ownership generation fences an old owner before writes and native schedule edits', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  f.core.generation = 8;
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_OWNER_CHANGED' });
  assert.equal(f.schedule.edits.length, 0);
  assert.equal(f.schedule.entries.get(task.scheduleId).active, true);
  const onDisk = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  assert.equal(onDisk.tasks[0].state, 'active');
  assert.equal(onDisk.revision, 1);
  await assert.rejects(newTask(f.first), { code: 'BOTTASK_OWNER_CHANGED' });
  assert.equal(f.schedule.creates.length, 1);

  const successor = f.openService();
  const resumed = await successor.resumeTask(task.taskId);
  assert.equal(resumed.state, 'active');
  assert.equal((await successor.getTask(task.taskId)).state, 'active');
  // Even if the generation value returns to its old number, the old service
  // instance remains fenced by the captured value comparison.
  f.core.generation = 7;
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_OWNER_CHANGED' });
  assert.equal((await successor.getTask(task.taskId)).state, 'active');

  f.core.ownershipError = new Error('BotCore has been disposed');
  await assert.rejects(successor.pauseTask(task.taskId), { code: 'BOTTASK_OWNER_CHANGED' });
  f.core.ownershipError = null;
});

test('a stale loaded writer refuses to overwrite a newer store revision or edit the schedule', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  await f.first.listTasks(); // first service owns revision 1
  const newer = f.openService();
  const second = await newTask(newer);
  assert.equal((await newer.getTask(second.taskId)).scheduleId, second.scheduleId);
  const editsBefore = f.schedule.edits.length;
  await assert.rejects(f.first.pauseTask(task.taskId), { code: 'BOTTASK_STATE_STALE' });
  assert.equal(f.schedule.edits.length, editsBefore);
  assert.equal(f.schedule.entries.get(task.scheduleId).active, true);
  assert.equal((await newer.getTask(task.taskId)).state, 'active');
  const stored = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  assert.equal(stored.revision, 2);
  assert.equal(stored.tasks.length, 2);
  // Even a read-only operation on the stale instance leaves disk untouched.
  assert.equal((await f.first.listTasks()).length, 1);
});

test('pump serialises concurrent calls and a stale instance cannot send after another writer advances state', async (t) => {
  const f = await makeFixture(t);
  const first = f.openService();
  const second = f.openService();
  const task = await completedRun(first, { messageId: 'race-1', writeArtifact: false });
  // Both services load revision 2 before either attempts a write.
  await second.listTasks();
  let release;
  let entered;
  const waiting = new Promise((resolve) => { entered = resolve; });
  f.delivery.behavior = async (kind, args) => {
    entered();
    await new Promise((resolve) => { release = resolve; });
    return { ok: true, receipt: { messageId: 'om_race_winner' } };
  };
  const pumping = first.pumpOutbox({ taskId: task.task.taskId });
  await waiting;
  const editsBefore = f.schedule.edits.length;
  // The first service has persisted sending (revision 3) before calling the
  // network. The second service loaded revision 2 and must fail before any
  // native write or send.
  await assert.rejects(second.pauseTask(task.task.taskId), { code: 'BOTTASK_STATE_STALE' });
  assert.equal(f.schedule.edits.length, editsBefore);
  await assert.rejects(second.pumpOutbox({ taskId: task.task.taskId }), { code: 'BOTTASK_STATE_STALE' });
  assert.equal(f.delivery.calls.length, 1);
  release();
  const done = await pumping;
  assert.equal(done.sent, 1);
  const current = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  assert.equal(current.outbox[0].status, 'sent');
  assert.equal((await first.listOutbox())[0].status, 'sent');
});

test('concurrent calls on one service are serialised and the state document stays valid', async (t) => {
  const f = await makeFixture(t);
  const task = await newTask(f.first);
  const results = await Promise.all([
    f.first.pauseTask(task.taskId),
    f.first.pauseTask(task.taskId),
    f.first.getTask(task.taskId),
  ]);
  assert.equal(results[0].state, 'paused');
  assert.equal(results[1].state, 'paused');
  assert.equal(results[2].state === 'paused' || results[2].state === 'active', true);
  assert.equal(f.schedule.edits.length, 1);
  const stored = JSON.parse(await readFile(join(f.root, 'bot-tasks', 'state.json'), 'utf8'));
  assert.equal(stored.tasks[0].state, 'paused');
  assert.equal(stored.schema, BOT_TASKS_SCHEMA_VERSION);
  const resumed = await Promise.all([f.first.resumeTask(task.taskId), f.first.resumeTask(task.taskId)]);
  assert.equal(resumed.every((value) => value.state === 'active'), true);
  assert.equal(f.schedule.edits.length, 2);
});

test('createScheduleAdapter shells only the installed create/edit/run methods', async () => {
  const fake = {
    creates: [], edits: [], views: [], lists: [],
    async create(request) { this.creates.push(request); return { id: 'schedule-1', updatedAt: 'rev-1' }; },
    async edit(request) { this.edits.push(request); return request.action === 'delete' ? { id: request.id, deleted: true } : { id: request.id, updatedAt: 'rev-2' }; },
    async run(request) { this.runCalls = (this.runCalls ?? []).concat([request]); return { id: request.id }; },
    async view(request) { this.views.push(request); return { id: request.id }; },
    async list(request) { this.lists.push(request); return { items: [], total: 0 }; },
  };
  const adapter = createScheduleAdapter(fake);
  assert.equal((await adapter.createTask({ title: 'x' })).id, 'schedule-1');
  await adapter.updateTask({ id: 'schedule-1', action: 'update', patch: { active: false }, expectedUpdatedAt: 'rev-1' });
  await adapter.deleteTask({ id: 'schedule-1', action: 'delete' });
  await adapter.runTask('schedule-1');
  await adapter.viewTask('schedule-1');
  await adapter.listTasks({ active: true });
  assert.deepEqual(fake.edits.map((request) => request.action), ['update', 'delete']);
  assert.deepEqual(fake.runCalls, [{ id: 'schedule-1' }]);
  assert.deepEqual(fake.lists, [{ active: true }]);
  await assert.rejects(async () => createScheduleAdapter({}), { code: 'BOTTASK_ADAPTER_MISSING' });
});

test('accepts the installed DSH ScheduleTiming variants without rewriting them', async (t) => {
  const f = await makeFixture(t);
  const timings = [
    { kind: 'after', after_seconds: 45 },
    { kind: 'at', at: '2026-12-31T09:00:00Z' },
    { kind: 'at', at: { date: '2026-12-31', time: '09:00:00.250', time_zone: 'Asia/Shanghai' } },
    { kind: 'every', every_seconds: 3600 },
    { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } },
    { kind: 'weekly', weekly: { time: '09:30:15', time_zone: 'Asia/Shanghai', weekdays: [1, 3, 5, 7] } },
    { kind: 'cron', cron: { expression: '0 9 * * 1-5', time_zone: 'UTC' } },
    { kind: 'rrule', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=0' },
    // Pre-existing flat forms remain accepted for the original adapter/tests.
    { kind: 'daily', at: '09:00' },
    { kind: 'weekly', time: '09:30', weekdays: [1, 7] },
    { kind: 'cron', expression: '0 9 * * *' },
  ];
  for (const timing of timings) {
    const task = await newTask(f.first, { timing });
    assert.deepEqual(task.timing, timing);
    assert.deepEqual(f.schedule.creates.at(-1).timing, timing);
  }
  assert.equal(f.schedule.creates.length, timings.length);
});

test('rejects malformed nested DSH timings before allocating tasks or schemas', async (t) => {
  const f = await makeFixture(t);
  const base = {
    botId: 'alpha', title: 'Valid', prompt: 'Valid prompt',
    timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'UTC' } },
  };
  const invalid = [
    [{ ...base, timing: { kind: 'daily', daily: null } }, 'timing.daily'],
    [{ ...base, timing: { kind: 'daily', daily: { time: '09:00', time_zone: 'UTC', extra: 1 } } }, 'extra'],
    [{ ...base, timing: { kind: 'daily', daily: { time: '09:00', time_zone: '' } } }, 'time_zone'],
    [{ ...base, timing: { kind: 'daily', daily: { time: '', time_zone: 'UTC' } } }, '.time'],
    [{ ...base, timing: { kind: 'daily', daily: { time: '09:00' } } }, 'time_zone'],
    [{ ...base, timing: { ...base.timing, at: '09:00' } }, 'cannot combine'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00:00', time_zone: 'UTC' } } }, 'weekdays'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: 'UTC', weekdays: [] } } }, 'weekdays'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: 'UTC', weekdays: [0] } } }, 'ISO weekdays'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: 'UTC', weekdays: ['1'] } } }, 'ISO weekdays'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: 'UTC', weekdays: [2, 2] } } }, 'repeat'],
    [{ ...base, timing: { kind: 'weekly', weekly: { time: '09:00', time_zone: '', weekdays: [1] } } }, 'time_zone'],
    [{ ...base, timing: { kind: 'at', at: { date: '2026-12-31', time: '09:00' } } }, 'time_zone'],
    [{ ...base, timing: { kind: 'at', at: { date: '', time: '09:00', time_zone: 'UTC' } } }, '.date'],
    [{ ...base, timing: { kind: 'at', at: { date: '2026-12-31', time: '09:00', time_zone: 'UTC', extra: true } } }, 'extra'],
    [{ ...base, timing: { kind: 'at', at: 123 } }, 'timing.at'],
    [{ ...base, timing: { kind: 'cron', cron: null } }, 'timing.cron'],
    [{ ...base, timing: { kind: 'cron', cron: { time_zone: 'UTC' } } }, 'expression'],
    [{ ...base, timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: '' } } }, 'time_zone'],
    [{ ...base, timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC', extra: 1 } } }, 'extra'],
    [{ ...base, timing: { kind: 'cron', cron: { expression: '0 9 * * *', time_zone: 'UTC' }, expression: '0 9 * * *' } }, 'cannot combine'],
    [{ ...base, timing: { kind: 'rrule', rrule: '   ' } }, 'non-empty rrule'],
  ];
  for (const [input, fragment] of invalid) {
    await assert.rejects(f.first.createTask(input), (error) => {
      assert.ok(error instanceof BotTaskError, `${fragment}: ${String(error)}`);
      assert.match(error.message, new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return true;
    }, `${fragment} should be rejected`);
  }
  assert.equal(f.schedule.creates.length, 0);
  assert.equal(f.controller.sessions.size, 0);
  assert.equal(f.core.bindCalls.length, 0);
});
