import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';
import { GrowthService } from '../src/growth.js';

class FakeCtx {
  constructor() {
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
    this.logger = { info() {}, warn() {} };
  }

  effect(factory) {
    this.disposers ??= [];
    this.disposers.push(factory());
  }

  get(name) {
    return name === 'dshIm' ? this.dshIm : undefined;
  }

  dispose() {
    for (const dispose of this.disposers ?? []) dispose?.();
  }
}

function rawBots() {
  return [
    { id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'ALICE PUBLIC CHARTER' },
    { id: 'bob', imBotId: 'bob-im', displayName: 'Bob', charter: 'BOB PUBLIC CHARTER' },
    { id: 'paused', enabled: false, charter: 'PAUSED CHARTER' },
  ];
}

function offer(overrides = {}) {
  return {
    id: 'followup-1',
    source: { sessionId: 'session-alice', channel: 'native' },
    basisProfileId: 'profile-1',
    message: 'A private follow-up',
    reason: 'A pending commitment',
    earliestAt: '2027-01-04T11:00:00.000Z',
    expiresAt: '2027-01-06T12:00:00.000Z',
    status: 'pending',
    attempts: 0,
    ...overrides,
  };
}

async function makeCore(t, {
  root: suppliedRoot, bots = rawBots(), bindings, dshIm, hooks, growth,
  config: configOverrides = {}, cleanup = true,
} = {}) {
  const root = suppliedRoot ?? await mkdtemp(join(tmpdir(), 'dsh-bot-core-lifecycle-'));
  if (cleanup) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const clock = () => new Date(Date.UTC(2027, 0, 4, 12, 0, sequence++));
  const ctx = new FakeCtx();
  if (dshIm !== undefined) ctx.dshIm = dshIm;
  const config = resolveConfig({
    storeRoot: root,
    bots,
    bindings: bindings ?? { 'session-alice': 'alice', 'session-bob': 'bob' },
    growth: {
      timeZone: 'UTC', quietStart: '22:00', quietEnd: '08:00',
      minGapHours: 1, maxPerDay: 3, ...(growth ?? {}),
    },
    ...configOverrides,
  });
  const store = new MemoryStore({ root, clock, idFactory: () => `mem_${++sequence}` });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger, lifecycleHooks: hooks }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  const tool = (name) => {
    const found = ctx.tools.registered.get(name);
    assert.ok(found, `tool ${name} should be registered`);
    return found;
  };
  const call = (name, sessionId, args = {}, { callId = 'test-call' } = {}) => tool(name).execute(args, {
    agent: { session: { id: sessionId } },
    callId,
  });
  return { root, config, store, ctx, core, call };
}

const status = (core, id) => core.botStatus(id).status;

test('host report, operator pause/resume, and archive are effective immediately on tools, prompts, and memory', async (t) => {
  // Exercise compatibility preload here so pause/resume/archive also prove
  // that the legacy prompt path is still subject to lifecycle checks.
  const { ctx, core, call, store } = await makeCore(t, {
    config: { context: { autoLoadPrivateMemories: true } },
  });
  const aliceArgs = { agent: { session: { id: 'session-alice' } }, callId: 'call-1' };

  // Enabled plugin configuration is served by default (`plugin-config`
  // report); the disabled Bot and template clones stay unserved.
  assert.equal(status(core, 'alice'), 'served');
  assert.equal(status(core, 'paused'), 'paused');
  assert.throws(() => core.botStatus('missing'), (error) => error.code === 'BOTCORE_BOT_NOT_FOUND');

  const reported = core.reportHostService(['alice', 'bob'], { source: 'host-test' });
  assert.equal(reported.find((item) => item.id === 'alice').status, 'served');
  assert.equal(reported.find((item) => item.id === 'paused').status, 'paused');
  const remembered = await call('bot_memory_remember', 'session-alice', { text: 'ALICE PRIVATE FACT' });
  const memoryId = remembered.memory.id;
  assert.equal(remembered.memory.source.attribution.kind, 'manual-binding');
  assert.equal(remembered.memory.source.hostService.source, 'host-test');
  assert.match(ctx.promptContext.text(aliceArgs), /ALICE PRIVATE FACT/);

  // Mutable IM metadata cannot override a manual binding.
  ctx.dshIm = { describeConversationSync: () => ({ botId: 'bob', channel: 'feishu' }) };
  const manual = await call('bot_memory_remember', 'session-alice', { text: 'MANUAL BINDING WINS' });
  assert.equal(manual.memory.source.attribution.kind, 'manual-binding');
  assert.equal(manual.memory.source.channel, 'feishu');
  // Unavailable metadata must not discard an explicit binding or block its tools.
  ctx.dshIm = { describeConversationSync: () => { throw new Error('dsh-im unavailable'); } };
  assert.equal((await call('bot_memory_list', 'session-alice', {})).memories.length, 2);
  const degradedSource = core.sourceFor('session-alice', aliceArgs);
  assert.equal(degradedSource.channel, 'native');
  assert.equal(degradedSource.attribution.kind, 'manual-binding');
  ctx.dshIm = undefined;

  const paused = core.pauseBot('alice', { reason: 'maintenance window' });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.persistedState, 'paused');
  assert.ok(paused.reasons.includes('maintenance window'));
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /paused|not served/);
  await assert.rejects(() => call('bot_memory_remember', 'session-alice', { text: 'MUST NOT BE WRITTEN' }), /paused|not served/);
  await assert.rejects(() => call('bot_meeting_create', 'session-alice', {
    title: 'Blocked', topic: 'Should not create', participants: ['alice', 'bob'],
  }), /paused|not served/);
  assert.equal(ctx.promptContext.text(aliceArgs), '');
  assert.equal(core.renderBotContext('session-alice'), '');
  assert.equal(store.readSync('alice').memories.some((item) => item.text.includes('MUST NOT BE WRITTEN')), false);
  // Repeated pause is idempotent.
  const pausedAgain = core.pauseBot('alice', { reason: 'different ignored label' });
  assert.equal(pausedAgain.updatedAt, paused.updatedAt);

  const resumed = core.resumeBot('alice');
  assert.equal(resumed.status, 'served');
  assert.equal((await call('bot_memory_list', 'session-alice', {})).memories.length, 2);
  assert.match(ctx.promptContext.text(aliceArgs), /ALICE PRIVATE FACT/);

  const archived = core.archiveBot('alice', { reason: 'retention expiry' });
  assert.equal(archived.status, 'archived');
  assert.ok(archived.reasons.includes('retention expiry'));
  await assert.rejects(() => call('bot_memory_forget', 'session-alice', { memoryId }), /archived/);
  assert.equal(ctx.promptContext.text(aliceArgs), '');
  assert.equal(store.readSync('alice').memories.find((item) => item.id === memoryId).status, 'active');
  assert.throws(() => core.resumeBot('alice'), (error) => error.code === 'BOTCORE_BOT_ARCHIVED');
  assert.equal(core.archiveBot('alice').status, 'archived');
  // Reporting a tombstone as served must not revive it.
  assert.equal(core.reportHostService(['alice'], { source: 'misconfigured-host' })
    .find((item) => item.id === 'alice').admission, false);
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /archived/);
  assert.equal(ctx.promptContext.text(aliceArgs), '');

  // Other Bots and the explicitly disabled configured Bot are unaffected.
  assert.equal(status(core, 'bob'), 'served');
  assert.equal(status(core, 'paused'), 'paused');
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /archived/);
});

test('dsh-im attribution fails closed on ambiguity and a manual binding wins', async (t) => {
  const dshIm = {
    describeConversationSync(sessionId) {
      if (sessionId === 'im-feishu') return { botId: 'im-alice', channel: 'feishu' };
      if (sessionId === 'ambiguous') return { botId: 'alice', imBotId: 'bob-im', channel: 'feishu' };
      return null;
    },
  };
  const { core, call } = await makeCore(t, { dshIm, bindings: {} });
  const args = { agent: { session: { id: 'im-feishu' } }, callId: 'im-call' };
  assert.equal(core.botForSession('im-feishu').id, 'alice');
  assert.equal(core.sourceFor('im-feishu', args).attribution.kind, 'im-description');

  const remembered = await call('bot_memory_remember', 'im-feishu', { text: 'IM attributed memory' }, { callId: 'im-call' });
  assert.equal(remembered.memory.source.attribution.kind, 'im-description');
  assert.equal(remembered.memory.source.channel, 'feishu');
  assert.equal(remembered.memory.source.toolCallId, 'im-call');

  await assert.rejects(() => call('bot_memory_list', 'ambiguous', {}), /only in a session bound/);
  assert.equal(core.sourceFor('ambiguous', args).attribution, null);
  // A manual binding beats even metadata that names different Bots.
  core.config.bindings['im-feishu'] = 'bob';
  const manual = core.sourceFor('im-feishu', args);
  assert.equal(manual.attribution.botId, 'bob');
  assert.equal(manual.attribution.kind, 'manual-binding');
});

test('clone copies only public template fields, starts unserved, survives source pause, and leaves a permanent tombstone', async (t) => {
  const { ctx, core, call } = await makeCore(t);
  const aliceArgs = { agent: { session: { id: 'session-alice' } }, callId: 'clone-call' };
  core.reportHostService(['alice', 'bob'], { source: 'host-test' });
  await call('bot_memory_remember', 'session-alice', { text: 'ALICE PRIVATE FACT MUST NOT CLONE' });
  await call('bot_growth_profile_observe', 'session-alice', {
    category: 'goal', basis: 'stated', text: 'ALICE PRIVATE PROFILE MUST NOT CLONE',
  });
  core.pauseBot('alice', { reason: 'source parked' });

  await assert.rejects(() => Promise.resolve().then(() => core.cloneBot({
    id: 'bad', sourceBotId: 'alice', privateMemories: [{ text: 'smUGGLE' }],
  })), (error) => error.code === 'BOTCORE_LIFECYCLE_INPUT');
  await assert.rejects(() => Promise.resolve().then(() => core.cloneBot({
    id: 'alice', sourceBotId: 'alice',
  })), (error) => error.code === 'BOTCORE_BOT_EXISTS');
  await assert.rejects(() => Promise.resolve().then(() => core.cloneBot({
    id: 'delta', sourceBotId: 'alice', imBotId: 'alice-im',
  })), (error) => error.code === 'BOTCORE_IM_ID_CONFLICT');

  const cloned = core.cloneBot({
    id: 'delta', sourceBotId: 'alice', displayName: 'Delta',
    charter: 'DELTA PUBLIC CHARTER', imBotId: 'delta-im',
  });
  assert.equal(cloned.status.status, 'configured');
  assert.equal(cloned.bot.enabled, false);
  assert.equal(cloned.origin.kind, 'template');
  assert.equal(cloned.origin.sourceBotId, 'alice');
  assert.equal(status(core, 'alice'), 'paused');
  assert.throws(() => core.botStatus('artifact-id'), (error) => error.code === 'BOTCORE_BOT_NOT_FOUND');
  // No source memory/profile is copied to the new Bot's namespace.
  assert.equal(core.store.readSync('delta').memories.length, 0);
  assert.deepEqual(core.growth.readSync('delta').profiles, []);
  assert.deepEqual(core.growth.readSync('delta').outreach ?? [], []);

  // The template can be paused while its source stays paused; resume only makes
  // it configured until the host explicitly serves this new identity.
  core.pauseBot('delta', { reason: 'not launched yet' });
  assert.equal(status(core, 'delta'), 'paused');
  assert.equal(core.resumeBot('delta').status, 'configured');
  assert.equal(core.resumeBot('alice').status, 'configured');
  core.reportHostService(['delta'], { source: 'host-launch' });
  assert.equal(status(core, 'alice'), 'configured');
  assert.equal(status(core, 'bob'), 'configured');
  ctx.dshIm = { describeConversationSync: (id) => id === 'session-delta' ? { botId: 'delta', channel: 'feishu' } : null };
  const deltaArgs = { agent: { session: { id: 'session-delta' } }, callId: 'delta-call' };
  const rendered = ctx.promptContext.text(deltaArgs);
  assert.match(rendered, /Bot-scoped context \(delta\)/);
  assert.match(rendered, /DELTA PUBLIC CHARTER/);
  assert.doesNotMatch(rendered, /ALICE PRIVATE FACT|ALICE PRIVATE PROFILE/);
  const remembered = await call('bot_memory_remember', 'session-delta', { text: 'DELTA OWN PRIVATE FACT' });
  assert.equal(remembered.memory.botId, 'delta');
  assert.equal(remembered.memory.source.attribution.kind, 'im-description');

  const childStatus = core.archiveBot('delta', { reason: 'retired child' });
  assert.equal(childStatus.status, 'archived');
  core.reportHostService(['delta'], { source: 'stale-host' });
  assert.equal(status(core, 'delta'), 'archived');
  await assert.rejects(() => call('bot_memory_list', 'session-delta', {}), /archived/);
  assert.throws(() => core.cloneBot({ id: 'delta', sourceBotId: 'alice' }), (error) => error.code === 'BOTCORE_BOT_EXISTS');
  // An archived child is retained in the durable registry, not silently forgotten.
  assert.ok(core.listBotStatuses().some((item) => item.id === 'delta' && item.status === 'archived'));
});

test('pause and archive tombstones persist across restart; an unconfirmed host report does not', async (t) => {
  const first = await makeCore(t, { cleanup: false });
  const root = first.root;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cloned = first.core.cloneBot({ id: 'delta', sourceBotId: 'alice', imBotId: 'delta-im' });
  assert.equal(cloned.status.status, 'configured');
  first.core.pauseBot('alice', { reason: 'operator hold' });
  first.core.archiveBot('delta', { reason: 'retired for good' });
  assert.equal(first.core.resumeBot('paused').status, 'configured');
  first.core.dispose();

  const second = await makeCore(t, { root, cleanup: false });
  assert.equal(status(second.core, 'alice'), 'paused');
  assert.equal(status(second.core, 'delta'), 'archived');
  assert.equal(status(second.core, 'paused'), 'paused');
  assert.equal(status(second.core, 'bob'), 'served');
  await assert.rejects(() => second.call('bot_memory_list', 'session-alice', {}), /paused|not served/);
  assert.throws(() => second.core.resumeBot('delta'), (error) => error.code === 'BOTCORE_BOT_ARCHIVED');
  assert.throws(() => second.core.cloneBot({ id: 'delta', sourceBotId: 'alice' }), (error) => error.code === 'BOTCORE_BOT_EXISTS');
  // A restart does not inherit the previous process's volatile host report.
  const freshRoot = await mkdtemp(join(tmpdir(), 'dsh-bot-core-volatile-'));
  t.after(() => fs.rmSync(freshRoot, { recursive: true, force: true }));
  const original = await makeCore(t, { root: freshRoot, cleanup: false });
  original.core.reportHostService(['alice'], { source: 'first-process' });
  original.core.cloneBot({ id: 'delta', sourceBotId: 'alice' });
  assert.equal(status(original.core, 'delta'), 'configured');
  original.core.dispose();
  const restarted = await makeCore(t, { root: freshRoot, cleanup: false });
  assert.equal(status(restarted.core, 'alice'), 'served');
  assert.equal(status(restarted.core, 'delta'), 'configured');
});

test('stage/rename failure injection keeps the old registry or fails closed when atomic rename outcome is ambiguous', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-fault-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let mode = 'before-rename';
  const calls = [];
  const hooks = {
    beforeStage(info) {
      calls.push('beforeStage');
      assert.equal(fs.existsSync(info.path), false);
      if (mode === 'before-stage') throw new Error('injected before-stage failure');
    },
    afterStage(info) {
      calls.push('afterStage');
      assert.equal(fs.existsSync(info.path), true);
      if (mode === 'after-stage') throw new Error('injected after-stage failure');
    },
    beforeRename(info) {
      calls.push('beforeRename');
      assert.equal(fs.existsSync(info.path), true);
      if (mode === 'before-rename') throw new Error('injected before-rename failure');
    },
    renameSync(from, to) {
      calls.push('renameSync');
      if (mode === 'ambiguous-rename') {
        fs.renameSync(from, to);
        throw new Error('injected post-rename failure');
      }
      fs.renameSync(from, to);
    },
  };
  const first = await makeCore(t, { root, hooks, cleanup: false });
  const registryDir = join(root, '.botcore-lifecycle');
  const registryPath = join(registryDir, 'registry.json');
  const before = fs.readFileSync(registryPath, 'utf8');
  const initialRevision = JSON.parse(before).revision;
  const noTemps = () => assert.deepEqual(fs.readdirSync(registryDir).filter((name) => name.endsWith('.tmp')), []);

  mode = 'before-stage';
  assert.throws(() => first.core.pauseBot('alice', { reason: 'stage fail' }), /before-stage failure/);
  noTemps();
  mode = 'after-stage';
  assert.throws(() => first.core.pauseBot('alice', { reason: 'after fail' }), /after-stage failure/);
  noTemps();
  mode = 'before-rename';
  assert.throws(() => first.core.pauseBot('alice', { reason: 'rename fail' }), /before-rename failure/);
  noTemps();
  assert.equal(fs.readFileSync(registryPath, 'utf8'), before);
  assert.equal(first.core.botStatus('alice').status, 'served');
  assert.ok(calls.includes('beforeStage') && calls.includes('afterStage') && calls.includes('beforeRename'));
  assert.equal(JSON.parse(fs.readFileSync(registryPath, 'utf8')).revision, initialRevision);

  // The injected rename DID take effect before reporting failure. The in-memory
  // old writer can no longer prove ownership of the registry and must not serve.
  mode = 'ambiguous-rename';
  assert.throws(() => first.core.pauseBot('alice', { reason: 'durable pause' }), /post-rename failure/);
  noTemps();
  assert.equal(first.core.listBotStatuses === undefined, false);
  assert.throws(() => first.core.botStatus('alice'), (error) => error.code === 'BOTCORE_REGISTRY_CHANGED');
  const prompt = first.ctx.promptContext.text({ agent: { session: { id: 'session-alice' } }, callId: 'after-failure' });
  assert.match(prompt, /temporarily unavailable/);
  assert.doesNotMatch(prompt, /Alice PUBLIC|Bot-scoped context/);
  assert.throws(() => first.core.pauseBot('bob'), (error) => error.code === 'BOTCORE_REGISTRY_CHANGED');
  assert.equal(JSON.parse(fs.readFileSync(registryPath, 'utf8')).bots.find((item) => item.id === 'alice').state, 'paused');
  first.core.dispose();

  // A new owner loads the durable record left by the ambiguous atomic rename.
  mode = 'normal';
  const second = await makeCore(t, { root, hooks, cleanup: false });
  assert.equal(status(second.core, 'alice'), 'paused');
});

test('registry corruption, missing files, and stale in-memory admission fail closed for tools and prompts', async (t) => {
  const { root, core, call, ctx } = await makeCore(t, { cleanup: false });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  core.reportHostService(['alice', 'bob'], { source: 'host-test' });
  await call('bot_memory_remember', 'session-alice', { text: 'ALICE SECRET FOR CORRUPTION TEST' });
  const registryPath = join(root, '.botcore-lifecycle', 'registry.json');
  const original = fs.readFileSync(registryPath, 'utf8');
  const changed = JSON.parse(original);
  changed.revision += 1;
  fs.writeFileSync(registryPath, `${JSON.stringify(changed, null, 2)}\n`);

  assert.throws(() => core.pauseBot('alice'), (error) => error.code === 'BOTCORE_REGISTRY_CHANGED');
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /changed outside this owner/);
  const prompt = ctx.promptContext.text({ agent: { session: { id: 'session-alice' } }, callId: 'corrupt-test' });
  assert.match(prompt, /temporarily unavailable/);
  assert.doesNotMatch(prompt, /ALICE SECRET FOR CORRUPTION TEST|Bot-scoped context/);
  assert.equal(fs.readFileSync(registryPath, 'utf8'), `${JSON.stringify(changed, null, 2)}\n`);

  fs.writeFileSync(registryPath, '{not-json');
  assert.throws(() => core.botStatus('alice'), (error) => error.code === 'BOTCORE_REGISTRY_INVALID');
  assert.match(ctx.promptContext.text({ agent: { session: { id: 'session-alice' } } }), /temporarily unavailable/);
  fs.rmSync(registryPath, { force: true });
  assert.throws(() => core.botStatus('alice'), (error) => error.code === 'BOTCORE_REGISTRY_CHANGED');
  core.dispose();
});

test('links and occupied registry paths fail initialization without following or overwriting the target', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-links-'));
  const outside = await mkdtemp(join(tmpdir(), 'dsh-bot-core-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  // An occupied regular-file target must not be replaced as if it were ours.
  const occupied = await makeCore(t, { cleanup: false });
  const occupiedDir = join(occupied.root, '.botcore-lifecycle');
  const occupiedPath = join(occupiedDir, 'registry.json');
  occupied.core.dispose();
  const saved = join(occupied.root, 'saved-registry.json');
  fs.renameSync(occupiedPath, saved);
  fs.mkdirSync(occupiedPath);
  await assert.rejects(() => makeCore(t, { root: occupied.root, cleanup: false }), (error) => error.code === 'BOTCORE_REGISTRY_UNSAFE_PATH');
  assert.equal(fs.lstatSync(occupiedPath).isDirectory(), true);

  // A file symlink at registry.json is rejected without touching its target.
  const linkRoot = join(root, 'file-link');
  const linkDir = join(linkRoot, '.botcore-lifecycle');
  fs.mkdirSync(linkDir, { recursive: true });
  const outsideFile = join(outside, 'registry-target.json');
  fs.writeFileSync(outsideFile, 'DO NOT TOUCH\n');
  fs.symlinkSync(outsideFile, join(linkDir, 'registry.json'), 'file');
  await assert.rejects(() => makeCore(t, { root: linkRoot, cleanup: false }), (error) => error.code === 'BOTCORE_REGISTRY_UNSAFE_PATH');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'DO NOT TOUCH\n');

  // A Windows junction / directory symlink at .botcore-lifecycle is rejected
  // even when it points to an existing directory with a plausible document.
  const dirRoot = join(root, 'dir-link');
  fs.mkdirSync(dirRoot, { recursive: true });
  const outsideDir = join(outside, 'registry-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(join(outsideDir, 'registry.json'), '{"schema":"botcore-lifecycle-v1","revision":1,"bots":[]}\n');
  fs.symlinkSync(outsideDir, join(dirRoot, '.botcore-lifecycle'), 'junction');
  await assert.rejects(() => makeCore(t, { root: dirRoot, cleanup: false }), (error) => error.code === 'BOTCORE_REGISTRY_UNSAFE_PATH');
  assert.equal(fs.lstatSync(join(dirRoot, '.botcore-lifecycle')).isSymbolicLink(), true);
});

test('outreach tick rechecks admission before delivery; a withdrawn claim is released, not sent or lost', async (t) => {
  const { root, core } = await makeCore(t);
  let tick = 0;
  let now = Date.UTC(2027, 0, 4, 12, 0);
  const clock = () => new Date(now += 1000);
  const store = new MemoryStore({ root: join(root, 'growth-recheck'), clock, idFactory: () => `mem_${++tick}` });
  const bots = [
    { id: 'alice', enabled: true },
    { id: 'bob', enabled: true },
  ];
  const growth = new GrowthService({
    store, bots, clock, logger: { info() {}, warn() {} },
  });
  await growth.observeProfile('alice', { category: 'goal', basis: 'stated', text: 'finish a draft' });
  const profileId = growth.readSync('alice').profiles[0].id;
  await growth.prepareOutreach('alice', {
    message: 'One authorized follow-up', reason: 'User agreed to a reminder',
    basisProfileId: profileId, earliestAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 48 * 3600 * 1000).toISOString(),
  }, { sessionId: 'session-alice', channel: 'native' });
  let checks = 0;
  // Calls: tick precheck, claim inside store.mutate, then post-claim pre-send.
  growth.setAdmissionCheck(() => (++checks !== 3));
  const delivered = [];
  growth.setDeliverer(async (delivery, offer) => { delivered.push({ ...delivery, offer }); });
  const results = await growth.tick();
  assert.equal(delivered.length, 0);
  assert.equal(results[0].status, 'admission-withdrawn');
  const after = growth.readSync('alice').outreach[0];
  assert.equal(after.status, 'pending');
  assert.equal(after.attempts, 0);
  assert.equal(after.claimId ?? null, null);
  assert.equal(after.ownerId ?? null, null);
  // It is eligible again when admission returns; the stable delivery id remains.
  growth.setAdmissionCheck(() => true);
  const resent = await growth.tick();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].idempotencyKey, delivered[0].offer.deliveryId);
  assert.equal(delivered[0].idempotencyKey, resent[0].idempotencyKey);
  assert.equal(resent[0].status, 'sent');
  assert.equal(growth.readSync('alice').outreach.length, 1);
  assert.equal(resent[0].offer.idempotencyKey, delivered[0].idempotencyKey);
  // Integration: the BotCore admission adapter is actually wired to lifecycle
  // state and is also consulted by the live core's GrowthService.
  core.reportHostService(['alice', 'bob'], { source: 'host-test' });
  growth.setAdmissionCheck((botId) => {
    try {
      return core.sourceFor('session-alice', {}).attribution?.botId === botId
        && core.botStatus(botId).admission;
    } catch { return false; }
  });
  assert.equal(core.botStatus('alice').admission, true);
  core.pauseBot('alice');
  assert.equal(core.growth.readSync('alice').outreach.length, 0);
  // The independent service still holds the durable, already-settled send;
  // only the admission-gated readSync view is withheld after the pause.
  assert.equal(growth.readSync('alice').outreach.length, 0);
  assert.equal((await growth.read('alice')).outreach.offers[0].status, 'sent');
});

test('a host report replaces the served roster: omitted and resumed template clones stay unserved until reported', async (t) => {
  const { ctx, core, call } = await makeCore(t);
  core.cloneBot({ id: 'delta', sourceBotId: 'alice', displayName: 'Delta', imBotId: 'delta-im' });
  assert.equal(status(core, 'delta'), 'configured');
  // Resuming a clone does not promote it to served.
  core.pauseBot('delta');
  assert.equal(core.resumeBot('delta').status, 'configured');
  assert.equal(core.botStatus('delta').admission, false);
  const afterOmit = core.reportHostService(['delta'], { source: 'pid-2' });
  assert.equal(afterOmit.find((item) => item.id === 'delta').status, 'served');
  assert.equal(afterOmit.find((item) => item.id === 'alice').status, 'configured');
  assert.equal(afterOmit.find((item) => item.id === 'bob').status, 'configured');
  // An omitted Bot cannot use tools or render its charter.
  await assert.rejects(() => call('bot_memory_list', 'session-alice', {}), /not served/);
  assert.equal(ctx.promptContext.text({ agent: { session: { id: 'session-alice' } } }), '');
  // A paused Bot keeps its durable pause even if a stale report names it.
  core.pauseBot('delta', { reason: 'operator hold' });
  assert.equal(core.reportHostService(['delta'], { source: 'stale' })
    .find((item) => item.id === 'delta').status, 'paused');
  core.config.bindings['session-delta'] = 'delta';
  core.reportHostService(['delta'], { source: 'stale' });
  assert.equal(status(core, 'delta'), 'paused');
  // Lifting the pause while the host still reports it serves it again.
  assert.equal(core.resumeBot('delta').status, 'served');
});

test('a configured Bot that is disabled or unserved never renders its charter through the public context hook', async (t) => {
  const { ctx, core } = await makeCore(t);
  const entry = (id) => ({ agent: { session: { id } }, callId: 'template-hook' });
  assert.match(ctx.promptContext.text(entry('session-alice')), /ALICE PUBLIC CHARTER/);
  assert.equal(ctx.promptContext.text(entry('session-paused')), '');
  // A template clone is configured but unserved: no charter may render for it.
  core.cloneBot({ id: 'delta', sourceBotId: 'alice', charter: 'DELTA PUBLIC CHARTER', imBotId: 'delta-im' });
  core.config.bindings['session-delta'] = 'delta';
  assert.equal(status(core, 'delta'), 'configured');
  assert.equal(ctx.promptContext.text(entry('session-delta')), '');
  assert.equal(status(core, 'alice'), 'configured');
  core.reportHostService(['alice'], { source: 'host-test' });
  assert.match(ctx.promptContext.text(entry('session-alice')), /ALICE PUBLIC CHARTER/);
  assert.equal(ctx.promptContext.text(entry('session-delta')), '');
  assert.equal(ctx.promptContext.text(entry('session-paused')), '');
  assert.equal(core.sourceFor('session-alice', { callId: 'x' }).hostService.source, 'host-test');
  assert.equal(core.sourceFor('session-alice', { callId: 'x' }).toolCallId, 'x');
});
