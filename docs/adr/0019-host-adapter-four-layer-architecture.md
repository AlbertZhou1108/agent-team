# Host adapter four-layer architecture and single-source drivers

Status: accepted

## Context

经过多轮宿主扩展与运行时能力演进（[ADR 0006](0006-host-telemetry-dependency.md)–[ADR 0018](0018-dispatch-core-steering-and-approvals.md)），宿主适配层积累了四处结构性债务：

1. **单宿主事实横跨 7 处散落**：新增或调整一个宿主需要同时修改 `src/hosts/definitions.mjs`、`src/hosts/policies.mjs`、`src/host-runtime/probe.mjs`、`src/host-runtime/lifecycle.mjs`、`src/host-runtime/process.mjs`、`src/member/<host>/` 以及前端 `web/src/features/settings/hosts/host-view-model.ts`（硬编码 `DEFAULT_APPROVAL_SUPPORT` 与 `kind === 'codex'` 分支），极易发生前后端与运行期描述漂移。
2. **非宿主工作区代码混杂在 `src/hosts/`**：`worktree.mjs`、`worktree-checkpoints.mjs`、`file-preview.mjs` 与 `workflow-templates.mjs` 共 1,318 行工作区业务逻辑混居于 `src/hosts/`，模糊了宿主适配与项目工作区治理的边界。
3. **`TurnExecutor` 通过 13 个零散回调直连 `host.run()`，校验滞后**：各宿主自行维护 `pendingSession` 时序，且配置变更与前置策略违例常拖延到 `run()` 执行途中才报错。
4. **底层传输与探活重复实现**：Codex 与 ZCode 各自维护一套行分隔 stdio JSON-RPC 状态机；Claude 与 DSH 各自拼接流式 JSON CLI 调用与配置文件写入；探活流程缺乏统一的 SemVer 版本门禁与 6 维能力快照产出。

## Decision

1. **确立四层单向依赖架构与 `src/workspace/` 独立归位**：
   - 将 `worktree`、`worktree-checkpoints`、`file-preview`、`workflow-templates` 迁出至 `src/workspace/`，使宿主层只聚焦宿主集成与执行。
   - 宿主子系统按严格单向依赖拆分为四层：
     - **Layer 1 `src/host-core/`（零 I/O 纯契约与纯决策层）**：包含 13 项基础能力位与 6 维运行能力契约（`capabilities.mjs`）、标准化单向事件联合契约（`events.mjs`）、纯函数会话迁移预判 `evaluateSessionTransition`（`transitions.mjs`）、SemVer 版本门禁 `evaluateVersionGate`（`version-gate.mjs`）、通用跨宿主策略归一化（`policy-core.mjs`），以及模型目录/执行能力/能力路由纯逻辑（`catalog.mjs`、`execution.mjs`、`capability-routing.mjs`）。
     - **Layer 2 `src/host-runtime/`（控制面与执行面运行时）**：包含统一宿主注册表与旧式外部宿主兼容桥（`registry.mjs` 的 `HostRegistry` + `wrapLegacyHost`）、两段式停机与长驻会话池管理器（`session-manager.mjs`）、含版本门禁与 6 维快照的控制面健康监控器（`monitor.mjs`），以及集中持有「`accepted` 前不落库 `session`」纪律的事件摄取器（`event-ingestor.mjs`）。
     - **Layer 3 `src/host-runtime/transports/`（通用传输底座）**：抽取 `createJsonRpcStdioTransport`（供 Codex、ZCode 及协议探活共用）、`runStreamCliProcess`（供 Claude、DSH 共用）、跨平台 `subprocess.mjs`、`mcpConfig` 生成器（`mcp-config.mjs`）与 `browser-mcp-probe.mjs`。
     - **Layer 4 `src/drivers/<host>/`（一宿主一目录单真源）**：内置 `codex`、`zcode`、`dsh`、`claude`、`workbuddy` 各自收拢于独立目录，由 `src/drivers/index.mjs` 导出唯一注册清单 `BUILTIN_DRIVERS` 与 `HOST_DEFINITIONS`。

2. **单向事件流 `HostEvent` 与显式双向请求通道分离**：
   - `TurnExecutor` 面向 `runTurn({ emitEvent, onTool, onApprovalRequest, ... })` 与 `createHostEventIngestor` 交互。异步单向可观察状态统一走 `HostEvent` 流；需要挂起宿主并等待同步返回结果的团队工具调用（`onTool`）与实时工具审批（`onApprovalRequest`）保留为显式双向 Promise 通道。
   - 通过 `wrapLegacyHost`（`LegacyHostBridge`）自动包装只实现旧式 `run(13 callbacks)` 的外部 `spec.module` 自定义宿主与直接测试对象，并在各驱动上同时保留 `run(context)` 兼容包装。

3. **前后端 6 维运行能力单一事实源**：
   - `/api/hosts` 与 `/api/models/catalog` 经 `buildHostCapabilitiesPayload` 增量返回 `browserMode`、`browserDetail`、`worktreeSupported`、`worktreeDetail`、`toolApprovalSupported`、`toolApprovalReason`、`toolApprovalDetail` 及可选版本门禁信息。
   - 前端 `web/src/features/settings/hosts/host-view-model.ts` 与 `PanelAgentSetup.vue` 彻底删除 `DEFAULT_APPROVAL_SUPPORT` 与 `kind === 'codex'` 硬编码分支，改为纯消费后端下发的元数据（未同步时如实展示 `未同步`）。

## Considered options

- **用通用 ACP（Agent Client Protocol）强行重写并替换 Codex / Claude / DSH / ZCode 四个内置宿主**：拒绝。四个内置宿主各自依赖独特的原生特性——Codex 的 `app-server` 线程复用/双向文件与命令审批/精确 delta token 桶、Claude Code 的 `--permission-prompt-tool` 与 `assistant/result` 用量语义、DSH 的进程内 overlay 插件与模型目录探测、ZCode 的隔离 HOME 与 `startup/*` 握手。强行套一层最低公分母 ACP 会丢失已有精确控制面能力；新四层架构在保留原生驱动高质量体验的同时，已在 `src/drivers/` 预留天然驱动扩展位，未来如有原生支持 ACP 的新宿主可直接新增一个 ACP 驱动接入。
- **把 `onTool` 与 `onApprovalRequest` 也塞进单向 `HostEvent` 异步总线**：拒绝。两者是阻塞宿主等待结果回传的强同步 RPC 语义，保持显式回调通道可以避免额外关联表和超时死锁复杂度。
- **立即删除 `src/hosts/` 与 `src/host-runtime/process.mjs` 既有导出**：拒绝。外部 `spec.module`、CLI 与历史回归用例依赖既有导出名，保留薄 re-export 兼容壳与 `wrapLegacyHost` 桥接即可在不破坏契约的前提下完成结构重构。

## Consequences

- 新增或调整内置宿主只需改动对应的 `src/drivers/<host>/` 目录并在 `src/drivers/index.mjs` 注册，不再跨 7 个模块同步维护。
- `src/host-core/` 保持零 I/O，支持毫秒级纯单测直接验证会话迁移预判、版本门禁与能力契约；前端新增宿主详情页不再依赖硬编码表。
- 不改动 SQLite Schema（维持 v29），HTTP / SSE / MCP 对外契约保持 100% 向后兼容。
