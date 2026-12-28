/**
 * Host integration for Bot-owned scheduled work.
 *
 * BotTaskService, the DSH Schedule adapter and the dsh-im delivery adapter are
 * intentionally independent pieces. This host owns their lifecycle and wires
 * receipts and turn results together:
 *   schedule receipt -> one pending run -> wait for that Bot's turn -> outbox.
 *
 * Each task gets a fresh native Session whose id is bound to its owning Bot
 * before the controller creates the Agent. That ordering lets the existing
 * workspace and permission bridges attribute the Agent on `agent/created`.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BotTaskService } from './bot-tasks.js';
import { DshScheduleAdapter } from './dsh-schedule-adapter.js';
import { createDshTaskDelivery } from './dsh-task-delivery.js';

const PUBLIC_METHODS = [
  'createTask', 'listTasks', 'getTask', 'listRuns', 'getRun',
  'getActiveRunForSession', 'pauseTask', 'resumeTask', 'cancelTask', 'runNow',
  'noteScheduleDelivery', 'handleAgentEvent', 'prepareArtifactDirectory',
  'publishArtifact', 'reconcile', 'listOutbox', 'getOutboxPart', 'listQuarantine',
  'pumpOutbox', 'markDelivery', 'retryOutboxPart',
];

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Extract the final committed assistant text from native Session records. */
export function assistantTextFromRecords(records = []) {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const wrapper = records[index];
    const event = wrapper?.event ?? wrapper;
    if (event?.type !== 'assistant/message') continue;
    const message = event.data?.message ?? event.message;
    const content = Array.isArray(message?.content) ? message.content : [];
    const text = content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text).join('\n');
    return { text, event };
  }
  return { text: '', event: null };
}

export class BotTaskHost {
  #started = false;
  #disposed = false;
  #starting = null;
  #watching = new Set();
  #pumping = new Set();
  #abort = new AbortController();
  #disposeDelivery = null;

  constructor(core, options = {}) {
    if (!core || typeof core !== 'object') throw new TypeError('BotTaskHost requires a BotCore');
    this.core = core;
    this.logger = options.logger ?? core.logger ?? console;
    this.root = options.root ?? options.storeRoot ?? core.store?.root ?? core.runtime?.root;
    if (typeof this.root !== 'string' || !this.root) throw new TypeError('BotTaskHost requires the BotCore data root');
    const ctx = options.ctx ?? core.ctx;

    this.scheduleAdapter = options.scheduleAdapter ?? new DshScheduleAdapter({
      core, ctx, schedule: options.schedule ?? options.scheduleService,
      controller: options.controller ?? options.sessionController,
      logger: this.logger, ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
    });

    const getService = () => core.dshIm;
    this.delivery = options.delivery ?? createDshTaskDelivery({
      getService,
      resolveTargetId: (bot) => {
        const store = core.deliveryTargets;
        if (!store) return undefined;
        for (const method of ['getTargetId', 'resolveTargetId']) {
          if (typeof store[method] === 'function') return store[method](bot.id);
        }
        return store.listTargets?.()[bot.id];
      },
      artifactsRoot: join(this.root, 'bot-tasks', 'artifacts'),
      ...(options.allowUncheckedTextFallback === undefined ? {} : { allowUncheckedTextFallback: options.allowUncheckedTextFallback }),
    });

    this.service = options.service ?? new BotTaskService({
      ctx, core, root: this.root, clock: core.clock, logger: this.logger,
      scheduleAdapter: this.scheduleAdapter,
      delivery: this.delivery,
      createExecutionSession: (request) => this.#createExecutionSession(request),
      unbindExecutionSession: async (sessionId) => core.unbindSession?.(sessionId),
      onRunEvent: (event) => this.#handleRunEvent(event),
    });

    for (const name of PUBLIC_METHODS) {
      if (typeof this.service[name] !== 'function') continue;
      this[name] = this.service[name].bind(this.service);
    }
    Object.freeze(this);
  }

  async #createExecutionSession(request = {}) {
    const botId = request?.botId;
    if (!botId) throw new Error('Task session allocation requires botId');
    const policy = this.core.runtimePolicyFor(botId);
    const sessionId = randomUUID();
    // Bind first: the workspace/runtime bridges observe agent/created during
    // controller.create and can only attribute an Agent that is already owned.
    this.core.bindSession(sessionId, botId);
    try {
      const controller = this.scheduleAdapter.getController();
      const created = await controller.create({
        sessionId,
        ...(typeof policy?.agentPreset === 'string' && policy.agentPreset ? { agentPreset: policy.agentPreset } : {}),
      });
      const createdId = typeof created === 'string' ? created : created?.sessionId ?? created?.id;
      if (createdId !== undefined && createdId !== sessionId) {
        throw new Error(`Session controller allocated ${createdId}, expected pre-bound ${sessionId}`);
      }
      return sessionId;
    } catch (error) {
      try { this.core.unbindSession(sessionId); } catch { /* best-effort rollback */ }
      throw error;
    }
  }

  #warn(...args) {
    try { this.logger?.warn?.('[bot-task-host]', ...args); } catch { /* logging is optional */ }
  }

  /** Register listeners, reconcile interrupted sends and start receipt watching. */
  start() {
    if (this.#started) return Promise.resolve(this);
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      if (this.#disposed) throw new Error('BotTaskHost is disposed');
      try { await this.service.reconcile?.(); } catch (error) { this.#warn('reconcile failed', error?.message ?? error); }
      // The native Schedule service can become available after BotCore starts.
      // A one-shot baseline read during that boot window used to reject start()
      // permanently, leaving task receipts unobserved even though the scheduler
      // and the background Session both worked. Retry the read-only baseline
      // with bounded backoff until the adapter is ready or the host is disposed.
      let baselineAttempts = 0;
      while (!this.#disposed) {
        try {
          await this.scheduleAdapter.ready();
          break;
        } catch (error) {
          if (this.#disposed) break;
          baselineAttempts += 1;
          this.#warn(`receipt baseline unavailable (attempt ${baselineAttempts}); retrying`, error?.message ?? error);
          await delay(Math.min(30_000, 1_000 * 2 ** Math.min(baselineAttempts - 1, 5)), this.#abort.signal);
        }
      }
      if (this.#disposed) return this;
      const stop = this.scheduleAdapter.watchDeliveries((payload) => {
        void this.#deliver(payload).catch((error) => this.#warn('receipt failed', error?.message ?? error));
      });
      this.#disposeDelivery = typeof stop === 'function' ? stop : null;
      this.#started = true;
      // Resume idempotent sends left pending by a previous healthy run.
      void this.#pumpSafely().catch((error) => this.#warn('outbox pump failed', error?.message ?? error));
      return this;
    })().catch((error) => {
      this.#starting = null;
      this.#warn('start failed', error?.message ?? error);
      throw error;
    });
    return this.#starting;
  }

  async #deliver(payload) {
    const receipt = payload?.receipt ?? payload?.entry?.lastDelivery;
    if (!receipt) return { accepted: false, reason: 'no_receipt' };
    const result = await this.service.noteScheduleDelivery(receipt);
    if (result?.accepted && result.run && !result.duplicate && result.run.status === 'pending') {
      const run = result.run;
      if (!this.#watching.has(run.runId)) {
        this.#watching.add(run.runId);
        const task = await this.service.getTask(run.taskId);
        if (!task) return result;
        void this.#watchRun(run, task.sessionId).finally(() => this.#watching.delete(run.runId));
      }
    }
    return result;
  }

  #handleRunEvent(event) {
    if (event?.type === 'run_completed' && event.run?.taskId) {
      const taskId = event.run.taskId;
      if (!this.#pumping.has(taskId)) {
        this.#pumping.add(taskId);
        queueMicrotask(() => {
          this.#pumpSafely({ taskId }).catch((error) => this.#warn('outbox pump failed', error?.message ?? error))
            .finally(() => this.#pumping.delete(taskId));
        });
      }
    }
  }

  async #pumpSafely(filter) {
    if (this.#disposed) return undefined;
    return this.service.pumpOutbox(filter ? { ...filter, limit: 100 } : { limit: 100 });
  }

  /**
   * Wait for the turn triggered by this receipt, then record its final answer.
   * Session wait returns on an idle boundary; a micro-delay is allowed for a
   * freshly accepted inbox item to start. Committed records, not stream deltas,
   * are authoritative. Unobserved host errors become a failed run (no send).
   */
  async #watchRun(run, sessionId) {
    const controller = this.scheduleAdapter.getController();
    const signal = this.#abort.signal;
    const deliveredMs = Number.isFinite(Date.parse(run.deliveredAt)) ? Date.parse(run.deliveredAt) : Date.now();
    const startedAt = Date.now();
    let sawRunning = false;
    let errors = 0;
    while (!this.#disposed && !signal.aborted) {
      if (Date.now() - startedAt > 6 * 60 * 60 * 1000) {
        await this.service.noteTurnCompleted(sessionId, { finalText: '', finalReason: 'error' });
        return;
      }
      try {
        const waited = await controller.wait({ sessionId, timeoutMs: 3500, maxMessages: 1000 }, signal);
        errors = 0;
        const state = waited?.state;
        if (state?.running === true || state?.active === true || waited?.reason === 'running') sawRunning = true;
        if (waited?.reason === 'timeout') continue;
        if (waited?.reason === 'idle' || waited?.reason === 'input-required') {
          const records = waited?.output?.records ?? [];
          const assistant = assistantTextFromRecords(records);
          // A freshly created/queued session can look idle before its trigger
          // starts. Do not finalize that stale boundary as an empty answer.
          // SessionWireEvent.time is an epoch-millisecond number; accept ISO
          // strings too because controller test doubles and older bridges use them.
          const eventMs = assistant.event
            ? (typeof assistant.event.time === 'number' ? assistant.event.time : Date.parse(assistant.event.time))
            : NaN;
          const isCurrent = Boolean(assistant.event) && (!Number.isFinite(eventMs) || eventMs >= deliveredMs - 1000);
          if (assistant.event && isCurrent) {
            const result = await this.service.noteTurnCompleted(sessionId, {
              finalText: assistant.text, finalReason: waited.reason === 'input-required' ? 'input-required' : 'completed',
            });
            if (result?.accepted && !result.duplicate) await this.#pumpSafely({ taskId: run.taskId }).catch((error) => this.#warn('outbox pump failed', error?.message ?? error));
            return;
          }
          if (!sawRunning && Date.now() - startedAt < 30_000) {
            await delay(150, signal);
            continue;
          }
          // No fresh committed assistant message exists. A turn we actually
          // observed may legitimately end with only tool calls (an empty
          // completed result). If the trigger never started a turn, fail the
          // run instead of falsely reporting an empty success.
          await this.service.noteTurnCompleted(sessionId, {
            finalText: '', finalReason: sawRunning
              ? (waited.reason === 'input-required' ? 'input-required' : 'completed')
              : 'error',
          });
          return;
        }
        await delay(100, signal);
      } catch (error) {
        if (this.#disposed || signal.aborted) return;
        errors += 1;
        this.#warn('turn observation failed', error?.message ?? error);
        if (errors >= 8) {
          try {
            await this.service.noteTurnCompleted(sessionId, { finalText: '', finalReason: 'error' });
          } catch (recordError) { this.#warn('failed to record observer failure', recordError?.message ?? recordError); }
          return;
        }
        await delay(Math.min(2000, 100 * 2 ** errors), signal);
      }
    }
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    try { this.#disposeDelivery?.(); } catch { /* already gone */ }
    this.#abort.abort();
    try { this.scheduleAdapter.dispose(); } catch (error) { this.#warn('schedule adapter disposal failed', error?.message ?? error); }
  }
}

export default BotTaskHost;
