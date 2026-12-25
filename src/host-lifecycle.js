/**
 * Host lifecycle bridge.
 *
 * dsh-im owns channel accounts and conversation bindings. Its public `dshIm`
 * service exposes no roster-change event, so this bridge derives the complete
 * served roster from the public `listBots()` result. Conversation binding
 * events (`dsh-im/session-pre-bind` / `dsh-im/session-unbind`) are only used as
 * refresh hints; they never grant service by themselves.
 *
 * The bridge is host-only and never model-callable. A failed or malformed
 * roster read leaves the last successful host report untouched: an unknown
 * channel state never promotes an unserved Bot.
 *
 * A successful but empty roster from dsh-im means the host exposes no channel
 * adapter at all (the real `DeliveryService.listBots()` returns [] while its
 * adapter map is empty). The channel service then has no evidence about the
 * native-session Bots this plugin defines itself, so the bridge falls back to
 * the plugin-configuration seed: enabled `config` Bots, plus template Bots an
 * operator explicitly created from scratch through the admin panel, are
 * served; template clones stay unserved, and durable pause/archive always
 * win. Any non-empty roster remains the complete authority and can therefore
 * withdraw service.
 */

/**
 * A Bot owned directly by this plugin rather than imported from a channel
 * account: a configured Bot, or a template Bot whose origin names itself
 * (created via `BotLifecycleRegistry.create`). Clones originate from another
 * Bot and never qualify.
 */
function isHostSeedBot(bot) {
  return (bot.kind === 'config' || (bot.kind === 'template' && bot.origin?.sourceBotId === bot.id))
    && bot.persistedState !== 'archived';
}

export class HostLifecycleBridge {
  #core;
  #logger;
  #disposed = false;
  #service = null;
  #queuedReason = null;
  #draining = false;
  #drainPromise = null;
  #disposers = [];
  #refreshCount = 0;
  #lastReport = null;

  constructor(core, { logger } = {}) {
    this.#core = core;
    this.#logger = logger ?? core.logger ?? console;
  }

  get lastReport() {
    if (!this.#lastReport) return null;
    const report = structuredClone(this.#lastReport);
    if (report.source === 'plugin-config:dsh-im-empty') {
      // The fallback report has no channel roster behind it: its membership
      // is the plugin-configuration seed, so recompute it from the durable
      // registry instead of returning the snapshot taken when it was applied.
      // Otherwise an archive or a template clone made afterwards would leave
      // the observable report naming Bots the seed no longer contains.
      try {
        report.served = this.#core.listBotStatuses()
          .filter((bot) => isHostSeedBot(bot))
          .map((bot) => bot.id);
      } catch {
        // Keep the last applied snapshot if the registry cannot be read now.
      }
    }
    return report;
  }

  /** @param {object} service the public `dshIm` contract object. */
  attachService(service) {
    if (this.#disposed) return this;
    if (!service || typeof service !== 'object' || typeof service.listBots !== 'function') {
      // Compatibility for hosts without the channel service: the lifecycle
      // keeps its plugin-configuration seed report. No host roster exists to
      // contradict it.
      this.#warn('dshIm service does not expose listBots(); roster left unchanged');
      return this;
    }
    if (this.#service === service) return this;
    this.#service = service;
    // Once a channel service that can enumerate its Bots is reachable, the
    // plugin seed is no longer evidence of host service. Withdraw it before
    // the first read so a slow, failing, or malformed first read cannot leave
    // config-named Bots admitted; only a validated roster report (or the
    // empty-roster fallback below) admits them.
    try {
      this.#core.reportHostService([], { source: 'dsh-im:pending' });
    } catch (error) {
      this.#warn(`cannot withdraw the plugin-config report: ${error?.message ?? error}`);
      this.#service = null;
      return this;
    }
    // The service becomes reachable before any conversation event is emitted.
    void this.refresh('service');
    return this;
  }

  attach() {
    if (this.#disposed) return this;
    const ctx = this.#core.ctx;
    for (const event of ['dsh-im/session-pre-bind', 'dsh-im/session-unbind']) {
      if (typeof ctx?.on !== 'function') break;
      try {
        const dispose = ctx.on(event, (payload) => {
          // Synchronous hint only: schedule the roster read; never throw into
          // the emitter or make admission depend on listener ordering.
          if (event === 'dsh-im/session-pre-bind') {
            try { this.#core._workspaceBridge?.handleImPreBind?.(payload); } catch (error) {
              this.#warn(`cannot attribute IM session: ${error?.message ?? error}`);
            }
          }
          void this.refresh(event === 'dsh-im/session-pre-bind' ? 'bind' : 'unbind');
        }, { global: true });
        if (typeof dispose === 'function') this.#disposers.push(dispose);
      } catch (error) {
        this.#warn(`cannot subscribe to ${event}: ${error?.message ?? error}`);
      }
    }
    if (typeof ctx?.inject === 'function') {
      try {
        const maybe = ctx.inject(['dshIm'], (serviceCtx) => {
          if (this.#disposed) return;
          let service;
          try {
            service = typeof serviceCtx?.get === 'function' ? serviceCtx.get('dshIm') : serviceCtx?.dshIm;
          } catch (error) {
            this.#warn(`cannot read dshIm from injection scope: ${error?.message ?? error}`);
            return;
          }
          this.attachService(service);
        });
        if (maybe && typeof maybe.catch === 'function') {
          maybe.catch((error) => this.#warn(`dshIm injection failed: ${error?.message ?? error}`));
        }
      } catch (error) {
        this.#warn(`dshIm injection unavailable: ${error?.message ?? error}`);
      }
    }
    // Fallback for hosts without the inject callback (or when the service is
    // already synchronously reachable): try once after start has returned.
    queueMicrotask(() => {
      if (this.#disposed || this.#service) return;
      let synchronous;
      try { synchronous = this.#core.dshIm; } catch { synchronous = undefined; }
      if (synchronous) this.attachService(synchronous);
    });
    return this;
  }

  /**
   * Queue a roster refresh. Refreshes are serialized and coalesced: several
   * binding hints during one slow roster read produce one follow-up read of
   * the latest state. The returned promise never rejects for channel errors.
   */
  refresh(reason = 'manual') {
    if (this.#disposed) return Promise.resolve({ status: 'disposed' });
    this.#queuedReason = String(reason ?? 'manual').slice(0, 60) || 'manual';
    if (this.#draining) return this.#drainPromise;
    this.#draining = true;
    this.#drainPromise = this.#drain();
    return this.#drainPromise;
  }

  async #drain() {
    try {
      while (this.#queuedReason !== null && !this.#disposed) {
        const reason = this.#queuedReason;
        this.#queuedReason = null;
        await this.#refreshOnce(reason);
      }
    } finally {
      this.#draining = false;
      this.#drainPromise = null;
    }
    return this.lastReport;
  }

  async #refreshOnce(reason) {
    if (this.#disposed) return;
    let service = this.#service;
    if (!service) {
      try { service = this.#core.dshIm; } catch { service = undefined; }
    }
    if (!service || typeof service.listBots !== 'function') return;
    this.#refreshCount += 1;
    let listed;
    try {
      listed = await service.listBots();
    } catch (error) {
      // An unknown roster is not an empty roster: keep the previous report.
      this.#warn(`roster refresh failed (${reason}): ${error?.message ?? error}`);
      return;
    }
    if (this.#disposed) return;
    if (!Array.isArray(listed)) {
      this.#warn(`roster refresh returned a non-array (${reason}); previous roster kept`);
      return;
    }
    const roster = [];
    for (const entry of listed) {
      const botId = typeof entry === 'string' ? entry : entry?.botId;
      if (typeof botId !== 'string' || !botId.trim()) {
        this.#warn(`roster refresh ignored a malformed entry (${reason}); previous roster kept`);
        return;
      }
      roster.push(botId.trim());
    }
    const { ids, ambiguous } = this.mapRoster(roster);
    if (ambiguous.length) {
      this.#warn(`roster had ambiguous Bot id(s): ${ambiguous.join(', ')}; previous roster kept`);
      return;
    }
    if (roster.length === 0) {
      // No channel adapter is exposed, so dsh-im says nothing about Bots that
      // the plugin configuration itself serves in native sessions. Restore
      // that seed instead of treating the vacuous roster as a revocation.
      // Only `config` Bots and operator-created template Bots (whose origin
      // names themselves) qualify: clones never inherit service. Archived
      // records stay out of the roster, while paused ones are reported so
      // that lifting an operator pause makes them served again.
      const source = 'plugin-config:dsh-im-empty';
      let seedIds;
      try {
        seedIds = this.#seedIds();
        this.#core.reportHostService(seedIds, { source });
      } catch (error) {
        this.#warn(`host service report rejected: ${error?.message ?? error}`);
        return;
      }
      this.#lastReport = {
        source,
        reportedAt: this.#core.now(),
        roster: [],
        served: [...seedIds],
        refreshes: this.#refreshCount,
      };
      return;
    }
    const source = `dsh-im:${reason}`.slice(0, 120);
    try {
      this.#core.reportHostService(ids, { source });
    } catch (error) {
      this.#warn(`host service report rejected: ${error?.message ?? error}`);
      return;
    }
    this.#lastReport = {
      source,
      reportedAt: this.#core.now(),
      roster: [...roster],
      served: [...ids],
      refreshes: this.#refreshCount,
    };
  }

  /**
   * Map channel-owned bot ids to this plugin's Bot ids. A roster entry must
   * name exactly one configured Bot, either by its plugin id or its imBotId.
   * `im-` is dsh-im's documented conversation namespace, not a second identity.
   */
  mapRoster(roster) {
    const ids = [];
    const ambiguous = [];
    for (const raw of [...new Set(roster)]) {
      const normalized = raw.startsWith('im-') ? raw.slice(3) : raw;
      const matches = this.#core.config.bots.filter((bot) => (
        raw === bot.imBotId || raw === bot.id || normalized === bot.imBotId || normalized === bot.id
      ));
      if (matches.length > 1) {
        ambiguous.push(raw);
        continue;
      }
      if (matches.length === 1) ids.push(matches[0].id);
    }
    return { ids: [...new Set(ids)], ambiguous };
  }

  #seedIds() {
    return this.#core.listBotStatuses()
      .filter((bot) => isHostSeedBot(bot))
      .map((bot) => bot.id);
  }

  #warn(message) {
    try { this.#logger?.warn?.(`[bot-core] ${message}`); } catch { /* logging must not break admission */ }
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#queuedReason = null;
    this.#service = null;
    for (const dispose of this.#disposers.splice(0).reverse()) {
      try { if (typeof dispose === 'function') dispose(); } catch { /* scope already gone */ }
    }
  }
}
