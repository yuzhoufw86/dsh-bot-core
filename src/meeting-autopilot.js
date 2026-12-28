/**
 * Bounded, Bot-attributed meeting autopilot.
 *
 * A meeting stays a shared transcript, not private memory. Each speaking turn
 * runs in a fresh native Session bound to that Bot, observes only the public
 * meeting transcript, then posts the committed public reply through BotCore's
 * own meeting service. The creator later produces a minutes draft; the daemon
 * closes the meeting and sends the approved minutes to the creator's already
 * saved Feishu target with identity/digest checked delivery.
 *
 * Important boundaries:
 * - Opt-in (`meetingAutopilot.enabled: true`). Manual meetings are unchanged.
 * - Finite rounds, finite turns, finite wall-clock budget.
 * - One sender per Bot at a time inside a meeting; each gets a fresh session.
 * - No Bot private memory is copied into the transcript or minutes.
 * - Delivery is at-most-once across restarts: a persisted `sending` attempt is
 *   treated as uncertain on recovery rather than blindly re-sending.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEETING_ID_PATTERN } from './meetings.js';
import { inspectDshImFeishuTarget } from './dsh-im-targets.js';
import { assistantTextFromRecords } from './task-host.js';

export const MEETING_AUTOPILOT_VERSION = 1;
export const MEETING_AUTOPILOT_TARGET_ID = 'meeting-minutes-dm';
const MAX_MINUTES_CHARS = 8000;
const MAX_TRANSCRIPT_PROMPT_CHARS = 48000;
const MAX_TURN_ERRORS = 8;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

export function resolveMeetingAutopilotConfig(raw = {}) {
  if (raw === undefined) return resolveMeetingAutopilotConfig({});
  if (!isRecord(raw)) throw new Error('meetingAutopilot must be an object');
  const targetId = raw.minutesTargetId === undefined ? MEETING_AUTOPILOT_TARGET_ID : raw.minutesTargetId;
  if (typeof targetId !== 'string' || !/^[A-Za-z0-9._:@-]{1,128}$/.test(targetId)) {
    throw new Error('meetingAutopilot.minutesTargetId must be a saved target id');
  }
  return Object.freeze({
    enabled: raw.enabled === true,
    rounds: clampInt(raw.rounds, 2, 1, 5),
    turnTimeoutMs: clampInt(raw.turnTimeoutMs, 120000, 5000, 600000),
    totalTimeoutMs: clampInt(raw.totalTimeoutMs, 1200000, 30000, 7200000),
    minutesTargetId: targetId,
  });
}

function positiveNow(core) {
  const value = core.clock?.();
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : new Date().toISOString();
}

function errorSummary(error) {
  if (error === undefined || error === null) return { code: 'error', message: 'unknown error' };
  if (typeof error === 'string') return { code: 'error', message: error.slice(0, 600) };
  return {
    code: typeof error.code === 'string' && error.code ? error.code : (typeof error.name === 'string' ? error.name : 'error'),
    message: String(error.message ?? error).slice(0, 600),
  };
}

function abortError(run) {
  const reason = run.abort.signal.reason;
  if (reason instanceof Error) return reason;
  return new Error('Meeting autopilot stopped');
}

function clampText(value, limit) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const codePoints = Array.from(text);
  return codePoints.length > limit ? `${codePoints.slice(0, limit - 1).join('')}…` : text;
}

function stripCodeFence(text) {
  const match = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/u);
  return match ? match[1].trim() : text;
}

function displayNameFor(core, botId) {
  const bot = core.config?.bots?.find((candidate) => candidate.id === botId);
  return bot?.displayName || botId;
}

function speakerOrder(meeting) {
  return [meeting.createdBy, ...meeting.participants.filter((id) => id !== meeting.createdBy)];
}

function transcriptForPrompt(core, meeting, maxChars = MAX_TRANSCRIPT_PROMPT_CHARS) {
  if (!meeting.messages.length) return '（尚无发言）';
  const rendered = [];
  let omitted = 0;
  for (let index = meeting.messages.length - 1; index >= 0; index -= 1) {
    const message = meeting.messages[index];
    const line = `#${message.seq} ${displayNameFor(core, message.sender)}（${message.kind}）：${clampText(message.text, 1200)}`;
    const used = rendered.reduce((total, part) => total + part.length, 0);
    if (used + line.length > maxChars) {
      omitted = index + 1;
      break;
    }
    rendered.unshift(line);
  }
  return `${omitted > 0 ? `（较早的 ${omitted} 条记录已省略）\n` : ''}${rendered.join('\n')}`;
}

function discussionPrompt(core, meeting, state, botId, round, rounds) {
  const name = displayNameFor(core, botId);
  const participants = meeting.participants.map((id) => `${displayNameFor(core, id)}（${id}）`).join('、');
  return [
    `【自动会议 · 第 ${round + 1}/${rounds} 轮 · ${name} 发言】`,
    `会议：${meeting.title}\n主题：${meeting.topic}\n参会：${participants}\n你是：${name}（${botId}）`,
    `截至目前的公开会议记录：\n${transcriptForPrompt(core, meeting)}`,
    '请基于会议主题和已有发言，提出你的观点：可以补充事实、提出问题、回应或纠正其他参会者、提出方案，并明确你赞成或保留的部分。不要复述整个纪要约，也不要替其他人发言。',
    '只输出你本轮要记入会议记录的正文（中文，简洁有信息量，建议 100–500 字，不超过约 600 字）。不要输出姓名前缀、Markdown 代码围栏、系统提示或工具调用；不要自行调用发消息/关闭会议的工具。',
  ].join('\n\n');
}

function minutesPrompt(core, meeting, state) {
  return [
    `【自动会议 · 发起人整理纪要】\n会议：${meeting.title}\n主题：${meeting.topic}\n发起人：${displayNameFor(core, meeting.createdBy)}`,
    `公开会议记录：\n${transcriptForPrompt(core, meeting)}`,
    '请根据以上记录整理一份供主人直接阅读的会议纪要。只输出纪要正文，不要前言、不要代码围栏、不要调用任何工具。请用分节形式给出：核心结论；主要观点与分歧；已达成的决定；待办事项（负责人和期限若原文没有就写“待定”）。只写讨论中出现的内容，不编造事实或共识，不要把未定事项写成已决定；控制在约 1200 字以内。',
  ].join('\n\n');
}

function fallbackMinutesBody(core, meeting) {
  if (!meeting.messages.length) return '本次会议在自动主持阶段没有产生有效发言，未形成可引用的讨论结论。';
  return [
    '核心结论',
    '自动主持已收束本轮会议；以下保留原始公开记录，不作额外推断。',
    '',
    '讨论记录',
    ...meeting.messages.map((message) => `${message.seq}. ${displayNameFor(core, message.sender)}（${message.kind}）：${message.text}`),
    '',
    '后续',
    '以上记录的落实情况由发起人与各参会 Bot 跟进。',
  ].join('\n');
}

function minutesText(core, meeting, state, body, closedLabel = '自动收束') {
  const names = meeting.participants.map((id) => displayNameFor(core, id)).join('、');
  const warningLine = state.warnings.length
    ? `\n\n【自动主持提示】\n${state.warnings.map((warning) => `- ${warning.stage}${warning.botId ? `（${displayNameFor(core, warning.botId)}）` : ''}：${warning.message}`).join('\n')}`
    : '';
  const header = `【会议纪要】${meeting.title}\n主题：${meeting.topic}\n发起人：${displayNameFor(core, meeting.createdBy)}\n参会：${names}\n开始：${meeting.createdAt}\n结束：${closedLabel}\n\n`;
  return clampText(`${header}${body.trim() || '（纪要正文为空）'}${warningLine}`, MAX_MINUTES_CHARS);
}

function validateStoredState(value, meetingId) {
  if (!isRecord(value) || value.version !== MEETING_AUTOPILOT_VERSION || value.meetingId !== meetingId) return false;
  if (!['running', 'interrupted', 'completed', 'failed', 'delivery_failed'].includes(value.status)) return false;
  if (!['discussion', 'minutes', 'close', 'delivery', 'done'].includes(value.phase)) return false;
  return typeof value.creatorId === 'string' && Number.isInteger(value.round) && Number.isInteger(value.speakerIndex)
    && isRecord(value.delivery) && Array.isArray(value.warnings) && Array.isArray(value.turns);
}

/**
 * A single process-owned orchestrator. It persists only coordination state
 * (never credentials or private memory) under `<runtime-root>/meeting-autopilot`.
 */
export class MeetingAutopilot {
  #runs = new Map();
  #controller = null;
  #stopped = false;

  constructor(core, { config, root, logger = core?.logger } = {}) {
    if (!core || !core.meetingStore || !core.runtime?.root) throw new TypeError('MeetingAutopilot needs a running BotCore');
    this.core = core;
    this.config = config ?? resolveMeetingAutopilotConfig();
    this.root = root ?? join(core.runtime.root, 'meeting-autopilot');
    this.logger = logger ?? console;
  }

  get enabled() {
    return this.config.enabled === true;
  }

  pathFor(meetingId) {
    if (typeof meetingId !== 'string' || !MEETING_ID_PATTERN.test(meetingId)) throw new Error('Invalid meetingId');
    const name = createHash('sha256').update(meetingId, 'utf8').digest('hex');
    return join(this.root, `${name}.json`);
  }

  readState(meetingId) {
    try {
      const value = JSON.parse(readFileSync(this.pathFor(meetingId), 'utf8'));
      return validateStoredState(value, meetingId) ? value : null;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  #writeState(state) {
    mkdirSync(this.root, { recursive: true });
    const target = this.pathFor(state.meetingId);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, target);
  }

  #touch(state) {
    state.updatedAt = positiveNow(this.core);
    this.#writeState(state);
  }

  /** Resume `running`/`interrupted` meetings after a process or HMR restart. */
  start() {
    if (!this.enabled || this.#stopped) return;
    let names;
    try {
      names = readdirSync(this.root);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      this.logger?.warn?.('[meeting-autopilot] state scan skipped:', error?.message ?? error);
      return;
    }
    for (const name of names.filter((entry) => entry.endsWith('.json'))) {
      try {
        const value = JSON.parse(readFileSync(join(this.root, name), 'utf8'));
        if (isRecord(value) && validateStoredState(value, value.meetingId) && ['running', 'interrupted'].includes(value.status)) {
          this.schedule(value.meetingId);
        }
      } catch (error) {
        this.logger?.warn?.('[meeting-autopilot] ignored an unreadable state file:', error?.message ?? error);
      }
    }
  }

  /** Begin the bounded run for a new meeting without blocking createMeeting. */
  schedule(meetingId) {
    if (!this.enabled || this.#stopped || this.#runs.has(meetingId)) return false;
    const abort = new AbortController();
    const run = { abort, sessionId: null, promise: null };
    // The first schedule() call happens inside the creating Bot's tool turn.
    // Run the whole background job as a host operation so that Alice's turn
    // pin never leaks into Bob's or Charlie's later public posts.
    run.promise = this.core.runAsHost(() => this.#run(meetingId, run)
      .catch((error) => this.#handleRunError(meetingId, run, error))
      .finally(() => {
        this.#runs.delete(meetingId);
        if (run.sessionId) {
          try { this.core.unbindSession(run.sessionId); } catch { /* best effort after unload */ }
          run.sessionId = null;
        }
      }));
    this.#runs.set(meetingId, run);
    return true;
  }

  /** Abort model waits and unbind only after their turns have settled. */
  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    for (const run of this.#runs.values()) {
      if (!run.abort.signal.aborted) run.abort.abort(new Error('Meeting autopilot stopped'));
    }
  }

  async waitForIdle() {
    while (this.#runs.size > 0) {
      await Promise.allSettled([...this.#runs.values()].map((run) => run.promise));
    }
  }

  #newState(meeting, now) {
    return {
      version: MEETING_AUTOPILOT_VERSION,
      meetingId: meeting.meetingId,
      status: 'running',
      phase: 'discussion',
      creatorId: meeting.createdBy,
      participants: [...meeting.participants],
      rounds: this.config.rounds,
      round: 0,
      speakerIndex: 0,
      transcriptSeq: 0,
      turns: [],
      warnings: [],
      minutesText: null,
      minutesGenerated: false,
      delivery: {
        targetId: this.config.minutesTargetId,
        status: 'pending',
      },
      startedAt: now,
      updatedAt: now,
      closedAt: null,
      completedAt: null,
      lastError: null,
    };
  }

  async #handleRunError(meetingId, run, error) {
    let state = null;
    try { state = this.readState(meetingId); } catch { /* state preserves last atomic write */ }
    if (!state) return;
    if (run.abort.signal.aborted) {
      if (state.status === 'running' || state.status === 'interrupted') {
        state.status = 'interrupted';
        state.lastError = errorSummary(error);
        try { this.#touch(state); } catch { /* core unload may follow */ }
      }
      return;
    }
    this.logger?.warn?.(`[meeting-autopilot] meeting ${meetingId} failed:`, error?.message ?? error);
    if (state.status !== 'completed') {
      state.status = 'failed';
      state.lastError = errorSummary(error);
      try { this.#touch(state); } catch { /* preserve the in-memory failure */ }
    }
  }

  async #controllerForTurn() {
    if (this.core.sessionController && typeof this.core.sessionController.create === 'function') {
      return this.core.sessionController;
    }
    if (this.#controller) return this.#controller;
    const tasks = this.core.tasks;
    if (!tasks || typeof tasks.start !== 'function') throw new Error('Native session controller is unavailable');
    await tasks.start();
    const controller = tasks.scheduleAdapter?.getController?.();
    if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function' || typeof controller.wait !== 'function') {
      throw new Error('Native session controller does not expose create/prompt/wait');
    }
    this.#controller = controller;
    return controller;
  }

  async #ask(meeting, botId, text, { stage, round, budgetMs }, run) {
    if (run.abort.signal.aborted) throw abortError(run);
    if (budgetMs <= 0) throw new Error('Meeting autopilot time budget exhausted');
    const controller = await this.#controllerForTurn();
    const policy = this.core.runtimePolicyFor(botId);
    const sessionId = randomUUID();
    this.core.bindSession(sessionId, botId);
    run.sessionId = sessionId;
    let created = false;
    try {
      const result = await controller.create({
        sessionId,
        ...(typeof policy?.agentPreset === 'string' && policy.agentPreset ? { agentPreset: policy.agentPreset } : {}),
      });
      const createdId = typeof result === 'string' ? result : result?.sessionId ?? result?.id;
      if (createdId !== undefined && createdId !== sessionId) {
        throw new Error(`Session controller allocated ${createdId}, expected pre-bound ${sessionId}`);
      }
      created = true;
      const startedAt = Date.now();
      const accepted = await controller.prompt({
        sessionId,
        requestId: randomUUID(),
        content: [{ type: 'text', text }],
        mode: 'queue',
      }, run.abort.signal);
      if (accepted?.accepted === false) throw new Error('Session controller rejected the meeting prompt');

      const deliveredAt = Date.now();
      const deadline = deliveredAt + budgetMs;
      let sawRunning = false;
      let waitErrors = 0;
      while (true) {
        if (run.abort.signal.aborted) throw abortError(run);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Meeting ${stage} turn timed out`);
        const turnAbort = new AbortController();
        const timer = setTimeout(() => turnAbort.abort(new Error(`Meeting ${stage} turn timed out`)), remaining);
        timer.unref?.();
        const signal = AbortSignal.any([run.abort.signal, turnAbort.signal]);
        let waited;
        try {
          waited = await controller.wait({ sessionId, timeoutMs: Math.min(3500, remaining), maxMessages: 1000 }, signal);
        } catch (error) {
          if (run.abort.signal.aborted) throw abortError(run);
          if (turnAbort.signal.aborted) throw new Error(`Meeting ${stage} turn timed out`);
          waitErrors += 1;
          if (waitErrors >= MAX_TURN_ERRORS) throw error;
          await new Promise((resolve) => setTimeout(resolve, Math.min(1500, 100 * 2 ** waitErrors)));
          continue;
        } finally {
          clearTimeout(timer);
        }
        waitErrors = 0;
        const state = waited?.state;
        if (state?.running === true || state?.active === true || waited?.reason === 'running') sawRunning = true;
        if (waited?.reason === 'timeout') continue;
        if (waited?.reason === 'idle' || waited?.reason === 'input-required') {
          const records = waited?.output?.records ?? [];
          const assistant = assistantTextFromRecords(records);
          const eventMs = assistant.event
            ? (typeof assistant.event.time === 'number' ? assistant.event.time : Date.parse(assistant.event.time))
            : NaN;
          if (assistant.event && (!Number.isFinite(eventMs) || eventMs >= deliveredAt - 1000) && assistant.text.trim()) {
            return assistant.text;
          }
          if (!sawRunning && Date.now() - startedAt < 30000) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            continue;
          }
          throw new Error(`Meeting ${stage} turn ended without a visible public reply`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      if (run.sessionId === sessionId) run.sessionId = null;
      try { this.core.unbindSession(sessionId); } catch { /* session may already be gone during unload */ }
      void created;
    }
  }

  async #sendMinutes(meeting, text) {
    const bot = this.core.config?.bots?.find((candidate) => candidate.id === meeting.createdBy);
    if (!bot || bot.enabled === false) throw new Error('The creating Bot is unavailable for minutes delivery');
    let service = this.core.dshIm;
    if (!service && typeof this.core.ctx?.get === 'function') service = this.core.ctx.get('dshIm');
    const checked = await inspectDshImFeishuTarget(service, bot.imBotId, this.config.minutesTargetId);
    if (!checked.account.capabilities.includes('proactive-text-checked')) {
      throw new Error('The creating Bot account cannot verify proactive text delivery');
    }
    const result = await service.sendChecked(bot.imBotId, this.config.minutesTargetId, text, {
      expectedFingerprint: checked.account.fingerprint,
      expectedTargetDigest: checked.digest,
    });
    if (result?.sent !== true) throw new Error('The IM service did not confirm the minutes message as sent');
    return { sent: true, verified: true, targetId: this.config.minutesTargetId, kind: checked.target.kind };
  }

  async #run(meetingId, run) {
    const meeting = await this.core.meetingStore.read(meetingId);
    let state = this.readState(meetingId) ?? this.#newState(meeting, positiveNow(this.core));
    if (state.status === 'completed') return;
    if (state.delivery?.status === 'sending') {
      state.delivery = { ...state.delivery, status: 'uncertain' };
      state.status = 'delivery_failed';
      state.lastError = { code: 'delivery_uncertain', message: '上次纪要发送的结果无法确认；为避免重复私聊，未自动重发' };
      this.#touch(state);
      return;
    }
    if (state.status === 'delivery_failed') return;
    state.status = 'running';
    state.lastError = null;
    this.#touch(state);

    const deadline = Date.parse(state.startedAt) + this.config.totalTimeoutMs;
    const creatorId = state.creatorId;
    const rounds = state.rounds;

    // Phase 1: round-robin public speaking, one fresh attributed Session per turn.
    while (state.phase === 'discussion') {
      const current = await this.core.meetingStore.read(meetingId);
      if (current.status !== 'open') {
        state.warnings.push({ stage: 'discussion', message: '会议已被提前关闭，自动主持停止追加发言' });
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      const order = speakerOrder(current);
      if (state.round >= rounds) {
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      if (Date.now() >= deadline) {
        state.warnings.push({ stage: 'discussion', message: '会议达到总时长上限，提前进入纪要阶段' });
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      const speaker = order[state.speakerIndex];
      const prompt = discussionPrompt(this.core, current, state, speaker, state.round, rounds);
      let text;
      try {
        text = await this.#ask(current, speaker, prompt, {
          stage: 'discussion',
          round: state.round,
          budgetMs: Math.min(this.config.turnTimeoutMs, Math.max(1, deadline - Date.now())),
        }, run);
      } catch (error) {
        if (run.abort.signal.aborted) throw error;
        const warning = { stage: 'discussion', botId: speaker, round: state.round, ...errorSummary(error) };
        state.warnings.push(warning);
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      text = clampText(stripCodeFence(text), 4000);
      if (!text) {
        state.warnings.push({ stage: 'discussion', botId: speaker, round: state.round, message: '模型未返回公开正文' });
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      try {
        const posted = await this.core.postMeeting(speaker, { meetingId, kind: 'statement', text });
        state.transcriptSeq = posted.message.seq;
      } catch (error) {
        state.warnings.push({ stage: 'discussion', botId: speaker, round: state.round, ...errorSummary(error) });
        state.phase = 'minutes';
        this.#touch(state);
        break;
      }
      state.turns.push({ round: state.round, botId: speaker, seq: state.transcriptSeq, chars: text.length });
      state.speakerIndex += 1;
      if (state.speakerIndex >= order.length) {
        state.round += 1;
        state.speakerIndex = 0;
      }
      this.#touch(state);
    }

    // Phase 2: creator prepares a concise minutes draft, with a deterministic
    // transcript fallback if the model or the budget is unavailable.
    let current = await this.core.meetingStore.read(meetingId);
    if (!state.minutesText) {
      let generated = '';
      try {
        if (Date.now() < deadline) {
          const raw = await this.#ask(current, creatorId, minutesPrompt(this.core, current, state), {
            stage: 'minutes',
            round: state.round,
            budgetMs: Math.min(this.config.turnTimeoutMs, Math.max(1, deadline - Date.now())),
          }, run);
          generated = clampText(stripCodeFence(raw), 6000);
        }
      } catch (error) {
        if (run.abort.signal.aborted) throw error;
        state.warnings.push({ stage: 'minutes', botId: creatorId, ...errorSummary(error) });
      }
      if (!generated) {
        generated = fallbackMinutesBody(this.core, current);
        state.minutesGenerated = false;
      } else {
        state.minutesGenerated = true;
      }
      state.minutesText = minutesText(this.core, current, state, generated);
      state.phase = 'close';
      this.#touch(state);
    }

    // Phase 3: close as the creator. BotCore enforces that only the creator may close.
    current = await this.core.meetingStore.read(meetingId);
    if (current.status === 'open') {
      try {
        await this.core.closeMeeting(creatorId, { meetingId });
      } catch (error) {
        if (run.abort.signal.aborted) throw error;
        state.status = 'failed';
        state.lastError = errorSummary(error);
        state.warnings.push({ stage: 'close', botId: creatorId, ...errorSummary(error) });
        this.#touch(state);
        return;
      }
      current = await this.core.meetingStore.read(meetingId);
      if (current.status !== 'closed') throw new Error('Meeting close was not persisted');
    }
    state.phase = 'delivery';
    state.closedAt = current.closedAt ?? positiveNow(this.core);
    this.#touch(state);
    if (run.abort.signal.aborted) throw abortError(run);

    // Phase 4: checked private DM to the creator's saved meeting-minutes target.
    if (state.delivery?.status === 'sent') {
      state.status = 'completed';
      state.completedAt = positiveNow(this.core);
      state.phase = 'done';
      this.#touch(state);
      return;
    }
    state.delivery = { ...state.delivery, targetId: this.config.minutesTargetId, status: 'sending', attemptedAt: positiveNow(this.core) };
    this.#touch(state);
    try {
      const receipt = await this.#sendMinutes(current, state.minutesText);
      state.delivery = { ...state.delivery, ...receipt, status: 'sent', sentAt: positiveNow(this.core) };
      state.status = 'completed';
      state.completedAt = positiveNow(this.core);
      state.phase = 'done';
      state.lastError = null;
      this.#touch(state);
    } catch (error) {
      state.delivery = { ...state.delivery, status: 'failed', failedAt: positiveNow(this.core), error: errorSummary(error) };
      state.status = 'delivery_failed';
      state.lastError = errorSummary(error);
      this.#touch(state);
      this.logger?.warn?.(`[meeting-autopilot] minutes delivery failed for ${meetingId}:`, error?.message ?? error);
    }
  }
}

export default MeetingAutopilot;
