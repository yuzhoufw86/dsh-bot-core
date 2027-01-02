import { homedir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from './src/store.js';
import { BotCore, resolveConfig } from './src/service.js';
import { installBotAdminRpc } from './src/admin-rpc.js';

export const name = 'dsh-bot-core';
export const inject = ['tools', 'systemPrompt'];

function defaultStoreRoot() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(home, 'storages', 'dsh-bot-core');
}

/**
 * Host-only bundle. Each configured Bot gets a stable local memory scope;
 * conversation attribution and prompt delivery use only public DSH APIs.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig);
  const logger = ctx.logger ?? console;
  const store = new MemoryStore({
    root: config.storeRoot ?? defaultStoreRoot(),
    clock: () => new Date(),
  });
  const core = new BotCore({ ctx, config, store, logger });
  core.start();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => core.dispose(), 'dsh-bot-core: tools and prompt context');
  }
  // Optional host management channel for the standalone Bot admin panel. It
  // rides on DSH's authenticated Connection Fetch registry (the same carrier
  // dsh-im uses for its settings pages); when the host has no such service,
  // the Bot core keeps working without a management UI.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['connection'], (connectionCtx) => {
        try {
          const dispose = installBotAdminRpc(connectionCtx, core, { logger });
          const stop = typeof dispose === 'function' ? dispose : dispose?.dispose;
          if (typeof stop === 'function') core.disposers.push(() => stop());
        } catch (error) {
          logger?.warn?.(`[dsh-bot-core] optional Bot admin RPC unavailable: ${error?.message ?? error}`);
        }
      });
    } catch (error) {
      logger?.warn?.(`[dsh-bot-core] optional Bot admin RPC unavailable: ${error?.message ?? error}`);
    }
  }
  logger?.info?.(`[dsh-bot-core] mounted with ${config.bots.length} configured Bot(s); no production IM/session binding is implied.`);
  // Cordis treats a plugin's return value as an effect result. It must be a
  // disposer/null/undefined, never an arbitrary runtime object: DSH 0.4.1
  // alpha.2 rejects unknown objects with "Invalid effect" and unloads us.
  return undefined;
}

export { resolveConfig } from './src/service.js';
export { MemoryStore, MEMORY_KINDS, MEMORY_STATUSES, assertBotId, BOT_ID_PATTERN } from './src/store.js';
export { HindsightClient, HindsightError, SHARED_MEMORY_TAG, resolveHindsightConfig } from './src/hindsight.js';
export { MeetingStore, MEETING_KINDS, MEETING_STATUSES, MEETING_ID_PATTERN, publicMeeting } from './src/meetings.js';
export { registerBotCommands, BOT_COMMAND_HELP } from './src/commands.js';
export { BotLifecycleRegistry, BotLifecycleError, BOT_LIFECYCLE_STATES } from './src/lifecycle.js';
export { HostLifecycleBridge } from './src/host-lifecycle.js';
export { BotWorkspaceBridge } from './src/workspace-bridge.js';
export {
  BotRuntimeStore, BotRuntimeError, BOT_RUNTIME_FILE, DEFAULT_BOT_RUNTIME_POLICY,
} from './src/runtime-store.js';
export { BotRuntimePolicyBridge } from './src/runtime-policy-bridge.js';
export { SharedRequirements, SharedRequirementsError, SHARED_REQUIREMENTS_ERROR_CODES, resolveSharedRequirementsConfig } from './src/shared-requirements.js';
export { BotDeliveryTargetStore, BotDeliveryTargetError } from './src/delivery-target-store.js';
export { BotTaskService, BotTaskError, DeliveryRejectedError } from './src/bot-tasks.js';
export { createBotTaskToolDefinitions } from './src/bot-task-tools.js';
export { DshScheduleAdapter, createDshScheduleAdapter } from './src/dsh-schedule-adapter.js';
export { createDshTaskDelivery } from './src/dsh-task-delivery.js';
export { createDshImTargetDirectory, isDshImBotId, isDshImTargetId } from './src/dsh-im-targets.js';
export { BotTaskHost } from './src/task-host.js';
export { MeetingAutopilot, resolveMeetingAutopilotConfig, MEETING_AUTOPILOT_TARGET_ID } from './src/meeting-autopilot.js';
