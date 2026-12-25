/**
 * Per-Bot workspace bridge.
 *
 * dsh-bot-core owns each Bot's logical workspace (persisted in its lifecycle
 * registry). Native DSH owns the working directory of an Agent's Session.
 * This bridge connects the two through public DSH surfaces only:
 *
 *  - when a native Agent is created (fresh, resumed, cleared or compacted),
 *    the bridge resolves which configured Bot owns that Session using the
 *    existing attribution rules (explicit session binding first, then dsh-im's
 *    public synchronous conversation description, failing closed on ambiguity);
 *  - the Bot's workspace directory is created if missing;
 *  - when the host offers the `workingDirectory` service and the Session is
 *    not already there, the bridge commits the Bot workspace as that Session's
 *    working directory, so the Bot's tools, shell and prompt context resolve
 *    inside its own directory instead of the shared workspace.
 *
 * Unbound sessions are never touched. A Bot without a resolved workspace is
 * skipped. Failures are logged and swallowed: a workspace move must never
 * break Agent creation or a host that does not expose the service.
 *
 * Scope limits: this is application-level separation of directories for Bot
 * Sessions, not a security sandbox. Hosts without the workingDirectory
 * service, external processes spawned with an explicit cwd, and sessions that
 * are later moved by a host operator keep native semantics.
 */
import { mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';

function sameDirectory(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  let a;
  let b;
  try {
    a = resolve(left);
    b = resolve(right);
  } catch {
    return false;
  }
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

export class BotWorkspaceBridge {
  #core;
  #logger;
  #disposed = false;
  #disposers = [];
  #warned = new Set();
  #scheduled = new Set();
  #workingDirectory = null;
  #applied = new Map();
  #workspaceRegistry = null;
  #workspaceMappings = new Map();
  #reconcilePromise = null;
  #reconcileAgain = false;

  constructor(core, { logger } = {}) {
    this.#core = core;
    this.#logger = logger ?? core?.logger ?? console;
  }

  /**
   * Subscribe to native Agent creation and inspect any already-live Agents
   * once both the agent registry and the working-directory service exist.
   * Safe to call on hosts that expose only part of the native surface.
   */
  attach() {
    if (this.#disposed) return this;
    const ctx = this.#core?.ctx;
    if (typeof ctx?.on === 'function') {
      try {
        // Returning the promise lets the host's serial creation listeners wait
        // for the directory move before the Session starts; applyToAgent never
        // rejects, so a workspace failure cannot fail Agent creation.
        const dispose = ctx.on('agent/created', (payload) => this.applyToAgent(payload), { global: true });
        if (typeof dispose === 'function') this.#disposers.push(dispose);
      } catch (error) {
        this.#warn(`cannot subscribe to agent/created: ${error?.message ?? error}`);
      }
    }
    if (typeof ctx?.inject === 'function') {
      try {
        const maybe = ctx.inject(['agents', 'workingDirectory'], (scope) => {
          if (this.#disposed) return;
          try {
            const read = (name) => (typeof scope?.get === 'function' ? scope.get(name) : scope?.[name]);
            const workingDirectory = read('workingDirectory');
            if (workingDirectory) this.#workingDirectory = workingDirectory;
            const agents = read('agents');
            if (agents && typeof agents.list === 'function') {
              for (const agent of agents.list()) void this.applyToAgent(agent);
            }
          } catch (error) {
            this.#warn(`cannot inspect live Agents: ${error?.message ?? error}`);
          }
        });
        if (maybe && typeof maybe.catch === 'function') {
          maybe.catch((error) => this.#warn(`workingDirectory injection failed: ${error?.message ?? error}`));
        }
      } catch (error) {
        this.#warn(`cannot inject workingDirectory: ${error?.message ?? error}`);
      }
    }
    // Native workspaces are what the desktop sidebar actually renders. Merely
    // setting an Agent cwd is not enough: the Bot directory must also be a
    // registered Workspace, and its members must carry a durable Bot binding.
    const registryNow = (() => {
      try { return typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined; } catch { return undefined; }
    })();
    if (registryNow) {
      this.#workspaceRegistry = registryNow;
      void this.reconcileWorkspaces('attach');
    }
    if (typeof ctx?.inject === 'function') {
      try {
        const maybe = ctx.inject(['workspaceRegistry'], (scope) => {
          if (this.#disposed) return;
          try {
            const read = (name) => (typeof scope?.get === 'function' ? scope.get(name) : scope?.[name]);
            const registry = read('workspaceRegistry');
            if (!registry) return;
            this.#workspaceRegistry = registry;
            void this.reconcileWorkspaces('service-ready');
          } catch (error) {
            this.#warn(`cannot inspect native workspaces: ${error?.message ?? error}`);
          }
        });
        if (maybe && typeof maybe.catch === 'function') {
          maybe.catch((error) => this.#warn(`workspaceRegistry injection failed: ${error?.message ?? error}`));
        }
      } catch (error) {
        this.#warn(`cannot inject workspaceRegistry: ${error?.message ?? error}`);
      }
    }
    return this;
  }

  /**
   * Called by HostLifecycleBridge's single dsh-im/session-pre-bind listener.
   * dsh-im emits it synchronously after committing the chat's chosen session
   * and before creating a brand-new native session, so this binding is already
   * durable when agent/created and the runtime-policy bridge run.
   */
  handleImPreBind(payload) {
    if (this.#disposed || !payload || typeof payload !== 'object') return;
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    const rawBotId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
    if (!sessionId || !rawBotId) return;
    const candidates = [...new Set([rawBotId, rawBotId.startsWith('im-') ? rawBotId.slice(3) : rawBotId])];
    const matches = (this.#core.config?.bots ?? []).filter((bot) => (
      candidates.includes(bot?.imBotId) || candidates.includes(bot?.id)
    ));
    if (matches.length !== 1) {
      this.#warnOnce(`im-match:${rawBotId}`, `dsh-im bot ${rawBotId} does not uniquely identify a BotCore Bot; session ${sessionId} remains unbound`);
      return;
    }
    const bot = matches[0];
    const existing = this.#core.config?.bindings?.[sessionId];
    if (existing && existing !== bot.id) {
      this.#warnOnce(`im-existing:${sessionId}`, `dsh-im attempted to bind session ${sessionId} to ${bot.id}, but it is already bound to ${existing}; keeping the explicit binding`);
      return;
    }
    try {
      this.#core.bindSession(sessionId, bot.id);
      const mapped = this.#workspaceMappings.get(bot.id);
      if (mapped && !mapped.sessions.includes(sessionId)) mapped.sessions.push(sessionId);
    } catch (error) {
      this.#warnOnce(`im-bind:${sessionId}`, `cannot bind IM session ${sessionId} to Bot ${bot.id}: ${error?.message ?? error}`);
    }
  }

  /**
   * Make every configured Bot's directory a native Workspace (idempotent) and
   * persistently attribute existing members to that Bot. Native DSH then owns
   * the visible sidebar, new-session, rename, archive and ordering interfaces;
   * BotCore owns the Bot identity and permission policy.
   */
  async reconcileWorkspaces(reason = 'sync') {
    if (this.#disposed) return [];
    const registry = this.#workspaceRegistry ?? (() => {
      try { return typeof this.#core?.ctx?.get === 'function' ? this.#core.ctx.get('workspaceRegistry') : undefined; } catch { return undefined; }
    })();
    if (!registry || typeof registry.create !== 'function' || typeof registry.resolveByPath !== 'function'
        || typeof registry.list !== 'function') return [];
    this.#workspaceRegistry = registry;
    if (this.#reconcilePromise) {
      // A Bot may be created or re-assigned while an earlier pass is awaiting
      // the registry. Fold that request into one final pass instead of
      // silently leaving the new Workspace until a later UI action.
      this.#reconcileAgain = true;
      return this.#reconcilePromise;
    }
    this.#reconcilePromise = (async () => {
      const outcomes = [];
      do {
        this.#reconcileAgain = false;
        outcomes.length = 0;
        const bots = Array.isArray(this.#core?.config?.bots) ? this.#core.config.bots : [];
        for (const bot of bots) {
          if (this.#disposed) break;
          const directory = typeof bot?.workspace === 'string' ? bot.workspace.trim() : '';
          if (!bot?.id || !directory) continue;
          let workspacePath;
          try { workspacePath = resolve(directory); mkdirSync(workspacePath, { recursive: true }); } catch (error) {
            this.#warnOnce(`native-mkdir:${bot.id}`, `cannot prepare workspace ${directory} for Bot ${bot.id}: ${error?.message ?? error}`);
            continue;
          }
          const title = typeof bot.displayName === 'string' && bot.displayName.trim() ? bot.displayName.trim() : bot.id;
          try {
            let workspace = await registry.resolveByPath(workspacePath);
            if (!workspace) workspace = await registry.create(workspacePath, title);
            if (!workspace?.id) throw new Error('workspace registry returned no id');
            // A Bot's workspace title should identify the Bot. Preserve an
            // operator-chosen unrelated title; only replace the old path-like
            // defaults (id / directory basename).
            const oldTitle = typeof workspace.title === 'string' ? workspace.title : '';
            if (title !== oldTitle && typeof workspace.setTitle === 'function'
                && (!oldTitle || oldTitle === bot.id || oldTitle === basename(workspacePath))) {
              try { await workspace.setTitle(title); } catch (error) {
                this.#warnOnce(`title:${bot.id}`, `cannot title native workspace for Bot ${bot.id}: ${error?.message ?? error}`);
              }
            }
            const mapped = { botId: bot.id, workspaceId: workspace.id, path: workspacePath, title, sessions: [] };
            this.#workspaceMappings.set(bot.id, mapped);
          } catch (error) {
            this.#warnOnce(`native:${bot.id}`, `cannot reconcile native workspace for Bot ${bot.id}: ${error?.message ?? error}`);
          }
        }
        // First adopt unclaimed native members, as before. Then reconcile the
        // stronger explicit BotCore bindings against native ownership. A
        // Session bound to a Bot must be visible under that Bot's Workspace,
        // including historical rows that an older build left in the shared
        // Workspace while changing only their working directory.
        for (const bot of bots) {
          if (this.#disposed) break;
          const mapped = this.#workspaceMappings.get(bot.id);
          if (!mapped) continue;
          const workspace = registry.list().find((candidate) => candidate?.id === mapped.workspaceId);
          if (!workspace) continue;
          mapped.sessions = [];
          // Native owns membership; BotCore needs the same identity for
          // runtime permissions, memory tools and delivery. Bind only
          // unclaimed sessions, never steal another Bot's explicit binding.
          const members = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [];
          for (const sessionId of members) {
            if (typeof sessionId !== 'string' || !sessionId) continue;
            try {
              const existing = this.#core.botForSession(sessionId);
              if (existing && existing.id !== bot.id) continue;
              // Persist even a known seed: config may carry an older binding
              // the durable runtime overlay did not yet have. The call is
              // intentionally idempotent.
              this.#core.bindSession(sessionId, bot.id);
              mapped.sessions.push(sessionId);
            } catch (error) {
              this.#warnOnce(`adopt:${bot.id}:${sessionId}`, `cannot attribute native session ${sessionId} to Bot ${bot.id}: ${error?.message ?? error}`);
            }
          }
        }
        let bindings = [];
        try {
          bindings = typeof this.#core?.listBindings === 'function' ? this.#core.listBindings() : [];
        } catch (error) {
          this.#warn(`cannot read Bot bindings to reconcile Workspaces: ${error?.message ?? error}`);
        }
        for (const binding of bindings) {
          if (this.#disposed) break;
          const sessionId = typeof binding?.sessionId === 'string' ? binding.sessionId : '';
          const mapped = this.#workspaceMappings.get(binding?.botId);
          if (!sessionId || !mapped) continue;
          try {
            const workspaces = registry.list();
            const target = workspaces.find((candidate) => candidate?.id === mapped.workspaceId);
            if (!target) continue;
            const targetMembers = Array.isArray(target.sessionIds) ? target.sessionIds : [];
            if (targetMembers.includes(sessionId)) {
              if (!mapped.sessions.includes(sessionId)) mapped.sessions.push(sessionId);
              continue;
            }
            if (typeof target.attachSession !== 'function') continue;
            const previousOwners = workspaces.filter((candidate) => (
              candidate?.id !== target.id
              && Array.isArray(candidate?.sessionIds)
              && candidate.sessionIds.includes(sessionId)
            ));
            const detached = [];
            try {
              // The public native surface permits one owning Workspace.
              // Detach first, then attach to the explicit Bot workspace. If
              // attaching fails, put the Session back where it was.
              for (const owner of previousOwners) {
                await owner.detachSession(sessionId);
                detached.push(owner);
              }
              await target.attachSession(sessionId);
            } catch (error) {
              for (const owner of [...detached].reverse()) {
                try { await owner.attachSession(sessionId); } catch (restoreError) {
                  this.#warn(`cannot restore session ${sessionId} to native Workspace ${owner.id}: ${restoreError?.message ?? restoreError}`);
                }
              }
              this.#warnOnce(`migrate:${mapped.botId}:${sessionId}`, `cannot place session ${sessionId} in Workspace ${mapped.workspaceId} for Bot ${mapped.botId}: ${error?.message ?? error}`);
              continue;
            }
            for (const owner of detached) {
              const previous = [...this.#workspaceMappings.values()].find((entry) => entry.workspaceId === owner.id);
              if (previous) previous.sessions = previous.sessions.filter((id) => id !== sessionId);
            }
            if (!mapped.sessions.includes(sessionId)) mapped.sessions.push(sessionId);
          } catch (error) {
            this.#warnOnce(`migrate:${mapped.botId}:${sessionId}`, `cannot reconcile membership for session ${sessionId} and Bot ${mapped.botId}: ${error?.message ?? error}`);
          }
        }
        if (this.#disposed) break;
        for (const mapped of this.#workspaceMappings.values()) outcomes.push({ ...mapped, sessions: [...mapped.sessions] });
      } while (this.#reconcileAgain && !this.#disposed);
      return outcomes;
    })();
    try { return await this.#reconcilePromise; } finally { this.#reconcilePromise = null; }
  }

  /**
   * Apply the owning Bot's workspace to one native Agent. Never throws or
   * rejects: the returned promise always resolves, so it is safe to return to
   * an event emitter that awaits creation listeners.
   */
  async applyToAgent(payload) {
    const agent = payload?.agent ?? payload;
    if (this.#disposed || !agent || typeof agent !== 'object' || this.#scheduled.has(agent)) return;
    this.#scheduled.add(agent);
    try {
      const sessionId = agent.session?.id;
      if (typeof sessionId !== 'string' || !sessionId) return;
      let bot;
      try {
        bot = this.#core?.botForSession?.(sessionId);
      } catch (error) {
        this.#warn(`cannot resolve Bot for session ${sessionId}: ${error?.message ?? error}`);
        return;
      }
      // A native Workspace created from the desktop sidebar has no BotCore
      // binding yet. Its starting directory is already the Bot's directory;
      // use that objective native fact to claim it before the first model turn.
      // No directory match means an ordinary unbound session, which is left
      // completely untouched.
      if (!bot && typeof this.#core?.bindSession === 'function') {
        let startingDirectory;
        try {
          const directoryService = this.#workingDirectory
            ?? (typeof this.#core?.ctx?.get === 'function' ? this.#core.ctx.get('workingDirectory') : undefined);
          if (typeof directoryService?.get === 'function') startingDirectory = directoryService.get(agent.session);
        } catch { /* attribution falls through to unbound */ }
        if (!startingDirectory && typeof agent.cwd === 'string') startingDirectory = agent.cwd;
        if (typeof startingDirectory === 'string' && startingDirectory) {
          const candidates = (this.#core.config?.bots ?? []).filter((candidate) => (
            typeof candidate?.workspace === 'string' && sameDirectory(candidate.workspace, startingDirectory)
          ));
          if (candidates.length === 1) {
            try {
              this.#core.bindSession(sessionId, candidates[0].id);
              bot = candidates[0];
            } catch (error) {
              this.#warnOnce(`claim:${sessionId}`, `cannot attribute new native session ${sessionId}: ${error?.message ?? error}`);
            }
          }
        }
      }
      const workspace = typeof bot?.workspace === 'string' ? bot.workspace.trim() : '';
      if (!workspace) return;
      try {
        mkdirSync(workspace, { recursive: true });
      } catch (error) {
        this.#warnOnce(`mkdir:${bot.id}:${workspace}`, `cannot create workspace ${workspace} for Bot ${bot.id}: ${error?.message ?? error}`);
        return;
      }
      let workingDirectory = this.#workingDirectory;
      if (!workingDirectory) {
        try {
          workingDirectory = typeof this.#core?.ctx?.get === 'function' ? this.#core.ctx.get('workingDirectory') : undefined;
        } catch (error) {
          this.#warn(`cannot read workingDirectory service: ${error?.message ?? error}`);
          return;
        }
      }
      if (!workingDirectory || typeof workingDirectory.set !== 'function') return;
      let current;
      if (typeof workingDirectory.get === 'function') {
        try {
          current = workingDirectory.get(agent.session);
        } catch (error) {
          this.#warnOnce(`get:${bot.id}:${sessionId}`, `cannot read current directory for session ${sessionId}: ${error?.message ?? error}`);
          current = undefined;
        }
      }
      if (sameDirectory(current, workspace)) {
        this.#applied.set(sessionId, { botId: bot.id, workspace, changed: false });
        return;
      }
      try {
        const committed = await workingDirectory.set(agent, workspace);
        this.#applied.set(sessionId, {
          botId: bot.id,
          workspace: typeof committed === 'string' && committed ? committed : workspace,
          changed: true,
        });
      } catch (error) {
        this.#warnOnce(`set:${bot.id}:${sessionId}`, `cannot move session ${sessionId} to workspace ${workspace}: ${error?.message ?? error}`);
      }
    } catch (error) {
      this.#warn(`workspace application failed: ${error?.message ?? error}`);
    } finally {
      this.#scheduled.delete(agent);
    }
  }

  /** Read-only diagnostics: last observed directory decision per Session. */
  report() {
    return [...this.#applied.entries()].map(([sessionId, value]) => ({ sessionId, ...value }));
  }

  /** Read-only native Workspace mapping for the operator panel/diagnostics. */
  workspaceReport() {
    return [...this.#workspaceMappings.values()].map((entry) => ({
      botId: entry.botId, workspaceId: entry.workspaceId, path: entry.path,
      title: entry.title, sessions: [...entry.sessions],
    }));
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
    this.#workingDirectory = null;
    this.#workspaceRegistry = null;
    for (const dispose of this.#disposers.splice(0).reverse()) {
      try { if (typeof dispose === 'function') dispose(); } catch { /* scope already gone */ }
    }
  }
}

export default BotWorkspaceBridge;
