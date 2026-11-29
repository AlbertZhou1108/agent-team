# Host Configuration & Adapters

[Back to README](../../README.en.md) · [简体中文](../host-adapters.md) · [Architecture](architecture.md) · [Limitations](limitations.md)

## Built-in Integrations

The execution plane and desktop controller plane are explicitly split ([ADR 0020](../../docs/adr/0020-cli-execution-and-desktop-controller-split.md)): only standalone CLIs (`codex`, `claude`, `dsh`) execute member and panel turns, while all five third-party desktop apps (Codex, Claude, DSH, ZCode, and WorkBuddy / WorkBuddy AI) integrate strictly as external MCP controllers:

| Host | Underlying Form | Allowed Roles | Active Wake |
| --- | --- | --- | --- |
| Codex | Codex CLI (`app-server --stdio` execution) / Codex Desktop (controller) | Controller, Member (CLI only) | Supported |
| Claude Code | Claude Code CLI (execution) / Claude Desktop (controller) | Controller, Member (CLI only) | Supported (CLI sessions; Claude Desktop stays pull-only) |
| DSH | DSH CLI (execution) / DeepSeek Harness Desktop (controller) | Controller, Member (CLI only) | Supported |
| ZCode | ZCode desktop app & bundled `app-server` | Controller only | Supported (controller wake) |
| WorkBuddy | WorkBuddy AI / WorkBuddy desktop app (`~/.workbuddy-ai` / `~/.workbuddy`) | Controller only | Unsupported (pull-only) |

Only the first three standalone CLIs are launched by member factories to hold roles and execute turns; desktop apps never register `*-desktop` member hosts, and ZCode / WorkBuddy have no member factory so they participate solely as external MCP controllers. Codex, Claude Code CLI, DSH, and ZCode register active wake drivers; Claude Desktop and WorkBuddy stay on persistent inbox polling.

Host registration facts converge per host in [drivers/index.mjs](../../src/drivers/index.mjs) and [hosts/definitions.mjs](../../src/hosts/definitions.mjs): member factory, capabilities, telemetry declarations, active wake driver, skill directory, and controller session discovery are declared in one place and derived into each registry. `session.spawn` is derived from whether a member factory exists, and `session.wake` from whether a wake driver exists. Hosts own accounts, auth, model provider settings, and quotas; the framework provides team communication tools, turn context, and requested policies without managing host credentials.

Pass `--hosts /path/hosts.json` to configure execution host aliases, for example:

```json
{
  "hosts": {
    "codex": { "adapter": "codex" },
    "writer": { "adapter": "claude" },
    "dsh": { "adapter": "dsh" }
  }
}
```

Aliases are the host names chosen by team members. `command` can specify an absolute CLI path; Codex and Claude Code accept `model` and `reasoningEffort` overrides per call without altering host account settings. Selected models must exist in the available catalog; models are never silently swapped, and omitting reasoning effort keeps host defaults.

ZCode and WorkBuddy are not spawnable members and do not belong in this member-hosts config; register desktop controllers via desktop integration or `agent-team connect --host <host>`.

## Layering & Unified Contract

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../../assets/architecture/en/hosts-dark.png">
  <img alt="Host Adapter Layer: One Contract, Four CLI Runtimes" src="../../assets/architecture/en/hosts-light.png">
</picture>

The host subsystem is split into four unidirectional layers with strict boundaries (see [ADR 0019](../../docs/adr/0019-host-adapter-four-layer-architecture.md)):

- **[src/host-core/](../../src/host-core/) (zero-I/O pure contracts & decisions)**: `capabilities.mjs` declares the 13 boolean capability bits and 6-dimension runtime capability contract; `events.mjs` defines the standardized `HostEvent` union; `transitions.mjs` evaluates session configuration transitions purely; `version-gate.mjs` checks SemVer CLI compatibility; `policy-core.mjs`, `catalog.mjs`, `execution.mjs`, and `capability-routing.mjs` hold cross-host policy normalization and capability routing (**member hosts perform no runtime capability probing**).
- **[src/host-runtime/](../../src/host-runtime/) (control/execution plane & shared transports)**: `registry.mjs` provides `HostRegistry` and `wrapLegacyHost` (`LegacyHostBridge` for external `spec.module` adapters); `session-manager.mjs` handles two-stage forced stop escalation and session pooling; `monitor.mjs` centralizes CLI discovery, version gating, single-flight connection probes, and 6-dimension capability snapshots; `event-ingestor.mjs` ingests `HostEvent` streams and enforces pre-`accepted` session staging; `transports/` houses `json-rpc-stdio.mjs`, `stream-cli.mjs`, `subprocess.mjs`, `mcp-config.mjs`, and `browser-mcp-probe.mjs`. `lifecycle.mjs`, `probe.mjs`, and `wake-drivers.mjs` coordinate installation, handshakes, and wake registration, while [src/hosts/](../../src/hosts/) retains thin compatibility shims.
- **[src/drivers/](../../src/drivers/) (single-source self-contained drivers)**: `codex/`, `claude/`, `dsh/`, `zcode/`, and `workbuddy/` live in self-contained directories registered in [drivers/index.mjs](../../src/drivers/index.mjs) (`BUILTIN_DRIVERS` and `HOST_DEFINITIONS`). Codex splits `communication` and `project` into separate thread domains; Claude Code CLI supports `claude -p --resume` active wake while Claude Desktop stays a single app-level connection with no wake driver; DSH uses headless resume; ZCode uses `app-server`. Skill directories use copied directories for Codex, Claude, and WorkBuddy, and a shared directory for DSH and ZCode.

> Distinguish the two capability models: **member hosts** do no runtime capability probing ([capabilities.mjs](../../src/host-core/capabilities.mjs)), whereas **External controllers** require the intersection of adapter declarations and connection-time probes ([control-capabilities.mjs](../../src/control-capabilities.mjs)).

## Install Checks & Connection Probes

| Method | Question Answered |
| --- | --- |
| `checkStatus()` | Whether an installed, runnable command was found and passes version gates (also used by install flows) |
| `probeConnection()` | Whether the adapter protocol can communicate with the host (drives available / unavailable / missing UI state) |
| `connectionStatus()` | Latest probe result or in-progress status |
| `cancelProbe()` | Cancels and cleans up probe child processes owned by the adapter |
| `listModels({ signal })` | Returns normalized model catalog entries with caching |

Probes never send model prompts. The three CLI execution hosts run lightweight probes: Codex initializes `app-server` and reads its catalog; Claude runs its control init handshake; DSH uses a temporary overlay with task executors explicitly disabled. ZCode and WorkBuddy / WorkBuddy AI act strictly as external desktop controllers: desktop verification checks the control-plane MCP handshake or controller channel without running member turns or model catalog probes. Timeouts, cancellation, output caps, and cleanup live in [probe.mjs](../../src/host-runtime/probe.mjs) and [transports/](../../src/host-runtime/transports/).

Protocols depend on host versions. A passing probe does not prove account quota, online inference, or that the next turn will succeed; runtime host errors are surfaced to the user without auto-login, config edits, or silent business-message replay.

## ZCode Desktop App Launch & Layout Compatibility

ZCode controller wake and desktop verification speak `zcode.cjs app-server --stdio` (ZCode Protocol in [zcode/protocol.mjs](../../src/drivers/zcode/protocol.mjs) atop `json-rpc-stdio.mjs`, launch resolution in `resolveZcodeLaunch` inside [zcode/wake.mjs](../../src/drivers/zcode/wake.mjs)). Desktop app updates change the embedded `app-server` directory layout and Electron restrictions, which the adapter handles automatically:

- **Layout detection**: `detectZcodeLayout(appRoot)` distinguishes older `Resources/glm/provider/` from newer `Resources/config/provider/` layouts.
- **Legacy layout**: Launches with the Electron binary + `ELECTRON_RUN_AS_NODE=1`.
- **New layout**: `prepareZcodeEntry(appRoot)` copies the entry `.cjs` and provider config into a stable hash-named temp directory, symlinks `node-runtime`, and runs via **system Node**—bypassing Electron's "invoked by other apps" restriction while letting `.cjs` find its config at the relative path it expects. Existing directories are skipped idempotently; `AGENT_TEAM_ZCODE_COMPAT_DIR` overrides this path for tests.

Troubleshooting notes:

- Errors citing missing built-in provider config or session model outside Provider Registry point to layout detection mismatches between `zcode-builtin.json` and `detectZcodeLayout`.
- `Node.js environment variables are disabled because this process is invoked by other apps` reflects Electron's launch restriction handled by the system-Node wrapper branch.
- **Isolated data directories**: Redirecting `HOME` in tests requires at least `~/.zcode/v2/provider_config.json` (provider definitions, credentials, default model) or `session/create` will fail.
- **Unified launch override**: `AGENT_TEAM_ZCODE_COMMAND` (or `ZCODE_AGENT_SERVER_COMMAND`) overrides the launch command across controller wake and desktop verification paths.
- **Outer harness `NODE_OPTIONS`**: Verification scripts spawned from hosts that inject file-access shims via `NODE_OPTIONS` may clear it for their own child processes.

After upgrading a ZCode desktop installation, verify handshake compatibility (`session/create` / `session/setThoughtLevel`) so model quota is not wasted.

## DSH Model Discovery & API Key Injection

DSH discovers models through a headless profile catalog probe ([dsh/model-catalog.mjs](../../src/drivers/dsh/model-catalog.mjs)). Because headless one-shot turns disable the credential service, discovery relies on `DEEPSEEK_API_KEY`; without it, `llm.listModels()` returns empty arrays and member turns also fail.

[dsh/credentials.mjs](../../src/drivers/dsh/credentials.mjs) reads `~/.dsh/.credentials.yaml` locally before spawning DSH subprocesses whenever `DEEPSEEK_API_KEY` is unset (preserving existing env vars and never printing secrets). Both catalog probes and member turns use this path. **Because the running service loads code at startup, restart the service after upgrading.**

## Writing a New Adapter

Configure `{ "module": "/absolute/path/adapter.mjs" }` exporting `createHost(options)` returning an object with `runTurn(context)` (or legacy `run(context)`, automatically bridged via `wrapLegacyHost` in [registry.mjs](../../src/host-runtime/registry.mjs)). Reference built-in drivers rather than concatenating final strings only.

Adapters should handle:

- Session creation/resume, distinguishing input acceptance from turn completion.
- Streaming text, tool calls, errors, cancellation, process-tree cleanup, and `unknown` runtimes.
- Requested policy checks and recording resolved host config, rejecting unsupported policies explicitly.
- Optional model catalog, capabilities, telemetry reporting, and independent connection probes.
- Optional `executionCapabilities`: declaring actual file read, workspace write, shell, and path-boundary capabilities under a given policy and shell toggle (never mark a member writable without path boundaries).
- Optional active wake driver: environment fingerprinting and live session injection; hosts without one stay explicitly pull-only.

Key files: [drivers/index.mjs](../../src/drivers/index.mjs), [codex/index.mjs](../../src/drivers/codex/index.mjs), [codex/wake.mjs](../../src/drivers/codex/wake.mjs), [claude/index.mjs](../../src/drivers/claude/index.mjs), [claude/wake.mjs](../../src/drivers/claude/wake.mjs), [dsh/index.mjs](../../src/drivers/dsh/index.mjs), [dsh/wake.mjs](../../src/drivers/dsh/wake.mjs), [zcode/index.mjs](../../src/drivers/zcode/index.mjs), [zcode/wake.mjs](../../src/drivers/zcode/wake.mjs), [zcode/protocol.mjs](../../src/drivers/zcode/protocol.mjs), [workbuddy/index.mjs](../../src/drivers/workbuddy/index.mjs), [wake-drivers.mjs](../../src/host-runtime/wake-drivers.mjs), [subprocess.mjs](../../src/host-runtime/transports/subprocess.mjs), [catalog.mjs](../../src/host-core/catalog.mjs), [policy-core.mjs](../../src/host-core/policy-core.mjs).

Model catalogs can be queried via CLI; global model policies in Settings supply defaults for newly created roles without retroactively rewriting existing members. Event views reflect only what the adapter observed, not the host's full native transcript.
