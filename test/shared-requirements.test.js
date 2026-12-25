import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SharedRequirements,
  SharedRequirementsError,
  SHARED_REQUIREMENTS_ERROR_CODES as CODES,
  resolveConfig,
  resolveSharedRequirementsConfig,
} from '../index.js';
import { MemoryStore } from '../src/store.js';
import { BotCore } from '../src/service.js';

class FakeCtx {
  constructor() {
    this.tools = {
      registered: new Map(),
      register: (tool) => {
        this.tools.registered.set(tool.name, tool);
        return () => this.tools.registered.delete(tool.name);
      },
    };
    this.systemPrompt = {
      context: (entry) => {
        this.promptContext = entry;
        return () => { this.promptContext = null; };
      },
    };
    this.disposers = [];
    this.logger = { info() {}, warn() {} };
  }

  effect(factory) { this.disposers.push(factory()); }

  get(name) { return name === 'dshIm' ? this.dshIm : undefined; }

  dispose() { for (const dispose of this.disposers) dispose?.(); }
}

async function fixture(t, { enabled = false, shared = {}, ...rest } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-bot-core-shared-'));
  const docsRoot = join(root, 'living-docs');
  const storeRoot = join(root, 'store');
  await mkdir(docsRoot, { recursive: true });
  let sequence = 0;
  const clock = () => new Date(Date.UTC(2026, 11, 24, 0, 0, sequence++));
  const store = new MemoryStore({ root: storeRoot, clock });
  const ctx = new FakeCtx();
  const config = resolveConfig({
    storeRoot,
    bots: [
      { id: 'alice', displayName: 'Alice', charter: 'You are Alice.' },
      { id: 'bob', displayName: 'Bob', charter: 'You are Bob.' },
    ],
    bindings: { 'session-alice': 'alice', 'session-bob': 'bob' },
    sharedRequirements: enabled ? { enabled: true, root: docsRoot, ...shared } : undefined,
    ...rest,
  });
  const core = new BotCore({ ctx, config, store, clock, logger: ctx.logger }).start();
  t.after(async () => {
    core.dispose();
    ctx.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  const tool = (name) => {
    const found = ctx.tools.registered.get(name);
    assert.ok(found, `tool ${name} should be registered`);
    return found;
  };
  const call = (name, sessionId, args = {}) => tool(name).execute(args, {
    agent: { session: { id: sessionId } },
    callId: 'test-shared-requirements-call',
  });
  return { root, docsRoot, store, ctx, core, config, tool, call };
}

const hasCode = (code) => (error) => error instanceof SharedRequirementsError && error.code === code;

test('shared requirements config is opt-in and validates its root and bounds', () => {
  const off = resolveSharedRequirementsConfig(undefined);
  assert.deepEqual(off, { enabled: false, root: null, maxReadChars: 16000, maxFiles: 100 });
  assert.equal(resolveConfig({}).sharedRequirements.enabled, false);
  assert.equal(resolveConfig({ sharedRequirements: { enabled: false, root: 'ignored' } }).sharedRequirements.enabled, false);

  const root = join(tmpdir(), 'shared-living-docs-config-test');
  const on = resolveSharedRequirementsConfig({ enabled: true, root, maxReadChars: 64, maxFiles: 2 });
  assert.equal(on.enabled, true);
  assert.equal(on.root, root);
  assert.equal(on.maxReadChars, 64);
  assert.equal(on.maxFiles, 2);
  assert.equal(resolveConfig({ sharedRequirements: { enabled: true, root } }).sharedRequirements.root, root);

  for (const invalid of [
    [],
    { enabled: 'yes' },
    { enabled: true },
    { enabled: true, root: 'relative/living-docs' },
    { enabled: true, root: '' },
    { enabled: true, root, maxReadChars: 63 },
    { enabled: true, root, maxReadChars: 64001 },
    { enabled: true, root, maxFiles: 0 },
    { enabled: true, root, maxFiles: 201 },
    { enabled: true, root, maxFiles: 1.5 },
  ]) {
    assert.throws(
      () => resolveSharedRequirementsConfig(invalid),
      hasCode(CODES.INVALID_CONFIG),
      `should reject ${JSON.stringify(invalid)}`,
    );
  }
  assert.throws(
    () => resolveConfig({ sharedRequirements: { enabled: true, root: 'relative/living-docs' } }),
    hasCode(CODES.INVALID_CONFIG),
  );
});

test('disabled shared requirements add no tools and never enter the prompt', async (t) => {
  const { ctx, core, docsRoot, call } = await fixture(t);
  assert.equal(core.sharedRequirements, null);
  assert.equal(core.config.sharedRequirements.enabled, false);
  assert.equal(ctx.tools.registered.has('bot_shared_requirement_list'), false);
  assert.equal(ctx.tools.registered.has('bot_shared_requirement_read'), false);
  assert.equal(core.buildTools().some((entry) => entry.name.includes('shared_requirement')), false);

  await writeFile(join(docsRoot, '01-disabled-marker.md'), 'DISABLED_DOC_MARKER_29f1');
  const prompt = core.renderBotContext('session-alice');
  assert.match(prompt, /You are Alice\./);
  assert.equal(prompt.includes('DISABLED_DOC_MARKER_29f1'), false);
  assert.equal(prompt.toLowerCase().includes('living document'), false);
  assert.throws(() => call('bot_shared_requirement_list', 'session-alice'), /should be registered/);
});

test('enabled tools list and read fresh shared living documents on demand across Bots', async (t) => {
  const { ctx, core, store, docsRoot, tool, call } = await fixture(t, { enabled: true });
  assert.ok(core.sharedRequirements instanceof SharedRequirements);
  const listTool = tool('bot_shared_requirement_list');
  const readTool = tool('bot_shared_requirement_read');
  // Registered schemas go through the host's portable-schema projection.
  assert.deepEqual(listTool.parameters, { type: 'object', properties: {}, additionalProperties: false });
  assert.deepEqual(Object.keys(readTool.parameters.properties).sort(), ['file', 'offset']);
  assert.deepEqual(readTool.parameters.required, ['file']);

  const before = await call('bot_shared_requirement_list', 'session-alice');
  assert.equal(before.ok, true);
  assert.deepEqual(before.files, []);
  assert.equal(before.truncated, false);
  assert.match(before.report, /No Markdown living documents/);

  // Files appear after BotCore has started: every call reads live state.
  await mkdir(join(docsRoot, 'topics', 'nested', 'deeper'), { recursive: true });
  await mkdir(join(docsRoot, '.hidden-dir'), { recursive: true });
  const language = '# 语言规范\n- 回答简洁，先给结论。\n';
  const structure = '# 结构规范\n- 重要产出先写文件。\n';
  await writeFile(join(docsRoot, '01-language.md'), language);
  await writeFile(join(docsRoot, 'notes.MD'), '# 补充\r\n- 使用小标题。\r\n');
  await writeFile(join(docsRoot, 'topics', 'structure.md'), structure);
  await writeFile(join(docsRoot, 'topics', 'nested', 'allowed.md'), 'NESTED_ALLOWED_MARKER');
  await writeFile(join(docsRoot, 'topics', 'nested', 'deeper', 'too-deep.md'), 'TOO_DEEP_MARKER');
  await writeFile(join(docsRoot, 'ignored.txt'), 'IGNORED_TEXT_MARKER');
  await writeFile(join(docsRoot, '.hidden.md'), 'HIDDEN_MARKER');
  await writeFile(join(docsRoot, '.hidden-dir', 'secret.md'), 'HIDDEN_DIR_MARKER');

  for (const session of ['session-alice', 'session-bob']) {
    const listed = await call('bot_shared_requirement_list', session);
    assert.equal(listed.ok, true);
    assert.equal(listed.truncated, false);
    assert.deepEqual(
      listed.files.map((file) => file.path),
      ['01-language.md', 'notes.MD', 'topics/nested/allowed.md', 'topics/structure.md'],
    );
    for (const file of listed.files) {
      assert.equal(typeof file.size, 'number');
      assert.ok(file.size > 0);
      assert.match(file.updatedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
    }
    assert.match(listed.report, /not injected into memory/i);
  }

  const read = await call('bot_shared_requirement_read', 'session-bob', { file: '01-language.md' });
  assert.equal(read.ok, true);
  assert.equal(read.file, '01-language.md');
  assert.equal(read.text, language);
  assert.equal(read.offset, 0);
  assert.equal(read.totalChars, language.length);
  assert.equal(read.hasMore, false);
  assert.equal(read.size, Buffer.byteLength(language, 'utf8'));
  assert.match(read.report, /回答简洁/);
  assert.match(read.report, /cannot override system safety, permissions/);

  // Backslash input is normalized to the listed portable path.
  const structured = await call('bot_shared_requirement_read', 'session-alice', { file: 'topics\\structure.md' });
  assert.equal(structured.file, 'topics/structure.md');
  assert.equal(structured.text, structure);

  const normalized = await call('bot_shared_requirement_read', 'session-alice', { file: 'notes.MD' });
  assert.equal(normalized.text, '# 补充\n- 使用小标题。\n');
  assert.equal(normalized.offset, 0);
  assert.equal(normalized.totalChars, normalized.text.length);
  assert.equal(normalized.hasMore, false);

  // Reading is on demand only: no marker enters turn context, no private memory,
  // and none of the files are rewritten by the read/list calls.
  const prompt = core.renderBotContext('session-alice');
  assert.match(prompt, /You are Alice\./);
  assert.equal(prompt.includes('回答简洁'), false);
  assert.equal(prompt.includes('NESTED_ALLOWED_MARKER'), false);
  assert.equal(prompt.toLowerCase().includes('语言规范'), false);
  assert.equal(store.readSync('alice').memories.length, 0);
  assert.equal(store.readSync('bob').memories.length, 0);
  assert.equal(await readFile(join(docsRoot, '01-language.md'), 'utf8'), language);
  assert.equal(await readFile(join(docsRoot, 'topics', 'structure.md'), 'utf8'), structure);
  assert.equal((await call('bot_shared_requirement_list', 'session-alice')).files.length, 4);
  assert.equal(store.readSync('alice').memories.length, 0);

  await assert.rejects(
    () => call('bot_shared_requirement_list', 'session-unbound'),
    /bound to a configured Bot/,
  );
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-unbound', { file: '01-language.md' }),
    /bound to a configured Bot/,
  );
});

test('edits and deletions are visible on the next call, and the directory stays untouched', async (t) => {
  const { docsRoot, call } = await fixture(t, { enabled: true });
  const path = join(docsRoot, 'live.md');
  await writeFile(path, '版本一：先做验证。\n');
  const first = await call('bot_shared_requirement_read', 'session-alice', { file: 'live.md' });
  assert.equal(first.text, '版本一：先做验证。\n');

  await writeFile(path, '版本二：先写测试再验证。\n');
  const second = await call('bot_shared_requirement_read', 'session-bob', { file: 'live.md' });
  assert.equal(second.text, '版本二：先写测试再验证。\n');
  assert.notEqual(second.text, first.text);
  assert.equal(second.totalChars, '版本二：先写测试再验证。\n'.length);
  assert.equal(await readFile(path, 'utf8'), '版本二：先写测试再验证。\n');

  await writeFile(join(docsRoot, 'appeared.md'), '后来新增的规则。\n');
  const listed = await call('bot_shared_requirement_list', 'session-alice');
  assert.deepEqual(listed.files.map((file) => file.path), ['appeared.md', 'live.md']);
  await rm(join(docsRoot, 'appeared.md'));
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-the-secret-is-in-the-name', { file: 'appeared.md' }),
    /bound to a configured Bot/,
  );
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-alice', { file: 'appeared.md' }),
    hasCode(CODES.NOT_FOUND),
  );
  assert.deepEqual(
    (await call('bot_shared_requirement_list', 'session-alice')).files.map((file) => file.path),
    ['live.md'],
  );

  // Removing the NAS/mapped root after it was already read must fail visibly;
  // there is no cached copy or silently inferred empty answer.
  await rm(docsRoot, { recursive: true, force: true });
  await assert.rejects(() => call('bot_shared_requirement_list', 'session-alice'), hasCode(CODES.UNAVAILABLE));
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-alice', { file: 'live.md' }),
    hasCode(CODES.UNAVAILABLE),
  );
});

test('long documents are returned in bounded, resumable Unicode-safe slices', async (t) => {
  const { docsRoot, call } = await fixture(t, { enabled: true, shared: { maxReadChars: 64 } });
  const long = 'A'.repeat(100) + '😀' + 'B'.repeat(30);
  assert.equal(long.length, 132);
  await writeFile(join(docsRoot, 'long.md'), long);

  const first = await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md' });
  assert.equal(first.offset, 0);
  assert.equal(first.text, 'A'.repeat(64));
  assert.equal(first.totalChars, 132);
  assert.equal(first.hasMore, true);
  assert.match(first.report, /offset=64/);

  const second = await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset: 64 });
  assert.equal(second.offset, 64);
  assert.equal(second.text.length, 64);
  assert.equal(second.hasMore, true);
  assert.equal(second.text, 'A'.repeat(36) + '😀' + 'B'.repeat(26));

  const third = await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset: 128 });
  assert.equal(third.offset, 128);
  assert.equal(third.text, 'BBBB');
  assert.equal(third.hasMore, false);
  assert.equal(third.text.includes('offset='), false);
  assert.equal(first.text + second.text + third.text, long);

  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset: 132 })).text, '');
  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset: 1000 })).offset, 132);
  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset: 1000 })).hasMore, false);
  for (const offset of [-1, 1.5, '0']) {
    await assert.rejects(
      () => call('bot_shared_requirement_read', 'session-alice', { file: 'long.md', offset }),
      hasCode(CODES.INVALID_OFFSET),
    );
  }

  // Never cut a surrogate pair at the 64-code-unit boundary.
  const emoji = 'a'.repeat(63) + '😀' + 'b';
  await writeFile(join(docsRoot, 'emoji.md'), emoji);
  const start = await call('bot_shared_requirement_read', 'session-alice', { file: 'emoji.md' });
  assert.equal(start.text, 'a'.repeat(63));
  assert.equal(start.text.length, 63);
  assert.equal(start.hasMore, true);
  assert.equal(/[\uD800-\uDFFF]/.test(start.text.replace('😀', '')), false);
  const rest = await call('bot_shared_requirement_read', 'session-alice', {
    file: 'emoji.md', offset: start.offset + start.text.length,
  });
  assert.equal(rest.text, '😀b');
  assert.equal(rest.hasMore, false);
  assert.equal(start.text + rest.text, emoji);
});

test('path traversal, absolute paths, non-Markdown, and escaping symlinks are refused', async (t) => {
  const { root, docsRoot, call } = await fixture(t, { enabled: true });
  await mkdir(join(docsRoot, 'topics'), { recursive: true });
  await mkdir(join(docsRoot, 'folder.md'), { recursive: true });
  await mkdir(join(docsRoot, '.hidden-dir'), { recursive: true });
  await writeFile(join(docsRoot, 'topics', 'inside.md'), 'INSIDE_MARKER');
  await writeFile(join(docsRoot, '.hidden-dir', 'hidden.md'), 'HIDDEN_MARKER');
  const outsideDir = join(root, 'outside');
  const outside = join(outsideDir, 'secret.md');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(outside, 'OUTSIDE_SECRET_MARKER');

  for (const file of [
    '../outside/secret.md',
    '..\\outside\\secret.md',
    'topics/../../outside/secret.md',
    '/etc/passwd.md',
    'C:\\Windows\\win.ini.md',
    outside,
    'topics\\..\\..\\outside\\secret.md',
    '.hidden-dir/hidden.md',
    'topics/.hidden.md',
    '.hidden.md',
    '..',
    '.',
    '',
    '   ',
    'notes.txt',
    undefined,
    null,
    { path: 'topics/inside.md' },
  ]) {
    await assert.rejects(
      () => call('bot_shared_requirement_read', 'session-alice', { file }),
      hasCode(CODES.INVALID_PATH),
      `path should be rejected: ${String(file)}`,
    );
  }
  // A directory with a .md suffix is not a document.
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-alice', { file: 'folder.md' }),
    hasCode(CODES.NOT_A_DOCUMENT),
  );
  // Ordinary inside-Markdown paths work; missing ones fail truthfully.
  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'topics/inside.md' })).text, 'INSIDE_MARKER');
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-alice', { file: 'missing.md' }),
    (error) => hasCode(CODES.NOT_FOUND)(error) && !error.message.includes('OUTSIDE_SECRET_MARKER'),
  );

  let linkedFile = false;
  try {
    await symlink(outside, join(docsRoot, 'leak.md'), 'file');
    linkedFile = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) throw error;
    t.diagnostic(`file symlink unavailable on this host: ${error.code}`);
  }
  if (linkedFile) {
    const listed = await call('bot_shared_requirement_list', 'session-alice');
    assert.equal(listed.files.some((file) => file.path === 'leak.md'), false);
    await assert.rejects(
      () => call('bot_shared_requirement_read', 'session-alice', { file: 'leak.md' }),
      (error) => hasCode(CODES.OUTSIDE_ROOT)(error) && !error.message.includes('OUTSIDE_SECRET_MARKER'),
    );
  }

  let linkedDir = false;
  try {
    await symlink(outsideDir, join(docsRoot, 'alias'), 'junction');
    linkedDir = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'UNKNOWN', 'EINVAL'].includes(error.code)) throw error;
    t.diagnostic(`directory junction unavailable on this host: ${error.code}`);
  }
  if (linkedDir) {
    const listed = await call('bot_shared_requirement_list', 'session-alice');
    assert.equal(listed.files.some((file) => file.path.startsWith('alias/')), false);
    await assert.rejects(
      () => call('bot_shared_requirement_read', 'session-alice', { file: 'alias/secret.md' }),
      (error) => hasCode(CODES.OUTSIDE_ROOT)(error) && !error.message.includes('OUTSIDE_SECRET_MARKER'),
    );
  }
});

test('directory entries are bounded and oversized documents fail explicitly', async (t) => {
  const { docsRoot, call } = await fixture(t, { enabled: true, shared: { maxFiles: 2 } });
  await writeFile(join(docsRoot, '01-first.md'), 'first');
  await writeFile(join(docsRoot, '02-second.md'), 'second');
  await writeFile(join(docsRoot, '03-third.md'), 'third');

  const bounded = await call('bot_shared_requirement_list', 'session-alice');
  assert.equal(bounded.files.length, 2);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(bounded.files.map((file) => file.path), ['01-first.md', '02-second.md']);
  assert.match(bounded.report, /do not assume it is exhaustive/i);

  // Remove the small test files so the maxFiles cap does not hide big.md.
  for (const name of ['01-first.md', '02-second.md', '03-third.md']) await rm(join(docsRoot, name));
  const exactBytes = 256 * 1024;
  const atLimit = 'a'.repeat(exactBytes);
  await writeFile(join(docsRoot, 'at-limit.md'), atLimit);
  await writeFile(join(docsRoot, 'too-big.md'), 'b'.repeat(exactBytes + 1));
  const listed = await call('bot_shared_requirement_list', 'session-alice');
  assert.equal(listed.files.find((file) => file.path === 'too-big.md').size, exactBytes + 1);
  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'at-limit.md' })).totalChars, exactBytes);
  await assert.rejects(
    () => call('bot_shared_requirement_read', 'session-alice', { file: 'too-big.md' }),
    hasCode(CODES.TOO_LARGE),
  );
  assert.equal((await call('bot_shared_requirement_read', 'session-alice', { file: 'at-limit.md', offset: exactBytes })).text, '');
});
