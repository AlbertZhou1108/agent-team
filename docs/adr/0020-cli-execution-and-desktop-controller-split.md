# CLI execution plane and desktop controller split

Status: accepted

## Context

In the initial desktop rollout ([ADR 0010](0010-desktop-controller-boundary.md) and [ADR 0011](0011-desktop-first-rollout.md)), Agent Team required supported desktop applications (`Codex`, `Claude`, `DeepSeek Harness`, `ZCode`) to expose a bundled embedded execution engine and pass both controller and engine checks (`verifyController` + `verifyEngine`) before becoming Desktop-ready. `Codex` and `ZCode` also dynamically registered `codex-desktop` and `zcode-desktop` member hosts in `<data>/desktop-hosts.json` to spawn those bundled binaries inside isolated data directories.

In practice, that coupling caused four problems:

1. **Duplicate, fragile member hosts**: Bundled desktop binaries live inside app-internal resource paths that change across desktop app updates (requiring compatibility wrappers such as ZCode's `legacy`/`modern` entry copy), while executing member turns in hidden isolated directories so nothing ever appeared in the desktop chat list.
2. **Artificial gate on external desktop controllers**: Requiring an embedded execution engine excluded pure desktop controllers (such as `WorkBuddy` / `WorkBuddy AI`) from first-class desktop detection and verification, and wasted model quota on redundant `verifyEngine` checks.
3. **Unclear split vs CLI execution**: Following the [four-layer host adapter architecture](0019-host-adapter-four-layer-architecture.md) and comparing with T3 Code's clean controller/CLI execution separation, Agent Team works best when all autonomous execution is handled directly by standalone CLI drivers while desktop software (our own Electron/Web UI plus external desktop apps) acts strictly as controllers.

## Decision

1. **CLI-only execution plane (`src/drivers/`)**:
   - Only hosts with standalone CLI runtimes — **Codex CLI** (`codex`), **Claude Code CLI** (`claude`), and **DSH CLI** (`dsh`) — register member execution factories (`HOST_FACTORIES` and `DEFAULT_HOST_SPECS`).
   - All `*-desktop` dynamic member host registration (`src/desktop/member-hosts.mjs`, `<data>/desktop-hosts.json`, `syncDesktopHosts` in `src/server.mjs`) is removed. Historical teams, member rows, and transcripts referencing `codex-desktop`, `zcode-desktop`, or `zcode` remain readable without modifying existing database records.
2. **Controller-only desktop integration plane (`src/desktop/`)**:
   - External desktop software — **Codex Desktop**, **Claude Desktop**, **DeepSeek Harness Desktop**, **ZCode Desktop**, and **WorkBuddy / WorkBuddy AI** — acts strictly as external controllers via MCP (`agent_team`) and Skills, never as member execution engines.
   - **ZCode** moves to controller-only in `src/drivers/zcode/` (keeping `zcodeDriver.wake` via `zcode-app-server`, `protocol.mjs`, and MCP trust helpers; removing `createZcodeHost` member execution).
   - **WorkBuddy / WorkBuddy AI** is promoted into `src/desktop/` (detecting both `WorkBuddy AI.app` / `~/.workbuddy-ai` and legacy `WorkBuddy.app` / `~/.workbuddy`, with zero-quota MCP shim `tools/list` controller verification). Database schema advances to `SCHEMA_VERSION = 30` so `desktop_applications.kind` permits `'workbuddy'` while preserving legacy columns (`engine_path`, `engine_version`) non-destructively.
3. **Controller-only verification and readiness**:
   - `verifyDesktopApplication` verifies only `verifyController` (removing `verifyEngine` and `engineLost` readiness invalidation). When desktop verification runs CLI-backed check helpers for `codex`, `claude`, or `dsh`, it falls back to the standalone CLI command if the desktop bundle lacks an embedded engine path.

## Consequences

- Partially supersedes [ADR 0010](0010-desktop-controller-boundary.md) and [ADR 0011](0011-desktop-first-rollout.md) on desktop embedded engines and `verifyEngine`.
- `GET /api/hosts` reports only the three CLI execution hosts (`codex`, `claude`, `dsh`), while `GET /api/desktop/applications` reports all five external desktop controllers (`codex`, `claude`, `dsh`, `zcode`, `workbuddy`).
- Settings UI refactoring to separate "CLI Execution Engines" from "External Desktop Controllers" is scoped as an independent follow-up without blocking backend architectural cleanup.
