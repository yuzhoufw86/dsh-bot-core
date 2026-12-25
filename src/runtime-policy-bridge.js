/**
 * Apply a Bot's operator-owned runtime policy to its native sessions.
 *
 * Permission presets are durable Session facts. This bridge changes them only
 * for sessions attributed to a Bot through BotCore's public attribution path;
 * unbound sessions and the application's global default are never touched.
 * The preset is applied during Agent creation, before its first model turn.
 * The host's canonical permission service remains the authority for valid
 * preset names and for the native events/knobs it records.
 */
export class BotRuntimePolicyBridge {
  #core;
  #logger;
  #disposed = false;
  #disposers = [];
  #warned = new Set();
  #scheduled = new Set();
  #permission = null;
  #agents = null;
  #applied = new Map();

  constructor(core, { logger } = {}) {
    this.#core = core;
    this.#logger = logger ?? core?.logger ?? console;
  }

  attach() {
    if (this.#disposed) return this;
    const ctx = this.#core?.ctx;
    if (typeof ctx?.on === 'function') {
      try {
        // Returning this promise lets native creation listeners wait until the
        // durable permission preset is committed. applyToAgent never rejects.
        const dispose = ctx.on('agent/created', (payload) => this.applyToAgent(payload), { global: true });
        if (typeof dispose === 'function') this.#disposers.push(dispose);
      } catch (error) {
        this.#warn(`cannot subscribe to agent/created: ${error?.message ?? error}`);
      }
    }
    if (typeof ctx?.inject === 'function') {
      try {
        const maybe = ctx.inject(['agents', 'permissionPresets'], (scope) => {
          if (this.#disposed) return;
          try {
            const read = (name) => (typeof scope?.get === 'function' ? scope.get(name) : scope?.[name]);
            this.#permission = read('permissionPresets') ?? null;
            this.#agents = read('agents') ?? null;
            if (this.#agents && typeof this.#agents.list === 'function') {
              for (const agent of this.#agents.list()) void this.applyToAgent(agent);
            }
          } catch (error) {
            this.#warn(`cannot inspect runtime policy services: ${error?.message ?? error}`);
          }
        });
        if (maybe && typeof maybe.catch === 'function') {
          maybe.catch((error) => this.#warn(`permissionPresets injection failed: ${error?.message ?? error}`));
        }
      } catch (error) {
        this.#warn(`cannot inject permissionPresets: ${error?.message ?? error}`);
      }
    }
    return this;
  }

  /** Never rejects, so a policy problem cannot fail Agent creation. */
  async applyToAgent(payload) {
    const agent = payload?.agent ?? payload;
    if (this.#disposed || !agent || typeof agent !== 'object' || this.#scheduled.has(agent)) return;
    this.#scheduled.add(agent);
    try {
      const sessionId = agent.session?.id;
      if (typeof sessionId !== 'string' || !sessionId) return;
      let bot;
      try { bot = this.#core?.botForSession?.(sessionId); } catch (error) {
        this.#warnOnce(`lookup:${sessionId}`, `cannot attribute session ${sessionId}: ${error?.message ?? error}`);
        return;
      }
      if (!bot?.id) return;
      let policy;
      try { policy = this.#core.runtimePolicyFor(bot.id); } catch (error) {
        this.#warnOnce(`policy:${bot.id}`, `cannot read runtime policy for Bot ${bot.id}: ${error?.message ?? error}`);
        return;
      }
      const desired = policy.permissionPreset;
      if (typeof desired !== 'string' || !desired) return;
      const permission = this.#permission ?? this.#read('permissionPresets');
      if (!permission || !agent.session) return;
      let current;
      if (typeof permission.current === 'function') {
        try { current = permission.current(agent.session); } catch (error) {
          this.#warnOnce(`current:${bot.id}:${sessionId}`, `cannot read permission preset for session ${sessionId}: ${error?.message ?? error}`);
          return;
        }
      }
      if (current === desired) {
        this.#applied.set(sessionId, { botId: bot.id, preset: desired, changed: false });
        return;
      }
      try {
        // A Bot policy is an operator-owned initial condition, not a user
        // switching permissions in an open chat. Use permissionPresets.set():
        // it records the canonical permission/preset + knob events directly.
        // Do not call approval.setPolicy() here: that method injects a
        // user-role "The user changed..." message for the next model step.
        // During session creation no turn is open yet; injecting that message
        // aborts dsh-im's initial prompt submission before it is accepted and
        // leaves an empty session with only the synthetic policy notice.
        // `apply(session, name, setApproval)` is the lower-level switch used by
        // callers that intentionally want live Agent notification.
        if (typeof permission.set === 'function') {
          await permission.set(agent.session, desired);
        } else {
          this.#warnOnce('unsupported', 'permissionPresets exposes no set() for initial Bot policy');
          return;
        }
        const after = typeof permission.current === 'function' ? permission.current(agent.session) : desired;
        if (after !== desired) {
          this.#warnOnce(`mismatch:${bot.id}:${desired}:${after}`, `permission preset for ${sessionId} remained ${after}; wanted ${desired}`);
        }
        this.#applied.set(sessionId, { botId: bot.id, preset: after ?? desired, changed: true });
      } catch (error) {
        this.#warnOnce(`apply:${bot.id}:${desired}`, `cannot apply permission preset ${desired} to session ${sessionId}: ${error?.message ?? error}`);
      }
    } catch (error) {
      this.#warn(`runtime policy application failed: ${error?.message ?? error}`);
    } finally {
      this.#scheduled.delete(agent);
    }
  }

  /** Re-check live Agents after an operator changes a Bot's policy. */
  async reapplyAll() {
    if (this.#disposed || !this.#agents || typeof this.#agents.list !== 'function') return;
    for (const agent of this.#agents.list()) await this.applyToAgent(agent);
  }

  report() {
    return [...this.#applied.entries()].map(([sessionId, value]) => ({ sessionId, ...value }));
  }

  #read(name) {
    try {
      return typeof this.#core?.ctx?.get === 'function' ? this.#core.ctx.get(name) : this.#core?.ctx?.[name];
    } catch { return undefined; }
  }

  #warnOnce(key, message) {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#warn(message);
  }

  #warn(message) {
    try { this.#logger?.warn?.(`[bot-core] ${message}`); } catch { /* logging must never break Agent creation */ }
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#permission = null;
    this.#agents = null;
    for (const dispose of this.#disposers.splice(0).reverse()) {
      try { if (typeof dispose === 'function') dispose(); } catch { /* scope already gone */ }
    }
  }
}

export default BotRuntimePolicyBridge;
