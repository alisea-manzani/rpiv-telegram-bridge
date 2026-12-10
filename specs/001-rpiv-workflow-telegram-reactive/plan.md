# Implementation Plan: RPIV Workflow Telegram Bridge

**Branch**: `001-rpiv-workflow-telegram-reactive` | **Date**: 2026-12-08 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/001-rpiv-workflow-telegram-reactive/spec.md`; recorded stack choice `node-22/typescript/vitest` (from `.rpiv/artifacts/stack-ask/2026-12-08_17-09-41-b5f8/answer.json`; the dispatch-referenced `tech-stack.json` was not present in the feature dir — the recorded answer is authoritative per contracts/tech-stack-choice invariant 1).

## Summary

Build a standalone Pi extension ("the bridge") that makes rpiv workflow executions observable and interactable from Telegram, using **only documented public APIs** of `@juicesharp/rpiv-workflow` (v2.16.0) and `@carlitose86/pi-telegram-reactive` (v0.1.9).

- **Outbound (FR-001/011/012)**: register a lifecycle listener bundle via `registerLifecycle()` from `@juicesharp/rpiv-workflow/startup` — the documented "side-effect bridge" seam (12 events, throw-isolated, async-safe). Each event is rendered as an attributed view (run identity + stage identity header) and delivered through `sendTelegramView()` from `@carlitose86/pi-telegram-reactive/delivery`.
- **Inbound (FR-003)**: intercept raw updates via `registerTelegramUpdateHandler()` from `.../updates` with a strict allow-list (only messages referencing a known run binding are `"consume"`d; everything else `"pass"`es). Where an instance thread matches multiple live running bridge-spawned bindings (FR-002 multiplexing), `/cancel` follows the spec FR-003 disambiguation rule: unqualified `/cancel` is refused with a clarification listing the matching runs; `/cancel <runId8>` cancels exactly the identified run. Live text injection into a running workflow context is **not available in either package's public API** (see research.md D5); the bridge therefore implements interaction through the documented patterns it does own: cancellation via `AbortSignal` for bridge-spawned runs, reply-as-continuation via `resumeWorkflowByRunId` / `sessionPolicy: "continue"` + run name alias, and terminal "run has ended" responses (FR-012).
- **Isolation (FR-004)**: all state keyed by `runId`; a bridge-owned binding registry maps run ↔ Telegram target; no global bus, no catch-all handler.
- **Fault isolation (FR-005/006)**: every listener/handler body wrapped in a containment boundary that logs (run, stage, thread, cause) and surfaces via Telegram where a channel still exists; workflow outcome is never altered.
- **Config (FR-010)**: bridge-owned config file (enable/disable, target profile); when disabled or absent the extension is inert.

## Technical Context

**Language/Version**: TypeScript (ESM, `"type": "module"`) on Node 22 — recorded stack choice `node-22/typescript/vitest`.

**Primary Dependencies**:
- `@juicesharp/rpiv-workflow` ^2.16.0 — imports limited to public entry points: `.` (runWorkflow/runWorkflowByName/resume, budget), `/startup` (`registerLifecycle`), `/registration` (types, run readers). `/internal` is off-limits by contract.
- `@carlitose86/pi-telegram-reactive` ^0.1.9 — imports limited to the 5 `/api` membranes enumerated in `contracts/upstream-imports.md`: `/delivery`, `/updates`, `/activity`, `/outbound` (`recordTelegramRuntimeEvent`), `/status`. `lib/*` is out-of-contract.
- Peer: `@earendil-works/pi-coding-agent` (host Pi extension API: `pi.on("session_start"/"session_shutdown")`).

**Storage**: No database. In-memory binding registry + a bridge-owned JSON bindings file (under the agent dir) for restart reconciliation only (spec Assumptions: durable cross-machine state out of scope).

**Testing**: Vitest — unit (labeling, registry, containment), integration with injected failures (network-loss/delivery-error/malformed-update/unknown-thread), and a multi-run isolation test with at least three concurrent workflows (SC-002 bound; Constitution quality gates).

**Target Platform**: Pi coding agent host process (Linux/macOS), with the telegram-reactive extension connected in the same process.

**Project Type**: library/extension — a Pi companion extension, not a service or CLI.

**Performance Goals**: SC-005 (as restated in spec.md) — control/continuation interactions (`/cancel`, `/status`, resume-continuation acknowledgement/queueing) answered within 5 s of Telegram receipt under normal conditions; outbound is per-stage-boundary (not per-token), so throughput demands are low.

**Constraints**: Zero modifications to either upstream package (FR-007/SC-007); public-API-only imports (Constitution III); bridge failure must never alter workflow outcome (Constitution I, blocking gate).

**Scale/Scope**: Single Telegram chat, single supervising user, a handful of concurrent runs (design bounded at ≤10 concurrent run bindings; no fan-out).

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Gate | Status |
|---|---|---|
| I. Bridge Fault Isolation (blocking) | Every bridge callback throw-isolated; failures logged + surfaced; workflow outcome unchanged; mandatory fault-injection tests | **PASS by design** — lifecycle registry itself catches listener throws; bridge adds its own containment wrapper + mandatory injection tests |
| II. Context Isolation (blocking) | State keyed by run/stage identity; no global bus/catch-all; cross-thread leak tests mandatory | **PASS by design** — single `BindingRegistry` keyed by `runId`; inbound handler allow-lists per binding; multi-run isolation test with ≥3 concurrent runs mandatory (SC-002) |
| III. Upstream Immutability | Only the 3 rpiv entry points and the 5 telegram `/api` membranes enumerated in `contracts/upstream-imports.md`; no `lib/*`, no `/internal`, no patching | **PASS by design** — import contract enumerated in `contracts/upstream-imports.md`; dependency review gate in tests |
| IV. Reuse Before Reinvention | Use lifecycle observer, `/delivery`, `/updates`, resume/continue patterns before inventing anything | **PASS by design** — every mechanism maps to a documented surface; the two places where a public surface is absent (thread provisioning, live-context injection) are handled by *not inventing* — they degrade to documented patterns with written justification (research.md D4/D5) |
| V. Native Telegram Observability & Interaction (Run Granularity) | Each run observable with full attribution in the configured chat; binding granularity = finest the public API provides; inbound routed to owning run via documented surfaces | **PASS** per amended constitution (v2.0.0). Public API provides no thread provisioning per logical key; threads are bound to Pi instances, so v1 binds runs to instance-scope targets with full attribution and records the gap as an upstream feature request per FR-008. The amendment (Sync Impact Report in `.specify/memory/constitution.md`) replaced the unimplementable thread-per-stage mandate — no deviation is carried in plan text. |

Quality gates (Development Workflow section): fault-isolation testing, isolation testing, and upstream-immutability checking are all reflected in the test plan below and in `tasks` scope for `/speckit.tasks`.

No gate is violated → proceed.

## Project Structure

### Documentation (this feature)

```text
specs/001-rpiv-workflow-telegram-reactive/
├── plan.md              # This file
├── research.md          # Phase 0 output
├── data-model.md        # Phase 1 output
├── quickstart.md        # Phase 1 output
├── contracts/           # Phase 1 output
│   ├── bridge-config.md
│   ├── telegram-surface.md
│   └── upstream-imports.md
└── tasks.md             # Phase 2 output (/speckit.tasks — NOT this command)
```

### Source Code (workspace package `packages/rpiv-workflow-telegram-bridge/`)

```text
package.json             # pi.extensions -> ./src/index.ts; deps on both upstreams (peer: pi-coding-agent); declares pi.ambientObserver: true so SdkWorkflowHost keeps the bridge out of workflow child sessions (launcher-scoped)
tsconfig.json            # ESM, Node22, strict
src/
├── index.ts             # extension entry: wire on session_start / dispose on session_shutdown; a re-entered session_start disposes prior wiring before re-wiring; mid-sequence wiring failure disposes everything already registered
├── config.ts            # bridge-owned config load/validate (FR-010); inert when disabled/absent
├── registry.ts          # BindingRegistry: runId -> {chatId, threadId?, state}; persistence + restart reconciliation
├── labels.ts            # attribution header formatting (FR-011): workflow, runId (short), stage/unit identity
├── outbound.ts          # lifecycle event -> labeled view -> sendTelegramView; terminal notices (FR-012)
├── inbound.ts           # registerTelegramUpdateHandler: allow-list match, consume/pass, reply routing (D5)
├── control.ts           # bridge-owned run control: spawn (external trigger + AbortSignal), cancel, resume/continue
├── faults.ts            # containment wrapper: log (run/stage/thread/cause) + best-effort Telegram surfacing (FR-005/006)
└── runtime-events.ts    # recordTelegramRuntimeEvent diagnostics for /telegram-status
tests/
├── unit/                # labels, registry, config, inbound allow-list matching
└── integration/         # fault injection (SC-003), multi-run isolation ≥3 runs (SC-002), disabled-baseline (SC-006), import-surface check (SC-007)
```

**Structure Decision**: Single project (Option 1). The deliverable is one Pi extension package; no frontend/backend split, no mobile. **(superseded by the monorepo restructure)** The repo is now an npm-workspaces monorepo: the root `package.json` is a private aggregator, and this package lives at `packages/rpiv-workflow-telegram-bridge/` alongside the peer `packages/rpiv-ask-user-question-telegram-bridge/`.

## Complexity Tracking

> No constitution gate is violated. The former Principle V (thread-per-stage) conflict was resolved by constitutional amendment (v2.0.0, Sync Impact Report in `.specify/memory/constitution.md`), not by plan-text deviation. Rows below record the residual design decisions under the amended principle.

| Decision | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| Attributed multiplexing on instance thread(s) instead of dedicated per-run threads (amended Principle V) | pi-telegram-reactive binds threads to Pi instances and explicitly keeps thread provisioning private ("intentionally private", `docs/public-api.md`; `docs/architecture.md:381`). No public `createThread(key)` exists. | (a) One visible Pi instance per workflow run: the bridge cannot own instance lifecycle from inside one host process, threads are provisioned from Telegram by the operator, and spawning headless instances is a heavy new mechanism violating Principle IV's thin-bridge goal. (b) New thread-provisioning mechanism: forbidden by Principles III/IV, and would fork behavior upstream already owns. Chosen path: full attribution labeling (FR-011) + per-run status via `/status` rows + documented upstream feature request; revisit when upstream exposes thread provisioning. |
| No live text injection into a running workflow context (US2 scope reduction) | rpiv-workflow exposes no public ask-user/steering/injection API for in-flight runs; `sendUserMessage` is runner-confined; the execution-host provider slot is single-slot last-writer-wins and interposing it would displace rpiv-pi's host (hostile interception). | Inventing an injection channel (e.g. execution-host interposition or session-file writes) violates Principles III/IV. Chosen path: cancellation via owned `AbortSignal` for bridge-spawned runs, reply-as-continuation via documented resume/`sessionPolicy:"continue"` pattern, and clear terminal responses — all documented surfaces; live-injection recorded as upstream feature request per FR-008. |

## Post-Design Constitution Re-Check (after Phase 1)

Re-evaluated after research.md / data-model.md / contracts/ / quickstart.md:

- Principle I: `contracts/telegram-surface.md` and `faults.ts` design make containment the only legal callback shape; quickstart scenario V4 proves it. **PASS**.
- Principle II: `data-model.md` keys every record by `runId`; registry is the sole routing table; isolation test is a mandatory gate. **PASS**. (Wording note: Principle II's thread-mapping sentence was reconciled with amended Principle V by clarification amendment v2.0.1 in `.specify/memory/constitution.md` — the operative non-leaking MUST is now stated as run-identity routing with FR-003 disambiguation under instance-thread multiplexing; no gate weakened.)
- Principle III: `contracts/upstream-imports.md` enumerates the exact allowed import specifiers; a test asserts no other specifier appears in `packages/rpiv-workflow-telegram-bridge/src/`. **PASS**.
- Principle IV: no new mechanism introduced; both degradations are documented gaps, not inventions. **PASS**.
- Principle V: **PASS** under the amended constitution (v2.0.0, run granularity). The plan delivers run-level observability with full attribution and documented inbound interaction at instance-thread granularity — exactly what the amended principle requires; the upstream thread-provisioning gap is registered as a feature request per FR-008.

Gate outcome: **PASS (all five principles)** — plan may proceed to `/speckit.tasks`.