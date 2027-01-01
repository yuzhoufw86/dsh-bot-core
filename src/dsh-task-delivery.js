/**
 * Bot-task delivery adapter over the installed dsh-im public service.
 *
 * This module never talks to a Feishu API, reads a token, or addresses a raw
 * chat/open id. It uses the Feishu account owned by the Bot's imBotId and a
 * saved target owned by that account. Verified sends pin the authenticated
 * account fingerprint and the exact saved target digest; dsh-im repeats both
 * checks at its dispatch boundary. Any outcome that cannot be proved to have
 * happened before dispatch is deliberately left uncertain for BotTaskService.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DeliveryRejectedError } from './bot-tasks.js';
import {
  DSH_IM_BOT_ID_PATTERN, DSH_IM_TARGET_ID_PATTERN, DshImTargetError,
  createDshImTargetDirectory,
} from './dsh-im-targets.js';

// BotCore's own Bot id grammar. The IM account's grammar is enforced by
// dsh-im's public contract in dsh-im-targets.js and may be slightly wider.
const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IM_BOT_ID = DSH_IM_BOT_ID_PATTERN;
const TARGET_ID = DSH_IM_TARGET_ID_PATTERN;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SNAPSHOT_NAME = /^artifact-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[a-z0-9]{1,10})?$/i;
const ARTIFACT_KIND = new Set(['image', 'file']);
const CONTROL = /[\u0000-\u001f\u007f]/u;
const UNSAFE_ID = /[\u0000-\u001f\u007f]/u;

// dsh-im's text checker predates its explicit `dispatched` flag. These public
// codes are only emitted by its checks before adapter.sendText() is entered.
// Codes such as target-rejected, delivery-failed and send-result-unknown are
// intentionally absent: the SDK may already have created a Feishu message.
const TEXT_PRE_DISPATCH = new Set([
  'bad-request', 'unknown-bot', 'unknown-target', 'invalid-target', 'target-changed',
  'account-unverified', 'account-changed', 'capability-unavailable',
  'bot-not-connected', 'cancelled',
]);
const UNCHECKED_PRE_DISPATCH = new Set([
  'bad-request', 'unknown-bot', 'unknown-target', 'invalid-target',
  'capability-unavailable', 'bot-not-connected', 'cancelled',
]);

function reject(code, message) {
  return new DeliveryRejectedError(message, { code });
}

function uncertain(message = 'Feishu delivery outcome is unknown; do not retry automatically') {
  const error = new Error(message);
  error.code = 'delivery_uncertain';
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bounded(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value);
}

function classifyFailure(error, allowlist, stage) {
  if (error instanceof DeliveryRejectedError) return error;
  // Provider messages and response bodies are never copied into durable task
  // state. A proved pre-dispatch failure becomes one closed, safe public code.
  // `dispatched` is meaningful only when it is literally a boolean. Unknown
  // shapes from a wrapper, timeout, or future SDK version stay uncertain.
  if (error?.dispatched === false) return reject('delivery_rejected', `${stage} rejected before dispatch`);
  if (error?.dispatched === true) return uncertain();
  if (allowlist.has(error?.code)) return reject('delivery_rejected', `${stage} rejected before dispatch`);
  return uncertain();
}

function normalizeRouteTarget(bot, args) {
  if (!isRecord(args)) throw reject('invalid_payload', 'Delivery arguments must be an object');
  if (typeof args.botId !== 'string' || !BOT_ID.test(args.botId)
      || typeof args.imBotId !== 'string' || !IM_BOT_ID.test(args.imBotId)
      || typeof args.targetId !== 'string' || !TARGET_ID.test(args.targetId)
      || typeof args.idempotencyKey !== 'string' || !args.idempotencyKey) {
    throw reject('invalid_payload', 'A Bot, IM account and saved target are required');
  }
  if (!bot || bot.id !== args.botId || bot.imBotId !== args.imBotId) {
    throw reject('bot_unavailable', 'Delivery was offered for a different Bot identity');
  }
}

function normalizeText(args) {
  if (typeof args.text !== 'string' || !args.text.trim()) {
    throw reject('invalid_payload', 'Message text is required');
  }
}

function artifactFallbackText(args, kind) {
  const title = String(args.title ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 120) || args.name;
  const label = kind === 'image' ? '图片' : '文件';
  return [
    '【任务产物 · 附件未发送】',
    `「${title}」没有随本条消息发送：当前飞书主动消息接口不支持附件。`,
    `原件：${args.name}（${label}，${args.mediaType}）`,
    `请在 Bot 管理后台查看该任务（${args.taskId}）的产物记录。`,
  ].join('\n');
}

function validateArtifact(args) {
  if (!isRecord(args) || typeof args.snapshotPath !== 'string' || !isAbsolute(args.snapshotPath)
      || typeof args.runId !== 'string' || !RUN_ID.test(args.runId)
      || typeof args.taskId !== 'string' || !RUN_ID.test(args.taskId)
      || typeof args.artifactId !== 'string' || !RUN_ID.test(args.artifactId)
      || typeof args.name !== 'string' || !bounded(args.name, 255)
      || /[\\/]/u.test(args.name)
      || typeof args.mediaType !== 'string' || !bounded(args.mediaType, 127)) {
    throw reject('artifact_rejected', 'Artifact metadata is invalid');
  }
  if (!Number.isSafeInteger(args.size) || args.size < 1 || !SHA256.test(args.sha256 ?? '')) {
    throw reject('artifact_rejected', 'Artifact size or checksum is invalid');
  }
}

/**
 * Prove that the path is one of BotTaskService's immutable, run-scoped
 * snapshots. This is lexical confinement plus a no-follow lstat; it does not
 * choose a file. A host may additionally pass verifyArtifact to check that the
 * task is active and that the recorded hash/run still owns this snapshot.
 */
function checkArtifactPath(args, root) {
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw reject('unsupported_message', 'Verified artifact delivery is not configured');
  }
  const lexicalRoot = resolve(root);
  const lexicalFile = resolve(args.snapshotPath);
  const lexicalRunDir = join(lexicalRoot, args.runId);
  const lexicalSnapshotDir = join(lexicalRunDir, 'published');
  if (dirname(lexicalFile) !== lexicalSnapshotDir
      || !SNAPSHOT_NAME.test(basename(lexicalFile))) {
    throw reject('artifact_rejected', 'Artifact is not a run-scoped Bot task snapshot');
  }
  let canonicalRoot;
  let canonicalRunDir;
  let canonicalSnapshotDir;
  let canonicalFile;
  let stat;
  try {
    canonicalRoot = realpathSync.native(lexicalRoot);
    canonicalRunDir = realpathSync.native(lexicalRunDir);
    canonicalSnapshotDir = realpathSync.native(lexicalSnapshotDir);
    canonicalFile = realpathSync.native(lexicalFile);
    stat = lstatSync(lexicalFile);
  } catch {
    throw reject('artifact_missing', 'Artifact snapshot is not available');
  }
  // Reject a junction/symlink in the run directory, its published directory or
  // the final file. realpath equality also rejects a link placed inside them.
  if (canonicalRunDir !== join(canonicalRoot, args.runId)
      || canonicalSnapshotDir !== join(canonicalRunDir, 'published')
      || canonicalFile !== join(canonicalSnapshotDir, basename(lexicalFile))
      || dirname(canonicalFile) !== canonicalSnapshotDir
      || stat.isSymbolicLink() || !stat.isFile()) {
    throw reject('artifact_rejected', 'Artifact is not a confined regular snapshot');
  }
}

function normalizeVerifiedReceipt(result, kind, target, call) {
  if (!isRecord(result) || result.sent !== true) throw uncertain();
  const r = result.receipt;
  if (kind === 'artifact') {
    if (!isRecord(r) || r.version !== 1 || !bounded(r.messageId, 512)
        || !bounded(r.conversationId, 512) || !Array.isArray(r.parts) || r.parts.length !== 1
        || !isRecord(r.parts[0]) || !ARTIFACT_KIND.has(r.parts[0].kind)
        || r.parts[0].messageId !== r.messageId
        || !bounded(r.parts[0].resourceKey, 512)
        || (target.kind === 'group' && r.conversationId !== target.route.chatId)) {
      // This response arrived after the upload/message call. A malformed
      // success may mean the artifact is visible; never turn it into a safe
      // failure or let BotTaskService reinterpret it as a receipt.
      throw uncertain();
    }
    return {
      sent: true,
      receipt: {
        version: 1, channel: 'feishu', botId: call.imBotId, targetId: call.targetId, kind,
        verified: true, messageId: r.messageId, conversationId: r.conversationId,
        parts: [{ kind: r.parts[0].kind, messageId: r.messageId, resourceKey: r.parts[0].resourceKey }],
      },
    };
  }
  let delivered;
  if (call.requestReceipt) {
    if (!isRecord(r) || r.version !== 1 || !bounded(r.messageId, 512)
        || !bounded(r.conversationId, 512) || r.conversationId !== target.route.chatId) {
      throw uncertain();
    }
    delivered = { messageId: r.messageId, conversationId: r.conversationId };
  } else if (r && (typeof r !== 'object' || Array.isArray(r) || r.version !== undefined
      || r.messageId !== undefined || r.conversationId !== undefined)) {
    // We did not ask for a delivery receipt. Never accidentally pass an
    // unvalidated or provider-shaped object through as confirmation.
    throw uncertain();
  }
  return {
    sent: true,
    receipt: {
      version: 1, channel: 'feishu', botId: call.imBotId, targetId: call.targetId,
      kind: 'text', verified: true, deliveryConfirmed: call.requestReceipt,
      ...(delivered ?? {}),
    },
  };
}

/**
 * Build a BotTaskService delivery adapter.
 *
 * @param {object} options
 * @param {(bot: object) => object | Promise<object>} [options.getService] selects the
 *   hosting service for this Bot. Use this when several DSH hosts exist.
 * @param {object} [options.service] one dsh-im service for a single-host setup.
 * @param {(bot: object) => string | {targetId: string} | Promise<string | {targetId: string}>} options.resolveTargetId
 *   the operator-pinned saved targetId for this Bot (never a raw open/chat id).
 * @param {string} options.artifactsRoot absolute BotTaskService artifacts root.
 * @param {(context: object) => (boolean | void | Promise<boolean | void>)} [options.verifyArtifact]
 *   optional host check that the task/run is still active and the snapshot's
 *   recorded size/hash still matches. It runs before the dsh-im send call.
 * @param {boolean} [options.allowUncheckedTextFallback=false] explicitly allow
 *   text-only use of dshIm.send when sendChecked is absent. Such receipts say
 *   verified:false and have no fabricated messageId/conversationId.
 * @param {boolean} [options.allowArtifactTextFallback=true] when the proactive
 *   artifact API is unavailable, deliver a checked text notice that explicitly
 *   says the attachment was NOT sent. The receipt records
 *   `attachmentDelivered:false`; this is never reported as an artifact send.
 */
export function createDshTaskDelivery(options = {}) {
  if (!isRecord(options)) throw new TypeError('dsh task delivery options must be an object');
  const { getService, service, resolveTargetId, artifactsRoot, verifyArtifact,
    allowUncheckedTextFallback = false, allowArtifactTextFallback = true } = options;
  if (getService !== undefined && typeof getService !== 'function') throw new TypeError('getService must be a function');
  if (service === undefined && getService === undefined) throw new TypeError('service or getService is required');
  if (typeof resolveTargetId !== 'function') throw new TypeError('resolveTargetId must be a function');
  if (artifactsRoot !== undefined && (typeof artifactsRoot !== 'string' || !isAbsolute(artifactsRoot))) {
    throw new TypeError('artifactsRoot must be an absolute path');
  }
  if (verifyArtifact !== undefined && typeof verifyArtifact !== 'function') throw new TypeError('verifyArtifact must be a function');
  if (typeof allowUncheckedTextFallback !== 'boolean') throw new TypeError('allowUncheckedTextFallback must be boolean');
  if (typeof allowArtifactTextFallback !== 'boolean') throw new TypeError('allowArtifactTextFallback must be boolean');
  const targetDirectory = createDshImTargetDirectory({ service, getService, resolveTargetId });

  async function selectedService(bot) {
    try {
      return await targetDirectory.serviceFor(bot);
    } catch (error) {
      if (error instanceof DshImTargetError) throw reject(error.code, error.message);
      throw reject('bot_unavailable', 'The Bot IM service is unavailable');
    }
  }

  async function checkedTarget(s, imBotId, targetId) {
    // All calls below precede any provider send. Failures can only reject.
    try {
      return await targetDirectory.inspect(s, imBotId, targetId);
    } catch (error) {
      if (error instanceof DshImTargetError) throw reject(error.code, error.message);
      throw reject('target_unavailable', 'The saved IM account or target is unavailable');
    }
  }

  async function sendText(args) {
    normalizeRouteTarget(args.bot, args);
    normalizeText(args);
    const s = await selectedService(args.bot);
    const { account, target, digest } = await checkedTarget(s, args.imBotId, args.targetId);
    const canCheck = typeof s.sendChecked === 'function';
    if (!canCheck) {
      if (!allowUncheckedTextFallback) {
        throw reject('unsupported_message', 'The installed IM service cannot verify proactive text delivery');
      }
      if (typeof s.send !== 'function') throw reject('unsupported_message', 'The installed IM service cannot send text');
      let result;
      try {
        result = await s.send(args.imBotId, args.targetId, args.text, { format: 'plain' });
      } catch (error) {
        throw classifyFailure(error, UNCHECKED_PRE_DISPATCH, 'Text delivery');
      }
      if (!isRecord(result) || result.sent !== true) throw uncertain();
      // `send` has no account fingerprint or provider receipt. Keep both facts
      // explicit so this path can never be mistaken for a verified delivery.
      return { sent: true, receipt: {
        version: 1, channel: 'feishu', botId: args.imBotId, targetId: args.targetId,
        kind: 'text', verified: false, deliveryConfirmed: false,
      } };
    }
    if (!account.capabilities.includes('proactive-text-checked')) {
      throw reject('unsupported_message', 'This Feishu account does not support checked proactive text');
    }
    const requestReceipt = target.kind === 'group' && account.capabilities.includes('proactive-receipt-checked');
    const optionsForSend = {
      expectedFingerprint: account.fingerprint, expectedTargetDigest: digest,
      ...(requestReceipt ? { receipt: true } : {}),
    };
    let result;
    try {
      result = await s.sendChecked(args.imBotId, args.targetId, args.text, optionsForSend);
    } catch (error) {
      throw classifyFailure(error, TEXT_PRE_DISPATCH, 'Text delivery');
    }
    return normalizeVerifiedReceipt(result, 'text', target, {
      imBotId: args.imBotId, targetId: args.targetId, requestReceipt,
    });
  }

  async function sendArtifact(args) {
    normalizeRouteTarget(args.bot, args);
    validateArtifact(args);
    const kind = /^image\//iu.test(args.mediaType) ? 'image' : 'file';
    checkArtifactPath(args, artifactsRoot);
    if (typeof verifyArtifact === 'function') {
      let valid;
      try {
        valid = await verifyArtifact({
          bot: args.bot, botId: args.botId, imBotId: args.imBotId, targetId: args.targetId,
          taskId: args.taskId, runId: args.runId, artifactId: args.artifactId,
          snapshotPath: args.snapshotPath, size: args.size, sha256: args.sha256,
          name: args.name, mediaType: args.mediaType, kind,
        });
      } catch {
        throw reject('artifact_rejected', 'The active task no longer owns this artifact snapshot');
      }
      if (valid === false) throw reject('artifact_rejected', 'The active task no longer owns this artifact snapshot');
    }
    const s = await selectedService(args.bot);
    const { account, target, digest } = await checkedTarget(s, args.imBotId, args.targetId);
    const canSendArtifact = typeof s.sendCheckedArtifact === 'function'
      && account.capabilities.includes('proactive-artifact-checked');
    if (!canSendArtifact) {
      if (!allowArtifactTextFallback) {
        throw reject('unsupported_message', typeof s.sendCheckedArtifact !== 'function'
          ? 'The installed IM service cannot verify proactive artifact delivery'
          : 'This Feishu account does not support checked proactive artifacts');
      }
      // There is no public proactive file/image API in the installed IM
      // service. Do not attempt an unchecked upload or claim that the file was
      // sent. The operator-configured Bot can still send a checked text notice
      // that transparently tells the recipient to open the artifact in BotCore.
      if (typeof s.sendChecked !== 'function' || !account.capabilities.includes('proactive-text-checked')) {
        throw reject('unsupported_message', 'This Feishu account has neither checked artifact nor checked text delivery');
      }
      const requestReceipt = target.kind === 'group' && account.capabilities.includes('proactive-receipt-checked');
      let notice;
      try {
        notice = await s.sendChecked(args.imBotId, args.targetId, artifactFallbackText(args, kind), {
          expectedFingerprint: account.fingerprint, expectedTargetDigest: digest,
          ...(requestReceipt ? { receipt: true } : {}),
        });
      } catch (error) {
        throw classifyFailure(error, TEXT_PRE_DISPATCH, 'Artifact fallback notice');
      }
      const textReceipt = normalizeVerifiedReceipt(notice, 'text', target, {
        imBotId: args.imBotId, targetId: args.targetId, requestReceipt,
      });
      return {
        sent: true,
        receipt: {
          ...textReceipt.receipt,
          kind: 'artifact',
          artifactName: args.name,
          transport: 'text',
          attachmentDelivered: false,
          fallback: 'checked-text-notice',
        },
      };
    }
    let result;
    try {
      result = await s.sendCheckedArtifact(args.imBotId, args.targetId, {
        kind, path: args.snapshotPath, fileName: args.name,
      }, { expectedFingerprint: account.fingerprint, expectedTargetDigest: digest });
    } catch (error) {
      throw classifyFailure(error, TEXT_PRE_DISPATCH, 'Artifact delivery');
    }
    return normalizeVerifiedReceipt(result, 'artifact', target, {
      imBotId: args.imBotId, targetId: args.targetId,
    });
  }

  async function resolveDefaultTarget(bot) {
    if (!bot || typeof bot.id !== 'string' || !BOT_ID.test(bot.id)
        || typeof bot.imBotId !== 'string' || !IM_BOT_ID.test(bot.imBotId)) {
      return undefined;
    }
    // The directory re-reads the operator pin and the live account/saved target
    // on every attempt. It returns a Bot id only after both checked API reads
    // proved the imBotId, fingerprint, route and digest still agree.
    return targetDirectory.resolveDefaultTarget(bot);
  }

  return Object.freeze({ resolveDefaultTarget, sendText, sendArtifact });
}

export default createDshTaskDelivery;
