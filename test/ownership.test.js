import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotCore } from '../src/service.js';
import { MemoryStore } from '../src/store.js';
import { acquireOwnership, ownershipStatus } from '../src/ownership.js';

const storeURL = new URL('../src/store.js', import.meta.url).href;
const ownershipURL = new URL('../src/ownership.js', import.meta.url).href;
const tempRoot = (label) => mkdtemp(join(tmpdir(), `dsh-bot-${label}-`));

function child(source, { keepOpen = false } = {}) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`child timed out: ${stderr || stdout}`)); }, 20000);
    proc.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    proc.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  return { proc, closed, output: () => ({ stdout, stderr }) };
}

async function waitForOutput(running, marker) {
  const deadline = Date.now() + 10000;
  while (!running.output().stdout.includes(marker)) {
    if (Date.now() > deadline) throw new Error(`child never printed ${marker}: ${running.output().stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return running.output().stdout;
}

test('ownership lease is exclusive, generations are monotonic and old release cannot revoke a successor', async (t) => {
  const root = await tempRoot('ownership');
  t.after(() => ownershipStatus(root));
  assert.deepEqual(ownershipStatus(root), { active: null, highest: 0 });
  const first = acquireOwnership(root);
  assert.equal(first.generation, 1);
  assert.equal(ownershipStatus(root).active.generation, 1);
  assert.throws(() => acquireOwnership(root), (error) => error.code === 'BOTCORE_OWNERSHIP_CONFLICT');
  first.assertValid();
  first.release();
  assert.throws(() => first.assertValid(), (error) => error.code === 'BOTCORE_LEASE_RELEASED');
  const second = acquireOwnership(root);
  assert.equal(second.generation, 2);
  first.release();
  assert.equal(ownershipStatus(root).active.generation, 2);
  assert.equal(ownershipStatus(root).active.ownerId, second.ownerId);
  second.release();
  assert.equal(ownershipStatus(root).highest, 2);
  assert.equal(ownershipStatus(root).active, null);
});

test('an obsolete lower generation cannot resurrect after a newer generation releases', async (t) => {
  const root = await tempRoot('ownership-obsolete');
  const first = acquireOwnership(root);
  assert.equal(first.generation, 1);
  first.release();
  const directory = join(root, '.botcore-owners');
  await mkdir(directory, { recursive: true });
  // A lower generation left behind without a release marker, whose old PID
  // happens to be alive again as an unrelated OS process.
  await writeFile(join(directory, `owner-${'0'.padStart(20, '0')}.json`), JSON.stringify({
    schema: 1, generation: 0, ownerId: 'obsolete-owner', pid: process.pid,
    hostname: await (await import('node:os')).hostname(), acquiredAt: new Date().toISOString(),
  }));
  assert.equal(ownershipStatus(root).highest, 1);
  assert.equal(ownershipStatus(root).active, null, 'a stale lower generation is not the current owner');
  const next = acquireOwnership(root);
  assert.equal(next.generation, 2);
  assert.equal(ownershipStatus(root).active.ownerId, next.ownerId);
  next.release();
  assert.equal(ownershipStatus(root).active, null);
});

test('a second live BotCore cannot attach to the same data root; ownership advances after dispose', async (t) => {
  const root = await tempRoot('core-owner');
  const make = () => ({
    tools: { registered: new Map(), register(tool) { this.registered.set(tool.name, tool); return () => this.registered.delete(tool.name); } },
    systemPrompt: { context: () => () => {} },
    disposers: [],
    effect(factory) { this.disposers.push(factory()); },
    dispose() { for (const dispose of this.disposers) dispose?.(); },
    logger: { info() {}, warn() {} },
  });
  const startCore = () => {
    const ctx = make();
    const store = new MemoryStore({ root });
    return { ctx, core: new BotCore({
      ctx, store, config: { storeRoot: root, bots: [{ id: 'alice', displayName: 'Alice', charter: 'You are Alice.' }] },
    }) };
  };
  const one = startCore();
  t.after(() => one.ctx.dispose());
  one.core.start();
  assert.equal(one.core.ownershipGeneration, 1);
  const two = startCore();
  t.after(() => two.ctx.dispose());
  assert.throws(() => two.core.start(), (error) => error.code === 'BOTCORE_OWNERSHIP_CONFLICT');
  one.core.dispose();
  two.core.start();
  assert.equal(two.core.ownershipGeneration, 2);
  two.core.dispose();
  assert.equal(ownershipStatus(root).active, null);
});

test('a real child process holding the data root blocks another process until release', async (t) => {
  const root = await tempRoot('owner-child');
  const holder = child(`
    import { acquireOwnership } from ${JSON.stringify(ownershipURL)};
    const lease = acquireOwnership(${JSON.stringify(root)});
    console.log('ACQUIRED ' + lease.generation);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    lease.release();
    console.log('RELEASED');
  `);
  const holderResult = holder.closed;
  t.after(() => { if (holder.proc.exitCode === null) holder.proc.kill(); });
  assert.match(await waitForOutput(holder, 'ACQUIRED'), /ACQUIRED 1/);
  const contender = new MemoryStore({ root });
  await assert.rejects(
    () => contender.mutate('alice', (draft) => { draft.mustNotLand = true; return { changed: true, result: true }; }),
    (error) => error.code === 'BOTCORE_OWNERSHIP_CONFLICT',
  );
  const finished = await holderResult;
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, /RELEASED/);
  await contender.mutate('alice', (draft) => { draft.landedAfterRelease = true; return { changed: true, result: true }; });
  assert.equal(contender.ownershipGeneration, 2);
  contender.releaseOwnership();
});

test('a dead owner is taken over with the next generation, while a foreign host fails closed', async (t) => {
  const root = await tempRoot('owner-restart');
  const crashed = child(`
    import { acquireOwnership } from ${JSON.stringify(ownershipURL)};
    const lease = acquireOwnership(${JSON.stringify(root)});
    console.log(JSON.stringify({ pid: process.pid, generation: lease.generation, ownerId: lease.ownerId }));
  `);
  const result = await crashed.closed;
  assert.equal(result.code, 0, result.stderr);
  const old = JSON.parse(result.stdout);
  assert.equal(ownershipStatus(root).active.pid, old.pid);
  assert.throws(
    () => acquireOwnership(root, { host: 'some-other-host', pid: process.pid }),
    (error) => error.code === 'BOTCORE_OWNERSHIP_CONFLICT',
  );
  const store = new MemoryStore({ root });
  await store.mutate('alice', (draft) => { draft.recovered = true; return { changed: true, result: true }; });
  assert.equal(store.ownershipGeneration, old.generation + 1);
  assert.notEqual(ownershipStatus(root).active.ownerId, old.ownerId);
  store.releaseOwnership();
});

test('four OS processes contend on one data root without losing a read-modify-write', async (t) => {
  const root = await tempRoot('owner-race');
  const source = (delay) => `
    import { MemoryStore } from ${JSON.stringify(storeURL)};
    const store = new MemoryStore({ root: ${JSON.stringify(root)} });
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        const count = await store.mutate('alice', async (draft) => {
          draft.count = (draft.count ?? 0) + 1;
          draft.writerPids ??= [];
          await new Promise((resolve) => setTimeout(resolve, ${delay}));
          draft.writerPids.push(process.pid);
          return { changed: true, result: draft.count };
        });
        store.releaseOwnership();
        console.log(JSON.stringify({ ok: true, pid: process.pid, attempts, count }));
        break;
      } catch (error) {
        if (error?.code !== 'BOTCORE_OWNERSHIP_CONFLICT') {
          console.error(error);
          process.exitCode = 1;
          console.log(JSON.stringify({ ok: false, attempts, code: error?.code, message: error?.message }));
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15 + Math.random() * 20));
      }
    }
  `;
  const children = [55, 70, 85, 100].map((delay) => child(source(delay)));
  t.after(() => { for (const proc of children) if (proc.proc.exitCode === null) proc.proc.kill(); });
  const results = await Promise.all(children.map((proc) => proc.closed));
  const outcomes = results.map((result) => {
    assert.equal(result.code, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout.trim());
  });
  assert.equal(outcomes.every((outcome) => outcome.ok), true);
  assert.equal(new Set(outcomes.map((outcome) => outcome.pid)).size, 4);
  const final = await new MemoryStore({ root }).read('alice');
  assert.equal(final.count, 4);
  assert.equal(final.revision, 4);
  assert.equal(new Set(final.writerPids).size, 4);
  assert.equal(ownershipStatus(root).highest, 4);
  assert.equal(ownershipStatus(root).active, null);
});
