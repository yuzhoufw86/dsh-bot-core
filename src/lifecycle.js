import {
  mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, renameSync, unlinkSync, readFileSync, lstatSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertBotId } from './store.js';

const REGISTRY_SCHEMA = 1;
const REGISTRY_DIR = '.botcore-lifecycle';
const REGISTRY_FILE = 'registry.json';
const RECORD_KEYS = [
  'id', 'kind', 'imBotId', 'displayName', 'charter', 'state', 'origin',
  'createdAt', 'updatedAt', 'pausedAt', 'pauseReason', 'archivedAt', 'archiveReason', 'workspace',
];
const LEGACY_RECORD_KEYS = RECORD_KEYS.filter((key) => key !== 'workspace');
export const MAX_WORKSPACE_CHARS = 512;

export const BOT_LIFECYCLE_STATES = Object.freeze(['served', 'configured', 'paused', 'archived']);

export class BotLifecycleError extends Error {
  constructor(message, code = 'BOTCORE_LIFECYCLE') {
    super(message);
    this.name = 'BotLifecycleError';
    this.code = code;
  }
}

function invalid(message) {
  return new BotLifecycleError(`Bot lifecycle registry is invalid: ${message}`, 'BOTCORE_REGISTRY_INVALID');
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function text(value, field, maxChars, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new BotLifecycleError(`${field} must be a string`, 'BOTCORE_LIFECYCLE_INPUT');
  const normalized = value.replace(/\r\n/g, '\n').trim();
  if (!normalized && !allowEmpty) throw new BotLifecycleError(`${field} must not be empty`, 'BOTCORE_LIFECYCLE_INPUT');
  if (normalized.length > maxChars) throw new BotLifecycleError(`${field} must be at most ${maxChars} characters`, 'BOTCORE_LIFECYCLE_INPUT');
  return normalized;
}

function optionalReason(reason, field) {
  if (reason === undefined || reason === null) return null;
  return text(reason, field, 240);
}

function sameConfigRecord(record, seed) {
  return record.imBotId === seed.imBotId
    && record.displayName === seed.displayName
    && record.charter === seed.charter;
}

/**
 * Bot workspaces live beside the shared data root. A DSH_HOME shaped like
 * `<home>/storages/dsh-bot-core` therefore places Bot workspaces under
 * `<home>/bots`; an ad-hoc/temp store root uses `<root>/workspaces` so tests
 * and embedded hosts never write outside their own directory.
 */
export function defaultBotsRoot(storeRoot) {
  const resolved = resolve(storeRoot);
  const parent = dirname(resolved);
  // `<home>/storages/<plugin-root>` → `<home>/bots` (sibling of `storages`),
  // never inside it and never inside the shared workspace.
  if (basename(parent).toLowerCase() === 'storages') return join(dirname(parent), 'bots');
  return join(resolved, 'workspaces');
}

export function defaultWorkspaceFor(botsRoot, botId) {
  assertBotId(botId);
  return resolve(botsRoot, botId);
}

export function normalizeWorkspacePath(value, field = 'workspace') {
  if (typeof value !== 'string') throw new BotLifecycleError(`${field} must be a string`, 'BOTCORE_LIFECYCLE_INPUT');
  const trimmed = value.trim();
  if (!trimmed) throw new BotLifecycleError(`${field} must not be empty`, 'BOTCORE_LIFECYCLE_INPUT');
  if (trimmed.length > MAX_WORKSPACE_CHARS) {
    throw new BotLifecycleError(`${field} must be at most ${MAX_WORKSPACE_CHARS} characters`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new BotLifecycleError(`${field} must not contain control characters`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  // On Windows a leading "/" is drive-relative and "C:foo" is drive-relative
  // too; a workspace must name one unambiguous directory (drive letter or UNC).
  if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) {
    throw new BotLifecycleError(`${field} must be an absolute path with a drive letter or UNC prefix`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  if (!isAbsolute(trimmed)) {
    throw new BotLifecycleError(`${field} must be an absolute path`, 'BOTCORE_LIFECYCLE_INPUT');
  }
  return resolve(trimmed);
}

function workspaceKey(value) {
  const resolved = resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function workspacesOverlap(left, right) {
  const a = workspaceKey(left);
  const b = workspaceKey(right);
  if (a === b) return true;
  const prefix = (value) => (value.endsWith(sep) ? value : `${value}${sep}`);
  return a.startsWith(prefix(b)) || b.startsWith(prefix(a));
}

function validateWorkspace(value, id) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_WORKSPACE_CHARS) {
    throw invalid(`invalid workspace for ${id}`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value) || !isAbsolute(value) || resolve(value) !== value) {
    throw invalid(`invalid workspace for ${id}`);
  }
  if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(value)) {
    throw invalid(`invalid workspace for ${id}`);
  }
}

function validateRecord(record, { legacy = false } = {}) {
  if (!isPlainObject(record)) throw invalid('a Bot record must be an object');
  const keys = Object.keys(record);
  // Registry files written before per-Bot workspaces existed have no
  // `workspace` key. Only `#read({ legacy: true })` during initialize may
  // accept that shape; initialize migrates it before anything is published.
  const expected = legacy && !Object.hasOwn(record, 'workspace') ? LEGACY_RECORD_KEYS : RECORD_KEYS;
  if (keys.length !== expected.length || expected.some((key) => !Object.hasOwn(record, key))) {
    throw invalid('a Bot record has missing or unknown fields');
  }
  assertBotId(record.id);
  if (!['config', 'template'].includes(record.kind)) throw invalid(`unsupported Bot kind for ${record.id}`);
  if (typeof record.imBotId !== 'string' || !record.imBotId.trim() || record.imBotId.length > 128) throw invalid(`invalid imBotId for ${record.id}`);
  if (typeof record.displayName !== 'string' || !record.displayName.trim() || record.displayName.length > 80) throw invalid(`invalid displayName for ${record.id}`);
  if (typeof record.charter !== 'string' || record.charter.length > 4000) throw invalid(`invalid charter for ${record.id}`);
  if (!['active', 'paused', 'archived'].includes(record.state)) throw invalid(`invalid persisted state for ${record.id}`);
  if (!isPlainObject(record.origin) || record.origin.kind !== record.kind) throw invalid(`origin/kind mismatch for ${record.id}`);
  if (record.kind === 'config') {
    if (Object.keys(record.origin).length !== 1) throw invalid(`unexpected config origin for ${record.id}`);
  } else {
    if (Object.keys(record.origin).length !== 3 || typeof record.origin.sourceBotId !== 'string'
        || !Number.isSafeInteger(record.origin.templateRevision) || record.origin.templateRevision < 1) {
      throw invalid(`invalid template origin for ${record.id}`);
    }
    assertBotId(record.origin.sourceBotId);
  }
  for (const field of ['createdAt', 'updatedAt']) {
    if (typeof record[field] !== 'string' || !Number.isFinite(Date.parse(record[field]))) throw invalid(`invalid ${field} for ${record.id}`);
  }
  for (const field of ['pausedAt', 'archiveReason', 'pauseReason']) {
    if (record[field] !== null && (typeof record[field] !== 'string' || record[field].length > (field.endsWith('At') ? 64 : 240))) {
      throw invalid(`invalid ${field} for ${record.id}`);
    }
  }
  // archivedAt is also nullable. pauseReason and archiveReason tolerate null
  // so a config can be disabled/archived without inventing a human reason.
  if (record.archivedAt !== null && (typeof record.archivedAt !== 'string' || record.archivedAt.length > 64)) {
    throw invalid(`invalid archivedAt for ${record.id}`);
  }
  if (record.state === 'archived' && (!record.archivedAt || !record.archiveReason)) throw invalid(`archived record ${record.id} has no tombstone`);
  if (Object.hasOwn(record, 'workspace')) validateWorkspace(record.workspace, record.id);
}

function validateDocument(document, { legacy = false } = {}) {
  if (!isPlainObject(document) || Object.keys(document).sort().join(',') !== 'bots,revision,schema') throw invalid('unexpected document shape');
  if (document.schema !== REGISTRY_SCHEMA) throw invalid(`unsupported schema ${document.schema}`);
  if (!Number.isSafeInteger(document.revision) || document.revision < 1) throw invalid('revision must be a positive integer');
  if (!Array.isArray(document.bots)) throw invalid('bots must be an array');
  const ids = new Set();
  const imIds = new Set();
  for (let index = 0; index < document.bots.length; index += 1) {
    let record;
    try { record = document.bots[index]; validateRecord(record, { legacy }); } catch (error) {
      if (error instanceof BotLifecycleError) throw error;
      throw invalid(error?.message ?? 'invalid Bot record');
    }
    if (ids.has(record.id)) throw invalid(`duplicate Bot id ${record.id}`);
    if (imIds.has(record.imBotId)) throw invalid(`duplicate imBotId ${record.imBotId}`);
    ids.add(record.id);
    imIds.add(record.imBotId);
  }
}

/**
 * Host-owned identity registry for Bots. Its public lifecycle state is derived
 * from durable operator state plus the current host's served-Bot report.
 * It stores only explicit public Bot definitions and provenance; no private
 * memories, growth profiles, meeting transcripts, or delivery claims are copied.
 */
export class BotLifecycleRegistry {
  #initialized = false;
  #doc = null;
  #served = new Set();
  #hostReport = null;
  #seed = [];

  constructor({ root, bots, clock = () => new Date(), guard = () => {}, hooks = {}, botsRoot }) {
    if (!root) throw new Error('BotLifecycleRegistry requires a store root');
    this.root = resolve(root);
    this.bots = bots;
    this.clock = clock;
    this.guard = guard;
    this.hooks = hooks;
    this.botsRoot = botsRoot === undefined || botsRoot === null || botsRoot === ''
      ? defaultBotsRoot(this.root)
      : normalizeWorkspacePath(botsRoot, 'botsRoot');
    this.directory = join(this.root, REGISTRY_DIR);
    this.path = join(this.directory, REGISTRY_FILE);
    this.#seed = structuredClone(bots ?? []);
  }

  get initialized() { return this.#initialized; }
  get revision() { return this.#doc?.revision ?? 0; }
  get hostReport() { return this.#hostReport ? structuredClone(this.#hostReport) : null; }

  initialize() {
    this.guard();
    if (this.#initialized) return this;
    const current = this.#read({ legacy: true });
    const now = this.clock().toISOString();
    let next = current ? structuredClone(current) : { schema: REGISTRY_SCHEMA, revision: 1, bots: [] };
    let changed = !current;
    const usedWorkspaces = new Set();
    const claimWorkspace = (record, candidate, label) => {
      const key = workspaceKey(candidate);
      if (usedWorkspaces.has(key) || [...usedWorkspaces].some((other) => workspacesOverlap(other, key))) {
        throw new BotLifecycleError(
          `workspace ${label} overlaps the workspace of another Bot`, 'BOTCORE_WORKSPACE_CONFLICT',
        );
      }
      usedWorkspaces.add(key);
      return candidate;
    };
    // Configured Bots come first so their explicit workspaces are claimed
    // before legacy records receive their deterministic defaults.
    const seedIds = new Set(this.#seed.map((seed) => seed.id));
    for (const record of next.bots) {
      if (!seedIds.has(record.id)) continue;
      if (!Object.hasOwn(record, 'workspace')) {
        const seed = this.#seed.find((candidate) => candidate.id === record.id);
        const candidate = seed?.workspace === undefined
          ? defaultWorkspaceFor(this.botsRoot, record.id)
          : normalizeWorkspacePath(seed.workspace);
        record.workspace = claimWorkspace(record, candidate, record.id);
        record.updatedAt = now;
        changed = true;
      } else {
        claimWorkspace(record, record.workspace, record.id);
      }
    }
    for (const record of next.bots) {
      if (seedIds.has(record.id)) continue;
      if (!Object.hasOwn(record, 'workspace')) {
        record.workspace = claimWorkspace(record, defaultWorkspaceFor(this.botsRoot, record.id), record.id);
        record.updatedAt = now;
        changed = true;
      } else {
        claimWorkspace(record, record.workspace, record.id);
      }
    }
    for (const seed of this.#seed) {
      const id = assertBotId(seed.id);
      if (next.bots.some((record) => record.imBotId === seed.imBotId && record.id !== id)) {
        throw new BotLifecycleError(`imBotId ${seed.imBotId} is already owned by another Bot`, 'BOTCORE_IM_ID_CONFLICT');
      }
      const existing = next.bots.find((record) => record.id === id);
      if (!existing) {
        const workspace = claimWorkspace(null, seed.workspace === undefined ? defaultWorkspaceFor(this.botsRoot, id) : normalizeWorkspacePath(seed.workspace), id);
        next.bots.push({
          id,
          kind: 'config',
          imBotId: seed.imBotId,
          displayName: seed.displayName,
          charter: seed.charter,
          state: seed.enabled === false ? 'paused' : 'active',
          origin: { kind: 'config' },
          createdAt: now,
          updatedAt: now,
          pausedAt: seed.enabled === false ? now : null,
          pauseReason: seed.enabled === false ? 'disabled in plugin configuration' : null,
          archivedAt: null,
          archiveReason: null,
          workspace,
        });
        changed = true;
      } else if (existing.kind !== 'config') {
        throw new BotLifecycleError(`Configured Bot id ${id} is already a template clone in the registry`, 'BOTCORE_REGISTRY_CONFLICT');
      } else {
        if (!sameConfigRecord(existing, seed)) {
          existing.imBotId = seed.imBotId;
          existing.displayName = seed.displayName;
          existing.charter = seed.charter;
          existing.updatedAt = now;
          changed = true;
        }
        // A Bot disabled in configuration is paused, and a restart must not
        // resurrect a pause that the operator lifted only in memory.
        if (seed.enabled === false && existing.state !== 'archived' && existing.state !== 'paused') {
          existing.state = 'paused';
          existing.pausedAt = now;
          existing.pauseReason = 'disabled in plugin configuration';
          existing.updatedAt = now;
          changed = true;
        }
      }
    }
    if (changed) {
      if (current) next.revision = current.revision + 1;
      validateDocument(next);
      this.#publish(next, false);
      this.#doc = next;
    } else {
      this.#doc = current;
    }
    // A fresh process starts with only the explicitly enabled config Bots as
    // served. Template clones must be reported as served by the host; they do
    // not inherit the template's service status or IM identity.
    this.#served = new Set(this.#seed.filter((seed) => seed.enabled !== false).map((seed) => seed.id)
      .filter((id) => this.#doc.bots.some((record) => record.id === id && record.kind === 'config' && record.state === 'active')));
    this.#hostReport = { source: 'plugin-config', reportedAt: now };
    this.#initialized = true;
    this.#rebuild();
    return this;
  }

  #read({ legacy = false } = {}) {
    if (!this.#assertDirectorySafe()) return null;
    this.#assertTargetSafe();
    let raw;
    try { raw = readFileSync(this.path, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new BotLifecycleError(`Cannot read Bot lifecycle registry: ${error?.message ?? error}`, 'BOTCORE_REGISTRY_READ');
    }
    let document;
    try { document = JSON.parse(raw); } catch { throw invalid('malformed JSON'); }
    validateDocument(document, { legacy });
    return document;
  }

  #assertDirectorySafe() {
    let entry;
    try { entry = lstatSync(this.directory); } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw new BotLifecycleError(`Cannot inspect Bot lifecycle directory: ${error?.message ?? error}`, 'BOTCORE_REGISTRY_READ');
    }
    // lstat catches Windows junctions and symbolic links without following
    // them. The registry directory must be a real directory inside the owned
    // data root, never a reparse/link to an external target.
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new BotLifecycleError('Bot lifecycle registry directory must be a real directory, not a link or file', 'BOTCORE_REGISTRY_UNSAFE_PATH');
    }
    return true;
  }

  #assertTargetSafe() {
    let entry;
    try { entry = lstatSync(this.path); } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw new BotLifecycleError(`Cannot inspect Bot lifecycle registry: ${error?.message ?? error}`, 'BOTCORE_REGISTRY_READ');
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new BotLifecycleError('Bot lifecycle registry target must be a regular file, not a link or occupied path', 'BOTCORE_REGISTRY_UNSAFE_PATH');
    }
    return true;
  }

  #publish(document, useHooks = true) {
    this.guard();
    if (!this.#assertDirectorySafe()) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.#assertDirectorySafe();
    }
    this.#assertTargetSafe();
    const temporary = join(this.directory, `registry.${process.pid}.${randomUUID()}.tmp`);
    let descriptor = null;
    let staged = false;
    try {
      if (useHooks) this.hooks.beforeStage?.({ path: temporary, target: this.path });
      descriptor = openSync(temporary, 'wx', 0o600);
      staged = true;
      writeFileSync(descriptor, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      if (useHooks) this.hooks.afterStage?.({ path: temporary, target: this.path });
      validateDocument(document);
      this.guard();
      if (useHooks) this.hooks.beforeRename?.({ path: temporary, target: this.path });
      this.guard();
      if (useHooks) (this.hooks.renameSync ?? renameSync)(temporary, this.path);
      else renameSync(temporary, this.path);
      staged = false;
    } finally {
      if (descriptor !== null) {
        try { closeSync(descriptor); } catch { /* already closing after a failed stage */ }
      }
      if (staged) {
        try { unlinkSync(temporary); } catch { /* best-effort cleanup; original target is untouched */ }
      }
    }
  }

  #commit(mutate) {
    this.#assertInitialized();
    this.guard();
    const next = structuredClone(this.#doc);
    const outcome = mutate(next, this.clock().toISOString());
    if (!outcome.changed) return false;
    next.revision = this.#doc.revision + 1;
    validateDocument(next);
    this.#publish(next);
    this.#doc = next;
    this.#rebuild();
    return true;
  }

  #assertInitialized() {
    if (!this.#initialized) throw new BotLifecycleError('Bot lifecycle registry is not initialized', 'BOTCORE_NOT_RUNNING');
    this.guard();
    const onDisk = this.#read();
    if (!onDisk) throw new BotLifecycleError('Bot lifecycle registry disappeared while running', 'BOTCORE_REGISTRY_CHANGED');
    if (JSON.stringify(onDisk) !== JSON.stringify(this.#doc)) {
      throw new BotLifecycleError('Bot lifecycle registry changed outside this owner; refusing to overwrite it', 'BOTCORE_REGISTRY_CHANGED');
    }
  }

  #record(id) {
    const record = this.#doc.bots.find((candidate) => candidate.id === id);
    if (!record) throw new BotLifecycleError(`Unknown Bot ${id}`, 'BOTCORE_BOT_NOT_FOUND');
    return record;
  }

  #status(record) {
    const effective = record.state === 'archived' ? 'archived'
      : record.state === 'paused' ? 'paused'
        : this.#served.has(record.id) ? 'served' : 'configured';
    const reasons = [];
    if (effective === 'archived') reasons.push(record.archiveReason);
    if (effective === 'paused') reasons.push(record.pauseReason ?? 'paused by host operator');
    if (effective === 'configured') reasons.push('configured but not included in the current host served-Bot report');
    return {
      id: record.id,
      kind: record.kind,
      workspace: record.workspace,
      persistedState: record.state,
      status: effective,
      effective,
      admission: effective === 'served',
      served: effective === 'served',
      reasons,
      origin: structuredClone(record.origin),
      updatedAt: record.updatedAt,
      pausedAt: record.pausedAt,
      pauseReason: record.pauseReason,
      archivedAt: record.archivedAt,
      archiveReason: record.archiveReason,
    };
  }

  #rebuild() {
    const bots = this.#doc.bots.map((record) => ({
      id: record.id,
      imBotId: record.imBotId,
      displayName: record.displayName,
      charter: record.charter,
      workspace: record.workspace,
      enabled: this.#status(record).admission,
    }));
    this.bots.splice(0, this.bots.length, ...bots);
    return bots;
  }

  #assertWorkspaceFree(candidate, excludeId = null) {
    for (const record of this.#doc.bots) {
      if (record.id === excludeId) continue;
      if (workspacesOverlap(record.workspace, candidate)) {
        throw new BotLifecycleError(
          `workspace ${candidate} overlaps the workspace of Bot ${record.id}`,
          'BOTCORE_WORKSPACE_CONFLICT',
        );
      }
    }
  }

  status(id) {
    this.#assertInitialized();
    return this.#status(this.#record(id));
  }

  listStatuses() {
    this.#assertInitialized();
    return this.#doc.bots.map((record) => this.#status(record));
  }

  /**
   * Ids currently named by the host's volatile served-Bot report, excluding
   * archived tombstones. Unlike admissions this keeps reported-but-paused
   * Bots, so an operator-created Bot does not silently drop them from the
   * report when it is added to the host roster.
   */
  reportedBotIds() {
    this.#assertInitialized();
    return this.#doc.bots
      .filter((record) => record.state !== 'archived' && this.#served.has(record.id))
      .map((record) => record.id);
  }

  /**
   * Replace the host's volatile served-Bot roster. The report is the host's
   * complete current roster: an idle or template-cloned Bot omitted from it is
   * not served. Archived tombstones are never revived by a report; a report
   * naming only tombstones contradicts the durable registry and is disregarded
   * rather than allowed to withdraw the live roster. Paused Bots stay paused,
   * but a reported one is served again once the operator lifts the pause.
   */
  reportHostService(botIds, { source = 'host' } = {}) {
    this.#assertInitialized();
    if (!Array.isArray(botIds) || botIds.some((id) => typeof id !== 'string' || !id)) {
      throw new BotLifecycleError('botIds must be an array of Bot ids', 'BOTCORE_LIFECYCLE_INPUT');
    }
    const ids = [...new Set(botIds)];
    if (ids.length !== botIds.length) throw new BotLifecycleError('botIds must be unique', 'BOTCORE_LIFECYCLE_INPUT');
    for (const id of ids) this.#record(id);
    const label = text(source, 'source', 120);
    this.guard();
    const live = ids.filter((id) => this.#record(id).state !== 'archived');
    if (ids.length > 0 && live.length === 0) return this.listStatuses();
    this.#served = new Set(live);
    this.#hostReport = { source: label, reportedAt: this.clock().toISOString() };
    this.#rebuild();
    return this.listStatuses();
  }

  pause(id, { reason } = {}) {
    this.#assertInitialized();
    const current = this.#record(id);
    if (current.state === 'archived') throw new BotLifecycleError(`Bot ${id} is archived and cannot be paused`, 'BOTCORE_BOT_ARCHIVED');
    if (current.state === 'paused') return this.#status(current);
    const why = optionalReason(reason, 'reason') ?? 'paused by host operator';
    this.#commit((document, now) => {
      const record = document.bots.find((candidate) => candidate.id === id);
      record.state = 'paused';
      record.pausedAt = now;
      record.pauseReason = why;
      record.updatedAt = now;
      return { changed: true };
    });
    return this.status(id);
  }

  resume(id) {
    this.#assertInitialized();
    const current = this.#record(id);
    if (current.state === 'archived') throw new BotLifecycleError(`Bot ${id} is archived and cannot be resumed`, 'BOTCORE_BOT_ARCHIVED');
    if (current.state === 'active') return this.#status(current);
    this.#commit((document, now) => {
      const record = document.bots.find((candidate) => candidate.id === id);
      record.state = 'active';
      record.pausedAt = null;
      record.pauseReason = null;
      record.updatedAt = now;
      return { changed: true };
    });
    // Resuming lifts only the durable operator pause. Whether the host still
    // serves this Bot is governed by its volatile report, not by this call.
    return this.status(id);
  }

  archive(id, { reason } = {}) {
    this.#assertInitialized();
    const current = this.#record(id);
    if (current.state === 'archived') return this.#status(current);
    const why = optionalReason(reason, 'reason') ?? 'archived by host operator';
    this.#commit((document, now) => {
      const record = document.bots.find((candidate) => candidate.id === id);
      record.state = 'archived';
      record.archivedAt = now;
      record.archiveReason = why;
      record.pausedAt = null;
      record.pauseReason = null;
      record.updatedAt = now;
      return { changed: true };
    });
    return this.status(id);
  }

  /**
   * Operator-defined Bot created from scratch through the management UI.
   * Mirrors `clone` (never inherits the source definition, memory or binding)
   * but the caller supplies the full explicit definition. Like every template
   * Bot it starts unserved until the host reports it; under the dsh-im-empty
   * seed the host may admit it per its own policy.
   */
  create(input = {}) {
    this.#assertInitialized();
    if (!isPlainObject(input)) throw new BotLifecycleError('create input must be an object', 'BOTCORE_LIFECYCLE_INPUT');
    const allowed = new Set(['id', 'displayName', 'charter', 'imBotId', 'workspace']);
    const unknown = Object.keys(input).filter((key) => !allowed.has(key));
    if (unknown.length) throw new BotLifecycleError(`create does not accept field(s): ${unknown.join(', ')}`, 'BOTCORE_LIFECYCLE_INPUT');
    if (typeof input.id !== 'string') throw new BotLifecycleError('id is required', 'BOTCORE_LIFECYCLE_INPUT');
    let id;
    try { id = assertBotId(input.id); } catch (error) { throw new BotLifecycleError(error?.message ?? 'Invalid Bot id', 'BOTCORE_LIFECYCLE_INPUT'); }
    if (this.#doc.bots.some((record) => record.id === id)) throw new BotLifecycleError(`Bot id ${id} already exists (including archived identities)`, 'BOTCORE_BOT_EXISTS');
    const displayName = text(input.displayName, 'displayName', 80);
    const charter = input.charter === undefined ? '' : text(input.charter, 'charter', 4000, { allowEmpty: true });
    let imBotId = input.imBotId === undefined || input.imBotId === null || input.imBotId === '' ? id : input.imBotId;
    if (typeof imBotId !== 'string' || !imBotId.trim() || imBotId.length > 128) throw new BotLifecycleError('imBotId must be a non-empty string of at most 128 characters', 'BOTCORE_LIFECYCLE_INPUT');
    imBotId = imBotId.trim();
    if (this.#doc.bots.some((record) => record.imBotId === imBotId)) throw new BotLifecycleError(`imBotId ${imBotId} is already owned by another Bot`, 'BOTCORE_IM_ID_CONFLICT');
    const workspace = input.workspace === undefined
      ? defaultWorkspaceFor(this.botsRoot, id)
      : normalizeWorkspacePath(input.workspace);
    this.#assertWorkspaceFree(workspace);
    this.guard();
    let created;
    this.#commit((document, now) => {
      created = {
        id,
        kind: 'template',
        imBotId,
        displayName,
        charter,
        state: 'active',
        origin: { kind: 'template', sourceBotId: id, templateRevision: document.revision + 1 },
        createdAt: now,
        updatedAt: now,
        pausedAt: null,
        pauseReason: null,
        archivedAt: null,
        archiveReason: null,
        workspace,
      };
      document.bots.push(created);
      return { changed: true };
    });
    this.#served = new Set();
    this.#hostReport = null;
    this.#rebuild();
    return { bot: this.bots.find((bot) => bot.id === id), status: this.status(id), origin: structuredClone(created.origin), revision: this.#doc.revision };
  }

  /**
   * Edit the mutable public definition (display name, charter, IM identity).
   * The Bot id is an immutable durable key. Archived Bots are closed records
   * and cannot be edited. Private memories, growth and bindings are untouched.
   */
  update(id, input = {}) {
    this.#assertInitialized();
    if (!isPlainObject(input)) throw new BotLifecycleError('update input must be an object', 'BOTCORE_LIFECYCLE_INPUT');
    const allowed = new Set(['displayName', 'charter', 'imBotId', 'workspace']);
    const unknown = Object.keys(input).filter((key) => !allowed.has(key));
    if (unknown.length) throw new BotLifecycleError(`update does not accept field(s): ${unknown.join(', ')}`, 'BOTCORE_LIFECYCLE_INPUT');
    const current = this.#record(id);
    if (current.state === 'archived') throw new BotLifecycleError(`Bot ${id} is archived and cannot be edited`, 'BOTCORE_BOT_ARCHIVED');
    const nextDisplayName = input.displayName === undefined ? current.displayName : text(input.displayName, 'displayName', 80);
    const nextCharter = input.charter === undefined ? current.charter : text(input.charter, 'charter', 4000, { allowEmpty: true });
    let nextImBotId = current.imBotId;
    if (input.imBotId !== undefined) {
      if (typeof input.imBotId !== 'string' || !input.imBotId.trim() || input.imBotId.length > 128) throw new BotLifecycleError('imBotId must be a non-empty string of at most 128 characters', 'BOTCORE_LIFECYCLE_INPUT');
      nextImBotId = input.imBotId.trim();
      if (nextImBotId !== current.imBotId && this.#doc.bots.some((record) => record.id !== id && record.imBotId === nextImBotId)) {
        throw new BotLifecycleError(`imBotId ${nextImBotId} is already owned by another Bot`, 'BOTCORE_IM_ID_CONFLICT');
      }
    }
    const nextWorkspace = input.workspace === undefined ? current.workspace : normalizeWorkspacePath(input.workspace);
    if (workspaceKey(nextWorkspace) !== workspaceKey(current.workspace)) this.#assertWorkspaceFree(nextWorkspace, id);
    if (nextDisplayName === current.displayName && nextCharter === current.charter
        && nextImBotId === current.imBotId && workspaceKey(nextWorkspace) === workspaceKey(current.workspace)) {
      return { bot: this.bots.find((bot) => bot.id === id), status: this.#status(current), changed: false, revision: this.#doc.revision };
    }
    this.#commit((document, now) => {
      const record = document.bots.find((candidate) => candidate.id === id);
      record.displayName = nextDisplayName;
      record.charter = nextCharter;
      record.imBotId = nextImBotId;
      record.workspace = nextWorkspace;
      record.updatedAt = now;
      return { changed: true };
    });
    return { bot: this.bots.find((bot) => bot.id === id), status: this.status(id), changed: true, revision: this.#doc.revision };
  }

  /**
   * Clone only the explicit public definition. The new id is never served by
   * default; the host must report it. No source-memory or binding file is read.
   */
  clone(input = {}) {
    this.#assertInitialized();
    if (!isPlainObject(input)) throw new BotLifecycleError('clone input must be an object', 'BOTCORE_LIFECYCLE_INPUT');
    const allowed = new Set(['sourceBotId', 'id', 'displayName', 'charter', 'imBotId', 'workspace']);
    const unknown = Object.keys(input).filter((key) => !allowed.has(key));
    if (unknown.length) throw new BotLifecycleError(`clone does not copy or accept field(s): ${unknown.join(', ')}`, 'BOTCORE_LIFECYCLE_INPUT');
    if (typeof input.sourceBotId !== 'string') throw new BotLifecycleError('sourceBotId is required', 'BOTCORE_LIFECYCLE_INPUT');
    if (typeof input.id !== 'string') throw new BotLifecycleError('id is required', 'BOTCORE_LIFECYCLE_INPUT');
    let id;
    try { id = assertBotId(input.id); } catch (error) { throw new BotLifecycleError(error?.message ?? 'Invalid Bot id', 'BOTCORE_LIFECYCLE_INPUT'); }
    const source = this.#record(input.sourceBotId);
    if (this.#doc.bots.some((record) => record.id === id)) throw new BotLifecycleError(`Bot id ${id} already exists (including archived identities)`, 'BOTCORE_BOT_EXISTS');
    const displayName = input.displayName === undefined ? source.displayName : text(input.displayName, 'displayName', 80);
    const charter = input.charter === undefined ? source.charter : text(input.charter, 'charter', 4000, { allowEmpty: true });
    let imBotId = input.imBotId === undefined ? id : input.imBotId;
    if (typeof imBotId !== 'string' || !imBotId.trim() || imBotId.length > 128) throw new BotLifecycleError('imBotId must be a non-empty string of at most 128 characters', 'BOTCORE_LIFECYCLE_INPUT');
    imBotId = imBotId.trim();
    if (this.#doc.bots.some((record) => record.imBotId === imBotId)) throw new BotLifecycleError(`imBotId ${imBotId} is already owned by another Bot`, 'BOTCORE_IM_ID_CONFLICT');
    // A clone never inherits the source Bot's workspace directory: it gets its
    // own deterministic workspace unless the operator names a distinct one.
    const workspace = input.workspace === undefined
      ? defaultWorkspaceFor(this.botsRoot, id)
      : normalizeWorkspacePath(input.workspace);
    this.#assertWorkspaceFree(workspace);
    this.guard();
    let created;
    this.#commit((document, now) => {
      created = {
        id,
        kind: 'template',
        imBotId,
        displayName,
        charter,
        state: 'active',
        origin: { kind: 'template', sourceBotId: source.id, templateRevision: document.revision + 1 },
        createdAt: now,
        updatedAt: now,
        pausedAt: null,
        pauseReason: null,
        archivedAt: null,
        archiveReason: null,
        workspace,
      };
      document.bots.push(created);
      return { changed: true };
    });
    // Creating a new identity invalidates the previous host roster report: the
    // report described the Bots the host knew before this clone existed, so
    // every Bot reads as configured until the host reports a new roster that
    // includes this new identity. The clone itself never inherits service.
    this.#served = new Set();
    this.#hostReport = null;
    this.#rebuild();
    return { bot: this.bots.find((bot) => bot.id === id), status: this.status(id), origin: structuredClone(created.origin), revision: this.#doc.revision };
  }
}
