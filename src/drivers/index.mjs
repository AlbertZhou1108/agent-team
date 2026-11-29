import { resolveCapabilities } from '../host-core/capabilities.mjs';
import { codexDriver } from './codex/index.mjs';
import { zcodeDriver } from './zcode/index.mjs';
import { dshDriver } from './dsh/index.mjs';
import { claudeDriver } from './claude/index.mjs';
import { workbuddyDriver } from './workbuddy/index.mjs';

/**
 * 唯一内置宿主驱动目录清单（注册顺序即主控会话发现优先级：Codex 最先）。
 */
export const BUILTIN_DRIVERS = new Map([
  ['codex', codexDriver],
  ['zcode', zcodeDriver],
  ['dsh', dshDriver],
  ['claude', claudeDriver],
  ['workbuddy', workbuddyDriver],
]);

/**
 * 对外导出的宿主定义：从各驱动目录单真源汇聚并自动推导 `session.spawn` 与 `session.wake`。
 */
export const HOST_DEFINITIONS = new Map(
  [...BUILTIN_DRIVERS].map(([name, definition]) => [name, Object.freeze({
    ...definition,
    capabilities: resolveCapabilities({
      declaration: definition.capabilities,
      hasFactory: typeof definition.factory === 'function',
      hasWake: Boolean(definition.wake),
    }),
  })]),
);
