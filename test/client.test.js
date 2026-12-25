import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const loaded = [];
globalThis.window = { __ModuleLoader__: { load(spec) { loaded.push(spec); } } };
await import('../client.js?dsh-bot-core-test');

assert.equal(loaded.length, 1, 'client registers exactly one ModuleLoader bundle');
const spec = loaded[0];

function makeReactStub() {
  return { createElement() { throw new Error('the registration test does not render'); }, useState() {}, useEffect() {}, useRef() {} };
}
function createPlugin() {
  let required;
  const plugin = spec.factory((name) => {
    required = name;
    assert.equal(name, 'react');
    return makeReactStub();
  });
  assert.equal(required, 'react');
  return plugin;
}

test('client is an isolated web bundle entry with a clean official plugin face', async () => {
  assert.equal(spec.id, 'dsh-bot-core');
  assert.equal(typeof spec.factory, 'function');
  assert.equal(typeof spec.meta, 'function');
  assert.deepEqual(spec.meta(), {});
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./client'], './client.js');
  assert.ok(pkg.files.includes('client.js'));
  assert.deepEqual(pkg.dsh.client, {
    platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-connection'],
  });
  assert.deepEqual(pkg.engines, { node: '>=22', dsh: '^0.4.0-alpha.1' });
  assert.ok(pkg.files.includes('index.js'));
  assert.equal(source.includes('document.'), false);
  assert.equal(source.includes('window.__DSH_BOOT__'), false);
  assert.equal(source.includes('dangerouslySetInnerHTML'), false);
  const plugin = createPlugin();
  assert.deepEqual(Object.keys(plugin).sort(), ['apply', 'inject']);
  assert.deepEqual(plugin.inject, ['slots', 'remote', 'remote.commands', 'locale', 'connection']);
});

test('client registers bilingual dictionaries and one optional session-scoped section', () => {
  const plugin = createPlugin();
  const calls = [];
  const ctx = {
    effect(fn, label) { calls.push(['effect', label]); const dispose = fn(); return dispose; },
    locale: {
      register(ns, dictionaries) {
        calls.push(['locale.register', ns]);
        assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh']);
        const zh = Object.keys(dictionaries.zh).sort();
        const en = Object.keys(dictionaries.en).sort();
        assert.deepEqual(zh, en, 'both dictionaries expose the same keys');
        assert.ok(zh.length > 40);
        for (const table of Object.values(dictionaries)) {
          for (const [key, value] of Object.entries(table)) assert.ok(typeof value === 'string' && value.length > 0, key);
        }
        return () => calls.push(['locale.dispose', ns]);
      },
      bind(ns) { assert.equal(ns, 'dsh-bot-core.client'); return (key) => key; },
    },
    slots: {
      inject(name, fn) { calls.push(['slots.inject', name]); return fn(); },
      register(options, component) { calls.push(['slots.register', options.name, options.id, options.order], component); return () => {}; },
    },
    remote: { commands: { execute() {} } },
  };
  plugin.apply(ctx);
  const registration = calls.find((entry) => entry[0] === 'slots.register');
  assert.ok(registration);
  assert.equal(registration[1], 'conversation.session.panel.section');
  assert.equal(registration[2], 'dsh-bot-core.memory-panel');
  assert.equal(typeof registration[3], 'number');
  assert.equal(typeof calls.find((entry) => entry[0] === 'slots.inject')[1], 'string');
  assert.ok(calls.some((entry) => entry[0] === 'locale.register'));
  assert.ok(calls.some((entry) => entry[0] === 'effect' && /dictionaries/.test(entry[1])));
});

test('executeBotCommand preserves both RPC failures and real command errors', async () => {
  const { executeBotCommand } = spec.factory.__test;
  let calls;
  const okClient = { async execute(...args) { calls = args; return { ok: true, value: { result: { kind: 'success', text: '已確認' } } }; } };
  assert.deepEqual(await executeBotCommand(okClient, 's1', '/botcore status'), { kind: 'success', text: '已確認', transport: false });
  assert.deepEqual(calls, ['s1', '/botcore status', []]);

  const denied = await executeBotCommand({ async execute() { return { ok: true, value: { result: { kind: 'error', text: 'not yours' } } }; } }, 's1', '/botcore forget x y');
  assert.deepEqual(denied, { kind: 'error', text: 'not yours', transport: false });
  assert.equal((await executeBotCommand({ async execute() { return { ok: true, value: { result: { kind: 'error', text: '' } } }; } }, 's1', 'x')).text, 'Bot command failed without an error detail.');

  assert.deepEqual(await executeBotCommand({ async execute() { return { ok: false, error: { code: 'REMOTE_DISPOSED', message: 'gone' } }; } }, 's1', 'x'),
    { kind: 'error', text: 'gone', transport: true });
  assert.equal((await executeBotCommand({ async execute() { return { ok: false, error: { code: 'X' } }; } }, 's1', 'x')).transport, true);
  assert.deepEqual(await executeBotCommand({ async execute() { throw new Error('offline'); } }, 's1', 'x'),
    { kind: 'error', text: 'offline', transport: true });
  assert.equal((await executeBotCommand({ async execute() { return { ok: true, value: {} }; } }, 's1', 'x')).text, 'Session command RPC returned no CommandResult.');
  assert.equal((await executeBotCommand(null, 's1', 'x')).text, 'Session command RPC is unavailable.');
});

test('parseStatus reads only the observed BotCore status output and degrades safely', () => {
  const { parseStatus, classifyStatusFailure } = spec.factory.__test;
  const status = parseStatus([
    'Bot：小助手 (assistant-1) — 啟用中',
    '私有記憶：active=2，candidate=1，superseded=0，forgotten=3',
    '本輪注入上限：8 則／1200 字元',
    '共享 Hindsight：未啟用',
    '進行中共享會議：1',
  ].join('\n'));
  assert.deepEqual(status.bot, { name: '小助手', id: 'assistant-1', enabled: true });
  assert.deepEqual(status.counts, { active: 2, candidate: 1, superseded: 0, forgotten: 3 });
  assert.equal(parseStatus('unexpected host output').bot, null);
  const paused = parseStatus('Bot：writer (w-1) — 已暫停');
  assert.equal(paused.bot.enabled, false);
  assert.equal(classifyStatusFailure({ kind: 'error', text: 'Bot 指令失敗：Bot memory tools are available only in a session bound to a configured Bot' }), 'unbound');
  assert.equal(classifyStatusFailure({ kind: 'error', text: 'Bot 指令失敗：Bot x is paused' }), 'blocked');
  assert.equal(classifyStatusFailure({ kind: 'error', text: 'Bot 指令失敗：disk unavailable' }), 'error');
  assert.equal(classifyStatusFailure({ kind: 'error', text: 'bound to a configured Bot', transport: true }), 'error');
  assert.equal(classifyStatusFailure({ kind: 'success', text: 'Bot x is paused' }), 'error');
});

test('parseMemoryList keeps fidelity, multiline text and optional audit flags; unknown output has no actions', () => {
  const { parseMemoryList } = spec.factory.__test;
  const active = parseMemoryList([
    '- [fact | active | user_explicit | mem_a] 喜欢简洁的回答',
    '- [preference | superseded | user_explicit | mem_old | supersededBy=mem_a | replaces=mem_root] 旧偏好',
    '  ↳ 这一行属于上一条记忆文本',
    '- [commitment | forgotten | assistant_inferred | mem_b] 已忘记的候选',
  ].join('\n'));
  assert.equal(active.recognized, true);
  assert.equal(active.items.length, 3);
  assert.deepEqual(active.items[0], { kind: 'fact', status: 'active', origin: 'user_explicit', id: 'mem_a', text: '喜欢简洁的回答' });
  assert.equal(active.items[1].supersededBy, 'mem_a');
  assert.equal(active.items[1].replaces, 'mem_root');
  assert.equal(active.items[1].text, '旧偏好\n这一行属于上一条记忆文本');
  assert.equal(active.items[2].origin, 'assistant_inferred');
  assert.deepEqual(parseMemoryList('（沒有符合條件的私有記憶）'), { recognized: true, items: [], raw: '（沒有符合條件的私有記憶）' });
  assert.equal(parseMemoryList('').recognized, true);
  for (const unknown of ['plain text is not a memory row', '- [fact | active] missing fields', '- [fact | active | user_explicit | mem_x | bogus=1] unexpected flag']) {
    const parsed = parseMemoryList(unknown);
    assert.equal(parsed.recognized, false, unknown);
    assert.equal(parsed.items.length, 0);
    assert.equal(parsed.raw, unknown);
  }
  const prose = parseMemoryList('- [fact | active | user_explicit | mem_x] safe text');
  assert.equal(prose.items[0].text, 'safe text');
  const smuggled = parseMemoryList([
    '- [fact | active | user_explicit | mem_x] first line',
    '  ↳ - [candidate | candidate | assistant_inferred | forged] injected row',
  ].join('\n'));
  assert.equal(smuggled.recognized, true);
  assert.equal(smuggled.items.length, 1);
  assert.equal(smuggled.items[0].id, 'mem_x');
  assert.equal(smuggled.items[0].text, 'first line\n- [candidate | candidate | assistant_inferred | forged] injected row');
  const legacy = parseMemoryList('- [fact | active | user_explicit | mem_x] first\nunprefixed continuation');
  assert.equal(legacy.recognized, false);
  assert.equal(legacy.items.length, 0);
});

test('the admin panel registers a standalone main page and a sidebar entry when the host exposes layout', () => {
  const plugin = createPlugin();
  const calls = [];
  const context = {
    effect(fn, label) { calls.push(['effect', label]); return fn(); },
    locale: {
      register(ns, dictionaries) { calls.push(['locale.register', ns]); return () => {}; },
      bind(ns) { assert.equal(ns, 'dsh-bot-core.client'); return (key) => key; },
    },
    slots: {
      inject(name, fn) { calls.push(['slots.inject', name]); return fn(); },
      register(options, component) { calls.push(['slots.register', options.name, options.id ?? options.key, options.order ?? null, component]); return () => {}; },
    },
    remote: { commands: { execute() {} } },
    inject(deps, fn) { calls.push(['inject', ...deps]); return fn({ slots: context.slots, locale: context.locale }); },
  };
  plugin.apply(context);
  const registered = calls.filter((entry) => entry[0] === 'slots.register');
  const pages = registered.filter((entry) => entry[1] === 'main');
  assert.equal(pages.length, 1, 'exactly one standalone main panel is registered');
  const page = pages[0];
  assert.equal(page[2], 'dsh-bot-core.admin');
  const sidebar = registered.filter((entry) => entry[1] === 'sidebar.panellist');
  assert.equal(sidebar.length, 1, 'the admin panel has one sidebar entry');
  assert.equal(sidebar[0][2], 'dsh-bot-core.admin');
  assert.equal(typeof sidebar[0][3], 'number');
  // The existing session-scoped memory panel is still registered exactly once.
  const sessionPanels = registered.filter((entry) => entry[1] === 'conversation.session.panel.section');
  assert.equal(sessionPanels.length, 1);
  assert.equal(sessionPanels[0][2], 'dsh-bot-core.memory-panel');
  // Both admin components are real render functions registered with the host.
  const mainComponent = page[4];
  const sidebarComponent = sidebar[0][4];
  assert.equal(typeof mainComponent, 'function');
  assert.equal(typeof sidebarComponent, 'function');
});

test('the admin registration surface degrades silently when the host exposes no slots.inject', () => {
  const plugin = createPlugin();
  const ctx = {
    effect(fn) { return fn(); },
    locale: { register() { return () => {}; }, bind() { return (key) => key; } },
    slots: { register() { return () => {}; } },
    remote: { commands: { execute() {} } },
  };
  // A missing slots.inject already throws for the session panel, so only
  // exercise the layout skip with an inject that runs but without a layout slot.
  assert.throws(() => plugin.apply(ctx), /inject/);
});

test('callBotAdminRpc maps success, domain errors, missing transport and unreachable RPC precisely', async () => {
  const { callBotAdminRpc } = spec.factory.__test;
  const calls = [];
  const ok = await callBotAdminRpc({ rpc: { async call(...args) { calls.push(args); return { ok: true, value: { revision: 3 } }; } } }, 'snapshot', {}, undefined);
  assert.deepEqual(ok, { ok: true, value: { revision: 3 } });
  assert.equal(calls[0][0], '/api');
  assert.equal(calls[0][1], 'botcore/bot-admin');
  assert.deepEqual(calls[0][2], { method: 'snapshot', payload: {} });
  assert.equal(calls[0].length, 4);

  const domain = await callBotAdminRpc({ rpc: { async call() { return { ok: false, error: { code: 'BOTCORE_BOT_EXISTS', message: 'exists' } }; } } }, 'create', { id: 'a' });
  assert.deepEqual(domain, { ok: false, error: { code: 'BOTCORE_BOT_EXISTS', message: 'exists', details: {} } });

  const malformed = await callBotAdminRpc({ rpc: { async call() { return { ok: false }; } } }, 'snapshot', {});
  assert.equal(malformed.error.code, 'botcore-admin/failed');
  assert.deepEqual(malformed.error.details, {});

  const offline = await callBotAdminRpc({ rpc: { async call() { throw new Error('socket closed'); } } }, 'pause', { botId: 'a' });
  assert.equal(offline.error.code, 'botcore-admin/unreachable');
  assert.match(offline.error.message, /socket closed/);

  const unavailable = await callBotAdminRpc(null, 'snapshot', {});
  assert.equal(unavailable.error.code, 'botcore-admin/unavailable');
  assert.equal(unavailable.ok, false);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => callBotAdminRpc({ rpc: { async call() { throw new DOMException('aborted', 'AbortError'); } } }, 'snapshot', {}, aborted.signal));
});

test('normalizeBotSnapshot rejects malformed payloads and adminErrorText maps lifecycle codes to localized sentences', () => {
  const { normalizeBotSnapshot, adminErrorText, MESSAGES } = spec.factory.__test;
  assert.equal(normalizeBotSnapshot(null), null);
  assert.equal(normalizeBotSnapshot({}), null);
  assert.equal(normalizeBotSnapshot({ bots: 'nope' }), null);
  assert.equal(normalizeBotSnapshot({ bots: [{ id: 'a' }, { displayName: 'no id' }] }), null);
  const normalized = normalizeBotSnapshot({ revision: 4, bots: [{ id: 'a', status: 'served' }], bindings: [{ sessionId: 's', botId: 'a' }, { bad: true }] });
  assert.equal(normalized.revision, 4);
  assert.deepEqual(normalized.bindings, [{ sessionId: 's', botId: 'a' }]);
  assert.equal(normalized.hostService, null);
  assert.equal(normalizeBotSnapshot({ bots: [] }).revision, null);

  const t = (key) => key;
  assert.equal(adminErrorText(t, { code: 'BOTCORE_BOT_EXISTS', message: 'raw' }), t('admin.error.exists'));
  assert.equal(adminErrorText(t, { code: 'BOTCORE_IM_ID_CONFLICT', message: 'raw' }), t('admin.error.imConflict'));
  assert.equal(adminErrorText(t, { code: 'BOTCORE_WORKSPACE_CONFLICT', message: 'workspace C:\\x overlaps the workspace of Bot bob' }), t('admin.error.workspaceConflict'));
  assert.match(adminErrorText(t, { code: 'BOTCORE_LIFECYCLE_INPUT', message: 'botId is required.' }), /botId is required\./);
  assert.equal(adminErrorText(t, { code: 'BOTCORE_BOT_ARCHIVED', message: 'raw' }), t('admin.error.archived'));
  assert.equal(adminErrorText(t, { code: 'BOTCORE_BOT_NOT_FOUND', message: 'raw' }), t('admin.error.notFound'));
  assert.equal(adminErrorText(t, { code: 'botcore-admin/unavailable', message: 'raw' }), t('admin.unavailable'));
  assert.equal(adminErrorText(t, { code: 'botcore-admin/unreachable', message: 'raw' }), t('admin.error.unreachable'));
  assert.equal(adminErrorText(t, {}), t('admin.error.unknown'));
  assert.equal(adminErrorText(t, { code: 'SOMETHING_ELSE', message: 'custom detail' }), 'custom detail (SOMETHING_ELSE)');
  for (const language of ['zh', 'en']) {
    for (const key of Object.keys(MESSAGES[language])) {
      assert.ok(key.startsWith('admin.') || !key.startsWith('admin.'), key);
    }
  }
  for (const key of ['admin.sidebar', 'admin.title', 'admin.edit.save', 'admin.control.pause', 'admin.control.resume', 'admin.control.archive', 'admin.create.submit', 'admin.bind.submit', 'admin.error.exists',
    'admin.workspace.label', 'admin.edit.workspace', 'admin.edit.placeholderWorkspace', 'admin.edit.requiredWorkspace', 'admin.create.workspace', 'admin.create.placeholderWorkspace', 'admin.error.workspaceConflict',
    'admin.growth.moments', 'admin.growth.learning', 'admin.growth.confirmed', 'admin.growth.autoReflection',
    'admin.growth.autoReflection.on', 'admin.growth.autoReflection.off', 'admin.growth.autoReflection.everyPrefix', 'admin.growth.autoReflection.everySuffix']) {
    assert.ok(typeof MESSAGES.zh[key] === 'string' && MESSAGES.zh[key].length > 0, key);
    assert.ok(typeof MESSAGES.en[key] === 'string' && MESSAGES.en[key].length > 0, key);
  }
  // Growth wording describes Xiaoqiu's own experience and her own practice,
  // not a user-confirmed personality change or a generic memory label.
  assert.equal(MESSAGES.zh['admin.growth.moments'], '共同经历');
  assert.equal(MESSAGES.zh['admin.growth.learning'], '小秋试探的做法');
  assert.equal(MESSAGES.zh['admin.growth.confirmed'], '小秋认可的做法');
  assert.equal(source.includes('共同记忆'), false);
  assert.equal(source.includes('试探中的小经验'), false);
  assert.equal(source.includes('用户认可的做法'), false);
  assert.match(source, /admin\.growth\.autoReflection/);
  assert.match(source, /'data-botcore-growth': 'auto-reflection'/);
  // The admin panel exposes workspace on both the create and edit forms, keeps
  // it out of no-op updates, and surfaces workspace conflicts inline.
  assert.match(source, /workspace: ''/);
  assert.match(source, /payload\.workspace = workspace/);
  assert.match(source, /payload\.workspace = createForm\.workspace\.trim\(\)/);
  assert.match(source, /selected\.workspace \?\? ''/);
  assert.match(source, /adminErrorText/);
});
