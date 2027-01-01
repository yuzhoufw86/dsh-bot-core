import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryRejectedError, SAFE_REJECTION_CODES } from '../src/bot-tasks.js';
import { createDshTaskDelivery } from '../src/dsh-task-delivery.js';

const FINGERPRINT = 'a'.repeat(64);
const BOT = Object.freeze({ id: 'xiaoqiu', imBotId: 'xiaoqiu' });
const TARGET_ID = 'target_group_1';
const TARGET = Object.freeze({ targetId: TARGET_ID, kind: 'group', route: { chatId: 'oc_group' }, sessionSync: { enabled: false, state: 'off' } });

function digestOf(target) {
  return createHash('sha256').update(JSON.stringify({
    kind: target.kind,
    route: Object.fromEntries(Object.entries(target.route).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  })).digest('hex');
}

function service({ targets = [TARGET], capabilities = [
  'proactive-text-checked', 'proactive-receipt-checked', 'proactive-artifact-checked',
], sendChecked, sendCheckedArtifact, send } = {}) {
  const service = {
    calls: [],
    contractVersion: 1,
    receiptVersion: 1,
    describeBot: async (botId) => ({
      version: 1, botId, channel: 'feishu', connected: true, account: { fingerprint: FINGERPRINT }, capabilities,
    }),
    listTargets: async () => structuredClone(targets),
  };
  if (sendChecked !== null) {
    service.sendChecked = sendChecked ?? (async function (botId, targetId, text, options) {
      this.calls.push({ method: 'sendChecked', botId, targetId, text, options });
      return { sent: true, receipt: { version: 1, messageId: 'om_text', conversationId: 'oc_group' } };
    });
  }
  if (sendCheckedArtifact !== null) {
    service.sendCheckedArtifact = sendCheckedArtifact ?? (async function (botId, targetId, artifact, options) {
      this.calls.push({ method: 'sendCheckedArtifact', botId, targetId, artifact, options });
      return { sent: true, receipt: { version: 1, messageId: 'om_art', conversationId: 'oc_group',
        parts: [{ kind: artifact.kind, messageId: 'om_art', resourceKey: 'file_fixture' }] } };
    });
  }
  if (send) service.send = send;
  return service;
}

function textArgs(overrides = {}) {
  return { bot: BOT, botId: BOT.id, imBotId: BOT.imBotId, targetId: TARGET_ID,
    idempotencyKey: 'run_1:text', text: 'Scheduled result', ...overrides };
}

function fixtureArtifact() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-task-delivery-'));
  const artifactsRoot = join(root, 'artifacts');
  const runId = 'run_abc';
  const runDir = join(artifactsRoot, runId);
  const publishedDir = join(runDir, 'published');
  mkdirSync(publishedDir, { recursive: true });
  const name = 'report.pdf';
  const snapshotPath = join(publishedDir, `artifact-${randomUUID()}.pdf`);
  const bytes = Buffer.from('scheduled artifact fixture');
  writeFileSync(snapshotPath, bytes);
  return { root, artifactsRoot, runId, snapshotPath, bytes, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function artifactArgs(fixture, overrides = {}) {
  return { bot: BOT, botId: BOT.id, imBotId: BOT.imBotId, targetId: TARGET_ID,
    idempotencyKey: `${fixture.runId}:artifact:artifact_1`, title: 'Report', mediaType: 'application/pdf',
    name: 'report.pdf', size: fixture.bytes.length,
    sha256: createHash('sha256').update(fixture.bytes).digest('hex'), snapshotPath: fixture.snapshotPath,
    artifactId: 'artifact_1', runId: fixture.runId, taskId: 'task_1', ...overrides };
}

test('resolves a separately pinned saved target per Bot and rejects mismatches safely', async () => {
  const svc = service({ targets: [TARGET, { targetId: 'target_desktop', kind: 'user', route: { openId: 'ou_desktop' } }] });
  const pins = { 'xiaoqiu:xiaoqiu': TARGET_ID, 'desktop:desktop-test': 'target_desktop' };
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts',
    resolveTargetId: (bot) => pins[`${bot.id}:${bot.imBotId}`] });
  assert.deepEqual(await delivery.resolveDefaultTarget(BOT), { botId: 'xiaoqiu', targetId: TARGET_ID });
  assert.deepEqual(await delivery.resolveDefaultTarget({ id: 'desktop', imBotId: 'desktop-test' }),
    { botId: 'desktop', targetId: 'target_desktop' });
  assert.equal(await delivery.resolveDefaultTarget({ id: 'unknown', imBotId: 'unknown' }), undefined);
  assert.equal(await delivery.resolveDefaultTarget({ id: 'xiaoqiu', imBotId: 'desktop-test' }), undefined);
  await assert.rejects(delivery.sendText(textArgs({ bot: { ...BOT }, botId: 'desktop', imBotId: 'desktop-test', targetId: 'target_desktop' })),
    (error) => error instanceof DeliveryRejectedError && error.code === 'bot_unavailable');
  assert.equal(svc.calls.length, 0);
});

test('verified text send uses the Bot IM account and saved group target, pinning both identities', async () => {
  const svc = service();
  const delivery = createDshTaskDelivery({ service: svc,
    resolveTargetId: () => TARGET_ID, artifactsRoot: 'C:\\artifacts' });
  const result = await delivery.sendText(textArgs());
  assert.equal(result.sent, true);
  assert.deepEqual(result.receipt, { version: 1, channel: 'feishu', botId: 'xiaoqiu', targetId: TARGET_ID,
    kind: 'text', verified: true, deliveryConfirmed: true, messageId: 'om_text', conversationId: 'oc_group' });
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].botId, 'xiaoqiu');
  assert.equal(svc.calls[0].targetId, TARGET_ID);
  assert.deepEqual(svc.calls[0].options, { expectedFingerprint: FINGERPRINT,
    expectedTargetDigest: digestOf(TARGET), receipt: true });
});

test('a private target is sent checked but no provider message id is fabricated', async () => {
  const user = { targetId: TARGET_ID, kind: 'user', route: { openId: 'ou_fixture' } };
  const svc = service({ targets: [user], sendChecked: async function (botId, targetId, text, options) {
    this.calls.push({ method: 'sendChecked', botId, targetId, options });
    return { sent: true };
  } });
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts', resolveTargetId: () => TARGET_ID });
  const result = await delivery.sendText(textArgs());
  assert.equal(result.receipt.verified, true);
  assert.equal(result.receipt.deliveryConfirmed, false);
  assert.equal(Object.hasOwn(result.receipt, 'messageId'), false);
  assert.equal(Object.hasOwn(result.receipt, 'conversationId'), false);
  assert.equal(svc.calls[0].options.receipt, undefined);
  assert.equal(svc.calls[0].options.expectedTargetDigest, digestOf(user));
});

test('a missing or wrong saved target rejects before the checked sender is called', async () => {
  const svc = service();
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts', resolveTargetId: () => TARGET_ID });
  await assert.rejects(delivery.sendText(textArgs({ targetId: 'target_from_untrusted_input' })),
    (error) => error instanceof DeliveryRejectedError && error.code === 'missing_target');
  assert.equal(svc.calls.length, 0);
});

test('checked send errors with a proved pre-dispatch cause are safe rejections', async () => {
  for (const thrown of [
    Object.assign(new Error('not connected'), { code: 'bot-not-connected' }),
    Object.assign(new Error('route raced'), { code: 'target-changed' }),
    Object.assign(new Error('not ready'), { code: 'something-new', dispatched: false }),
  ]) {
    const svc = service({ sendChecked: async () => { throw thrown; } });
    const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts', resolveTargetId: () => TARGET_ID });
    await assert.rejects(delivery.sendText(textArgs()), (error) => (
      error instanceof DeliveryRejectedError && error.safe === true && error.retryable === false
      && SAFE_REJECTION_CODES.includes(error.code)
    ));
  }
});

test('post-dispatch, unknown and malformed text outcomes are never safe rejections or receipts', async () => {
  const failures = [
    async () => { throw Object.assign(new Error('Feishu rejected after the request may have been accepted'), { code: 'target-rejected' }); },
    async () => { throw Object.assign(new Error('timed out after send'), { dispatched: true }); },
    async function () { this.calls.push('called'); return { sent: false }; },
    async function () { this.calls.push('called'); return { sent: true, receipt: { version: 1, messageId: '', conversationId: 'oc_group' } }; },
    async function () { this.calls.push('called'); return { sent: true, receipt: { version: 1, messageId: 'om_text', conversationId: 'oc_other' } }; },
  ];
  for (const sendChecked of failures) {
    const svc = service({ sendChecked });
    const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts', resolveTargetId: () => TARGET_ID });
    await assert.rejects(delivery.sendText(textArgs()), (error) => (
      !(error instanceof DeliveryRejectedError) && error.safe === undefined && error.code === 'delivery_uncertain'
    ));
  }
});

test('absent sendChecked fails closed by default and unchecked send is opt-in and explicitly unverified', async () => {
  const sent = [];
  const svc = service({ sendChecked: null, send: async function (...args) {
    this.calls.push(args); return { sent: true };
  } });
  const closed = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts', resolveTargetId: () => TARGET_ID });
  await assert.rejects(closed.sendText(textArgs()), (error) => (
    error instanceof DeliveryRejectedError && error.code === 'unsupported_message'
  ));
  assert.equal(svc.calls.length, 0);
  const fallback = createDshTaskDelivery({ service: svc, artifactsRoot: 'C:\\artifacts',
    resolveTargetId: () => TARGET_ID, allowUncheckedTextFallback: true });
  const result = await fallback.sendText(textArgs());
  assert.equal(svc.calls.length, 1);
  assert.deepEqual(svc.calls[0], ['xiaoqiu', TARGET_ID, 'Scheduled result', { format: 'plain' }]);
  assert.deepEqual(result.receipt, { version: 1, channel: 'feishu', botId: 'xiaoqiu', targetId: TARGET_ID,
    kind: 'text', verified: false, deliveryConfirmed: false });
  assert.equal(Object.hasOwn(result.receipt, 'messageId'), false);
});

test('artifact send uses sendCheckedArtifact with a confined snapshot descriptor and verified receipt', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  const svc = service();
  const checks = [];
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot,
    resolveTargetId: () => TARGET_ID, verifyArtifact: async (context) => { checks.push(context); return true; } });
  const result = await delivery.sendArtifact(artifactArgs(fixture));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].taskId, 'task_1');
  assert.equal(checks[0].sha256, createHash('sha256').update(fixture.bytes).digest('hex'));
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].method, 'sendCheckedArtifact');
  assert.deepEqual(svc.calls[0].artifact, { kind: 'file', path: fixture.snapshotPath, fileName: 'report.pdf' });
  assert.deepEqual(svc.calls[0].options, { expectedFingerprint: FINGERPRINT, expectedTargetDigest: digestOf(TARGET) });
  assert.deepEqual(result, { sent: true, receipt: { version: 1, channel: 'feishu', botId: 'xiaoqiu',
    targetId: TARGET_ID, kind: 'artifact', verified: true, messageId: 'om_art', conversationId: 'oc_group',
    parts: [{ kind: 'file', messageId: 'om_art', resourceKey: 'file_fixture' }] } });
});

test('artifact delivery accepts a saved Feishu private target without inventing a group receipt', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  const privateTarget = { targetId: 'target_private_1', kind: 'user', route: { openId: 'ou_private' } };
  const svc = service({
    targets: [privateTarget],
    sendCheckedArtifact: async function (botId, targetId, artifact, options) {
      this.calls.push({ method: 'sendCheckedArtifact', botId, targetId, artifact, options });
      return { sent: true, receipt: {
        version: 1, messageId: 'om_private_art', conversationId: 'ou_private',
        parts: [{ kind: artifact.kind, messageId: 'om_private_art', resourceKey: 'file_private_fixture' }],
      } };
    },
  });
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot,
    resolveTargetId: async () => privateTarget.targetId });
  assert.deepEqual(await delivery.resolveDefaultTarget(BOT), { botId: BOT.id, targetId: privateTarget.targetId });
  const result = await delivery.sendArtifact(artifactArgs(fixture, { targetId: privateTarget.targetId }));
  assert.equal(result.sent, true);
  assert.equal(result.receipt.verified, true);
  assert.equal(result.receipt.targetId, privateTarget.targetId);
  assert.equal(result.receipt.messageId, 'om_private_art');
  assert.equal(result.receipt.conversationId, 'ou_private');
  assert.deepEqual(result.receipt.parts, [
    { kind: 'file', messageId: 'om_private_art', resourceKey: 'file_private_fixture' },
  ]);
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].targetId, privateTarget.targetId);
});

test('artifact path must be a confined snapshot of the named run and an active-task check can veto it', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  for (const snapshotPath of [
    join(fixture.root, `artifact-${randomUUID()}.pdf`),
    join(fixture.artifactsRoot, 'other_run', `artifact-${randomUUID()}.pdf`),
    join(fixture.artifactsRoot, fixture.runId, `artifact-${randomUUID()}.pdf`),
    join(fixture.artifactsRoot, fixture.runId, 'published', 'report.pdf'),
  ]) {
    const svc = service();
    const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID });
    await assert.rejects(delivery.sendArtifact(artifactArgs(fixture, { snapshotPath })),
      (error) => error instanceof DeliveryRejectedError && ['artifact_rejected', 'artifact_missing'].includes(error.code));
    assert.equal(svc.calls.length, 0);
  }
  const svc = service();
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID,
    verifyArtifact: () => false });
  await assert.rejects(delivery.sendArtifact(artifactArgs(fixture)), (error) => (
    error instanceof DeliveryRejectedError && error.code === 'artifact_rejected'
  ));
  assert.equal(svc.calls.length, 0);
});

test('missing artifact capability fails safely and an uncertain artifact outcome stays uncertain', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  const missing = service({ sendCheckedArtifact: null });
  const configured = createDshTaskDelivery({ service: missing, artifactsRoot: fixture.artifactsRoot,
    resolveTargetId: () => TARGET_ID, allowArtifactTextFallback: false });
  await assert.rejects(configured.sendArtifact(artifactArgs(fixture)), (error) => (
    error instanceof DeliveryRejectedError && error.code === 'unsupported_message'
  ));
  for (const thrown of [
    Object.assign(new Error('not dispatched'), { code: 'artifact-delivery-uncertain', dispatched: false }),
    Object.assign(new Error('unknown'), { code: 'send-result-unknown' }),
    Object.assign(new Error('maybe sent'), { code: 'artifact-delivery-uncertain', dispatched: true }),
  ]) {
    const svc = service({ sendCheckedArtifact: async () => { throw thrown; } });
    const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID });
    await assert.rejects(delivery.sendArtifact(artifactArgs(fixture)), (error) => {
      if (thrown.dispatched === false) return error instanceof DeliveryRejectedError && error.code === 'delivery_rejected';
      return !(error instanceof DeliveryRejectedError) && error.code === 'delivery_uncertain';
    });
  }
});

test('missing proactive attachment API sends a checked notice that explicitly says the file was not sent', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  const svc = service({ capabilities: ['proactive-text-checked', 'proactive-receipt-checked'], sendCheckedArtifact: null });
  const delivery = createDshTaskDelivery({ service: svc, artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID });
  const result = await delivery.sendArtifact(artifactArgs(fixture));
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].method, 'sendChecked');
  assert.match(svc.calls[0].text, /附件未发送/u);
  assert.match(svc.calls[0].text, /当前飞书主动消息接口不支持附件/u);
  assert.match(svc.calls[0].text, /report\.pdf/u);
  assert.match(svc.calls[0].text, /task_1/u);
  assert.doesNotMatch(svc.calls[0].text, /file_fixture|scheduled artifact fixture/u);
  assert.deepEqual(svc.calls[0].options, {
    expectedFingerprint: FINGERPRINT, expectedTargetDigest: digestOf(TARGET), receipt: true,
  });
  assert.equal(result.sent, true);
  assert.equal(result.receipt.kind, 'artifact');
  assert.equal(result.receipt.verified, true);
  assert.equal(result.receipt.transport, 'text');
  assert.equal(result.receipt.attachmentDelivered, false);
  assert.equal(result.receipt.fallback, 'checked-text-notice');
  assert.equal(result.receipt.messageId, 'om_text');
  assert.equal(result.receipt.parts, undefined);
});

test('fallback notice is not attempted when the account also lacks checked text or the notice send is uncertain', async (t) => {
  const fixture = fixtureArtifact();
  t.after(fixture.cleanup);
  const noText = service({ capabilities: ['proactive-artifact-checked'], sendCheckedArtifact: null });
  const unsupported = createDshTaskDelivery({ service: noText, artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID });
  await assert.rejects(unsupported.sendArtifact(artifactArgs(fixture)), (error) => (
    error instanceof DeliveryRejectedError && error.code === 'unsupported_message'
  ));
  assert.equal(noText.calls.length, 0);
  const uncertainService = service({ sendCheckedArtifact: null, sendChecked: async () => {
    throw Object.assign(new Error('maybe delivered'), { dispatched: true });
  } });
  const uncertainDelivery = createDshTaskDelivery({ service: uncertainService,
    artifactsRoot: fixture.artifactsRoot, resolveTargetId: () => TARGET_ID });
  await assert.rejects(uncertainDelivery.sendArtifact(artifactArgs(fixture)),
    (error) => error.code === 'delivery_uncertain');
});
