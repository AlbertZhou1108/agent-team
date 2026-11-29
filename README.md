# Agent Team

简体中文 · [English](README.en.md)

**在本机组织多个 AI 助手，一起讨论、分工和完成工作。**

把需求交给主 Agent，让不同助手负责策划、执行和审阅。你可以通过桌面窗口、浏览器，或直接从已接入的 CLI Agent 使用 MCP 协作，把工作留在自己的工作文件夹中。

[下载 v0.6.0](https://github.com/AlbertZhou1108/agent-team/releases/tag/v0.6.0) · [开始使用](guide/quick-start.md) · [使用指南](guide/user-guide.md) · [能力边界](guide/limitations.md)

项目正在从浏览器入口逐渐收敛到桌面窗口：开发态可用 `npm run desktop` 打开独立窗口，见[开发与构建](guide/development.md)；v0.6.0 可下载发行包同样自带运行环境。

![一个人组织多个助手共同完成工作](assets/readme/collaboration-hero.png)

*概念插画，用于表达协作方式；软件实机界面见下方。*

## 从一个需求开始

你不必先了解消息总线、命令行参数或适配器。打开 Agent Team，选择一个可用的 AI 工具，就能开始和私人助手聊天。需要多人配合时，再创建团队。

当前版本由 **Codex、Claude Code、DSH（DeepSeek Harness）** 三款独立 CLI 作为团队成员与私人助手执行引擎；**Codex、Claude、DSH、ZCode 与 WorkBuddy（含 WorkBuddy AI）** 五款外部桌面应用均可通过 MCP 作为外部主控接入，用来发起和指挥团队。可以使用一种工具，也可以让不同 CLI 引擎的成员加入同一个团队。

![私人助手帮助整理读书会需求](assets/readme/02-private-assistant.png)

*私人助手：先讨论想做什么，再决定如何组织工作。*

## 把工作交给团队，也保留自己的判断

例如，筹备一次社区读书会：主 Agent 负责协调，活动策划编写方案，风险审阅检查时间、人数和预算。成员可以直接交流，你也能在团队消息中看到分工与反馈。

遇到需要你决定的事情，助手可以发出互动卡。直接选择或回复，让讨论继续。

![读书会活动方向选择卡](assets/readme/03-user-choice.png)

*真实运行中的选择卡：这次活动更侧重“轻松交流”还是“深度讨论”？互动卡用于征询意见，实际执行权限仍由访问范围和宿主沙箱决定。*

## 看见讨论，也看见问题

团队页面可以查看全部群消息，也可以只看两个成员之间的会话。每个成员的职责和所用工具都能查看，方便了解谁在处理哪一部分。

![成员职责与修订反馈](assets/readme/05-members-and-review.png)

*活动策划使用 Claude，风险审阅使用 Codex；成员自述帮助理解分工，不代表能力保证。*

![活动策划与风险审阅的双人会话](assets/readme/07-pair-conversation.png)

*聚焦一段双人会话，查看送审和反馈，不必在全部消息中来回寻找。*

## 一次真实的协作演示

![从活动简报到方案的概念插画](assets/readme/brief-to-plan.png)

*概念插画：提出需求、协作审阅、整理方案。*

本页截图来自一个虚构的读书会场景，消息与文件由真实宿主运行产生：15 位成年人、90 分钟、免费阅读室、预算不超过 300 元，不采购书籍和餐饮。

审阅成员实际读取了简报与方案，发现初稿仍列有 **60 元瓶装水**，并指出“工作人员是否计入 15 人”不明确。策划随后修改文件，补充人数口径、分享时间和未带书者的参与方式。

![审阅成员指出具体问题](assets/readme/06-review-feedback.png)

这次演示也遇到了真实限制：宿主先后返回模型容量和额度错误，修订后的复核未完成；策划汇报的预算与文件中的金额也存在不一致。因此，这里展示的是**协作、发现问题与修订过程**，不把它当作已验收的交付成果。使用时仍应核对实际文件与审阅依据。

[查看本次方案文件快照](guide/examples/reading-club-plan.md) · [了解失败与恢复](guide/limitations.md#会话失败与恢复)

## 随时回来，接着处理

工作台汇集团队、运行活动和待处理事项，帮助你找到需要关注的地方。关闭网页后，本地服务仍会继续工作；再次打开时可以继续查看记录。

![实际运行中的工作台](assets/readme/04-workbench.png)

*工作台提供整体入口；运行状态和消耗统计用于观察，不代表结果已经正确。*

讨论变多以后，用全局搜索找团队、成员、设置或历史消息。常用的指令也可以保存为片段，减少重复输入。

![搜索瓶装水相关讨论](assets/readme/08-message-search.png)

*搜索实际消息，回到某个决定或修改的来由。*

## 开始使用

1. **准备一个 AI 工具**：安装并配置 Codex、Claude Code 或 DSH（DeepSeek Harness）中的至少一种 CLI 作为执行引擎；也可配合 Codex、Claude、DSH、ZCode 或 WorkBuddy（WorkBuddy AI）桌面应用作为外部主控。登录与额度由对应宿主账号管理。
2. **选择入口**：在 [Releases](https://github.com/AlbertZhou1108/agent-team/releases) 下载安装包并打开面板；也可以从源码运行 `agent-team connect`，把 Agent Team MCP 接入现有宿主，无头使用协作能力。
3. **选择可用工具，开始聊天**：检测只检查通信，不发送模型消息。需要协作时，创建团队并指定工作文件夹与访问范围。

![首次引导中的工具可用状态](assets/readme/01-connect.png)

**v0.6.0 提供 macOS Apple Silicon（arm64）、Windows x64 与 Linux x64 发行包**，各自附 SHA-256 校验文件，自带运行环境，无需自行安装 Node 或构建前端。包均未签名、未公证，安装时的系统安全提示需要手动放行。v0.6.0 的数据目录 schema 已升级到 v30，升级前请先停止服务。详细步骤、数据备份和升级方式见[快速开始](guide/quick-start.md)。

### v0.6.0 核心能力亮点

- **工作区评审与 Worktree 存档点**：团队工作区右侧支持多标签页、仓库 Git Diff 评审、全仓 Shiki 语法高亮与成员级 Git worktree 存档点创建及一键回滚。
- **运行中引导与高危工具审批**：支持在成员/助手回合运行期间写入引导队列（排队、打断、挂起、编辑、撤回），并在策略启用时拦截高危工具执行等待人工授权。
- **四层宿主适配与 CLI/桌面主控分离**：独立 CLI 执行引擎（Codex / Claude Code / DSH）与五家外部桌面 MCP 主控（含 WorkBuddy AI 与 ZCode 多模态附件）明确分层，并在设置页提供统一 5 宿主账本列表与分平面 Tab 详情。

## 适合什么工作

| 想做的事 | 可以怎样组织 |
| --- | --- |
| 活动、内容或项目方案 | 一位成员起草，另一位检查约束与遗漏 |
| 资料整理与比较 | 按主题分工，再由主 Agent 汇总分歧与依据 |
| 代码实现与检查 | 在明确工作目录和权限后，分配实现、测试与审阅职责 |
| 日常咨询 | 先用私人助手交流，需要时再组织团队 |

Agent Team 是**本机、单用户的多 Agent 协作控制面**：本地服务保存框架记录，宿主负责模型执行；面板和外部 MCP 是并行入口。模型请求可能访问外部服务，并正常消耗对应账号的额度。它不是完全离线工具，也不提供多人账号体系。

选择访问范围、核对实际产物，并在需要时停止服务。框架不会替你配置宿主账号；页面显示“可用”也不保证下一次模型调用成功。[完整能力边界与安全说明 →](guide/limitations.md)

## 技术架构与设计原则

Agent Team 采用**单进程本地服务 + 单文件 SQLite + 独立宿主 CLI 子进程**的架构，不托管模型推理，也不把宿主拉入服务进程内存：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture/overview-dark.png">
  <img alt="Agent Team 总览：本机多 Agent 协作总线" src="assets/architecture/overview-light.png">
</picture>

- **三入口共用同一本地服务**：浏览器与 Electron 桌面窗口共用同一份 `web/dist` 前端（桌面壳只负责开窗、托盘与单实例）；外部主控通过固定 stdio MCP shim 经本地 socket / named pipe 接入。HTTP 固定只监听 `127.0.0.1`，并对 Host、Origin、跨站请求与 CSP 做校验。
- **分域会话与投递安全**：每个团队由单一主 Agent 串行调度，普通成员之间走独立双人上下文可并行协作；`send` 立即落库并唤醒，`note` 随下一条正式消息合并。运行态无法确认时标记为 `unknown` 并阻断后续投递，仅由人工核实解除，不自动重放。
- **统一宿主契约与策略边界**：宿主层按四层适配架构划分，Codex、Claude Code、DSH 三个独立 CLI 执行器直接读写受策略约束的工作区或独立 Git worktree；宿主不支持请求策略或高危审批时显式汇报，不静默降级权限。五家桌面应用（含 ZCode 与 WorkBuddy）统一通过 MCP 作为外部主控接入，仅负责协调团队，不直接启动成员回合。
- **核心聚合与纯 Web 前端**：本地 SQLite（schema v30）由 `src/aggregates/` 9 个聚合模块守护核心表不变式与嵌套事务；前端通过 REST + 双路 SSE（`useEventStream` 单一出口按帧批处理）+ 四档轮询工作，对桌面能力保持可选注入与 HTTP 回退。

更多子系统设计（启动与单实例模型、消息调度流水线、Worktree 存档点、审批网关及宿主适配细节），见[技术架构](guide/architecture.md)与[宿主适配](guide/host-adapters.md)。

## 进一步了解

| 文档 | 内容 |
| --- | --- |
| [快速开始](guide/quick-start.md) | 安装、首次聊天、创建团队、停止与升级 |
| [日常使用](guide/user-guide.md) | 消息、互动卡、文件、工作台、搜索与归档 |
| [能力边界](guide/limitations.md) | 费用、权限、失败恢复与当前限制 |
| [技术架构](guide/architecture.md) | 总览、启动单实例、调度流水线、数据聚合与前端结构 |
| [CLI 使用](guide/cli.md) | 命令行入口、创建团队与独立服务 |
| [宿主适配](guide/host-adapters.md) | 宿主配置、通信检测与适配器扩展 |
| [无头协作控制面](guide/headless-control-plane.md) | 外部主控、MCP、能力边界与无面板协作 |
| [开发与构建](guide/development.md) | 源码运行、测试、构建与发行包 |
| [图片说明](assets/readme/README.md) | 实机截图来源与概念插画生成提示词 |
