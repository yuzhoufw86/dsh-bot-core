import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { acquireOwnership, BotCoreOwnershipError } from './ownership.js';

export const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MEMORY_KINDS = Object.freeze(['fact', 'preference', 'commitment', 'experience']);
export const MEMORY_STATUSES = Object.freeze(['active', 'candidate', 'superseded', 'forgotten']);
const SCHEMA_VERSION = 1;
const MAX_STATE_BYTES = 4 * 1024 * 1024;

export function assertBotId(botId) {
  if (typeof botId !== 'string' || !BOT_ID_PATTERN.test(botId)) {
    throw new Error('botId must be 1-64 ASCII letters, digits, dot, underscore or hyphen');
  }
  return botId;
}

function emptyState(botId) {
  return {
    schema: SCHEMA_VERSION,
    botId,
    revision: 0,
    updatedAt: null,
    memories: [],
  };
}

function validateState(value, botId) {
  if (!value || typeof value !== 'object' || value.schema !== SCHEMA_VERSION
      || value.botId !== botId || !Array.isArray(value.memories)
      || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new Error(`Invalid private memory file for Bot ${botId}`);
  }
  return value;
}

function clone(value) {
  return structuredClone(value);
}

/**
 * One JSON file per Bot, addressed by a hash of the logical id. The file is not
 * the native DSH conversation log; it only contains scoped, derived memory.
 */
export class MemoryStore {
  #queues = new Map();
  #lease = null;
  #guard = null;

  constructor({ root, clock = () => new Date(), idFactory = () => `mem_${randomUUID()}` }) {
    if (typeof root !== 'string' || root.trim() === '') throw new Error('MemoryStore root is required');
    this.root = root;
    this.clock = clock;
    this.idFactory = idFactory;
  }

  pathFor(botId) {
    assertBotId(botId);
    const key = createHash('sha256').update(botId, 'utf8').digest('hex');
    return join(this.root, `${key}.json`);
  }

  async read(botId) {
    const target = this.pathFor(botId);
    try {
      const raw = await readFile(target, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) throw new Error('Private memory file exceeds 4 MiB limit');
      return validateState(JSON.parse(raw), botId);
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState(botId);
      throw error;
    }
  }

  /** Synchronous read for synchronous DSH prompt assembly. Never writes. */
  readSync(botId) {
    const target = this.pathFor(botId);
    try {
      const raw = readFileSync(target, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) throw new Error('Private memory file exceeds 4 MiB limit');
      return validateState(JSON.parse(raw), botId);
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState(botId);
      throw error;
    }
  }

  async #write(botId, state) {
    this.#activeGuard();
    const guard = this.#guard;
    guard?.({ phase: 'prepare', botId });
    const target = this.pathFor(botId);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    mkdirSync(this.root, { recursive: true });
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // This check and the atomic rename are synchronous: no timer, disposal,
      // or competing callback can release the lease or change generations
      // between validation and publication of this mutation.
      guard?.({ phase: 'commit', botId });
      this.#activeGuard();
      renameSync(temporary, target);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* already renamed or removed */ }
      throw error;
    }
  }

  #ensureLease() {
    if (!this.#lease) {
      this.#lease = acquireOwnership(this.root, { clock: this.clock });
      this.#guard = null;
    }
    return this.#lease;
  }

  #activeGuard() {
    const lease = this.#ensureLease();
    lease.assertValid();
    return this.#guard;
  }

  /** Internal ownership attachment used by BotCore. The first writer wins. */
  attachOwnership(lease, guard = null) {
    if (!lease || typeof lease.assertValid !== 'function' || resolve(lease.root) !== resolve(this.root)) {
      throw new BotCoreOwnershipError('MemoryStore requires an ownership lease for this exact data root', 'BOTCORE_OWNERSHIP_MISMATCH');
    }
    if (this.#lease) {
      throw new BotCoreOwnershipError('MemoryStore already has an ownership lease', 'BOTCORE_OWNERSHIP_ATTACHED');
    }
    lease.assertValid();
    this.#lease = lease;
    this.#guard = guard;
  }

  releaseOwnership() {
    this.#lease?.release();
    this.#lease = null;
    this.#guard = null;
  }

  get ownershipGeneration() {
    const lease = this.#ensureLease();
    lease.assertValid();
    return lease.generation;
  }

  get ownershipOwnerId() {
    const lease = this.#ensureLease();
    lease.assertValid();
    return lease.ownerId;
  }

  /**
   * Serialize read-modify-write per Bot. `mutator` receives a draft and returns
   * { result, changed? }. A failed mutator or validation never writes a file.
   */
  async mutate(botId, mutator) {
    assertBotId(botId);
    const previous = this.#queues.get(botId) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this.#queues.set(botId, tail);
    await previous.catch(() => {});
    try {
      this.#activeGuard()?.({ phase: 'read', botId });
      const current = await this.read(botId);
      const draft = clone(current);
      const outcome = await mutator(draft);
      if (!outcome || outcome.changed === false) return clone(outcome?.result ?? null);
      const now = this.clock().toISOString();
      draft.revision = current.revision + 1;
      draft.updatedAt = now;
      validateState(draft, botId);
      if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > MAX_STATE_BYTES) {
        throw new Error('Private memory update would exceed 4 MiB limit');
      }
      await this.#write(botId, draft);
      return clone(outcome.result ?? null);
    } finally {
      release();
      if (this.#queues.get(botId) === tail) this.#queues.delete(botId);
    }
  }

  newId() {
    return this.idFactory();
  }
}
