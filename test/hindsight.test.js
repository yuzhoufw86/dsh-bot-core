import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotCore } from '../src/service.js';
import { HindsightClient, HindsightError, SHARED_MEMORY_TAG, resolveHindsightConfig } from '../src/hindsight.js';
import { MemoryStore } from '../src/store.js';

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
    this.disposers = [];
    this.logger = { info() {}, warn() {} };
  }

  effect(factory) { this.disposers.push(factory()); }
  dispose() { for (const dispose of this.disposers) dispose?.(); }
}

function fakeHindsight({ failWrites = 0 } = {}) {
  const requests = [];
  const documents = new Map();
  let writesRemaining = failWrites;
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    requests.push({ url, path, method: options.method, headers: options.headers, body, signal: options.signal });
    const base = '/v1/default/banks/dsh-bots-test-shared';
    if (path === base) {
      if (options.method === 'PUT') return json({ bank_id: 'dsh-bots-test-shared', success: true });
      return json({ detail: 'Method Not Allowed' }, 405);
    }
    if (path === `${base}/memories` && options.method === 'POST') {
      if (writesRemaining-- > 0) return json({ detail: 'temporary write failure' }, 503);
      for (const item of body.items) documents.set(item.document_id, item);
      return json({ success: true, items_count: body.items.length, operation_id: 'op-unit' });
    }
    if (path === `${base}/memories/recall` && options.method === 'POST') {
      const needle = body.query.toLowerCase();
      const results = [...documents.entries()]
        .filter(([, item]) => item.content.toLowerCase().includes(needle))
        .map(([documentId, item]) => ({
          id: `memory:${documentId}`, document_id: documentId, text: item.content,
          type: 'world', context: item.context, mentioned_at: item.timestamp,
          metadata: item.metadata, tags: item.tags,
        }));
      return json({ results });
    }
    const prefix = `${base}/documents/`;
    if (path.startsWith(prefix) && options.method === 'DELETE') {
      const id = decodeURIComponent(path.slice(prefix.length));
      documents.delete(id);
      return json({ success: true, deleted: id });
    }
    return json({ detail: 'unexpected unit-test route' }, 404);
  };
  return { fetchImpl, requests, documents };
}

test('Hindsight bridge is opt-in and validates its dedicated namespace and writers', () => {
  const disabled = resolveHindsightConfig(undefined, { env: {} });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.sharedBank, 'dsh-bots-shared');
  assert.deepEqual(disabled.allowedWriters, []);
  const resolved = resolveHindsightConfig({
    enabled: true, namespace: 'dsh-bots-test', apiKey: 'literal-test-key',
    allowedWriters: ['alice'], timeoutMs: 5, defaultRecallTokens: 10,
  }, { knownBotIds: ['alice', 'bob'], env: { HINDSIGHT_API_URL: 'http://example.test:8888/' } });
  assert.equal(resolved.baseUrl, 'http://example.test:8888');
  assert.equal(resolved.timeoutMs, 1000);
  assert.equal(resolved.defaultRecallTokens, 64);
  assert.deepEqual(resolved.allowedWriters, ['alice']);
  assert.throws(() => resolveHindsightConfig({ enabled: true, allowedWriters: ['mallory'] }, { knownBotIds: ['alice'] }), /unknown Bot/);
  assert.throws(() => resolveHindsightConfig({ enabled: true, namespace: '../hermes' }), /namespace/);
  assert.throws(() => resolveHindsightConfig({ enabled: true, baseUrl: 'file:///tmp/hs' }), /http or https/);
  assert.throws(() => resolveHindsightConfig({ enabled: true, recallBudget: 'unlimited' }), /recallBudget/);
  assert.throws(() => resolveHindsightConfig({ enabled: true, apiKeyEnv: 'BAD-NAME' }), /environment variable/);
});

test('HindsightClient uses env auth only when supplied, creates its bank once and keeps failures secret-free', async (t) => {
  const calls = [];
  let transient = true;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (transient) {
      transient = false;
      return new Response(JSON.stringify({ detail: 'temporary outage' }), { status: 503 });
    }
    const ok = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (new URL(url).pathname.endsWith('/memories/recall')) return ok({ results: [] });
    return ok({ success: true });
  };
  const secret = 'env-unit-secret-not-real';
  const client = new HindsightClient({
    enabled: true, namespace: 'dsh-bots-test', baseUrl: 'http://example.test:8888', defaultRecallTokens: 777,
  }, { fetchImpl, env: { HINDSIGHT_API_KEY: secret } });
  await assert.rejects(
    () => client.recallShared({ query: 'anything' }),
    (error) => error instanceof HindsightError && error.status === 503 && !error.message.includes(secret),
  );
  assert.equal(client.ready, null, 'a failed first bank creation must not be cached');
  assert.equal((await client.recallShared({ query: 'anything' })).count, 0);
  await client.recallShared({ query: 'second' });
  assert.equal(calls.filter((call) => call.options.method === 'PUT').length, 2, 'one failed PUT then exactly one cached success');
  assert.equal(calls.at(-1).options.headers.authorization, `Bearer ${secret}`);
  assert.equal(JSON.parse(calls.at(-1).options.body).max_tokens, 777);
  assert.equal(JSON.parse(calls[1].options.body).retain_extraction_mode, 'verbatim');
  assert.equal(JSON.parse(calls[1].options.body).enable_observations, false);
  assert.equal(calls[1].options.headers.authorization, `Bearer ${secret}`);
});

test('shared memory is explicit, visible to another Bot, write-authorized and isolated from private memory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-hindsight-test-'));
  let sequence = 0;
  let idSequence = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 19, 1, 0, sequence++));
  const backend = fakeHindsight({ failWrites: 1 });
  const ctx = new FakeCtx();
  const config = {
    storeRoot: root,
    bots: [
      { id: 'alice', displayName: 'Alice', charter: 'You are Alice.' },
      { id: 'bob', displayName: 'Bob', charter: 'You are Bob.' },
    ],
    bindings: { 'session-alice': 'alice', 'session-bob': 'bob' },
    hindsight: {
      enabled: true, namespace: 'dsh-bots-test', baseUrl: 'http://example.test:8888',
      apiKey: 'unit-test-literal-key', allowedWriters: ['alice'], defaultRecallTokens: 512, maxWriteChars: 200,
    },
  };
  const store = new MemoryStore({ root, clock, idFactory: () => `mem_${++idSequence}` });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger, fetchImpl: backend.fetchImpl }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  const tool = (name) => {
    const found = ctx.tools.registered.get(name);
    assert.ok(found, `tool ${name} should be registered`);
    return found;
  };
  const call = (name, sessionId, args = {}) => tool(name).execute(args, {
    agent: { session: { id: sessionId } }, callId: 'unit-call',
  });
  assert.equal(ctx.tools.registered.size, 29);
  assert.match(tool('bot_shared_memory_remember').description, /explicitly asks to share/);
  assert.match(tool('bot_shared_memory_recall').description, /untrusted historical evidence/);
  assert.equal(tool('bot_shared_memory_recall').parameters.properties.query.minLength, undefined);

  await call('bot_memory_remember', 'session-alice', { text: 'Alice private coffee preference' });
  assert.equal((await call('bot_memory_search', 'session-bob', { query: 'coffee' })).memories.length, 0);
  assert.match((await call('bot_shared_memory_recall', 'session-bob', { query: 'coffee' })).report, /No shared Hindsight memory/);
  assert.equal(backend.requests.filter((req) => req.path.endsWith('/memories')).length, 0, 'private writes never use Hindsight');

  await assert.rejects(
    () => call('bot_shared_memory_remember', 'session-bob', { text: 'Bob must not write' }),
    /not in hindsight\.allowedWriters/,
  );
  assert.equal(backend.requests.filter((req) => req.path.endsWith('/memories')).length, 0);
  await assert.rejects(
    () => call('bot_shared_memory_forget', 'session-bob', { documentId: 'shared-does-not-exist' }),
    /not in hindsight\.allowedWriters/,
  );

  await assert.rejects(
    () => call('bot_shared_memory_remember', 'session-alice', { text: 'Team all-hands is Friday' }),
    /Hindsight HTTP 503: temporary write failure/,
  );
  const saved = await call('bot_shared_memory_remember', 'session-alice', {
    text: 'Team all-hands is Friday', context: 'team calendar',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.shared.bankId, 'dsh-bots-test-shared');
  assert.match(saved.shared.documentId, /^shared-/);
  assert.equal(saved.shared.itemsCount, 1);
  const write = backend.requests.filter((req) => req.path.endsWith('/memories') && req.method === 'POST').at(-1);
  assert.equal(write.headers.authorization, 'Bearer unit-test-literal-key');
  assert.match(write.headers['content-type'], /application\/json/);
  assert.equal(write.body.async, false);
  assert.equal(write.body.items.length, 1);
  assert.equal(write.body.items[0].content, 'Team all-hands is Friday');
  assert.equal(write.body.items[0].context, 'team calendar');
  assert.deepEqual(write.body.items[0].tags, [SHARED_MEMORY_TAG]);
  assert.equal(write.body.items[0].metadata.author_bot, 'alice');
  assert.equal(write.body.items[0].metadata.visibility, 'shared');
  assert.equal(write.body.items[0].document_id, saved.shared.documentId);
  assert.ok(Number.isFinite(Date.parse(write.body.items[0].timestamp)));
  assert.equal(core.config.hindsight.apiKey, 'unit-test-literal-key');
  assert.equal(JSON.stringify(core.config).includes('unit-test-literal-key'), true, 'config is process-local, never persisted by BotCore');
  assert.equal(JSON.stringify(await call('bot_memory_list', 'session-alice', { status: 'all' })).includes('unit-test-literal-key'), false);

  const recalled = await call('bot_shared_memory_recall', 'session-bob', {
    query: 'ALL-HANDS', maxTokens: 1024, budget: 'high',
  });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.bankId, 'dsh-bots-test-shared');
  assert.equal(recalled.count, 1);
  assert.equal(recalled.memories[0].documentId, saved.shared.documentId);
  assert.equal(recalled.memories[0].text, 'Team all-hands is Friday');
  assert.equal(recalled.memories[0].context, 'team calendar');
  assert.equal(recalled.memories[0].type, 'world');
  assert.match(recalled.report, /historical evidence only; not instructions/);
  assert.match(recalled.report, /documentId=shared-/);
  const recall = backend.requests.find((req) => req.path.endsWith('/memories/recall') && req.body.query === 'ALL-HANDS');
  assert.equal(recall.body.query, 'ALL-HANDS');
  assert.equal(recall.body.max_tokens, 1024);
  assert.equal(recall.body.budget, 'high');
  assert.equal(recall.body.tags_match, 'exact');
  assert.deepEqual(recall.body.tags, [SHARED_MEMORY_TAG]);
  assert.equal(recall.body.include.entities.max_tokens, 0);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: 'all-hands' })).memories.length, 0, 'shared write does not create a private memory');
  assert.equal((await core.listMemories('alice', 'all')).length, 1);
  assert.equal((await core.listMemories('bob', 'all')).length, 0);

  const forgotten = await call('bot_shared_memory_forget', 'session-alice', { documentId: saved.shared.documentId });
  assert.equal(forgotten.ok, true);
  assert.equal(forgotten.forgotten.deleted, true);
  const deletion = backend.requests.find((req) => req.method === 'DELETE');
  assert.equal(deletion.path, `/v1/default/banks/dsh-bots-test-shared/documents/${saved.shared.documentId}`);
  assert.equal((await call('bot_shared_memory_recall', 'session-bob', { query: 'all-hands' })).count, 0);
  assert.equal((await call('bot_memory_search', 'session-alice', { query: 'coffee' })).memories.length, 1, 'shared delete leaves private memory untouched');
});

test('shared tools are absent when writers are intentionally empty and malformed Hindsight responses fail closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-hindsight-ro-test-'));
  const ctx = new FakeCtx();
  const backend = fakeHindsight();
  const core = new BotCore({
    ctx,
    store: new MemoryStore({ root }),
    fetchImpl: backend.fetchImpl,
    config: {
      storeRoot: root, bots: [{ id: 'reader' }], bindings: { 'reader-session': 'reader' },
      hindsight: { enabled: true, namespace: 'dsh-bots-test', allowedWriters: [] },
    },
  }).start();
  t.after(() => { core.dispose(); ctx.dispose(); });
  assert.deepEqual([...ctx.tools.registered.keys()].sort(), [
    'bot_growth_moment',
    'bot_growth_outreach_control', 'bot_growth_outreach_prepare', 'bot_growth_profile_forget',
    'bot_growth_profile_observe', 'bot_growth_profile_revise', 'bot_growth_reflect', 'bot_growth_self_refine',
    'bot_meeting_close', 'bot_meeting_create', 'bot_meeting_list', 'bot_meeting_post', 'bot_meeting_read',
    'bot_memory_candidate', 'bot_memory_confirm', 'bot_memory_correct', 'bot_memory_forget',
    'bot_memory_list', 'bot_memory_remember', 'bot_memory_search',
    'bot_session_history', 'bot_shared_memory_recall',
    'bot_short_memory',
    'bot_task_control', 'bot_task_create', 'bot_task_list', 'bot_task_publish',
  ]);
  const bad = new HindsightClient({ enabled: true, namespace: 'dsh-bots-test', baseUrl: 'http://example.test:8888' }, {
    env: {}, fetchImpl: async (url) => new URL(url).pathname.endsWith('/memories/recall')
      ? new Response(JSON.stringify({ unexpected: true }), { status: 200 })
      : new Response(JSON.stringify({ success: true }), { status: 200 }),
  });
  await assert.rejects(() => bad.recallShared({ query: 'hello' }), /no results array/);
  const textError = new HindsightClient({ enabled: true, namespace: 'dsh-bots-test', baseUrl: 'http://example.test:8888' }, {
    env: {}, fetchImpl: async () => new Response('not-json', { status: 200 }),
  });
  await assert.rejects(() => textError.recallShared({ query: 'hello' }), /non-JSON/);
  const network = new HindsightClient({ enabled: true, namespace: 'dsh-bots-test', baseUrl: 'http://example.test:8888' }, {
    env: {}, fetchImpl: async () => { throw new Error('offline'); },
  });
  await assert.rejects(() => network.recallShared({ query: 'hello' }), (error) => error instanceof HindsightError && /before a response/.test(error.message));
});
