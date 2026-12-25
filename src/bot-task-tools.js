/**
 * Model-facing tools for Bot-owned scheduled work.
 *
 * The tools deliberately expose no `botId`: a Bot can only inspect or control
 * tasks that belong to the Bot attributed to the calling native session. The
 * TaskHost facade supplies the effective per-Bot runtime policy when a task
 * allocates its dedicated background execution session, and resolves delivery
 * through that same Bot's configured IM account and target.
 */
import { basename } from 'node:path';
import { TASK_STATES, BotTaskError } from './bot-tasks.js';

const MAX_TASK_ID = 200;
const MAX_TARGET_ID = 256;

function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}

function toolOutput() {
  return {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        report: { type: 'string' },
      },
      required: ['ok', 'report'],
    },
    render(_args, value) {
      return text(value?.report ?? '');
    },
  };
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function argumentsOnly(args, allowed, toolName) {
  if (!plainObject(args)) throw new Error(`${toolName} expects an object of arguments`);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`${toolName} does not accept field ${JSON.stringify(key)}`);
  }
}

function nonEmpty(value, label, max = 50_000) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${label} must be a non-empty string`);
  if (value.length > max) throw new Error(`${label} is longer than ${max} characters`);
  return value.trim();
}

function taskFacade(core) {
  const host = core?.tasks;
  if (!host || typeof host.createTask !== 'function') {
    throw new BotTaskError('Scheduled-task support is not installed in this host', 'BOTTASK_HOST_UNAVAILABLE');
  }
  return host;
}

function reportTask(task) {
  return `[${task.state}] ${task.taskId} — ${task.title} (schedule ${task.scheduleId}; execution session ${task.sessionId}; delivery ${task.deliveryPolicy?.mode === 'targetId' ? `target ${task.deliveryPolicy.targetId}` : 'default paired target'})${task.blockedReason ? `; blocked: ${task.blockedReason}` : ''}`;
}

function timingLabel(timing) {
  try { return JSON.stringify(timing); } catch { return String(timing); }
}

function reportRun(run) {
  const reason = run.finalReason ? `; reason=${run.finalReason}` : '';
  const ended = run.endedAt ? `; endedAt=${run.endedAt}` : '';
  return `${run.runId} [${run.status}] deliverable=${run.deliverableStatus ?? 'unknown'}${reason}${ended}`;
}

function reportDelivery(part) {
  const error = part.lastError ? `; lastError=${part.lastError}` : '';
  return `${part.outboxId} [${part.status}] kind=${part.kind}${part.attempts !== undefined ? ` attempts=${part.attempts}` : ''}${error}`;
}

function timingSchema() {
  const zone = { type: 'string', description: 'IANA time zone such as Asia/Shanghai or UTC.' };
  const weekday = { type: 'integer', minimum: 1, maximum: 7, description: 'ISO weekday: 1=Monday … 7=Sunday.' };
  return {
    type: 'object',
    description: 'When DSH should run the task. Pick exactly one form. Use an IANA zone; never guess the user\'s zone. Examples: {"kind":"after","after_seconds":3600}; {"kind":"every","every_seconds":3600}; {"kind":"daily","daily":{"time":"09:00:00","time_zone":"Asia/Shanghai"}}; {"kind":"weekly","weekly":{"time":"09:30:00","time_zone":"Asia/Shanghai","weekdays":[1,3,5]}}; {"kind":"at","at":"2026-12-31T01:00:00.000Z"}; {"kind":"cron","cron":{"expression":"0 9 * * 1-5","time_zone":"Asia/Shanghai"}}; {"kind":"rrule","rrule":"FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9;BYMINUTE=0"}.',
    oneOf: [
      {
        title: 'after',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'after' },
          after_seconds: { type: 'number', description: 'Positive delay in seconds from creation.' },
        },
        required: ['kind', 'after_seconds'],
      },
      {
        title: 'every',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'every' },
          every_seconds: { type: 'number', description: 'Positive repeat interval in seconds.' },
        },
        required: ['kind', 'every_seconds'],
      },
      {
        title: 'daily',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'daily' },
          daily: {
            type: 'object', additionalProperties: false,
            properties: {
              time: { type: 'string', description: 'Local wall-clock time, e.g. 09:00:00.' },
              time_zone: zone,
            },
            required: ['time', 'time_zone'],
          },
        },
        required: ['kind', 'daily'],
      },
      {
        title: 'weekly',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'weekly' },
          weekly: {
            type: 'object', additionalProperties: false,
            properties: {
              time: { type: 'string', description: 'Local wall-clock time, e.g. 09:30:00.' },
              time_zone: zone,
              weekdays: { type: 'array', items: weekday, description: 'One or more distinct ISO weekdays 1-7.' },
            },
            required: ['time', 'time_zone', 'weekdays'],
          },
        },
        required: ['kind', 'weekly'],
      },
      {
        title: 'at',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'at' },
          at: {
            description: 'A non-empty ISO instant string with an offset, or a local selector.',
            oneOf: [
              { type: 'string' },
              {
                type: 'object', additionalProperties: false,
                properties: {
                  date: { type: 'string', description: 'Local date YYYY-MM-DD.' },
                  time: { type: 'string', description: 'Local time HH:MM[:SS].' },
                  time_zone: zone,
                },
                required: ['date', 'time', 'time_zone'],
              },
            ],
          },
        },
        required: ['kind', 'at'],
      },
      {
        title: 'cron',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'cron' },
          cron: {
            type: 'object', additionalProperties: false,
            properties: {
              expression: { type: 'string', description: 'Standard cron expression.' },
              time_zone: zone,
            },
            required: ['expression', 'time_zone'],
          },
        },
        required: ['kind', 'cron'],
      },
      {
        title: 'rrule',
        type: 'object', additionalProperties: false,
        properties: {
          kind: { const: 'rrule' },
          rrule: { type: 'string', description: 'RFC 5545 RRULE text accepted by the DSH schedule service.' },
        },
        required: ['kind', 'rrule'],
      },
    ],
  };
}

export function createBotTaskToolDefinitions(core) {
  const output = toolOutput();
  const bound = 'Only runs inside a native DSH session attributed to a configured Bot; the Bot is inferred from that session and cannot be supplied by the model.';
  return [
    {
      name: 'bot_task_create',
      description: `Create a scheduled task owned by this Bot. ${bound} Use ONLY when the user explicitly asks this Bot to schedule, repeat, or remind them of something. DSH will later wake this same Bot in its own dedicated background session, run the standalone prompt with this Bot's effective runtime policy, and deliver the completed final reply from this Bot's own configured IM account. By default, delivery goes to this Bot's operator-configured saved group or private chat target. Do NOT invent or guess a target; if the host reports no configured target, tell the user an operator must first select that Bot's delivery target. Optionally set targetId only when the user explicitly chooses another verified target for this Bot. The prompt must be self-contained because the future run does not inherit this conversation, must say what to produce, and must remind the future runner not to create another schedule unless the user requested that. Generated files are delivered only when the runner calls bot_task_publish during that run. Do not say a task ran or was sent merely because it was created; report the returned taskId and wait for a run receipt.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: 'Short human-readable task title, at most 120 characters.' },
          prompt: { type: 'string', description: 'Complete standalone instructions for each future run, including exactly what message/file to produce and the expected destination. Do not rely on this conversation being available later.' },
          timing: timingSchema(),
          targetId: { type: 'string', description: `Optional verified delivery target id for an explicitly requested group or private chat. Omit for this Bot's configured default paired target. Do not invent a target id.` },
        },
        required: ['title', 'prompt', 'timing'],
      },
      output,
      async execute(args = {}, exec = {}) {
        argumentsOnly(args, ['title', 'prompt', 'timing', 'targetId'], 'bot_task_create');
        const { bot } = core.requireBot(exec);
        const tasks = taskFacade(core);
        const title = nonEmpty(args.title, 'title', 120);
        const prompt = nonEmpty(args.prompt, 'prompt', 50_000);
        if (!plainObject(args.timing)) throw new Error('timing must be an object');
        const deliveryPolicy = args.targetId === undefined
          ? { mode: 'default' }
          : { mode: 'targetId', targetId: nonEmpty(args.targetId, 'targetId', MAX_TARGET_ID) };
        const task = await tasks.createTask({ botId: bot.id, title, prompt, timing: args.timing, deliveryPolicy });
        return {
          ok: true,
          task,
          report: `Scheduled task created for ${bot.id}. It has NOT run yet.\n${reportTask(task)}\nTiming: ${timingLabel(task.timing)}\nUse bot_task_list or bot_task_control with this taskId. Tell the user only that it is scheduled and where this Bot is configured to deliver; do not claim execution or delivery already happened.`,
        };
      },
    },
    {
      name: 'bot_task_list',
      description: `Inspect only this Bot's own scheduled tasks, and optionally its recent runs and delivery outcomes. ${bound} Use this before changing or canceling a task and when the user asks what is scheduled, whether it ran, or whether its message/file was delivered. Never infer a successful delivery when a part is uncertain, failed-safe, pending, or sending.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          state: { type: 'string', enum: [...TASK_STATES] },
          taskId: { type: 'string', description: 'Optional taskId to inspect just one task owned by this Bot.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum tasks to return, newest updated first. Default 20.' },
          includeRuns: { type: 'boolean', description: 'Include recent runs and their per-part delivery status. Default false.' },
          runLimit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum recent runs to include. Default 10.' },
        },
      },
      output,
      async execute(args = {}, exec = {}) {
        argumentsOnly(args, ['state', 'taskId', 'limit', 'includeRuns', 'runLimit'], 'bot_task_list');
        const { bot } = core.requireBot(exec);
        const tasks = taskFacade(core);
        const limit = args.limit ?? 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('limit must be an integer from 1 to 50');
        const runLimit = args.runLimit ?? 10;
        if (!Number.isInteger(runLimit) || runLimit < 1 || runLimit > 20) throw new Error('runLimit must be an integer from 1 to 20');
        let all = await tasks.listTasks({ botId: bot.id, ...(args.state === undefined ? {} : { state: args.state }) });
        if (args.taskId !== undefined) {
          const id = nonEmpty(args.taskId, 'taskId', MAX_TASK_ID);
          all = all.filter((task) => task.taskId === id);
          if (all.length === 0) throw new BotTaskError(`No task ${id} belongs to this Bot`, 'BOTTASK_NOT_FOUND');
        }
        all.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));
        const selected = all.slice(0, limit);
        const selectedIds = new Set(selected.map((task) => task.taskId));
        const response = { tasks: selected };
        let runs = [];
        let deliveries = [];
        if (args.includeRuns === true) {
          const rawRuns = await tasks.listRuns({ botId: bot.id });
          runs = rawRuns
            .filter((run) => run.botId === bot.id)
            .filter((run) => (args.taskId === undefined ? selectedIds.has(run.taskId) : run.taskId === args.taskId))
            .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
            .slice(0, runLimit);
          response.runs = runs;
          const raw = tasks.service ?? tasks;
          if (typeof raw.listOutbox === 'function' && runs.length > 0) {
            const runIds = new Set(runs.map((run) => run.runId));
            deliveries = (await raw.listOutbox({ botId: bot.id }))
              .filter((part) => part.botId === undefined || part.botId === bot.id)
              .filter((part) => part.runId === undefined || runIds.has(part.runId));
            response.deliveries = deliveries;
          }
        }
        const lines = selected.length
          ? selected.map((task) => `${reportTask(task)} | timing=${timingLabel(task.timing)}`)
          : ['No scheduled tasks of this Bot match.'];
        if (args.includeRuns === true) {
          lines.push('', 'Recent runs (newest first):');
          if (runs.length === 0) lines.push('No runs recorded for the selected tasks.');
          for (const run of runs) {
            lines.push(`- task ${run.taskId}: ${reportRun(run)}`);
            const parts = deliveries.filter((part) => part.runId === run.runId);
            for (const part of parts) lines.push(`    delivery ${reportDelivery(part)}`);
          }
        }
        if (all.length > selected.length) lines.push(`\n(${all.length - selected.length} more matching task(s) were omitted by limit.)`);
        return { ok: true, ...response, report: lines.join('\n') };
      },
    },
    {
      name: 'bot_task_control',
      description: `Pause, resume, cancel, or trigger now one of this Bot's own scheduled tasks. ${bound} action=pause keeps the task but stops future runs; action=resume reactivates a paused/blocked task; action=cancel deletes the native schedule and permanently cancels the task/active runs; action=run asks the native scheduler to execute it immediately. Use only on an explicit user request or to confirm a task they asked you to manage.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', description: 'taskId returned by bot_task_create or bot_task_list.' },
          action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'run'] },
        },
        required: ['taskId', 'action'],
      },
      output,
      async execute(args = {}, exec = {}) {
        argumentsOnly(args, ['taskId', 'action'], 'bot_task_control');
        const { bot } = core.requireBot(exec);
        const tasks = taskFacade(core);
        const taskId = nonEmpty(args.taskId, 'taskId', MAX_TASK_ID);
        const existing = await tasks.getTask(taskId);
        if (!existing || existing.botId !== bot.id) throw new BotTaskError(`No task ${taskId} belongs to this Bot`, 'BOTTASK_NOT_FOUND');
        let taskIdOut;
        switch (args.action) {
          case 'pause': taskIdOut = await tasks.pauseTask(taskId); break;
          case 'resume': taskIdOut = await tasks.resumeTask(taskId); break;
          case 'cancel': taskIdOut = await tasks.cancelTask(taskId); break;
          case 'run': {
            const result = await tasks.runNow(taskId);
            const report = result.admitted
              ? `The native scheduler accepted task ${taskId} for an immediate run. This is not proof of completion or delivery; inspect bot_task_list includeRuns=true for the receipt.`
              : `The native scheduler did not admit task ${taskId} for an immediate run (${result.code ?? 'not admitted'}).`;
            return { ok: true, result, report };
          }
          default: throw new Error('action must be pause, resume, cancel, or run');
        }
        const report = args.action === 'pause'
          ? `Paused. Future runs are disabled until resumed.\n${reportTask(taskIdOut)}`
          : args.action === 'resume'
            ? `Resumed; native scheduling is active again.\n${reportTask(taskIdOut)}`
            : `Cancelled; the native schedule and active runs were cancelled.\n${reportTask(taskIdOut)}`;
        return { ok: true, task: taskIdOut, report };
      },
    },
    {
      name: 'bot_task_publish',
      description: `Publish a real file produced by this Bot during its CURRENT scheduled-task run as a delivery artifact. ${bound} This does not send immediately. When the run completes successfully, its final answer is sent first, then the published independent snapshot through this Bot's own IM account to its configured target. Call only for a file that actually exists and that the user's task asked this Bot to send; never attach arbitrary, pre-existing, private, or symlinked files. The original file remains unchanged. Artifacts have bounded size and are immutable once published.`,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute path to a regular file generated for this run. Do not use a symlink, directory, or remote URL.' },
          title: { type: 'string', description: 'Optional concise attachment title; defaults to the file name.' },
          mediaType: { type: 'string', description: 'Optional MIME type, e.g. text/csv, application/pdf, image/png. Defaults to application/octet-stream.' },
        },
        required: ['path'],
      },
      output,
      async execute(args = {}, exec = {}) {
        argumentsOnly(args, ['path', 'title', 'mediaType'], 'bot_task_publish');
        const { bot, sessionId } = core.requireBot(exec);
        const tasks = taskFacade(core);
        if (typeof tasks.publishArtifact !== 'function') {
          throw new BotTaskError('Scheduled-task artifact publishing is not installed in this host', 'BOTTASK_HOST_UNAVAILABLE');
        }
        const sourcePath = nonEmpty(args.path, 'path', 4096);
        if (!/^(?:[A-Za-z]:[\\/]|[\\/])/.test(sourcePath)) throw new Error('path must be an absolute local file path');
        const title = args.title === undefined ? basename(sourcePath) || 'artifact' : nonEmpty(args.title, 'title', 200);
        const mediaType = args.mediaType === undefined
          ? undefined
          : nonEmpty(args.mediaType, 'mediaType', 127);
        const artifact = await tasks.publishArtifact({ sessionId, botId: bot.id, sourcePath, title, mediaType });
        return {
          ok: true,
          artifact,
          report: `Published file snapshot for the current run: ${artifact?.artifactId ?? '(id unavailable)'} — ${artifact?.title ?? title} (${artifact?.size ?? 'unknown'} bytes, sha256 ${artifact?.sha256 ?? 'unknown'}). It will be delivered only after this run completes successfully and the existing outbox sender confirms receipt. This call itself has not sent the file.`,
        };
      },
    },
  ];
}

export default createBotTaskToolDefinitions;
