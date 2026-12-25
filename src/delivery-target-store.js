import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertBotId } from './store.js';
import { isDshImTargetId } from './dsh-im-targets.js';

const SCHEMA = 1;
const FILE_NAME = '.botcore-delivery-targets.json';

/**
 * Operator-owned delivery pins, separate from Bot lifecycle and private Bot
 * memory. dsh-im has no primary/default target, so the absence of a pin is a
 * valid state and must never trigger a heuristic lookup or an outbound send.
 */
export class BotDeliveryTargetError extends Error {
  constructor(message, code = 'BOTCORE_DELIVERY_TARGET_INPUT') {
    super(message);
    this.name = 'BotDeliveryTargetError';
    this.code = code;
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function botIdOf(value) {
  try { return assertBotId(value); } catch (error) {
    throw new BotDeliveryTargetError(error?.message ?? 'invalid Bot id');
  }
}

function targetIdOf(value) {
  if (!isDshImTargetId(value)) {
    throw new BotDeliveryTargetError('targetId must be an existing dsh-im saved target identifier of at most 128 safe characters');
  }
  return value;
}

function validateDocument(raw) {
  if (!plainObject(raw) || raw.schema !== SCHEMA || !Number.isSafeInteger(raw.revision) || raw.revision < 1
    || !plainObject(raw.targets)) {
    throw new BotDeliveryTargetError('delivery target state has an invalid schema', 'BOTCORE_DELIVERY_TARGET_CORRUPT');
  }
  for (const [botId, targetId] of Object.entries(raw.targets)) {
    try {
      botIdOf(botId);
      targetIdOf(targetId);
    } catch (error) {
      if (error instanceof BotDeliveryTargetError) {
        throw new BotDeliveryTargetError('delivery target state contains an invalid pin', 'BOTCORE_DELIVERY_TARGET_CORRUPT');
      }
      throw error;
    }
  }
  return raw;
}

export class BotDeliveryTargetStore {
  #doc = { schema: SCHEMA, revision: 0, targets: {} };
  #loaded = false;

  constructor({ root, guard = () => {} } = {}) {
    if (typeof root !== 'string' || !root.trim()) throw new BotDeliveryTargetError('delivery target store root is required');
    this.root = path.resolve(root);
    this.file = path.join(this.root, FILE_NAME);
    this.guard = guard;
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
      throw new BotDeliveryTargetError('delivery target state is not valid JSON', 'BOTCORE_DELIVERY_TARGET_CORRUPT');
    }
    this.#doc = structuredClone(validateDocument(parsed));
    this.#loaded = true;
    return this;
  }

  get revision() {
    this.#requireLoaded();
    return this.#doc.revision;
  }

  /** Returns null unless an operator explicitly pinned this Bot's target. */
  getTargetId(botId) {
    this.#requireLoaded();
    const id = botIdOf(botId);
    return this.#doc.targets[id] ?? null;
  }

  listTargets() {
    this.#requireLoaded();
    return { ...this.#doc.targets };
  }

  setTargetId(botId, targetId) {
    this.#requireLoaded();
    const id = botIdOf(botId);
    const target = targetIdOf(targetId);
    if (this.#doc.targets[id] === target) {
      return { botId: id, targetId: target, changed: false, revision: this.#doc.revision };
    }
    this.#commit((next) => { next.targets[id] = target; });
    return { botId: id, targetId: target, changed: true, revision: this.#doc.revision };
  }

  clearTargetId(botId) {
    this.#requireLoaded();
    const id = botIdOf(botId);
    if (!Object.hasOwn(this.#doc.targets, id)) {
      return { botId: id, targetId: null, changed: false, revision: this.#doc.revision };
    }
    this.#commit((next) => { delete next.targets[id]; });
    return { botId: id, targetId: null, changed: true, revision: this.#doc.revision };
  }

  #requireLoaded() {
    if (!this.#loaded) throw new BotDeliveryTargetError('delivery target store must be initialized by BotCore.start()');
  }

  #ioError(error, code = 'BOTCORE_DELIVERY_TARGET_IO') {
    if (error instanceof BotDeliveryTargetError) return error;
    return new BotDeliveryTargetError(`delivery target state I/O failed: ${error?.code ?? error?.message ?? 'unknown error'}`, code);
  }

  #diskMatches() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' && this.#doc.revision === 0) return true;
      throw this.#ioError(error);
    }
    try { return isDeepStrictEqual(JSON.parse(raw), this.#doc); } catch { return false; }
  }

  #commit(mutate) {
    this.guard();
    if (!this.#diskMatches()) {
      throw new BotDeliveryTargetError('delivery target state changed on disk outside this owner', 'BOTCORE_DELIVERY_TARGET_CHANGED');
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
        throw new BotDeliveryTargetError('delivery target state changed on disk outside this owner', 'BOTCORE_DELIVERY_TARGET_CHANGED');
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

export const BOT_DELIVERY_TARGET_FILE = FILE_NAME;
export default BotDeliveryTargetStore;
