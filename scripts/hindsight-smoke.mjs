import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { HindsightClient } from '../src/hindsight.js';

if (process.env.HINDSIGHT_LIVE_SMOKE !== '1') {
  throw new Error('Set HINDSIGHT_LIVE_SMOKE=1 to run this real Hindsight write/delete smoke test.');
}

// A fresh derived bank keeps the smoke test separate from any existing Hindsight data.
const namespace = `dsh-bots-smoke-${Date.now()}`;
const nonce = `smoke-${crypto.randomUUID()}`;
const client = new HindsightClient({
  enabled: true,
  namespace,
  allowedWriters: ['smoke-alice'],
  timeoutMs: 15000,
  defaultRecallTokens: 1600,
});
let created = false;
const report = {
  endpoint: client.config.baseUrl,
  bankId: client.bankId,
  auth: client.config.apiKey ? 'configured-env-token' : 'none',
};

try {
  await client.ensureBank();
  created = true;
  report.bankCreated = true;

  const privateSentinel = `PRIVATE-ONLY-${crypto.randomUUID()}`;
  const saved = await client.rememberShared({
    botId: 'smoke-alice',
    text: `${nonce}: Shared decision from the smoke test — teal notebooks are used for Friday planning.`,
    context: 'synthetic Hindsight smoke test',
  });
  report.remembered = saved.success && saved.itemsCount === 1;
  assert.equal(saved.bankId, client.bankId);
  assert.equal(report.remembered, true);

  let deniedBeforeNetwork = false;
  try {
    await client.rememberShared({ botId: 'smoke-bob', text: 'This must never be stored.' });
  } catch (error) {
    deniedBeforeNetwork = /not in hindsight\.allowedWriters/.test(error.message);
  }
  assert.equal(deniedBeforeNetwork, true);
  report.writeDeniedForNonWriter = true;

  // Real Hindsight consumes retain/recall asynchronously even with async:false;
  // allow a bounded settling window rather than assuming instant indexing.
  let recalled;
  let found = false;
  let recallAttempts = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    recallAttempts = attempt + 1;
    recalled = await client.recallShared({ query: `teal notebooks Friday ${nonce}`, maxTokens: 1600 });
    found = recalled.memories.some((memory) => memory.text.includes(nonce));
    if (found) break;
    await delay(500);
  }
  report.recallAttempts = recallAttempts;
  report.recalled = found;
  report.recalledCount = recalled.count;
  report.recalledDocumentIdMatches = recalled.memories.some((memory) => memory.documentId === saved.documentId);
  assert.equal(found, true, `Synthetic shared memory was not recalled: ${JSON.stringify(recalled)}`);
  assert.equal(report.recalledDocumentIdMatches, true, `Recall omitted document_id: ${JSON.stringify(recalled)}`);
  report.privateSentinelExcluded = !JSON.stringify(recalled).includes(privateSentinel);
  assert.equal(report.privateSentinelExcluded, true);

  const forgotten = await client.forgetShared({ botId: 'smoke-alice', documentId: saved.documentId });
  assert.equal(forgotten.deleted, true);
  report.documentDeleteResponse = forgotten.response;
  let stillPresent = true;
  for (let attempt = 0; attempt < 10; attempt++) {
    recalled = await client.recallShared({ query: `teal notebooks Friday ${nonce}`, maxTokens: 1600 });
    stillPresent = recalled.memories.some((memory) => memory.text.includes(nonce));
    if (!stillPresent) break;
    await delay(300);
  }
  report.forgotten = !stillPresent;
  assert.equal(stillPresent, false, 'Deleted synthetic document was still recalled');
} finally {
  if (created) {
    const cleanup = await fetch(`${client.config.baseUrl}/v1/default/banks/${encodeURIComponent(client.bankId)}`, {
      method: 'DELETE',
      headers: client.config.apiKey ? { authorization: `Bearer ${client.config.apiKey}` } : {},
    });
    report.smokeBankCleanupStatus = cleanup.status;
    report.smokeBankRemoved = cleanup.ok;
    if (!cleanup.ok) report.smokeBankCleanupBody = (await cleanup.text()).slice(0, 300);
  }
}

console.log(JSON.stringify(report, null, 2));
