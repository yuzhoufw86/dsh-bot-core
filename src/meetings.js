import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { acquireOwnership, BotCoreOwnershipError } from './ownership.js';

export const MEETING_ID_PATTERN = /^mtg_[A-Za-z0-9-]{1,120}$/;
export const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9-]{1,120}$/;
export const MEETING_KINDS = Object.freeze(['statement', 'question', 'answer', 'proposal', 'objection']);
export const MEETING_STATUSES = Object.freeze(['open', 'closed']);
const SCHEMA_VERSION = 1;
const MAX_STATE_BYTES = 4 * 1024 * 1024;

function assertPattern(value, pattern, field) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}

function validateState(value, meetingId) {
  if (!value || typeof value !== 'object' || value.schema !== SCHEMA_VERSION
      || value.meetingId !== meetingId || !Array.isArray(value.participants)
      || !Array.isArray(value.messages) || !Number.isSafeInteger(value.revision)
      || value.revision < 0 || !Number.isSafeInteger(value.seq) || value.seq < 0
      || !MEETING_STATUSES.includes(value.status)) {
    throw new Error(`Invalid meeting transcript for ${meetingId}`);
  }
  return value;
}

/**
 * Shared, explicit meeting transcripts. This store is deliberately separate
 * from MemoryStore: a meeting message is disclosed to its participants, never
 * inserted into a Bot's private memories or the Hindsight shared bank.
 */
export class MeetingStore {
  #queues = new Map();
  #lease = null;
  #guard = null;

  constructor({ root, clock = () => new Date(), idFactory = () => `mtg_${randomUUID()}` }) {
    if (typeof root !== 'string' || root.trim() === '') throw new Error('MeetingStore root is required');
    this.root = root;
    this.clock = clock;
    this.idFactory = idFactory;
  }

  pathFor(meetingId) {
    assertPattern(meetingId, MEETING_ID_PATTERN, 'meetingId');
    const key = createHash('sha256').update(meetingId, 'utf8').digest('hex');
    return join(this.root, `${key}.json`);
  }

  async read(meetingId) {
    const target = this.pathFor(meetingId);
    try {
      const raw = await readFile(target, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) throw new Error('Meeting transcript exceeds 4 MiB limit');
      return validateState(JSON.parse(raw), meetingId);
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error('Meeting not found');
      throw error;
    }
  }

  async #write(target, state, context = {}) {
    this.#activeGuard();
    const guard = this.#guard;
    guard?.({ ...context, phase: 'prepare' });
    mkdirSync(this.root, { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      guard?.({ ...context, phase: 'commit' });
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

  attachOwnership(lease, guard = null) {
    if (!lease || typeof lease.assertValid !== 'function' || resolve(lease.root) !== resolve(this.root)) {
      throw new BotCoreOwnershipError('MeetingStore requires an ownership lease for this exact data root', 'BOTCORE_OWNERSHIP_MISMATCH');
    }
    if (this.#lease) {
      throw new BotCoreOwnershipError('MeetingStore already has an ownership lease', 'BOTCORE_OWNERSHIP_ATTACHED');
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

  async create(meeting, context = {}) {
    this.#activeGuard()?.({ phase: 'read', actorId: context.actorId });
    const now = this.clock().toISOString();
    const draft = {
      schema: SCHEMA_VERSION,
      meetingId: meeting.meetingId,
      title: meeting.title,
      topic: meeting.topic,
      createdBy: meeting.createdBy,
      participants: meeting.participants,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      revision: 1,
      seq: 0,
      messages: [],
    };
    validateState(draft, meeting.meetingId);
    await this.#write(this.pathFor(meeting.meetingId), draft, context);
    return structuredClone(draft);
  }

  /** Serialize mutations per meeting so sequence numbers and revisions never collide. */
  async mutate(meetingId, mutator, context = {}) {
    const target = this.pathFor(meetingId);
    const previous = this.#queues.get(meetingId) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this.#queues.set(meetingId, tail);
    await previous.catch(() => {});
    try {
      this.#activeGuard()?.({ phase: 'read', ...context });
      const current = await this.read(meetingId);
      const draft = structuredClone(current);
      const outcome = await mutator(draft);
      if (!outcome || outcome.changed === false) return { state: structuredClone(current), result: structuredClone(outcome?.result ?? null) };
      draft.revision = current.revision + 1;
      draft.updatedAt = this.clock().toISOString();
      validateState(draft, meetingId);
      if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > MAX_STATE_BYTES) {
        throw new Error('Meeting transcript update would exceed 4 MiB limit');
      }
      this.#guard?.({ phase: 'mutator', ...context });
      await this.#write(target, draft, context);
      return { state: structuredClone(draft), result: structuredClone(outcome.result ?? null) };
    } finally {
      release();
      if (this.#queues.get(meetingId) === tail) this.#queues.delete(meetingId);
    }
  }

  /** Read hashed files only through their embedded meeting id; filenames reveal no Bot identity. */
  async list() {
    let names;
    try {
      names = await readdir(this.root);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const meetings = [];
    for (const name of names.filter((entry) => entry.endsWith('.json'))) {
      const raw = await readFile(join(this.root, name), 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_STATE_BYTES) throw new Error('Meeting transcript exceeds 4 MiB limit');
      const value = JSON.parse(raw);
      if (!value || !MEETING_ID_PATTERN.test(value.meetingId) || name !== `${createHash('sha256').update(value.meetingId, 'utf8').digest('hex')}.json`) {
        throw new Error('Invalid meeting transcript file');
      }
      meetings.push(validateState(value, value.meetingId));
    }
    return meetings;
  }

  newMeetingId() {
    return assertPattern(this.idFactory(), MEETING_ID_PATTERN, 'meetingId');
  }
}

export function publicMeeting(state) {
  return {
    schema: state.schema,
    meetingId: state.meetingId,
    title: state.title,
    topic: state.topic,
    createdBy: state.createdBy,
    participants: [...state.participants],
    status: state.status,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    closedAt: state.closedAt,
    revision: state.revision,
    seq: state.seq,
    messages: state.messages.map((message) => ({
      id: message.id,
      seq: message.seq,
      sender: message.sender,
      kind: message.kind,
      text: message.text,
      createdAt: message.createdAt,
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    })),
  };
}

export function newMessageId() {
  return `msg_${randomUUID()}`;
}
