import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';

/**
 * Contract-level fake host: exposes only the public surfaces BotCore touches
 * (`tools.register`, `systemPrompt.context`, `get`, `on`/`emit`, `inject`).
 * `dshIm` is a plain object shaped like the real frozen service; it is never
 * imported from dsh-im and no real channel account is touched.
 */
class EventHost {
  constructor({ services = {}, logger = null } = {}) {
    this.listeners = new Map();
    this.services = new Map(Object.entries(services));
    this.injections = [];
    this.injectionsSettled = new Set();
    this.dependencies = new Map();
    this.tools = {
      registered: new Map(),
      register: (tool) => {
        this.tools.registered.set(tool.name, tool);
        return () => this.tools.registered.delete(tool.name);
      },
    };
    this.systemPrompt = {
      context: (entry) => {
        this.promptContext = entry;
        return () => { this.promptContext = null; };
      },
    };
    this.warnings = [];
    this.logger = logger ?? { info() {}, warn: (...args) => this.warnings.push(args.join(' ')) };
    this.disposers = [];
  }

  effect(factory) { this.disposers.push(factory()); }

  get(name) {
    if (name === 'dshIm') return this.services.get('dshIm');
    return this.services.get(name);
  }

  on(event, listener, options) {
    const list = this.listeners.get(event) ?? [];
    list.push({ listener, options });
    this.listeners.set(event, list);
    return () => {
      const current = this.listeners.get(event) ?? [];
      this.listeners.set(event, current.filter((entry) => entry.listener !== listener));
    };
  }

  emit(event, payload) {
    for (const { listener } of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  attachDependencies(callback) {
    const deps = this.dependencies.get(callback);
    if (!deps) return;
    if (deps.every((name) => this.services.has(name))) {
      this.injectionsSettled.add(callback);
      callback({
        get: (name) => this.services.get(name),
        dshIm: this.services.get('dshIm'),
      });
    }
  }

  inject(deps, callback) {
    this.injections.push(deps);
    this.dependencies.set(callback, deps);
    this.attachDependencies(callback);
    return Promise.resolve();
  }

  async provide(name, service) {
    this.services.set(name, service);
    for (const [callback, deps] of this.dependencies) {
      if (deps.includes(name)) this.attachDependencies(callback);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  dispose() {
    for (const dispose of this.disposers.splice(0)) dispose?.();
    this.listeners.clear();
  }
}

function rawBots() {
  return [
    { id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'ALICE PUBLIC CHARTER' },
    { id: 'bob', imBotId: 'bob-im', displayName: 'Bob', charter: 'BOB PUBLIC CHARTER' },
    { id: 'paused', enabled: false, charter: 'PAUSED CHARTER' },
  ];
}

async function makeHostBot(t, { bots = rawBots(), dshIm, service, root: suppliedRoot, bindings } = {}) {
  const root = suppliedRoot ?? await mkdtemp(join(tmpdir(), 'dsh-bot-core-host-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const clock = () => new Date(Date.UTC(2027, 0, 4, 12, 0, sequence++));
  const host = new EventHost(dshIm !== undefined ? { services: { dshIm } } : {});
  const config = resolveConfig({
    storeRoot: root,
    bots,
    bindings: bindings ?? { 'session-alice': 'alice', 'session-bob': 'bob', 'session-paused': 'paused' },
    growth: { timeZone: 'UTC', quietStart: '22:00', quietEnd: '08:00', minGapHours: 1, maxPerDay: 3 },
  });
  const store = new MemoryStore({ root, clock, idFactory: () => `mem_${++sequence}` });
  const core = new BotCore({ ctx: host, config, store, clock, logger: host.logger }).start();
  t.after(() => { core.dispose(); host.dispose(); });
  const call = (name, sessionId, args = {}) => {
    const tool = host.tools.registered.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.execute(args, { agent: { session: { id: sessionId } }, callId: 'host-test' });
  };
  const status = (id) => core.botStatus(id).status;
  const promptFor = (id) => host.promptContext.text({ agent: { session: { id } }, callId: 'host-test' });
  return { host, core, call, status, promptFor, root, service };
}

async function waitFor(predicate, message = 'condition') {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`timed out waiting for ${message}`);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function rosterService(sequence) {
  const service = {
    contractVersion: 1,
    calls: [],
    async listBots() {
      const next = sequence.shift();
      if (next instanceof Error) throw next;
      service.calls.push(next);
      return next;
    },
  };
  return service;
}

test('the public dshIm roster is mapped and announced through host-only admission', async (t) => {
  const service = rosterService([
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'bob-im', channel: 'lark' }, { botId: 'unconfigured', channel: 'feishu' }],
  ]);
  const { host, core, call, status, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => status('alice') === 'served', 'roster to be applied');
  assert.equal(status('bob'), 'served');
  assert.equal(status('paused'), 'paused');
  assert.throws(() => status('unconfigured'), /Unknown Bot unconfigured/);
  assert.equal(core.hostServiceReport.source, 'dsh-im:service');
  assert.deepEqual(core.hostServiceReport.served, ['alice', 'bob']);
  assert.deepEqual(core.hostServiceReport.roster, ['alice-im', 'bob-im', 'unconfigured']);
  assert.match(core.hostServiceReport.reportedAt, /^2027-01-04T12:00:\d\d\.000Z$/);
  assert.equal(service.calls.length, 1);
  // Injection and the fallback microtask must not double-read the roster.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.calls.length, 1);
  assert.equal(await call('bot_memory_list', 'session-alice', {}).then((result) => result.ok ?? true), true);
  assert.match(promptFor('session-alice'), /ALICE PUBLIC CHARTER/);
  assert.match(promptFor('session-bob'), /BOB PUBLIC CHARTER/);
  assert.equal(promptFor('session-paused'), '');
  await assert.rejects(() => call('bot_memory_list', 'session-paused', {}), /paused/);
  assert.equal(core.sourceFor('session-alice', { callId: 'c1' }).hostService.source, 'dsh-im:service');
  // Only the host API exists on this object; no model tool can report service.
  const toolNames = [...host.tools.registered.keys()];
  assert.ok(toolNames.length > 0);
  assert.equal(toolNames.some((name) => /hostservice|report/i.test(name)), false);
  assert.equal(core.refreshHostRoster instanceof Function, true);
});

test('a roster is also read when the service is already reachable at construction', async (t) => {
  const service = rosterService([[{ botId: 'im-alice', channel: 'feishu' }]]);
  const { host, core, status, promptFor } = await makeHostBot(t, { dshIm: service });
  await waitFor(() => status('alice') === 'served', 'initial roster to be applied');
  assert.equal(status('bob'), 'configured');
  assert.equal(status('paused'), 'paused');
  assert.match(promptFor('session-alice'), /ALICE/);
  assert.equal(promptFor('session-bob'), '');
  const tool = host.tools.registered.get('bot_memory_list');
  await assert.rejects(() => tool.execute({}, { agent: { session: { id: 'session-bob' } } }), /not served/);
  assert.equal(service.calls.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.calls.length, 1);
  assert.equal(core.hostServiceReport.source, 'dsh-im:service');
});

test('an unknown roster is never treated as an empty roster: channel failure keeps the last report', async (t) => {
  const failure = new Error('channel adapter offline');
  const service = rosterService([[{ botId: 'alice-im', channel: 'feishu' }], failure, { not: 'an array' }]);
  const { host, core, status, call, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => status('alice') === 'served');
  const reportBefore = core.hostServiceReport;
  const refreshed = await core.refreshHostRoster('after-error');
  assert.equal(status('alice'), 'served');
  assert.equal(status('bob'), 'configured');
  assert.deepEqual(core.hostServiceReport, reportBefore);
  assert.equal(core.hostServiceReport.refreshes, 1);
  assert.equal(refreshed.refreshes, 1);
  assert.ok(host.warnings.some((line) => /roster refresh failed \(after-error\): channel adapter offline/.test(line)));
  // A malformed response body is also not a withdrawal of previously served Bots.
  await core.refreshHostRoster('after-malformed');
  assert.deepEqual(core.hostServiceReport, reportBefore);
  assert.ok(host.warnings.some((line) => /non-array \(after-malformed\)/.test(line)));
  assert.match(promptFor('session-alice'), /ALICE/);
  assert.equal(promptFor('session-bob'), '');
  await call('bot_memory_list', 'session-alice', {}).then((result) => result.ok ?? true);
  await assert.rejects(() => call('bot_memory_list', 'session-bob', {}), /not served/);
});

test('without any successful roster read every Bot stays configured; malformed entries and ambiguity reject the whole read', async (t) => {
  const bots = [
    { id: 'im-x', imBotId: 'x-im', charter: 'X' },
    { id: 'x', imBotId: 'y', charter: 'Y' },
    { id: 'alice', imBotId: 'alice-im', charter: 'ALICE' },
  ];
  const service = rosterService([
    new Error('dsh-im not ready'),
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 42, channel: 'feishu' }],
    [{ botId: 'alice-im', channel: 'feishu' }],
    [{ botId: 'im-x', channel: 'feishu' }, { botId: 'alice-im', channel: 'feishu' }],
  ]);
  const { host, core, status, call, promptFor } = await makeHostBot(t, {
    bots, service, bindings: { 'session-alice': 'alice', 'session-x': 'x', 'session-imx': 'im-x' },
  });
  await host.provide('dshIm', service);
  await waitFor(() => host.warnings.some((line) => /roster refresh failed \(service\)/.test(line)));
  assert.equal(core.hostServiceReport, null);
  assert.equal(status('alice'), 'configured');
  assert.equal(promptFor('session-alice'), '');
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /not served/);

  // Malformed entry: whole read is ignored, nobody becomes served.
  assert.equal(await core.refreshHostRoster('malformed-entry'), null);
  assert.equal(core.hostServiceReport, null);
  assert.equal(status('alice'), 'configured');
  assert.ok(host.warnings.some((line) => /ignored a malformed entry \(malformed-entry\)/.test(line)));

  // A clean roster with alice's imBotId serves only alice.
  await core.refreshHostRoster('clean');
  assert.equal(status('alice'), 'served');
  assert.equal(status('im-x'), 'configured');
  assert.equal(status('x'), 'configured');
  const reportBefore = core.hostServiceReport;
  // `im-x` names im-x's plugin id and x's dsh-im id after prefix
  // normalization: ambiguous, so the previous roster is kept and alice is
  // not dropped, nor is either x served.
  await core.refreshHostRoster('ambiguous');
  assert.deepEqual(core.hostServiceReport, reportBefore);
  assert.ok(host.warnings.some((line) => /ambiguous Bot id\(s\): im-x; previous roster kept/.test(line)));
  assert.equal(status('alice'), 'served');
  assert.equal(status('im-x'), 'configured');
  assert.equal(status('x'), 'configured');
});

test('a service without a public listBots only warns and keeps the plugin-configuration seed', async (t) => {
  const { host, core, status, promptFor } = await makeHostBot(t, { dshIm: { contractVersion: 1 } });
  await waitFor(() => host.warnings.some((line) => /does not expose listBots/.test(line)));
  // Compatibility fallback for hosts with no channel roster at all: enabled
  // config Bots keep their seed report; disabled Bots stay paused.
  assert.equal(status('alice'), 'served');
  assert.equal(status('paused'), 'paused');
  assert.match(promptFor('session-alice'), /ALICE/);
  assert.equal(promptFor('session-paused'), '');
  assert.equal(core.hostServiceReport, null);
  assert.equal(await core.refreshHostRoster('manual'), null);
  assert.equal(core.hostServiceReport, null);
  assert.equal(status('alice'), 'served');
});

test('binding events are refresh hints only and are dropped after unload', async (t) => {
  const service = rosterService([
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'bob-im', channel: 'feishu' }],
    [{ botId: 'bob-im', channel: 'feishu' }],
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'bob-im', channel: 'feishu' }],
    [{ botId: 'bob-im', channel: 'feishu' }],
  ]);
  const { host, core, status } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => status('alice') === 'served');
  for (const event of ['dsh-im/session-pre-bind', 'dsh-im/session-unbind']) {
    const subscribed = host.listeners.get(event) ?? [];
    assert.equal(subscribed.length, 1, `${event} must be subscribed once`);
    assert.deepEqual(subscribed[0].options, { global: true });
  }
  // The hint payload does not grant or revoke anything by itself.
  host.emit('dsh-im/session-pre-bind', { channel: 'feishu', conversationKey: 'oc_1', botId: 'alice-im', sessionId: 'session-bob' });
  await waitFor(() => core.hostServiceReport?.source === 'dsh-im:bind');
  assert.deepEqual(core.hostServiceReport.served, ['bob']);
  assert.equal(status('alice'), 'configured');
  assert.equal(status('bob'), 'served');
  assert.equal(service.calls.length, 2);
  // A manual refresh reads the roster again through the same host-only path.
  const afterManual = await core.refreshHostRoster('manual');
  assert.equal(afterManual.source, 'dsh-im:manual');
  assert.deepEqual(afterManual.served, ['alice', 'bob']);
  assert.equal(status('alice'), 'served');
  assert.equal(service.calls.length, 3);
  // An emitted unbind hint triggers exactly one more read.
  const unsubscribeHint = host.listeners.get('dsh-im/session-unbind');
  assert.equal(unsubscribeHint.length, 1);
  host.emit('dsh-im/session-unbind', { channel: 'feishu', conversationKey: 'oc_1' });
  await waitFor(() => core.hostServiceReport?.source === 'dsh-im:unbind');
  assert.equal(service.calls.length, 4);
  assert.deepEqual(core.hostServiceReport.served, ['bob']);
  // Disposing the core removes both hint subscriptions.
  core.dispose();
  assert.equal((host.listeners.get('dsh-im/session-pre-bind') ?? []).length, 0);
  assert.equal((host.listeners.get('dsh-im/session-unbind') ?? []).length, 0);
  assert.equal(core.hostServiceReport, null);
  host.emit('dsh-im/session-pre-bind', {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.calls.length, 4);
  assert.equal(await core.refreshHostRoster('late'), null);
  assert.equal(service.calls.length, 4);
});

test('overlapping roster reads are serialized and coalesced to one follow-up of the latest state', async (t) => {
  const pending = [];
  let active = 0;
  let peak = 0;
  const calls = [];
  const service = {
    contractVersion: 1,
    listBots() {
      calls.push('read');
      active += 1;
      peak = Math.max(peak, active);
      const gate = deferred();
      pending.push(gate);
      return gate.promise.finally(() => { active -= 1; });
    },
  };
  const { host, core, status } = await makeHostBot(t, { service, bindings: { 'session-alice': 'alice', 'session-bob': 'bob', 'session-paused': 'paused' } });
  await host.provide('dshIm', service);
  assert.equal(calls.length, 1);
  assert.equal(status('alice'), 'configured');
  // While the first read is pending, three hints arrive; no parallel read starts.
  const first = core.refreshHostRoster('bind');
  const second = core.refreshHostRoster('unbind');
  host.emit('dsh-im/session-pre-bind', { botId: 'alice-im' });
  host.emit('dsh-im/session-pre-bind', { botId: 'bob-im' });
  assert.equal(first, second);
  assert.equal(calls.length, 1);
  pending[0].resolve([{ botId: 'alice-im', channel: 'feishu' }]);
  await waitFor(() => calls.length === 2, 'single coalesced follow-up read');
  // The first read was applied before the follow-up started.
  assert.equal(peak, 1);
  assert.equal(status('alice'), 'served');
  assert.equal(core.hostServiceReport.source, 'dsh-im:service');
  pending[1].resolve([{ botId: 'bob-im', channel: 'feishu' }]);
  await Promise.all([first, second]);
  assert.equal(calls.length, 2);
  assert.equal(status('alice'), 'configured');
  assert.equal(status('bob'), 'served');
  assert.equal(core.hostServiceReport.source, 'dsh-im:bind');
  assert.equal(core.hostServiceReport.refreshes, 2);
  assert.equal(peak, 1);
});

test('a roster read that finishes after disposal is neither applied nor reported as a failure', async (t) => {
  const pending = [];
  const service = {
    listBots() {
      const gate = deferred();
      pending.push(gate);
      return gate.promise;
    },
  };
  const { host, core, status } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  assert.equal(pending.length, 1);
  let reports = 0;
  const original = core.reportHostService.bind(core);
  core.reportHostService = (...args) => { reports += 1; return original(...args); };
  const inFlight = core.refreshHostRoster('bind');
  core.dispose();
  pending[0].resolve([{ botId: 'alice-im', channel: 'feishu' }]);
  await inFlight;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reports, 0);
  assert.equal(core.hostServiceReport, null);
  assert.throws(() => core.botStatus('alice'), /not running under an active ownership lease/);
  assert.equal(status !== undefined, true);
});

test('a template clone becomes served only when the channel roster reports its own id, and keeps operator pause', async (t) => {
  const service = rosterService([
    [{ botId: 'alice-im', channel: 'feishu' }],
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'delta-im', channel: 'feishu' }],
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'delta-im', channel: 'feishu' }],
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'delta-im', channel: 'feishu' }],
  ]);
  const { host, core, status, call, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => status('alice') === 'served');
  core.config.bindings['session-delta'] = 'delta';
  const cloned = core.cloneBot({ sourceBotId: 'alice', id: 'delta', displayName: 'Delta', charter: 'DELTA PUBLIC CHARTER', imBotId: 'delta-im' });
  assert.equal(cloned.status.status, 'configured');
  assert.equal(status('alice'), 'configured');
  assert.equal(promptFor('session-delta'), '');
  await assert.rejects(() => call('bot_memory_list', 'session-delta', {}), /not served/);
  // A hint with no new roster data does not serve the clone.
  host.emit('dsh-im/session-pre-bind', { botId: 'delta-im', sessionId: 'session-delta' });
  await waitFor(() => core.hostServiceReport?.source === 'dsh-im:bind');
  assert.equal(status('delta'), 'served');
  assert.equal(status('alice'), 'served');
  assert.match(promptFor('session-delta'), /DELTA PUBLIC CHARTER/);
  const listed = await call('bot_memory_list', 'session-delta', {});
  assert.equal(listed.ok ?? true, true);
  // Pausing survives subsequent successful roster reads that still list it.
  core.pauseBot('delta', { reason: 'operator hold' });
  assert.equal(status('delta'), 'paused');
  assert.equal(promptFor('session-delta'), '');
  await core.refreshHostRoster('after-pause');
  assert.equal(status('delta'), 'paused');
  assert.equal(status('alice'), 'served');
  assert.deepEqual(core.hostServiceReport.served, ['alice', 'delta']);
  // Lifting the pause returns to served because the host still reports it.
  assert.equal(core.resumeBot('delta').status, 'served');
  assert.match(promptFor('session-delta'), /DELTA PUBLIC CHARTER/);
});

test('an empty dsh-im roster falls back to the plugin-configuration seed for native-session Bots', async (t) => {
  // The real DeliveryService.listBots() returns [] while no channel adapter is
  // registered; that says nothing against config Bots served in native sessions.
  const service = rosterService([[]]);
  const { host, core, call, status, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => core.hostServiceReport?.source === 'plugin-config:dsh-im-empty', 'empty-roster fallback');
  assert.equal(status('alice'), 'served');
  assert.equal(status('bob'), 'served');
  assert.equal(status('paused'), 'paused');
  assert.match(promptFor('session-alice'), /ALICE PUBLIC CHARTER/);
  assert.equal(promptFor('session-paused'), '');
  assert.equal(core.hostServiceReport.roster.length, 0);
  // Like a real host report, the fallback lists every config Bot it reports on,
  // including those whose durable pause still wins in their effective status.
  assert.deepEqual(core.hostServiceReport.served, ['alice', 'bob', 'paused']);
  assert.equal(core.hostServiceReport.refreshes, 1);
  // The bot actually works through its bound native session, which is the
  // production symptom that motivated the fallback (bot_memory_list failed
  // with "configured but is not served by the host").
  const remembered = await call('bot_memory_remember', 'session-alice', { text: 'Native-session memory survives an empty channel roster' });
  assert.equal(remembered.ok, true);
  assert.equal((await call('bot_memory_list', 'session-alice', {})).ok, true);
  await assert.rejects(() => call('bot_memory_list', 'session-paused', {}), /paused/);
  assert.equal(core.sourceFor('session-alice', { callId: 'c1' }).hostService.source, 'plugin-config:dsh-im-empty');
  assert.equal(service.calls.length, 1);
});

test('the empty-roster fallback never serves template clones and keeps pause and archive durable', async (t) => {
  const service = rosterService([
    [{ botId: 'alice-im', channel: 'feishu' }],
    [],
    [],
  ]);
  const { host, core, status, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => status('alice') === 'served');
  core.config.bindings['session-delta'] = 'delta';
  const cloned = core.cloneBot({
    sourceBotId: 'alice', id: 'delta', displayName: 'Delta',
    charter: 'DELTA PUBLIC CHARTER', imBotId: 'delta-im',
  });
  assert.equal(cloned.status.status, 'configured');
  // The channel disappears: the config Bot comes back from the plugin seed,
  // but a template clone is not part of that seed and must stay unserved.
  const afterEmpty = await core.refreshHostRoster('channel-gone');
  assert.equal(afterEmpty.source, 'plugin-config:dsh-im-empty');
  assert.deepEqual(afterEmpty.served, ['alice', 'bob', 'paused']);
  assert.equal(status('alice'), 'served');
  assert.equal(status('delta'), 'configured');
  assert.equal(status('bob'), 'served');
  assert.equal(core.hostServiceReport.served.includes('delta'), false);
  assert.equal(promptFor('session-delta'), '');
  // An operator pause stays effective across the fallback report, and lifting
  // the pause makes the config Bot served again because it was reported.
  core.pauseBot('alice', { reason: 'operator hold' });
  await core.refreshHostRoster('still-empty');
  assert.equal(status('alice'), 'paused');
  assert.equal(promptFor('session-alice'), '');
  assert.equal(status('bob'), 'served');
  assert.equal(core.resumeBot('alice').status, 'served');
  assert.match(promptFor('session-alice'), /ALICE PUBLIC CHARTER/);
  // Archived Bots are tombstones: the seed fallback does not revive them.
  core.archiveBot('bob', { reason: 'retired' });
  const afterArchive = await core.refreshHostRoster('after-archive');
  assert.equal(afterArchive.source, 'plugin-config:dsh-im-empty');
  assert.deepEqual(afterArchive.served, ['alice', 'paused']);
  assert.equal(status('bob'), 'archived');
  assert.equal(core.hostServiceReport.served.includes('bob'), false);
});

test('a non-empty roster stays authoritative: unmatched ids and a returning channel still withdraw service', async (t) => {
  const service = rosterService([
    [],
    [{ botId: 'carol-im', channel: 'feishu' }],
    [{ botId: 'bob-im', channel: 'feishu' }],
    [],
    [{ botId: 'alice-im', channel: 'feishu' }, { botId: 'bob-im', channel: 'lark' }],
  ]);
  const { host, core, status, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => core.hostServiceReport?.source === 'plugin-config:dsh-im-empty', 'empty-roster fallback');
  assert.equal(status('alice'), 'served');
  assert.equal(status('bob'), 'served');
  // The channel service exists and enumerates something, none of it ours:
  // that is a real (empty-of-ours) report, not the no-adapter fallback.
  const unmatched = await core.refreshHostRoster('unmatched');
  assert.equal(unmatched.source, 'dsh-im:unmatched');
  assert.deepEqual(unmatched.roster, ['carol-im']);
  assert.deepEqual(unmatched.served, []);
  assert.equal(status('alice'), 'configured');
  assert.equal(status('bob'), 'configured');
  assert.equal(promptFor('session-alice'), '');
  // A channel roster that names only bob withdraws alice.
  const scoped = await core.refreshHostRoster('scoped');
  assert.equal(scoped.source, 'dsh-im:scoped');
  assert.deepEqual(scoped.served, ['bob']);
  assert.equal(status('alice'), 'configured');
  assert.equal(status('bob'), 'served');
  // If the channel later disappears again, the seed fallback restores the
  // config Bots; the report source makes that transition visible.
  const gone = await core.refreshHostRoster('channel-gone');
  assert.equal(gone.source, 'plugin-config:dsh-im-empty');
  assert.deepEqual(gone.served, ['alice', 'bob', 'paused']);
  assert.equal(status('alice'), 'served');
  assert.equal(status('bob'), 'served');
  // Any non-empty roster remains complete authority and can withdraw again.
  const back = await core.refreshHostRoster('channel-back');
  assert.equal(back.source, 'dsh-im:channel-back');
  assert.deepEqual(back.served, ['alice', 'bob']);
  assert.equal(service.calls.length, 5);
});

test('an operator-created Bot is served by the empty-roster fallback, keeps pause, and clones stay unserved', async (t) => {
  // No channel adapter exists yet, so the dsh-im roster is [] and the plugin
  // seed fallback is what serves native-session Bots. A Bot created through the
  // admin API must join that seed instead of being stranded as configured.
  const service = rosterService([[], [], [], [], []]);
  const { host, core, status, call, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => core.hostServiceReport?.source === 'plugin-config:dsh-im-empty', 'empty-roster fallback');

  const created = core.createBot({ id: 'writer', displayName: 'Writer', imBotId: 'writer-im', charter: 'WRITER CHARTER' });
  assert.equal(created.status.status, 'served');
  assert.equal(status('writer'), 'served');
  assert.equal(status('alice'), 'served');
  assert.equal(status('paused'), 'paused');

  // The new Bot is immediately usable once a native session is bound to it.
  core.bindSession('session-writer', 'writer');
  assert.equal(status('writer'), 'served');
  assert.match(promptFor('session-writer'), /WRITER CHARTER/);
  const remembered = await call('bot_memory_remember', 'session-writer', { text: 'Created from the admin panel' });
  assert.equal(remembered.ok, true);
  assert.equal((await call('bot_memory_list', 'session-writer', {})).ok, true);

  // A later empty-roster refresh (the normal state without channel adapters)
  // must keep the operator-created Bot in the reported served set.
  const afterRefresh = await core.refreshHostRoster('empty-again');
  assert.equal(afterRefresh.source, 'plugin-config:dsh-im-empty');
  assert.ok(afterRefresh.served.includes('writer'));
  assert.equal(status('writer'), 'served');
  assert.ok(afterRefresh.served.includes('alice'));
  assert.ok(afterRefresh.served.includes('paused'));

  // Pause is durable across refreshes and resume returns the Bot to served.
  core.pauseBot('writer', { reason: 'operator hold' });
  assert.equal(status('writer'), 'paused');
  assert.equal(promptFor('session-writer'), '');
  await assert.rejects(() => call('bot_memory_list', 'session-writer', {}), /paused/);
  await core.refreshHostRoster('empty-while-paused');
  assert.equal(status('writer'), 'paused');
  assert.equal(core.resumeBot('writer').status, 'served');
  assert.match(promptFor('session-writer'), /WRITER CHARTER/);

  // A template clone of the operator-created Bot still needs channel service.
  const cloned = core.cloneBot({
    sourceBotId: 'writer', id: 'writer-clone', displayName: 'Writer Clone',
    charter: 'CLONE CHARTER', imBotId: 'writer-clone-im',
  });
  assert.equal(cloned.status.status, 'configured');
  await core.refreshHostRoster('empty-after-clone');
  assert.equal(status('writer-clone'), 'configured');
  assert.equal(status('writer'), 'served');

  // Archiving is a tombstone: the fallback neither revives nor reports it.
  core.archiveBot('writer', { reason: 'retired' });
  const afterArchive = await core.refreshHostRoster('empty-after-archive');
  assert.equal(afterArchive.served.includes('writer'), false);
  assert.equal(status('writer'), 'archived');
  assert.equal(status('alice'), 'served');
});

test('an operator-created Bot is withdrawn when a real channel roster does not name it', async (t) => {
  const service = rosterService([
    [],
    [],
    [{ botId: 'alice-im', channel: 'feishu' }],
  ]);
  const { host, core, status, promptFor } = await makeHostBot(t, { service });
  await host.provide('dshIm', service);
  await waitFor(() => core.hostServiceReport?.source === 'plugin-config:dsh-im-empty', 'empty-roster fallback');
  core.createBot({ id: 'writer', displayName: 'Writer', charter: 'WRITER CHARTER' });
  assert.equal(status('writer'), 'served');
  const real = await core.refreshHostRoster('channel-on');
  assert.equal(real.source, 'dsh-im:channel-on');
  assert.deepEqual(real.served, ['alice']);
  assert.equal(status('writer'), 'configured');
  assert.equal(status('alice'), 'served');
  assert.equal(promptFor('session-writer'), '');
});
