import { randomUUID } from 'node:crypto';

/** Marks records owned by this shared-memory bridge. Never reuse a general Hindsight bank. */
export const SHARED_MEMORY_TAG = 'dsh-bot-core:shared';
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RECALL_TOKENS = 1200;
const MAX_SHARED_TEXT = 4000;
const BANK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECALL_BUDGETS = ['low', 'mid', 'high'];

function integerInRange(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function nonemptyString(value, field, maxChars) {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const text = value.replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error(`${field} must not be empty`);
  if (text.length > maxChars) throw new Error(`${field} must be at most ${maxChars} characters`);
  return text;
}

function cleanBaseUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('hindsight.baseUrl must be a valid HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('hindsight.baseUrl must use http or https');
  if (url.username || url.password) throw new Error('hindsight.baseUrl must not contain credentials');
  if (url.search || url.hash) throw new Error('hindsight.baseUrl must not contain a query string or fragment');
  return url.toString().replace(/\/+$/, '');
}

/**
 * Resolve the optional bridge config. It stays off unless explicitly enabled;
 * a configured HINDSIGHT_API_URL alone must not change existing Bot behaviour.
 */
export function resolveHindsightConfig(raw, { env = process.env, knownBotIds = [] } = {}) {
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('hindsight must be an object');
  }
  const input = raw ?? {};
  const enabled = input.enabled === true;
  const namespace = typeof input.namespace === 'string' && input.namespace.trim() ? input.namespace.trim() : 'dsh-bots';
  if (namespace.length > 96 || !BANK_ID_PATTERN.test(`${namespace}-shared`)) {
    throw new Error('hindsight.namespace must be 1-96 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
  }
  const sharedBank = `${namespace}-shared`;
  if (!BANK_ID_PATTERN.test(sharedBank)) throw new Error('Invalid derived Hindsight bank id');

  const envName = input.apiKeyEnv === undefined ? 'HINDSIGHT_API_KEY' : nonemptyString(input.apiKeyEnv, 'hindsight.apiKeyEnv', 100);
  if (!KEY_ENV_PATTERN.test(envName)) throw new Error('hindsight.apiKeyEnv must be an environment variable name');
  const apiKeyValue = input.apiKey !== undefined ? input.apiKey : env?.[envName];
  if (apiKeyValue !== undefined && apiKeyValue !== null && typeof apiKeyValue !== 'string') {
    throw new Error('hindsight API key must be a string');
  }
  const apiKey = typeof apiKeyValue === 'string' && apiKeyValue.trim() ? apiKeyValue.trim() : null;
  // `resolveConfig` stores the normalized map on the resolved object. The
  // client resolves again in its constructor, so keep that map in scoped
  // mode. An already-resolved legacy object has `scopedCredentials: false`
  // and an empty `botApiKeys`; it must stay legacy.
  const rawBotKeys = input.apiKeys !== undefined
    ? input.apiKeys
    : input.scopedCredentials !== false ? input.botApiKeys : undefined;
  const rawProvided = input.apiKeys !== undefined || rawBotKeys !== undefined;
  const scopedCredentials = input.scopedCredentials === true || rawProvided;
  const known = new Set(knownBotIds);
  const botApiKeys = Object.create(null);
  if (rawBotKeys !== undefined) {
    if (!rawBotKeys || typeof rawBotKeys !== 'object' || Array.isArray(rawBotKeys)) {
      throw new Error('hindsight.apiKeys must map configured Bot ids to non-empty credential strings');
    }
    for (const [botId, rawKey] of Object.entries(rawBotKeys)) {
      if (!known.size && typeof botId !== 'string') throw new Error('Invalid hindsight.apiKeys Bot id');
      if (known.size && !known.has(botId)) throw new Error(`hindsight.apiKeys contains unknown Bot: ${botId}`);
      if (typeof rawKey !== 'string' || !rawKey.trim()) {
        throw new Error(`hindsight.apiKeys.${botId} must be a non-empty credential string`);
      }
      botApiKeys[botId] = rawKey.trim();
    }
  }

  if (input.allowedWriters !== undefined && !Array.isArray(input.allowedWriters)) {
    throw new Error('hindsight.allowedWriters must be an array of configured Bot ids');
  }
  const allowedWriters = [...new Set((input.allowedWriters ?? []).map((writer) => {
    if (typeof writer !== 'string' || !writer) throw new Error('hindsight.allowedWriters entries must be non-empty Bot ids');
    if (known.size && !known.has(writer)) throw new Error(`hindsight.allowedWriters contains unknown Bot: ${writer}`);
    return writer;
  }))];

  const budget = input.recallBudget ?? 'low';
  if (!RECALL_BUDGETS.includes(budget)) throw new Error(`hindsight.recallBudget must be one of ${RECALL_BUDGETS.join(', ')}`);

  return {
    enabled,
    baseUrl: cleanBaseUrl(input.baseUrl ?? env?.HINDSIGHT_API_URL ?? 'http://127.0.0.1:8888'),
    namespace,
    sharedBank,
    apiKey,
    botApiKeys,
    scopedCredentials,
    allowedWriters,
    timeoutMs: integerInRange(input.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 120000),
    defaultRecallTokens: integerInRange(input.defaultRecallTokens, DEFAULT_RECALL_TOKENS, 64, 8000),
    recallBudget: budget,
    maxWriteChars: integerInRange(input.maxWriteChars, MAX_SHARED_TEXT, 100, 20000),
  };
}

export class HindsightError extends Error {
  constructor(message, { status = null, detail = null, cause } = {}) {
    super(message, { cause });
    this.name = 'HindsightError';
    if (status !== null) this.status = status;
    if (detail !== null) this.detail = detail;
  }
}

function cleanMetadata(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('metadata must be an object');
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error(`Invalid metadata key: ${key}`);
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'object') throw new Error(`metadata.${key} must be a string, number or boolean`);
    result[key] = String(raw).slice(0, 500);
  }
  return result;
}

function errorDetail(data, text) {
  const candidate = data && typeof data === 'object' ? (data.detail ?? data.error ?? data.message) : null;
  const rendered = typeof candidate === 'string' ? candidate : candidate === null ? text : JSON.stringify(candidate);
  return String(rendered ?? '').trim().slice(0, 500) || 'request failed';
}

/**
 * Hindsight is a shared-only transport below BotCore. Private BotCore files are
 * intentionally never copied here. The configured namespace uniquely owns its
 * derived shared bank; this client configures that bank for verbatim memory.
 */
export class HindsightClient {
  constructor(rawConfig, { fetchImpl, env = process.env, clock = () => new Date() } = {}) {
    this.config = resolveHindsightConfig(rawConfig, { env });
    if (!this.config.enabled) throw new Error('hindsight must be enabled to construct the shared-memory client');
    const implementation = fetchImpl ?? globalThis.fetch;
    if (typeof implementation !== 'function') throw new Error('A fetch implementation is required for Hindsight');
    this.fetchImpl = implementation;
    this.clock = clock;
    this.ready = null;
    this.authorize = null;
  }

  /** The host may install a synchronous capability check; it is rechecked before every request. */
  setAuthorizer(authorize) {
    if (authorize !== null && typeof authorize !== 'function') throw new Error('Hindsight authorizer must be a function or null');
    this.authorize = authorize;
    return this;
  }

  #credentialFor(botId) {
    if (this.config.scopedCredentials) {
      if (typeof botId !== 'string' || !Object.hasOwn(this.config.botApiKeys, botId)) {
        throw new HindsightError('No Bot-scoped Hindsight credential is configured for this Bot; ambient credentials are never used as a fallback');
      }
      if (this.authorize) this.authorize(botId);
      return { cacheKey: `bot:${botId}`, apiKey: this.config.botApiKeys[botId] };
    }
    if (this.authorize) {
      if (typeof botId !== 'string' || !botId) this.authorize(undefined);
      else this.authorize(botId);
    }
    return { cacheKey: 'legacy', apiKey: this.config.apiKey };
  }

  get bankId() {
    return this.config.sharedBank;
  }

  bankPath(suffix = '') {
    return `/v1/default/banks/${encodeURIComponent(this.bankId)}${suffix}`;
  }

  async request(path, { method = 'GET', body, botId } = {}) {
    // Resolve (and, when installed, re-authorize) at dispatch time. A cached
    // bank setup never turns a revoked turn into an ambient-credential call.
    const credential = this.#credentialFor(botId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response;
    let textBody;
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(credential.apiKey ? { authorization: `Bearer ${credential.apiKey}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      textBody = await response.text();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new HindsightError(`Hindsight request timed out after ${this.config.timeoutMs}ms`, { cause: error });
      }
      throw new HindsightError('Hindsight request failed before a response was received', { cause: error });
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    if (textBody) {
      try {
        data = JSON.parse(textBody);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const detail = errorDetail(data, textBody);
      throw new HindsightError(`Hindsight HTTP ${response.status}: ${detail}`, { status: response.status, detail });
    }
    if (textBody && data === null) throw new HindsightError('Hindsight returned a non-JSON response', { status: response.status });
    return data;
  }

  /** PUT creates/updates only the bank derived from this bridge's namespace. */
  async ensureBank(botId) {
    const credential = this.#credentialFor(botId);
    if (!this.ready) this.ready = new Map();
    if (!this.ready.has(credential.cacheKey)) {
      const pending = this.request(this.bankPath(), {
        method: 'PUT',
        body: { retain_extraction_mode: 'verbatim', enable_observations: false },
        botId,
      }).catch((error) => {
        if (this.ready.get(credential.cacheKey) === pending) this.ready.delete(credential.cacheKey);
        if (this.ready.size === 0) this.ready = null;
        throw error;
      });
      this.ready.set(credential.cacheKey, pending);
    }
    return this.ready.get(credential.cacheKey);
  }

  #assertWriter(botId) {
    if (typeof botId !== 'string' || !this.config.allowedWriters.includes(botId)) {
      throw new Error('This Bot is not in hindsight.allowedWriters; shared-memory writes were denied before any network call');
    }
  }

  async rememberShared({ botId, text, context, metadata, documentId } = {}) {
    this.#assertWriter(botId);
    this.#credentialFor(botId);
    const content = nonemptyString(text, 'text', this.config.maxWriteChars);
    const suppliedContext = context === undefined || context === null || context === ''
      ? null
      : nonemptyString(context, 'context', 500);
    const suppliedId = documentId === undefined ? null : nonemptyString(documentId, 'documentId', 128);
    if (suppliedId !== null && !DOCUMENT_ID_PATTERN.test(suppliedId)) {
      throw new Error('documentId must contain only letters, digits, dots, underscores, colons or hyphens');
    }
    const id = suppliedId ?? `shared-${randomUUID()}`;
    const extra = cleanMetadata(metadata);
    const recordMetadata = {
      ...extra,
      author_bot: botId,
      visibility: 'shared',
      schema: 'dsh-bot-core/shared/v1',
    };
    await this.ensureBank(botId);
    const response = await this.request(this.bankPath('/memories'), {
      method: 'POST',
      botId,
      body: {
        items: [{
          content,
          context: suppliedContext ?? `Explicitly shared with all Bots by ${botId} through DSH Bot Core`,
          timestamp: this.clock().toISOString(),
          document_id: id,
          tags: [SHARED_MEMORY_TAG],
          metadata: recordMetadata,
        }],
        async: false,
      },
    });
    if (!response || response.success !== true) throw new HindsightError('Hindsight did not confirm that the shared memory was retained');
    return {
      bankId: this.bankId,
      documentId: id,
      itemsCount: Number.isFinite(Number(response.items_count)) ? Number(response.items_count) : 1,
      success: true,
    };
  }

  async recallShared({ botId, query, maxTokens, budget } = {}) {
    this.#credentialFor(botId);
    const normalizedQuery = nonemptyString(query, 'query', 2000);
    const tokenLimit = integerInRange(maxTokens, this.config.defaultRecallTokens, 64, 8000);
    const selectedBudget = budget ?? this.config.recallBudget;
    if (!RECALL_BUDGETS.includes(selectedBudget)) throw new Error(`budget must be one of ${RECALL_BUDGETS.join(', ')}`);
    await this.ensureBank(botId);
    const response = await this.request(this.bankPath('/memories/recall'), {
      method: 'POST',
      botId,
      body: {
        query: normalizedQuery,
        max_tokens: tokenLimit,
        budget: selectedBudget,
        tags: [SHARED_MEMORY_TAG],
        tags_match: 'exact',
        include: { entities: { max_tokens: 0 } },
      },
    });
    if (!response || !Array.isArray(response.results)) throw new HindsightError('Hindsight recall returned no results array');
    const memories = response.results
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item, index) => ({
        id: String(item.id ?? item.document_id ?? `${this.bankId}-${index}`),
        ...(item.document_id ? { documentId: String(item.document_id) } : {}),
        text: item.text,
        type: typeof item.type === 'string' ? item.type : 'unknown',
        ...(typeof item.context === 'string' ? { context: item.context } : {}),
        ...(item.mentioned_at ? { mentionedAt: String(item.mentioned_at) } : {}),
        ...(item.metadata && typeof item.metadata === 'object' ? { metadata: item.metadata } : {}),
        ...(Array.isArray(item.tags) ? { tags: item.tags.map(String) } : {}),
      }));
    return { bankId: this.bankId, count: memories.length, memories };
  }

  async forgetShared({ botId, documentId } = {}) {
    this.#assertWriter(botId);
    this.#credentialFor(botId);
    const id = nonemptyString(documentId, 'documentId', 128);
    if (!DOCUMENT_ID_PATTERN.test(id)) throw new Error('Invalid shared-memory document id');
    await this.ensureBank(botId);
    const response = await this.request(this.bankPath(`/documents/${encodeURIComponent(id)}`), { method: 'DELETE', botId });
    return { bankId: this.bankId, documentId: id, deleted: true, response };
  }
}
