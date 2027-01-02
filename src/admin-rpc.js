/**
 * Optional host management channel for the standalone Bot admin panel.
 *
 * It registers one authenticated POST route on DSH's Connection Fetch registry
 * (`/api/botcore/bot-admin`), using the same carrier as dsh-im's settings RPC.
 * The browser never receives filesystem paths, credentials or storage handles;
 * every call is a named operation on the running BotCore instance.
 */
import { BotLifecycleError } from './lifecycle.js';
import { MEMORY_KINDS, MEMORY_STATUSES } from './store.js';

export const BOT_ADMIN_RPC_CHANNEL = '/bot-admin';
export const BOT_ADMIN_RPC_METHOD = 'botcore/bot-admin';
export const BOT_ADMIN_RPC_PATH = '/api/botcore/bot-admin';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLoopbackAuthority(authority) {
  if (!authority) return false;
  try {
    const url = new URL(`http://${authority}`);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return false;
    const hostname = url.hostname.replace(/\.$/, '');
    return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  } catch { return false; }
}

function isLoopbackRequest(request) {
  if (!isLoopbackAuthority(request.headers.get('host'))) return false;
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && isLoopbackAuthority(url.host);
  } catch { return false; }
}

function resolveRpcAuthority(value) {
  if (value === undefined) return 'trusted-host';
  if (value === 'loopback' || value === 'trusted-host') return value;
  throw new TypeError('bot admin rpcAuthority must be "loopback" or "trusted-host"');
}

function reply(rpcId, result) {
  const value = result.ok === false
    ? { ...result, error: { ...result.error, details: result.error.details ?? {} } }
    : result;
  return Response.json({ type: 'server-response', rpcId, result: value });
}

function resolveFetchRegistry(ctx) {
  const candidates = [];
  try { candidates.push(ctx?.connection); } catch { /* service proxy not ready */ }
  try { candidates.push(ctx?.get?.('connection')); } catch { /* service not ready */ }
  for (const connection of candidates) {
    if (!connection) continue;
    let registry;
    try { registry = connection.fetch; } catch { continue; }
    if (typeof registry?.register === 'function') return registry;
  }
  return null;
}

export function botAdminSnapshot(core) {
  const statuses = core.listBotStatuses();
  const byId = new Map(statuses.map((status) => [status.id, status]));
  const seen = new Set();
  const bots = core.config.bots.map((bot) => {
    seen.add(bot.id);
    const status = byId.get(bot.id);
    return { ...bot, ...(status ? structuredClone(status) : {}) };
  });
  for (const status of statuses) {
    if (!seen.has(status.id)) bots.push(structuredClone(status));
  }
  const bindings = Object.entries(core.config.bindings ?? {}).map(([sessionId, botId]) => ({ sessionId, botId }));
  const runtime = core.runtime;
  const runtimePolicies = runtime && typeof runtime.policyFor === 'function'
    ? Object.fromEntries(core.config.bots.map((bot) => [bot.id, runtime.policyFor(bot.id)]))
    : {};
  return {
    revision: core.lifecycle.revision,
    bots,
    bindings,
    nativeWorkspaces: core.nativeWorkspaceReport ?? [],
    hostService: core.hostServiceReport ?? null,
    deliveryTargets: runtime && core.deliveryTargets ? {
      revision: core.deliveryTargets.revision,
      targets: core.deliveryTargets.listTargets(),
    } : null,
    runtime: runtime ? {
      revision: runtime.revision,
      policies: runtimePolicies,
      bindings: runtime.bindings(),
      applications: core.runtimePolicyReport ?? [],
    } : null,
  };
}

function publicError(error) {
  const code = typeof error?.code === 'string' && /^(?:BOTCORE_[A-Z_]+|botcore-admin\/[a-z-]+)$/.test(error.code)
    ? error.code
    : 'botcore-admin/failed';
  const message = typeof error?.message === 'string' && error.message ? error.message : String(error ?? 'Unknown error');
  return { code, message, details: {} };
}

const MEMORY_TEXT_LIMIT = 4000;
const MEMORY_ID_LIMIT = 128;
const MEMORY_REASON_LIMIT = 500;

function requireBotId(payload) {
  if (typeof payload.botId !== 'string' || !payload.botId.trim()) {
    throw new BotLifecycleError('botId is required.', 'BOTCORE_LIFECYCLE_INPUT');
  }
  return payload.botId.trim();
}

function requireMemoryText(payload) {
  if (typeof payload.text !== 'string' || !payload.text.trim()) {
    throw new BotLifecycleError('text is required.', 'BOTCORE_LIFECYCLE_INPUT');
  }
  if (payload.text.length > MEMORY_TEXT_LIMIT) {
    throw new BotLifecycleError(`text must be at most ${MEMORY_TEXT_LIMIT} characters.`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  return payload.text;
}

function requireMemoryId(payload) {
  if (typeof payload.memoryId !== 'string' || !payload.memoryId.trim()) {
    throw new BotLifecycleError('memoryId is required.', 'BOTCORE_LIFECYCLE_INPUT');
  }
  if (payload.memoryId.length > MEMORY_ID_LIMIT) {
    throw new BotLifecycleError(`memoryId must be at most ${MEMORY_ID_LIMIT} characters.`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  return payload.memoryId.trim();
}

function memorySource() {
  return { sessionId: null, channel: 'admin', interface: 'bot-admin-panel' };
}

/** Operator memory writes are refused for archived identities; reads stay open. */
function assertMemoryWritable(core, botId) {
  const status = core.botStatus(botId);
  if (status.status === 'archived') {
    throw new BotLifecycleError('Archived Bot records are read-only.', 'BOTCORE_BOT_ARCHIVED');
  }
  return status;
}

function publicGrowthOverview(botId, growth, growthConfig = {}) {
  const active = (items) => (Array.isArray(items) ? items : []).filter((item) => item?.status === 'active');
  const offers = Array.isArray(growth?.outreach?.offers) ? growth.outreach.offers : [];
  const reflections = Array.isArray(growth?.reflections) ? growth.reflections : [];
  const review = growth?.review ?? {};
  const activeProfiles = active(growth?.profile);
  const profileLimit = Number.isSafeInteger(growthConfig.maxProfileChars) && growthConfig.maxProfileChars > 0
    ? growthConfig.maxProfileChars : 1375;
  return {
    botId,
    profiles: activeProfiles.map((item) => ({
      id: item.id, text: item.text, category: item.category, basis: item.basis, confidence: item.confidence,
      evidence: typeof item.evidence === 'string' ? item.evidence : null,
      seenCount: Number.isSafeInteger(item.seenCount) ? item.seenCount : 1,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    })),
    profileBudget: {
      used: activeProfiles.reduce((sum, item) => sum + String(item.text ?? '').length, 0),
      limit: profileLimit,
      maxItems: Number.isSafeInteger(growthConfig.maxProfileItems) ? growthConfig.maxProfileItems : 32,
    },
    persona: active(growth?.persona).map((item) => ({ id: item.id, facet: item.facet, text: item.text })),
    moments: active(growth?.moments).map((item) => ({
      id: item.id, title: item.title, detail: item.detail, meaning: item.meaning ?? null, createdAt: item.createdAt,
    })),
    reflections: reflections.filter((item) => item?.status !== 'dismissed').map((item) => ({
      id: item.id, status: item.status, trigger: item.trigger, situation: item.situation, response: item.response,
      outcome: item.outcome, lesson: item.lesson ?? null, createdAt: item.createdAt, updatedAt: item.updatedAt,
    })),
    review: {
      totalTurns: Number.isSafeInteger(review.totalTurns) ? review.totalTurns : 0,
      turnsSinceReflection: Number.isSafeInteger(review.turnsSinceReflection) ? review.turnsSinceReflection : 0,
      totalReflections: Number.isSafeInteger(review.totalReflections) ? review.totalReflections : 0,
      lastTurnAt: review.lastTurnAt ?? null, lastReflectionAt: review.lastReflectionAt ?? null,
    },
    autoReview: (() => {
      const state = growth?.autoReview ?? {};
      const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
      return {
        totalReviews: count(state.totalReviews),
        totalProfileReviews: count(state.totalProfileReviews),
        totalProfileItems: count(state.totalProfileItems),
        lastReviewAt: typeof state.lastReviewAt === 'string' ? state.lastReviewAt : null,
        lastStatus: typeof state.lastStatus === 'string' ? state.lastStatus : null,
      };
    })(),
    // Reflection is driven by the Bot's own turns, not an admin action or a
    // separate background model call. Surface the live cadence read-only so
    // the operator can tell whether automatic reflection is on and how often
    // a checkpoint prompt may appear.
    autoReflection: {
      enabled: growthConfig.enabled !== false && Number.isSafeInteger(growthConfig.reflectEveryTurns) && growthConfig.reflectEveryTurns > 0,
      everyTurns: Number.isSafeInteger(growthConfig.reflectEveryTurns) && growthConfig.reflectEveryTurns > 0
        ? growthConfig.reflectEveryTurns : null,
    },
    outreach: offers.map((item) => ({
      id: item.id, status: item.status, message: item.message, earliestAt: item.earliestAt, expiresAt: item.expiresAt,
    })),
    outreachMuted: growth?.outreach?.muted === true,
  };
}

async function refreshQuietly(core, logger) {
  try {
    await core.refreshHostRoster('admin');
  } catch (error) {
    logger?.warn?.(`[dsh-bot-core] admin roster refresh failed: ${error?.message ?? error}`);
  }
}

/**
 * Build the RPC handler. Every operation validates its payload shape first;
 * domain validation (id grammar, uniqueness, archived records) stays in the
 * lifecycle registry so the panel and the command line share one set of rules.
 */
export function createBotAdminHandler(core, { logger } = {}) {
  return async function handle(method, payload, signal) {
    if (signal?.aborted) return { ok: false, error: { code: 'cancelled', message: 'Request cancelled.', details: {} } };
    if (typeof method !== 'string' || !method) {
      return { ok: false, error: { code: 'bad-request', message: 'A Bot admin method name is required.', details: {} } };
    }
    try {
      if (!isRecord(payload)) {
        return { ok: false, error: { code: 'bad-request', message: 'Bot admin payload must be an object.', details: {} } };
      }
      if (method === 'snapshot') {
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'refresh') {
        await refreshQuietly(core, logger);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'create') {
        // lifecycle.create rejects unknown fields itself; do not silently drop them.
        core.createBot(payload);
        await refreshQuietly(core, logger);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'update') {
        if (typeof payload.botId !== 'string' || !payload.botId) {
          return { ok: false, error: { code: 'BOTCORE_LIFECYCLE_INPUT', message: 'botId is required.', details: {} } };
        }
        const { botId, ...fields } = payload;
        core.updateBot(botId, fields);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'pause' || method === 'archive') {
        if (typeof payload.botId !== 'string' || !payload.botId) {
          return { ok: false, error: { code: 'BOTCORE_LIFECYCLE_INPUT', message: 'botId is required.', details: {} } };
        }
        const options = payload.reason === undefined ? undefined : { reason: payload.reason };
        if (method === 'pause') core.pauseBot(payload.botId, options);
        else core.archiveBot(payload.botId, options);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'resume') {
        if (typeof payload.botId !== 'string' || !payload.botId) {
          return { ok: false, error: { code: 'BOTCORE_LIFECYCLE_INPUT', message: 'botId is required.', details: {} } };
        }
        core.resumeBot(payload.botId);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'bind') {
        core.bindSession(payload.sessionId, payload.botId);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'unbind') {
        core.unbindSession(payload.sessionId);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'runtimePolicy') {
        const botId = requireBotId(payload);
        const input = {};
        if (Object.hasOwn(payload, 'permissionPreset')) input.permissionPreset = payload.permissionPreset;
        if (Object.hasOwn(payload, 'agentPreset')) input.agentPreset = payload.agentPreset;
        if (!Object.keys(input).length) {
          throw new BotLifecycleError('permissionPreset or agentPreset is required.', 'BOTCORE_LIFECYCLE_INPUT');
        }
        core.setBotRuntimePolicy(botId, input);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'deliveryTarget') {
        const botId = requireBotId(payload);
        core.botStatus(botId);
        if (!core.deliveryTargets) throw new BotLifecycleError('Delivery target store is not available.', 'BOTCORE_DELIVERY_TARGET_INPUT');
        if (typeof payload.targetId !== 'string' || !payload.targetId) {
          throw new BotLifecycleError('targetId is required.', 'BOTCORE_DELIVERY_TARGET_INPUT');
        }
        core.deliveryTargets.setTargetId(botId, payload.targetId);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'clearDeliveryTarget') {
        const botId = requireBotId(payload);
        core.botStatus(botId);
        if (!core.deliveryTargets) throw new BotLifecycleError('Delivery target store is not available.', 'BOTCORE_DELIVERY_TARGET_INPUT');
        core.deliveryTargets.clearTargetId(botId);
        return { ok: true, value: botAdminSnapshot(core) };
      }
      if (method === 'memories') {
        const botId = requireBotId(payload);
        core.botStatus(botId);
        const status = payload.status === undefined ? 'active' : payload.status;
        if (status !== 'all' && !MEMORY_STATUSES.includes(status)) {
          throw new BotLifecycleError(`status must be one of ${MEMORY_STATUSES.join(', ')} or all.`, 'BOTCORE_LIFECYCLE_INPUT');
        }
        const limit = payload.limit === undefined ? 50 : payload.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new BotLifecycleError('limit must be an integer between 1 and 100.', 'BOTCORE_LIFECYCLE_INPUT');
        }
        const items = await core.listMemories(botId, status, limit);
        return { ok: true, value: { botId, status, items } };
      }
      if (method === 'memoryAdd') {
        const botId = requireBotId(payload);
        assertMemoryWritable(core, botId);
        const kind = payload.kind === undefined ? 'fact' : payload.kind;
        if (!MEMORY_KINDS.includes(kind)) {
          throw new BotLifecycleError(`kind must be one of ${MEMORY_KINDS.join(', ')}.`, 'BOTCORE_LIFECYCLE_INPUT');
        }
        const text = requireMemoryText(payload);
        const memory = await core.addMemory(botId, { kind, text }, memorySource(), { status: 'active', origin: 'user_explicit' });
        return { ok: true, value: { botId, memory } };
      }
      if (method === 'memoryCorrect') {
        const botId = requireBotId(payload);
        assertMemoryWritable(core, botId);
        const memoryId = requireMemoryId(payload);
        const text = requireMemoryText(payload);
        const result = await core.correctMemory(botId, { memoryId, text }, memorySource());
        return { ok: true, value: { botId, new: result.new, old: result.old } };
      }
      if (method === 'memoryForget') {
        const botId = requireBotId(payload);
        assertMemoryWritable(core, botId);
        const memoryId = requireMemoryId(payload);
        let reason;
        if (payload.reason !== undefined) {
          if (typeof payload.reason !== 'string') {
            throw new BotLifecycleError('reason must be a string.', 'BOTCORE_LIFECYCLE_INPUT');
          }
          if (payload.reason.length > MEMORY_REASON_LIMIT) {
            throw new BotLifecycleError(`reason must be at most ${MEMORY_REASON_LIMIT} characters.`, 'BOTCORE_LIFECYCLE_INPUT');
          }
          reason = payload.reason;
        }
        const memory = await core.forgetMemory(botId, reason === undefined ? { memoryId } : { memoryId, reason });
        return { ok: true, value: { botId, memory } };
      }
      if (method === 'memoryConfirm') {
        const botId = requireBotId(payload);
        assertMemoryWritable(core, botId);
        const memoryId = requireMemoryId(payload);
        const memory = await core.confirmCandidate(botId, { memoryId });
        return { ok: true, value: { botId, memory } };
      }
      if (method === 'growth') {
        const botId = requireBotId(payload);
        core.botStatus(botId);
        const growth = await core.growth.read(botId);
        return { ok: true, value: publicGrowthOverview(botId, growth, core.config.growth) };
      }
      return { ok: false, error: { code: 'botcore-admin/unknown-method', message: `Unknown method: ${method}`, details: {} } };
    } catch (error) {
      return { ok: false, error: publicError(error) };
    }
  };
}

/** Register the route on the host Connection Fetch registry. Returns its disposer. */
export function registerBotAdminRpc(ctx, handler, { authority } = {}) {
  const policy = resolveRpcAuthority(authority);
  const registry = resolveFetchRegistry(ctx);
  if (typeof registry?.register !== 'function') throw new TypeError('DSH Host Connection Fetch registry is required');
  return registry.register({
    path: BOT_ADMIN_RPC_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      // DSH applies browser authentication and Host/Origin trust before dispatch.
      if (policy === 'loopback' && !isLoopbackRequest(request)) return new Response('forbidden', { status: 403 });
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
      const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') return new Response('content type must be application/json', { status: 415 });
      let message;
      try { message = await request.json(); } catch { return new Response('body is not JSON', { status: 400 }); }
      const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request';
      const call = message?.payload;
      if (!isRecord(message) || message.type !== 'client-request' || typeof message.rpcId !== 'string'
        || message.method !== BOT_ADMIN_RPC_METHOD || !isRecord(call) || typeof call.method !== 'string'
        || !Object.hasOwn(call, 'payload')) {
        return reply(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'Invalid Bot admin request.', details: {} } });
      }
      try { return reply(rpcId, await handler(call.method, call.payload, request.signal)); }
      catch { return new Response('Bot admin handler failed', { status: 500 }); }
    },
  });
}

/** Install the routed Bot admin RPC. Returns the registry disposer. */
export function installBotAdminRpc(ctx, core, { authority, logger } = {}) {
  if (typeof core?.listBotStatuses !== 'function') throw new TypeError('A running BotCore instance is required');
  const handler = createBotAdminHandler(core, { logger });
  return registerBotAdminRpc(ctx, handler, { authority });
}

export { BotLifecycleError };
