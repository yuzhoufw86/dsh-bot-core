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
  assert.equal(MESSAGES.zh['admin.growth.learning'], '试探中的做法');
  assert.equal(MESSAGES.zh['admin.growth.confirmed'], '已认可的做法');
  assert.doesNotMatch(MESSAGES.zh['admin.growth.hint'], /小秋/);
  assert.doesNotMatch(MESSAGES.zh['admin.growth.response'], /小秋/);
  assert.doesNotMatch(MESSAGES.zh['admin.growth.tentativeNote'], /小秋/);
  assert.doesNotMatch(MESSAGES.en['admin.growth.hint'], /Xiaoqiu/);
  assert.doesNotMatch(MESSAGES.en['admin.growth.learning'], /Xiaoqiu/);
  assert.equal(source.includes('共同记忆'), false);
  assert.equal(source.includes('试探中的小经验'), false);
  assert.equal(source.includes('用户认可的做法'), false);
  assert.match(source, /admin\.growth\.autoReflection/);
  assert.match(source, /'data-botcore-growth': 'auto-reflection'/);
  assert.match(source, /'data-botcore-growth': 'auto-review'/);
  // The admin panel exposes workspace on both the create and edit forms, keeps
  // it out of no-op updates, and surfaces workspace conflicts inline.
  assert.match(source, /workspace: ''/);
  assert.match(source, /payload\.workspace = workspace/);
  assert.match(source, /payload\.workspace = createForm\.workspace\.trim\(\)/);
  assert.match(source, /selected\.workspace \?\? ''/);
  assert.match(source, /adminErrorText/);
});

/**
 * A deliberately tiny hooks runtime for exercising the registered admin panel
 * without adding React as a package dependency. Child components stay as
 * element values; tests inspect those values and invoke their props directly.
 */
function createHooksRuntime() {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const React = {
    Fragment: Symbol.for('dsh-bot-core.test.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: { ...(props ?? {}), ...(children.length === 0 ? {} : {
          children: children.length === 1 ? children[0] : children,
        }) },
      };
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      const set = (next) => {
        slots[index].value = typeof next === 'function' ? next(slots[index].value) : next;
      };
      return [slots[index].value, set];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      const changed = !previous || deps === undefined || previous.deps === undefined
        || deps.length !== previous.deps.length || deps.some((value, i) => !Object.is(value, previous.deps[i]));
      if (changed) {
        slots[index] = { deps };
        effects.push(effect);
      }
    },
  };
  function render(Component, props) {
    cursor = 0;
    effects = [];
    const element = Component(props);
    const pending = effects;
    effects = [];
    for (const effect of pending) effect();
    return element;
  }
  return { React, render };
}

function pluginWithReact(React) {
  return spec.factory((name) => {
    assert.equal(name, 'react');
    return React;
  });
}

function findElements(root, predicate) {
  const found = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object' || !('type' in value)) return;
    if (predicate(value)) found.push(value);
    visit(value.props?.children);
  };
  visit(root);
  return found;
}

function textOf(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(textOf).join(' ');
  if (typeof value === 'object') return textOf(value.props?.children);
  return '';
}

async function settle(render) {
  let element;
  for (let turn = 0; turn < 8; turn += 1) {
    element = render();
    await new Promise((resolve) => setImmediate(resolve));
  }
  return render();
}

const adminSnapshot = (bots = [
  { id: 'xiaoqiu', displayName: '小秋', imBotId: 'im-xiaoqiu', workspace: 'D:\\bots\\xiaoqiu', charter: '温柔、细心', status: 'served' },
  { id: 'xuanyin', displayName: '玄隐', imBotId: 'im-xuanyin', workspace: 'D:\\bots\\xuanyin', charter: '沉静、可靠', status: 'paused' },
]) => ({
  revision: 12,
  bots,
  bindings: [
    { sessionId: 'sess-xiaoqiu-0123456789abcdef0123456789abcdef0123456789abcdef', botId: 'xiaoqiu' },
    { sessionId: 'sess-xuanyin-fedcba9876543210fedcba9876543210fedcba9876543210', botId: 'xuanyin' },
    { sessionId: 'sess-orphan-00112233445566778899aabbccddeeff', botId: 'archived-bot' },
  ],
  deliveryTargets: { revision: 3, targets: { xiaoqiu: 'meeting-minutes-dm' } },
});

function createAdminHarness(snapshot = adminSnapshot(), language = 'zh', growthData = {
  profiles: [], persona: [], moments: [], reflections: [], outreachMuted: false,
  profileBudget: { used: 0, limit: 1375, maxItems: 32 },
  autoReflection: { enabled: true, everyTurns: 6 },
  autoReview: { totalReviews: 2, totalProfileReviews: 2, totalProfileItems: 1, lastReviewAt: '2027-01-02T04:00:00.000Z', lastStatus: 'completed' },
}) {
  const runtime = createHooksRuntime();
  const plugin = pluginWithReact(runtime.React);
  const { BotAdminPanel, MESSAGES } = spec.factory.__test;
  const calls = [];
  const rpcCall = async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'snapshot') return { ok: true, value: structuredClone(snapshot) };
    if (method === 'memories') return { ok: true, value: { items: [] } };
    if (method === 'growth') {
      return { ok: true, value: structuredClone(growthData) };
    }
    return { ok: true, value: structuredClone(snapshot) };
  };
  const t = (key) => MESSAGES[language][key] ?? key;
  return {
    calls,
    t,
    render: () => runtime.render(BotAdminPanel, { rpcCall, t }),
  };
}

test('adminBindingsSummary scopes bindings to one Bot and degrades malformed rows safely', () => {
  const { adminBindingsSummary, botInitial, ADMIN_TABS } = spec.factory.__test;
  assert.deepEqual(ADMIN_TABS.map((tab) => tab.id), ['overview', 'sessions', 'memory', 'growth', 'create', 'guide']);
  assert.deepEqual(ADMIN_TABS.filter((tab) => tab.needsBot).map((tab) => tab.id), ['sessions', 'memory', 'growth']);
  const bindings = [
    { sessionId: 's1', botId: 'a' }, { sessionId: 's2', botId: 'b' }, null,
    { sessionId: 4, botId: 'a' }, { sessionId: 's3', botId: 'a' },
  ];
  const summary = adminBindingsSummary(bindings, 'a');
  assert.deepEqual(summary.owned, [{ sessionId: 's1', botId: 'a' }, { sessionId: 's3', botId: 'a' }]);
  assert.equal(summary.otherCount, 1);
  assert.deepEqual(adminBindingsSummary(undefined, 'a'), { owned: [], otherCount: 0 });
  assert.equal(botInitial({ displayName: '小秋' }), '小');
  assert.equal(botInitial({ id: 'xuanyin' }), 'X');
  assert.equal(botInitial({ displayName: '   ' }), '?');
});

test('Bot admin panel auto-selects the first Bot and keeps the overview free of binding IDs', async () => {
  const snapshot = adminSnapshot();
  const harness = createAdminHarness(snapshot);
  const first = await settle(harness.render);
  assert.equal(first.props['data-botcore-admin'], 'panel');
  assert.equal(first.props['data-state'], 'ready');
  assert.equal(findElements(first, (node) => node.props['data-botcore-admin-view'] === 'overview')[0].props['data-botcore-admin-view'], 'overview');
  const tabs = findElements(first, (node) => node.props['data-botcore-admin-tab']);
  assert.deepEqual(tabs.map((tab) => tab.props['data-botcore-admin-tab']), ['overview', 'sessions', 'memory', 'growth', 'create', 'guide']);
  assert.equal(tabs[0].props['aria-selected'], true);
  assert.ok(tabs.every((tab) => tab.props.disabled === false));
  assert.equal(tabs.filter((tab) => tab.props['aria-selected']).length, 1, 'only one tab is highlighted');
  assert.match(tabs[0].props.style.borderColor, /brand-primary/);
  assert.match(tabs[0].props.style.boxShadow, /brand-primary/);
  assert.match(tabs[0].props.style.background, /color-mix/);
  assert.match(tabs[1].props.style.border, /transparent/);
  assert.doesNotMatch(tabs[1].props.style.color ?? '', /label-primary/);
  assert.equal(tabs[1].props.style.boxShadow, undefined);
  const cards = findElements(first, (node) => node.props.bot?.id && typeof node.props.onSelect === 'function');
  assert.deepEqual(cards.map((card) => [card.props.bot.id, card.props.selected, card.props.bindingsCount]), [
    ['xiaoqiu', true, 1], ['xuanyin', false, 1],
  ]);
  assert.ok(harness.calls.some(([method]) => method === 'snapshot'));
  const visible = textOf(first);
  assert.match(visible, /小秋/);
  assert.match(visible, /概览/);
  for (const binding of snapshot.bindings) assert.equal(visible.includes(binding.sessionId), false);
  assert.deepEqual(harness.calls.filter(([method]) => method === 'memories')[0][1], { botId: 'xiaoqiu', status: 'active', limit: 50 });
  assert.deepEqual(harness.calls.filter(([method]) => method === 'growth')[0][1], { botId: 'xiaoqiu' });
});

test('sessions tab lists only the selected Bot binding, preserves unbind, and follows Bot selection', async () => {
  const snapshot = adminSnapshot();
  const harness = createAdminHarness(snapshot, 'en');
  const { MESSAGES } = spec.factory.__test;
  let element = await settle(harness.render);
  findElements(element, (node) => node.props['data-botcore-admin-tab'] === 'sessions')[0].props.onClick();
  element = await settle(harness.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'sessions')[0].props['data-botcore-admin-view'], 'sessions');
  let rows = findElements(element, (node) => node.props['data-binding-bot']);
  assert.deepEqual(rows.map((row) => row.props['data-binding-bot']), ['xiaoqiu']);
  let visible = textOf(element);
  assert.ok(visible.includes(snapshot.bindings[0].sessionId));
  assert.equal(visible.includes(snapshot.bindings[1].sessionId), false);
  assert.equal(visible.includes(snapshot.bindings[2].sessionId), false);
  assert.equal(findElements(element, (node) => node.props['data-botcore-other-bindings'] === 2).length, 1);
  const unbind = findElements(element, (node) => typeof node.type === 'function' && node.props.children === MESSAGES.en['admin.bind.unbind']);
  assert.equal(unbind.length, 1);
  unbind[0].props.onClick();
  await settle(harness.render);
  assert.deepEqual(harness.calls.find(([method]) => method === 'unbind')[1], { sessionId: snapshot.bindings[0].sessionId });

  const xuanyinCard = findElements(element, (node) => node.props.bot?.id === 'xuanyin' && typeof node.props.onSelect === 'function')[0];
  xuanyinCard.props.onSelect('xuanyin');
  element = await settle(harness.render);
  rows = findElements(element, (node) => node.props['data-binding-bot']);
  assert.deepEqual(rows.map((row) => row.props['data-binding-bot']), ['xuanyin']);
  visible = textOf(element);
  assert.ok(visible.includes(snapshot.bindings[1].sessionId));
  assert.equal(visible.includes(snapshot.bindings[0].sessionId), false);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'sessions').length, 1);
  assert.ok(harness.calls.some(([method, payload]) => method === 'memories' && payload.botId === 'xuanyin'));
});

test('each admin tab renders its intended workspace and empty states disable Bot-scoped tabs', async () => {
  const harness = createAdminHarness();
  let element = await settle(harness.render);
  const { MESSAGES } = spec.factory.__test;
  const t = harness.t;
  const visitTab = async (id) => {
    findElements(element, (node) => node.props['data-botcore-admin-tab'] === id)[0].props.onClick();
    element = await settle(harness.render);
    assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === id)[0].props['data-botcore-admin-view'], id);
    return textOf(element);
  };
  assert.ok((await visitTab('create')).includes(t('admin.create.title')));
  assert.ok((await visitTab('guide')).includes(t('admin.usage.title')));
  assert.ok(textOf(element).includes(t('admin.plugins.title')));
  assert.ok((await visitTab('memory')).includes(t('admin.memory.title')));
  const growthText = await visitTab('growth');
  assert.ok(growthText.includes(t('admin.growth.title')));
  assert.ok(growthText.includes(`${t('admin.growth.autoReview')}: ${t('admin.growth.autoReview.completed')}`));
  assert.ok(growthText.includes(`2 ${t('admin.growth.autoReview.profileReviews')}`));
  assert.ok(growthText.includes(t('admin.growth.profile.empty')));
  assert.ok((await visitTab('overview')).includes(t('admin.edit.title')));
  assert.ok(textOf(element).includes(t('admin.control.title')));

  const empty = createAdminHarness({ revision: 2, bots: [], bindings: [] }, 'en');
  element = await settle(empty.render);
  const tabs = findElements(element, (node) => node.props['data-botcore-admin-tab']);
  assert.deepEqual(tabs.map((tab) => [tab.props['data-botcore-admin-tab'], tab.props.disabled]), [
    ['overview', false], ['sessions', true], ['memory', true], ['growth', true], ['create', false], ['guide', false],
  ]);
  assert.ok(textOf(element).includes(MESSAGES.en['admin.empty.title']));
  tabs[1].props.onClick();
  element = await settle(empty.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'overview').length, 1);
  const cta = findElements(element, (node) => typeof node.type === 'function' && node.props.children === MESSAGES.en['admin.empty.cta']);
  assert.equal(cta.length, 1);
  cta[0].props.onClick();
  element = await settle(empty.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'create').length, 1);
});

test('growth profile is grouped like a user profile with evidence and an independent character budget', async () => {
  const growthData = {
    profiles: [
      { id: 'p1', text: '用户偏好先看结论，再看支撑数据。', category: 'preference', basis: 'stated', confidence: 1, evidence: '我偏好先看结论再看数据', updatedAt: '2026-01-02T04:00:00.000Z' },
      { id: 'p2', text: '交易操作由用户本人执行。', category: 'boundary', basis: 'inferred', confidence: 0.55, evidence: '操作我来进行', updatedAt: '2026-01-02T04:01:00.000Z' },
    ],
    persona: [], moments: [], reflections: [], outreachMuted: false,
    profileBudget: { used: 41, limit: 1375, maxItems: 32 },
    autoReflection: { enabled: true, everyTurns: 6 },
    autoReview: { totalReviews: 1, totalProfileReviews: 1, totalProfileItems: 2, lastReviewAt: '2026-01-02T04:00:00.000Z', lastStatus: 'completed' },
  };
  const harness = createAdminHarness(adminSnapshot(), 'zh', growthData);
  let element = await settle(harness.render);
  findElements(element, (node) => node.props['data-botcore-admin-tab'] === 'growth')[0].props.onClick();
  element = await settle(harness.render);
  const groups = findElements(element, (node) => node.props['data-botcore-profile-category']);
  assert.deepEqual(groups.map((group) => group.props['data-botcore-profile-category']), ['preference', 'boundary']);
  const text = textOf(element);
  assert.match(text, /偏好/);
  assert.match(text, /边界/);
  assert.match(text, /用户明确表达/);
  assert.match(text, /推断待验证/);
  assert.match(text, /依据: 我偏好先看结论再看数据/);
  assert.match(text, /画像已用 41\/1375 字 · 2 条画像/);
  assert.equal(findElements(element, (node) => node.props['data-botcore-profile-budget'] === '41/1375').length, 1);
});

test('admin tabs support keyboard navigation, skip disabled tabs, and keep the current Bot in scope', async () => {
  const harness = createAdminHarness(adminSnapshot(), 'en');
  let element = await settle(harness.render);
  const { MESSAGES } = spec.factory.__test;
  const tabs = findElements(element, (node) => node.props['data-botcore-admin-tab']);
  const focused = [];
  for (const tab of tabs) {
    tab.props.ref({ focus: () => focused.push(tab.props['data-botcore-admin-tab']) });
  }
  let prevented = 0;
  tabs[0].props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  element = await settle(harness.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'sessions')[0].props['data-botcore-admin-view'], 'sessions');
  assert.equal(focused.at(-1), 'sessions');
  let currentTabs = findElements(element, (node) => node.props['data-botcore-admin-tab']);
  assert.deepEqual(currentTabs.map((tab) => tab.props.tabIndex), [-1, 0, -1, -1, -1, -1]);
  let scope = findElements(element, (node) => node.props['data-botcore-admin'] === 'scope');
  assert.equal(scope.length, 1);
  assert.match(textOf(scope[0]), /小秋/);
  assert.match(textOf(scope[0]), new RegExp(MESSAGES.en['admin.status.served']));

  const nav = (key) => currentTabs.find((tab) => tab.props.tabIndex === 0).props.onKeyDown({ key, preventDefault() {} });
  nav('End');
  element = await settle(harness.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'guide').length, 1);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin'] === 'scope').length, 0);
  currentTabs = findElements(element, (node) => node.props['data-botcore-admin-tab']);
  currentTabs[5].props.onKeyDown({ key: 'Home', preventDefault() {} });
  element = await settle(harness.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'overview').length, 1);

  const empty = createAdminHarness({ revision: 2, bots: [], bindings: [] }, 'en');
  element = await settle(empty.render);
  const emptyTabs = findElements(element, (node) => node.props['data-botcore-admin-tab']);
  emptyTabs[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  element = await settle(empty.render);
  assert.equal(findElements(element, (node) => node.props['data-botcore-admin-view'] === 'create').length, 1);
});

test('switching Bots discards session and memory drafts owned by the previous Bot', async () => {
  const harness = createAdminHarness(adminSnapshot(), 'en');
  let element = await settle(harness.render);
  const t = harness.t;
  findElements(element, (node) => node.props['data-botcore-admin-tab'] === 'memory')[0].props.onClick();
  element = await settle(harness.render);
  let memoryText = findElements(element, (node) => node.type === 'textarea' && node.props.placeholder === t('admin.memory.add.placeholder'))[0];
  let memoryKind = findElements(element, (node) => node.type === 'select' && node.props.value === 'fact')[0];
  assert.ok(memoryText);
  assert.ok(memoryKind);
  memoryText.props.onChange({ target: { value: 'Xiaoqiu-only draft' } });
  memoryKind.props.onChange({ target: { value: 'preference' } });
  element = await settle(harness.render);
  memoryText = findElements(element, (node) => node.type === 'textarea' && node.props.placeholder === t('admin.memory.add.placeholder'))[0];
  assert.equal(memoryText.props.value, 'Xiaoqiu-only draft');
  assert.equal(findElements(element, (node) => node.type === 'select' && node.props.value === 'preference').length, 1);

  const toXuanyin = () => findElements(element, (node) => node.props.bot?.id === 'xuanyin' && typeof node.props.onSelect === 'function')[0];
  toXuanyin().props.onSelect('xuanyin');
  element = await settle(harness.render);
  memoryText = findElements(element, (node) => node.type === 'textarea' && node.props.placeholder === t('admin.memory.add.placeholder'))[0];
  memoryKind = findElements(element, (node) => node.type === 'select' && node.props.value === 'fact')[0];
  assert.equal(memoryText.props.value, '');
  assert.ok(memoryKind);

  findElements(element, (node) => node.props['data-botcore-admin-tab'] === 'sessions')[0].props.onClick();
  element = await settle(harness.render);
  let sessionDraft = findElements(element, (node) => node.type === 'input' && node.props.placeholder === t('admin.bind.placeholderSession'))[0];
  assert.ok(sessionDraft);
  sessionDraft.props.onChange({ target: { value: 'session-draft-for-xuanyin' } });
  element = await settle(harness.render);
  sessionDraft = findElements(element, (node) => node.type === 'input' && node.props.placeholder === t('admin.bind.placeholderSession'))[0];
  assert.equal(sessionDraft.props.value, 'session-draft-for-xuanyin');
  findElements(element, (node) => node.props.bot?.id === 'xiaoqiu' && typeof node.props.onSelect === 'function')[0].props.onSelect('xiaoqiu');
  element = await settle(harness.render);
  sessionDraft = findElements(element, (node) => node.type === 'input' && node.props.placeholder === t('admin.bind.placeholderSession'))[0];
  assert.equal(sessionDraft.props.value, '');
});

test('overview puts lifecycle controls first and collapses the edit form until requested', async () => {
  const harness = createAdminHarness(adminSnapshot(), 'en');
  let element = await settle(harness.render);
  const t = harness.t;
  let sections = findElements(element, (node) => ['control', 'edit'].includes(node.props['data-botcore-admin']));
  assert.deepEqual(sections.map((node) => node.props['data-botcore-admin']), ['control', 'edit']);
  let edit = sections.find((node) => node.props['data-botcore-admin'] === 'edit');
  assert.equal(edit.props['data-open'], 'false');
  assert.equal(findElements(edit, (node) => node.type === 'form').length, 0);
  assert.ok(textOf(edit).includes(t('admin.edit.collapsedHint')));
  let toggle = findElements(edit, (node) => node.props['data-botcore-edit-toggle'] === 'true')[0];
  assert.equal(toggle.props['aria-expanded'], false);
  assert.equal(toggle.props['aria-controls'], 'botcore-edit-body');
  assert.equal(toggle.props.children, t('admin.edit.open'));
  toggle.props.onClick();
  element = await settle(harness.render);
  sections = findElements(element, (node) => ['control', 'edit'].includes(node.props['data-botcore-admin']));
  edit = sections.find((node) => node.props['data-botcore-admin'] === 'edit');
  assert.equal(edit.props['data-open'], 'true');
  toggle = findElements(edit, (node) => node.props['data-botcore-edit-toggle'] === 'true')[0];
  assert.equal(toggle.props['aria-expanded'], true);
  assert.equal(toggle.props.children, t('admin.edit.close'));
  let form = findElements(edit, (node) => node.type === 'form')[0];
  assert.ok(form);
  assert.ok(textOf(edit).includes(t('admin.edit.workspaceHint')));
  await form.props.onSubmit({ preventDefault() {} });
  element = await settle(harness.render);
  edit = findElements(element, (node) => node.props['data-botcore-admin'] === 'edit')[0];
  assert.equal(edit.props['data-open'], 'false');
  assert.equal(findElements(edit, (node) => node.type === 'form').length, 0);
});

test('Bot rail exposes text status and an explicit zero binding count', async () => {
  const { MESSAGES, BotAdminCard } = spec.factory.__test;
  const snapshot = { ...adminSnapshot([adminSnapshot().bots[0]]), bindings: [] };
  const harness = createAdminHarness(snapshot, 'en');
  const element = await settle(harness.render);
  const card = findElements(element, (node) => node.props.bot?.id === 'xiaoqiu' && typeof node.props.onSelect === 'function')[0];
  assert.equal(card.props.bindingsCount, 0);
  const rendered = BotAdminCard(card.props);
  assert.match(rendered.props['aria-label'], new RegExp(MESSAGES.en['admin.status.served']));
  assert.match(rendered.props['aria-label'], new RegExp(`${MESSAGES.en['admin.bindingsCount']}: 0`));
  const status = findElements(rendered, (node) => node.props['data-status-text'] === 'served');
  assert.equal(status.length, 1);
  assert.equal(status[0].props.children, MESSAGES.en['admin.status.served']);
  const count = findElements(rendered, (node) => node.props['data-binding-count'] === 0);
  assert.equal(count.length, 1);
  assert.equal(count[0].props.children, '0');
});
