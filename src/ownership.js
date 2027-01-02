import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';

const DIR_NAME = '.botcore-owners';
const RECORD_PATTERN = /^owner-(\d{20})\.json$/;
const RELEASED_PATTERN = /^owner-(\d{20})\.released$/;

export class BotCoreOwnershipError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'BotCoreOwnershipError';
    this.code = code;
  }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function listRecords(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter((name) => RECORD_PATTERN.test(name) || RELEASED_PATTERN.test(name)).map((name) => {
    const match = RECORD_PATTERN.exec(name) ?? RELEASED_PATTERN.exec(name);
    return {
      name,
      generation: Number(match[1]),
      released: RELEASED_PATTERN.test(name),
    };
  });
}

function readRecords(directory) {
  const records = listRecords(directory);
  const released = new Set(records.filter((entry) => entry.released).map((entry) => entry.generation));
  return records.filter((entry) => !entry.released).map((entry) => {
    let record;
    try {
      record = JSON.parse(readFileSync(join(directory, entry.name), 'utf8'));
    } catch {
      // A torn or unreadable record is never treated as stale: deny is safer.
      record = null;
    }
    return { ...entry, released: released.has(entry.generation), record };
  }).sort((left, right) => left.generation - right.generation);
}

/** Read-only diagnostic view. Unreadable records count as live owners. */
export function ownershipStatus(root) {
  const directory = join(resolve(root), DIR_NAME);
  const records = readRecords(directory);
  const highest = records.reduce((max, entry) => Math.max(max, entry.generation), 0);
  // Generations are monotonic. Once a newer generation exists, even if that
  // newer owner has released, an older unreleased record is historical and
  // must not become "active" again (its recycled PID can otherwise block
  // forever after a crash on an older process).
  const latest = records.find((entry) => entry.generation === highest);
  const active = latest && !latest.released ? latest : null;
  return {
    active: active ? { generation: active.generation, ownerId: active.record?.ownerId ?? null, pid: active.record?.pid ?? null, hostname: active.record?.hostname ?? null } : null,
    highest,
  };
}

export class OwnershipLease {
  #released = false;
  #marker;

  constructor(root, directory, record) {
    this.root = root;
    this.ownerId = record.ownerId;
    this.generation = record.generation;
    this.pid = record.pid;
    this.hostname = record.hostname;
    this.#marker = join(directory, `owner-${String(record.generation).padStart(20, '0')}.released`);
    this.directory = directory;
    Object.freeze(this);
  }

  get released() {
    return this.#released;
  }

  assertValid() {
    if (this.#released) {
      throw new BotCoreOwnershipError('This BotCore ownership lease has been released', 'BOTCORE_LEASE_RELEASED');
    }
    const status = ownershipStatus(this.root);
    if (status.highest !== this.generation || status.active?.generation !== this.generation || status.active?.ownerId !== this.ownerId) {
      throw new BotCoreOwnershipError('This BotCore no longer owns its data root', 'BOTCORE_OWNERSHIP_STALE');
    }
  }

  release() {
    if (this.#released) return;
    try {
      const fd = openSync(this.#marker, 'wx', 0o600);
      closeSync(fd);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    this.#released = true;
  }
}

/**
 * Exclusive data-root ownership. A contender never overwrites a live owner's
 * record. Each acquisition gets a higher generation; release is an immutable
 * marker (a later owner can never be revoked by an older owner's release).
 */
export function acquireOwnership(root, { clock = () => new Date(), host = hostname(), pid = process.pid } = {}) {
  const canonicalRoot = resolve(root);
  mkdirSync(canonicalRoot, { recursive: true });
  const directory = join(canonicalRoot, DIR_NAME);
  mkdirSync(directory, { recursive: true });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const records = readRecords(directory);
    const highest = records.reduce((max, entry) => Math.max(max, entry.generation), 0);
    const latest = records.find((entry) => entry.generation === highest);
    const active = latest && !latest.released ? latest : null;
    if (active) {
      const owner = active.record;
      const stale = owner && owner.hostname === host && owner.pid !== pid && !processAlive(owner.pid);
      if (!stale) {
        throw new BotCoreOwnershipError(
          `BotCore data root is already owned by another live generation (pid ${owner?.pid ?? 'unknown'})`,
          'BOTCORE_OWNERSHIP_CONFLICT',
        );
      }
    }
    const generation = highest + 1;
    const record = {
      schema: 1,
      generation,
      ownerId: randomUUID(),
      pid,
      hostname: host,
      acquiredAt: new Date(clock()).toISOString(),
    };
    const target = join(directory, `owner-${String(generation).padStart(20, '0')}.json`);
    try {
      const fd = openSync(target, 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`, null, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      // Remove our torn file only if it did not become a valid published record.
      try {
        const existing = JSON.parse(readFileSync(target, 'utf8'));
        if (existing?.ownerId !== record.ownerId) throw error;
      } catch (readError) {
        if (readError === error) throw error;
        try { unlinkSync(target); } catch { /* a racing reader may already see it */ }
      }
      throw error;
    }
    return new OwnershipLease(canonicalRoot, directory, record);
  }
  throw new BotCoreOwnershipError('Could not acquire BotCore data-root ownership after concurrent attempts', 'BOTCORE_OWNERSHIP_CONFLICT');
}
