import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryStore, resolveConfig } from '../index.js';
import { BotCore } from '../src/service.js';
import { BotRuntimeStore, BotRuntimeError, BOT_RUNTIME_FILE } from '../src/runtime-store.js';
import { BotRuntimePolicyBridge } from '../src/runtime-policy-bridge.js';

class FakeCtx {
  constructor() {
    this.tools = { register: () => () => {} };
    this.systemPrompt = { context: () => () => {} };
    this.logger = { info() {}, warn() {} };
  }
  get() { return undefined; }
}

function rawBots() {
  return [
    { id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'ALICE' },
    { id: 'bob', imBotId: 'bob-im', displayName: 'Bob', charter: 'BOB' },
  ];
}

async function start(root, bindings = { 'session-seed': 'alice' }) {
  const ctx = new FakeCtx();
  const config = resolveConfig({ storeRoot: root, bots: rawBots(), bindings });
  const core = new BotCore({ ctx, config, store: new MemoryStore({ root }), logger: ctx.logger }).start();
  return { ctx, core };
}

async function rootFor(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('runtime bindings survive restart and explicit unbind masks a static seed', async (t) => {
  const root = await rootFor(t);
  const first = await start(root);
  assert.deepEqual(first.core.listBindings(), [{ sessionId: 'session-seed', botId: 'alice' }]);
  first.core.bindSession('session-live', 'bob');
  first.core.unbindSession('session-seed');
  assert.deepEqual(first.core.listBindings(), [{ sessionId: 'session-live', botId: 'bob' }]);
  assert.equal(first.core.runtime.revision, 2);
  first.ctx.dispose?.();
  first.core.dispose();

  const second = await start(root);
  t.after(() => { second.ctx.dispose?.(); second.core.dispose(); });
  assert.deepEqual(second.core.listBindings(), [{ sessionId: 'session-live', botId: 'bob' }]);
  assert.equal(second.core.botForSession('session-seed') ?? null, null);
  assert.equal(second.core.botForSession('session-live').id, 'bob');
  const doc = JSON.parse(fs.readFileSync(join(root, BOT_RUNTIME_FILE), 'utf8'));
  assert.equal(doc.bindings['session-seed'], null, 'revocation is persisted as a tombstone');
  assert.equal(doc.revision, 2);
});

test('runtime policy defaults follow the Bot and explicit overrides persist', async (t) => {
  const root = await rootFor(t);
  const first = await start(root);
  assert.deepEqual(first.core.runtimePolicyFor('alice'), {
    permissionPreset: 'danger-full-access', agentPreset: 'cordis',
  });
  first.core.setBotRuntimePolicy('alice', { permissionPreset: 'workspace-write' });
  assert.deepEqual(first.core.runtimePolicyFor('alice'), {
    permissionPreset: 'workspace-write', agentPreset: 'cordis',
  });
  first.core.dispose();

  const second = await start(root);
  t.after(() => second.core.dispose());
  assert.equal(second.core.runtimePolicyFor('alice').permissionPreset, 'workspace-write');
  assert.equal(second.core.runtimePolicyFor('bob').permissionPreset, 'danger-full-access');
  second.core.setBotRuntimePolicy('alice', { permissionPreset: null });
  assert.equal(second.core.runtimePolicyFor('alice').permissionPreset, 'danger-full-access');
});

test('runtime store rejects corruption, invalid input and external replacement', async (t) => {
  const root = await rootFor(t);
  fs.writeFileSync(join(root, BOT_RUNTIME_FILE), '{broken');
  assert.throws(() => new BotRuntimeStore({ root }).initialize(),
    (error) => error instanceof BotRuntimeError && error.code === 'BOTCORE_RUNTIME_CORRUPT');
  fs.rmSync(join(root, BOT_RUNTIME_FILE));
  const store = new BotRuntimeStore({ root }).initialize();
  store.setBinding('session-a', 'alice');
  assert.throws(() => store.setPolicy('alice', { nope: 'x' }), /unknown runtime policy/);
  const doc = JSON.parse(fs.readFileSync(join(root, BOT_RUNTIME_FILE), 'utf8'));
  doc.revision += 1;
  fs.writeFileSync(join(root, BOT_RUNTIME_FILE), JSON.stringify(doc));
  assert.throws(() => store.setBinding('session-b', 'bob'),
    (error) => error instanceof BotRuntimeError && error.code === 'BOTCORE_RUNTIME_CHANGED');
});

test('runtime policy bridge applies a Bot preset once, writes no synthetic user message, and ignores unbound Agents', async (t) => {
  let created;
  const states = new Map();
  const syntheticAnnouncements = [];
  const warnings = [];
  const permissionPresets = {
    current: (session) => states.get(session.id) ?? 'read-only',
    set: (session, name) => {
      states.set(session.id, name);
    },
    apply: () => { throw new Error('initial Bot policy must not use the live-chat notification path'); },
  };
  const approval = { setPolicy: (agent) => syntheticAnnouncements.push(agent) };
  const agents = { list: () => [] };
  const ctx = {
    on: (event, listener) => { if (event === 'agent/created') created = listener; return () => { created = null; }; },
    inject: (_deps, callback) => callback({
      get: (name) => ({ permissionPresets, approval, agents }[name]),
    }),
    get: (name) => ({ permissionPresets, approval, agents }[name]),
  };
  const core = {
    ctx,
    logger: { warn: (message) => warnings.push(message) },
    runtimePolicyFor: (id) => ({ permissionPreset: id === 'alice' ? 'workspace-write' : 'danger-full-access' }),
    botForSession: (id) => ({ 'session-alice': { id: 'alice' }, 'session-bob': { id: 'bob' } }[id] ?? null),
  };
  const bridge = new BotRuntimePolicyBridge(core, { logger: core.logger }).attach();
  t.after(() => bridge.dispose());
  await created({ agent: { session: { id: 'session-alice' } } });
  assert.equal(states.get('session-alice'), 'workspace-write');
  assert.equal(syntheticAnnouncements.length, 0, 'initial policy application injects no user-role notice');
  await created({ agent: { session: { id: 'session-alice' } } });
  assert.equal(states.get('session-alice'), 'workspace-write');
  assert.equal(syntheticAnnouncements.length, 0, 'an already-correct preset is not written twice');
  await created({ agent: { session: { id: 'session-bob' } } });
  assert.equal(states.get('session-bob'), 'danger-full-access');
  const unrelated = { session: { id: 'session-other' } };
  await created({ agent: unrelated });
  assert.equal(states.has('session-other'), false);
  assert.equal(syntheticAnnouncements.length, 0);
  assert.equal(warnings.length, 0);
});
