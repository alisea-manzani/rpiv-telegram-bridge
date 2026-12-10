# Contract: Upstream Import Surface (FR-007 / SC-007 / Constitution III)

**Scope**: The exhaustive allow-list of cross-package imports the bridge may
use. Any import outside this list is a defect (Constitution III: "A dependency
on an internal symbol is a defect, not a shortcut").

## `@juicesharp/rpiv-workflow` (v2.16.0) — allowed specifiers

| Specifier | Symbols used | Purpose |
|---|---|---|
| `@juicesharp/rpiv-workflow/startup` | `registerLifecycle` | Observe every run in the process (research D1) |
| `@juicesharp/rpiv-workflow` (root `.`) | `runWorkflowByName`, `resumeWorkflowByRunId`, `RunWorkflowResult` types | Bridge-spawned runs, continuation resumes (D5/D6) |
| `@juicesharp/rpiv-workflow/registration` | types only: `LifecycleListeners`, `LifecycleContext`, `StageRef`, `UnitEvent`, `RunTrigger`, `RunSummary`, `WorkflowHeader`; readers: `resolveRun`, `readHeader`, `readLastStage`, `summarizeRun` | Identity, labels, restart reconciliation |

**Forbidden**: `@juicesharp/rpiv-workflow/internal` (test-only by contract),
`/runner`, `/startup` internals beyond `registerLifecycle`, any deep import
(e.g. `.../events.js`, `.../lib/...`) — "Per-module deep imports are not
supported across the package boundary" (`docs/embedding.md`).

## `@carlitose86/pi-telegram-reactive` (v0.1.9) — allowed specifiers

| Specifier | Symbols used | Purpose |
|---|---|---|
| `@carlitose86/pi-telegram-reactive/delivery` | `sendTelegramView`, `editTelegramView`, `deleteTelegramView` + view/scope types | Outbound (D3) |
| `@carlitose86/pi-telegram-reactive/updates` | `registerTelegramUpdateHandler` + update/fence types | Inbound interception (D5) |
| `@carlitose86/pi-telegram-reactive/activity` | `registerTelegramActivityHandler` + event types | Live target resolution (`event.target`) (D4) |
| `@carlitose86/pi-telegram-reactive/outbound` | `recordTelegramRuntimeEvent` | Diagnostics (D8) |
| `@carlitose86/pi-telegram-reactive/status` | `registerTelegramStatusLineProvider` | Optional status row (D8) |

**Forbidden**: root import (extension composition root), `lib/*` (shipped but
out-of-contract: "Intentionally not exposed through a `./lib/*.ts` export
wildcard"), `globalThis.__piTelegramUpdateHandlerRegistry__` direct use (the
typed `/updates` API is preferred; the global is a zero-coupling fallback and
must not be needed), any `dist/` deep path.

## Host

| Specifier | Symbols | Purpose |
|---|---|---|
| `@earendil-works/pi-coding-agent` (peer) | Extension API (`pi.on("session_start"/"session_shutdown")`, extension default export) | Registration lifecycle (documented smoke-checklist pattern) |

## Enforcement

- **Static check (test)**: a vitest case scans `packages/rpiv-workflow-telegram-bridge/src/**` imports and asserts
  every cross-package specifier appears in the allow-list above (SC-007 gate).
- **Dependency review (Constitution quality gate)**: no `patch-package`, no
  `overrides`, no postinstall patches, no vendored copies of either package.
- **Version posture**: caret ranges on both upstreams; CI/job runs the bridge
  against unmodified published installs (SC-007).