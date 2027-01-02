import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';
import {
  BOT_ADMIN_RPC_METHOD, BOT_ADMIN_RPC_PATH, botAdminSnapshot, createBotAdminHandler, installBotAdminRpc,
  registerBotAdminRpc,
} from '../src/admin-rpc.js';

class FakeCtx {
  constructor() {
    this.tools = {
      registered: new Map(),
      register: (tool) => {
        this.tools.registered.set(tool.name, tool);
        return () => this.tools.registered.delete(tool.name);
      },
    };
    this.systemPrompt = { context: () => () => {} };
    this.logger = { info() {}, warn() {} };
  }

  effect(factory) { (this.disposers ??= []).push(factory()); }

  get(name) { return name === 'dshIm' ? this.dshIm : undefined; }

  dispose() { for (const dispose of this.disposers ?? []) dispose?.(); }
}

function rawBots() {
  return [
    { id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'ALICE PUBLIC CHARTER' },
    { id: 'bob', imBotId: 'bob-im', displayName: 'Bob', charter: 'BOB PUBLIC CHARTER' },
    { id: 'paused', enabled: false, charter: 'PAUSED CHARTER' },
  ];
}

async function makeCore(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-admin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const clock = () => new Date(Date.UTC(2027, 0, 4, 12, 0, sequence++));
  const ctx = new FakeCtx();
  const config = resolveConfig({ storeRoot: root, bots: rawBots(), bindings: { 'session-alice': 'alice' } });
  const store = new MemoryStore({ root, clock });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  return { root, config, store, ctx, core, clock };
}

function envelope(method, payload, { rpcId = 'r1', overrides = {} } = {}) {
  return { type: 'client-request', rpcId, method: BOT_ADMIN_RPC_METHOD, payload: { method, payload }, ...overrides };
}

async function post(fetch, body, { headers = {}, method = 'POST' } = {}) {
  const request = new Request(`http://127.0.0.1${BOT_ADMIN_RPC_PATH}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: method === 'GET' || method === 'HEAD' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return fetch(request);
}

async function makeRpc(t, { authority } = {}) {
  const made = await makeCore(t);
  let captured;
  let disposed = false;
  const connection = {
    fetch: {
      register(definition) {
        captured = definition;
        return () => { disposed = true; };
      },
    },
  };
  const dispose = installBotAdminRpc({ connection }, made.core, { authority });
  const call = async (method, payload = {}) => {
    const response = await post(captured.fetch, envelope(method, payload));
    assert.equal(response.headers.get('content-type'), 'application/json');
    const reply = await response.json();
    assert.equal(reply.type, 'server-response');
    assert.equal(reply.rpcId, 'r1');
    return reply.result;
  };
  return { ...made, connection, captured, call, dispose, wasDisposed: () => disposed };
}

test('installBotAdminRpc registers one buffered POST route on the Connection Fetch registry', async (t) => {
  const rpc = await makeRpc(t);
  assert.equal(rpc.captured.path, '/api/botcore/bot-admin');
  assert.deepEqual(rpc.captured.methods, ['POST']);
  assert.equal(rpc.captured.requestBody, 'buffered');
  assert.equal(typeof rpc.captured.fetch, 'function');
  assert.equal(typeof rpc.dispose, 'function');
  rpc.dispose();
  assert.equal(rpc.wasDisposed(), true);
  assert.throws(() => installBotAdminRpc({}, rpc.core), /Connection Fetch registry is required/);
});

test('the route rejects wrong methods, content types, malformed JSON and invalid envelopes', async (t) => {
  const rpc = await makeRpc(t);
  const fetch = rpc.captured.fetch;
  assert.equal((await post(fetch, envelope('snapshot', {}), { method: 'GET' })).status, 405);
  const wrongType = await post(fetch, envelope('snapshot', {}), { headers: { 'content-type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  assert.equal((await post(fetch, '{not json')).status, 400);
  for (const bad of [
    envelope('snapshot', {}, { overrides: { type: 'server-response' } }),
    envelope('snapshot', {}, { overrides: { method: 'other/endpoint' } }),
    envelope('snapshot', {}, { overrides: { rpcId: 7 } }),
    { type: 'client-request', rpcId: 'r1', method: BOT_ADMIN_RPC_METHOD, payload: { method: 'snapshot' } },
  ]) {
    const response = await post(fetch, bad);
    assert.equal(response.status, 200);
    const reply = await response.json();
    assert.equal(reply.result.ok, false);
    assert.equal(reply.result.error.code, 'gateway/bad-request');
    assert.deepEqual(reply.result.error.details, {});
  }
  const handler = createBotAdminHandler(rpc.core);
  assert.equal((await handler('snapshot', null)).error.code, 'bad-request');
  assert.equal((await handler('', {})).error.code, 'bad-request');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await handler('snapshot', {}, aborted.signal)).error.code, 'cancelled');
  assert.deepEqual(await rpc.call('nope', {}), {
    ok: false, error: { code: 'botcore-admin/unknown-method', message: 'Unknown method: nope', details: {} },
  });
});

test('loopback policy refuses non-local Host or Origin before dispatch', async (t) => {
  const rpc = await makeRpc(t, { authority: 'loopback' });
  const fetch = rpc.captured.fetch;
  const remote = new Request('http://example.test/api/botcore/bot-admin', {
    method: 'POST', headers: { 'content-type': 'application/json', host: 'example.test' }, body: JSON.stringify(envelope('snapshot', {})),
  });
  assert.equal((await fetch(remote)).status, 403);
  const crossOrigin = new Request('http://127.0.0.1/api/botcore/bot-admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1', origin: 'https://evil.example' },
    body: JSON.stringify(envelope('snapshot', {})),
  });
  assert.equal((await fetch(crossOrigin)).status, 403);
  // Node's Request does not synthesize a Host header, so set what a real HTTP
  // client sends; a missing Host is refused fail-closed by the loopback policy.
  const noHost = new Request('http://127.0.0.1/api/botcore/bot-admin', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope('snapshot', {})),
  });
  assert.equal((await fetch(noHost)).status, 403);
  const local = new Request('http://127.0.0.1/api/botcore/bot-admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1:58542', origin: 'http://127.0.0.1:58542' },
    body: JSON.stringify(envelope('snapshot', {})),
  });
  const ok = await fetch(local);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.ok, true);
});

test('snapshot lists every configured and template Bot with lifecycle status and bindings', async (t) => {
  const { core, root } = await makeCore(t);
  const snapshot = botAdminSnapshot(core);
  assert.equal(typeof snapshot.revision, 'number');
  assert.deepEqual(snapshot.bindings, [{ sessionId: 'session-alice', botId: 'alice' }]);
  const byId = new Map(snapshot.bots.map((bot) => [bot.id, bot]));
  assert.equal(byId.get('alice').displayName, 'Alice');
  assert.equal(byId.get('alice').imBotId, 'alice-im');
  assert.equal(byId.get('alice').charter, 'ALICE PUBLIC CHARTER');
  assert.equal(byId.get('alice').workspace, join(root, 'workspaces', 'alice'));
  assert.equal(byId.get('bob').workspace, join(root, 'workspaces', 'bob'));
  assert.notEqual(byId.get('alice').workspace, byId.get('bob').workspace);
  assert.equal(byId.get('alice').status, 'served');
  assert.equal(byId.get('paused').status, 'paused');
  // No private memory content is exposed on the management snapshot.
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('memories'), false);
});

test('create makes a Bot served immediately; duplicate ids fail cleanly; archived ids stay reserved', async (t) => {
  const rpc = await makeRpc(t);
  const created = await rpc.call('create', { id: 'writer', displayName: '文案 Bot', imBotId: 'writer-im', charter: 'Write concise drafts.' });
  assert.equal(created.ok, true);
  const writer = created.value.bots.find((bot) => bot.id === 'writer');
  assert.equal(writer.status, 'served');
  assert.equal(writer.admission, true);
  assert.equal(writer.kind, 'template');
  assert.equal(writer.displayName, '文案 Bot');
  assert.equal(writer.imBotId, 'writer-im');
  assert.equal(writer.charter, 'Write concise drafts.');
  assert.equal(writer.origin.sourceBotId, 'writer');
  // Reported-but-paused Bots are not silently dropped while adding the new one.
  assert.equal(created.value.bots.find((bot) => bot.id === 'paused').status, 'paused');

  const duplicate = await rpc.call('create', { id: 'writer', displayName: 'Again' });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.error.code, 'BOTCORE_BOT_EXISTS');
  assert.deepEqual(duplicate.error.details, {});

  const conflict = await rpc.call('create', { id: 'other', displayName: 'Other', imBotId: 'alice-im' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'BOTCORE_IM_ID_CONFLICT');

  const unknownField = await rpc.call('create', { id: 'x', displayName: 'X', enabled: true });
  assert.equal(unknownField.ok, false);
  assert.equal(unknownField.error.code, 'BOTCORE_LIFECYCLE_INPUT');

  // Workspace is accepted on create, defaults per Bot, and conflicts are surfaced by code.
  const explicit = await rpc.call('create', { id: 'carol', displayName: 'Carol', workspace: join(rpc.root, 'custom', 'carol') });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.value.bots.find((bot) => bot.id === 'carol').workspace, join(rpc.root, 'custom', 'carol'));
  const overlap = await rpc.call('create', { id: 'mallory', displayName: 'Mallory', workspace: join(rpc.root, 'workspaces', 'alice') });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error.code, 'BOTCORE_WORKSPACE_CONFLICT');
  assert.deepEqual(overlap.error.details, {});
  const relativeWorkspace = await rpc.call('create', { id: 'rel', displayName: 'Rel', workspace: 'relative/dir' });
  assert.equal(relativeWorkspace.error.code, 'BOTCORE_LIFECYCLE_INPUT');
  assert.equal(rpc.core.listBotStatuses().some((bot) => bot.id === 'rel'), false);

  const invalidId = await rpc.call('create', { id: 'Bad Id!', displayName: 'Bad' });
  assert.equal(invalidId.error.code, 'BOTCORE_LIFECYCLE_INPUT');

  await rpc.call('archive', { botId: 'writer' });
  const resurrect = await rpc.call('create', { id: 'writer', displayName: 'Again' });
  assert.equal(resurrect.error.code, 'BOTCORE_BOT_EXISTS');
});

test('update, pause, resume and archive keep one consistent lifecycle and reject writes to archived Bots', async (t) => {
  const rpc = await makeRpc(t);
  const created = await rpc.call('create', { id: 'writer', displayName: 'Writer', charter: 'v1' });
  const revisionAfterCreate = created.value.revision;

  const updated = await rpc.call('update', { botId: 'writer', displayName: '文案助手', charter: 'v2' });
  assert.equal(updated.ok, true);
  const writer = updated.value.bots.find((bot) => bot.id === 'writer');
  assert.equal(writer.displayName, '文案助手');
  assert.equal(writer.charter, 'v2');
  assert.equal(writer.status, 'served');
  assert.ok(updated.value.revision > revisionAfterCreate);

  const unchanged = await rpc.call('update', { botId: 'writer', displayName: '文案助手' });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.value.revision, updated.value.revision);

  // Workspace editing through the same admin channel: persisted in the snapshot,
  // conflicts rejected atomically, malformed paths rejected by lifecycle validation.
  const moved = await rpc.call('update', { botId: 'writer', workspace: join(rpc.root, 'moved', 'writer') });
  assert.equal(moved.ok, true);
  assert.equal(moved.value.bots.find((bot) => bot.id === 'writer').workspace, join(rpc.root, 'moved', 'writer'));
  const back = await rpc.call('update', { botId: 'writer', workspace: updated.value.bots.find((bot) => bot.id === 'writer').workspace });
  assert.equal(back.ok, true);
  assert.equal(back.value.bots.find((bot) => bot.id === 'writer').workspace, updated.value.bots.find((bot) => bot.id === 'writer').workspace);
  assert.equal(moved.value.revision, unchanged.value.revision + 1, 'a real workspace change bumps the revision');
  assert.equal(back.value.revision, moved.value.revision + 1, 'changing it back is another real change');
  const occupied = await rpc.call('update', { botId: 'writer', workspace: join(rpc.root, 'workspaces', 'alice') });
  assert.equal(occupied.ok, false);
  assert.equal(occupied.error.code, 'BOTCORE_WORKSPACE_CONFLICT');
  assert.deepEqual(occupied.error.details, {});
  const unchangedAfterConflict = await rpc.call('update', { botId: 'writer', displayName: '文案助手' });
  assert.equal(unchangedAfterConflict.ok, true);
  assert.equal(unchangedAfterConflict.value.bots.find((bot) => bot.id === 'writer').workspace, updated.value.bots.find((bot) => bot.id === 'writer').workspace);
  assert.equal((await rpc.call('update', { botId: 'writer', workspace: 42 })).error.code, 'BOTCORE_LIFECYCLE_INPUT');

  const missing = await rpc.call('update', { botId: 'ghost', displayName: 'X' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'BOTCORE_BOT_NOT_FOUND');

  const paused = await rpc.call('pause', { botId: 'writer', reason: 'maintenance window' });
  assert.equal(paused.ok, true);
  const pausedBot = paused.value.bots.find((bot) => bot.id === 'writer');
  assert.equal(pausedBot.status, 'paused');
  assert.equal(pausedBot.pauseReason, 'maintenance window');
  assert.equal(pausedBot.admission, false);

  const resumed = await rpc.call('resume', { botId: 'writer' });
  assert.equal(resumed.value.bots.find((bot) => bot.id === 'writer').status, 'served');

  const archived = await rpc.call('archive', { botId: 'writer', reason: 'retired' });
  assert.equal(archived.ok, true);
  const archivedBot = archived.value.bots.find((bot) => bot.id === 'writer');
  assert.equal(archivedBot.status, 'archived');
  assert.equal(archivedBot.archiveReason, 'retired');

  for (const [method, payload] of [
    ['update', { botId: 'writer', displayName: 'Nope' }],
    ['pause', { botId: 'writer' }],
    ['resume', { botId: 'writer' }],
    ['bind', { sessionId: 'session-x', botId: 'writer' }],
  ]) {
    const refused = await rpc.call(method, payload);
    assert.equal(refused.ok, false, method);
    assert.equal(refused.error.code, 'BOTCORE_BOT_ARCHIVED', method);
  }
  const badField = await rpc.call('update', { botId: 'alice', displayName: 'Alice', enabled: false });
  assert.equal(badField.error.code, 'BOTCORE_LIFECYCLE_INPUT');
  const notString = await rpc.call('update', { botId: 'alice', displayName: 42 });
  assert.equal(notString.error.code, 'BOTCORE_LIFECYCLE_INPUT');
});

test('bind and unbind manage explicit session attribution through the admin channel', async (t) => {
  const rpc = await makeRpc(t);
  await rpc.call('create', { id: 'writer', displayName: 'Writer' });
  const bound = await rpc.call('bind', { sessionId: ' session-new ', botId: 'writer' });
  assert.equal(bound.ok, true);
  assert.ok(bound.value.bindings.some((entry) => entry.sessionId === 'session-new' && entry.botId === 'writer'));
  assert.deepEqual(rpc.core.listBindings(), bound.value.bindings);

  const rebound = await rpc.call('bind', { sessionId: 'session-new', botId: 'bob' });
  assert.equal(rebound.value.bindings.filter((entry) => entry.sessionId === 'session-new').length, 1);
  assert.equal(rebound.value.bindings.find((entry) => entry.sessionId === 'session-new').botId, 'bob');

  const unknownBot = await rpc.call('bind', { sessionId: 'session-x', botId: 'ghost' });
  assert.equal(unknownBot.ok, false);
  assert.equal(unknownBot.error.code, 'BOTCORE_BOT_NOT_FOUND');

  const badSession = await rpc.call('bind', { sessionId: '   ', botId: 'bob' });
  assert.equal(badSession.ok, false);
  assert.equal(badSession.error.code, 'BOTCORE_LIFECYCLE_INPUT');

  const unbound = await rpc.call('unbind', { sessionId: 'session-new' });
  assert.equal(unbound.ok, true);
  assert.equal(unbound.value.bindings.some((entry) => entry.sessionId === 'session-new'), false);
  // Unbinding an absent binding is idempotent.
  assert.equal((await rpc.call('unbind', { sessionId: 'session-new' })).ok, true);
});

test('refresh tolerates a missing dsh-im roster and the handler reports domain errors with stable codes', async (t) => {
  const rpc = await makeRpc(t);
  const refreshed = await rpc.call('refresh', {});
  assert.equal(refreshed.ok, true);
  assert.ok(Array.isArray(refreshed.value.bots));

  const handler = createBotAdminHandler(rpc.core, { logger: { warn() {} } });
  const result = await handler('pause', { botId: 'ghost' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BOTCORE_BOT_NOT_FOUND');
  assert.deepEqual(result.error.details, {});

  // An unexpected internal failure never leaks as success.
  const broken = { listBotStatuses() { throw new Error('disk on fire'); } };
  const failed = await createBotAdminHandler(broken)('snapshot', {});
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'botcore-admin/failed');
  assert.match(failed.error.message, /disk on fire/);

  const registry = { fetch: { register() { throw new Error('route already exists'); } } };
  assert.throws(() => registerBotAdminRpc({ connection: registry }, handler), /route already exists/);
});

test('operator memory methods list, add, correct, confirm and forget through the BotCore service', async (t) => {
  const rpc = await makeRpc(t);

  const empty = await rpc.call('memories', { botId: 'alice' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value, { botId: 'alice', status: 'active', items: [] });

  const added = await rpc.call('memoryAdd', { botId: 'alice', kind: 'preference', text: '  prefers brief answers  ' });
  assert.equal(added.ok, true);
  assert.equal(added.value.botId, 'alice');
  assert.equal(added.value.memory.kind, 'preference');
  assert.equal(added.value.memory.status, 'active');
  assert.equal(added.value.memory.origin, 'user_explicit');
  const firstId = added.value.memory.id;

  const listed = await rpc.call('memories', { botId: 'alice', status: 'all', limit: 5 });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.items.length, 1);
  assert.equal(listed.value.items[0].text, 'prefers brief answers');
  // Private memory of one Bot never leaks into another Bot's admin listing.
  assert.deepEqual((await rpc.call('memories', { botId: 'bob', status: 'all' })).value.items, []);

  const corrected = await rpc.call('memoryCorrect', { botId: 'alice', memoryId: firstId, text: 'prefers concise answers' });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.value.old.status, 'superseded');
  assert.equal(corrected.value.new.status, 'active');
  assert.equal(corrected.value.new.replaces, firstId);

  const candidate = await rpc.core.addMemory('alice', { kind: 'fact', text: 'uses Windows' }, { sessionId: 'session-alice', channel: 'native', interface: 'tool' }, { status: 'candidate', origin: 'assistant_inferred' });
  const confirmed = await rpc.call('memoryConfirm', { botId: 'alice', memoryId: candidate.id });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.value.memory.status, 'active');

  const forgotten = await rpc.call('memoryForget', { botId: 'alice', memoryId: corrected.value.new.id, reason: 'no longer relevant' });
  assert.equal(forgotten.ok, true);
  assert.equal(forgotten.value.memory.status, 'forgotten');

  const statuses = (await rpc.call('memories', { botId: 'alice', status: 'all' })).value.items.map((item) => item.status).sort();
  assert.deepEqual(statuses, ['active', 'forgotten', 'superseded']);
});

test('operator memory methods validate input and refuse writes to archived Bots while reads stay open', async (t) => {
  const rpc = await makeRpc(t);
  const added = await rpc.call('memoryAdd', { botId: 'alice', text: 'kept for audit' });
  const memoryId = added.value.memory.id;
  assert.equal(added.value.memory.kind, 'fact');

  for (const [method, payload] of [
    ['memories', {}],
    ['memories', { botId: 'alice', status: 'bogus' }],
    ['memories', { botId: 'alice', status: 'all', limit: 0 }],
    ['memories', { botId: 'alice', status: 'all', limit: 1000 }],
    ['memoryAdd', { botId: 'alice', text: '   ' }],
    ['memoryAdd', { botId: 'alice', kind: 'bogus', text: 'x' }],
    ['memoryAdd', { botId: 'alice', text: 'x'.repeat(4001) }],
    ['memoryCorrect', { botId: 'alice', memoryId: '', text: 'x' }],
    ['memoryCorrect', { botId: 'alice', memoryId, text: '' }],
    ['memoryForget', { botId: 'alice', memoryId: 42 }],
    ['memoryForget', { botId: 'alice', memoryId, reason: 'r'.repeat(501) }],
    ['memoryConfirm', { botId: 'alice' }],
  ]) {
    const result = await rpc.call(method, payload);
    assert.equal(result.ok, false, `${method} ${JSON.stringify(payload).slice(0, 60)}`);
    assert.equal(result.error.code, 'BOTCORE_LIFECYCLE_INPUT', method);
    assert.deepEqual(result.error.details, {});
  }

  const ghost = await rpc.call('memories', { botId: 'ghost' });
  assert.equal(ghost.ok, false);
  assert.equal(ghost.error.code, 'BOTCORE_BOT_NOT_FOUND');

  const missing = await rpc.call('memoryCorrect', { botId: 'alice', memoryId: 'mem_missing', text: 'x' });
  assert.equal(missing.ok, false);

  // alice is a served Bot: writes are allowed. Archive bob after writing once.
  await rpc.call('memoryAdd', { botId: 'bob', text: 'bob memory' });
  const archived = await rpc.call('archive', { botId: 'bob', reason: 'done' });
  assert.equal(archived.value.bots.find((bot) => bot.id === 'bob').status, 'archived');

  const readOnly = await rpc.call('memories', { botId: 'bob', status: 'all' });
  assert.equal(readOnly.ok, true);
  assert.equal(readOnly.value.items.length, 1);
  for (const [method, payload] of [
    ['memoryAdd', { botId: 'bob', text: 'nope' }],
    ['memoryCorrect', { botId: 'bob', memoryId: readOnly.value.items[0].id, text: 'nope' }],
    ['memoryForget', { botId: 'bob', memoryId: readOnly.value.items[0].id }],
    ['memoryConfirm', { botId: 'bob', memoryId: readOnly.value.items[0].id }],
  ]) {
    const refused = await rpc.call(method, payload);
    assert.equal(refused.ok, false, method);
    assert.equal(refused.error.code, 'BOTCORE_BOT_ARCHIVED', method);
  }
  assert.equal((await rpc.call('memories', { botId: 'bob', status: 'all' })).value.items[0].text, 'bob memory');
});

test('growth overview returns only active profiles and persona plus a trimmed outreach queue', async (t) => {
  const rpc = await makeRpc(t);
  const empty = await rpc.call('growth', { botId: 'alice' });
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.value, {
    botId: 'alice', profiles: [], profileBudget: { used: 0, limit: 1375, maxItems: 32 }, persona: [], moments: [], reflections: [],
    review: { totalTurns: 0, turnsSinceReflection: 0, totalReflections: 0, lastTurnAt: null, lastReflectionAt: null },
    autoReview: { totalReviews: 0, totalProfileReviews: 0, totalProfileItems: 0, lastReviewAt: null, lastStatus: null },
    autoReflection: { enabled: true, everyTurns: 6 },
    outreach: [], outreachMuted: false,
  });

  const profile = await rpc.core.growth.observeProfile('alice', { category: 'goal', basis: 'stated', text: 'Finish release verification' });
  await rpc.core.growth.refineSelf('alice', { action: 'add', facet: 'voice', text: 'Lead with the conclusion' });
  await rpc.core.growth.prepareOutreach('alice', {
    message: 'Should we finish the release verification together?', reason: 'Continue the stated goal', basisProfileId: profile.id,
    earliestAt: '2027-01-05T01:00:00.000Z', expiresAt: '2027-01-07T01:00:00.000Z',
  });
  const moment = await rpc.core.growth.recordMoment('alice', { title: 'Picked the release checklist together', detail: 'The user chose the first verification step.', meaning: 'She likes concrete choices' });
  await rpc.core.growth.noteTurn('alice');
  const reflection = await rpc.core.growth.recordReflection('alice', {
    situation: 'The checklist felt too broad.', response: 'Offered one concrete first step and a short reason.',
    outcome: 'The user picked the first step and seemed relieved.', lesson: 'Offer one concrete first step when a plan feels too broad.',
  });
  const overview = await rpc.call('growth', { botId: 'alice' });
  assert.equal(overview.ok, true);
  assert.equal(overview.value.botId, 'alice');
  assert.equal(overview.value.profiles.length, 1);
  assert.equal(overview.value.profiles[0].text, 'Finish release verification');
  assert.equal(overview.value.profiles[0].evidence, null);
  assert.equal(overview.value.profileBudget.used, 'Finish release verification'.length);
  assert.equal(overview.value.profileBudget.limit, 1375);
  assert.equal(overview.value.persona.length, 1);
  assert.equal(overview.value.persona[0].text, 'Lead with the conclusion');
  assert.equal(overview.value.outreach.length, 1);
  assert.equal(overview.value.outreach[0].status, 'pending');
  assert.deepEqual(overview.value.moments.map((item) => item.id), [moment.id]);
  assert.equal(overview.value.moments[0].title, 'Picked the release checklist together');
  assert.equal(overview.value.moments[0].meaning, 'She likes concrete choices');
  assert.deepEqual(overview.value.reflections.map((item) => item.id), [reflection.id]);
  assert.equal(overview.value.reflections[0].status, 'learning');
  assert.equal(overview.value.reflections[0].lesson, 'Offer one concrete first step when a plan feels too broad.');
  assert.equal(overview.value.review.totalTurns, 1);
  assert.equal(overview.value.review.turnsSinceReflection, 0);
  assert.equal(overview.value.review.totalReflections, 1);
  assert.deepEqual(overview.value.autoReflection, { enabled: true, everyTurns: 6 });
  const scheduledTurns = rpc.core.config.growth.reflectEveryTurns;
  try {
    rpc.core.config.growth.reflectEveryTurns = 0;
    const pausedCadence = await rpc.call('growth', { botId: 'alice' });
    assert.deepEqual(pausedCadence.value.autoReflection, { enabled: false, everyTurns: null });
    rpc.core.config.growth.reflectEveryTurns = 12;
    const slowerCadence = await rpc.call('growth', { botId: 'alice' });
    assert.deepEqual(slowerCadence.value.autoReflection, { enabled: true, everyTurns: 12 });
  } finally {
    rpc.core.config.growth.reflectEveryTurns = scheduledTurns;
  }
  await rpc.core.growth.forgetMoment('alice', { momentId: moment.id });
  await rpc.core.growth.dismissReflection('alice', { reflectionId: reflection.id });
  const hidden = await rpc.call('growth', { botId: 'alice' });
  assert.deepEqual(hidden.value.moments, []);
  assert.deepEqual(hidden.value.reflections, []);
  // Internal delivery credentials never cross the admin boundary.
  const serialized = JSON.stringify(overview.value);
  assert.equal(serialized.includes('idempotencyKey'), false);
  assert.equal(serialized.includes('deliveryId'), false);

  assert.equal((await rpc.call('growth', { botId: 'ghost' })).error.code, 'BOTCORE_BOT_NOT_FOUND');
  assert.equal((await rpc.call('growth', {})).error.code, 'BOTCORE_LIFECYCLE_INPUT');
});
