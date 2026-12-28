/**
 * Bot-owned scheduled tasks and their background output delivery.
 *
 * This module is deliberately independent of Cordis and of the installed DSH
 * packages. The host integration supplies five narrow adapters:
 *
 *   scheduleAdapter.createTask({title,prompt,timing,target})
 *   scheduleAdapter.updateTask({id,expectedUpdatedAt?,action:'update',patch})
 *   scheduleAdapter.deleteTask({id,expectedUpdatedAt?,action:'delete'})
 *   scheduleAdapter.runTask(id)
 *   scheduleAdapter.viewTask(id)                 (optional, diagnostics)
 *
 *   createExecutionSession({taskId,botId,title,runtimePolicy})
 *       -> sessionId | {sessionId}
 *   applyRuntimePolicy(sessionId, policy, {taskId,botId}) -> applied policy
 *   readRuntimePolicy(sessionId) -> the applied policy
 *   bindExecutionSession(sessionId,botId)         (optional; defaults to core.bindSession)
 *   unbindExecutionSession(sessionId,botId)       (optional; defaults to core.unbindSession)
 *   releaseExecutionSession(sessionId,context)    (optional cleanup hook)
 *
 *   delivery.resolveDefaultTarget(bot) -> targetId | {targetId,botId?}
 *   delivery.sendText({bot,botId,imBotId,targetId,text,idempotencyKey})
 *   delivery.sendArtifact({bot,botId,imBotId,targetId,title,mediaType,name,size,sha256,
 *                          snapshotPath,idempotencyKey,artifactId,runId,taskId})
 *
 * `scheduleAdapter` may be omitted when the installed `ctx.schedule` service
 * is supplied as `schedule` (or is reachable at `ctx.get('schedule')`), in
 * which case `createScheduleAdapter` wraps only the verified public methods.
 *
 * A delivery send succeeds when it resolves to a non-null, JSON-serialisable
 * receipt (or `{ok:true,receipt}`). A thrown `DeliveryRejectedError` or
 * `{ok:false,safe:true|retryable:false,code}` is a known, safe rejection;
 * every other error or malformed response is uncertain. Uncertain and sending
 * parts are never sent automatically again.
 *
 * State is one atomically replaced JSON document at
 * `<root>/bot-tasks/state.json`. The service does not acquire a second
 * BotCore lease: when `core.ownershipGeneration` exists it is captured at
 * load time and rechecked before every write, and every write also checks the
 * on-disk revision before replacing it. A stale process refuses to overwrite
 * a newer owner's document. Within one service instance all operations are
 * serialised.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants as fsConstants, copyFileSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync,
  writeSync,
} from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, parse as parsePath, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const BOT_TASKS_SCHEMA_VERSION = 1;
export const TASK_STATES = Object.freeze(['active', 'paused', 'cancelled', 'blocked']);
export const RUN_STATUSES = Object.freeze([
  'pending', 'running', 'completed', 'interrupted', 'failed', 'cancelled', 'uncertain',
]);
export const OUTBOX_STATUSES = Object.freeze([
  'pending', 'sending', 'sent', 'failed-safe', 'uncertain',
]);
export const DELIVERY_MODES = Object.freeze(['default', 'targetId']);
export const TIMING_KINDS = Object.freeze(['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule']);
export const SAFE_REJECTION_CODES = Object.freeze([
  'invalid_target', 'target_unavailable', 'missing_target', 'bot_unavailable', 'bot_archived',
  'bot_not_found', 'forbidden', 'not_allowed', 'unsupported_message', 'payload_too_large',
  'invalid_payload', 'artifact_missing', 'artifact_rejected', 'delivery_rejected',
]);

export const BOT_TASK_LIMITS = Object.freeze({
  title: 120,
  prompt: 50_000,
  finalText: 100_000,
  identifier: 512,
  messageId: 512,
  targetId: 256,
  timingJsonBytes: 8 * 1024,
  runtimePolicyJsonBytes: 16 * 1024,
  receiptJsonBytes: 8 * 1024,
  finalReason: 256,
  tasks: 500,
  runs: 10_000,
  outbox: 50_000,
  quarantine: 1_000,
  artifactTitle: 200,
  mediaType: 127,
  relativePath: 1_024,
});

const DEFAULT_ARTIFACT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_TOTAL_ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
const DEFAULT_STATE_MAX_BYTES = 64 * 1024 * 1024;
const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const SAFE_CODE_SET = new Set(SAFE_REJECTION_CODES);
const START_EVENT_TYPES = new Set([
  'bot-task/run-started', 'run.started', 'turn.started', 'turn/start',
]);
const COMPLETE_EVENT_TYPES = new Set([
  'bot-task/run-completed', 'run.completed', 'turn.completed', 'turn/end',
]);

export class BotTaskError extends Error {
  constructor(message, code = 'BOTTASK_ERROR', details = undefined) {
    super(message);
    this.name = 'BotTaskError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** A deliberate adapter rejection that proves the part was not delivered. */
export class DeliveryRejectedError extends Error {
  constructor(message = 'The delivery adapter rejected the message before sending', options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'DeliveryRejectedError';
    this.code = typeof options.code === 'string' ? options.code : 'delivery_rejected';
    this.safe = true;
    this.retryable = false;
  }
}

function fail(message, code = 'BOTTASK_INPUT_INVALID', details) {
  throw new BotTaskError(message, code, details);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertAllowed(value, label, allowed) {
  if (!isPlainObject(value)) fail(`${label} must be a plain object`);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) fail(`${label} does not accept field ${JSON.stringify(key)}`);
  }
  return value;
}

function requireString(value, label, { max, trim = false, min = 1, allowEmpty = false } = {}) {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  const normalized = trim ? value.trim() : value;
  if (!allowEmpty && normalized.length < min) fail(`${label} is required`);
  if (!allowEmpty && normalized.trim().length === 0) fail(`${label} cannot be blank`);
  if (normalized.length > max) fail(`${label} must be at most ${max} characters`);
  return normalized;
}

function requireIdentifier(value, label, max = BOT_TASK_LIMITS.identifier) {
  const normalized = requireString(value, label, { max, trim: true });
  if (CONTROL_CHARS.test(normalized)) fail(`${label} cannot contain control characters`);
  return normalized;
}

function assertBotId(value) {
  if (typeof value !== 'string' || !BOT_ID_PATTERN.test(value)) {
    fail('botId must be 1-64 ASCII letters, digits, dot, underscore or hyphen');
  }
  return value;
}

function assertIdentifierPattern(value, label) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail(`${label} is not a valid identifier`);
  return value;
}

function clone(value) {
  return structuredClone(value);
}

function isJsonValue(value, depth = 0) {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  if (!isPlainObject(value)) return false;
  return Object.values(value).every((item) => isJsonValue(item, depth + 1));
}

function cloneBoundedJson(value, label, maxBytes) {
  if (!isJsonValue(value)) fail(`${label} must contain only finite JSON values`);
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    fail(`${label} is not serialisable: ${error?.message ?? error}`);
  }
  if (typeof encoded !== 'string') fail(`${label} is not serialisable`);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) fail(`${label} exceeds its ${maxBytes}-byte limit`);
  return JSON.parse(encoded);
}

function normalizeDeliveryPolicy(input) {
  if (input === undefined) return { mode: 'default' };
  assertAllowed(input, 'deliveryPolicy', ['mode', 'targetId']);
  if (input.mode === 'default') {
    if (input.targetId !== undefined) fail('deliveryPolicy.targetId is only valid when mode is targetId');
    return { mode: 'default' };
  }
  if (input.mode !== 'targetId') fail('deliveryPolicy.mode must be default or targetId');
  if (typeof input.targetId !== 'string' || !TARGET_ID_PATTERN.test(input.targetId)) {
    fail('deliveryPolicy.targetId must be an opaque delivery target identifier');
  }
  return { mode: 'targetId', targetId: input.targetId };
}

function requireTimingString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string`);
}

function requireLocalTiming(value, label, { weekly = false } = {}) {
  if (!isPlainObject(value)) fail(`${label} must be a plain object`);
  assertAllowed(value, label, weekly ? ['time', 'time_zone', 'weekdays'] : ['time', 'time_zone']);
  requireTimingString(value.time, `${label}.time`);
  requireTimingString(value.time_zone, `${label}.time_zone`);
  return value;
}

function requireWeekdays(value, label) {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${label} must be a non-empty array of ISO weekdays 1-7`);
  }
  const seen = new Set();
  for (const weekday of value) {
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      fail(`${label} must contain only integer ISO weekdays 1-7`);
    }
    if (seen.has(weekday)) fail(`${label} must not repeat a weekday`);
    seen.add(weekday);
  }
  return value;
}

function normalizeTiming(timing) {
  assertAllowed(timing, 'timing', ['kind', 'after_seconds', 'at', 'every_seconds', 'daily',
    'weekly', 'cron', 'rrule', 'time', 'timeZone', 'weekdays', 'days', 'expression', 'at_time',
    'start', 'timezone', 'tz', 'hours', 'minutes', 'seconds', 'every', 'after', 'interval',
    'unit', 'count', 'days_of_month', 'months', 'date', 'dtstart', 'byweekday', 'bymonthday',
    'hours_of_day', 'minutes_of_hour']);
  if (typeof timing.kind !== 'string' || !TIMING_KINDS.includes(timing.kind)) {
    fail(`timing.kind must be one of ${TIMING_KINDS.join(', ')}`);
  }
  const normalized = cloneBoundedJson(timing, 'timing', BOT_TASK_LIMITS.timingJsonBytes);
  const requirePositiveSeconds = (field) => {
    if (typeof normalized[field] !== 'number' || !Number.isFinite(normalized[field]) || normalized[field] <= 0) {
      fail(`timing.${field} must be a positive number`);
    }
  };
  if (normalized.kind === 'after') requirePositiveSeconds('after_seconds');
  if (normalized.kind === 'every') requirePositiveSeconds('every_seconds');
  if (normalized.kind === 'at') {
    if (typeof normalized.at === 'string') {
      requireTimingString(normalized.at, 'timing.at');
    } else if (isPlainObject(normalized.at)) {
      assertAllowed(normalized.at, 'timing.at', ['date', 'time', 'time_zone']);
      requireTimingString(normalized.at.date, 'timing.at.date');
      requireTimingString(normalized.at.time, 'timing.at.time');
      requireTimingString(normalized.at.time_zone, 'timing.at.time_zone');
    } else {
      fail('timing.at must be a non-empty instant string or a local date/time/time_zone selector');
    }
  }
  if (normalized.kind === 'daily' || normalized.kind === 'weekly') {
    const nestedField = normalized.kind;
    const nested = normalized[nestedField];
    const legacyTimer = normalized.at ?? normalized.time ?? normalized.at_time;
    if (nested !== undefined) {
      if (normalized.at !== undefined || normalized.time !== undefined || normalized.at_time !== undefined) {
        fail(`timing ${normalized.kind} cannot combine a ${nestedField} selector with a legacy timer`);
      }
      requireLocalTiming(nested, `timing.${nestedField}`, { weekly: normalized.kind === 'weekly' });
      if (normalized.kind === 'weekly') requireWeekdays(nested.weekdays, `timing.${nestedField}.weekdays`);
    } else if (typeof legacyTimer !== 'string' || legacyTimer.trim() === '') {
      // The installed DSH contract uses `daily`/`weekly` objects. The flat
      // timer remains accepted for the pre-existing adapter and tests; its
      // host performs the authoritative calendar/time-zone validation.
      fail(`timing ${normalized.kind} requires a string timer (at, time or at_time)`);
    }
  }
  if (normalized.kind === 'weekly' && normalized.daily === undefined && normalized.weekly === undefined
      && normalized.weekdays !== undefined) {
    requireWeekdays(normalized.weekdays, 'timing.weekdays');
  }
  if (normalized.kind === 'cron') {
    if (normalized.cron !== undefined) {
      if (normalized.expression !== undefined) {
        fail('timing cron cannot combine a cron selector with a legacy expression');
      }
      if (!isPlainObject(normalized.cron)) fail('timing.cron must be a plain object');
      assertAllowed(normalized.cron, 'timing.cron', ['expression', 'time_zone']);
      requireTimingString(normalized.cron.expression, 'timing.cron.expression');
      requireTimingString(normalized.cron.time_zone, 'timing.cron.time_zone');
    } else if (typeof normalized.expression !== 'string' || normalized.expression.trim() === '') {
      fail('timing.expression must be a non-empty cron expression');
    }
  }
  if (normalized.kind === 'rrule' && (typeof normalized.rrule !== 'string' || normalized.rrule.trim() === '')) {
    fail('timing.rrule must be a non-empty rrule string');
  }
  return normalized;
}

function normalizeRuntimePolicy(input) {
  if (input === undefined) return {};
  if (!isPlainObject(input)) fail('runtimePolicy must be a plain object');
  return cloneBoundedJson(input, 'runtimePolicy', BOT_TASK_LIMITS.runtimePolicyJsonBytes);
}

function normalizeValidationError(error, fallbackCode = 'BOTTASK_INPUT_INVALID') {
  if (error instanceof BotTaskError) return error;
  return new BotTaskError(error?.message ?? String(error), fallbackCode, { cause: error });
}

function errorText(error) {
  const code = typeof error?.code === 'string' ? `${error.code}: ` : '';
  const message = typeof error?.message === 'string' ? error.message : String(error);
  return `${code}${message}`.slice(0, 1_000);
}

function describeFailure(value) {
  if (value instanceof Error) return errorText(value);
  if (isPlainObject(value) || typeof value === 'string') {
    const code = typeof value?.code === 'string' ? `${value.code}: ` : '';
    const message = typeof value?.error === 'string' ? value.error
      : typeof value?.message === 'string' ? value.message : 'delivery rejected';
    return `${code}${message}`.slice(0, 1_000);
  }
  return 'delivery rejected';
}

function isSafeRejection(error) {
  if (error instanceof DeliveryRejectedError) return true;
  if (!error || typeof error !== 'object') return false;
  if (error.safe === true || error.retryable === false) return true;
  return typeof error.code === 'string' && SAFE_CODE_SET.has(error.code);
}

function validDateString(value) {
  return typeof value === 'string' && value.length >= 10 && value.length <= 64
    && !Number.isNaN(Date.parse(value));
}

function isInside(parent, child) {
  if (process.platform === 'win32') {
    parent = parent.toLowerCase();
    child = child.toLowerCase();
  }
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function nowFromClock(clock) {
  let value;
  try {
    value = clock();
  } catch (error) {
    fail(`clock failed: ${error?.message ?? error}`, 'BOTTASK_INTERNAL');
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) fail('clock must return a valid Date or timestamp', 'BOTTASK_INTERNAL');
  return date.toISOString();
}

/**
 * Default wrapper around the verified installed schedule service surface.
 * The service accepts an explicit actor session as a second argument; this
 * wrapper intentionally calls the one-argument human/remote-equivalent path.
 */
export function createScheduleAdapter(service) {
  if (!service || typeof service.create !== 'function' || typeof service.edit !== 'function'
      || typeof service.run !== 'function') {
    fail('createScheduleAdapter requires the installed schedule service', 'BOTTASK_ADAPTER_MISSING');
  }
  return {
    createTask: (request) => service.create(request),
    updateTask: (request) => service.edit(request),
    deleteTask: (request) => service.edit(request),
    runTask: (id) => service.run({ id }),
    viewTask: (id) => service.view({ id }),
    listTasks: (request = {}) => service.list(request),
  };
}

function emptyState() {
  return {
    schema: BOT_TASKS_SCHEMA_VERSION,
    revision: 0,
    updatedAt: null,
    tasks: [],
    runs: [],
    outbox: [],
    quarantine: [],
  };
}

function validateLoadedState(value) {
  if (!isPlainObject(value) || value.schema !== BOT_TASKS_SCHEMA_VERSION
      || !Number.isSafeInteger(value.revision) || value.revision < 0
      || !Array.isArray(value.tasks) || !Array.isArray(value.runs) || !Array.isArray(value.outbox)) {
    fail('Scheduled task state file has an unsupported or corrupt shape', 'BOTTASK_STORE_CORRUPT');
  }
  if (value.updatedAt !== null && typeof value.updatedAt !== 'string') {
    fail('Scheduled task state file has an invalid updatedAt', 'BOTTASK_STORE_CORRUPT');
  }
  if (value.quarantine === undefined) value.quarantine = [];
  if (!Array.isArray(value.quarantine)) fail('Scheduled task quarantine is corrupt', 'BOTTASK_STORE_CORRUPT');
  for (const task of value.tasks) {
    if (!isPlainObject(task) || typeof task.taskId !== 'string' || typeof task.botId !== 'string'
        || typeof task.sessionId !== 'string' || typeof task.scheduleId !== 'string'
        || !TASK_STATES.includes(task.state)) {
      fail('Scheduled task state file contains an invalid task', 'BOTTASK_STORE_CORRUPT');
    }
  }
  for (const run of value.runs) {
    if (!isPlainObject(run) || typeof run.runId !== 'string' || typeof run.taskId !== 'string'
        || typeof run.botId !== 'string' || !RUN_STATUSES.includes(run.status)) {
      fail('Scheduled task state file contains an invalid run', 'BOTTASK_STORE_CORRUPT');
    }
  }
  for (const part of value.outbox) {
    if (!isPlainObject(part) || typeof part.outboxId !== 'string' || typeof part.runId !== 'string'
        || typeof part.taskId !== 'string' || typeof part.botId !== 'string'
        || !OUTBOX_STATUSES.includes(part.status)) {
      fail('Scheduled task state file contains an invalid outbox part', 'BOTTASK_STORE_CORRUPT');
    }
  }
  return value;
}

function taskOutcome(status) {
  if (status === 'completed') return 'completed';
  if (status === 'interrupted') return 'interrupted';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return status;
}

export class BotTaskService {
  #state = null;
  #queue = Promise.resolve();
  #ownerGeneration = null;
  #ownerCaptured = false;
  // A fence is a latch, not a comparison: once this instance observes a
  // generation change (or the ownership getter failing), it stays fenced even
  // if a later getter happens to return the value this instance captured.
  // Reads may still use this instance's loaded snapshot; every mutation calls
  // #assertWritable before allocating, editing a schedule or committing.
  #ownerFenced = false;
  #idFactory;
  #pendingDeliveryParts = new Map();

  constructor(options = {}) {
    if (!isPlainObject(options)) fail('BotTaskService options must be a plain object');
    const {
      ctx, core, root, clock = () => new Date(), logger = console,
      schedule, controller, delivery, scheduleAdapter,
      createExecutionSession, applyRuntimePolicy, readRuntimePolicy,
      bindExecutionSession, unbindExecutionSession, releaseExecutionSession,
      idFactory, onRunEvent, artifactMaxBytes = DEFAULT_ARTIFACT_MAX_BYTES,
      totalArtifactMaxBytes = DEFAULT_TOTAL_ARTIFACT_MAX_BYTES,
      stateMaxBytes = DEFAULT_STATE_MAX_BYTES, reconcileRunPolicy = 'uncertain',
    } = options;
    if (typeof root !== 'string' || root.trim() === '') fail('BotTaskService root is required');
    if (typeof clock !== 'function') fail('clock must be a function');
    if (typeof reconcileRunPolicy !== 'string'
        || !['uncertain', 'interrupted', 'leave'].includes(reconcileRunPolicy)) {
      fail('reconcileRunPolicy must be uncertain, interrupted or leave');
    }
    if (!Number.isSafeInteger(artifactMaxBytes) || artifactMaxBytes < 1
        || !Number.isSafeInteger(totalArtifactMaxBytes) || totalArtifactMaxBytes < artifactMaxBytes) {
      fail('artifact size limits must be positive safe integers with total >= per-artifact');
    }
    if (!Number.isSafeInteger(stateMaxBytes) || stateMaxBytes < 1024) fail('stateMaxBytes is invalid');
    this.ctx = ctx;
    this.core = core;
    this.root = resolve(root);
    this.directory = join(this.root, 'bot-tasks');
    this.statePath = join(this.directory, 'state.json');
    this.artifactsRoot = join(this.directory, 'artifacts');
    this.clock = clock;
    this.logger = logger;
    this.idFactory = typeof idFactory === 'function' ? idFactory : null;
    this.onRunEvent = typeof onRunEvent === 'function' ? onRunEvent : null;
    this.artifactMaxBytes = artifactMaxBytes;
    this.totalArtifactMaxBytes = totalArtifactMaxBytes;
    this.stateMaxBytes = stateMaxBytes;
    this.reconcileRunPolicy = reconcileRunPolicy;
    this.delivery = delivery;
    this.controller = controller;
    this.schedule = schedule;
    this.scheduleAdapter = scheduleAdapter ?? null;
    this.createExecutionSession = typeof createExecutionSession === 'function' ? createExecutionSession : null;
    this.applyRuntimePolicy = typeof applyRuntimePolicy === 'function' ? applyRuntimePolicy : null;
    this.readRuntimePolicy = typeof readRuntimePolicy === 'function' ? readRuntimePolicy : null;
    this.bindExecutionSession = typeof bindExecutionSession === 'function' ? bindExecutionSession : null;
    this.unbindExecutionSession = typeof unbindExecutionSession === 'function' ? unbindExecutionSession : null;
    this.releaseExecutionSession = typeof releaseExecutionSession === 'function' ? releaseExecutionSession : null;
    this.#idFactory = (prefix) => {
      const generated = this.idFactory ? this.idFactory(prefix) : `${prefix}_${randomUUID()}`;
      return assertIdentifierPattern(generated, `${prefix} id`);
    };
  }

  // ---------------------------------------------------------------------
  // Queue, ownership, durable state
  // ---------------------------------------------------------------------

  #runExclusive(operation) {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async #withState(operation) {
    return this.#runExclusive(async () => {
      await this.#ensureLoaded();
      return operation(this.#state);
    });
  }

  #currentOwnership() {
    if (!this.core || !('ownershipGeneration' in this.core)) return null;
    try {
      const value = this.core.ownershipGeneration;
      return value === undefined ? null : value;
    } catch (error) {
      throw new BotTaskError(`BotCore ownership is not active: ${error?.message ?? error}`,
        'BOTTASK_OWNER_CHANGED', { cause: error });
    }
  }

  #assertOwner() {
    if (!this.#ownerCaptured) return;
    if (this.#ownerFenced) {
      fail('BotCore ownership generation changed; this task service is fenced', 'BOTTASK_OWNER_CHANGED');
    }
    let current;
    try {
      current = this.#currentOwnership();
    } catch (error) {
      this.#ownerFenced = true;
      throw error instanceof BotTaskError ? error : new BotTaskError(errorText(error), 'BOTTASK_OWNER_CHANGED');
    }
    if (!Object.is(current, this.#ownerGeneration)) {
      this.#ownerFenced = true;
      fail('BotCore ownership generation changed; this task service is fenced', 'BOTTASK_OWNER_CHANGED');
    }
  }

  #captureOwner() {
    this.#ownerCaptured = true;
    try {
      this.#ownerGeneration = this.#currentOwnership();
    } catch {
      // An unavailable owner still leaves a read-only snapshot usable. The
      // latch makes every subsequent write attempt fail with the ownership
      // error instead of treating the failed observation as "no owner".
      this.#ownerGeneration = null;
      this.#ownerFenced = true;
    }
  }

  #assertWritable() {
    this.#assertOwner();
    this.#assertDiskRevision(this.#state.revision);
  }

  async #ensureLoaded() {
    if (this.#state) return;
    let raw;
    try {
      raw = await readFile(this.statePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#captureOwner();
        this.#state = emptyState();
        return;
      }
      fail(`Cannot read scheduled task state: ${error?.message ?? error}`, 'BOTTASK_STORE_CORRUPT');
    }
    if (Buffer.byteLength(raw, 'utf8') > this.stateMaxBytes) {
      fail('Scheduled task state file exceeds the configured size limit', 'BOTTASK_STORE_CORRUPT');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      fail(`Scheduled task state file is not valid JSON: ${error?.message ?? error}`, 'BOTTASK_STORE_CORRUPT');
    }
    validateLoadedState(parsed);
    this.#captureOwner();
    this.#state = parsed;
  }

  #assertDiskRevision(baseRevision) {
    let raw;
    try {
      raw = readFileSync(this.statePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' && baseRevision === 0) return;
      fail('Cannot verify the scheduled task state revision', 'BOTTASK_STATE_STALE');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      fail(`Scheduled task state file is corrupt: ${error?.message ?? error}`, 'BOTTASK_STORE_CORRUPT');
    }
    if (!parsed || parsed.schema !== BOT_TASKS_SCHEMA_VERSION || parsed.revision !== baseRevision) {
      fail('Scheduled task state was changed by another writer', 'BOTTASK_STATE_STALE');
    }
  }

  #draft() {
    const next = clone(this.#state);
    next.revision = this.#state.revision + 1;
    next.updatedAt = this.#now();
    return next;
  }

  #now() {
    return nowFromClock(this.clock);
  }

  async #commit(next) {
    const baseRevision = this.#state.revision;
    if (next.revision !== baseRevision + 1) fail('Internal revision error', 'BOTTASK_INTERNAL');
    this.#assertOwner();
    this.#assertDiskRevision(baseRevision);
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > this.stateMaxBytes) {
      fail('Scheduled task state would exceed the configured size limit', 'BOTTASK_LIMIT');
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    let fd;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      const buffer = Buffer.from(serialized, 'utf8');
      let offset = 0;
      while (offset < buffer.length) {
        offset += writeSync(fd, buffer, offset, buffer.length - offset);
      }
      fsyncSync(fd);
    } catch (error) {
      try { if (fd !== undefined) closeSync(fd); } catch { /* already closed */ }
      fd = undefined;
      try { unlinkSync(temporary); } catch { /* not created */ }
      throw error;
    }
    try {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
      // No awaits between the ownership/revision recheck and the atomic rename.
      this.#assertOwner();
      this.#assertDiskRevision(baseRevision);
      renameSync(temporary, this.statePath);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* already renamed or removed */ }
      throw error;
    }
    this.#state = next;
  }

  #notify(type, payload) {
    if (!this.onRunEvent) return;
    try {
      const result = this.onRunEvent({ type, at: this.#now(), ...payload });
      if (result && typeof result.catch === 'function') {
        result.catch((error) => this.logger?.warn?.('[bot-tasks] onRunEvent rejected:', error?.message ?? error));
      }
    } catch (error) {
      this.logger?.warn?.('[bot-tasks] onRunEvent failed:', error?.message ?? error);
    }
  }

  // ---------------------------------------------------------------------
  // Bot identity and adapter helpers
  // ---------------------------------------------------------------------

  #resolveBot(botId) {
    const id = assertBotId(botId);
    const bots = this.core?.config?.bots;
    let bot = Array.isArray(bots) ? bots.find((candidate) => candidate?.id === id) : undefined;
    let statusRecord;
    if (typeof this.core?.botStatus === 'function') {
      try {
        statusRecord = this.core.botStatus(id);
      } catch (error) {
        // BotCore's lifecycle throws for an unknown id. If the configured bot
        // exists, another lookup failure is not silently treated as archived.
        if (!bot) fail(`Bot ${id} is not configured`, 'BOTTASK_BOT_NOT_FOUND', { cause: error });
      }
    }
    if (!statusRecord && typeof this.core?.listBotStatuses === 'function') {
      try {
        const statuses = this.core.listBotStatuses();
        if (Array.isArray(statuses)) statusRecord = statuses.find((item) => item?.id === id);
      } catch (error) {
        if (!bot) fail(`Cannot inspect Bot ${id}: ${error?.message ?? error}`, 'BOTTASK_BOT_LOOKUP');
      }
    }
    if (!bot) fail(`Bot ${id} is not configured`, 'BOTTASK_BOT_NOT_FOUND');
    const effective = statusRecord?.status ?? statusRecord?.effective ?? statusRecord?.persistedState
      ?? bot.status ?? (bot.archived ? 'archived' : undefined);
    if (effective === 'archived' || bot.archived === true || bot.archivedAt) {
      fail(`Bot ${id} is archived`, 'BOTTASK_BOT_ARCHIVED');
    }
    return bot;
  }

  #schedule() {
    if (!this.scheduleAdapter) {
      let candidate = this.schedule;
      if (!candidate && this.ctx) {
        try {
          candidate = typeof this.ctx.get === 'function' ? this.ctx.get('schedule') : this.ctx.schedule;
        } catch { candidate = undefined; }
      }
      if (candidate) this.scheduleAdapter = createScheduleAdapter(candidate);
    }
    if (!this.scheduleAdapter) {
      fail('A schedule adapter or the installed ctx.schedule service is required', 'BOTTASK_ADAPTER_MISSING');
    }
    return this.scheduleAdapter;
  }

  #scheduleMethod(name) {
    const adapter = this.#schedule();
    const method = adapter[name];
    if (typeof method !== 'function') {
      fail(`scheduleAdapter.${name} is required`, 'BOTTASK_ADAPTER_MISSING');
    }
    return method.bind(adapter);
  }

  #boundCoreMethod(name) {
    if (typeof this.core?.[name] !== 'function') {
      fail(`BotCore.${name} is required for execution session binding`, 'BOTTASK_ADAPTER_MISSING');
    }
    return this.core[name].bind(this.core);
  }

  #newId(prefix) {
    return this.#idFactory(prefix);
  }

  #findTask(state, taskId) {
    return state.tasks.find((task) => task.taskId === taskId);
  }

  #findRun(state, runId) {
    return state.runs.find((run) => run.runId === runId);
  }

  #findOutbox(state, outboxId) {
    return state.outbox.find((part) => part.outboxId === outboxId);
  }

  #activeRuns(state, taskId) {
    return state.runs.filter((run) => run.taskId === taskId
      && (run.status === 'pending' || run.status === 'running'));
  }

  #taskForSession(state, sessionId) {
    return state.tasks.filter((task) => task.sessionId === sessionId);
  }

  #validateTaskId(taskId) {
    return requireIdentifier(taskId, 'taskId');
  }

  #publicArtifact(artifact) {
    const { snapshotPath: _internalSnapshot, ...visible } = artifact;
    return clone(visible);
  }

  #publicTask(task) {
    const { prompt: _internalPrompt, ...visible } = task;
    return clone({ ...visible, hasPrompt: true });
  }

  #publicRun(state, run) {
    const out = clone(run);
    out.artifacts = run.artifacts.map((artifact) => this.#publicArtifact(artifact));
    return out;
  }

  #publicOutbox(part) {
    const { snapshotPath: _internalSnapshot, ...visible } = part;
    return clone(visible);
  }

  // ---------------------------------------------------------------------
  // Task management
  // ---------------------------------------------------------------------

  #validateCreateInput(input) {
    assertAllowed(input, 'createTask input', ['botId', 'title', 'prompt', 'timing',
      'runtimePolicy', 'deliveryPolicy']);
    return {
      botId: assertBotId(input.botId),
      title: requireString(input.title, 'title', { max: BOT_TASK_LIMITS.title, trim: true }),
      prompt: requireString(input.prompt, 'prompt', { max: BOT_TASK_LIMITS.prompt, trim: true }),
      timing: normalizeTiming(input.timing),
      runtimePolicy: normalizeRuntimePolicy(input.runtimePolicy),
      deliveryPolicy: normalizeDeliveryPolicy(input.deliveryPolicy),
    };
  }

  #resolveAllocation(allocation) {
    const candidate = typeof allocation === 'string' ? allocation
      : (allocation && typeof allocation === 'object' && !Array.isArray(allocation)
        ? allocation.sessionId : undefined);
    if (typeof candidate !== 'string') fail('createExecutionSession must return a sessionId', 'BOTTASK_SESSION_FAILED');
    return requireIdentifier(candidate, 'sessionId');
  }

  async createTask(input) {
    return this.#withState(async (state) => {
      const normalized = this.#validateCreateInput(input);
      this.#resolveBot(normalized.botId);
      if (state.tasks.length >= BOT_TASK_LIMITS.tasks) fail('Task limit reached', 'BOTTASK_LIMIT');
      const taskId = this.#newId('task');
      const createdAt = this.#now();
      const policy = normalized.runtimePolicy;
      const hasPolicy = Object.keys(policy).length > 0;
      if (hasPolicy && (!this.applyRuntimePolicy || !this.readRuntimePolicy)) {
        fail('Runtime policy adapter methods are required when runtimePolicy is non-empty',
          'BOTTASK_ADAPTER_MISSING');
      }
      if (!this.createExecutionSession && !this.controller) {
        fail('createExecutionSession or sessionController is required', 'BOTTASK_ADAPTER_MISSING');
      }
      this.#assertWritable();
      const allocator = this.createExecutionSession ?? (async () => {
        const created = await this.controller.create({});
        return created?.sessionId ?? created?.id ?? created;
      });
      let sessionId = null;
      let scheduleId = null;
      let scheduleUpdatedAt = null;
      let bindAttempted = false;
      let rollback = true;
      try {
        const allocation = await allocator({
          taskId, botId: normalized.botId, title: normalized.title,
          runtimePolicy: clone(policy),
        });
        sessionId = this.#resolveAllocation(allocation);
        if (hasPolicy) {
          await this.applyRuntimePolicy(sessionId, clone(policy), { taskId, botId: normalized.botId });
          const applied = await this.readRuntimePolicy(sessionId);
          if (!isDeepStrictEqual(applied, policy)) {
            fail('Runtime policy read-back did not match the task snapshot', 'BOTTASK_POLICY_MISMATCH');
          }
        }
        const bind = this.bindExecutionSession ?? this.#boundCoreMethod('bindSession');
        bindAttempted = true;
        const bound = await bind(sessionId, normalized.botId);
        if (bound === false) fail(`Could not bind session ${sessionId} to Bot ${normalized.botId}`, 'BOTTASK_BIND_FAILED');
        const createSchedule = this.#scheduleMethod('createTask');
        const entry = await createSchedule({
          title: normalized.title, prompt: normalized.prompt, timing: clone(normalized.timing),
          target: { kind: 'session', sessionId },
        });
        if (!entry || typeof entry.id !== 'string' || entry.id.length === 0 || entry.code) {
          fail('schedule.create did not return a stored task', 'BOTTASK_SCHEDULE_FAILED');
        }
        scheduleId = entry.id;
        scheduleUpdatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : null;
        const next = this.#draft();
        const task = {
          taskId, botId: normalized.botId, title: normalized.title, prompt: normalized.prompt,
          timing: clone(normalized.timing), scheduleId, scheduleUpdatedAt, sessionId,
          runtimePolicy: clone(policy), deliveryPolicy: clone(normalized.deliveryPolicy),
          state: 'active', blockedReason: null, createdAt, updatedAt: createdAt,
        };
        next.tasks.push(task);
        await this.#commit(next);
        rollback = false;
        const visible = this.#publicTask(task);
        this.#notify('task_created', { task: visible });
        return visible;
      } catch (error) {
        if (rollback) {
          await this.#rollbackCreate({ taskId, botId: normalized.botId, sessionId, scheduleId,
            scheduleUpdatedAt, bindAttempted });
        }
        throw normalizeValidationError(error, 'BOTTASK_SESSION_FAILED');
      }
    });
  }

  async #rollbackCreate({ taskId, botId, sessionId, scheduleId, scheduleUpdatedAt, bindAttempted }) {
    const warn = (message, error) => this.logger?.warn?.(`[bot-tasks] rollback ${message}:`, error?.message ?? error);
    if (scheduleId && this.scheduleAdapter && typeof this.scheduleAdapter.deleteTask === 'function') {
      try {
        const request = { id: scheduleId, action: 'delete' };
        if (scheduleUpdatedAt !== null) request.expectedUpdatedAt = scheduleUpdatedAt;
        const result = await this.scheduleAdapter.deleteTask(request);
        if (result?.code && result.code !== 'schedule_not_found') warn('schedule cleanup returned', result.code);
      } catch (error) { warn('schedule cleanup failed', error); }
    }
    if (sessionId) {
      if (bindAttempted) {
        const unbind = this.unbindExecutionSession ?? (this.core && typeof this.core.unbindSession === 'function'
          ? this.core.unbindSession.bind(this.core) : null);
        if (unbind) {
          try { await unbind(sessionId, botId); } catch (error) { warn('session unbind failed', error); }
        }
      }
      if (this.releaseExecutionSession) {
        try {
          await this.releaseExecutionSession(sessionId, { taskId, botId, reason: 'create_rollback' });
        } catch (error) { warn('session release failed', error); }
      }
    }
  }

  async listTasks(filter = {}) {
    assertAllowed(filter, 'listTasks filter', ['botId', 'state']);
    if (filter.botId !== undefined) assertBotId(filter.botId);
    if (filter.state !== undefined && !TASK_STATES.includes(filter.state)) fail('Invalid task state filter');
    return this.#withState((state) => state.tasks
      .filter((task) => (filter.botId === undefined || task.botId === filter.botId)
        && (filter.state === undefined || task.state === filter.state))
      .map((task) => this.#publicTask(task)));
  }

  async getTask(taskId) {
    const id = this.#validateTaskId(taskId);
    return this.#withState((state) => {
      const task = this.#findTask(state, id);
      return task ? this.#publicTask(task) : null;
    });
  }

  async listRuns(filter = {}) {
    assertAllowed(filter, 'listRuns filter', ['taskId', 'botId', 'status']);
    if (filter.taskId !== undefined) this.#validateTaskId(filter.taskId);
    if (filter.botId !== undefined) assertBotId(filter.botId);
    if (filter.status !== undefined && !RUN_STATUSES.includes(filter.status)) fail('Invalid run status filter');
    return this.#withState((state) => state.runs
      .filter((run) => (filter.taskId === undefined || run.taskId === filter.taskId)
        && (filter.botId === undefined || run.botId === filter.botId)
        && (filter.status === undefined || run.status === filter.status))
      .map((run) => this.#publicRun(state, run)));
  }

  async getRun(runId) {
    const id = requireIdentifier(runId, 'runId');
    return this.#withState((state) => {
      const run = this.#findRun(state, id);
      return run ? this.#publicRun(state, run) : null;
    });
  }

  async getActiveRunForSession(sessionId) {
    const id = requireIdentifier(sessionId, 'sessionId');
    return this.#withState((state) => {
      const tasks = this.#taskForSession(state, id);
      if (tasks.length !== 1) return null;
      const active = this.#activeRuns(state, tasks[0].taskId);
      return active.length === 1 ? this.#publicRun(state, active[0]) : null;
    });
  }

  async pauseTask(taskId) {
    const id = this.#validateTaskId(taskId);
    return this.#withState(async (state) => {
      const task = this.#findTask(state, id);
      if (!task) fail(`Task ${id} was not found`, 'BOTTASK_NOT_FOUND');
      this.#resolveBot(task.botId);
      if (task.state === 'paused') return this.#publicTask(task);
      if (task.state !== 'active' && task.state !== 'blocked') {
        fail(`Cannot pause a task in state ${task.state}`, 'BOTTASK_STATE_INVALID');
      }
      this.#assertWritable();
      const update = this.#scheduleMethod('updateTask');
      const result = await update({
        id: task.scheduleId, action: 'update', patch: { active: false },
        ...(task.scheduleUpdatedAt !== null ? { expectedUpdatedAt: task.scheduleUpdatedAt } : {}),
      });
      if (!result || result.code === 'schedule_conflict') {
        fail('Scheduled task changed before pause', 'BOTTASK_SCHEDULE_CONFLICT');
      }
      if (result.code) fail(`schedule.edit failed: ${result.code}`, 'BOTTASK_SCHEDULE_FAILED');
      const changed = task.state !== 'paused';
      const next = this.#draft();
      const stored = this.#findTask(next, id);
      stored.state = 'paused';
      stored.blockedReason = null;
      stored.updatedAt = this.#now();
      if (typeof result.updatedAt === 'string') stored.scheduleUpdatedAt = result.updatedAt;
      if (changed) await this.#commit(next);
      const visible = this.#publicTask(stored);
      if (changed) this.#notify('task_paused', { task: visible });
      return visible;
    });
  }

  async resumeTask(taskId) {
    const id = this.#validateTaskId(taskId);
    return this.#withState(async (state) => {
      const task = this.#findTask(state, id);
      if (!task) fail(`Task ${id} was not found`, 'BOTTASK_NOT_FOUND');
      this.#resolveBot(task.botId);
      if (task.state === 'active') return this.#publicTask(task);
      if (task.state !== 'paused' && task.state !== 'blocked') {
        fail(`Cannot resume a task in state ${task.state}`, 'BOTTASK_STATE_INVALID');
      }
      this.#assertWritable();
      const wasPaused = task.state === 'paused';
      const next = this.#draft();
      const stored = this.#findTask(next, id);
      if (wasPaused) {
        const update = this.#scheduleMethod('updateTask');
        const result = await update({
          id: task.scheduleId, action: 'update', patch: { active: true },
          ...(task.scheduleUpdatedAt !== null ? { expectedUpdatedAt: task.scheduleUpdatedAt } : {}),
        });
        if (!result || result.code === 'schedule_conflict') {
          fail('Scheduled task changed before resume', 'BOTTASK_SCHEDULE_CONFLICT');
        }
        if (result.code) fail(`schedule.edit failed: ${result.code}`, 'BOTTASK_SCHEDULE_FAILED');
        if (typeof result.updatedAt === 'string') stored.scheduleUpdatedAt = result.updatedAt;
      }
      stored.state = 'active';
      stored.blockedReason = null;
      stored.updatedAt = this.#now();
      await this.#commit(next);
      const visible = this.#publicTask(stored);
      this.#notify('task_resumed', { task: visible });
      return visible;
    });
  }

  async cancelTask(taskId) {
    const id = this.#validateTaskId(taskId);
    return this.#withState(async (state) => {
      const task = this.#findTask(state, id);
      if (!task) fail(`Task ${id} was not found`, 'BOTTASK_NOT_FOUND');
      this.#resolveBot(task.botId);
      if (task.state === 'cancelled') return this.#publicTask(task);
      if (task.state !== 'active' && task.state !== 'paused' && task.state !== 'blocked') {
        fail(`Cannot cancel a task in state ${task.state}`, 'BOTTASK_STATE_INVALID');
      }
      this.#assertWritable();
      const deleteSchedule = this.#scheduleMethod('deleteTask');
      const result = await deleteSchedule({
        id: task.scheduleId, action: 'delete',
        ...(task.scheduleUpdatedAt !== null ? { expectedUpdatedAt: task.scheduleUpdatedAt } : {}),
      });
      if (!result) fail('schedule.edit delete returned no outcome', 'BOTTASK_SCHEDULE_FAILED');
      if (result.code === 'schedule_conflict') fail('Scheduled task changed before cancel', 'BOTTASK_SCHEDULE_CONFLICT');
      if (result.code && result.code !== 'schedule_not_found') {
        fail(`schedule.edit delete failed: ${result.code}`, 'BOTTASK_SCHEDULE_FAILED');
      }
      const now = this.#now();
      const next = this.#draft();
      const stored = this.#findTask(next, id);
      stored.state = 'cancelled';
      stored.blockedReason = null;
      stored.cancelledAt = now;
      stored.updatedAt = now;
      for (const run of this.#activeRuns(next, id)) {
        run.status = 'cancelled';
        run.finalReason = 'task_cancelled';
        run.endedAt = now;
        run.updatedAt = now;
        run.deliverableStatus = 'not_deliverable';
      }
      await this.#commit(next);
      const visible = this.#publicTask(stored);
      this.#notify('task_cancelled', { task: visible });
      return visible;
    });
  }

  async runNow(taskId) {
    const id = this.#validateTaskId(taskId);
    return this.#withState(async (state) => {
      const task = this.#findTask(state, id);
      if (!task) fail(`Task ${id} was not found`, 'BOTTASK_NOT_FOUND');
      this.#resolveBot(task.botId);
      if (task.state !== 'active') {
        fail(`Cannot run a task in state ${task.state}`, 'BOTTASK_STATE_INVALID');
      }
      this.#assertWritable();
      const run = this.#scheduleMethod('runTask');
      const result = await run(task.scheduleId);
      if (!result || result.code === 'schedule_not_found') {
        fail('Scheduled task was not found in the host schedule', 'BOTTASK_SCHEDULE_FAILED');
      }
      if (result.code === 'schedule_execution_pending') {
        return { taskId: task.taskId, scheduleId: task.scheduleId, admitted: false, code: result.code };
      }
      if (result.code === 'schedule_conflict' || result.code) {
        fail(`schedule.run failed: ${result.code}`, 'BOTTASK_SCHEDULE_FAILED');
      }
      return { taskId: task.taskId, scheduleId: task.scheduleId, admitted: true };
    });
  }

  // ---------------------------------------------------------------------
  // Host observation: delivery receipts and run completion
  // ---------------------------------------------------------------------

  #quarantine(next, record) {
    const list = next.quarantine;
    if (list.length >= BOT_TASK_LIMITS.quarantine) list.shift();
    const entry = {
      quarantineId: this.#newId('quarantine'), receivedAt: this.#now(), ...record,
    };
    list.push(entry);
    return entry;
  }

  #validateReceipt(receipt) {
    if (!isPlainObject(receipt)) fail('delivery receipt must be an object');
    const messageId = requireIdentifier(receipt.messageId, 'receipt.messageId', BOT_TASK_LIMITS.messageId);
    const targetSessionId = requireIdentifier(receipt.targetSessionId, 'receipt.targetSessionId');
    if (!validDateString(receipt.scheduledAt)) fail('receipt.scheduledAt must be an ISO instant');
    if (!validDateString(receipt.deliveredAt)) fail('receipt.deliveredAt must be an ISO instant');
    return { messageId, targetSessionId,
      occurrenceAt: new Date(receipt.scheduledAt).toISOString(),
      deliveredAt: new Date(receipt.deliveredAt).toISOString() };
  }

  #runIdFor(taskId, messageId) {
    const digest = createHash('sha256').update(`${taskId}\u0000${messageId}`, 'utf8').digest('hex');
    return `run_${digest.slice(0, 32)}`;
  }

  async noteScheduleDelivery(receipt) {
    const normalized = this.#validateReceipt(receipt);
    return this.#withState(async (state) => {
      this.#assertWritable();
      const matching = this.#taskForSession(state, normalized.targetSessionId);
      if (matching.length === 0) {
        return { accepted: false, reason: 'unknown_session' };
      }
      if (matching.length !== 1) {
        const next = this.#draft();
        this.#quarantine(next, { kind: 'schedule_delivery', reason: 'ambiguous_session_owner',
          sessionId: normalized.targetSessionId, messageId: normalized.messageId });
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'ambiguous_session_owner' };
      }
      const task = matching[0];
      const existing = state.runs.find((run) => run.taskId === task.taskId
        && run.messageId === normalized.messageId);
      if (existing) {
        return { accepted: true, duplicate: true, run: this.#publicRun(state, existing) };
      }
      if (task.state !== 'active') {
        const next = this.#draft();
        this.#quarantine(next, { kind: 'schedule_delivery', reason: 'task_not_active',
          taskId: task.taskId, botId: task.botId, sessionId: task.sessionId,
          messageId: normalized.messageId, scheduledAt: normalized.occurrenceAt });
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'task_not_active' };
      }
      const active = this.#activeRuns(state, task.taskId);
      if (active.length === 1 && active[0].messageId === null) {
        // Hosts may observe a turn start before the schedule receipt is
        // recorded. Attach that receipt to the single synthetic run when it
        // arrives; otherwise a second active run is quarantined below.
        const next = this.#draft();
        const attached = this.#attachMessageIdToSyntheticRun(next, task, normalized.messageId,
          normalized.occurrenceAt, normalized.deliveredAt);
        if (attached) {
          await this.#commit(next);
          const visible = this.#publicRun(next, attached);
          this.#notify('run_delivery_attached', { run: visible });
          return { accepted: true, duplicate: false, syntheticStartReconciled: true, run: visible };
        }
      }
      if (active.length > 0) {
        const next = this.#draft();
        this.#quarantine(next, { kind: 'schedule_delivery', reason: 'delivery_while_run_active',
          taskId: task.taskId, botId: task.botId, sessionId: task.sessionId,
          messageId: normalized.messageId, activeRunId: active[0].runId });
        const stored = this.#findTask(next, task.taskId);
        stored.updatedAt = this.#now();
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'delivery_while_run_active' };
      }
      if (state.runs.length >= BOT_TASK_LIMITS.runs) fail('Run record limit reached', 'BOTTASK_LIMIT');
      const now = this.#now();
      const run = {
        runId: this.#runIdFor(task.taskId, normalized.messageId),
        taskId: task.taskId, botId: task.botId, occurrenceAt: normalized.occurrenceAt,
        deliveredAt: normalized.deliveredAt, messageId: normalized.messageId,
        startedAt: null, endedAt: null, status: 'pending', finalText: '', finalReason: null,
        artifacts: [], outboxIds: [], deliverableStatus: 'not_ready',
        createdAt: now, updatedAt: now,
      };
      if (this.#findRun(state, run.runId)) fail('Run identifier collision', 'BOTTASK_INTERNAL');
      const next = this.#draft();
      next.runs.push(run);
      await this.#commit(next);
      const visible = this.#publicRun(next, run);
      this.#notify('run_delivered', { run: visible });
      return { accepted: true, duplicate: false, run: visible };
    });
  }

  #normalizeEventArgs(first, second, allowed) {
    let info;
    let sessionRaw;
    if (isPlainObject(first)) {
      info = first;
      sessionRaw = first.sessionId;
    } else {
      sessionRaw = first;
      info = second;
    }
    assertAllowed(info, 'event info', ['sessionId', ...allowed]);
    if (info.sessionId !== undefined && first && typeof first === 'object'
        && info.sessionId !== sessionRaw) fail('Conflicting sessionId values');
    return { sessionId: requireIdentifier(sessionRaw, 'sessionId'), info };
  }

  async #markRunStarted(first, second) {
    const { sessionId, info } = this.#normalizeEventArgs(first, second, ['messageId']);
    if (info.messageId !== undefined) requireIdentifier(info.messageId, 'messageId', BOT_TASK_LIMITS.messageId);
    return this.#withState(async (state) => {
      this.#assertWritable();
      const matching = this.#taskForSession(state, sessionId);
      if (matching.length === 0) return { accepted: false, reason: 'unknown_session' };
      if (matching.length > 1) return { accepted: false, reason: 'ambiguous_session_owner' };
      const task = matching[0];
      const active = this.#activeRuns(state, task.taskId);
      if (active.length > 1) {
        const next = this.#draft();
        this.#quarantine(next, { kind: 'turn_started', reason: 'ambiguous_active_runs',
          taskId: task.taskId, sessionId });
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'ambiguous_active_runs' };
      }
      let run = active[0];
      const now = this.#now();
      if (run) {
        if (info.messageId !== undefined) {
          if (run.messageId === null) run.messageId = info.messageId;
          else if (run.messageId !== info.messageId) {
            const next = this.#draft();
            this.#quarantine(next, { kind: 'turn_started', reason: 'message_mismatch',
              taskId: task.taskId, runId: run.runId, messageId: info.messageId });
            await this.#commit(next);
            return { accepted: false, quarantined: true, reason: 'message_mismatch' };
          }
        }
        if (run.status === 'running') {
          return { accepted: true, duplicate: true, run: this.#publicRun(state, run) };
        }
        const next = this.#draft();
        const stored = this.#findRun(next, run.runId);
        stored.status = 'running';
        stored.startedAt = now;
        stored.updatedAt = now;
        await this.#commit(next);
        const visible = this.#publicRun(next, stored);
        this.#notify('run_started', { run: visible });
        return { accepted: true, duplicate: false, run: visible };
      }
      if (task.state !== 'active') {
        return { accepted: false, reason: 'task_not_active' };
      }
      if (info.messageId) {
        const existing = state.runs.find((candidate) => candidate.taskId === task.taskId
          && candidate.messageId === info.messageId);
        if (existing) return { accepted: true, duplicate: true, run: this.#publicRun(state, existing) };
      }
      if (state.runs.length >= BOT_TASK_LIMITS.runs) fail('Run record limit reached', 'BOTTASK_LIMIT');
      const runId = info.messageId ? this.#runIdFor(task.taskId, info.messageId) : this.#newId('run');
      if (this.#findRun(state, runId)) fail('Run identifier collision', 'BOTTASK_INTERNAL');
      run = {
        runId, taskId: task.taskId, botId: task.botId, occurrenceAt: now, deliveredAt: null,
        messageId: info.messageId ?? null, startedAt: now, endedAt: null, status: 'running',
        finalText: '', finalReason: null, artifacts: [], outboxIds: [],
        deliverableStatus: 'not_ready', createdAt: now, updatedAt: now,
      };
      const next = this.#draft();
      next.runs.push(run);
      await this.#commit(next);
      const visible = this.#publicRun(next, run);
      this.#notify('run_started', { run: visible });
      return { accepted: true, duplicate: false, run: visible };
    });
  }

  /** Accepts either a completed synthesis result or an earlier synthetic start. */
  #attachMessageIdToSyntheticRun(next, task, messageId, occurrenceAt, deliveredAt) {
    const candidates = this.#activeRuns(next, task.taskId).filter((run) => run.messageId === null);
    if (candidates.length !== 1) return null;
    if (next.runs.some((run) => run.taskId === task.taskId && run.messageId === messageId)) return null;
    const run = candidates[0];
    run.messageId = messageId;
    if (occurrenceAt) run.occurrenceAt = occurrenceAt;
    if (deliveredAt) run.deliveredAt = deliveredAt;
    run.updatedAt = this.#now();
    return run;
  }

  async #markRunCompleted(first, second) {
    const { sessionId, info } = this.#normalizeEventArgs(first, second,
      ['runId', 'messageId', 'finalText', 'finalReason', 'reason', 'interrupted']);
    const finalText = info.finalText === undefined ? ''
      : requireString(info.finalText, 'finalText', { max: BOT_TASK_LIMITS.finalText, allowEmpty: true });
    const rawReason = info.finalReason ?? info.reason ?? 'completed';
    const reason = requireString(rawReason, 'finalReason', { max: BOT_TASK_LIMITS.finalReason, trim: true });
    const interrupted = info.interrupted === true || ['interrupted', 'cancelled', 'canceled', 'aborted']
      .includes(reason.toLowerCase());
    const failedReason = ['error', 'failed', 'failure'].includes(reason.toLowerCase());
    if (info.runId !== undefined) requireIdentifier(info.runId, 'runId');
    if (info.messageId !== undefined) requireIdentifier(info.messageId, 'messageId', BOT_TASK_LIMITS.messageId);
    return this.#withState(async (state) => {
      this.#assertWritable();
      const matching = this.#taskForSession(state, sessionId);
      if (matching.length === 0) return { accepted: false, reason: 'unknown_session' };
      if (matching.length > 1) {
        return { accepted: false, reason: 'ambiguous_session_owner' };
      }
      const task = matching[0];
      let active = this.#activeRuns(state, task.taskId);
      if (info.runId !== undefined) {
        active = active.filter((run) => run.runId === info.runId);
        if (active.length === 0) {
          const known = this.#findRun(state, info.runId);
          if (known && known.taskId === task.taskId) {
            return { accepted: true, duplicate: true, ignored: true, run: this.#publicRun(state, known) };
          }
        }
      }
      if (info.messageId !== undefined) {
        active = active.filter((run) => run.messageId === null || run.messageId === info.messageId);
        if (active.length === 0) {
          const known = state.runs.find((run) => run.taskId === task.taskId
            && run.messageId === info.messageId);
          if (known) {
            return { accepted: true, duplicate: true, ignored: true, run: this.#publicRun(state, known) };
          }
        }
      }
      if (active.length > 1) {
        const next = this.#draft();
        this.#quarantine(next, { kind: 'turn_completed', reason: 'ambiguous_active_runs',
          taskId: task.taskId, sessionId });
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'ambiguous_active_runs' };
      }
      if (active.length === 0) {
        const taskRuns = state.runs.filter((run) => run.taskId === task.taskId);
        const latest = taskRuns.length > 0 ? taskRuns[taskRuns.length - 1] : null;
        if (latest) {
          return { accepted: true, duplicate: true, ignored: true, run: this.#publicRun(state, latest) };
        }
        const next = this.#draft();
        this.#quarantine(next, { kind: 'turn_completed', reason: 'no_run_for_completion',
          taskId: task.taskId, sessionId });
        await this.#commit(next);
        return { accepted: false, quarantined: true, reason: 'no_run_for_completion' };
      }
      const run = active[0];
      const now = this.#now();
      const next = this.#draft();
      const stored = this.#findRun(next, run.runId);
      stored.finalText = finalText;
      stored.finalReason = reason;
      stored.startedAt = stored.startedAt ?? now;
      stored.endedAt = now;
      stored.updatedAt = now;
      let status;
      if (interrupted) status = 'interrupted';
      else if (failedReason) status = 'failed';
      else status = 'completed';
      stored.status = status;
      if (status === 'completed') {
        const parts = [];
        if (finalText.trim().length > 0) {
          parts.push(this.#textPart(next, stored, finalText, now));
        }
        for (const artifact of stored.artifacts) {
          parts.push(this.#artifactPart(next, stored, artifact, now));
        }
        if (next.outbox.length > BOT_TASK_LIMITS.outbox) {
          fail('Outbox record limit reached', 'BOTTASK_LIMIT');
        }
        stored.outboxIds = parts.map((part) => part.outboxId);
        stored.deliverableStatus = parts.length > 0 ? 'queued' : 'no_content';
      } else {
        stored.outboxIds = [];
        stored.deliverableStatus = 'not_deliverable';
      }
      await this.#commit(next);
      const visible = this.#publicRun(next, stored);
      this.#notify('run_completed', { run: visible, status });
      return { accepted: true, duplicate: false, run: visible };
    });
  }

  #textPart(next, run, finalText, now) {
    if (next.outbox.length >= BOT_TASK_LIMITS.outbox) fail('Outbox record limit reached', 'BOTTASK_LIMIT');
    const part = {
      outboxId: this.#newId('out'), taskId: run.taskId, runId: run.runId, botId: run.botId,
      kind: 'text', idempotencyKey: `${run.runId}:text`, status: 'pending', attempts: 0,
      receipt: null, lastError: null, text: finalText, createdAt: now, updatedAt: now,
      sentAt: null, lastAttemptAt: null,
    };
    next.outbox.push(part);
    return part;
  }

  #artifactPart(next, run, artifact, now) {
    if (next.outbox.length >= BOT_TASK_LIMITS.outbox) fail('Outbox record limit reached', 'BOTTASK_LIMIT');
    const part = {
      outboxId: this.#newId('out'), taskId: run.taskId, runId: run.runId, botId: run.botId,
      kind: 'artifact', idempotencyKey: `${run.runId}:artifact:${artifact.artifactId}`,
      status: 'pending', attempts: 0, receipt: null, lastError: null,
      artifactId: artifact.artifactId, title: artifact.title, mediaType: artifact.mediaType,
      name: artifact.name, size: artifact.size, sha256: artifact.sha256,
      snapshotPath: artifact.snapshotPath, createdAt: now, updatedAt: now,
      sentAt: null, lastAttemptAt: null,
    };
    next.outbox.push(part);
    return part;
  }

  async noteTurnStarted(first, second = {}) { return this.#markRunStarted(first, second); }
  async noteRunStarted(first, second = {}) { return this.#markRunStarted(first, second); }
  async noteTurnCompleted(first, second = {}) { return this.#markRunCompleted(first, second); }
  async noteRunCompleted(first, second = {}) { return this.#markRunCompleted(first, second); }

  /**
   * Optional convenience for a host watcher. Raw DSH agent events do not
   * carry the final answer, so the host must normalise the final text/reason
   * into one of the `bot-task/run-*`, `turn.started` or `turn.completed` forms.
   */
  async handleAgentEvent(event) {
    if (!isPlainObject(event) || typeof event.type !== 'string') return { accepted: false, reason: 'invalid_event' };
    if (START_EVENT_TYPES.has(event.type)) {
      const sessionId = event.sessionId ?? event.agent?.session?.id ?? event.agent?.id;
      return this.noteTurnStarted(sessionId, event.messageId === undefined ? {} : { messageId: event.messageId });
    }
    if (COMPLETE_EVENT_TYPES.has(event.type)) {
      const sessionId = event.sessionId ?? event.agent?.session?.id ?? event.agent?.id;
      const reason = event.finalReason ?? event.reason ?? (event.interrupted ? 'interrupted' : 'completed');
      const info = { finalText: event.finalText ?? event.text ?? '', finalReason: reason };
      if (event.interrupted !== undefined) info.interrupted = event.interrupted === true;
      if (event.runId !== undefined) info.runId = event.runId;
      return this.noteTurnCompleted(sessionId, info);
    }
    return { accepted: false, reason: 'unsupported_event' };
  }

  // ---------------------------------------------------------------------
  // Artifact staging: lexical containment, no symlinks, size limits, immutable copy
  // ---------------------------------------------------------------------

  #runDirectory(runId) {
    return join(this.artifactsRoot, runId);
  }

  #workDirectory(runId) {
    return join(this.#runDirectory(runId), 'work');
  }

  #publishedDirectory(runId) {
    return join(this.#runDirectory(runId), 'published');
  }

  async #ensurePlainDirectory(path, label) {
    try {
      await mkdir(path, { recursive: true, mode: 0o700 });
    } catch (error) {
      fail(`Cannot create ${label}: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
    }
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      fail(`Cannot inspect ${label}: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail(`${label} is not a plain directory`, 'BOTTASK_ARTIFACT_REJECTED');
    }
  }

  #assertActiveRunForArtifact(run) {
    if (run.status !== 'pending' && run.status !== 'running') {
      fail('Artifacts are frozen after the run has completed', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'run_frozen', status: run.status });
    }
  }

  async prepareArtifactDirectory(runId) {
    const id = requireIdentifier(runId, 'runId');
    return this.#withState(async (state) => {
      this.#assertWritable();
      const run = this.#findRun(state, id);
      if (!run) fail(`Run ${id} was not found`, 'BOTTASK_RUN_NOT_FOUND');
      this.#assertActiveRunForArtifact(run);
      await this.#ensurePlainDirectory(this.artifactsRoot, 'artifact root');
      await this.#ensurePlainDirectory(this.#runDirectory(run.runId), 'run artifact directory');
      const work = this.#workDirectory(run.runId);
      await this.#ensurePlainDirectory(work, 'run work directory');
      return work;
    });
  }

  #validateRelativeArtifactPath(relativePath) {
    requireString(relativePath, 'relativePath', { max: BOT_TASK_LIMITS.relativePath });
    if (relativePath.includes('\u0000')) fail('relativePath cannot contain NUL');
    if (isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)
        || relativePath.startsWith('/') || relativePath.startsWith('\\')) {
      fail('relativePath must be relative to the run artifact directory', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'absolute_path' });
    }
    const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.length === 0 || segments.some((segment) => segment === '..'
        || segment === '.' || segment.includes(':') || CONTROL_CHARS.test(segment))) {
      fail('relativePath escapes or is not a normal file path inside the run directory',
        'BOTTASK_ARTIFACT_REJECTED', { reason: 'path_traversal' });
    }
    return segments;
  }

  #assertNoSymlinkComponents(work, segments) {
    let current = work;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      let info;
      try {
        info = lstatSync(current);
      } catch (error) {
        fail(`Artifact path is unavailable: ${error?.code ?? error?.message ?? error}`,
          'BOTTASK_ARTIFACT_REJECTED', { reason: 'not_found' });
      }
      if (info.isSymbolicLink()) {
        fail('Artifact paths cannot traverse symbolic links', 'BOTTASK_ARTIFACT_REJECTED',
          { reason: 'symlink' });
      }
      if (index < segments.length - 1) {
        if (!info.isDirectory()) fail('Artifact parent is not a directory', 'BOTTASK_ARTIFACT_REJECTED',
          { reason: 'not_directory' });
      } else if (!info.isFile()) {
        fail('Artifact must be a regular file', 'BOTTASK_ARTIFACT_REJECTED', { reason: 'not_regular_file' });
      }
    }
    return current;
  }

  async #stageArtifact(run, input) {
    const work = this.#workDirectory(run.runId);
    const segments = this.#validateRelativeArtifactPath(input.relativePath);
    const title = requireString(input.title, 'title', { max: BOT_TASK_LIMITS.artifactTitle, trim: true });
    if (CONTROL_CHARS.test(title)) fail('title cannot contain control characters');
    const mediaType = requireString(input.mediaType ?? 'application/octet-stream', 'mediaType',
      { max: BOT_TASK_LIMITS.mediaType, trim: true });
    if (CONTROL_CHARS.test(mediaType)) fail('mediaType cannot contain control characters');
    await this.#ensurePlainDirectory(this.artifactsRoot, 'artifact root');
    await this.#ensurePlainDirectory(this.#runDirectory(run.runId), 'run artifact directory');
    await this.#ensurePlainDirectory(work, 'run work directory');
    const expectedWork = resolve(work);
    let realWork;
    try { realWork = realpathSync.native(work); } catch (error) {
      fail(`Cannot resolve artifact directory: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
    }
    if (realWork !== expectedWork) {
      fail('Run artifact directory was replaced outside its expected location', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'directory_escape' });
    }
    const source = this.#assertNoSymlinkComponents(work, segments);
    const resolvedSource = resolve(source);
    if (!isInside(work, resolvedSource) || resolvedSource === work) {
      fail('Artifact path resolves outside the run directory', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'path_escape' });
    }
    let realSource;
    try { realSource = realpathSync.native(source); } catch (error) {
      fail(`Cannot resolve artifact file: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
    }
    if (!isInside(realWork, realSource) || realSource === realWork) {
      fail('Artifact file resolves outside the run directory', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'symlink_escape' });
    }
    let before;
    try { before = lstatSync(resolvedSource); } catch (error) {
      fail(`Cannot stat artifact: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
    }
    if (!before.isFile() || before.isSymbolicLink()) {
      fail('Artifact must be a regular file', 'BOTTASK_ARTIFACT_REJECTED', { reason: 'not_regular_file' });
    }
    if (before.size > this.artifactMaxBytes) {
      fail(`Artifact exceeds the ${this.artifactMaxBytes}-byte per-file limit`, 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'artifact_too_large' });
    }
    const existingBytes = run.artifacts.reduce((total, artifact) => total + artifact.size, 0);
    if (existingBytes + before.size > this.totalArtifactMaxBytes) {
      fail(`Run artifacts would exceed the ${this.totalArtifactMaxBytes}-byte total limit`,
        'BOTTASK_ARTIFACT_REJECTED', { reason: 'total_too_large' });
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
    let sourceFd;
    let snapshotFd;
    let snapshotPath;
    try {
      try {
        sourceFd = openSync(resolvedSource, flags);
      } catch (error) {
        fail(`Cannot open artifact: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
      }
      const opened = fstatSync(sourceFd);
      if (!opened.isFile() || opened.size !== before.size
          || (before.ino !== undefined && opened.ino !== before.ino)) {
        fail('Artifact changed while it was being opened', 'BOTTASK_ARTIFACT_REJECTED', { reason: 'file_changed' });
      }
      await this.#ensurePlainDirectory(this.#publishedDirectory(run.runId), 'published artifact directory');
      const extension = extname(segments[segments.length - 1]).toLowerCase();
      const safeExtension = /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '';
      const snapshotName = `artifact-${randomUUID()}${safeExtension}`;
      snapshotPath = join(this.#publishedDirectory(run.runId), snapshotName);
      try {
        snapshotFd = openSync(snapshotPath, 'wx', 0o600);
      } catch (error) {
        fail(`Cannot create immutable artifact snapshot: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
      }
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let remaining = opened.size;
      let position = 0;
      while (remaining > 0) {
        const wanted = Math.min(buffer.length, remaining);
        const read = readSync(sourceFd, buffer, 0, wanted, position);
        if (read <= 0) fail('Artifact became shorter during copy', 'BOTTASK_ARTIFACT_REJECTED', { reason: 'file_changed' });
        hash.update(buffer.subarray(0, read));
        let written = 0;
        while (written < read) written += writeSync(snapshotFd, buffer, written, read - written);
        position += read;
        remaining -= read;
      }
      if (fstatSync(sourceFd).size !== opened.size) {
        fail('Artifact changed during copy', 'BOTTASK_ARTIFACT_REJECTED', { reason: 'file_changed' });
      }
      fsyncSync(snapshotFd);
      closeSync(snapshotFd);
      snapshotFd = undefined;
      chmodSync(snapshotPath, 0o444);
      const sha256 = hash.digest('hex');
      return {
        artifactId: this.#newId('artifact'), title, mediaType,
        name: basename(segments[segments.length - 1]), size: opened.size, sha256,
        publishedAt: this.#now(), snapshotPath,
      };
    } catch (error) {
      if (snapshotFd !== undefined) { try { closeSync(snapshotFd); } catch { /* closed */ } }
      if (snapshotPath) { try { unlinkSync(snapshotPath); } catch { /* not created */ } }
      throw error;
    } finally {
      if (sourceFd !== undefined) { try { closeSync(sourceFd); } catch { /* closed */ } }
    }
  }

  async publishArtifact(input) {
    assertAllowed(input, 'publishArtifact input', ['sessionId', 'relativePath', 'sourcePath', 'title', 'mediaType']);
    const sessionId = requireIdentifier(input.sessionId, 'sessionId');
    const hasRelativePath = input.relativePath !== undefined;
    const hasSourcePath = input.sourcePath !== undefined;
    if (hasRelativePath === hasSourcePath) {
      fail('publishArtifact requires exactly one of relativePath or sourcePath', 'BOTTASK_INPUT_INVALID');
    }
    let relativePath = hasRelativePath
      ? requireString(input.relativePath, 'relativePath', { max: BOT_TASK_LIMITS.relativePath })
      : null;
    return this.#withState(async (state) => {
      this.#assertWritable();
      const matching = this.#taskForSession(state, sessionId);
      if (matching.length !== 1) fail('publishArtifact requires one task bound to this session', 'BOTTASK_ARTIFACT_REJECTED');
      const task = matching[0];
      const active = this.#activeRuns(state, task.taskId);
      if (active.length !== 1) fail('publishArtifact requires exactly one active run', 'BOTTASK_NO_ACTIVE_RUN');
      const run = active[0];
      this.#assertActiveRunForArtifact(run);
      let imported = null;
      let artifact;
      try {
        if (hasSourcePath) {
          imported = await this.#importArtifactSource(run, input.sourcePath);
          relativePath = imported;
        }
        artifact = await this.#stageArtifact(run, {
          relativePath, title: input.title, mediaType: input.mediaType,
        });
      } catch (error) {
        if (imported !== null) {
          try { unlinkSync(join(this.#workDirectory(run.runId), imported)); } catch { /* best effort */ }
        }
        throw error;
      }
      const next = this.#draft();
      const stored = this.#findRun(next, run.runId);
      // The run could have been cancelled only through this serialised queue;
      // it was still active immediately before staging.
      this.#assertActiveRunForArtifact(stored);
      stored.artifacts.push(artifact);
      stored.updatedAt = this.#now();
      try {
        await this.#commit(next);
      } catch (error) {
        try { unlinkSync(artifact.snapshotPath); } catch { /* best-effort orphan cleanup */ }
        throw error;
      }
      const visible = this.#publicArtifact(artifact);
      this.#notify('artifact_published', { taskId: task.taskId, runId: run.runId, artifact: visible });
      return visible;
    });
  }

  /**
   * Import a regular local file generated by the current run into its private
   * work directory. The model-facing `bot_task_publish` tool receives an
   * absolute tool-produced path, while the immutable snapshot pipeline only
   * reads relative paths inside the run directory. Keep the security boundary
   * on this side: reject symlink components, directories, special files and
   * oversized inputs before making the contained copy.
   */
  async #importArtifactSource(run, sourcePath) {
    if (typeof sourcePath !== 'string' || sourcePath.length === 0
        || sourcePath.length > 4096 || sourcePath.includes('\u0000')) {
      fail('sourcePath must be a non-empty absolute local file path no longer than 4096 characters',
        'BOTTASK_INPUT_INVALID');
    }
    if (!isAbsolute(sourcePath) || !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(sourcePath)) {
      fail('sourcePath must be an absolute local file path', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'absolute_path' });
    }
    const absolute = resolve(sourcePath);
    const root = parsePath(absolute).root;
    const segments = absolute.slice(root.length).split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..'
        || segment.includes(':') || CONTROL_CHARS.test(segment))) {
      fail('sourcePath is not a normal local file path', 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'path_traversal' });
    }
    let current = root;
    let info;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]);
      try {
        info = lstatSync(current);
      } catch (error) {
        fail(`Artifact source is unavailable: ${error?.code ?? error?.message ?? error}`,
          'BOTTASK_ARTIFACT_REJECTED', { reason: 'not_found' });
      }
      if (info.isSymbolicLink()) {
        fail('Artifact sources cannot traverse symbolic links or junctions',
          'BOTTASK_ARTIFACT_REJECTED', { reason: 'symlink' });
      }
      if (index < segments.length - 1) {
        if (!info.isDirectory()) fail('Artifact source parent is not a directory',
          'BOTTASK_ARTIFACT_REJECTED', { reason: 'not_directory' });
      } else if (!info.isFile()) {
        fail('Artifact source must be a regular file', 'BOTTASK_ARTIFACT_REJECTED',
          { reason: 'not_regular_file' });
      }
    }
    if (info.size > this.artifactMaxBytes) {
      fail(`Artifact exceeds the ${this.artifactMaxBytes}-byte per-file limit`, 'BOTTASK_ARTIFACT_REJECTED',
        { reason: 'artifact_too_large' });
    }
    const work = this.#workDirectory(run.runId);
    await this.#ensurePlainDirectory(this.artifactsRoot, 'artifact root');
    await this.#ensurePlainDirectory(this.#runDirectory(run.runId), 'run artifact directory');
    await this.#ensurePlainDirectory(work, 'run work directory');
    let name = basename(absolute);
    if (!name || name === '.' || name === '..' || name.length > 200 || CONTROL_CHARS.test(name)) {
      const extension = extname(absolute);
      name = `artifact${extension && extension.length <= 32 && !CONTROL_CHARS.test(extension) ? extension : ''}`;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        copyFileSync(absolute, join(work, name), fsConstants.COPYFILE_EXCL);
        return name;
      } catch (error) {
        if (error?.code === 'EEXIST' && attempt === 0) {
          const extension = extname(name);
          name = `imported-${randomUUID()}${extension && extension.length <= 32 ? extension : ''}`;
          continue;
        }
        fail(`Cannot import artifact source: ${error?.message ?? error}`, 'BOTTASK_ARTIFACT_REJECTED');
      }
    }
    fail('Cannot allocate a private artifact import name', 'BOTTASK_ARTIFACT_REJECTED');
  }

  // ---------------------------------------------------------------------
  // Observation/reconciliation and outbox
  // ---------------------------------------------------------------------

  async reconcile() {
    return this.#withState(async (state) => {
      this.#assertWritable();
      const next = this.#draft();
      const now = this.#now();
      let sending = 0;
      let runs = 0;
      for (const part of next.outbox) {
        if (part.status === 'sending') {
          part.status = 'uncertain';
          part.lastError = 'interrupted_while_sending';
          part.updatedAt = now;
          sending += 1;
        }
      }
      if (this.reconcileRunPolicy !== 'leave') {
        for (const run of next.runs) {
          if (run.status !== 'pending' && run.status !== 'running') continue;
          run.status = this.reconcileRunPolicy;
          run.endedAt = now;
          run.finalReason = this.reconcileRunPolicy === 'interrupted'
            ? 'host_restarted' : 'host_restarted_unverified';
          run.deliverableStatus = 'not_deliverable';
          run.updatedAt = now;
          runs += 1;
        }
      }
      if (sending > 0 || runs > 0) await this.#commit(next);
      return { sendingMarkedUncertain: sending, runsReconciled: runs,
        runStatus: this.reconcileRunPolicy === 'leave' ? null : this.reconcileRunPolicy };
    });
  }

  #validateOutboxFilter(filter) {
    assertAllowed(filter, 'outbox filter', ['taskId', 'runId', 'botId', 'status']);
    if (filter.taskId !== undefined) this.#validateTaskId(filter.taskId);
    if (filter.runId !== undefined) requireIdentifier(filter.runId, 'runId');
    if (filter.botId !== undefined) assertBotId(filter.botId);
    if (filter.status !== undefined && !OUTBOX_STATUSES.includes(filter.status)) fail('Invalid outbox status filter');
    return filter;
  }

  async listOutbox(filter = {}) {
    const normalized = this.#validateOutboxFilter(filter);
    return this.#withState((state) => state.outbox
      .filter((part) => (normalized.taskId === undefined || part.taskId === normalized.taskId)
        && (normalized.runId === undefined || part.runId === normalized.runId)
        && (normalized.botId === undefined || part.botId === normalized.botId)
        && (normalized.status === undefined || part.status === normalized.status))
      .map((part) => this.#publicOutbox(part)));
  }

  async getOutboxPart(outboxId) {
    const id = requireIdentifier(outboxId, 'outboxId');
    return this.#withState((state) => {
      const part = this.#findOutbox(state, id);
      return part ? this.#publicOutbox(part) : null;
    });
  }

  async listQuarantine(filter = {}) {
    assertAllowed(filter, 'quarantine filter', ['taskId', 'botId', 'reason']);
    if (filter.taskId !== undefined) this.#validateTaskId(filter.taskId);
    if (filter.botId !== undefined) assertBotId(filter.botId);
    if (filter.reason !== undefined) requireString(filter.reason, 'reason', { max: 120 });
    return this.#withState((state) => state.quarantine
      .filter((entry) => (filter.taskId === undefined || entry.taskId === filter.taskId)
        && (filter.botId === undefined || entry.botId === filter.botId)
        && (filter.reason === undefined || entry.reason === filter.reason))
      .map((entry) => clone(entry)));
  }

  #normalizeReceiptForStorage(value) {
    if (value === null || value === undefined) return { ok: false };
    if (!isJsonValue(value)) return { ok: false };
    let encoded;
    try { encoded = JSON.stringify(value); } catch { return { ok: false }; }
    if (Buffer.byteLength(encoded, 'utf8') > BOT_TASK_LIMITS.receiptJsonBytes) return { ok: false };
    return { ok: true, receipt: JSON.parse(encoded) };
  }

  #interpretDeliveryResult(result) {
    if (isPlainObject(result) && result.ok === false) return this.#deliveryFailure(result);
    let receipt = result;
    if (isPlainObject(result) && result.ok === true && Object.hasOwn(result, 'receipt')) receipt = result.receipt;
    if (receipt === null || receipt === undefined) {
      return { status: 'uncertain', lastError: 'delivery adapter returned no receipt' };
    }
    const stored = this.#normalizeReceiptForStorage(receipt);
    if (!stored.ok) return { status: 'uncertain', lastError: 'delivery adapter returned an invalid receipt' };
    return { status: 'sent', receipt: stored.receipt };
  }

  #deliveryFailure(error) {
    return isSafeRejection(error)
      ? { status: 'failed-safe', lastError: describeFailure(error) }
      : { status: 'uncertain', lastError: describeFailure(error) };
  }

  async #blockTask(taskId, reason) {
    const next = this.#draft();
    const task = this.#findTask(next, taskId);
    if (!task || task.state !== 'active') return false;
    task.state = 'blocked';
    task.blockedReason = reason;
    task.updatedAt = this.#now();
    await this.#commit(next);
    this.#notify('task_blocked', { task: this.#publicTask(task), reason });
    return true;
  }

  #resolveDefaultTargetResult(bot, task, value) {
    let targetId;
    if (typeof value === 'string') targetId = value;
    else if (isPlainObject(value)) {
      if (value.botId !== undefined && value.botId !== task.botId) {
        return { blocked: 'default_target_bot_mismatch' };
      }
      if (value.bot && typeof value.bot === 'object' && value.bot.id !== undefined
          && value.bot.id !== task.botId) {
        return { blocked: 'default_target_bot_mismatch' };
      }
      targetId = value.targetId;
    }
    if (typeof targetId !== 'string' || !TARGET_ID_PATTERN.test(targetId)) {
      return { blocked: 'default_target_unavailable' };
    }
    return { targetId };
  }

  /**
   * Send pending parts for active tasks in insertion order (text before that
   * run's artifacts). Paused, blocked and cancelled tasks are skipped; their
   * pending parts remain as an audit trail. A missing/mismatched default
   * target blocks only that task and sends none of its remaining parts.
   */
  async pumpOutbox(options = {}) {
    assertAllowed(options, 'pumpOutbox options', ['taskId', 'botId', 'limit']);
    if (options.taskId !== undefined) this.#validateTaskId(options.taskId);
    if (options.botId !== undefined) assertBotId(options.botId);
    const limit = options.limit ?? BOT_TASK_LIMITS.outbox;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOT_TASK_LIMITS.outbox) {
      fail('pumpOutbox limit must be a positive safe integer up to the outbox limit');
    }
    return this.#withState(async () => {
      this.#assertWritable();
      const summary = { attempted: 0, sent: 0, failedSafe: 0, uncertain: 0, blocked: 0, skipped: 0 };
      for (let index = 0; index < this.#state.outbox.length && summary.attempted < limit; index += 1) {
        const snapshot = this.#state.outbox[index];
        if (!snapshot) continue;
        if (options.taskId !== undefined && snapshot.taskId !== options.taskId) continue;
        if (options.botId !== undefined && snapshot.botId !== options.botId) continue;
        if (snapshot.status !== 'pending') { summary.skipped += 1; continue; }
        const task = this.#findTask(this.#state, snapshot.taskId);
        if (!task || task.state !== 'active') { summary.skipped += 1; continue; }
        let bot;
        try {
          bot = this.#resolveBot(task.botId);
        } catch (error) {
          if (error instanceof BotTaskError && (error.code === 'BOTTASK_BOT_ARCHIVED'
              || error.code === 'BOTTASK_BOT_NOT_FOUND')) {
            const reason = error.code === 'BOTTASK_BOT_ARCHIVED' ? 'bot_archived' : 'bot_missing';
            if (await this.#blockTask(task.taskId, reason)) summary.blocked += 1;
            continue;
          }
          throw error;
        }
        if (typeof bot.imBotId !== 'string' || bot.imBotId.trim().length === 0) {
          if (await this.#blockTask(task.taskId, 'bot_identity_missing')) summary.blocked += 1;
          continue;
        }
        let targetId;
        if (task.deliveryPolicy.mode === 'default') {
          const resolve = this.delivery?.resolveDefaultTarget;
          if (typeof resolve !== 'function') fail('delivery.resolveDefaultTarget is required', 'BOTTASK_ADAPTER_MISSING');
          let resolution;
          try { resolution = await resolve.call(this.delivery, bot); } catch {
            resolution = undefined;
          }
          const resolved = this.#resolveDefaultTargetResult(bot, task, resolution);
          if (resolved.blocked) {
            if (await this.#blockTask(task.taskId, resolved.blocked)) summary.blocked += 1;
            continue;
          }
          targetId = resolved.targetId;
        } else {
          targetId = task.deliveryPolicy.targetId;
        }
        const fresh = this.#findOutbox(this.#state, snapshot.outboxId);
        const freshTask = this.#findTask(this.#state, fresh.taskId);
        if (!fresh || fresh.status !== 'pending' || !freshTask || freshTask.state !== 'active') {
          summary.skipped += 1;
          continue;
        }
        const sender = fresh.kind === 'text' ? this.delivery?.sendText : this.delivery?.sendArtifact;
        if (typeof sender !== 'function') fail(`delivery.send${fresh.kind === 'text' ? 'Text' : 'Artifact'} is required`,
          'BOTTASK_ADAPTER_MISSING');
        if (fresh.kind === 'artifact') {
          let snapshotOk = false;
          try { snapshotOk = statSync(fresh.snapshotPath).isFile(); } catch { snapshotOk = false; }
          if (!snapshotOk) {
            const next = this.#draft();
            const storedPart = this.#findOutbox(next, fresh.outboxId);
            storedPart.status = 'failed-safe';
            storedPart.lastError = 'artifact_snapshot_missing';
            storedPart.updatedAt = this.#now();
            await this.#commit(next);
            summary.failedSafe += 1;
            continue;
          }
        }
        const now = this.#now();
        const sendingDraft = this.#draft();
        const sendingPart = this.#findOutbox(sendingDraft, fresh.outboxId);
        sendingPart.status = 'sending';
        sendingPart.attempts += 1;
        sendingPart.lastError = null;
        sendingPart.updatedAt = now;
        sendingPart.lastAttemptAt = now;
        // Durable before the external call: a crash after this point can only
        // result in reconcile() marking the part uncertain, never a resend.
        await this.#commit(sendingDraft);
        summary.attempted += 1;
        const baseArgs = {
          bot, botId: freshTask.botId, imBotId: bot.imBotId, targetId,
          idempotencyKey: fresh.idempotencyKey,
        };
        let outcome;
        try {
          const result = fresh.kind === 'text'
            ? await sender.call(this.delivery, { ...baseArgs, text: fresh.text })
            : await sender.call(this.delivery, { ...baseArgs, title: fresh.title, mediaType: fresh.mediaType,
              name: fresh.name, size: fresh.size, sha256: fresh.sha256,
              snapshotPath: fresh.snapshotPath, artifactId: fresh.artifactId,
              runId: fresh.runId, taskId: fresh.taskId });
          outcome = this.#interpretDeliveryResult(result);
        } catch (error) {
          outcome = this.#deliveryFailure(error);
        }
        const after = this.#draft();
        const storedPart = this.#findOutbox(after, fresh.outboxId);
        storedPart.status = outcome.status;
        storedPart.updatedAt = this.#now();
        if (outcome.status === 'sent') {
          storedPart.receipt = outcome.receipt;
          storedPart.sentAt = storedPart.updatedAt;
          storedPart.lastError = null;
          summary.sent += 1;
        } else {
          storedPart.lastError = outcome.lastError;
          if (outcome.status === 'failed-safe') summary.failedSafe += 1;
          else summary.uncertain += 1;
        }
        await this.#commit(after);
      }
      return summary;
    });
  }

  /**
   * Explicit operator reconciliation for a part whose outcome is known
   * outside the transport (for example, a Feishu message id was located).
   * Automatic workers never make this transition.
   */
  async markDelivery(outboxId, input) {
    const id = requireIdentifier(outboxId, 'outboxId');
    assertAllowed(input, 'markDelivery input', ['status', 'receipt', 'note', 'lastError']);
    if (!['sent', 'failed-safe', 'uncertain'].includes(input.status)) {
      fail('markDelivery status must be sent, failed-safe or uncertain');
    }
    return this.#withState(async (state) => {
      this.#assertWritable();
      const part = this.#findOutbox(state, id);
      if (!part) fail(`Outbox part ${id} was not found`, 'BOTTASK_NOT_FOUND');
      if (part.status === 'pending') fail('A pending part has not been attempted', 'BOTTASK_OUTBOX_STATE');
      if (part.status === 'sending') {
        fail('A sending part must first be reconciled after restart', 'BOTTASK_OUTBOX_STATE');
      }
      if (part.status === input.status) {
        if (input.status === 'sent' && input.receipt !== undefined) {
          const candidate = this.#normalizeReceiptForStorage(input.receipt);
          if (candidate.ok && !isDeepStrictEqual(candidate.receipt, part.receipt)) {
            fail('A sent part already has a different receipt', 'BOTTASK_OUTBOX_STATE');
          }
        }
        return this.#publicOutbox(part);
      }
      if (part.status === 'sent') {
        fail('A sent part cannot be changed to another state', 'BOTTASK_OUTBOX_STATE');
      }
      if (input.status === 'sent') {
        const candidate = this.#normalizeReceiptForStorage(input.receipt ?? part.receipt);
        if (!candidate.ok) fail('Marking a part sent requires a valid receipt', 'BOTTASK_INPUT_INVALID');
        const next = this.#draft();
        const stored = this.#findOutbox(next, id);
        stored.status = 'sent';
        stored.receipt = candidate.receipt;
        stored.sentAt = this.#now();
        stored.lastError = null;
        stored.updatedAt = stored.sentAt;
        await this.#commit(next);
        this.#notify('delivery_marked', { part: this.#publicOutbox(stored) });
        return this.#publicOutbox(stored);
      }
      if (part.status === 'failed-safe' && input.status === 'uncertain') {
        fail('A failed-safe part cannot become uncertain without a send attempt', 'BOTTASK_OUTBOX_STATE');
      }
      const next = this.#draft();
      const stored = this.#findOutbox(next, id);
      stored.status = input.status;
      stored.lastError = typeof input.note === 'string' ? input.note.slice(0, 1_000)
        : typeof input.lastError === 'string' ? input.lastError.slice(0, 1_000) : stored.lastError;
      stored.updatedAt = this.#now();
      await this.#commit(next);
      this.#notify('delivery_marked', { part: this.#publicOutbox(stored) });
      return this.#publicOutbox(stored);
    });
  }

  /**
   * Explicitly requeue a known-safe rejection. This is the only path from
   * failed-safe to pending; uncertain and sending parts cannot be requeued.
   */
  async retryOutboxPart(outboxId) {
    const id = requireIdentifier(outboxId, 'outboxId');
    return this.#withState(async (state) => {
      this.#assertWritable();
      const part = this.#findOutbox(state, id);
      if (!part) fail(`Outbox part ${id} was not found`, 'BOTTASK_NOT_FOUND');
      if (part.status !== 'failed-safe') {
        fail('Only a failed-safe part may be requeued explicitly', 'BOTTASK_OUTBOX_STATE');
      }
      const next = this.#draft();
      const stored = this.#findOutbox(next, id);
      stored.status = 'pending';
      stored.lastError = null;
      stored.updatedAt = this.#now();
      await this.#commit(next);
      return this.#publicOutbox(stored);
    });
  }
}

export default BotTaskService;
