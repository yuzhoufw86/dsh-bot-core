import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';
import { defaultBotsRoot, defaultWorkspaceFor, normalizeWorkspacePath } from '../src/lifecycle.js';

/** Minimal public host surface: tools, system prompt, get/on/inject, dshIm. */
class EventHost {
  constructor({ services = {} } = {}) {
    this.listeners = new Map();
    this.services = new Map(Object.entries(services));
    this.dependencies = new Map();
    this.tools = { registered: new Map(), register: (tool) => { this.tools.registered.set(tool.name, tool); return () => this.tools.registered.delete(tool.name); } };
    this.systemPrompt = { context: (entry) => { this.promptContext = entry; return () => { this.promptContext = null; }; } };
    this.warnings = [];
    this.logger = { info() {}, warn: (...args) => this.warnings.push(args.join(' ')) };
    this.disposers = [];
  }
  effect(factory) { this.disposers.push(factory()); }
  get(name) { return this.services.get(name); }
  on(event, listener, options) {
    const list = this.listeners.get(event) ?? [];
    list.push({ listener, options });
    this.listeners.set(event, list);
    return () => this.listeners.set(event, (this.listeners.get(event) ?? []).filter((entry) => entry.listener !== listener));
  }
  /** Mirrors the native serial creation listener: awaits async listeners in order. */
  async emitSerial(event, payload) {
    const results = [];
    for (const { listener } of [...(this.listeners.get(event) ?? [])]) results.push(await listener(payload));
    return results;
  }
  attachDependencies(callback) {
    const deps = this.dependencies.get(callback);
    if (!deps) return;
    if (deps.every((name) => this.services.has(name))) {
      callback({ get: (name) => this.services.get(name), dshIm: this.services.get('dshIm') });
    }
  }
  inject(deps, callback) {
    this.dependencies.set(callback, deps);
    this.attachDependencies(callback);
    return Promise.resolve();
  }
  async provide(name, service) {
    this.services.set(name, service);
    for (const [callback, deps] of this.dependencies) if (deps.includes(name)) this.attachDependencies(callback);
    await new Promise((r) => setImmediate(r));
  }
  dispose() {
    for (const dispose of this.disposers.splice(0)) dispose?.();
    this.listeners.clear();
  }
}

function rawBots() {
  return [
    { id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'ALICE CHARTER' },
    { id: 'bob', imBotId: 'bob-im', displayName: 'Bob', charter: 'BOB CHARTER' },
  ];
}

async function makeCore(t, { bots = rawBots(), bindings = { 'session-alice': 'alice', 'session-bob': 'bob' } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-ws-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = new EventHost();
  const config = resolveConfig({ storeRoot: root, bots, bindings });
  const store = new MemoryStore({ root });
  const core = new BotCore({ ctx: host, config, store, logger: host.logger }).start();
  t.after(() => { core.dispose(); host.dispose(); });
  return { root, host, core };
}

/** Fake native WorkingDirectoryService with the real observables. */
function fakeWorkingDirectory(initial = {}) {
  const cwd = new Map(Object.entries(initial));
  return {
    cwd,
    calls: [],
    failWith: null,
    async set(agent, path) {
      this.calls.push({ agent, path });
      if (this.failWith) throw this.failWith;
      if (!fs.statSync(path).isDirectory()) throw new Error(`working-directory: directory does not exist: ${JSON.stringify(path)}`);
      cwd.set(agent.session.id, resolve(path));
      return resolve(path);
    },
    get(session) { return cwd.get(session.id) ?? 'D:\\shared'; },
  };
}

function fakeAgent(sessionId) {
  return { id: sessionId, session: { id: sessionId }, ctx: {} };
}

/** Public native workspaceRegistry surface used by the Bot workbench bridge. */
class FakeWorkspaceRegistry {
  constructor() { this.items = []; this.nextId = 1; this.operations = []; this.rejectAttach = null; }
  async resolveByPath(directory) {
    return this.items.find((workspace) => resolve(workspace.path) === resolve(directory));
  }
  async create(directory, title) {
    const registry = this;
    const workspace = {
      id: `native-workspace-${this.nextId++}`, path: resolve(directory),
      title: title ?? directory.split(/[\\/]/u).at(-1), sessionIds: [],
      async setTitle(next) { this.title = next; },
      async attachSession(sessionId) {
        if (registry.rejectAttach?.(this, sessionId)) throw new Error(`refused attach ${sessionId}`);
        for (const other of registry.items) {
          if (other !== this && other.sessionIds.includes(sessionId)) throw new Error(`session ${sessionId} is owned by ${other.id}`);
        }
        if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId);
        registry.operations.push({ type: 'attach', workspaceId: this.id, sessionId });
      },
      async detachSession(sessionId) {
        this.sessionIds = this.sessionIds.filter((candidate) => candidate !== sessionId);
        registry.operations.push({ type: 'detach', workspaceId: this.id, sessionId });
      },
    };
    this.items.push(workspace);
    return workspace;
  }
  list() { return [...this.items]; }
}

async function waitUntil(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('native Workspaces for every Bot appear automatically and existing members receive durable attribution', async (t) => {
  const { host, core } = await makeCore(t);
  const registry = new FakeWorkspaceRegistry();
  const aliceDirectory = core.botStatus('alice').workspace;
  fs.mkdirSync(aliceDirectory, { recursive: true });
  // An unclaimed session already sits in Alice's native workspace (for example
  // one created from the desktop sidebar before a host restart).
  const existing = await registry.create(aliceDirectory, 'alice');
  existing.sessionIds.push('session-native-existing', 'session-bob');
  await host.provide('workspaceRegistry', registry);
  await waitUntil(() => core.nativeWorkspaceReport.length === 2, 'native workspace mappings');
  assert.deepEqual(registry.list().map((workspace) => workspace.title), ['Alice', 'Bob']);
  assert.equal(core.botForSession('session-native-existing').id, 'alice');
  assert.equal(core.runtime.bindings()['session-native-existing'], 'alice');
  // An explicit existing binding is never stolen just because the session was
  // grouped in another Bot's native directory.
  assert.equal(core.botForSession('session-bob').id, 'bob');
  assert.equal(core.nativeWorkspaceReport.find((entry) => entry.botId === 'alice').workspaceId,
    existing.id);
});

test('explicit Bot bindings repair stale native membership and place ungrouped bound sessions', async (t) => {
  const { host, core, root } = await makeCore(t, {
    bindings: { 'session-old': 'alice', 'session-bob': 'bob', 'session-ungrouped': 'alice' },
  });
  const registry = new FakeWorkspaceRegistry();
  const shared = await registry.create(join(root, 'shared'), 'Shared');
  shared.sessionIds.push('session-old', 'session-bob', 'session-unrelated');
  await host.provide('workspaceRegistry', registry);
  await waitUntil(() => core.nativeWorkspaceReport.length === 2, 'native workspace mappings');
  const alice = registry.items.find((workspace) => workspace.title === 'Alice');
  const bob = registry.items.find((workspace) => workspace.title === 'Bob');
  assert.equal(alice.sessionIds.includes('session-old'), true, 'stale bound session moves from shared to Alice');
  assert.equal(alice.sessionIds.includes('session-ungrouped'), true, 'ungrouped bound session enters Alice');
  assert.equal(bob.sessionIds.includes('session-bob'), true, 'another workspace does not keep Bob bound session');
  assert.deepEqual(shared.sessionIds, ['session-unrelated'], 'unbound native members are never touched');
  assert.deepEqual(new Set(core.nativeWorkspaceReport.find((entry) => entry.botId === 'alice').sessions),
    new Set(['session-old', 'session-ungrouped']));
  assert.deepEqual(core.nativeWorkspaceReport.find((entry) => entry.botId === 'bob').sessions, ['session-bob']);
  assert.equal(core.botForSession('session-old').id, 'alice');
  assert.ok(core.listBindings().some((binding) => binding.sessionId === 'session-old' && binding.botId === 'alice'));
});

test('a failed bound-session placement restores the original native workspace and reports the failure', async (t) => {
  const { host, core, root } = await makeCore(t, { bindings: { 'session-fragile': 'alice' } });
  const registry = new FakeWorkspaceRegistry();
  const shared = await registry.create(join(root, 'shared'), 'Shared');
  shared.sessionIds.push('session-fragile');
  registry.rejectAttach = (workspace, sessionId) => workspace.title === 'Alice' && sessionId === 'session-fragile';
  await host.provide('workspaceRegistry', registry);
  await waitUntil(() => host.warnings.some((line) => /cannot place session session-fragile/.test(line)), 'placement failure warning');
  assert.deepEqual(shared.sessionIds, ['session-fragile'], 'the source Workspace is restored after failed attach');
  const alice = registry.items.find((workspace) => workspace.title === 'Alice');
  assert.equal(alice.sessionIds.includes('session-fragile'), false);
  assert.equal(core.botForSession('session-fragile').id, 'alice', 'the explicit Bot binding is not discarded by a native placement failure');
});

test('a new native session whose starting directory is a Bot workspace is claimed before its first turn', async (t) => {
  const { host, core } = await makeCore(t, { bindings: {} });
  const aliceDirectory = core.botStatus('alice').workspace;
  fs.mkdirSync(aliceDirectory, { recursive: true });
  const workingDirectory = fakeWorkingDirectory({ 'session-new': aliceDirectory });
  await host.provide('agents', { list: () => [] });
  await host.provide('workingDirectory', workingDirectory);
  const agent = fakeAgent('session-new');
  await host.emitSerial('agent/created', { agent });
  assert.equal(core.botForSession('session-new').id, 'alice');
  assert.equal(core.runtime.bindings()['session-new'], 'alice');
  assert.deepEqual(core._workspaceBridge.report(), [
    { sessionId: 'session-new', botId: 'alice', workspace: aliceDirectory, changed: false },
  ]);

  // A session in an unrelated directory stays unbound and is never moved.
  const outside = fakeAgent('session-outside');
  workingDirectory.cwd.set('session-outside', join(core.store.root, 'not-a-bot'));
  await host.emitSerial('agent/created', { agent: outside });
  assert.equal(core.botForSession('session-outside'), undefined);
  assert.equal(workingDirectory.calls.some((call) => call.agent === outside), false);
});

test('a dsh-im pre-bind event durably attributes its new chat session and never replaces an explicit binding', async (t) => {
  const { host, core } = await makeCore(t, { bindings: { 'session-explicit': 'bob' } });
  assert.equal(typeof core._workspaceBridge.handleImPreBind, 'function');
  const listeners = host.listeners.get('dsh-im/session-pre-bind');
  assert.equal(listeners.length, 1, 'one host-lifecycle listener owns the event');
  for (const { listener } of listeners) {
    listener({ channel: 'feishu', conversationKey: 'p2p:u1', botId: 'alice-im', sessionId: 'session-feishu-new' });
    listener({ channel: 'feishu', conversationKey: 'p2p:u2', botId: 'bob-im', sessionId: 'session-explicit' });
  }
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(core.botForSession('session-feishu-new').id, 'alice');
  assert.equal(core.runtime.bindings()['session-feishu-new'], 'alice');
  assert.equal(core.botForSession('session-explicit').id, 'bob');
  assert.equal(core.runtime.bindings()['session-explicit'], 'bob');
});

test('defaults place each Bot in its own directory outside the shared storage tree', () => {
  assert.equal(defaultBotsRoot('D:\\dsh-home\\storages\\dsh-bot-core'), 'D:\\dsh-home\\bots');
  assert.equal(defaultWorkspaceFor('D:\\dsh-home\\bots', 'writer-bot'), resolve('D:\\dsh-home\\bots', 'writer-bot'));
  assert.equal(defaultBotsRoot(join(tmpdir(), 'ad-hoc', 'dsh-bot-core')), join(tmpdir(), 'ad-hoc', 'dsh-bot-core', 'workspaces'));
  // An explicit botsRoot moves every default workspace under it; a relative or
  // empty path is rejected by config resolution rather than guessed.
  assert.throws(() => normalizeWorkspacePath('relative\\dir'), /absolute path/);
  assert.throws(() => normalizeWorkspacePath('   '), /must not be empty/);
  assert.throws(() => normalizeWorkspacePath(`D:\\${'a'.repeat(600)}`), /at most 512/);
  assert.equal(normalizeWorkspacePath('  D:/dsh-home/bots/x  '), resolve('D:/dsh-home/bots/x'));
});

test('a configured botsRoot becomes the default workspace root for every Bot', async (t) => {
  const customRoot = resolve(tmpdir(), 'custom-bots-root');
  const { core, root } = await (async () => {
    const made = await mkdtemp(join(tmpdir(), 'dsh-bot-core-ws-'));
    t.after(() => fs.rmSync(made, { recursive: true, force: true }));
    const host = new EventHost();
    const config = resolveConfig({ storeRoot: made, botsRoot: customRoot, bots: rawBots(), bindings: { 'session-alice': 'alice' } });
    assert.equal(config.botsRoot, customRoot);
    const core = new BotCore({ ctx: host, config, store: new MemoryStore({ root: made }), logger: host.logger }).start();
    t.after(() => { core.dispose(); host.dispose(); });
    return { core, root: made };
  })();
  assert.equal(core.botStatus('alice').workspace, join(customRoot, 'alice'));
  assert.equal(core.botStatus('bob').workspace, join(customRoot, 'bob'));
  assert.ok(!core.botStatus('alice').workspace.startsWith(root), 'custom root is outside the store root');
});

test('per-Bot workspace defaults, explicit paths, updates and conflicts persist in the registry', async (t) => {
  const { core, root } = await makeCore(t);
  const alice = core.botStatus('alice');
  const bob = core.botStatus('bob');
  assert.equal(alice.workspace, join(root, 'workspaces', 'alice'));
  assert.ok(bob.workspace.endsWith('bob') && bob.workspace !== alice.workspace);
  assert.deepEqual(core.listBotStatuses().map((bot) => bot.workspace), [alice.workspace, bob.workspace]);

  const custom = normalizeWorkspacePath(join(root, 'custom', 'alice-new'));
  const updated = core.updateBot('alice', { workspace: custom });
  assert.equal(updated.bot.workspace, custom);
  assert.equal(core.botStatus('alice').workspace, custom);
  assert.equal(core.botForSession('session-alice').workspace, custom);
  // Unrelated update without workspace keeps it.
  core.updateBot('alice', { displayName: 'Alice Updated' });
  assert.equal(core.botStatus('alice').workspace, custom);

  // Same directory as bob, an ancestor of bob, or a descendant of bob all conflict.
  for (const candidate of [bob.workspace, resolve(bob.workspace, '..'), join(bob.workspace, 'nested')]) {
    assert.throws(() => core.updateBot('alice', { workspace: candidate }), (error) => error.code === 'BOTCORE_WORKSPACE_CONFLICT');
    assert.throws(() => core.createBot({ id: 'mallory', displayName: 'Mallory', workspace: candidate }), (error) => error.code === 'BOTCORE_WORKSPACE_CONFLICT');
  }
  assert.equal(core.botStatus('alice').workspace, custom, 'failed updates change nothing');

  const created = core.createBot({ id: 'carol', displayName: 'Carol', workspace: normalizeWorkspacePath(join(root, 'carol-home')) });
  assert.equal(created.bot.workspace, join(root, 'carol-home'));
  assert.equal(core.botStatus('carol').workspace, join(root, 'carol-home'));
  const cloned = core.cloneBot({ sourceBotId: 'alice', id: 'alice-copy', displayName: 'Alice Copy' });
  assert.equal(cloned.bot.workspace, join(root, 'workspaces', 'alice-copy'));
  const plain = core.createBot({ id: 'dave', displayName: 'Dave' });
  assert.equal(plain.bot.workspace, join(root, 'workspaces', 'dave'));
});

test('a native Agent for a Bot-bound session is moved into that Bot workspace and the directory is created', async (t) => {
  const { host, core } = await makeCore(t);
  const workspace = core.botStatus('alice').workspace;
  assert.equal(fs.existsSync(workspace), false, 'workspace is created lazily on first Agent');
  const workingDirectory = fakeWorkingDirectory();
  await host.provide('workingDirectory', workingDirectory);
  await host.provide('agents', { list: () => [] });

  const agent = fakeAgent('session-alice');
  await host.emitSerial('agent/created', { agent, source: 'fresh' });
  assert.equal(fs.statSync(workspace).isDirectory(), true);
  assert.equal(workingDirectory.cwd.get('session-alice'), resolve(workspace));
  assert.equal(workingDirectory.calls.length, 1);
  assert.equal(workingDirectory.calls[0].agent, agent);
  assert.deepEqual(core._workspaceBridge.report(), [{ sessionId: 'session-alice', botId: 'alice', workspace, changed: true }]);

  // Bob goes to his own directory, never Alice's.
  const bob = fakeAgent('session-bob');
  await host.emitSerial('agent/created', { agent: bob, source: 'fresh' });
  assert.equal(workingDirectory.cwd.get('session-bob'), resolve(core.botStatus('bob').workspace));
  assert.notEqual(workingDirectory.cwd.get('session-bob'), workingDirectory.cwd.get('session-alice'));

  // Already there: no redundant set call, still recorded as unchanged.
  const again = fakeAgent('session-alice');
  workingDirectory.cwd.set('session-alice', resolve(workspace));
  await host.emitSerial('agent/created', { agent: again, source: 'resume' });
  assert.equal(workingDirectory.calls.length, 2);
  assert.equal(core._workspaceBridge.report().find((entry) => entry.sessionId === 'session-alice').changed, false);

  // An unbound session is left on the host default.
  const unbound = fakeAgent('session-unbound');
  await host.emitSerial('agent/created', { agent: unbound, source: 'fresh' });
  assert.equal(workingDirectory.cwd.has('session-unbound'), false);
  assert.equal(workingDirectory.calls.length, 2);
});

test('a workspace set later in the admin is applied to the next Agent of that Bot', async (t) => {
  const { host, core, root } = await makeCore(t);
  const workingDirectory = fakeWorkingDirectory();
  await host.provide('workingDirectory', workingDirectory);
  await host.provide('agents', { list: () => [] });
  const newHome = join(root, 'moved', 'alice');
  core.updateBot('alice', { workspace: newHome });
  await host.emitSerial('agent/created', { agent: fakeAgent('session-alice'), source: 'fresh' });
  assert.equal(workingDirectory.cwd.get('session-alice'), resolve(newHome));
  assert.equal(fs.statSync(newHome).isDirectory(), true);
});

test('workspace failures are warned and swallowed so Agent creation never fails', async (t) => {
  const { host, core } = await makeCore(t);
  const workingDirectory = fakeWorkingDirectory();
  workingDirectory.failWith = new Error('working-directory: directory does not exist');
  await host.provide('workingDirectory', workingDirectory);
  await host.provide('agents', { list: () => [] });
  await host.emitSerial('agent/created', { agent: fakeAgent('session-alice'), source: 'fresh' });
  assert.equal(host.warnings.filter((line) => /cannot move session session-alice/.test(line)).length, 1);
  // A repeated failure for the same session is logged once, not spammed.
  await host.emitSerial('agent/created', { agent: fakeAgent('session-alice'), source: 'fresh' });
  assert.equal(host.warnings.filter((line) => /cannot move session session-alice/.test(line)).length, 1);
  // A host without the service still creates the directory and warns nothing.
  const { host: bareHost, core: bareCore } = await makeCore(t);
  await bareHost.emitSerial('agent/created', { agent: fakeAgent('session-alice'), source: 'fresh' });
  assert.equal(fs.statSync(bareCore.botStatus('alice').workspace).isDirectory(), true);
  assert.equal(bareHost.warnings.length, 0);
});

test('already-live Agents are reconciled once the native services become available, and dispose stops the bridge', async (t) => {
  const { host, core } = await makeCore(t);
  const live = fakeAgent('session-bob');
  const agentService = { list: () => [live, fakeAgent('session-unbound')] };
  await host.provide('agents', agentService);
  const workingDirectory = fakeWorkingDirectory();
  await host.provide('workingDirectory', workingDirectory);
  await new Promise((r) => setImmediate(r));
  assert.equal(workingDirectory.cwd.get('session-bob'), resolve(core.botStatus('bob').workspace));
  assert.equal(workingDirectory.cwd.has('session-unbound'), false);

  core.dispose();
  const after = fakeAgent('session-alice');
  await host.emitSerial('agent/created', { agent: after, source: 'fresh' });
  assert.equal(workingDirectory.cwd.has('session-alice'), false, 'no workspace move after dispose');
});
