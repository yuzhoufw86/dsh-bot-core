/**
 * Host-owned periodic growth review. Unlike the passive turn counter, this
 * worker actually asks the Bot's model to review its own recent, already
 * durable working-memory digests when the configured turn threshold is due.
 * It records only model-authored fields the Bot's growth service validates.
 * A model may decline (reflect:false), and a failed review leaves the review
 * counter due for a later retry rather than inventing a lesson.
 */
const REVIEW_PROMPT = [
  'You are performing a private after-action review for the named Bot. You are not talking to the user.',
  'Use ONLY the evidence snippets below. Never invent an event, feeling, user reaction, promise, or outcome.',
  'Decide whether a concrete, useful and genuinely supported lesson can be recorded. If the evidence is trivial, ambiguous, or insufficient, return {"reflect":false}.',
  'Otherwise return only valid JSON: {"reflect":true,"situation":"what actually happened","response":"what the Bot did","outcome":"what was actually observed, not assumed","lesson":"one small tentative practice to try later"}.',
  'Keep every field first-person, concise and non-defensive. Do not record general traits, diagnoses, credentials or suspicion about user motives.',
].join('\n');

export class GrowthReviewAutopilot {
  #timers = new Map();
  #tasks = new Set();
  #stopped = false;

  constructor(core, { timeoutMs = 45000, debounceMs = 250, complete, logger = core?.logger } = {}) {
    this.core = core;
    this.timeoutMs = timeoutMs;
    this.debounceMs = debounceMs;
    this.complete = complete;
    this.logger = logger;
  }

  /** Queue one due review. Repeated due signals while queued/in flight coalesce. */
  kick(botId) {
    if (this.#stopped || typeof botId !== 'string' || this.#tasks.has(botId) || this.#timers.has(botId)) return false;
    const timer = setTimeout(() => {
      this.#timers.delete(botId);
      const task = this.#review(botId).catch((error) => {
        this.logger?.warn?.(`[growth-review] review deferred for ${botId}:`, error?.message ?? error);
      }).finally(() => { this.#tasks.delete(botId); });
      this.#tasks.add(botId);
      void task;
    }, this.debounceMs);
    timer.unref?.();
    this.#timers.set(botId, timer);
    return true;
  }

  /** Catch up on already-due reviews after a host restart. #review rechecks. */
  resumeDue() {
    if (this.#stopped) return 0;
    let queued = 0;
    for (const bot of this.core.config?.bots ?? []) {
      if (bot?.enabled === false || !bot?.id) continue;
      let review;
      try { review = this.core.growth.readSync(bot.id).review; } catch { continue; }
      const threshold = this.core.growth.config.reflectEveryTurns;
      if (threshold > 0 && review.turnsSinceReflection >= threshold && this.kick(bot.id)) queued += 1;
    }
    return queued;
  }

  async waitForIdle() {
    await new Promise((resolve) => setTimeout(resolve, this.debounceMs + 5));
    while (this.#tasks.size) {
      await Promise.allSettled([...this.#tasks]);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  stop() {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  async #readEvidence(botId) {
    const stm = this.core.shortTermMemory;
    if (!stm?.config?.enabled) return { text: '', entries: 0 };
    await stm.idleCaptures();
    const entries = (await stm.list(botId)).slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 8);
    let body = '';
    let count = 0;
    for (const entry of entries) {
      const line = `- ${String(entry.text).slice(0, 1200)}`;
      if (body.length + line.length > 7000) break;
      body += `${line}\n`;
      count += 1;
    }
    return { text: body.trim(), entries: count };
  }

  async #callModel(bot, evidence, signal) {
    if (this.complete) return this.complete({ bot, evidence, signal });
    const ctx = this.core.ctx;
    const llm = ctx?.get?.('llm') ?? ctx?.llm;
    if (!llm || typeof llm.stream !== 'function') throw new Error('growth review model is unavailable');
    const selected = (ctx?.get?.('agentDefaultModel') ?? ctx?.agentDefaultModel)?.currentSelection?.();
    if (!selected?.provider || !selected?.model) throw new Error('growth review default model is not selected');
    const prompt = `Bot: ${bot.displayName ?? bot.id} (${bot.id})\n\nEvidence from your recent working-memory digests:\n${evidence}\n\nReturn the JSON decision now.`;
    let request = {
      provider: selected.provider, model: selected.model,
      ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      system: REVIEW_PROMPT, purpose: 'bot-growth-review', maxTokens: 700, signal,
    };
    let sawDelta = false;
    let delta = '';
    let block = '';
    const takeChunk = (chunk) => {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') { sawDelta = true; delta += chunk.text; }
      else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') block += chunk.block.text;
    };
    // DSH providers may need their prepared-call config before a direct
    // stream is valid. Match the already-live curator integration rather than
    // assuming every provider accepts the raw default-selection request.
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall({ provider: selected.provider, model: selected.model, maxTokens: request.maxTokens, ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}) }, signal);
      request = { ...(prepared?.config || {}), ...request, ...(prepared?.config?.maxTokens ? { maxTokens: prepared.config.maxTokens } : {}) };
      if (typeof prepared?.stream === 'function') {
        for await (const chunk of prepared.stream(request)) takeChunk(chunk);
        return sawDelta ? delta : block;
      }
    }
    if (typeof llm.stream !== 'function') throw new Error('growth review model stream is unavailable');
    for await (const chunk of llm.stream(request)) takeChunk(chunk);
    return sawDelta ? delta : block;
  }

  async #review(botId) {
    if (this.#stopped) return;
    const bot = this.core.config.bots.find((candidate) => candidate.id === botId);
    if (!bot || bot.enabled === false) return;
    // Re-check the durable counter: another review or a manual reflection may
    // already have reset it while this signal waited in the debounce queue.
    const before = await this.core.growth.read(botId);
    const threshold = this.core.growth.config.reflectEveryTurns;
    if (!threshold || before.review.turnsSinceReflection < threshold) return;
    const evidence = await this.#readEvidence(botId);
    if (!evidence.text) {
      this.logger?.warn?.(`[growth-review] no durable evidence yet for ${botId}; review will retry on a later turn`);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error('growth review timed out')), this.timeoutMs);
    timer.unref?.();
    let raw;
    try { raw = await this.#callModel(bot, evidence.text, abort.signal); } finally { clearTimeout(timer); }
    if (this.#stopped) return;
    const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let decision;
    try { decision = JSON.parse(text); } catch { this.logger?.warn?.(`[growth-review] invalid JSON deferred for ${botId}`); return; }
    if (decision?.reflect !== true) return;
    const { situation, response, outcome, lesson } = decision;
    for (const [field, value] of Object.entries({ situation, response, outcome, lesson })) {
      if (typeof value !== 'string' || !value.trim()) { this.logger?.warn?.(`[growth-review] missing ${field} deferred for ${botId}`); return; }
    }
    await this.core.growth.recordReflection(botId, { trigger: 'periodic', situation, response, outcome, lesson }, {
      channel: 'growth-auto-review', origin: 'model-authored-due-review', evidenceEntries: evidence.entries,
    });
  }
}

export default GrowthReviewAutopilot;
