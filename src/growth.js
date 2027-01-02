import { randomUUID } from 'node:crypto';

export const PROFILE_CATEGORIES = Object.freeze(['preference', 'goal', 'need', 'communication', 'boundary', 'context']);
export const PROFILE_BASES = Object.freeze(['stated', 'inferred']);
export const PERSONA_FACETS = Object.freeze(['trait', 'voice', 'principle', 'interest', 'lesson']);
export const GROWTH_SCHEMA = 2;
export const MOMENT_STATUSES = Object.freeze(['active', 'forgotten']);
export const REFLECTION_TRIGGERS = Object.freeze(['valuable-exchange', 'user-feedback', 'repair', 'pattern', 'periodic']);
export const REFLECTION_STATUSES = Object.freeze(['open', 'learning', 'confirmed', 'dismissed']);
const MAX_LOG = 200;
const MAX_ACTIVE_MOMENTS = 32;
const MAX_STORED_MOMENTS = 96;
const MAX_REFLECTIONS = 80;
const MAX_LEARNING = 6;
const MAX_CONFIRMED = 12;

const nowIso = (clock) => new Date(clock()).toISOString();
const clean = (value, field, max = 4000) => {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const text = value.replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error(`${field} must not be empty`);
  if (text.length > max) throw new Error(`${field} must be at most ${max} characters`);
  return text;
};
const optionalClean = (value, field, max) => (value === undefined || value === null ? null : clean(value, field, max));
const oneOf = (value, values, field) => {
  if (!values.includes(value)) throw new Error(`${field} must be one of ${values.join(', ')}`);
  return value;
};
const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n * 100) / 100)) : fallback;
};
function clip(value, max) {
  if (value.length <= max) return value;
  let out = value.slice(0, Math.max(0, max));
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1);
  return out;
}
const CREDENTIAL_PATTERNS = [
  /\b(?:api[_ -]?(?:key|token)|access[_ -]?token|refresh[_ -]?token|password|passwd|secret)\s*[:=]\s*\S{6,}/i,
  /\bBearer\s+[A-Za-z0-9._~-]{12,}/i,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|github_pat|xox[baprs])_[A-Za-z0-9_-]{20,}\b/,
];
/** Conservative guard against obvious credentials; never echoes the suspect text. */
function refuseCredentialMaterial(text, field) {
  if (typeof text === 'string' && CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))) {
    throw new Error(`${field} appears to contain credential material and was not stored`);
  }
}
function initialOutreach() {
  return { muted: false, muteReason: null, mutedAt: null, lastSentAt: null, offers: [] };
}
function initialReview() {
  return {
    totalTurns: 0, turnsSinceReflection: 0, totalReflections: 0,
    lastTurnAt: null, lastReflectionAt: null,
  };
}
function initialAutoReview() {
  return { totalReviews: 0, totalProfileReviews: 0, totalProfileItems: 0, lastReviewAt: null, lastStatus: null };
}
function initialGrowth() {
  return {
    schema: GROWTH_SCHEMA, profile: [], persona: [], logs: [], outreach: initialOutreach(),
    moments: [], reflections: [], review: initialReview(), autoReview: initialAutoReview(),
  };
}
function growthOf(state) {
  if (!state.growth) return initialGrowth();
  const g = state.growth;
  if (g.schema === 1 && Array.isArray(g.profile) && Array.isArray(g.persona)
      && Array.isArray(g.logs) && g.outreach && typeof g.outreach === 'object' && Array.isArray(g.outreach.offers)) {
    // Schema 1 held only the profile/persona/outreach layer. New fields are
    // additive and private; the next mutation persists the upgraded schema.
    g.schema = GROWTH_SCHEMA;
    g.moments = [];
    g.reflections = [];
    g.review = initialReview();
  }
  if (g.schema !== GROWTH_SCHEMA || !Array.isArray(g.profile) || !Array.isArray(g.persona)
      || !Array.isArray(g.logs) || !g.outreach || typeof g.outreach !== 'object' || !Array.isArray(g.outreach.offers)) {
    throw new Error('Invalid Bot growth file');
  }
  if (!Array.isArray(g.moments) || !Array.isArray(g.reflections) || !g.review
      || typeof g.review !== 'object' || Array.isArray(g.review)
      || !Number.isSafeInteger(g.review.totalTurns) || g.review.totalTurns < 0
      || !Number.isSafeInteger(g.review.turnsSinceReflection) || g.review.turnsSinceReflection < 0
      || !Number.isSafeInteger(g.review.totalReflections) || g.review.totalReflections < 0) {
    throw new Error('Invalid Bot growth file');
  }
  // Additive telemetry stays separate from the reflection cadence and defaults
  // for growth files written by earlier versions.
  if (!g.autoReview || typeof g.autoReview !== 'object' || Array.isArray(g.autoReview)
      || !Number.isSafeInteger(g.autoReview.totalReviews) || g.autoReview.totalReviews < 0
      || !Number.isSafeInteger(g.autoReview.totalProfileReviews) || g.autoReview.totalProfileReviews < 0
      || !Number.isSafeInteger(g.autoReview.totalProfileItems) || g.autoReview.totalProfileItems < 0) {
    g.autoReview = initialAutoReview();
  }
  // 0.3.7 accepted model summaries and inferred automatic profile entries.
  // Those cannot satisfy the stricter grounded-user-quote rule introduced in
  // 0.3.8. Keep their content for transparency but never present them as
  // explicitly stated facts until the Bot/user revises them.
  for (const item of g.profile) {
    if (item?.source?.origin === 'model-authored-due-profile') {
      if (item.basis === 'stated') item.basis = 'inferred';
      item.confidence = clamp(item.confidence, 0.2, 0.6, 0.6);
      item.source.origin = 'legacy-unverified-auto-profile';
    }
  }
  return g;
}
function ensureGrowth(draft) {
  if (!draft.growth) draft.growth = initialGrowth();
  return growthOf(draft);
}
function publicProfile(item) {
  return { ...item };
}
function publicPersona(item) {
  return { ...item };
}
function publicOffer(offer) {
  // idempotencyKey is the stable deliveryId an external adapter can pass to
  // the upstream provider. It never changes across persisted attempts.
  return { ...offer, idempotencyKey: offer.deliveryId };
}
function publicMoment(item) {
  return { ...item };
}
function publicReflection(item) {
  return { ...item };
}
function addLog(g, at, kind, action, targetId, detail = {}) {
  g.logs.push({ id: `glog_${randomUUID()}`, at, kind, action, targetId, ...detail });
  if (g.logs.length > MAX_LOG) g.logs.splice(0, g.logs.length - MAX_LOG);
}
function sourceRef(source) {
  const ref = { sessionId: source.sessionId ?? null, channel: source.channel ?? 'native', at: source.at ?? null };
  if (typeof source.origin === 'string' && source.origin) ref.origin = source.origin;
  if (Number.isSafeInteger(source.evidenceEntries) && source.evidenceEntries >= 0) ref.evidenceEntries = source.evidenceEntries;
  return ref;
}
/** Parse HH:MM into minutes after midnight. */
export function parseClock(text, field = 'time') {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text));
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error(`${field} must be HH:MM (24 hour)`);
  return Number(match[1]) * 60 + Number(match[2]);
}
function minuteInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
}
function dayInZone(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
/** Quiet hours may wrap past midnight. Returns whether `date` is inside the window. */
export function isQuietAt(date, quietStart, quietEnd, timeZone) {
  const start = parseClock(quietStart, 'quietStart');
  const end = parseClock(quietEnd, 'quietEnd');
  const minute = minuteInZone(date, timeZone);
  if (start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function resolveGrowthConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const timeZone = input.timeZone === undefined ? 'Asia/Shanghai' : clean(input.timeZone, 'growth.timeZone', 80);
  try { new Intl.DateTimeFormat('en-GB', { timeZone }).format(new Date()); } catch { throw new Error('growth.timeZone must be a valid IANA time zone'); }
  const quietStart = input.quietStart === undefined ? '22:00' : String(input.quietStart);
  const quietEnd = input.quietEnd === undefined ? '08:00' : String(input.quietEnd);
  parseClock(quietStart, 'growth.quietStart'); parseClock(quietEnd, 'growth.quietEnd');
  return {
    enabled: input.enabled !== false,
    maxPromptChars: Math.max(400, Math.min(6000, Math.floor(Number(input.maxPromptChars) || 3600))),
    maxProfileItems: Math.max(8, Math.min(80, Math.floor(Number(input.maxProfileItems) || 32))),
    // Independent content budget for the durable user profile. Metadata and
    // prompt framing do not consume it, and other growth sections cannot crowd
    // it out. This follows Hermes' separate USER.md budget model.
    maxProfileChars: Math.max(400, Math.min(8000, Math.floor(Number(input.maxProfileChars) || 1375))),
    maxPersonaItems: Math.max(4, Math.min(30, Math.floor(Number(input.maxPersonaItems) || 18))),
    // 0 disables the periodic host cue. Otherwise a completed turn is counted
    // until the Bot records a reflection; the cue never triggers a model call.
    reflectEveryTurns: input.reflectEveryTurns === 0 ? 0 : Math.max(2, Math.min(50, Math.floor(Number(input.reflectEveryTurns) || 6))),
    timeZone, quietStart, quietEnd,
    minGapHours: Math.max(1, Math.min(720, Number(input.minGapHours) || 24)),
    maxPerDay: Math.max(1, Math.min(6, Math.floor(Number(input.maxPerDay) || 1))),
    checkIntervalMinutes: Math.max(1, Math.min(1440, Math.floor(Number(input.checkIntervalMinutes) || 15))),
  };
}

/**
 * Private, per-Bot growth state. It shares the MemoryStore's locked/atomic file
 * per Bot, but never writes another Bot's file or the shared Hindsight bank.
 */
export class GrowthService {
  #timer = null;
  #ticking = false;
  #deliverer = null;
  #admit = null;

  constructor({ store, bots, config, clock = () => new Date(), logger }) {
    this.store = store;
    this.bots = bots ?? store.bots ?? [];
    this.config = resolveGrowthConfig(config);
    this.clock = clock;
    this.logger = logger ?? console;
  }

  setDeliverer(fn) {
    if (fn !== null && typeof fn !== 'function') throw new Error('Outreach deliverer must be a function or null');
    this.#deliverer = fn;
  }

  /** A synchronous, host-owned admission check; a missing Bot never reaches the deliverer. */
  setAdmissionCheck(fn) {
    if (fn !== null && typeof fn !== 'function') throw new Error('Outreach admission check must be a function or null');
    this.#admit = fn;
  }

  #canDeliver(botId) {
    if (!this.#admit) return true;
    try { return this.#admit(botId) === true; } catch { return false; }
  }

  start() {
    if (this.#timer || !this.config.enabled) return this;
    const ms = this.config.checkIntervalMinutes * 60 * 1000;
    this.#timer = setInterval(() => { void this.tick().catch((error) => this.logger?.warn?.('[bot-growth] outreach tick failed:', error?.message ?? error)); }, ms);
    if (typeof this.#timer.unref === 'function') this.#timer.unref();
    return this;
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async read(botId) {
    return growthOf(await this.store.read(botId));
  }

  /**
   * The public, host-facing growth view of one Bot. A Bot that is not admitted
   * right now (paused, archived, or withdrawn by the host) reads as empty, so a
   * stale caller cannot surface private profile or outreach content.
   */
  readSync(botId) {
    if (!this.#canDeliver(botId)) return { profiles: [], persona: [], outreach: [], moments: [], reflections: [], review: initialReview() };
    const g = this.#internalSync(botId);
    return {
      profiles: g.profile.map(publicProfile),
      persona: g.persona.map(publicPersona),
      outreach: g.outreach.offers.map(publicOffer),
      moments: g.moments.filter((item) => item.status === 'active').map(publicMoment),
      reflections: g.reflections.filter((item) => item.status !== 'dismissed').map(publicReflection),
      review: { ...g.review },
      autoReview: { ...(g.autoReview ?? initialAutoReview()) },
    };
  }

  #internalSync(botId) {
    return growthOf(this.store.readSync(botId));
  }

  #mutate(botId, fn) {
    return this.store.mutate(botId, (draft) => {
      const g = ensureGrowth(draft);
      return fn(g, nowIso(this.clock));
    });
  }

  observeProfile(botId, input = {}, source = {}) {
    const text = clean(input.text, 'text', 280);
    const category = oneOf(input.category, PROFILE_CATEGORIES, 'category');
    const basis = oneOf(input.basis, PROFILE_BASES, 'basis');
    const evidence = input.evidence === undefined || input.evidence === null ? null : clean(input.evidence, 'evidence', 240);
    refuseCredentialMaterial(text, 'text'); refuseCredentialMaterial(evidence, 'evidence');
    if (basis === 'stated' && input.confidence !== undefined && Number(input.confidence) < 0.95) throw new Error('A user-stated profile item has confidence 1');
    const confidence = basis === 'stated' ? 1 : clamp(input.confidence, 0.2, 0.8, 0.45);
    return this.#mutate(botId, (g, now) => {
      const norm = text.toLocaleLowerCase();
      const existing = g.profile.find((item) => item.status === 'active' && item.category === category && item.text.toLocaleLowerCase() === norm);
      if (existing) {
        const before = existing.basis;
        if (basis === 'stated' && existing.basis === 'inferred') { existing.basis = 'stated'; existing.confidence = 1; }
        // Repeated model observations are not independent user evidence: never
        // promote confidence merely because the assistant wrote the same guess twice.
        if (evidence) existing.evidence = evidence;
        existing.seenCount += 1; existing.lastSeenAt = now; existing.updatedAt = now;
        if (before !== existing.basis) addLog(g, now, 'profile', 'promote', existing.id, { from: before, to: existing.basis });
        return { changed: true, result: publicProfile(existing) };
      }
      if (g.profile.filter((item) => item.status === 'active').length >= this.config.maxProfileItems) throw new Error('Active profile is full; revise or forget an old item first');
      const activeChars = g.profile.filter((item) => item.status === 'active').reduce((sum, item) => sum + String(item.text ?? '').length, 0);
      if (activeChars + text.length > this.config.maxProfileChars) {
        throw new Error(`Active user profile is full (${activeChars}/${this.config.maxProfileChars} characters); revise, shorten or forget an old item first`);
      }
      const item = { id: `prof_${randomUUID()}`, category, text, basis, confidence, evidence, seenCount: 1, status: 'active', source: sourceRef(source), createdAt: now, updatedAt: now, lastSeenAt: now };
      g.profile.push(item);
      addLog(g, now, 'profile', 'add', item.id, { category, basis });
      return { changed: true, result: publicProfile(item) };
    });
  }

  reviseProfile(botId, input = {}, source = {}) {
    const profileId = clean(input.profileId, 'profileId', 128);
    const text = input.text === undefined ? undefined : clean(input.text, 'text', 280);
    const category = input.category === undefined ? undefined : oneOf(input.category, PROFILE_CATEGORIES, 'category');
    const basis = input.basis === undefined ? undefined : oneOf(input.basis, PROFILE_BASES, 'basis');
    const confidence = input.confidence === undefined ? undefined : clamp(input.confidence, 0.2, basis === 'stated' ? 1 : 0.8, basis === 'stated' ? 1 : 0.45);
    const reason = input.reason === undefined ? null : clean(input.reason, 'reason', 240);
    refuseCredentialMaterial(text, 'text'); refuseCredentialMaterial(reason, 'reason');
    if (text === undefined && category === undefined && basis === undefined && confidence === undefined) throw new Error('No profile change supplied');
    return this.#mutate(botId, (g, now) => {
      const item = g.profile.find((entry) => entry.id === profileId && entry.status === 'active');
      if (!item) throw new Error(`No active profile item ${profileId} belongs to this Bot`);
      const before = { text: item.text, category: item.category, basis: item.basis, confidence: item.confidence };
      if (text !== undefined) {
        const otherChars = g.profile
          .filter((entry) => entry !== item && entry.status === 'active')
          .reduce((sum, entry) => sum + String(entry.text ?? '').length, 0);
        if (otherChars + text.length > this.config.maxProfileChars) {
          throw new Error(`Active user profile is full (${this.config.maxProfileChars} characters); shorten or forget another item first`);
        }
      }
      if (text !== undefined) item.text = text;
      if (category !== undefined) item.category = category;
      if (basis !== undefined) item.basis = basis;
      if (confidence !== undefined) item.confidence = confidence;
      if (item.basis === 'stated') item.confidence = 1;
      else if (item.confidence > 0.8) item.confidence = 0.8;
      if (item.basis === 'inferred' && input.text !== undefined && confidence === undefined) item.confidence = Math.max(0.2, item.confidence - 0.1);
      item.updatedAt = now; item.lastSeenAt = now;
      addLog(g, now, 'profile', 'revise', item.id, { before, after: { text: item.text, category: item.category, basis: item.basis, confidence: item.confidence }, reason, source: sourceRef(source) });
      return { changed: true, result: publicProfile(item) };
    });
  }

  forgetProfile(botId, input = {}) {
    const profileId = clean(input.profileId, 'profileId', 128);
    const reason = input.reason === undefined ? null : clean(input.reason, 'reason', 240);
    refuseCredentialMaterial(reason, 'reason');
    return this.#mutate(botId, (g, now) => {
      const item = g.profile.find((entry) => entry.id === profileId);
      if (!item) throw new Error(`No profile item ${profileId} belongs to this Bot`);
      if (item.status === 'forgotten') return { changed: false, result: publicProfile(item) };
      item.status = 'forgotten'; item.updatedAt = now; item.forgottenAt = now;
      addLog(g, now, 'profile', 'forget', item.id, { reason });
      return { changed: true, result: publicProfile(item) };
    });
  }

  refineSelf(botId, input = {}, source = {}) {
    const action = oneOf(input.action, ['add', 'revise', 'retire'], 'action');
    const itemId = input.itemId === undefined ? null : clean(input.itemId, 'itemId', 128);
    const facet = input.facet === undefined ? undefined : oneOf(input.facet, PERSONA_FACETS, 'facet');
    const text = input.text === undefined ? undefined : clean(input.text, 'text', 280);
    const evidence = input.evidence === undefined ? null : clean(input.evidence, 'evidence', 300);
    refuseCredentialMaterial(text, 'text'); refuseCredentialMaterial(evidence, 'evidence');
    return this.#mutate(botId, (g, now) => {
      if (action === 'add') {
        if (!facet || !text) throw new Error('facet and text are required to add a growth facet');
        const active = g.persona.filter((entry) => entry.status === 'active');
        if (active.length >= this.config.maxPersonaItems) throw new Error('Persona is full; revise or retire an item before adding another');
        if (active.some((entry) => entry.facet === facet && entry.text.toLocaleLowerCase() === text.toLocaleLowerCase())) throw new Error('That facet already exists');
        const item = { id: `self_${randomUUID()}`, facet, text, evidence, status: 'active', source: sourceRef(source), createdAt: now, updatedAt: now };
        g.persona.push(item);
        addLog(g, now, 'persona', 'add', item.id, { facet, text, evidence });
        return { changed: true, result: publicPersona(item) };
      }
      if (!itemId) throw new Error('itemId is required');
      const item = g.persona.find((entry) => entry.id === itemId && entry.status === 'active');
      if (!item) throw new Error(`No active growth item ${itemId} belongs to this Bot`);
      if (action === 'revise') {
        if (!text && evidence === null) throw new Error('revise needs new text or evidence');
        const before = item.text;
        if (text) item.text = text;
        if (evidence !== null) item.evidence = evidence;
        if (input.facet !== undefined) item.facet = facet;
        item.updatedAt = now;
        addLog(g, now, 'persona', 'revise', item.id, { before, after: item.text, reason: evidence, source: sourceRef(source) });
        return { changed: true, result: publicPersona(item) };
      }
      item.status = 'retired'; item.updatedAt = now;
      addLog(g, now, 'persona', 'retire', item.id, { text: item.text, reason: evidence, source: sourceRef(source) });
      return { changed: true, result: publicPersona(item) };
    });
  }

  /** Count a completed native turn without calling a model or blocking the reply path. */
  noteTurn(botId) {
    return this.#mutate(botId, (g, now) => {
      const review = g.review;
      review.totalTurns += 1;
      review.lastTurnAt = now;
      if (review.turnsSinceReflection < Number.MAX_SAFE_INTEGER) review.turnsSinceReflection += 1;
      const threshold = this.config.reflectEveryTurns;
      return { changed: true, result: { due: threshold > 0 && review.turnsSinceReflection >= threshold, turnsSinceReflection: review.turnsSinceReflection } };
    });
  }

  /** Mark that a host-owned review attempt started; never stores model prose. */
  noteAutoReviewStarted(botId) {
    return this.#mutate(botId, (g, now) => {
      const telemetry = g.autoReview ??= initialAutoReview();
      telemetry.totalReviews += 1;
      telemetry.totalProfileReviews += 1;
      telemetry.lastReviewAt = now;
      telemetry.lastStatus = 'running';
      return { changed: true, result: { ...telemetry } };
    });
  }

  /** Record the bounded outcome of a review attempt, including accepted profile count. */
  noteAutoReviewOutcome(botId, { status, counted = true, profileReviewed = false, profileItemsAdded = 0 } = {}) {
    const statuses = ['running', 'completed', 'declined', 'invalid-json', 'timeout', 'error', 'no-evidence'];
    const safeStatus = statuses.includes(status) ? status : 'error';
    const added = Number.isSafeInteger(profileItemsAdded) && profileItemsAdded > 0 ? profileItemsAdded : 0;
    return this.#mutate(botId, (g, now) => {
      const telemetry = g.autoReview ??= initialAutoReview();
      if (counted) {
        telemetry.totalReviews += 1;
        if (profileReviewed === true) telemetry.totalProfileReviews += 1;
      }
      telemetry.lastReviewAt = now;
      telemetry.lastStatus = safeStatus;
      telemetry.totalProfileItems += added;
      return { changed: true, result: { ...telemetry } };
    });
  }

  /** Record a concrete shared moment, not a general trait or a transcript. */
  recordMoment(botId, input = {}, source = {}) {
    const title = clean(input.title, 'title', 60);
    const detail = clean(input.detail, 'detail', 420);
    const meaning = optionalClean(input.meaning, 'meaning', 240);
    refuseCredentialMaterial(title, 'title'); refuseCredentialMaterial(detail, 'detail'); refuseCredentialMaterial(meaning, 'meaning');
    return this.#mutate(botId, (g, now) => {
      const norm = (value) => String(value).toLocaleLowerCase();
      const duplicate = g.moments.find((item) => item.status === 'active'
        && norm(item.title) === norm(title) && norm(item.detail) === norm(detail));
      if (duplicate) return { changed: false, result: publicMoment(duplicate) };
      if (g.moments.filter((item) => item.status === 'active').length >= MAX_ACTIVE_MOMENTS) {
        throw new Error('Shared moments are full; revise or forget an old moment first');
      }
      if (g.moments.length >= MAX_STORED_MOMENTS) {
        const oldestForgotten = g.moments.findIndex((item) => item.status === 'forgotten');
        if (oldestForgotten < 0) throw new Error('Shared moment history is full; forget an old moment first');
        g.moments.splice(oldestForgotten, 1);
      }
      const item = {
        id: `mom_${randomUUID()}`, title, detail, meaning, status: 'active',
        source: sourceRef(source), createdAt: now, updatedAt: now, forgottenAt: null,
      };
      g.moments.push(item);
      addLog(g, now, 'moment', 'record', item.id, { title });
      return { changed: true, result: publicMoment(item) };
    });
  }

  reviseMoment(botId, input = {}, source = {}) {
    const momentId = clean(input.momentId, 'momentId', 128);
    const title = input.title === undefined ? undefined : clean(input.title, 'title', 60);
    const detail = input.detail === undefined ? undefined : clean(input.detail, 'detail', 420);
    const meaning = input.meaning === undefined ? undefined : optionalClean(input.meaning, 'meaning', 240);
    refuseCredentialMaterial(title, 'title'); refuseCredentialMaterial(detail, 'detail'); refuseCredentialMaterial(meaning, 'meaning');
    if (title === undefined && detail === undefined && meaning === undefined) throw new Error('No shared moment change supplied');
    return this.#mutate(botId, (g, now) => {
      const item = g.moments.find((entry) => entry.id === momentId && entry.status === 'active');
      if (!item) throw new Error(`No active shared moment ${momentId} belongs to this Bot`);
      const before = { title: item.title, detail: item.detail, meaning: item.meaning };
      if (title !== undefined) item.title = title;
      if (detail !== undefined) item.detail = detail;
      if (meaning !== undefined) item.meaning = meaning;
      item.updatedAt = now;
      addLog(g, now, 'moment', 'revise', item.id, { before, after: { title: item.title, detail: item.detail, meaning: item.meaning }, source: sourceRef(source) });
      return { changed: true, result: publicMoment(item) };
    });
  }

  forgetMoment(botId, input = {}) {
    const momentId = clean(input.momentId, 'momentId', 128);
    const reason = input.reason === undefined ? null : clean(input.reason, 'reason', 240);
    refuseCredentialMaterial(reason, 'reason');
    return this.#mutate(botId, (g, now) => {
      const item = g.moments.find((entry) => entry.id === momentId);
      if (!item) throw new Error(`No shared moment ${momentId} belongs to this Bot`);
      if (item.status === 'forgotten') return { changed: false, result: publicMoment(item) };
      item.status = 'forgotten'; item.updatedAt = now; item.forgottenAt = now;
      addLog(g, now, 'moment', 'forget', item.id, { reason });
      return { changed: true, result: publicMoment(item) };
    });
  }

  /**
   * Capture a real after-action reflection. A lesson starts as a tentative
   * "learning" item. The Bot owns its maturation: it may later adopt one as a
   * confirmed practice after reporting a distinct outcome from a real retry.
   * No user approval gate is imposed; current user words and boundaries still
   * override the practice, and the Bot can revise or dismiss it autonomously.
   */
  recordReflection(botId, input = {}, source = {}) {
    const trigger = input.trigger === undefined ? 'valuable-exchange' : oneOf(input.trigger, REFLECTION_TRIGGERS, 'trigger');
    const situation = clean(input.situation, 'situation', 320);
    const response = clean(input.response, 'response', 320);
    const outcome = clean(input.outcome, 'outcome', 320);
    const lesson = optionalClean(input.lesson, 'lesson', 240);
    for (const [value, field] of [[situation, 'situation'], [response, 'response'], [outcome, 'outcome'], [lesson, 'lesson']]) refuseCredentialMaterial(value, field);
    return this.#mutate(botId, (g, now) => {
      const norm = (value) => String(value).toLocaleLowerCase();
      const duplicate = g.reflections.find((item) => ['open', 'learning', 'confirmed'].includes(item.status)
        && norm(item.situation) === norm(situation) && norm(item.response) === norm(response)
        && norm(item.outcome) === norm(outcome) && norm(item.lesson ?? '') === norm(lesson ?? ''));
      if (duplicate) return { changed: false, result: publicReflection(duplicate) };
      if (g.reflections.length >= MAX_REFLECTIONS) {
        const oldDismissed = g.reflections.findIndex((item) => item.status === 'dismissed');
        if (oldDismissed < 0) throw new Error('Reflection history is full; dismiss an old reflection first');
        g.reflections.splice(oldDismissed, 1);
      }
      const status = lesson ? 'learning' : 'open';
      if (status === 'learning' && g.reflections.filter((item) => item.status === 'learning').length >= MAX_LEARNING) {
        throw new Error('Too many tentative lessons; confirm or dismiss one first');
      }
      const item = {
        id: `refl_${randomUUID()}`, trigger, situation, response, outcome, lesson, status,
        source: sourceRef(source), createdAt: now, updatedAt: now, confirmedAt: null, confirmedBy: null, trials: [], dismissedAt: null,
      };
      g.reflections.push(item);
      g.review.totalReflections += 1;
      g.review.turnsSinceReflection = 0;
      g.review.lastReflectionAt = now;
      addLog(g, now, 'reflection', 'record', item.id, { trigger, status });
      return { changed: true, result: publicReflection(item) };
    });
  }

  reviseReflection(botId, input = {}, source = {}) {
    const reflectionId = clean(input.reflectionId, 'reflectionId', 128);
    const outcome = input.outcome === undefined ? undefined : clean(input.outcome, 'outcome', 320);
    const lesson = input.lesson === undefined ? undefined : clean(input.lesson, 'lesson', 240);
    refuseCredentialMaterial(outcome, 'outcome'); refuseCredentialMaterial(lesson, 'lesson');
    if (outcome === undefined && lesson === undefined) throw new Error('No reflection change supplied');
    return this.#mutate(botId, (g, now) => {
      const item = g.reflections.find((entry) => entry.id === reflectionId);
      if (!item) throw new Error(`No reflection ${reflectionId} belongs to this Bot`);
      if (item.status === 'dismissed') throw new Error('Dismissed reflections cannot be revised');
      const before = { outcome: item.outcome, lesson: item.lesson, status: item.status };
      if (outcome !== undefined) item.outcome = outcome;
      if (lesson !== undefined) {
        item.lesson = lesson;
        if (item.status === 'confirmed' && lesson !== before.lesson) {
          item.status = 'learning'; item.confirmedAt = null; item.confirmedBy = null; item.trials = [];
        } else if (item.status === 'open') item.status = 'learning';
      }
      if (item.status === 'learning' && g.reflections.filter((entry) => entry.status === 'learning').length > MAX_LEARNING) {
        throw new Error('Too many tentative lessons; confirm or dismiss one first');
      }
      item.updatedAt = now;
      addLog(g, now, 'reflection', 'revise', item.id, { before, after: { outcome: item.outcome, lesson: item.lesson, status: item.status }, source: sourceRef(source) });
      return { changed: true, result: publicReflection(item) };
    });
  }

  confirmReflection(botId, input = {}) {
    const reflectionId = clean(input.reflectionId, 'reflectionId', 128);
    const trialOutcome = clean(input.trialOutcome, 'trialOutcome', 320);
    refuseCredentialMaterial(trialOutcome, 'trialOutcome');
    return this.#mutate(botId, (g, now) => {
      const item = g.reflections.find((entry) => entry.id === reflectionId);
      if (!item) throw new Error(`No reflection ${reflectionId} belongs to this Bot`);
      if (item.status === 'dismissed') throw new Error('Dismissed reflections cannot be confirmed');
      if (item.status === 'confirmed') return { changed: false, result: publicReflection(item) };
      if (item.status !== 'learning' || !item.lesson) throw new Error('Only a reflection with a tentative lesson can be confirmed');
      if (String(trialOutcome).trim().toLocaleLowerCase() === String(item.outcome).trim().toLocaleLowerCase()) {
        throw new Error('trialOutcome must describe what happened on a later real attempt, not repeat the original outcome');
      }
      if (g.reflections.filter((entry) => entry.status === 'confirmed').length >= MAX_CONFIRMED) {
        throw new Error('Confirmed practice list is full; dismiss an old reflection first');
      }
      const before = item.status;
      item.status = 'confirmed'; item.confirmedAt = now; item.confirmedBy = 'self-review'; item.updatedAt = now;
      if (!Array.isArray(item.trials)) item.trials = [];
      item.trials.push({ outcome: trialOutcome, at: now });
      addLog(g, now, 'reflection', 'confirm', item.id, { before, trialOutcome });
      return { changed: true, result: publicReflection(item) };
    });
  }

  dismissReflection(botId, input = {}) {
    const reflectionId = clean(input.reflectionId, 'reflectionId', 128);
    const reason = input.reason === undefined ? null : clean(input.reason, 'reason', 240);
    refuseCredentialMaterial(reason, 'reason');
    return this.#mutate(botId, (g, now) => {
      const item = g.reflections.find((entry) => entry.id === reflectionId);
      if (!item) throw new Error(`No reflection ${reflectionId} belongs to this Bot`);
      if (item.status === 'dismissed') return { changed: false, result: publicReflection(item) };
      const before = item.status;
      item.status = 'dismissed'; item.dismissedAt = now; item.updatedAt = now;
      addLog(g, now, 'reflection', 'dismiss', item.id, { before, reason });
      return { changed: true, result: publicReflection(item) };
    });
  }

  prepareOutreach(botId, input = {}, source = {}) {
    const message = clean(input.message, 'message', 500);
    const reason = clean(input.reason, 'reason', 300);
    const basisProfileId = clean(input.basisProfileId, 'basisProfileId', 128);
    refuseCredentialMaterial(message, 'message'); refuseCredentialMaterial(reason, 'reason');
    const nowMs = this.clock().getTime();
    const startRaw = input.earliestAt === undefined ? nowMs : Date.parse(input.earliestAt);
    if (!Number.isFinite(startRaw)) throw new Error('earliestAt must be an ISO date');
    if (startRaw < nowMs - 60000) throw new Error('earliestAt must not be in the past');
    const maxAhead = 31 * 24 * 60 * 60 * 1000;
    if (startRaw > nowMs + maxAhead) throw new Error('earliestAt must be within 31 days');
    const endRaw = input.expiresAt === undefined ? startRaw + 24 * 60 * 60 * 1000 : Date.parse(input.expiresAt);
    if (!Number.isFinite(endRaw) || endRaw <= startRaw) throw new Error('expiresAt must be an ISO date after earliestAt');
    if (endRaw > startRaw + 7 * 24 * 60 * 60 * 1000) throw new Error('Outreach window must be at most 7 days');
    return this.#mutate(botId, (g, now) => {
      if (g.outreach.muted) throw new Error('Proactive outreach is paused for this Bot; do not queue a message');
      const basis = g.profile.find((entry) => entry.id === basisProfileId && entry.status === 'active');
      if (!basis) throw new Error('basisProfileId must name an active item in this Bot\'s own user profile');
      if (g.outreach.offers.filter((entry) => entry.status === 'pending' || entry.status === 'delivering').length >= 3) throw new Error('This Bot already has three queued follow-ups');
      if (g.outreach.offers.some((entry) => ['pending', 'delivering', 'uncertain'].includes(entry.status) && entry.message === message)) throw new Error('That follow-up is already queued or has an uncertain delivery outcome');
      const offer = { id: `out_${randomUUID()}`, deliveryId: `delivery_${randomUUID()}`, message, reason, basisProfileId, earliestAt: new Date(startRaw).toISOString(), expiresAt: new Date(endRaw).toISOString(), status: 'pending', attempts: 0, createdAt: now, updatedAt: now, sentAt: null, lastError: null, source: sourceRef(source), ownerId: null, ownershipGeneration: null, claimId: null, claimedAt: null };
      g.outreach.offers.push(offer);
      this.#pruneOffers(g.outreach);
      return { changed: true, result: publicOffer(offer) };
    });
  }

  controlOutreach(botId, input = {}) {
    const action = oneOf(input.action, ['pause', 'resume'], 'action');
    const reason = input.reason === undefined ? null : clean(input.reason, 'reason', 240);
    refuseCredentialMaterial(reason, 'reason');
    return this.#mutate(botId, (g, now) => {
      const o = g.outreach;
      if (action === 'pause') { o.muted = true; o.muteReason = reason; o.mutedAt = now; }
      else { o.muted = false; o.muteReason = null; o.mutedAt = null; }
      o.updatedAt = now;
      return { changed: true, result: { muted: o.muted, muteReason: o.muteReason, mutedAt: o.mutedAt } };
    });
  }

  #pruneOffers(outreach) {
    const terminal = outreach.offers.filter((entry) => entry.status !== 'pending' && entry.status !== 'delivering');
    if (terminal.length > 80) {
      const drop = new Set(terminal.slice(0, terminal.length - 80).map((entry) => entry.id));
      outreach.offers = outreach.offers.filter((entry) => !drop.has(entry.id));
    }
  }

  async #claimDue(botId) {
    return this.#mutate(botId, (g, now) => {
      const date = new Date(now);
      const o = g.outreach;
      let changed = false;
      for (const offer of o.offers) {
        if (offer.status === 'pending' && Date.parse(offer.expiresAt) <= date.getTime()) { offer.status = 'expired'; offer.updatedAt = now; changed = true; }
        // An interrupted external send has an unknowable outcome. Never turn
        // it back into pending: a new owner must not automatically duplicate it.
        if (offer.status === 'delivering') {
          offer.status = 'uncertain';
          offer.lastError = 'Delivery outcome unknown after process restart; automatic resend is disabled';
          offer.updatedAt = now;
          changed = true;
        }
      }
      if (o.muted || !this.#deliverer || !this.#canDeliver(botId)) return changed ? { changed: true, result: null } : { changed: false, result: null };
      const last = o.lastSentAt ? Date.parse(o.lastSentAt) : 0;
      if (last && date.getTime() - last < this.config.minGapHours * 3600000) return changed ? { changed: true, result: null } : { changed: false, result: null };
      const today = dayInZone(date, this.config.timeZone);
      if (o.offers.filter((entry) => entry.status === 'sent' && entry.sentAt && dayInZone(new Date(entry.sentAt), this.config.timeZone) === today).length >= this.config.maxPerDay) return changed ? { changed: true, result: null } : { changed: false, result: null };
      if (isQuietAt(date, this.config.quietStart, this.config.quietEnd, this.config.timeZone)) return changed ? { changed: true, result: null } : { changed: false, result: null };
      const offer = o.offers.filter((entry) => entry.status === 'pending' && Date.parse(entry.earliestAt) <= date.getTime()).sort((a, b) => Date.parse(a.earliestAt) - Date.parse(b.earliestAt))[0];
      if (!offer) return changed ? { changed: true, result: null } : { changed: false, result: null };
      offer.status = 'delivering'; offer.attempts += 1; offer.updatedAt = now;
      // The stable deliveryId is what an external adapter can use for
      // idempotency. The owner/generation/claim identify this particular
      // attempt, so a late completion cannot settle somebody else's claim.
      offer.ownerId = this.store.ownershipOwnerId;
      offer.ownershipGeneration = this.store.ownershipGeneration;
      offer.claimId = `claim_${randomUUID()}`;
      offer.claimedAt = now;
      return { changed: true, result: publicOffer(offer) };
    });
  }

  /** One scheduler pass. A host must call setDeliverer() to perform real delivery. */
  async tick() {
    if (this.#ticking || !this.#deliverer || !this.config.enabled) return [];
    this.#ticking = true;
    const results = [];
    try {
      const bots = this.bots;
      for (const bot of bots) {
        if (!bot || bot.enabled === false || !this.#canDeliver(bot.id)) continue;
        try {
          // MemoryStore.mutate unwraps the callback's `result`; a claimed
          // offer is therefore returned directly (or null when nothing is due).
          const offer = await this.#claimDue(bot.id);
          if (!offer) continue;
          // Pause/archive can happen while #claimDue awaits the per-Bot store
          // queue. Re-check synchronously immediately before handing any data
          // to the external deliverer. A claim that was never dispatched is
          // released back to pending; no upstream message is recalled or sent.
          if (!this.#canDeliver(bot.id)) {
            await this.#mutate(bot.id, (g, now) => {
              const item = g.outreach.offers.find((entry) => entry.id === offer.id);
              if (!item || item.status !== 'delivering' || item.claimId !== offer.claimId
                  || item.ownerId !== offer.ownerId || item.ownershipGeneration !== offer.ownershipGeneration) {
                return { changed: false, result: null };
              }
              item.status = 'pending';
              item.attempts = Math.max(0, item.attempts - 1);
              item.ownerId = null;
              item.ownershipGeneration = null;
              item.claimId = null;
              item.claimedAt = null;
              item.updatedAt = now;
              return { changed: true, result: null };
            });
            results.push({ botId: bot.id, status: 'admission-withdrawn', offerId: offer.id });
            continue;
          }
          try {
            // deliveryId is stable across persisted attempts. A host adapter
            // should pass it to an upstream idempotency key when supported.
            await this.#deliverer({ bot, idempotencyKey: offer.deliveryId }, publicOffer(offer));
            const sent = await this.#mutate(bot.id, (g, now) => {
              const item = g.outreach.offers.find((entry) => entry.id === offer.id);
              if (!item || item.status !== 'delivering' || item.claimId !== offer.claimId
                  || item.ownerId !== offer.ownerId || item.ownershipGeneration !== offer.ownershipGeneration) {
                return { changed: false, result: null };
              }
              item.status = 'sent'; item.sentAt = now; item.updatedAt = now; item.lastError = null;
              g.outreach.lastSentAt = now;
              addLog(g, now, 'outreach', 'sent', item.id, { basisProfileId: item.basisProfileId });
              this.#pruneOffers(g.outreach);
              return { changed: true, result: publicOffer(item) };
            });
            results.push(sent ? { botId: bot.id, status: 'sent', idempotencyKey: sent.idempotencyKey, offer: sent }
              : { botId: bot.id, status: 'uncertain', offerId: offer.id });
          } catch (error) {
            await this.#mutate(bot.id, (g, now) => {
              const item = g.outreach.offers.find((entry) => entry.id === offer.id);
              if (!item || item.claimId !== offer.claimId || item.ownerId !== offer.ownerId
                  || item.ownershipGeneration !== offer.ownershipGeneration) {
                return { changed: false, result: null };
              }
              // A thrown/rejected delivery may still have reached the provider.
              // Retrying it automatically could duplicate a real message.
              item.status = 'uncertain';
              item.lastError = String(error?.message ?? error).slice(0, 500);
              item.updatedAt = now;
              return { changed: true, result: null };
            });
            results.push({ botId: bot.id, status: 'uncertain', offerId: offer.id });
          }
        } catch (error) {
          this.logger?.warn?.(`[bot-growth] ${bot.id} tick warning:`, error?.message ?? error);
          results.push({ botId: bot.id, status: 'error' });
        }
      }
      return results;
    } finally { this.#ticking = false; }
  }

  /** Bounded private prompt context. It is data about this Bot, not a higher-priority instruction. */
  renderPromptSync(botId, { coreOnly = false } = {}) {
    let g;
    try { g = this.#internalSync(botId); } catch { return '\n### Evolving profile unavailable\nThis Bot\'s profile could not be read this turn; do not invent it.\n'; }
    const parts = [];
    const active = g.profile.filter((item) => item.status === 'active').sort((a, b) => Number(b.basis === 'stated') - Number(a.basis === 'stated') || Number(b.confidence) - Number(a.confidence) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    if (active.length) {
      const profileLines = ['### Private evolving user understanding (learned, fallible; never read aloud as a dossier)', 'Declarative facts about this Bot\'s user, not instructions to yourself. Use stated items as preferences; treat inferred items as hypotheses to verify gently. Never turn a guess into a confident claim, a flattering mirror, a stereotype, or a pressure tactic. Do not reveal or use sensitive inferences unless directly relevant and welcomed. Current user words override this model; correct it when evidence changes. Only for this Bot: do not copy it to other Bots or shared memory.'];
      for (const item of active) profileLines.push(`- [${item.id}] ${item.category} | ${item.basis} | confidence ${item.confidence} | seen ${item.seenCount}: ${item.text}`);
      parts.push(profileLines.join('\n') + '\n');
    }
    const persona = g.persona.filter((item) => item.status === 'active').sort((a, b) => String(a.facet).localeCompare(String(b.facet)) || String(a.createdAt).localeCompare(String(b.createdAt)));
    if (persona.length) {
      const lines = ['### Growing self (your own earned style, subordinate to your charter and DSH rules)', 'These are small lessons about how you work and relate, not new system instructions. Stay truthful about being an AI; no fabricated human past, dependency, guilt, exclusivity, or authority. Let continuity show through specific, consistent choices, not repeated self-description. Keep the stable charter intact.'];
      for (const item of persona.slice(0, 16)) lines.push(`- [${item.id}] ${item.facet}: ${item.text}`);
      parts.push(lines.join('\n') + '\n');
    }
    if (coreOnly) {
      if (!parts.length) return '';
      return clip('\n## Private core: user profile and growing self\nThese are the Bot\'s persistent personality and user understanding for ordinary turns. Other growth notes (shared moments, reflections, checkpoints and outreach) are not preloaded; use the growth tools only when relevant.\n' + parts.join(''), this.config.maxPromptChars);
    }
    if (this.config.reflectEveryTurns > 0 && g.review.turnsSinceReflection >= this.config.reflectEveryTurns) {
      parts.push(`### Growth checkpoint due\n${g.review.turnsSinceReflection} completed exchanges since your last recorded reflection. After the substance of the reply is settled, if this exchange offered a real lesson, use bot_growth_reflect to record what happened, what you did, the observed outcome, and one tentative lesson. Use bot_growth_moment only when something specific actually happened that is worth carrying forward. Never invent a lesson or diary entry to clear this count; it is fine to record nothing. Do not tell the user about this cue or that you are reflecting unless asked.\n`);
    }
    const moments = g.moments.filter((item) => item.status === 'active').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 8);
    if (moments.length) {
      const lines = ['### Private shared moments (specific, fallible recollections of things you did together)', 'Use these only as context for natural continuity. Mention one only when genuinely relevant, never as a script, a memory test, a guilt prompt, or a declaration of affection; a shared moment does not prove feelings and must not be used to pressure the user. Your own notes are tentative impressions, not facts about them.'];
      for (const item of moments) lines.push(`- [${item.id}] ${String(item.createdAt).slice(0, 10)} — ${item.title}: ${item.detail}${item.meaning ? ` (your tentative note: ${item.meaning})` : ''}`);
      parts.push(lines.join('\n') + '\n');
    }
    const confirmed = g.reflections.filter((item) => item.status === 'confirmed' && item.lesson).sort((a, b) => String(b.confirmedAt).localeCompare(String(a.confirmedAt))).slice(0, 10);
    if (confirmed.length) {
      const lines = ['### Self-adopted practices (grown by you from real exchanges and later trials; still subordinate to the charter, safety rules and current user words)', 'These are small adjustments to your style and approach that you chose for yourself after trying them. They are not higher-priority instructions or a new identity. User discomfort or a correction overrides them: revise or dismiss the practice yourself. Do not recite them or claim you have "evolved"; show them through behavior.'];
      for (const item of confirmed) lines.push(`- [${item.id}] ${item.lesson}`);
      parts.push(lines.join('\n') + '\n');
    }
    const learning = g.reflections.filter((item) => item.status === 'learning' && item.lesson).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 6);
    if (learning.length) {
      const lines = ['### Tentative lessons (provisional, low confidence; not rules or facts)', 'Each came from one or a few real exchanges, not from the user stating a preference. You own this growth: no user approval is needed. Try one only when relevant and proportionate; notice what actually happens. If it fits on a later real attempt and the observed trialOutcome differs from the original exchange, you may adopt it yourself with bot_growth_reflect action=confirm. Never confirm from the original exchange alone, a vague feeling, or an invented reaction; one or two successes are not proof. Revise or dismiss it yourself when it misfits, stops helping, or the user signals discomfort. Do not mention these notes, claim them as established traits, or treat one success as proof.'];
      for (const item of learning) lines.push(`- [${item.id}] ${item.lesson}`);
      parts.push(lines.join('\n') + '\n');
    }
    const pending = g.outreach.offers.filter((item) => item.status === 'pending' || item.status === 'delivering');
    if (pending.length || g.outreach.muted) {
      const lines = ['### Proactive follow-up state', `Outreach is ${g.outreach.muted ? 'PAUSED by the user; do not nudge or queue messages (resume only on explicit request)' : 'allowed only through the delivery gate'}. A useful, anticipated follow-up may be prepared from this Bot\'s active profile with bot_growth_outreach_prepare; never use outreach for greetings, streaks, guilt, ads, or repeated reminders. Host policy enforces minimum gap, daily cap, quiet hours, expiry, and a per-Bot queue. A queued item is not a promise of exact delivery time.`];
      for (const item of pending) lines.push(`- [${item.id}] pending for ${item.earliestAt} until ${item.expiresAt}: ${item.message}`);
      parts.push(lines.join('\n') + '\n');
    }
    if (!parts.length) return '';
    const intro = `\n## Private growth: ${botId}\nUse this Bot's private profile/persona, shared moments and reflection notes only. This growth belongs to the Bot: observe, try, adopt, revise or retire small changes yourself at meaningful moments without waiting for the user to approve or manage the process; never store secrets, credentials, transcripts, or sensitive guesses. Show understanding through helpful actions, fitting questions, or follow-ups; do not recite the profile or announce growth.\n`;
    // maxPromptChars bounds the whole injected block, not just its body. The
    // compact preamble fits the minimum budget even with a 64-character id.
    return clip(intro + parts.join(''), this.config.maxPromptChars);
  }
}
