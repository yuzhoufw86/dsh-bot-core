/**
 * Host adapter for the installed DeepSeek Harness Schedule service.
 *
 * The module is deliberately thin: DSH remains the only owner of timing,
 * persistence, delivery admission, execution-session creation and run-now.
 * This adapter resolves the live public services from `BotCore.ctx`, forwards
 * the documented Schedule management methods, normalizes their small result
 * vocabulary, and exposes the two host notifications that Schedule publishes:
 * `schedule/changed`, and a newly committed per-task `lastDelivery` receipt.
 *
 * It installs no timer-driven delivery and never creates a Schedule task on
 * its own. The optional polling mode only re-reads `schedule.list` to recover
 * a delivery receipt when a `schedule/changed` notification was missed; it
 * never invokes `create`, `edit`, or `run`.
 *
 * Public surface:
 *
 *   const host = createDshScheduleAdapter({ core }) // or ({ ctx }) / (core)
 *   await host.createTask(request)                 -> normalized entry
 *   await host.updateTask(request)                 -> entry | {id, code}
 *   await host.deleteTask(request)                 -> {id, deleted:true} | {id, code}
 *   await host.runTask(idOr{id})                   -> entry | {id, code}
 *   await host.viewTask(idOr{id})                  -> entry | {id, code}
 *   await host.listTasks({active?,limit?,offset?}) -> normalized page
 *
 *   host.controller                                -> stable { create(request) }
 *   host.createExecutionSession(request = {})      -> controller.create result
 *   host.getController()                           -> live controller service
 *
 *   host.on('changed', listener)                   -> schedule/changed forwarded
 *   host.on('delivery', listener)                  -> {taskId, scheduleId, entry, receipt}
 *   const stop = host.watchDeliveries(listener, {emitCurrent?}) -> disposer
 *   await host.ready() / await host.refresh()      -> receipt watcher baseline/read
 *   host.dispose()                                 -> unsubscribe and clear timers
 *
 * `lastDelivery` is DSH's receipt that the destination Session inbox accepted
 * the notice. It is not a model-completion acknowledgement. Background agent
 * completion/artifacts remain the responsibility of BotTaskService and the
 * Session/Agent event bridge.
 *
 * The native schedule result codes (`schedule_not_found`, `schedule_conflict`,
 * `schedule_execution_pending`) are kept verbatim. A remote
 * `schedule/input-invalid` error is normalized to its `details.code` reason;
 * successful list/view entries never gain a synthetic `code` field.
 */
import { EventEmitter } from 'node:events';

export const DSH_SCHEDULE_ERROR_CODES = Object.freeze({
  UNAVAILABLE: 'DSH_SCHEDULE_UNAVAILABLE',
  CONTROLLER_UNAVAILABLE: 'DSH_SESSION_CONTROLLER_UNAVAILABLE',
  INVALID_RESPONSE: 'DSH_SCHEDULE_INVALID_RESPONSE',
  REJECTED: 'DSH_SCHEDULE_REJECTED',
  INVALID_INPUT: 'DSH_SCHEDULE_INPUT_INVALID',
  DISPOSED: 'DSH_SCHEDULE_ADAPTER_DISPOSED',
  CALL_FAILED: 'DSH_SCHEDULE_CALL_FAILED',
});

export class DshScheduleAdapterError extends Error {
  constructor(message, code = DSH_SCHEDULE_ERROR_CODES.CALL_FAILED, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'DshScheduleAdapterError';
    this.code = typeof code === 'string' && code !== '' ? code : DSH_SCHEDULE_ERROR_CODES.CALL_FAILED;
    if (options.remoteCode !== undefined) this.remoteCode = options.remoteCode;
    if (options.details !== undefined) this.details = options.details;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Canonicalize the code value carried by a successful/absent Schedule result
 * or a Thrown RemoteError. Do not guess aliases: DSH's documented values are
 * the canonical values. The one unpacking rule is the documented remote
 * input-error envelope, whose useful reason is in `details.code`.
 */
export function normalizeScheduleCode(code, details = undefined) {
  const nested = isRecord(details) && nonEmptyString(details.code) ? details.code.trim() : null;
  if (!nonEmptyString(code)) return nested;
  const outer = code.trim();
  if (nested !== null && (outer === 'schedule/input-invalid' || outer === 'schedule_invalid'
      || outer === 'schedule/input_invalid')) return nested;
  return outer;
}

function resultCode(value) {
  if (!isRecord(value)) return null;
  return normalizeScheduleCode(value.code, value.details);
}

function cloneRecord(value, label) {
  if (!isRecord(value)) {
    throw new DshScheduleAdapterError(
      `DSH schedule returned a malformed ${label} response`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  return { ...value };
}

function requireEntry(value, label, { requireUpdatedAt = false } = {}) {
  const entry = cloneRecord(value, label);
  if (!nonEmptyString(entry.id)) {
    throw new DshScheduleAdapterError(
      `DSH schedule returned a ${label} entry without a real id`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  if (requireUpdatedAt && !nonEmptyString(entry.updatedAt)) {
    throw new DshScheduleAdapterError(
      `DSH schedule returned a ${label} entry without updatedAt`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  return entry;
}

function normalizeOutcome(value, id, operation) {
  if (value === null || value === undefined) {
    throw new DshScheduleAdapterError(
      `DSH schedule.${operation} returned an empty response`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  if (!isRecord(value)) {
    throw new DshScheduleAdapterError(
      `DSH schedule.${operation} returned a malformed response`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  const code = resultCode(value);
  if (code !== null) return { ...value, id: nonEmptyString(value.id) ? value.id : id, code };
  return value;
}

function receiptKey(receipt) {
  if (!isRecord(receipt)) return null;
  // messageId is the primary delivery identity. Including the other receipt
  // coordinates makes a changed target/schedule/time observable even if a
  // host reuses a message id, and still gives a stable key for a plain mock
  // that supplies only messageId.
  const parts = ['messageId', 'scheduledAt', 'deliveredAt', 'targetSessionId'];
  const values = parts.map((key) => {
    const value = receipt[key];
    return value === undefined || value === null ? '' : String(value);
  });
  if (values.every((value) => value === '')) return null;
  return JSON.stringify(values);
}

function toIdInput(value, label) {
  const id = typeof value === 'string' ? value : (isRecord(value) ? value.id : undefined);
  if (!nonEmptyString(id)) {
    throw new DshScheduleAdapterError(
      `${label} requires a non-empty schedule id`,
      DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
    );
  }
  return id;
}

function normalizeListRequest(request) {
  if (request === undefined) return {};
  if (!isRecord(request)) {
    throw new DshScheduleAdapterError(
      'listTasks requires a plain request object',
      DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
    );
  }
  return request;
}

function normalizePage(result, request) {
  if (!isRecord(result)) {
    throw new DshScheduleAdapterError(
      'DSH schedule.list returned a malformed page',
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  if (!Array.isArray(result.items)) {
    throw new DshScheduleAdapterError(
      'DSH schedule.list returned a page without items',
      DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
    );
  }
  const items = result.items.map((item, index) => {
    const entry = cloneRecord(item, `list item ${index}`);
    if (!nonEmptyString(entry.id)) {
      throw new DshScheduleAdapterError(
        'DSH schedule.list returned an item without a real id',
        DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
      );
    }
    const code = resultCode(entry);
    if (code !== null) entry.code = code;
    return entry;
  });
  const page = { ...result, items };
  if (!Number.isSafeInteger(page.shown)) page.shown = items.length;
  if (!Number.isSafeInteger(page.total)) page.total = items.length;
  if (!Number.isSafeInteger(page.limit) && request.limit !== undefined) page.limit = request.limit;
  if (!Number.isSafeInteger(page.offset) && request.offset !== undefined) page.offset = request.offset;
  return page;
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

export class DshScheduleAdapter extends EventEmitter {
  #core = null;
  #ctx = null;
  #explicitSchedule = null;
  #explicitController = null;
  #logger = console;
  #pollIntervalMs = 30_000;
  #disposed = false;
  #boundContext = null;
  #contextDisposers = [];

  #watchers = new Set();
  #seenReceipts = new Map();
  #baselineReady = false;
  #baselinePromise = null;
  #refreshTail = Promise.resolve();
  #refreshQueued = false;
  #refreshRunning = false;
  #timer = null;

  constructor(options = {}) {
    super();
    if (!isRecord(options)) {
      throw new DshScheduleAdapterError(
        'createDshScheduleAdapter requires an options object, a Cordis context or a BotCore',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    this.#core = options.core ?? null;
    this.#ctx = options.ctx ?? this.#core?.ctx ?? null;
    this.#explicitSchedule = options.schedule ?? options.scheduleService ?? null;
    this.#explicitController = options.controller ?? options.sessionController ?? null;
    this.#logger = options.logger === undefined ? console : options.logger;
    const poll = options.pollIntervalMs;
    if (poll !== undefined && (typeof poll !== 'number' || !Number.isFinite(poll) || poll < 0
        || poll > 2_147_483_647)) {
      throw new DshScheduleAdapterError(
        'pollIntervalMs must be a non-negative finite number',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    if (poll !== undefined) this.#pollIntervalMs = poll;

    // A stable facade lets BotTaskService hold `controller` even when the
    // Session controller is installed after this adapter is constructed.
    this.controller = Object.freeze({
      create: (request = {}) => this.createExecutionSession(request),
    });
    this.#bindContext();
  }

  get disposed() {
    return this.#disposed;
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(`[dsh-schedule-adapter] ${message}: ${describe(error)}`);
    } catch {
      // Logging must never break Schedule or the receipt watcher.
    }
  }

  #bindContext() {
    const ctx = this.#ctx;
    if (!ctx || ctx === this.#boundContext || typeof ctx.on !== 'function') return;
    for (const dispose of this.#contextDisposers) {
      try { dispose(); } catch { /* context may already be gone */ }
    }
    this.#contextDisposers = [];
    this.#boundContext = ctx;
    try {
      const dispose = ctx.on('schedule/changed', this.#onServiceChanged);
      if (typeof dispose === 'function') this.#contextDisposers.push(dispose);
    } catch (error) {
      this.#warn('could not subscribe to schedule/changed', error);
    }
  }

  #onServiceChanged = () => {
    if (this.#disposed) return;
    this.#safeEmit('changed');
    if (this.#isMonitoring()) this.#requestRefresh();
  };

  #serviceMethods(service, label) {
    if (!isRecord(service) && typeof service !== 'function') return null;
    const needed = label === 'schedule'
      ? ['create', 'edit', 'run', 'view', 'list']
      : ['create'];
    const missing = needed.filter((name) => typeof service[name] !== 'function');
    return missing.length === 0 ? service : null;
  }

  #getSchedule() {
    if (this.#disposed) {
      throw new DshScheduleAdapterError(
        'The DSH schedule adapter has been disposed',
        DSH_SCHEDULE_ERROR_CODES.DISPOSED,
      );
    }
    if (this.#ctx && this.#ctx !== this.#boundContext) this.#bindContext();
    if (this.#explicitSchedule) {
      const service = this.#serviceMethods(this.#explicitSchedule, 'schedule');
      if (service) return service;
      throw new DshScheduleAdapterError(
        'The injected DSH schedule service lacks a required management method',
        DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE,
      );
    }
    const ctx = this.#ctx;
    if (!ctx) {
      throw new DshScheduleAdapterError(
        'No BotCore.ctx or Schedule service was supplied to the adapter',
        DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE,
      );
    }
    let candidate;
    try {
      candidate = typeof ctx.get === 'function' ? ctx.get('schedule') : undefined;
      if (!candidate) candidate = ctx.schedule;
    } catch (error) {
      throw new DshScheduleAdapterError(
        `The DSH schedule service could not be resolved from ctx: ${describe(error)}`,
        DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE,
        { cause: error },
      );
    }
    const service = this.#serviceMethods(candidate, 'schedule');
    if (!service) {
      throw new DshScheduleAdapterError(
        'The DSH schedule service is not installed or not ready on this ctx',
        DSH_SCHEDULE_ERROR_CODES.UNAVAILABLE,
      );
    }
    return service;
  }

  /** Resolve the live public schedule service; exposed for host diagnostics. */
  getSchedule() {
    return this.#getSchedule();
  }

  #getController() {
    if (this.#disposed) {
      throw new DshScheduleAdapterError(
        'The DSH schedule adapter has been disposed',
        DSH_SCHEDULE_ERROR_CODES.DISPOSED,
      );
    }
    if (this.#ctx && this.#ctx !== this.#boundContext) this.#bindContext();
    if (this.#explicitController) {
      const controller = this.#serviceMethods(this.#explicitController, 'controller');
      if (controller) return controller;
      throw new DshScheduleAdapterError(
        'The injected DSH session controller lacks create()',
        DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE,
      );
    }
    const ctx = this.#ctx;
    if (!ctx) {
      throw new DshScheduleAdapterError(
        'No BotCore.ctx or Session controller was supplied to the adapter',
        DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE,
      );
    }
    let candidate;
    try {
      candidate = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined;
    } catch (error) {
      throw new DshScheduleAdapterError(
        `The DSH session controller could not be resolved from ctx: ${describe(error)}`,
        DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE,
        { cause: error },
      );
    }
    if (!candidate) {
      // Optional host services must be read through ctx.get(); a direct
      // property read throws Cordis' inject-error and used to hide a simply
      // unavailable service behind an unrelated diagnostic.
      try { candidate = ctx.sessionController; } catch (error) {
        throw new DshScheduleAdapterError(
          'The DSH session controller is not installed or not ready on this ctx',
          DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE,
          { cause: error },
        );
      }
    }
    const controller = this.#serviceMethods(candidate, 'controller');
    if (!controller) {
      throw new DshScheduleAdapterError(
        'The DSH session controller is not installed or not ready on this ctx',
        DSH_SCHEDULE_ERROR_CODES.CONTROLLER_UNAVAILABLE,
      );
    }
    return controller;
  }

  getController() {
    return this.#getController();
  }

  /**
   * Create only the independent background Session through DSH's controller.
   * The controller, not this adapter, chooses the destination default. The
   * returned object is validated because BotTaskService records its sessionId.
   */
  async createExecutionSession(request = {}) {
    if (!isRecord(request)) {
      throw new DshScheduleAdapterError(
        'createExecutionSession requires a plain request object',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    const controller = this.#getController();
    let created;
    try {
      created = await controller.create(request);
    } catch (error) {
      throw this.#translateError(error, 'sessionController.create');
    }
    if (!isRecord(created) || !nonEmptyString(created.sessionId)) {
      throw new DshScheduleAdapterError(
        'DSH sessionController.create did not return a sessionId',
        DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
      );
    }
    return created;
  }

  #translateError(error, operation) {
    if (error instanceof DshScheduleAdapterError) return error;
    const details = isRecord(error?.details) ? error.details : undefined;
    const rawCode = typeof error?.code === 'string' ? error.code : undefined;
    const code = normalizeScheduleCode(rawCode, details) ?? DSH_SCHEDULE_ERROR_CODES.CALL_FAILED;
    return new DshScheduleAdapterError(
      `DSH ${operation} failed: ${describe(error)}`,
      code,
      { cause: error, remoteCode: rawCode, details },
    );
  }

  async #invoke(operation, run) {
    const schedule = this.#getSchedule();
    try {
      return await run(schedule);
    } catch (error) {
      throw this.#translateError(error, `schedule.${operation}`);
    }
  }

  #remoteOutcomeError(operation, result) {
    const code = resultCode(result);
    const details = isRecord(result?.details) ? result.details : undefined;
    const message = nonEmptyString(result?.message) ? result.message
      : nonEmptyString(result?.error) ? result.error : `DSH schedule.${operation} was rejected`;
    return new DshScheduleAdapterError(
      `${message} (${code ?? 'unknown schedule code'})`,
      code ?? DSH_SCHEDULE_ERROR_CODES.REJECTED,
      { remoteCode: result?.code, details },
    );
  }

  /**
   * Create a real host Schedule task. The installed service returns its stored
   * entry; a response without the real id and updatedAt is never accepted as
   * a successful task (BotTaskService stores both for fencing).
   */
  async createTask(request) {
    if (!isRecord(request)) {
      throw new DshScheduleAdapterError(
        'createTask requires a plain request object',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    const result = await this.#invoke('create', (schedule) => schedule.create(request));
    if (resultCode(result) !== null) throw this.#remoteOutcomeError('create', result);
    return requireEntry(result, 'create', { requireUpdatedAt: true });
  }

  async updateTask(request) {
    if (!isRecord(request)) {
      throw new DshScheduleAdapterError(
        'updateTask requires a plain request object',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    const result = await this.#invoke('edit', (schedule) => schedule.edit(request));
    const outcome = normalizeOutcome(result, request.id, 'edit');
    if (resultCode(outcome) !== null) return outcome;
    return requireEntry(outcome, 'edit', { requireUpdatedAt: true });
  }

  async deleteTask(request) {
    const normalized = typeof request === 'string'
      ? { id: toIdInput(request, 'deleteTask'), action: 'delete' } : request;
    if (!isRecord(normalized) || !nonEmptyString(normalized.id)) {
      throw new DshScheduleAdapterError(
        'deleteTask requires a plain {id,action:"delete"} request',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    const id = normalized.id;
    const result = await this.#invoke('edit', (schedule) => schedule.edit(normalized));
    const outcome = normalizeOutcome(result, id, 'edit');
    if (resultCode(outcome) !== null) return outcome;
    if (outcome.deleted !== true) {
      throw new DshScheduleAdapterError(
        'DSH schedule.edit did not confirm deletion',
        DSH_SCHEDULE_ERROR_CODES.INVALID_RESPONSE,
      );
    }
    return { ...outcome, id: nonEmptyString(outcome.id) ? outcome.id : id, deleted: true };
  }

  /**
   * Native run-now, including DSH's admission result: either a real entry or
   * `{id, code:'schedule_not_found'|'schedule_execution_pending'}`. This
   * adapter does not fall back to a locally invented execution path.
   */
  async runTask(idOrRequest) {
    const id = toIdInput(idOrRequest, 'runTask');
    const result = await this.#invoke('run', (schedule) => schedule.run({ id }));
    const outcome = normalizeOutcome(result, id, 'run');
    if (resultCode(outcome) !== null) return outcome;
    return requireEntry(outcome, 'run');
  }

  async viewTask(idOrRequest) {
    const id = toIdInput(idOrRequest, 'viewTask');
    const result = await this.#invoke('view', (schedule) => schedule.view({ id }));
    if (result === null || result === undefined) return { id, code: 'schedule_not_found' };
    const outcome = normalizeOutcome(result, id, 'view');
    if (resultCode(outcome) !== null) return outcome;
    return requireEntry(outcome, 'view');
  }

  /**
   * Read one host-wide Schedule page. `items` entries are returned by value
   * and the documented page counters are made explicit for mock/remote pages
   * that omit the defaults. A top-level rejection code is raised rather than
   * being mistaken for an empty list.
   */
  async listTasks(request = {}) {
    const normalizedRequest = normalizeListRequest(request);
    const result = await this.#invoke('list', (schedule) => schedule.list(normalizedRequest));
    if (resultCode(result) !== null) throw this.#remoteOutcomeError('list', result);
    return normalizePage(result, normalizedRequest);
  }

  #safeEmit(eventName, ...args) {
    for (const listener of this.rawListeners(eventName)) {
      try { listener.apply(this, args); } catch (error) {
        this.#warn(`${eventName} listener failed`, error);
      }
    }
  }

  #isMonitoring() {
    return !this.#disposed && (this.#watchers.size > 0 || this.listenerCount('delivery') > 0);
  }

  #startMonitoring() {
    if (!this.#isMonitoring()) return;
    this.#ensureBaseline().catch((error) => this.#warn('receipt baseline read failed', error));
    this.#syncTimer();
  }

  #syncTimer() {
    if (this.#disposed || !this.#isMonitoring() || this.#pollIntervalMs === 0) {
      if (this.#timer !== null) {
        clearTimeout(this.#timer);
        this.#timer = null;
      }
      return;
    }
    if (this.#timer !== null) return;
    const arm = () => {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        if (this.#disposed || !this.#isMonitoring()) return;
        this.#requestRefresh();
        arm();
      }, this.#pollIntervalMs);
      // Polling is a fallback; it must not keep a Host or test process alive.
      this.#timer.unref?.();
    };
    arm();
  }

  #requestRefresh() {
    if (this.#disposed || !this.#isMonitoring()) return;
    this.#refreshQueued = true;
    if (this.#refreshRunning) return;
    this.#refreshRunning = true;
    void (async () => {
      try {
        while (this.#refreshQueued && !this.#disposed) {
          this.#refreshQueued = false;
          try { await this.refresh(); } catch (error) {
            this.#warn('receipt refresh failed', error);
          }
        }
      } finally {
        this.#refreshRunning = false;
        if (this.#refreshQueued && !this.#disposed) this.#requestRefresh();
      }
    })();
  }

  #fetchAllEntries() {
    return (async () => {
      const all = [];
      const limit = 500; // installed MAX_LIST_LIMIT
      let offset = 0;
      for (let pages = 0; pages < 10_000; pages += 1) {
        const page = await this.listTasks({ limit, offset });
        all.push(...page.items);
        offset += page.items.length;
        if (page.items.length === 0 || page.items.length < limit) break;
        if (Number.isSafeInteger(page.total) && offset >= page.total) break;
      }
      return all;
    })();
  }

  #ensureBaseline() {
    if (this.#baselineReady) return Promise.resolve();
    if (this.#baselinePromise) return this.#baselinePromise;
    const attempt = this.#fetchAllEntries().then((entries) => {
      if (this.#baselinePromise !== attempt) return;
      this.#seenReceipts.clear();
      for (const entry of entries) {
        this.#seenReceipts.set(entry.id, receiptKey(entry.lastDelivery));
      }
      this.#baselineReady = true;
    }).finally(() => {
      if (this.#baselinePromise === attempt) this.#baselinePromise = null;
    });
    this.#baselinePromise = attempt;
    return attempt;
  }

  /**
   * Establish the receipt baseline before watching. Normally callers need not
   * await this separately: watchDeliveries() does it internally.
   */
  async ready() {
    if (this.#disposed) {
      throw new DshScheduleAdapterError(
        'The DSH schedule adapter has been disposed',
        DSH_SCHEDULE_ERROR_CODES.DISPOSED,
      );
    }
    await this.#ensureBaseline();
    return this;
  }

  #deliveryPayload(entry) {
    return {
      taskId: entry.id,
      scheduleId: entry.id,
      entry: { ...entry },
      receipt: { ...entry.lastDelivery },
    };
  }

  #emitDelivery(payload) {
    if (this.#disposed) return;
    for (const watcher of [...this.#watchers]) {
      if (!watcher.ready) continue;
      try { watcher.listener(payload); } catch (error) {
        this.#warn('delivery watcher failed', error);
      }
    }
    this.#safeEmit('delivery', payload);
  }

  /**
   * Read current host tasks and emit only newly committed `lastDelivery`
   * values. The first read after startup seeds the baseline and emits nothing.
   * Returns the detected payloads so a caller can also process them directly.
   */
  refresh() {
    const run = this.#refreshTail.then(async () => {
      if (this.#disposed) {
        throw new DshScheduleAdapterError(
          'The DSH schedule adapter has been disposed',
          DSH_SCHEDULE_ERROR_CODES.DISPOSED,
        );
      }
      await this.#ensureBaseline();
      const entries = await this.#fetchAllEntries();
      const detected = [];
      const present = new Set();
      for (const entry of entries) {
        present.add(entry.id);
        const key = receiptKey(entry.lastDelivery);
        const had = this.#seenReceipts.has(entry.id);
        const previous = this.#seenReceipts.get(entry.id);
        if (key !== null && (!had || previous !== key)) detected.push(this.#deliveryPayload(entry));
        this.#seenReceipts.set(entry.id, key);
      }
      for (const id of [...this.#seenReceipts.keys()]) {
        if (!present.has(id)) this.#seenReceipts.delete(id);
      }
      for (const payload of detected) this.#emitDelivery(payload);
      return detected;
    });
    this.#refreshTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Subscribe to newly committed Schedule delivery receipts. `emitCurrent`
   * additionally reports the latest receipt that already exists when the
   * watcher starts. Returns an idempotent stop function.
   */
  watchDeliveries(listener, options = {}) {
    if (typeof listener !== 'function') {
      throw new DshScheduleAdapterError(
        'watchDeliveries requires a listener function',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    if (!isRecord(options)) {
      throw new DshScheduleAdapterError(
        'watchDeliveries options must be a plain object',
        DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      );
    }
    if (this.#disposed) {
      throw new DshScheduleAdapterError(
        'The DSH schedule adapter has been disposed',
        DSH_SCHEDULE_ERROR_CODES.DISPOSED,
      );
    }
    const watcher = { listener, ready: false };
    this.#watchers.add(watcher);
    void (async () => {
      await this.#ensureBaseline();
      if (!this.#watchers.has(watcher) || this.#disposed) return;
      if (options.emitCurrent === true) {
        const entries = await this.#fetchAllEntries();
        if (!this.#watchers.has(watcher) || this.#disposed) return;
        for (const entry of entries) {
          if (receiptKey(entry.lastDelivery) !== null) {
            try { listener(this.#deliveryPayload(entry)); } catch (error) {
              this.#warn('delivery watcher failed', error);
            }
          }
        }
      }
      watcher.ready = true;
    })().catch((error) => this.#warn('receipt watcher setup failed', error));
    this.#syncTimer();
    return () => {
      if (!this.#watchers.delete(watcher)) return;
      this.#syncTimer();
    };
  }

  // EventEmitter additions below make on('delivery') a convenience watcher
  // without requiring an explicit watchDeliveries() call.
  on(eventName, listener) {
    const result = super.on(eventName, listener);
    if (eventName === 'delivery') this.#startMonitoring();
    return result;
  }

  addListener(eventName, listener) {
    const result = super.addListener(eventName, listener);
    if (eventName === 'delivery') this.#startMonitoring();
    return result;
  }

  removeListener(eventName, listener) {
    const result = super.removeListener(eventName, listener);
    if (eventName === 'delivery') this.#syncTimer();
    return result;
  }

  off(eventName, listener) {
    return this.removeListener(eventName, listener);
  }

  removeAllListeners(eventName) {
    const result = super.removeAllListeners(eventName);
    if (eventName === undefined || eventName === 'delivery') this.#syncTimer();
    return result;
  }

  /**
   * Stop observing. In-flight Schedule commands still settle normally; no new
   * watcher emits occur. The adapter can no longer be used after disposal.
   */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    for (const dispose of this.#contextDisposers) {
      try { dispose(); } catch { /* context may already be gone */ }
    }
    this.#contextDisposers = [];
    this.#boundContext = null;
    this.#watchers.clear();
    super.removeAllListeners();
  }
}

/** Alias that reads naturally at a BotCore composition site. */
export { DshScheduleAdapter as DshScheduleHostAdapter };

/**
 * Preferred constructor. Accepts a BotCore directly, an options bag
 * `{core,ctx,schedule,controller,logger,pollIntervalMs}`, or a native Cordis
 * context passed directly (it must expose `get` and `on`).
 */
export function createDshScheduleAdapter(input = {}) {
  if (input instanceof DshScheduleAdapter) return input;
  if (!isRecord(input)) {
    throw new DshScheduleAdapterError(
      'createDshScheduleAdapter requires an options object, a Cordis context or a BotCore',
      DSH_SCHEDULE_ERROR_CODES.INVALID_INPUT,
    );
  }
  const explicitService = Object.hasOwn(input, 'schedule') || Object.hasOwn(input, 'scheduleService')
    || Object.hasOwn(input, 'controller') || Object.hasOwn(input, 'sessionController');
  // A BotCore is recognized by its public shape, not just its `ctx` field.
  // It may itself expose fields named `controller`/`schedule`, so resolve the
  // live services from its ctx instead of treating those fields as injections.
  if (input.ctx && typeof input.botForSession === 'function') {
    return new DshScheduleAdapter({
      core: input.core ?? input, ctx: input.ctx,
      logger: input.logger, pollIntervalMs: input.pollIntervalMs,
    });
  }
  if (!explicitService && typeof input.get === 'function' && typeof input.on === 'function'
      && typeof input.botForSession !== 'function' && !Object.hasOwn(input, 'ctx')) {
    return new DshScheduleAdapter({ ctx: input });
  }
  return new DshScheduleAdapter(input);
}
