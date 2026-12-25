import test from 'node:test';
import assert from 'node:assert/strict';
import { createBotTaskToolDefinitions } from '../src/bot-task-tools.js';
import { BotTaskError } from '../src/bot-tasks.js';

const BOT = Object.freeze({ id: 'xiaoqiu', displayName: '小秋' });
const EXEC = Object.freeze({ agent: { session: { id: 'session-xiaoqiu' } } });

function testCore(overrides = {}) {
  const calls = [];
  const raw = {
    outbox: [],
    async listOutbox(filter) {
      calls.push(['listOutbox', filter]);
      return raw.outbox;
    },
  };
  const tasks = {
    service: raw,
    async createTask(input) {
      calls.push(['createTask', input]);
      return {
        taskId: 'task-1', botId: input.botId, scheduleId: 'schedule-1', title: input.title,
        state: 'active', sessionId: 'bg-session-1', timing: input.timing,
        deliveryPolicy: input.deliveryPolicy, promptStoredSeparately: true,
      };
    },
    async listTasks(filter) {
      calls.push(['listTasks', filter]);
      return [
        {
          taskId: 'task-2', botId: BOT.id, scheduleId: 'schedule-2', title: 'Old', state: 'paused',
          sessionId: 'bg-session-2', timing: { kind: 'every', every_seconds: 3600 },
          deliveryPolicy: { mode: 'default' }, updatedAt: '2026-12-25T02:00:00Z',
        },
        {
          taskId: 'task-1', botId: BOT.id, scheduleId: 'schedule-1', title: 'New', state: 'active',
          sessionId: 'bg-session-1', timing: { kind: 'after', after_seconds: 60 },
          deliveryPolicy: { mode: 'targetId', targetId: 'target-approved' }, updatedAt: '2026-12-25T03:00:00Z',
        },
      ];
    },
    async listRuns(filter) {
      calls.push(['listRuns', filter]);
      return [
        {
          runId: 'run-1', taskId: 'task-1', botId: BOT.id, status: 'completed',
          deliverableStatus: 'ready', finalReason: null, endedAt: '2026-12-25T03:01:00Z',
          createdAt: '2026-12-25T03:00:01Z',
        },
        {
          runId: 'run-other', taskId: 'task-2', botId: 'another-bot', status: 'failed',
          deliverableStatus: 'none', finalReason: 'error', createdAt: '2026-12-25T02:00:01Z',
        },
      ];
    },
    async getTask(id) {
      calls.push(['getTask', id]);
      if (id === 'other-bot-task') return { taskId: id, botId: 'another-bot' };
      return { taskId: id, botId: BOT.id };
    },
    async pauseTask(id) { calls.push(['pauseTask', id]); return { taskId: id, botId: BOT.id, state: 'paused', title: 'Paused', scheduleId: 's', sessionId: 'bg', deliveryPolicy: { mode: 'default' } }; },
    async resumeTask(id) { calls.push(['resumeTask', id]); return { taskId: id, botId: BOT.id, state: 'active', title: 'Resumed', scheduleId: 's', sessionId: 'bg', deliveryPolicy: { mode: 'default' } }; },
    async cancelTask(id) { calls.push(['cancelTask', id]); return { taskId: id, botId: BOT.id, state: 'cancelled', title: 'Cancelled', scheduleId: 's', sessionId: 'bg', deliveryPolicy: { mode: 'default' } }; },
    async runNow(id) { calls.push(['runNow', id]); return { taskId: id, scheduleId: 's', admitted: false, code: 'not-due' }; },
    async publishArtifact(input) {
      calls.push(['publishArtifact', input]);
      return { artifactId: 'artifact-1', title: input.title, size: 7, sha256: 'abc' };
    },
    ...overrides,
  };
  const core = {
    tasks,
    requireBot(exec) {
      assert.equal(exec, EXEC);
      return { bot: BOT, sessionId: 'session-xiaoqiu' };
    },
  };
  const tools = Object.fromEntries(createBotTaskToolDefinitions(core).map((definition) => [definition.name, definition]));
  return { tools, calls, raw };
}

test('task tools expose the final DSH shape and no model-controlled botId', () => {
  const { tools } = testCore();
  assert.deepEqual(Object.keys(tools), ['bot_task_create', 'bot_task_list', 'bot_task_control', 'bot_task_publish']);
  for (const definition of Object.values(tools)) {
    assert.equal(definition.parameters.type, 'object');
    assert.equal(definition.parameters.additionalProperties, false);
    assert.equal('botId' in definition.parameters.properties, false);
    assert.equal(definition.parameters.required?.includes('botId') ?? false, false);
    assert.equal(typeof definition.execute, 'function');
    const rendered = definition.output.render({}, { ok: true, report: 'hello' });
    assert.deepEqual(rendered, [{ type: 'text', text: 'hello' }]);
  }
  assert.deepEqual(tools.bot_task_create.parameters.required, ['title', 'prompt', 'timing']);
  assert.deepEqual(tools.bot_task_control.parameters.properties.action.enum, ['pause', 'resume', 'cancel', 'run']);
});

test('create always attributes the task to the calling Bot and defaults to the Bot delivery route', async () => {
  const { tools, calls } = testCore();
  const timing = { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } };
  const result = await tools.bot_task_create.execute({
    title: '晨间提醒', prompt: '每天早上整理今天的三件小事并告诉用户。', timing,
  }, EXEC);
  assert.equal(result.ok, true);
  assert.match(result.report, /has NOT run yet/);
  assert.match(result.report, /task-1/);
  const call = calls.find(([name]) => name === 'createTask');
  assert.deepEqual(call[1], {
    botId: BOT.id, title: '晨间提醒', prompt: '每天早上整理今天的三件小事并告诉用户。', timing,
    deliveryPolicy: { mode: 'default' },
  });
});

test('create accepts an explicit verified target pin without inventing one', async () => {
  const { tools, calls } = testCore();
  await tools.bot_task_create.execute({
    title: '周报', prompt: '整理本周记录。', timing: { kind: 'weekly', weekly: { time: '09:00:00', time_zone: 'Asia/Shanghai', weekdays: [5] } },
    targetId: 'target-approved',
  }, EXEC);
  assert.deepEqual(calls.find(([name]) => name === 'createTask')[1].deliveryPolicy, {
    mode: 'targetId', targetId: 'target-approved',
  });
  await assert.rejects(
    tools.bot_task_create.execute({ title: 'x', prompt: 'y', timing: { kind: 'after', after_seconds: 1 }, botId: 'another-bot' }, EXEC),
    /does not accept field "botId"/,
  );
});

test('list scopes tasks to this Bot, keeps runs scoped, and reports outbox delivery state', async () => {
  const { tools, calls, raw } = testCore();
  raw.outbox = [
    { outboxId: 'out-1', runId: 'run-1', kind: 'text', status: 'sent', attempts: 1 },
    { outboxId: 'out-2', runId: 'run-1', kind: 'artifact', status: 'failed-safe', attempts: 2, lastError: 'blocked by provider' },
    { outboxId: 'out-3', runId: 'run-other', kind: 'text', status: 'sent' },
  ];
  const result = await tools.bot_task_list.execute({ includeRuns: true }, EXEC);
  assert.equal(result.tasks.length, 2);
  assert.equal(result.runs.length, 1);
  assert.equal(result.deliveries.length, 2);
  assert.match(result.report, /out-2 \[failed-safe\].*lastError=blocked by provider/);
  assert.doesNotMatch(result.report, /run-other|out-3/);
  assert.deepEqual(calls.find(([name]) => name === 'listTasks')[1], { botId: BOT.id });
  assert.deepEqual(calls.find(([name]) => name === 'listOutbox')[1], { botId: BOT.id });
  assert.deepEqual(calls.find(([name]) => name === 'listRuns')[1], { botId: BOT.id });
});

test('list filters by Bot-owned taskId and does not return another Bot task', async () => {
  const { tools } = testCore();
  const result = await tools.bot_task_list.execute({ taskId: 'task-2' }, EXEC);
  assert.deepEqual(result.tasks.map((task) => task.taskId), ['task-2']);
  await assert.rejects(tools.bot_task_list.execute({ taskId: 'missing' }, EXEC), (error) =>
    error instanceof BotTaskError && error.code === 'BOTTASK_NOT_FOUND');
});

test('control validates Bot ownership before invoking any mutation', async () => {
  const { tools, calls } = testCore();
  await assert.rejects(tools.bot_task_control.execute({ taskId: 'other-bot-task', action: 'pause' }, EXEC), (error) =>
    error instanceof BotTaskError && error.code === 'BOTTASK_NOT_FOUND');
  assert.equal(calls.some(([name]) => ['pauseTask', 'resumeTask', 'cancelTask', 'runNow'].includes(name)), false);
  for (const action of ['pause', 'resume', 'cancel', 'run']) {
    const result = await tools.bot_task_control.execute({ taskId: 'task-1', action }, EXEC);
    assert.equal(result.ok, true);
    assert.match(result.report, action === 'run' ? /did not admit.*not-due/ : new RegExp(action === 'pause' ? 'Paused' : action === 'resume' ? 'Resumed' : 'Cancelled'));
  }
  assert.equal(calls.filter(([name]) => name === 'getTask').length, 5);
});

test('publish requires an absolute local path and passes immutable snapshot details for this session', async () => {
  const { tools, calls } = testCore();
  const result = await tools.bot_task_publish.execute({
    path: 'C:\\Users\\operator\\Documents\\weekly.csv', title: 'Weekly export', mediaType: 'text/csv',
  }, EXEC);
  assert.equal(result.ok, true);
  assert.match(result.report, /has not sent the file/);
  assert.deepEqual(calls.find(([name]) => name === 'publishArtifact')[1], {
    sessionId: 'session-xiaoqiu', botId: BOT.id,
    sourcePath: 'C:\\Users\\operator\\Documents\\weekly.csv',
    title: 'Weekly export', mediaType: 'text/csv',
  });
  await assert.rejects(tools.bot_task_publish.execute({ path: 'relative.txt' }, EXEC), /absolute local file path/);
  assert.equal(calls.filter(([name]) => name === 'publishArtifact').length, 1);
});

test('task tools fail clearly when the scheduled-task host facade is unavailable', async () => {
  const { tools } = testCore({ publishArtifact: undefined });
  await assert.rejects(tools.bot_task_publish.execute({ path: 'C:\\tmp\\file.txt' }, EXEC), (error) =>
    error instanceof BotTaskError && error.code === 'BOTTASK_HOST_UNAVAILABLE');
});
