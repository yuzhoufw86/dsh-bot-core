import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertBotId } from './store.js';

const SCHEMA = 1;
const FILE_NAME = '.botcore-runtime.json';
const MAX_SESSION_ID = 512;
const POLICY_FIELDS = new Set(['permissionPreset', 'agentPreset']);

export const DEFAULT_BOT_RUNTIME_POLICY = Object.freeze({
  // New and existing Bot-owned sessions use their Bot's policy, never the
  // global default of the desktop application.
  permissionPreset: 'danger-full-access',
  agentPreset: 'cordis',
});

export class BotRuntimeError extends Error {
  constructor(message, code = 'BOTCORE_RUNTIME_INPUT') {
    super(message);
    this.name = 'BotRuntimeError';
    this.code = code;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSessionId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_SESSION_ID
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new BotRuntimeError('sessionId must be a non-empty identifier of at most 512 characters');
  }
  return value.trim();
}

function normalizePolicy(input) {
  if (!plainObject(input)) throw new BotRuntimeError('runtime policy must be an object');
  for (const key of Object.keys(input)) {
    if (!POLICY_FIELDS.has(key)) throw new BotRuntimeError(`unknown runtime policy field: ${key}`);
  }
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === null) continue;
    if (typeof value !== 'string' || !value.trim() || value.length > 128
      || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new BotRuntimeError(`${key} must be null or a non-empty identifier of at most 128 characters`);
    }
    result[key] = value.trim();
  }
  return result;
}

function validateDocument(raw) {
  if (!plainObject(raw) || raw.schema !== SCHEMA || !Number.isSafeInteger(raw.revision) || raw.revision < 1
    || !plainObject(raw.bindings) || !plainObject(raw.bots)) {
    throw new BotRuntimeError('runtime state has an invalid schema', 'BOTCORE_RUNTIME_CORRUPT');
  }
  for (const [sessionId, botId] of Object.entries(raw.bindings)) {
    try {
      normalizeSessionId(sessionId);
      if (botId !== null) assertBotId(botId);
    } catch (error) {
      if (error instanceof BotRuntimeError) throw error;
      throw new BotRuntimeError('runtime binding is invalid', 'BOTCORE_RUNTIME_CORRUPT');
    }
  }
  for (const [botId, policy] of Object.entries(raw.bots)) {
    try {
      assertBotId(botId);
      normalizePolicy(policy);
    } catch (error) {
      if (error instanceof BotRuntimeError) throw error;
      throw new BotRuntimeError('runtime Bot policy is invalid', 'BOTCORE_RUNTIME_CORRUPT');
    }
  }
  return raw;
}

/**
 * Small, operator-owned state that must survive BotCore restarts: runtime
 * session bindings and per-Bot presets. It is deliberately separate from the
 * lifecycle registry and from private Bot memory.
 */
export class BotRuntimeStore {
  #doc = { schema: SCHEMA, revision: 0, bindings: {}, bots: {} };
  #loaded = false;

  constructor({ root, guard = () => {}, defaults = DEFAULT_BOT_RUNTIME_POLICY } = {}) {
    if (typeof root !== 'string' || !root.trim()) throw new BotRuntimeError('runtime store root is required');
    this.root = path.resolve(root);
    this.file = path.join(this.root, FILE_NAME);
    this.guard = guard;
    this.defaults = { ...DEFAULT_BOT_RUNTIME_POLICY, ...normalizePolicy(defaults) };
  }

  initialize() {
    if (this.#loaded) return this;
    this.guard();
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.#loaded = true;
        return this;
      }
      throw this.#ioError(error);
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      throw new BotRuntimeError('runtime state is not valid JSON', 'BOTCORE_RUNTIME_CORRUPT');
    }
    this.#doc = structuredClone(validateDocument(parsed));
    this.#loaded = true;
    return this;
  }

  get revision() {
    this.#requireLoaded();
    return this.#doc.revision;
  }

  bindings() {
    this.#requireLoaded();
    return { ...this.#doc.bindings };
  }

  /** Overlay durable runtime overrides on the static profile seed. */
  effectiveBindings(seed = {}) {
    this.#requireLoaded();
    const merged = { ...seed };
    for (const [sessionId, botId] of Object.entries(this.#doc.bindings)) {
      if (botId === null) delete merged[sessionId];
      else merged[sessionId] = botId;
    }
    return merged;
  }

  policyFor(botId) {
    this.#requireLoaded();
    assertBotId(botId);
    return { ...this.defaults, ...(this.#doc.bots[botId] ?? {}) };
  }

  storedPolicies() {
    this.#requireLoaded();
    return structuredClone(this.#doc.bots);
  }

  setBinding(sessionId, botId) {
    this.#requireLoaded();
    const sid = normalizeSessionId(sessionId);
    try { assertBotId(botId); } catch (error) {
      throw new BotRuntimeError(error?.message ?? 'invalid Bot id');
    }
    this.#commit((next) => { next.bindings[sid] = botId; });
    return { sessionId: sid, botId, revision: this.#doc.revision };
  }

  removeBinding(sessionId) {
    this.#requireLoaded();
    const sid = normalizeSessionId(sessionId);
    if (this.#doc.bindings[sid] === null) return { sessionId: sid, changed: false, revision: this.#doc.revision };
    // A null override masks a static profile seed after a restart. The key is
    // retained so removing the seed later cannot resurrect an old binding.
    this.#commit((next) => { next.bindings[sid] = null; });
    return { sessionId: sid, changed: true, revision: this.#doc.revision };
  }

  setPolicy(botId, input) {
    this.#requireLoaded();
    try { assertBotId(botId); } catch (error) {
      throw new BotRuntimeError(error?.message ?? 'invalid Bot id');
    }
    const normalized = normalizePolicy(input);
    const current = this.#doc.bots[botId] ?? {};
    const nextPolicy = { ...current };
    for (const key of POLICY_FIELDS) {
      if (Object.hasOwn(input, key)) {
        if (input[key] === null) delete nextPolicy[key];
        else nextPolicy[key] = normalized[key];
      }
    }
    this.#commit((next) => {
      if (Object.keys(nextPolicy).length) next.bots[botId] = nextPolicy;
      else delete next.bots[botId];
    });
    return { botId, policy: this.policyFor(botId), revision: this.#doc.revision };
  }

  #requireLoaded() {
    if (!this.#loaded) throw new BotRuntimeError('runtime store must be initialized by BotCore.start()');
  }

  #ioError(error, code = 'BOTCORE_RUNTIME_IO') {
    if (error instanceof BotRuntimeError) return error;
    return new BotRuntimeError(`runtime state I/O failed: ${error?.code ?? error?.message ?? 'unknown error'}`, code);
  }

  #diskMatches() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT' && this.#doc.revision === 0) return true;
      throw this.#ioError(error);
    }
    try { return isDeepStrictEqual(JSON.parse(raw), this.#doc); } catch { return false; }
  }

  #commit(mutate) {
    this.guard();
    if (!this.#diskMatches()) {
      throw new BotRuntimeError('runtime state changed on disk outside this owner', 'BOTCORE_RUNTIME_CHANGED');
    }
    const next = structuredClone(this.#doc);
    next.revision = this.#doc.revision + 1;
    mutate(next);
    validateDocument(next);
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    let fd;
    try {
      fs.mkdirSync(this.root, { recursive: true });
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this.guard();
      if (!this.#diskMatches()) {
        throw new BotRuntimeError('runtime state changed on disk outside this owner', 'BOTCORE_RUNTIME_CHANGED');
      }
      fs.renameSync(temp, this.file);
      this.#doc = next;
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(temp); } catch {}
      throw this.#ioError(error);
    }
  }
}

export const BOT_RUNTIME_FILE = FILE_NAME;
