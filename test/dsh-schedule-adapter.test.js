import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDshScheduleAdapter,
  DshScheduleAdapter,
  DshScheduleAdapterError,
  DSH_SCHEDULE_ERROR_CODES,
  normalizeScheduleCode,
} from '../src/dsh-schedule-adapter.js';

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate, message = 'condition') {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function makeFixture() {
  let sequence = 0;
  const listeners = new Map();
  const entries = new Map();
  const calls = { create: [], edit: [], run: [], view: [], list: [], controller: [] };
  const control = { available: { schedule: true, controller: true }, runPending: false, editError: null, listCode: null };

  const emit = (event) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener();
  };

  const controller = {
    async create(request) {
      calls.controller.push(request);
      return { sessionId: `exec-session-${++sequence}` };
    },
  };

  const schedule = {
    async create(request) {
      calls.create.push(request);
      const id = `schedule-${++sequence}`;
      const entry = {
        id, updatedAt: `rev-${sequence}`, active: request.active ?? true,
        title: request.title, prompt: request.prompt, timing: request.timing,
        target: request.target, lastDelivery: null,
      };
      entries.set(id, entry);
      emit('schedule/changed');
      return structuredClone(entry);
    },
    async edit(request) {
      calls.edit.push(request);
      if (control.editError) throw control.editError;
      const entry = entries.get(request.id);
      if (!entry) return { id: request.id, code: 'schedule_not_found' };
      if (request.action === 'delete') {
        entries.delete(request.id);
        emit('schedule/changed');
        return { id: request.id, deleted: true };
      }
      if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== entry.updatedAt) {
        return { id: request.id, code: 'schedule_conflict' };
      }
      Object.assign(entry, request.patch ?? {});
      entry.updatedAt = `rev-${++sequence}`;
      emit('schedule/changed');
      return structuredClone(entry);
    },
    async run(request) {
      calls.run.push(request);
      const entry = entries.get(request.id);
      if (!entry) return { id: request.id, code: 'schedule_not_found' };
      if (control.runPending) return { id: request.id, code: 'schedule_execution_pending' };
      return structuredClone(entry);
    },
    async view(request) {
      calls.view.push(request);
      const entry = entries.get(request.id);
      return entry ? structuredClone(entry) : { id: request.id, code: 'schedule_not_found' };
    },
    async list(request) {
      calls.list.push(request);
      if (control.listCode !== null) return { code: control.listCode };
      const all = [...entries.values()];
      const offset = request.offset ?? 0;
      const limit = request.limit ?? 100;
      return {
        items: all.slice(offset, offset + limit).map((entry) => structuredClone(entry)),
        shown: all.slice(offset, offset + limit).length,
        total: all.length, limit, offset,
      };
    },
  };

  const ctx = {
    get(name) {
      if (name === 'schedule') return control.available.schedule ? schedule : undefined;
      if (name === 'sessionController') return control.available.controller ? controller : undefined;
      return undefined;
    },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
      return () => listeners.get(name)?.delete(listener);
    },
    emit,
    get schedule() { return control.available.schedule ? schedule : undefined; },
    get sessionController() { return control.available.controller ? controller : undefined; },
  };

  const core = { ctx, botForSession() { return null; }, logger: null, pollIntervalMs: 0 };
  return {
    ctx, core, schedule, controller, entries, calls, control,
    setDelivery(id, receipt) {
      const entry = entries.get(id);
      assert.ok(entry, `task ${id} exists`);
      entry.lastDelivery = structuredClone(receipt);
      emit('schedule/changed');
    },
  };
}

function receipt(messageId, targetSessionId = 'exec-session-target', scheduledAt = '2026-12-25T01:00:00Z') {
  return {
    messageId, targetSessionId, scheduledAt,
    deliveredAt: '2026-12-25T01:00:01Z',
  };
}

test('resolves live public Schedule and Session-controller services from BotCore.ctx', async (t) => {
  const f = makeFixture();
  const adapter = createDshScheduleAdapter({ core: f.core, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  assert.ok(adapter instanceof DshScheduleAdapter);
  assert.equal(adapter.getSchedule(), f.schedule);
  assert.equal(adapter.getController(), f.controller);
  assert.equal(adapter.controller.create instanceof Function, true);
  // Direct BotCore injection prefers its live ctx services even if the core
  // itself happens to expose properties named controller/schedule.
  const directCore = createDshScheduleAdapter({ ...f.core, controller: {}, schedule: {} });
  t.after(() => directCore.dispose());
  assert.equal(directCore.getSchedule(), f.schedule);
  assert.equal(directCore.getController(), f.controller);

  const createRequest = {
    title: 'Daily research', prompt: 'Collect the report.',
    timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } },
  };
  const created = await adapter.createTask(createRequest);
  assert.match(created.id, /^schedule-\d+$/);
  assert.match(created.updatedAt, /^rev-\d+$/);
  assert.deepEqual(f.calls.create, [createRequest]);

  const updated = await adapter.updateTask({
    id: created.id, action: 'update', patch: { active: false }, expectedUpdatedAt: created.updatedAt,
  });
  assert.equal(updated.id, created.id);
  assert.notEqual(updated.updatedAt, created.updatedAt);
  assert.equal(updated.active, false);

  assert.deepEqual(await adapter.updateTask({
    id: created.id, action: 'update', patch: { active: true }, expectedUpdatedAt: created.updatedAt,
  }), { id: created.id, code: 'schedule_conflict' });

  assert.deepEqual(await adapter.runTask(created.id), updated);
  assert.deepEqual(f.calls.run.at(-1), { id: created.id });
  f.control.runPending = true;
  assert.deepEqual(await adapter.runTask({ id: created.id }), { id: created.id, code: 'schedule_execution_pending' });
  f.control.runPending = false;

  const viewed = await adapter.viewTask(created.id);
  assert.equal(viewed.id, created.id);
  assert.deepEqual(await adapter.viewTask('missing-schedule'), { id: 'missing-schedule', code: 'schedule_not_found' });

  const deleted = await adapter.deleteTask({ id: created.id, action: 'delete' });
  assert.deepEqual(deleted, { id: created.id, deleted: true });
  assert.deepEqual(await adapter.viewTask(created.id), { id: created.id, code: 'schedule_not_found' });
  assert.deepEqual(await adapter.deleteTask({ id: created.id, action: 'delete' }), { id: created.id, code: 'schedule_not_found' });
  assert.deepEqual(f.calls.edit.map((request) => request.action), ['update', 'update', 'delete', 'delete']);

  const createdSession = await adapter.controller.create({ agentPreset: 'background' });
  assert.match(createdSession.sessionId, /^exec-session-\d+$/);
  assert.deepEqual(f.calls.controller, [{ agentPreset: 'background' }]);
  const direct = await adapter.createExecutionSession({});
  assert.match(direct.sessionId, /^exec-session-\d+$/);
  assert.deepEqual(f.calls.controller.at(-1), {});
});

test('createTask refuses a fabricated id or missing updatedAt and emits no local fallback', async (t) => {
  const f = makeFixture();
  const adapter = createDshScheduleAdapter({ core: f.core, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  const originalCreate = f.schedule.create;
  t.after(() => { f.schedule.create = originalCreate; });

  f.schedule.create = async (request) => { f.calls.create.push(request); return { id: 'fabricated' }; };
  await assert.rejects(adapter.createTask({ title: 'x' }), (error) => {
    assert.ok(error instanceof DshScheduleAdapterError);
    assert.equal(error.code, DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE);
    assert.match(error.message, /updatedAt/);
    return true;
  });
  assert.equal(f.entries.size, 0);

  f.schedule.create = async (request) => { f.calls.create.push(request); return { updatedAt: 'rev-1' }; };
  await assert.rejects(adapter.createTask({ title: 'x' }), { code: DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE });
  assert.equal(f.entries.size, 0);

  f.schedule.create = async (request) => {
    f.calls.create.push(request);
    return { updatedAt: 'rev-1', code: 'schedule/input-invalid', details: { code: 'subagent_session' } };
  };
  await assert.rejects(adapter.createTask({ title: 'x' }), (error) => {
    assert.equal(error.code, 'subagent_session');
    assert.equal(error.remoteCode, 'schedule/input-invalid');
    return true;
  });
});

test('list/view preserve native codes and normalize malformed code envelopes and pages', async (t) => {
  const f = makeFixture();
  const adapter = createDshScheduleAdapter({ core: f.core, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  await adapter.createTask({ title: 'one' });

  const originalView = f.schedule.view;
  const originalList = f.schedule.list;
  t.after(() => { f.schedule.view = originalView; f.schedule.list = originalList; });

  f.schedule.view = async (request) => ({ id: request.id, code: '  schedule_conflict  ' });
  assert.deepEqual(await adapter.viewTask('schedule-1'), { id: 'schedule-1', code: 'schedule_conflict' });

  f.schedule.list = async (request) => ({
    items: [{ id: 'from-page', code: '  schedule_not_found  ' }],
    total: 1,
  });
  const normalizedPage = await adapter.listTasks({ limit: 1, offset: 0 });
  assert.deepEqual(normalizedPage.items, [{ id: 'from-page', code: 'schedule_not_found' }]);
  assert.equal(normalizedPage.shown, 1);
  assert.equal(normalizedPage.total, 1);
  assert.equal(normalizedPage.limit, 1);
  assert.equal(normalizedPage.offset, 0);

  f.schedule.list = async () => ({ code: ' schedule_conflict ' });
  await assert.rejects(adapter.listTasks(), (error) => {
    assert.ok(error instanceof DshScheduleAdapterError);
    assert.equal(error.code, 'schedule_conflict');
    return true;
  });

  f.schedule.list = async () => {
    throw Object.assign(new Error('schedule rejected'), {
      code: 'schedule/input-invalid', details: { code: 'invalid_rule' },
    });
  };
  await assert.rejects(adapter.listTasks({ limit: 999 }), (error) => {
    assert.ok(error instanceof DshScheduleAdapterError);
    assert.equal(error.code, 'invalid_rule');
    assert.equal(error.remoteCode, 'schedule/input-invalid');
    assert.equal(error.cause.details.code, 'invalid_rule');
    return true;
  });

  f.schedule.edit = async () => {
    throw Object.assign(new Error('schedule rejected'), {
      code: 'schedule/input-invalid', details: { code: 'invalid_rule' },
    });
  };
  await assert.rejects(adapter.updateTask({ id: 'schedule-1', action: 'update', patch: {} }), {
    code: 'invalid_rule', remoteCode: 'schedule/input-invalid',
  });
  assert.equal(normalizeScheduleCode(' schedule_not_found '), 'schedule_not_found');
  assert.equal(normalizeScheduleCode('schedule/input-invalid', { code: 'invalid_rule' }), 'invalid_rule');
});

test('reports unavailable ctx services explicitly and never invents a controller or schedule', async (t) => {
  const f = makeFixture();
  f.control.available.schedule = false;
  f.control.available.controller = false;
  const adapter = createDshScheduleAdapter({ core: f.core, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  await assert.rejects(adapter.listTasks(), { code: DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE });
  await assert.rejects(adapter.controller.create({}), { code: DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE });
  await assert.rejects(adapter.createTask({ title: 'x' }), { code: DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE });
  assert.equal(f.calls.create.length, 0);
  assert.equal(f.calls.controller.length, 0);

  const empty = createDshScheduleAdapter({ logger: null, pollIntervalMs: 0 });
  t.after(() => empty.dispose());
  await assert.rejects(empty.listTasks(), { code: DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE });
  assert.throws(() => createDshScheduleAdapter({ pollIntervalMs: -1 }), { code: DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT });
});

test('a Cordis inject error on the direct property is reported as an unavailable controller', async (t) => {
  const f = makeFixture();
  const ctx = {
    get(name) { return name === 'schedule' ? f.schedule : undefined; },
    on: f.ctx.on.bind(f.ctx),
    get sessionController() {
      throw new Error('cannot get property "sessionController" without inject');
    },
  };
  const adapter = createDshScheduleAdapter({ ctx, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  await assert.rejects(adapter.controller.create({}), (error) => (
    error?.code === DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE
    && /not installed or not ready/.test(error.message)
    && /without inject/.test(error.cause?.message ?? '')
  ));
});

test('forwards schedule/changed and watches only newly committed per-task lastDelivery receipts', async (t) => {
  const f = makeFixture();
  const seed = await f.schedule.create({ title: 'Seeded', prompt: 'already delivered once' });
  const firstReceipt = receipt('message-existing', 'exec-session-target', '2026-12-25T01:00:00Z');
  f.entries.get(seed.id).lastDelivery = structuredClone(firstReceipt);

  const adapter = createDshScheduleAdapter({ core: f.core, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  await adapter.ready();

  let changedCount = 0;
  const onChanged = () => { changedCount += 1; };
  adapter.on('changed', onChanged);
  const fromEmitter = [];
  adapter.on('delivery', (payload) => fromEmitter.push(payload));
  const fromWatcher = [];
  const fromCurrent = [];
  const stopWatcher = adapter.watchDeliveries((payload) => fromWatcher.push(payload));
  const stopCurrent = adapter.watchDeliveries((payload) => fromCurrent.push(payload), { emitCurrent: true });
  await waitFor(() => fromCurrent.length === 1, 'current receipt delivery');
  await flush();

  // Neither baseline receipts nor a plain refresh are new deliveries.
  assert.equal(fromEmitter.length, 0);
  assert.equal(fromWatcher.length, 0);
  assert.equal(fromCurrent.length, 1);
  assert.deepEqual(fromCurrent[0], {
    taskId: seed.id, scheduleId: seed.id, entry: { ...seed, lastDelivery: firstReceipt }, receipt: firstReceipt,
  });
  assert.deepEqual(await adapter.refresh(), []);

  f.ctx.emit('schedule/changed');
  assert.equal(changedCount, 1);
  await flush();
  await flush();
  assert.deepEqual(await adapter.refresh(), []);
  assert.equal(fromEmitter.length, 0);
  assert.equal(fromWatcher.length, 0);

  const secondReceipt = receipt('message-new-1', 'exec-session-target', '2026-12-25T02:00:00Z');
  f.setDelivery(seed.id, secondReceipt);
  await waitFor(() => fromEmitter.length === 1 && fromWatcher.length === 1 && fromCurrent.length === 2,
    'changed-triggered lastDelivery receipt');
  assert.equal(changedCount, 2);
  for (const payload of [fromEmitter[0], fromWatcher[0], fromCurrent[1]]) {
    assert.equal(payload.taskId, seed.id);
    assert.equal(payload.scheduleId, seed.id);
    assert.deepEqual(payload.receipt, secondReceipt);
    assert.deepEqual(payload.entry.lastDelivery, secondReceipt);
  }
  // The receipt is only a delivered/committed notification, not completion.
  assert.equal('completed' in fromWatcher[0].receipt, false);
  assert.deepEqual(await adapter.refresh(), []);

  // A newly appearing task's committed receipt is also new information.
  const later = await f.schedule.create({ title: 'Later', prompt: 'later' });
  const thirdReceipt = receipt('message-new-2', 'exec-session-target', '2026-12-25T03:00:00Z');
  f.setDelivery(later.id, thirdReceipt);
  await waitFor(() => fromEmitter.length === 2 && fromWatcher.length === 2 && fromCurrent.length === 3,
    'new task receipt');
  assert.equal(fromWatcher.at(-1).taskId, later.id);
  assert.deepEqual(fromWatcher.at(-1).receipt, thirdReceipt);

  stopWatcher();
  stopCurrent();
  f.setDelivery(seed.id, receipt('message-new-3', 'exec-session-target', '2026-12-25T04:00:00Z'));
  await waitFor(() => fromEmitter.length === 3, 'EventEmitter delivery remaining active');
  await flush();
  assert.equal(fromWatcher.length, 2);
  assert.equal(fromCurrent.length, 3);

  adapter.dispose();
  const countAfterDispose = changedCount;
  f.ctx.emit('schedule/changed');
  assert.equal(changedCount, countAfterDispose);
  assert.equal(adapter.listenerCount('delivery'), 0);
  await assert.rejects(adapter.listTasks(), { code: DSH_SCHEDULE_ERROR_CODES.DISPOSED });
  assert.throws(() => adapter.watchDeliveries(() => {}), { code: DSH_SCHEDULE_ERROR_CODES.DISPOSED });
});

test('watchDeliveries works without a pre-read baseline and emits existing receipts only when asked', async (t) => {
  const f = makeFixture();
  const adapter = createDshScheduleAdapter({ ctx: f.ctx, logger: null, pollIntervalMs: 0 });
  t.after(() => adapter.dispose());
  const created = await f.schedule.create({ title: 'Existing', prompt: 'existing' });
  const existing = receipt('message-existing', 'exec-session-target', '2026-12-25T05:00:00Z');
  f.entries.get(created.id).lastDelivery = existing;

  const plain = [];
  const stop = adapter.watchDeliveries((payload) => plain.push(payload));
  await flush();
  await flush();
  assert.equal(plain.length, 0);

  const later = receipt('message-later', 'exec-session-target', '2026-12-25T06:00:00Z');
  f.setDelivery(created.id, later);
  await waitFor(() => plain.length === 1, 'new receipt after lazy baseline');
  assert.deepEqual(plain[0].receipt, later);
  stop();
});
