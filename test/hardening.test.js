import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { GrowthService } from '../src/growth.js';
import { BotCore } from '../src/service.js';
import { MemoryStore } from '../src/store.js';

const logger = { info() {}, warn() {} };
const storeURL = new URL('../src/store.js', import.meta.url).href;
const growthURL = new URL('../src/growth.js', import.meta.url).href;

function spawnModule(source) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve, reject) => {
    proc.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    proc.once('error', reject);
  });
  async function waitForOutput(marker) {
    const deadline = Date.now() + 15000;
    while (!stdout.includes(marker)) {
      if (Date.now() > deadline) throw new Error(`child never printed ${marker}: ${stderr || stdout}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return stdout;
  }
  return { proc, closed, waitForOutput, output: () => ({ stdout, stderr }) };
}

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
    this.effect = (factory) => this.disposers.push(factory());
    this.get = () => undefined;
    this.dispose = () => {
      for (const dispose of this.disposers.splice(0).reverse()) dispose?.();
    };
  }
}

async function makeCore(t, options = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'dsh-bot-hardening-'));
  let tick = 0;
  const clock = options.clock ?? (() => new Date(Date.UTC(2027, 0, 4, 1, 30, tick++)));
  const store = options.store ?? new MemoryStore({ root, clock });
  const ctx = new FakeCtx();
  const config = resolveConfig({
    storeRoot: root,
    bots: options.bots ?? [
      { id: 'alice', charter: 'You are Alice.' },
      { id: 'bob', charter: 'You are Bob.' },
      { id: 'carol', charter: 'You are Carol.' },
    ],
    bindings: options.bindings ?? {
      'session-alice': 'alice',
      'session-bob': 'bob',
      'session-carol': 'carol',
    },
    ...options.config,
  });
  const core = new BotCore({ ctx, config, store, clock, logger, fetchImpl: options.fetchImpl }).start();
  t.after(() => {
    core.dispose();
    ctx.dispose();
  });
  const call = (name, sessionId, args = {}) => {
    const tool = ctx.tools.registered.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.execute(args, {
      agent: { session: { id: sessionId } },
      callId: `hardening-${name}`,
    });
  };
  return { root, store, ctx, core, call };
}

test('Hindsight uses only the pinned Bot credential, authorizes every call, and fails closed', async (t) => {
  const requests = [];
  let core;
  let pinned;
  const fetchImpl = async (url, init) => {
    pinned = core._turnContext.getStore();
    const body = init.body === undefined ? null : JSON.parse(init.body);
    requests.push({
      url,
      method: init.method,
      authorization: init.headers.authorization,
      body,
    });
    let payload;
    if (init.method === 'PUT') payload = { ok: true };
    else if (url.endsWith('/memories')) payload = { success: true, items_count: body.items.length };
    else if (url.endsWith('/memories/recall')) payload = { results: [{ id: 'shared-1', text: 'The launch is on Friday.', type: 'world' }] };
    else throw new Error(`Unexpected Hindsight request: ${init.method} ${url}`);
    return { ok: true, status: 200, async text() { return JSON.stringify(payload); } };
  };
  ({ core } = await makeCore(t, {
    fetchImpl,
    config: {
      hindsight: {
        enabled: true,
        baseUrl: 'http://hindsight.invalid',
        namespace: 'p0-hardening',
        apiKey: 'ambient-legacy-key-must-not-be-used',
        apiKeys: { alice: 'alice-secret', bob: 'bob-secret' },
        allowedWriters: ['alice', 'bob'],
      },
    },
  }));

  // resolveConfig is invoked both by the fixture and again by BotCore. The
  // second pass must retain the Bot aliases rather than fall back to ambient.
  assert.equal(core.config.hindsight.scopedCredentials, true);
  assert.equal(core.config.hindsight.botApiKeys.alice, 'alice-secret');
  assert.equal(core.config.hindsight.botApiKeys.bob, 'bob-secret');
  assert.equal(Object.hasOwn(core.config.hindsight.botApiKeys, 'carol'), false);

  const recalled = await core.buildTools().find((tool) => tool.name === 'bot_shared_memory_recall')
    .execute({ query: 'launch', maxTokens: 256 }, { agent: { session: { id: 'session-alice' } }, callId: 'alice-recall' });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.memories[0].text, 'The launch is on Friday.');
  const aliceCapability = pinned;
  assert.equal(aliceCapability.botId, 'alice');
  assert.equal(aliceCapability.sessionId, 'session-alice');
  assert.equal(aliceCapability.generation, core.ownershipGeneration);
  assert.ok(Object.isFrozen(aliceCapability));
  assert.deepEqual(requests.map(({ method }) => method), ['PUT', 'POST']);
  assert.ok(requests.every(({ authorization }) => authorization === 'Bearer alice-secret'));

  const remembered = await core.buildTools().find((tool) => tool.name === 'bot_shared_memory_remember')
    .execute({ text: 'Bob confirmed the launch checklist.' }, { agent: { session: { id: 'session-bob' } }, callId: 'bob-remember' });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.shared.success, true);
  const bobCapability = pinned;
  assert.equal(bobCapability.botId, 'bob');
  assert.equal(pinned.sessionId, 'session-bob');
  assert.deepEqual(requests.slice(2).map(({ method }) => method), ['PUT', 'POST']);
  assert.ok(requests.slice(2).every(({ authorization }) => authorization === 'Bearer bob-secret'));
  assert.equal(requests.at(-1).body.items[0].metadata.author_bot, 'bob');

  // Alice already has a bank cache entry. Bob's earlier setup must not make
  // the cache ready under Alice's key or change the credential used by Alice.
  const again = await core.hindsight.recallShared({ botId: 'alice', query: 'launch' });
  assert.equal(again.count, 1);
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1).authorization, 'Bearer alice-secret');

  const beforeDenied = requests.length;
  await assert.rejects(
    () => core.buildTools().find((tool) => tool.name === 'bot_shared_memory_recall')
      .execute({ query: 'launch' }, { agent: { session: { id: 'session-carol' } }, callId: 'carol-recall' }),
    /No Bot-scoped Hindsight credential is configured for this Bot; ambient credentials are never used as a fallback/,
  );
  assert.equal(requests.length, beforeDenied, 'missing scoped credential must fail before any network call');

  // A turn keeps its original identity even if its Bot is disabled later.
  await core._turnContext.run(bobCapability, async () => {
    core.config.bots.find(({ id }) => id === 'bob').enabled = false;
    await assert.rejects(
      () => core.hindsight.recallShared({ botId: 'bob', query: 'launch' }),
      (error) => error.code === 'BOTCORE_TURN_REVOKED' && /no longer enabled/.test(error.message),
    );
    await assert.rejects(
      () => core.hindsight.rememberShared({ botId: 'bob', text: 'Must not be sent after revocation.' }),
      (error) => error.code === 'BOTCORE_TURN_REVOKED',
    );
  });
  assert.equal(requests.length, beforeDenied, 'revoked turns must not fall back to any credential');

  await core._turnContext.run(aliceCapability, async () => {
    core.config.bots.find(({ id }) => id === 'alice').enabled = false;
    try {
      await assert.rejects(
        () => core.growth.observeProfile('alice', {
          category: 'preference',
          basis: 'stated',
          text: 'This must not persist after Alice is disabled.',
        }),
        (error) => error.code === 'BOTCORE_TURN_REVOKED',
      );
    } finally {
      core.config.bots.find(({ id }) => id === 'alice').enabled = true;
    }
  });
  assert.equal(JSON.stringify(await core.store.read('alice')).includes('must not persist'), false);

  await assert.rejects(
    () => core._turnContext.run(aliceCapability, () => core.addMemory('bob', {
      kind: 'preference',
      text: 'A cross-Bot write must never commit.',
    }, { sessionId: 'session-alice', channel: 'native' }, { status: 'active', origin: 'user_explicit' })),
    (error) => error.code === 'BOTCORE_CROSS_BOT_WRITE',
  );
  assert.equal((await core.store.read('bob')).memories.some(({ text }) => /cross-Bot/.test(text)), false);

  // Explicitly rebinding the session mid-turn also revokes the old identity,
  // even though Alice is still enabled and owns a valid generation.
  await assert.rejects(
    () => core._turnContext.run(aliceCapability, async () => {
      core.config.bindings['session-alice'] = 'bob';
      try {
        await core.addMemory('alice', {
          kind: 'preference',
          text: 'A rebound session must not write as its old Bot.',
        }, { sessionId: 'session-alice', channel: 'native' }, { status: 'active', origin: 'user_explicit' });
      } finally {
        core.config.bindings['session-alice'] = 'alice';
      }
    }),
    (error) => error.code === 'BOTCORE_TURN_REVOKED' && /no longer bound to this session/.test(error.message),
  );
  assert.equal((await core.store.read('alice')).memories.some(({ text }) => /rebound session/.test(text)), false);
});

test('a frozen turn capability is fenced after a new owner generation takes the data root', async (t) => {
  const first = await makeCore(t);
  let capability;
  await first.core._turnContext.run(
    Object.freeze({
      botId: 'alice',
      sessionId: 'session-alice',
      ownerId: first.core._ownership.ownerId,
      generation: first.core.ownershipGeneration,
    }),
    async () => {
      capability = first.core._turnContext.getStore();
      const saved = await first.core.addMemory('alice', {
        kind: 'preference',
        text: 'Alice prefers a short recap.',
      }, { sessionId: 'session-alice', channel: 'native' }, { status: 'active', origin: 'user_explicit' });
      assert.equal(saved.text, 'Alice prefers a short recap.');
      assert.equal(saved.status, 'active');
    },
  );
  assert.ok(Object.isFrozen(capability));
  const firstOwner = first.core._ownership.ownerId;
  first.core.dispose();

  const second = await makeCore(t, { root: first.root });
  assert.ok(second.core.ownershipGeneration > capability.generation);
  assert.notEqual(second.core._ownership.ownerId, firstOwner);
  await assert.rejects(
    () => second.core._turnContext.run(capability, () => second.core.addMemory('alice', {
      kind: 'preference',
      text: 'A stale generation must not append.',
    }, { sessionId: 'session-alice', channel: 'native' }, { status: 'active', origin: 'user_explicit' })),
    (error) => error.code === 'BOTCORE_STALE_TURN',
  );
  assert.equal((await second.store.read('alice')).memories.some(({ text }) => /stale generation/.test(text)), false);
});

test('a delivering outreach observed by a replacement scheduler becomes uncertain and is never sent twice', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-restart-outreach-'));
  let now = Date.parse('2027-01-04T01:30:00.000Z');
  const clock = () => new Date(now);
  const bots = [{ id: 'alice', enabled: true }];
  const config = {
    timeZone: 'Asia/Shanghai',
    quietStart: '22:00',
    quietEnd: '08:00',
    minGapHours: 1,
    maxPerDay: 3,
  };
  const store = new MemoryStore({ root, clock });
  const first = new GrowthService({ store, bots, config, clock, logger });
  const second = new GrowthService({ store, bots, config, clock, logger });
  t.after(() => {
    first.stop();
    second.stop();
  });
  const profile = await first.observeProfile('alice', {
    category: 'goal',
    basis: 'stated',
    text: 'Finish the launch checklist before Friday.',
  });
  const input = {
    message: 'Should we finish the launch checklist together?',
    reason: 'Continue the user-stated Friday goal.',
    basisProfileId: profile.id,
    earliestAt: '2027-01-04T01:35:00.000Z',
    expiresAt: '2027-01-06T01:35:00.000Z',
  };
  const offer = await first.prepareOutreach('alice', input);
  let release;
  const ownerCalls = [];
  first.setDeliverer(({ bot, idempotencyKey }, publicOffer) => {
    ownerCalls.push({ botId: bot.id, idempotencyKey, offer: publicOffer });
    return new Promise((resolve, reject) => { release = { resolve, reject }; });
  });
  now = Date.parse('2027-01-04T01:35:00.000Z');
  const pendingTick = first.tick();
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(ownerCalls.length, 1);
  assert.equal(ownerCalls[0].botId, 'alice');
  assert.equal(ownerCalls[0].idempotencyKey, offer.deliveryId);
  assert.match(ownerCalls[0].idempotencyKey, /^delivery_/);
  assert.equal(ownerCalls[0].offer.status, 'delivering');
  assert.equal(ownerCalls[0].offer.ownerId, store.ownershipOwnerId);
  assert.equal(ownerCalls[0].offer.ownershipGeneration, store.ownershipGeneration);
  assert.match(ownerCalls[0].offer.claimId, /^claim_/);

  // Another owner/store observes the persisted delivering state while the
  // first send is still unresolved. It must neither duplicate nor requeue it.
  let replacementCalls = 0;
  second.setDeliverer(async () => { replacementCalls += 1; });
  await assert.rejects(() => second.prepareOutreach('alice', input), /already queued or has an uncertain delivery outcome/);
  assert.deepEqual(await second.tick(), []);
  const recovered = (await second.read('alice')).outreach.offers.find(({ id }) => id === offer.id);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.attempts, 1);
  assert.equal(recovered.sentAt, null);
  assert.match(recovered.lastError, /Delivery outcome unknown after process restart; automatic resend is disabled/);
  assert.equal(replacementCalls, 0);

  release.reject(new Error('Gateway connection dropped after submission'));
  const settled = await pendingTick;
  assert.equal(settled[0].status, 'uncertain');
  await assert.rejects(() => second.prepareOutreach('alice', input), /already queued or has an uncertain delivery outcome/);
  assert.deepEqual(await first.tick(), []);
  assert.deepEqual(await second.tick(), []);
  const finalState = (await second.read('alice')).outreach.offers.find(({ id }) => id === offer.id);
  assert.equal(finalState.status, 'uncertain');
  assert.equal(finalState.attempts, 1);
  assert.equal(finalState.sentAt, null);
  assert.match(finalState.lastError, /Gateway connection dropped after submission/);
  assert.equal(finalState.ownershipGeneration, 1);
  assert.equal(ownerCalls.length, 1);
  assert.equal(replacementCalls, 0);
});

test('a real owner process killed mid-delivery cannot commit and the successor never resends', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-process-delivery-'));
  const now = Date.parse('2027-01-04T01:35:00.000Z');
  const clock = () => new Date(now);
  const source = [
    `const { MemoryStore } = await import(${JSON.stringify(storeURL)});`,
    `const { GrowthService } = await import(${JSON.stringify(growthURL)});`,
    `const root = ${JSON.stringify(root)};`,
    'const now = Date.parse("2027-01-04T01:35:00.000Z");',
    'const clock = () => new Date(now);',
    'const bots = [{ id: "alice", enabled: true }];',
    'const config = { timeZone: "Asia/Shanghai", quietStart: "22:00", quietEnd: "08:00", minGapHours: 1, maxPerDay: 3 };',
    'const store = new MemoryStore({ root, clock });',
    'const growth = new GrowthService({ store, bots, config, clock });',
    'const profile = await growth.observeProfile("alice", { category: "goal", basis: "stated", text: "Finish the launch checklist before Friday." });',
    'await growth.prepareOutreach("alice", { message: "Should we finish the launch checklist together?", reason: "Continue the user-stated Friday goal.", basisProfileId: profile.id, earliestAt: "2027-01-04T01:35:00.000Z", expiresAt: "2027-01-06T01:35:00.000Z" });',
    'growth.setDeliverer(async ({ bot, idempotencyKey }, offer) => {',
    '  console.log("OWNER_CLAIM:" + JSON.stringify({ pid: process.pid, botId: bot.id, idempotencyKey, offer }));',
    '  setInterval(() => {}, 1000);',
    '  await new Promise(() => {});',
    '});',
    'growth.tick().catch((error) => { console.error(error); process.exitCode = 1; });',
  ].join('\n');
  const owner = spawnModule(source);
  t.after(async () => {
    if (owner.proc.exitCode === null) owner.proc.kill('SIGKILL');
    await owner.closed;
  });
  const marker = await owner.waitForOutput('OWNER_CLAIM:');
  const claim = JSON.parse(marker.slice(marker.indexOf('OWNER_CLAIM:') + 'OWNER_CLAIM:'.length).trim().split(/\r?\n/)[0]);
  assert.equal(claim.pid, owner.proc.pid);
  assert.equal(claim.botId, 'alice');
  assert.equal(claim.offer.status, 'delivering');
  assert.equal(claim.offer.ownershipGeneration, 1);
  const persisted = (await new MemoryStore({ root }).read('alice')).growth.outreach.offers.find(({ id }) => id === claim.offer.id);
  assert.equal(persisted.status, 'delivering');
  assert.equal(persisted.ownerId, claim.offer.ownerId);
  assert.equal(persisted.ownershipGeneration, 1);
  // The owner has already invoked its host adapter and is deliberately stuck
  // inside that external send. Terminate it without any cleanup; the lease file
  // and the delivering record remain on disk.
  owner.proc.kill('SIGKILL');
  const exit = await owner.closed;
  assert.notEqual(exit.code, 0);

  const replacement = new MemoryStore({ root, clock });
  const growth = new GrowthService({
    store: replacement,
    bots: [{ id: 'alice', enabled: true }],
    config: { timeZone: 'Asia/Shanghai', quietStart: '22:00', quietEnd: '08:00', minGapHours: 1, maxPerDay: 3 },
    clock,
  });
  t.after(() => {
    growth.stop();
    replacement.releaseOwnership();
  });
  assert.equal(replacement.ownershipGeneration, 2);
  assert.notEqual(replacement.ownershipOwnerId, claim.offer.ownerId);
  let replacementCalls = 0;
  growth.setDeliverer(async () => { replacementCalls += 1; });
  assert.deepEqual(await growth.tick(), []);
  const recovered = (await growth.read('alice')).outreach.offers.find(({ id }) => id === claim.offer.id);
  assert.equal(recovered.status, 'uncertain');
  assert.equal(recovered.attempts, 1);
  assert.equal(recovered.sentAt, null);
  assert.equal(recovered.deliveryId, claim.idempotencyKey);
  assert.equal(recovered.ownershipGeneration, 1);
  assert.equal(recovered.ownerId, claim.offer.ownerId);
  assert.match(recovered.lastError, /Delivery outcome unknown after process restart/);
  assert.equal(replacementCalls, 0);
  assert.deepEqual(await growth.tick(), []);
  assert.equal(replacementCalls, 0);
});
