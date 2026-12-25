import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DSH_IM_CONTRACT_VERSION, DSH_IM_RECEIPT_VERSION, isDshImBotId, isDshImTargetId,
  digestDshImTarget, normalizeDshImFeishuTarget, verifyDshImFeishuAccount,
  createDshImTargetDirectory,
} from '../src/dsh-im-targets.js';
import { createDshTaskDelivery } from '../src/dsh-task-delivery.js';

const HOST_SOURCE = process.env.DSH_IM_HOST_SOURCE_ROOT ?? '';
const REAL_MODULES = Boolean(HOST_SOURCE)
  && existsSync(join(HOST_SOURCE, 'delivery-service.mjs'))
  && existsSync(join(HOST_SOURCE, 'delivery-adapter.mjs'));
const FINGERPRINT = 'a'.repeat(64);
const BOT = Object.freeze({ id: 'xiaoqiu', imBotId: 'xiaoqiu' });
const TARGET = Object.freeze({
  targetId: 'team.group:main', kind: 'group', route: { chatId: 'oc_group' },
  sessionSync: { enabled: false, state: 'off' },
});

function canonicalDigest(kind, route) {
  return createHash('sha256').update(JSON.stringify({
    kind,
    route: Object.fromEntries(Object.entries(route).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  })).digest('hex');
}

function fakeFacade({ targets = [TARGET], account = {}, listResult, overrides = {} } = {}) {
  const checks = [];
  return {
    checks,
    service: {
      contractVersion: DSH_IM_CONTRACT_VERSION,
      receiptVersion: DSH_IM_RECEIPT_VERSION,
      async describeBot(imBotId) {
        checks.push(['describeBot', imBotId]);
        return {
          version: 1, botId: imBotId, channel: 'feishu', connected: true,
          account: { fingerprint: FINGERPRINT, name: 'fixture' },
          capabilities: ['proactive-text-checked', 'proactive-receipt-checked', 'proactive-artifact-checked'],
          ...account,
        };
      },
      async listTargets(imBotId) {
        checks.push(['listTargets', imBotId]);
        return structuredClone(listResult === undefined ? targets : listResult);
      },
      sendChecked() { assert.fail('target inspection must not send'); },
      sendCheckedArtifact() { assert.fail('target inspection must not send'); },
      ...overrides,
    },
  };
}

test('normalizes only the real single-field Feishu route and uses dsh-im digest canonicalization', () => {
  assert.equal(isDshImBotId('xiaoqiu_1-a'), true);
  assert.equal(isDshImBotId('bot with spaces'), false);
  assert.equal(isDshImBotId('a'.repeat(129)), false);
  assert.equal(isDshImTargetId('team.group:name@main-a'), true);
  assert.equal(isDshImTargetId('../group'), false);
  const normalized = normalizeDshImFeishuTarget(TARGET, TARGET.targetId);
  assert.deepEqual(normalized, { targetId: TARGET.targetId, kind: 'group', route: { chatId: 'oc_group' } });
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.route), true);
  assert.equal(digestDshImTarget(normalized), canonicalDigest('group', { chatId: 'oc_group' }));
  assert.throws(() => digestDshImTarget({ ...TARGET, route: { ...TARGET.route, ignored: 'x' } }),
    { name: 'DshImTargetError', code: 'invalid_target' });
  assert.throws(() => normalizeDshImFeishuTarget({ ...TARGET, kind: 'user' }),
    { name: 'DshImTargetError', code: 'invalid_target' });
  assert.throws(() => normalizeDshImFeishuTarget({
    targetId: TARGET.targetId, kind: 'user', route: { openId: ' ou_with_space' },
  }), { name: 'DshImTargetError', code: 'invalid_target' });
  assert.equal(normalizeDshImFeishuTarget({
    targetId: 'private.one', kind: 'user', route: { openId: 'ou_private' },
  }).route.openId, 'ou_private');
});

test('verifies describeBot identity and capability shape before further use', () => {
  const raw = {
    version: 1, botId: 'xiaoqiu', channel: 'feishu', connected: true,
    account: { fingerprint: FINGERPRINT }, capabilities: ['proactive-text-checked', 'proactive-text-checked'],
  };
  const verified = verifyDshImFeishuAccount(raw, 'xiaoqiu');
  assert.deepEqual(verified, { fingerprint: FINGERPRINT, capabilities: ['proactive-text-checked'] });
  assert.equal(Object.isFrozen(verified), true);
  assert.equal(Object.isFrozen(verified.capabilities), true);
  for (const broken of [
    { ...raw, version: 2 }, { ...raw, channel: 'dingtalk' }, { ...raw, botId: 'other' },
    { ...raw, account: { fingerprint: 'A'.repeat(64) } }, { ...raw, account: null },
    { ...raw, capabilities: null }, { ...raw, capabilities: [42] },
  ]) {
    assert.throws(() => verifyDshImFeishuAccount(broken, 'xiaoqiu'),
      { name: 'DshImTargetError', code: 'bot_unavailable' });
  }
  assert.throws(() => verifyDshImFeishuAccount(raw, 'bad account'),
    { name: 'DshImTargetError', code: 'bot_unavailable' });
});

test('explicit per-Bot pin resolves only a live saved, account-verified target', async () => {
  const f = fakeFacade();
  const pins = new Map([
    ['xiaoqiu', TARGET.targetId],
    ['desktop', { targetId: TARGET.targetId, botId: 'desktop', imBotId: 'desktop-test', kind: 'group',
      expectedFingerprint: FINGERPRINT, expectedTargetDigest: canonicalDigest('group', TARGET.route) }],
  ]);
  const directory = createDshImTargetDirectory({
    service: f.service,
    resolveTargetId: async (bot) => pins.get(bot.id),
  });
  assert.deepEqual(await directory.resolveDefaultTarget(BOT), { botId: 'xiaoqiu', targetId: TARGET.targetId });
  assert.deepEqual(await directory.resolveDefaultTarget({ id: 'desktop', imBotId: 'desktop-test' }),
    { botId: 'desktop', targetId: TARGET.targetId });
  assert.deepEqual(f.checks, [
    ['describeBot', 'xiaoqiu'], ['listTargets', 'xiaoqiu'],
    ['describeBot', 'desktop-test'], ['listTargets', 'desktop-test'],
  ]);
  assert.deepEqual(await directory.inspect(f.service, 'xiaoqiu', TARGET.targetId), {
    account: { fingerprint: FINGERPRINT, capabilities: [
      'proactive-text-checked', 'proactive-receipt-checked', 'proactive-artifact-checked',
    ] },
    target: { targetId: TARGET.targetId, kind: 'group', route: { chatId: 'oc_group' } },
    digest: canonicalDigest('group', TARGET.route),
  });
});

test('absent pins, drifted pins, unavailable lists and unverified accounts resolve to undefined', async () => {
  for (const scenario of [
    { pin: undefined },
    { pin: { targetId: TARGET.targetId, botId: 'someone-else' } },
    { pin: { targetId: TARGET.targetId, imBotId: 'desktop-test' } },
    { pin: { targetId: TARGET.targetId, kind: 'user' } },
    { pin: { targetId: TARGET.targetId, expectedFingerprint: 'b'.repeat(64) } },
    { pin: { targetId: TARGET.targetId, expectedTargetDigest: 'b'.repeat(64) } },
    { pin: TARGET.targetId, targets: [TARGET, { ...TARGET }], label: 'ambiguous target' },
    { pin: 'missing.target', label: 'missing target' },
    { pin: TARGET.targetId, targets: { botId: 'xiaoqiu', channel: 'feishu', targets: [TARGET] }, label: 'envelope not facade array' },
    { pin: TARGET.targetId, account: { capabilities: ['proactive-artifact-checked'] }, label: 'missing text capability' },
    { pin: TARGET.targetId, account: { account: { fingerprint: 'bad' } }, label: 'invalid identity' },
    { pin: TARGET.targetId, overrides: { contractVersion: undefined } },
    { pin: TARGET.targetId, overrides: { receiptVersion: 2 } },
  ]) {
    const f = fakeFacade({ targets: scenario.targets ?? [TARGET], account: scenario.account, overrides: scenario.overrides });
    const directory = createDshImTargetDirectory({
      service: f.service,
      resolveTargetId: async () => scenario.pin,
    });
    assert.equal(await directory.resolveDefaultTarget(BOT), undefined, scenario.label ?? JSON.stringify(scenario.pin));
  }
  let called = 0;
  const f = fakeFacade();
  const directory = createDshImTargetDirectory({
    getService: async () => f.service,
    resolveTargetId: () => { called += 1; throw new Error('policy store unavailable'); },
  });
  assert.equal(await directory.resolveDefaultTarget(BOT), undefined);
  assert.equal(called, 1);
  const absent = createDshImTargetDirectory({ getService: async () => undefined, resolveTargetId: () => TARGET.targetId });
  assert.equal(await absent.resolveDefaultTarget(BOT), undefined);
});

test('missing pin fails closed in DshTaskDelivery without touching any send method', async () => {
  const f = fakeFacade();
  const delivery = createDshTaskDelivery({
    service: f.service, resolveTargetId: () => undefined, artifactsRoot: 'C:\\artifacts',
  });
  assert.equal(await delivery.resolveDefaultTarget(BOT), undefined);
  assert.deepEqual(f.checks, [], 'no account/target lookup is needed when the policy has no pin');
  await assert.rejects(delivery.sendText({
    bot: BOT, botId: BOT.id, imBotId: BOT.imBotId, targetId: 'missing.target',
    idempotencyKey: 'run_1:text', text: 'Not sent',
  }), { code: 'missing_target' });
  assert.deepEqual(f.checks, [['describeBot', 'xiaoqiu'], ['listTargets', 'xiaoqiu']]);
});

test('real dsh-im DeliveryService accepts the adapter digest and both checked contracts (fake network boundary only)',
  { skip: !REAL_MODULES && `installed dsh-im host source not found at ${HOST_SOURCE}` }, async (t) => {
    const { DeliveryService } = await import(pathToFileURL(join(HOST_SOURCE, 'delivery-service.mjs')).href);
    const realAdapter = await import(pathToFileURL(join(HOST_SOURCE, 'delivery-adapter.mjs')).href);
    const plainTarget = { targetId: TARGET.targetId, kind: TARGET.kind, route: structuredClone(TARGET.route) };
    const normalizedReal = realAdapter.normalizeDeliveryTarget('feishu', structuredClone(plainTarget));
    assert.deepEqual(normalizedReal, { targetId: TARGET.targetId, kind: 'group', route: { chatId: 'oc_group' } });
    assert.equal(canonicalDigest('group', normalizedReal.route), digestDshImTarget(normalizedReal));

    const sentText = [];
    const sentArtifacts = [];
    const adapter = {
      channel: 'feishu',
      ownsBot: async (id) => id === BOT.id,
      listBots: async () => [BOT.id],
      listTargets: async (id) => id === BOT.id ? [structuredClone(plainTarget)] : [],
      listSuggestions: async () => [],
      createTarget: async () => { throw new Error('not used'); },
      updateTarget: async () => { throw new Error('not used'); },
      deleteTarget: async () => { throw new Error('not used'); },
      describeAccount: async (id) => ({
        version: 1, botId: id, channel: 'feishu', account: { fingerprint: FINGERPRINT },
        capabilities: ['proactive-text-checked', 'proactive-receipt-checked', 'proactive-artifact-checked'],
      }),
      async sendText(id, target, text, options) {
        sentText.push({ id, target, text, options });
        return { sent: true, receipt: {
          version: 1, messageId: 'om_real_text_fixture', conversationId: target.route.chatId,
        } };
      },
      async sendArtifact(id, target, artifact, options) {
        sentArtifacts.push({ id, target, artifact, options });
        return { sent: true, receipt: {
          version: 1, messageId: 'om_real_artifact_fixture', conversationId: target.route.chatId,
          parts: [{ kind: artifact.kind, messageId: 'om_real_artifact_fixture', resourceKey: 'file_fixture' }],
        } };
      },
    };
    const host = new DeliveryService({ logger: { info() {}, warn() {}, error() {} } });
    host.registerAdapter(adapter);

    // The host service returns target metadata in an envelope. The public
    // ctx.dshIm.listTargets facade unwraps it; both shape decisions are tested
    // against the real installed class, not our mocks.
    const envelope = await host.listTargets(BOT.id);
    assert.equal(envelope.botId, BOT.id);
    assert.equal(envelope.channel, 'feishu');
    assert.deepEqual(envelope.targets[0].route, TARGET.route);
    const dshIm = Object.freeze({
      contractVersion: 1,
      receiptVersion: 1,
      describeBot: (id) => host.describeBot(id),
      listTargets: async (id) => (await host.listTargets(id)).targets,
      sendChecked: (id, targetId, text, options) => host.sendChecked(id, targetId, text, options),
      sendCheckedArtifact: (id, targetId, artifact, options) => host.sendCheckedArtifact(id, targetId, artifact, options),
    });

    const root = mkdtempSync(join(tmpdir(), 'dsh-im-real-contract-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const artifactsRoot = join(root, 'artifacts');
    const runId = 'run_real_contract';
    mkdirSync(join(artifactsRoot, runId), { recursive: true });
    const snapshotPath = join(artifactsRoot, runId, `artifact-${randomUUID()}.pdf`);
    const bytes = Buffer.from('real dsh-im contract fixture, deliberately not sent');
    writeFileSync(snapshotPath, bytes);
    const delivery = createDshTaskDelivery({
      service: dshIm, artifactsRoot, resolveTargetId: () => TARGET.targetId,
    });
    assert.deepEqual(await delivery.resolveDefaultTarget(BOT), { botId: BOT.id, targetId: TARGET.targetId });
    assert.equal((await delivery.resolveDefaultTarget(BOT)).targetId, TARGET.targetId);
    const text = await delivery.sendText({
      bot: BOT, botId: BOT.id, imBotId: BOT.imBotId, targetId: TARGET.targetId,
      idempotencyKey: 'run_real_contract:text', text: 'Fixture through real dsh-im service',
    });
    assert.equal(text.sent, true);
    assert.equal(text.receipt.verified, true);
    assert.equal(text.receipt.deliveryConfirmed, true);
    assert.equal(text.receipt.messageId, 'om_real_text_fixture');
    assert.equal(sentText.length, 1);
    assert.equal(sentText[0].target.targetId, TARGET.targetId);
    assert.deepEqual(sentText[0].target.route, { chatId: 'oc_group' });
    assert.equal(sentText[0].options.expectedFingerprint, FINGERPRINT);
    assert.equal(sentText[0].options.receipt, true);

    const artifact = await delivery.sendArtifact({
      bot: BOT, botId: BOT.id, imBotId: BOT.imBotId, targetId: TARGET.targetId,
      idempotencyKey: 'run_real_contract:artifact:artifact_real', title: 'Report',
      mediaType: 'application/pdf', name: 'report.pdf', size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), snapshotPath,
      artifactId: 'artifact_real', runId, taskId: 'task_real',
    });
    assert.equal(artifact.sent, true);
    assert.equal(artifact.receipt.verified, true);
    assert.equal(artifact.receipt.messageId, 'om_real_artifact_fixture');
    assert.equal(artifact.receipt.parts[0].resourceKey, 'file_fixture');
    assert.equal(sentArtifacts.length, 1);
    assert.equal(sentArtifacts[0].target.targetId, TARGET.targetId);
    assert.equal(sentArtifacts[0].artifact.path, snapshotPath);
    assert.equal(sentArtifacts[0].artifact.kind, 'file');
    assert.equal(sentArtifacts[0].artifact.fileName, 'report.pdf');
    // dsh-im verifies the target digest against its own saved target before
    // upload, then forwards only the account fingerprint to the channel adapter.
    assert.equal(sentArtifacts[0].options.expectedFingerprint, FINGERPRINT);
    assert.equal(Object.hasOwn(sentArtifacts[0].options, 'expectedTargetDigest'), false);
  });
