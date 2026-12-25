import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BotDeliveryTargetStore, BotDeliveryTargetError, BOT_DELIVERY_TARGET_FILE } from '../src/delivery-target-store.js';

function freshRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'botcore-delivery-targets-'));
}

test('delivery target store has no implicit default and persists an explicit pin', (t) => {
  const root = freshRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new BotDeliveryTargetStore({ root }).initialize();
  assert.equal(store.revision, 0);
  assert.equal(store.getTargetId('xiaoqiu'), null);
  assert.deepEqual(store.listTargets(), {});
  assert.equal(fs.existsSync(path.join(root, BOT_DELIVERY_TARGET_FILE)), false);

  const updated = store.setTargetId('xiaoqiu', 'target-feishu-main');
  assert.deepEqual(updated, { botId: 'xiaoqiu', targetId: 'target-feishu-main', changed: true, revision: 1 });
  assert.equal(store.getTargetId('xiaoqiu'), 'target-feishu-main');
  assert.equal(store.getTargetId('desktop-test'), null);
  assert.deepEqual(store.setTargetId('xiaoqiu', 'target-feishu-main'), {
    botId: 'xiaoqiu', targetId: 'target-feishu-main', changed: false, revision: 1,
  });

  const reloaded = new BotDeliveryTargetStore({ root }).initialize();
  assert.equal(reloaded.revision, 1);
  assert.equal(reloaded.getTargetId('xiaoqiu'), 'target-feishu-main');
  assert.deepEqual(reloaded.listTargets(), { xiaoqiu: 'target-feishu-main' });
  assert.equal(reloaded.clearTargetId('xiaoqiu').changed, true);
  assert.equal(reloaded.getTargetId('xiaoqiu'), null);
  assert.equal(reloaded.clearTargetId('xiaoqiu').changed, false);
});

test('delivery target store rejects unsafe identifiers and corrupt or externally changed files', (t) => {
  const root = freshRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new BotDeliveryTargetStore({ root }).initialize();
  assert.throws(() => store.setTargetId('../escape', 'target-ok'), BotDeliveryTargetError);
  assert.throws(() => store.setTargetId('xiaoqiu', 'bad target\u0000'), BotDeliveryTargetError);
  assert.throws(() => store.getTargetId('../escape'), BotDeliveryTargetError);

  store.setTargetId('xiaoqiu', 'target-ok');
  fs.writeFileSync(store.file, `${JSON.stringify({ schema: 1, revision: 1, targets: { xiaoqiu: 'changed-outside' } })}\n`, 'utf8');
  assert.throws(() => store.clearTargetId('xiaoqiu'), (error) =>
    error instanceof BotDeliveryTargetError && error.code === 'BOTCORE_DELIVERY_TARGET_CHANGED');

  fs.writeFileSync(store.file, JSON.stringify({ schema: 993, revision: 1, targets: {} }), 'utf8');
  assert.throws(() => new BotDeliveryTargetStore({ root }).initialize(), (error) =>
    error instanceof BotDeliveryTargetError && error.code === 'BOTCORE_DELIVERY_TARGET_CORRUPT');
  fs.writeFileSync(store.file, '{not json', 'utf8');
  assert.throws(() => new BotDeliveryTargetStore({ root }).initialize(), (error) =>
    error instanceof BotDeliveryTargetError && error.code === 'BOTCORE_DELIVERY_TARGET_CORRUPT');
});

test('delivery target store uses the ownership guard before and during commits', (t) => {
  const root = freshRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let valid = true;
  const store = new BotDeliveryTargetStore({ root, guard() { if (!valid) throw new BotDeliveryTargetError('owner lost', 'BOTCORE_NOT_OWNER'); } }).initialize();
  valid = false;
  assert.throws(() => store.setTargetId('xiaoqiu', 'target-ok'), (error) => error.code === 'BOTCORE_NOT_OWNER');
  valid = true;
  assert.equal(store.revision, 0);
});
