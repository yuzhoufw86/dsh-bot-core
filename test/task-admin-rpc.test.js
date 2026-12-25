import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBotAdminHandler } from '../src/admin-rpc.js';
import { BotDeliveryTargetStore } from '../src/delivery-target-store.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-task-admin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deliveryTargets = new BotDeliveryTargetStore({ root }).initialize();
  const core = {
    lifecycle: { revision: 4 },
    config: {
      bots: [{ id: 'alice', imBotId: 'alice-im', displayName: 'Alice', charter: 'help' }],
      bindings: {},
      growth: { enabled: false },
    },
    runtime: { revision: 2, bindings: () => ({}), policyFor: () => null },
    runtimePolicyReport: [],
    hostServiceReport: null,
    deliveryTargets,
    listBotStatuses: () => [{ id: 'alice', status: 'served' }],
    botStatus(botId) {
      if (botId !== 'alice') {
        const error = new Error('no such Bot');
        error.code = 'BOTCORE_LIFECYCLE_NOT_FOUND';
        throw error;
      }
      return { id: 'alice', status: 'served' };
    },
  };
  return { root, deliveryTargets, core, handler: createBotAdminHandler(core) };
}

test('admin snapshot exposes the explicit delivery pins separately from Bot state', async (t) => {
  const { deliveryTargets, core, handler } = await fixture(t);
  const before = await handler('snapshot', {});
  assert.equal(before.ok, true);
  assert.deepEqual(before.value.deliveryTargets, { revision: 0, targets: {} });
  deliveryTargets.setTargetId('alice', 'kind:chat:feishu:oc_1234567890');
  const after = await handler('snapshot', {});
  assert.deepEqual(after.value.deliveryTargets, {
    revision: 1, targets: { alice: 'kind:chat:feishu:oc_1234567890' },
  });
  assert.equal(Object.hasOwn(after.value.bots[0], 'deliveryTarget'), false);
  assert.equal(core.config.bots[0].id, 'alice');
});

test('admin pins, replaces and clears one Bot target through the durable store', async (t) => {
  const { root, handler } = await fixture(t);
  const first = await handler('deliveryTarget', { botId: 'alice', targetId: 'feishu:chat:oc_1111111111' });
  assert.equal(first.ok, true);
  assert.equal(first.value.deliveryTargets.revision, 1);
  assert.deepEqual(first.value.deliveryTargets.targets, { alice: 'feishu:chat:oc_1111111111' });
  const repeated = await handler('deliveryTarget', { botId: 'alice', targetId: 'feishu:chat:oc_1111111111' });
  assert.equal(repeated.value.deliveryTargets.revision, 1);
  const replaced = await handler('deliveryTarget', { botId: 'alice', targetId: 'feishu:chat:oc_2222222222' });
  assert.equal(replaced.value.deliveryTargets.revision, 2);
  const cleared = await handler('clearDeliveryTarget', { botId: 'alice' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.value.deliveryTargets.revision, 3);
  assert.deepEqual(cleared.value.deliveryTargets.targets, {});
  const secondClear = await handler('clearDeliveryTarget', { botId: 'alice' });
  assert.equal(secondClear.value.deliveryTargets.revision, 3);
  // Re-open independently to prove the pin was durable, not just held in memory.
  const reopened = new BotDeliveryTargetStore({ root }).initialize();
  assert.equal(reopened.getTargetId('alice'), null);
  assert.equal(reopened.revision, 3);
});

test('pin admin methods fail closed for missing Bots, bad identifiers and absent store', async (t) => {
  const { handler, core } = await fixture(t);
  for (const [method, payload] of [
    ['deliveryTarget', { botId: 'missing', targetId: 'feishu:chat:oc_1234567890' }],
    ['deliveryTarget', { botId: 'alice' }],
    ['deliveryTarget', { botId: 'alice', targetId: 'bad target with spaces' }],
    ['clearDeliveryTarget', { botId: 'missing' }],
  ]) {
    const result = await handler(method, payload);
    assert.equal(result.ok, false);
    assert.match(result.error.code, /^BOTCORE_/);
    assert.deepEqual(result.error.details, {});
  }
  core.deliveryTargets = null;
  for (const method of ['deliveryTarget', 'clearDeliveryTarget']) {
    const result = await handler(method, { botId: 'alice', targetId: 'feishu:chat:oc_1234567890' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'BOTCORE_DELIVERY_TARGET_INPUT');
  }
});
