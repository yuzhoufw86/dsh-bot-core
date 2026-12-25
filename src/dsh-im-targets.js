/**
 * Contract boundary for the installed @xmanrui/dsh-im 5.14.x public facade.
 *
 * dsh-im owns the bot account and its saved targets. Its public API can list
 * those targets and verify/send to one, but it has no "default" or "primary"
 * target flag. The operator therefore supplies an explicit per-Bot target pin;
 * this module verifies that pin against the live account and saved-target list.
 *
 * Only public dshIm methods are used (`describeBot`, `listTargets`,
 * `sendChecked`, `sendCheckedArtifact`). No dsh-im persistence file, private
 * helper, credential, token, or raw open/chat id is read here. A Feishu route
 * is copied only from dsh-im's own saved-target list, never from caller input.
 */
import { createHash } from 'node:crypto';

export const DSH_IM_CONTRACT_VERSION = 1;
export const DSH_IM_RECEIPT_VERSION = 1;

// From dsh-im plugin-src/host/delivery-service.mjs :10-11 (5.14.1).
// Stricter limits from BotTaskService are applied separately to BotCore ids.
export const DSH_IM_BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const DSH_IM_TARGET_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const FEISHU_ROUTE_FIELD = Object.freeze({ user: 'openId', group: 'chatId' });

export class DshImTargetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DshImTargetError';
    this.code = code;
  }
}

function contractInvalid(code, message) {
  return new DshImTargetError(code, message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isDshImBotId(value) {
  return typeof value === 'string' && DSH_IM_BOT_ID_PATTERN.test(value);
}

export function isDshImTargetId(value) {
  return typeof value === 'string' && DSH_IM_TARGET_ID_PATTERN.test(value);
}

/**
 * Copy only the fields dsh-im itself normalizes for a saved Feishu target.
 * The route is rebuilt from the one permitted native field, so extra fields
 * such as an untrusted tenantKey/openId beside chatId never enter the digest.
 */
export function normalizeDshImFeishuTarget(value, expectedTargetId) {
  if (!isRecord(value) || !isDshImTargetId(value.targetId)
      || (expectedTargetId !== undefined && value.targetId !== expectedTargetId)) {
    throw contractInvalid('invalid_target', 'The saved Feishu target identifier is invalid');
  }
  const field = FEISHU_ROUTE_FIELD[value.kind];
  if (!field || !isRecord(value.route)) {
    throw contractInvalid('invalid_target', 'The saved Feishu target kind is unsupported');
  }
  const keys = Object.keys(value.route);
  const nativeId = value.route[field];
  if (keys.length !== 1 || keys[0] !== field
      || typeof nativeId !== 'string' || !nativeId || nativeId.trim() !== nativeId) {
    throw contractInvalid('invalid_target', 'The saved Feishu target route is invalid');
  }
  return Object.freeze({
    targetId: value.targetId,
    kind: value.kind,
    route: Object.freeze({ [field]: nativeId }),
  });
}

/** Same digest formula and key ordering as dsh-im DeliveryService.sendChecked. */
export function digestDshImTarget(target) {
  const normalized = normalizeDshImFeishuTarget(target, target.targetId);
  return createHash('sha256').update(JSON.stringify({
    kind: normalized.kind,
    route: Object.fromEntries(Object.entries(normalized.route)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  })).digest('hex');
}

/** Validate the public describeBot(botId) identity before either checked send. */
export function verifyDshImFeishuAccount(value, imBotId) {
  if (!isDshImBotId(imBotId)) {
    throw contractInvalid('bot_unavailable', 'The Bot IM account identifier is invalid');
  }
  if (!isRecord(value) || value.version !== DSH_IM_CONTRACT_VERSION || value.channel !== 'feishu'
      || value.botId !== imBotId || !isRecord(value.account)
      || !SHA256_PATTERN.test(value.account.fingerprint ?? '')
      || !Array.isArray(value.capabilities)
      || value.capabilities.some((capability) => typeof capability !== 'string')) {
    throw contractInvalid('bot_unavailable', 'The Feishu account identity could not be verified');
  }
  return Object.freeze({
    fingerprint: value.account.fingerprint,
    capabilities: Object.freeze([...new Set(value.capabilities)]),
  });
}

/**
 * Inspect one saved target through the public facade. `listTargets()` here is
 * ctx.dshIm.listTargets(botId), which returns the unwrapped targets array.
 * DeliveryService.listTargets() directly returns an envelope and is not the
 * Host service contract consumed by this adapter.
 */
export async function inspectDshImFeishuTarget(service, imBotId, targetId) {
  if (typeof service?.describeBot !== 'function' || typeof service?.listTargets !== 'function') {
    throw contractInvalid('bot_unavailable', 'The Bot IM service is unavailable');
  }
  if (!isDshImBotId(imBotId)) {
    throw contractInvalid('bot_unavailable', 'The Bot IM account identifier is invalid');
  }
  if (!isDshImTargetId(targetId)) {
    throw contractInvalid('invalid_target', 'The saved Feishu target identifier is invalid');
  }
  let described;
  let targets;
  try {
    described = await service.describeBot(imBotId);
    targets = await service.listTargets(imBotId);
  } catch {
    // Provider messages may contain private data and are not safe for durable
    // task state. This lookup happens before any provider send.
    throw contractInvalid('target_unavailable', 'The saved IM account or target is unavailable');
  }
  const account = verifyDshImFeishuAccount(described, imBotId);
  if (!Array.isArray(targets)) {
    throw contractInvalid('target_unavailable', 'The saved IM target list is invalid');
  }
  const matches = targets.filter((item) => item?.targetId === targetId);
  if (matches.length !== 1) {
    throw contractInvalid(matches.length === 0 ? 'missing_target' : 'invalid_target',
      matches.length === 0 ? 'The saved Feishu target does not exist' : 'The saved Feishu target is ambiguous');
  }
  const target = normalizeDshImFeishuTarget(matches[0], targetId);
  return Object.freeze({ account, target, digest: digestDshImTarget(target) });
}

function expectedDigest(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw contractInvalid('invalid_policy', 'The pinned target digest is invalid');
  }
  return value;
}

/**
 * Build the per-Bot default-target lookup used by DshTaskDelivery.
 *
 * `resolveTargetId(bot)` is an operator policy, NOT a lookup of a dsh-im
 * "primary" flag (none exists). It is passed the real Bot object and can pin:
 *   "saved-target-id"
 *   { targetId, botId?, imBotId?, kind?, expectedFingerprint?, expectedTargetDigest? }
 * Any supplied identity/kind/fingerprint/digest must match the live public
 * describeBot + saved target. The policy is re-read on every outbox attempt,
 * so a changed saved route/account is rejected instead of silently rerouted.
 * Returns undefined for every unavailable/untrusted result so BotTasks blocks
 * only that task's default delivery instead of choosing another saved target.
 */
export function createDshImTargetDirectory({ service, getService, resolveTargetId } = {}) {
  if (service === undefined && typeof getService !== 'function') {
    throw new TypeError('service or getService is required');
  }
  if (getService !== undefined && typeof getService !== 'function') {
    throw new TypeError('getService must be a function');
  }
  if (typeof resolveTargetId !== 'function') {
    throw new TypeError('resolveTargetId must be a function');
  }

  async function serviceFor(bot) {
    let selected;
    try {
      selected = typeof getService === 'function' ? await getService(bot) : service;
    } catch {
      throw contractInvalid('bot_unavailable', 'The Bot IM service is unavailable');
    }
    // The Host-provided ctx.dshIm object is versioned both for its method
    // surface and for the checked-send receipt. Older/private objects fail
    // closed rather than being mistaken for a checked transport.
    if (!isRecord(selected) || selected.contractVersion !== DSH_IM_CONTRACT_VERSION
        || selected.receiptVersion !== DSH_IM_RECEIPT_VERSION
        || typeof selected.describeBot !== 'function' || typeof selected.listTargets !== 'function') {
      throw contractInvalid('bot_unavailable', 'The Bot IM service does not expose the versioned public contract');
    }
    return selected;
  }

  async function inspect(selected, imBotId, targetId) {
    return inspectDshImFeishuTarget(selected, imBotId, targetId);
  }

  async function resolveDefaultTarget(bot) {
    if (!isRecord(bot) || typeof bot.id !== 'string' || !bot.id
        || !isDshImBotId(bot.imBotId)) return undefined;
    let selected;
    let chosen;
    try {
      selected = await serviceFor(bot);
      chosen = await resolveTargetId(bot);
    } catch {
      return undefined;
    }
    const value = typeof chosen === 'string' ? { targetId: chosen }
      : isRecord(chosen) ? chosen : undefined;
    if (!value || !isDshImTargetId(value.targetId)
        || (value.botId !== undefined && value.botId !== bot.id)
        || (value.imBotId !== undefined && value.imBotId !== bot.imBotId)) return undefined;
    let pinnedFingerprint;
    let pinnedDigest;
    try {
      if (value.expectedFingerprint !== undefined
          && (typeof value.expectedFingerprint !== 'string' || !SHA256_PATTERN.test(value.expectedFingerprint))) {
        return undefined;
      }
      pinnedFingerprint = value.expectedFingerprint;
      pinnedDigest = expectedDigest(value.expectedTargetDigest);
    } catch {
      return undefined;
    }
    let checked;
    try {
      checked = await inspect(selected, bot.imBotId, value.targetId);
    } catch {
      return undefined;
    }
    // A default for task artifacts/text must be able to deliver checked text;
    // artifacts are additionally capability-gated by sendArtifact itself.
    if (!checked.account.capabilities.includes('proactive-text-checked')
        || (value.kind !== undefined && value.kind !== checked.target.kind)
        || (pinnedFingerprint !== undefined && pinnedFingerprint !== checked.account.fingerprint)
        || (pinnedDigest !== undefined && pinnedDigest !== checked.digest)) return undefined;
    return Object.freeze({ botId: bot.id, targetId: value.targetId });
  }

  return Object.freeze({ serviceFor, inspect, resolveDefaultTarget });
}

export default createDshImTargetDirectory;
