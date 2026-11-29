# 宿主配置与适配

[返回产品介绍](../README.md) · [English](en/host-adapters.md) · [架构](architecture.md) · [限制](limitations.md)

## 内置接入

当前执行平面与桌面主控平面显式分层（[ADR 0020](../docs/adr/0020-cli-execution-and-desktop-controller-split.md)）：只有独立 CLI（Codex / Claude / DSH）负责成员与面板助手执行；五款第三方桌面应用（Codex / Claude / DSH / ZCode / WorkBuddy AI）统一作为外部主控接入：

| 宿主 | 实际形态 | 可用角色 | 主动唤醒 |
| --- | --- | --- | --- |
| Codex | Codex CLI（成员执行） / Codex Desktop（外部主控） | 主控、成员（仅 CLI） | 支持 |
| Claude Code | Claude Code CLI（成员执行） / Claude Desktop（外部主控） | 主控、成员（仅 CLI） | 支持（CLI 会话）；Claude Desktop 应用保持收件箱拉取 |
| DSH | DSH CLI（成员执行） / DeepSeek Harness Desktop（外部主控） | 主控、成员（仅 CLI） | 支持 |
| ZCode | ZCode 桌面应用与内置 `app-server` | 仅主控 | 支持（主控唤醒） |
| WorkBuddy | WorkBuddy AI / WorkBuddy 桌面应用（`~/.workbuddy-ai` / `~/.workbuddy`） | 仅主控 | 不支持（Pull-only） |

前三者的独立 CLI 由成员工厂启动，能在群中担任角色并执行回合；ZCode 与 WorkBuddy（含 WorkBuddy AI）不作为团队成员启动，桌面应用均不注册 `*-desktop` 动态成员宿主，仅通过 MCP 控制面担任主控。Codex、Claude Code CLI、DSH 与 ZCode 注册了主动唤醒驱动；Claude Desktop 与 WorkBuddy 保持持久收件箱拉取。

宿主的注册事实按宿主收敛在 [drivers/index.mjs](../src/drivers/index.mjs) 与 [hosts/definitions.mjs](../src/hosts/definitions.mjs)：成员工厂、能力、遥测声明、主动唤醒驱动、技能目录与主控会话发现一处声明，各注册表从它派生。`session.spawn` 由是否存在成员工厂推导，`session.wake` 由是否存在唤醒驱动推导。宿主负责账号、认证、模型服务配置与额度；框架提供团队通信工具、回合上下文和请求策略，不代配宿主。

通过 `--hosts /路径/hosts.json` 指定框架配置（仅限执行宿主），例如：

```json
{
  "hosts": {
    "codex": { "adapter": "codex" },
    "writer": { "adapter": "claude" },
    "dsh": { "adapter": "dsh" }
  }
}
```

别名是团队成员选择的宿主名称。`command` 可指定 CLI 绝对路径；Codex、Claude Code 可设置框架调用所用的 `model` 与 `reasoningEffort`。这些调用参数不是修改宿主账号配置。模型选择必须来自可用目录；不静默切换模型。没有覆盖思考强度时保留宿主行为。

ZCode 与 WorkBuddy 不属于可启动成员，因此不写入这份成员宿主配置；桌面应用主控接入使用桌面集成或 `agent-team connect --host <host>` 登记外部主控连接。

## 架构分层与契约收束

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/architecture/hosts-dark.png">
  <img alt="宿主适配层：同一契约，四种 CLI 运行时" src="../assets/architecture/hosts-light.png">
</picture>

宿主体系按职责拆为四层单向依赖，各自遵守清晰边界（详见 [ADR 0019](../docs/adr/0019-host-adapter-four-layer-architecture.md)）：

- **[src/host-core/](../src/host-core/)（零 I/O 纯契约与纯决策）**：`capabilities.mjs` 统一声明 13 项基础能力位与 6 维运行能力契约；`events.mjs` 定义标准化 `HostEvent` 联合流；`transitions.mjs` 提供纯函数会话配置变更预判；`version-gate.mjs` 做 SemVer 版本门禁；`policy-core.mjs`、`catalog.mjs`、`execution.mjs` 与 `capability-routing.mjs` 收敛跨宿主纯策略与路由计算（**成员宿主运行时不做能力探测**）。
- **[src/host-runtime/](../src/host-runtime/)（控制面、执行面与通用传输底座）**：`registry.mjs` 提供 `HostRegistry` 与 `wrapLegacyHost`（自动桥接旧式外部 `spec.module` 宿主）；`session-manager.mjs` 收敛长驻进程两段式强杀停机与会话恢复；`monitor.mjs` 统一 CLI 查找、版本门禁、单飞探活与 6 维能力快照；`event-ingestor.mjs` 统一消费 `HostEvent` 并守住 `accepted` 前不持久化 `session` 的纪律；`transports/` 集中维护 `json-rpc-stdio.mjs`、`stream-cli.mjs`、`subprocess.mjs`、`mcp-config.mjs` 与 `browser-mcp-probe.mjs`。`lifecycle.mjs` / `probe.mjs` / `wake-drivers.mjs` 协同提供安装、握手与唤醒注册；[src/hosts/](../src/hosts/) 仅保留轻量兼容重导出壳。
- **[src/drivers/](../src/drivers/)（一宿主一目录单真源驱动）**：`codex/`、`claude/`、`dsh/`、`zcode/` 与 `workbuddy/` 各自收拢自己的定义、策略生成、探活、唤醒驱动、技能目录、主控发现与运行时工厂，并由 [drivers/index.mjs](../src/drivers/index.mjs) 汇总 `BUILTIN_DRIVERS` 与 `HOST_DEFINITIONS`。Codex 按 `communication` / `project` 分两个 thread 域；Claude Code CLI 支持 `claude -p --resume` 主动唤醒（Claude Desktop 为 app 级单连接且无唤醒驱动）；DSH 走 headless resume；ZCode 走 `app-server`。技能目录按宿主定义分别采用复制（Codex / Claude / WorkBuddy）或共享目录（DSH / ZCode）。

> 注意区分两类能力模型：**成员宿主**运行时不做能力探测（[capabilities.mjs](../src/host-core/capabilities.mjs)），而**外部主控**的接管能力才要求「适配器声明 ∩ 连接时实测」（[control-capabilities.mjs](../src/control-capabilities.mjs)）。

## 安装检查与通信检测

| 接口 | 回答的问题 |
| --- | --- |
| `checkStatus()` | 是否发现已安装、可启动的命令并校验版本门禁；安装流程仍使用这一语义 |
| `probeConnection()` | 能否通过适配器协议与宿主通信；页面据此显示可用、不可用或未安装 |
| `connectionStatus()` | 最近一次通信检测结果或检测中状态 |
| `cancelProbe()` | 取消并收尾适配器拥有的检测进程 |
| `listModels({ signal })` | 返回规范化模型目录，支持按宿主获取与缓存 |

检测不发送模型消息。三家 CLI 执行宿主各自走轻量探活协议：Codex 使用 app-server 初始化及目录；Claude 使用控制初始化协议；DSH 使用临时 overlay，并显式禁用任务执行器后读取目录。ZCode 与 WorkBuddy AI 为外部桌面主控，接入校验仅验证控制面 MCP 协议握手或主控会话通道，不参与成员执行与模型目录探活。进程超时、取消、输出上限与清理集中在 [probe.mjs](../src/host-runtime/probe.mjs) 与 [transports/](../src/host-runtime/transports/)。

协议与宿主版本相关。检测成功不证明账号额度、线上推理或下一回合一定成功；实际宿主错误仍会反馈给用户，不自动登录、修改配置或重放业务消息。

## ZCode 桌面 app 的启动与版本适配

ZCode 的主控唤醒与桌面接入校验经 `zcode.cjs app-server --stdio`（ZCode Protocol），协议层见 [zcode/protocol.mjs](../src/drivers/zcode/protocol.mjs)（构建于 `json-rpc-stdio.mjs` 之上），启动命令解析见 [zcode/wake.mjs](../src/drivers/zcode/wake.mjs) 的 `resolveZcodeLaunch`。桌面 app 随版本升级会改变内置 `app-server` 的启动约束与目录布局，产品代码已内置兼容，新旧版本都可用：

- **布局探测**：`detectZcodeLayout(appRoot)` 按 provider 配置位置区分两版——旧版配置在入口旁 `Resources/glm/provider/`，新版迁到 `Resources/config/provider/`。`resolveZcodeLaunch` 据此选择启动方式。
- **旧版**：保持原样，以 Electron 二进制 + `ELECTRON_RUN_AS_NODE=1` 执行入口。
- **新版**：`prepareZcodeEntry(appRoot)` 把入口 cjs 与 provider 配置复制到按 appRoot 哈希命名的稳定临时目录、软链 `node-runtime`，改用**系统 Node** 直接执行入口。这样既绕开 Electron「invoked by other apps」限制，又让 cjs 按旧路径找到已迁移的配置。目录稳定且「存在即跳过」，多次唤醒幂等；`AGENT_TEAM_ZCODE_COMPAT_DIR` 可重定向该目录（测试用）。

排查相关报错时：

- 「无法定位 CLI ZCode Built-in Provider Config」/「当前 Session Model 不属于 Provider Registry」指向配置布局，核对 app 内 `zcode-builtin.json` 的实际位置与 `detectZcodeLayout` 的判定。
- 「Node.js environment variables are disabled because this process is invoked by other apps」是 Electron 启动约束，新版分支已改用系统 Node 绕开。
- **隔离数据目录**：把数据目录重定向到隔离 HOME 时，需带最小配置层（至少 `~/.zcode/v2/provider_config.json`，含 provider 定义、凭据与默认模型选择），否则会话模型不在 Provider Registry、`session/create` 会失败。验收脚本负责为各隔离 HOME 补齐；常规探测用真实 HOME，不受影响。
- **统一启动出口**：`AGENT_TEAM_ZCODE_COMMAND`（或 `ZCODE_AGENT_SERVER_COMMAND`）可覆盖启动命令，`resolveZcodeLaunch` 的主控唤醒与桌面校验路径都读它，优先级高于内置布局探测。
- **外围环境注入**：若脚本跑在注入了文件访问 shim 的外围宿主里，`NODE_OPTIONS` 会透传给子进程、拦截本机配置读取。验收类脚本可检测并清除该注入项（仅影响自身派生子进程）。

升级 ZCode 桌面版后，建议先用不消耗额度的握手探测（启动握手 → `session/create` → `session/setThoughtLevel`）验证布局与协议兼容，避免白花模型额度。

## DSH 的模型发现与 API Key

DSH 通过 headless profile 的模型目录探针读取可用模型（[dsh/model-catalog.mjs](../src/drivers/dsh/model-catalog.mjs)）。headless 一次性回合禁用凭据服务，模型发现依赖环境变量 `DEEPSEEK_API_KEY`：若未注入该 key，`llm.listModels()` 对每个 provider 返回空数组，状态页显示「DSH 没有可用模型」，且真实成员回合同样受影响。

适配器通过 [dsh/credentials.mjs](../src/drivers/dsh/credentials.mjs) 自动处理：派生 DSH 子进程前，若环境里没有 `DEEPSEEK_API_KEY`，就从本机 `~/.dsh/.credentials.yaml` 读取并注入（已有环境变量优先，不覆盖）；文件仅本机读取、不打印内容，读取失败时保持原环境、由宿主报错。模型目录探测与成员回合两条路径都会注入。注入后目录探针可正常返回 `deepseek-flash`、`deepseek-v4-pro` 等模型。需要注意：**服务进程启动时加载的是当时代码**，升级后需重启服务才会启用自动注入。

## 新适配器

配置 `{ "module": "/绝对路径/adapter.mjs" }`，模块导出 `createHost(options)`，返回实现 `runTurn(context)`（或兼容的旧式 `run(context)`，由 [registry.mjs](../src/host-runtime/registry.mjs) `wrapLegacyHost` 自动桥接）的对象。完整上下文与事件处理应参照内置驱动，而不是只把最终字符串拼成群消息。

适配器需要处理：

- 会话创建/恢复，以及输入接受与最终完成的区别。
- 流式文本、工具调用、错误、取消、进程树收尾与不确定运行。
- 请求策略的支持判断与实际宿主配置记录，不支持时明确拒绝。
- 可选的模型目录、能力与遥测上报，以及独立通信检测。
- 可选的 `executionCapabilities`：声明指定群策略和 shell 配置下真实可用的文件读取、工作区写入、shell 与路径边界能力。未声明路径边界时不能把成员标成可写。
- 可选的主动唤醒 driver：提供环境指纹与对现有会话的真实注入能力。未注册 driver 的宿主保持显式 pull-only。

主要入口：[drivers/index.mjs](../src/drivers/index.mjs)（统一驱动注册与单真源汇总）、[codex/index.mjs](../src/drivers/codex/index.mjs)、[codex/wake.mjs](../src/drivers/codex/wake.mjs)、[claude/index.mjs](../src/drivers/claude/index.mjs)、[claude/wake.mjs](../src/drivers/claude/wake.mjs)、[dsh/index.mjs](../src/drivers/dsh/index.mjs)、[dsh/wake.mjs](../src/drivers/dsh/wake.mjs)、[zcode/index.mjs](../src/drivers/zcode/index.mjs)、[zcode/wake.mjs](../src/drivers/zcode/wake.mjs)、[zcode/protocol.mjs](../src/drivers/zcode/protocol.mjs)、[workbuddy/index.mjs](../src/drivers/workbuddy/index.mjs)、[wake-drivers.mjs](../src/host-runtime/wake-drivers.mjs)、[subprocess.mjs](../src/host-runtime/transports/subprocess.mjs)、[catalog.mjs](../src/host-core/catalog.mjs)、[policy-core.mjs](../src/host-core/policy-core.mjs)。

模型目录可由 CLI 查询；页面设置中的全局模型策略用于新建角色的默认模型说明，不会追溯改写所有已有角色。事件视图只呈现适配器实际观察到的内容，不等同于宿主原生完整历史。
