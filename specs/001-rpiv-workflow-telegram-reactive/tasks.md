# Tasks: RPIV Workflow Telegram Bridge

**Input**: Design documents from `/specs/001-rpiv-workflow-telegram-reactive/`

**Prerequisites**: plan.md (required), spec.md (required for user stories), research.md, data-model.md, contracts/

**Tests**: Included — plan.md Technical Context and its Constitution quality gates explicitly require Vitest unit tests (labeling, registry, containment), fault-injection integration tests (SC-003), multi-run isolation tests with at least three concurrent workflows (SC-002), and an import-surface check (SC-007).

**Organization**: Tasks are grouped by user story to enable independent implementation and testing of each story.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies)
- **[Story]**: Which user story this task belongs to (e.g., US1, US2, US3, US4)
- Include exact file paths in descriptions

## Path Conventions

Single project per plan.md Structure Decision: bare `src/` and `tests/` at repository root. **(corrected post-monorepo-restructure)** Both bridges are workspace packages: this package's code lives at `packages/rpiv-workflow-telegram-bridge/src/` and `packages/rpiv-workflow-telegram-bridge/tests/`; the repository root is a private npm-workspaces aggregator.

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Project initialization

- [X] T001 Create package.json for the bridge Pi extension per plan.md: ESM (`"type": "module"`), Node 22, `pi.extensions` → `./src/index.ts`, dependencies `@juicesharp/rpiv-workflow@^2.16.0` and `@carlitose86/pi-telegram-reactive@^0.1.9`, peer dependency `@earendil-works/pi-coding-agent`; no patch-package, no `overrides`, no postinstall patch machinery (Constitution III)
- [X] T002 [P] Create tsconfig.json (ESM, Node 22 target, `strict: true`) per plan.md Technical Context
- [X] T003 [P] Initialize Vitest in vitest.config.ts with `packages/rpiv-workflow-telegram-bridge/tests/unit/` and `packages/rpiv-workflow-telegram-bridge/tests/integration/` suites and a `test` script wired into package.json

**Checkpoint**: Project skeleton installs cleanly against unmodified published upstream installs.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Core infrastructure that MUST be complete before ANY user story is implemented

**⚠️ CRITICAL**: No user story work can begin until this phase is complete

- [X] T004 Implement bridge config load/validate in packages/rpiv-workflow-telegram-bridge/src/config.ts per contracts/bridge-config.md: two-location precedence (repo-local `<cwd>/.rpiv/telegram-bridge.json`, then agent-global `<agent-dir>/rpiv-telegram-bridge.json`); missing or unparseable file ⇒ disabled + one logged diagnostic (invariant I4); schema fields per data-model.md `BridgeConfig` — `enabled` (required; `false`/missing ⇒ inert, invariant I2), `targetProfile` (optional, validated read-only against documented stable keys of telegram.json per invariant I3), `chatId` (optional), `spawn.enabled` (default `false`), `spawn.maxConcurrent` (default 3; task-specific narrowing: hard cap 10 per data-model.md `BridgeConfig.spawn.maxConcurrent` and design bound), `logLevel` (`info|warn|error`, default `info`); reject any secret-like field (invariant I1); unknown keys ⇒ logged warning, not fatal
- [X] T005 Implement BindingRegistry in packages/rpiv-workflow-telegram-bridge/src/registry.ts per data-model.md `WorkflowRunBinding`: keyed by `runId` only (Constitution II — the only legal key); `state` enum `running|completed|cancelled|failed|ended-unknown` with the data-model.md transition table (onWorkflowEnd success/cancel/error → completed/cancelled/failed; shutdown without end → ended-unknown; resume accepted → new runId with continuation link); `target` `{chatId, threadId?}` never guessed by name; `origin` enum `observed|bridge-spawned`; memory-only `spawnSignal` and `pendingContinuations`; `lastError` `{cause, ts}`
- [X] T006 Implement registry persistence + restart reconciliation in packages/rpiv-workflow-telegram-bridge/src/registry.ts: persist only non-secret fields `{runId, workflow, runName, cwd, state, target, origin}` to `<agent-dir>/rpiv-telegram-bridge/bindings.json` (bridge-managed runtime state per contracts/bridge-config.md; no signals, no message content); on load, reconcile via public readers `resolveRun`/`readLastStage` from `@juicesharp/rpiv-workflow/registration` — retire terminally-recorded bindings, mark non-terminal ones `ended-unknown`, drop stale targets (never route into them), delete the file wholesale when stale beyond reconciliation (data-model.md `WorkflowRunBinding` persistence rules)
- [X] T007 Implement containment wrapper in packages/rpiv-workflow-telegram-bridge/src/faults.ts per data-model.md `FailureRecord` and contracts/telegram-surface.md Failure surfacing: log a FailureRecord (`ts`, `runId?`, `workflow?`, `stage?`, `threadId?`, `cause` — cause never includes user message content) and attempt exactly one best-effort Telegram notice through a different scope (target→instance fallback; `sink` enum `log|telegram|both|dropped`, `dropped` = log-only); never retry in a loop; rethrow nothing into upstream code — the wrapper is the only code path allowed to swallow bridge errors
- [X] T008 Implement attribution header formatting in packages/rpiv-workflow-telegram-bridge/src/labels.ts per contracts/telegram-surface.md Message format: stage-scoped `[rpiv | <workflow> | run <runId8> | stage <stageNumber>:<name>]` and run-scoped `[rpiv | <workflow> | run <runId8>]`; `runId8` = first 8 chars of runId (display only); `runName` (when set) augments the workflow label; terminal notices `✅ run completed`, `⛔ run cancelled`, `❌ run failed: <cause>`, `⏹ run ended (bridge restarted)` (FR-011/SC-004, FR-012)
- [X] T009 [P] Add upstream import-surface test in packages/rpiv-workflow-telegram-bridge/tests/integration/import-surface.test.ts: vitest case scans all cross-package import specifiers in `packages/rpiv-workflow-telegram-bridge/src/**` and asserts each appears in the allow-list of contracts/upstream-imports.md (rpiv: `.` , `/startup` restricted to `registerLifecycle`, `/registration`; telegram: `/delivery`, `/updates`, `/activity`, `/outbound`, `/status`; host peer only) and that no forbidden specifier appears (`/internal`, `lib/*`, root telegram import, `globalThis.__piTelegramUpdateHandlerRegistry__`, dist deep paths); assert package.json has no patch/override machinery (SC-007 gate, Constitution III)

**Checkpoint**: Foundation ready — config, registry, labels, and containment available to all stories.

---

## Phase 3: User Story 1 — Observe Workflow Activity from Telegram (Priority: P1) 🎯 MVP

**Goal**: Every message produced inside workflow agent contexts is forwarded to Telegram, attributed to its workflow/run/stage, with run lifecycle state reflected in the thread (FR-001, FR-011, FR-012 outbound half).

**Independent Test**: Start a workflow that executes at least one stage and verify its messages appear attributed in the configured Telegram chat while the workflow runs and completes normally, with no reply interaction involved (quickstart scenario V1).

### Tests for User Story 1

- [X] T010 [P] [US1] Unit tests for attribution labeling in packages/rpiv-workflow-telegram-bridge/tests/unit/labels.test.ts: run-scoped and stage-scoped header shapes, runId8 truncation, runName augmentation, terminal notice strings (covers data-model.md `BridgedMessage` attribution triple + `stage`/`unit` refs)
- [X] T011 [P] [US1] Unit tests for registry lifecycle transitions in packages/rpiv-workflow-telegram-bridge/tests/unit/registry.test.ts: FR-012 state mapping (success→completed, cancel→cancelled, error→failed, shutdown-without-end→ended-unknown) and the no-liveness-after-terminal drop rule from data-model.md `WorkflowRunBinding`

### Implementation for User Story 1

- [X] T012 [US1] Implement the outbound pipeline in packages/rpiv-workflow-telegram-bridge/src/outbound.ts (depends on T005, T007, T008): register a lifecycle listener bundle via `registerLifecycle()` from `@juicesharp/rpiv-workflow/startup` (research D1); render each lifecycle event as a `BridgedMessage` per data-model.md (`Output` envelope rendering for body; bridge never truncates itself — chunking delegated to the delivery layer; text views only, artifacts as references per Gap G4); send via `sendTelegramView()` from `@carlitose86/pi-telegram-reactive/delivery` with scope `{kind:"target", target}` when the binding target is resolved (from `/activity` targets, research D4), otherwise `{kind:"instance"}`; capture the delivery handle from the send result into `BridgedMessage.viewHandle` and apply its data-model.md lifecycle rules — edit-on-retry / delete-on-supersede, generation-bound, and on staleness re-send fresh and log; wrap every listener body in packages/rpiv-workflow-telegram-bridge/src/faults.ts containment; drop-and-log in-flight messages after a terminal notice (data-model.md invariant)
- [X] T013 [US1] Add terminal-notice emission and delivery-failure surfacing to packages/rpiv-workflow-telegram-bridge/src/outbound.ts (depends on T012): emit the data-model.md terminal notices on run end; on a `{ok:false, reason}` delivery result, create a FailureRecord and attempt one fallback-scope notice (target→instance), honoring `BridgedMessage.viewHandle` semantics on retry paths (edit-on-retry when the handle is still generation-current; re-send and log when stale, per data-model.md), never loop-retry, never propagate (FR-005/FR-006); on terminal delivery failure against a resolved `target`, retire the binding's stale `target` (set absent) so it is never routed into again, log the lost channel, and degrade subsequent delivery to instance scope where available (spec edge case: bound thread target manually deleted/archived while the workflow is still running — mid-session counterpart of T006's restart reconciliation)
- [X] T014 [US1] Wire the extension entry in packages/rpiv-workflow-telegram-bridge/src/index.ts (depends on T004, T006, T012): `pi.on("session_start")` — load config; if disabled/absent register zero listeners, zero update handlers, write zero files (contracts/bridge-config.md I2); if enabled reconcile the registry (T006) and register the lifecycle bundle; `pi.on("session_shutdown")` — flush registry persistence

**Checkpoint**: User Story 1 fully functional and testable independently — one-way observation with attribution.

---

## Phase 4: User Story 4 — Bridge Failures Never Disrupt Workflows (Priority: P1)

**Goal**: Every bridge failure class (network loss, malformed inbound, unknown thread, delivery error, misconfiguration) is contained, logged with diagnostic context, and surfaced where a channel exists; workflow outcomes never change (Constitution I, blocking gate).

**Independent Test**: Inject each failure class and verify the workflow completes with the unchanged outcome it would have without the bridge, and the failure appears in the log (quickstart scenario V4 — mandatory gate).

### Tests for User Story 4

- [X] T015 [US4] Integration test in packages/rpiv-workflow-telegram-bridge/tests/integration/fault-injection.test.ts: `sendTelegramView` returning `{ok:false}` — workflow outcome unchanged, FailureRecord logged with run/stage/thread/cause, exactly one fallback notice attempted, no retry loop; after terminal delivery failure to a resolved target, assert the binding's stale `target` is retired, the lost channel is logged, and subsequent messages deliver at instance scope (spec edge case: thread target deleted/archived mid-run)
- [X] T016 [US4] Integration test in packages/rpiv-workflow-telegram-bridge/tests/integration/fault-injection.test.ts: a lifecycle listener body throws inside the bridge — containment wrapper swallows, creates the FailureRecord, and rethrows nothing into upstream code; workflow completes normally
- [X] T017 [US4] Integration test in packages/rpiv-workflow-telegram-bridge/tests/integration/fault-injection.test.ts: malformed inbound update and message for an unknown thread — handler returns `"pass"` unconditionally per contracts/telegram-surface.md Inbound, no workflow or host process affected, update acknowledged/ignored with a log entry

**Checkpoint**: US4 mandatory fault-isolation gate proven; bridge is safe to extend.

---

## Phase 5: User Story 2 — Control and Interact with a Workflow from Telegram (Priority: P2)

**Goal**: Inbound Telegram messages from bound threads are routed back to the corresponding run via the documented patterns the bridge owns — cancel (owned AbortSignal), resume/continue, status, terminal "run has ended" responses — with no injection into live contexts (Gap G2) and no cross-thread leakage.

**Independent Test**: Run a workflow, send commands from its bound target (`/cancel`, `/status`, free text), and verify each action hits only the target workflow's run — nothing else — including the terminal-run response path (quickstart scenario V3).

### Tests for User Story 2

- [X] T018 [P] [US2] Unit tests for inbound allow-list matching and intent parsing in packages/rpiv-workflow-telegram-bridge/tests/unit/inbound.test.ts, covering data-model.md `InboundMessage` routing rules and contracts/telegram-surface.md Command grammar: exact `threadId` match ⇒ `"consume"` else unconditional `"pass"`; `cancel` only on `origin: bridge-spawned` + `state: running`; **FR-003 disambiguation under thread multiplexing**: with two bridge-spawned running bindings on one `threadId`, unqualified `/cancel` resolves to no binding (clarification reply listing candidates, nothing cancelled) and `/cancel <runId8>` resolves to exactly the identified binding (unknown token → error reply); `resume-continue` on terminal binding queues continuation, on running binding answers a status note (no injection); `start` intent parsed for `/start <name>` from a bound target (data-model.md routing rule 4, FR-013); `updateId` dedup; every `"consume"` logged with runId + intent; **SC-005 latency gate** (fakes/mock timers, elapsed-time bound): `/cancel` confirmation, `/status` reply, and resume-continuation acknowledgement/queueing each resolve within the 5 s budget from Telegram receipt — the measurable criterion is asserted, not just documented in prose

### Implementation for User Story 2

- [X] T019 [US2] Implement inbound interception in packages/rpiv-workflow-telegram-bridge/src/inbound.ts (depends on T005, T007): `registerTelegramUpdateHandler()` from `@carlitose86/pi-telegram-reactive/updates`; inspect `update.message?.message_thread_id` against live bindings' resolved `target.threadId`; resolve the owning binding(s) per data-model.md routing rules including the FR-003 disambiguation rule when one `threadId` matches multiple live running bridge-spawned bindings (unqualified `/cancel` → clarification, `/cancel <runId8>` → exactly one); return `"consume"`/`"pass"` promptly and hand processing to an async queue bounded by the execution fence (`signal`, `generation`, `assertCurrent()`) — stale generation aborts silently with no delivery; wrap the handler body in packages/rpiv-workflow-telegram-bridge/src/faults.ts containment
- [X] T020 [US2] Implement command grammar handling in packages/rpiv-workflow-telegram-bridge/src/inbound.ts (depends on T019): `/cancel` — abort the owned `AbortSignal` for the uniquely matching bridge-spawned running binding, or for the run identified by `/cancel <runId8>` when multiple bridge-spawned running bindings share the thread (ambiguous unqualified `/cancel` → reply listing candidates, cancel nothing — spec FR-003 / data-model.md routing rule 3), otherwise reply "this run was not started by the bridge; cancellation is unavailable" (Gap G2/G7); `/status` — reply binding state, workflow, runName, lastError; free text on terminal bindings — queue continuation in `pendingContinuations`; free text on running bindings — reply run-is-live status note stating live injection is unavailable (Gap G2); `/start <name>` (intent `start`) dispatched to the spawning control path per data-model.md routing rule 4 (implementation in T024); plain text only, no buttons/generative apps (v1 scope)
- [X] T021 [US2] Implement reply-as-continuation for ended runs in packages/rpiv-workflow-telegram-bridge/src/control.ts (depends on T019, T020): on configured resume target, resume via `resumeWorkflowByRunId` from `@juicesharp/rpiv-workflow` root using `sessionPolicy: "continue"` + run name alias (research D5); else reply "captured — run has ended"; enforce terminal clarity invariant I3 (after a terminal notice, no message implying liveness for that runId); SC-005 as restated in spec.md (control/continuation interactions — `/cancel` confirmation, `/status` reply, resume-continuation acknowledgement/queueing — answered within 5 s of Telegram receipt) is gated by the T018 latency assertion, not merely asserted in prose

**Checkpoint**: US2 complete — two-way interaction on documented surfaces only.

---

## Phase 6: User Story 3 — Multiple Workflows Coexist in One Chat (Priority: P2)

**Goal**: Several concurrent workflows (and their stages) communicate independently in the same chat; every message is attributable and no content crosses workflow, stage, or run boundaries (FR-004, FR-009, Constitution II).

**Independent Test**: Launch at least three concurrent workflows with overlapping stages and verify every delivered message carries its own workflow/run/stage attribution with no content crossing run boundaries, in order, end to end (quickstart scenario V2).

### Tests for User Story 3

- [X] T022 [P] [US3] Integration test for concurrent-run isolation in packages/rpiv-workflow-telegram-bridge/tests/integration/isolation.test.ts: two (then three) concurrent workflows with overlapping stages — assert zero cross-workflow/stage leakage, per-message attribution present, per-thread ordering preserved end to end (SC-002 mandatory gate); also assert message-set completeness per run (SC-001): producer-side lifecycle-event count for each run equals the delivered attributed message count for that run — no silent drops under a healthy connection

### Implementation for User Story 3

- [X] T023 [US3] Extend packages/rpiv-workflow-telegram-bridge/src/outbound.ts and packages/rpiv-workflow-telegram-bridge/src/registry.ts for multi-run handling (depends on T012, T014; test-first with T022): registry supports up to 10 concurrent bindings (design bound) all keyed by `runId`; every message carries its stage-scoped attribution header so workflow + stage identity is distinguishable within the shared thread (FR-011/SC-004); a completed run's thread history remains intact and labeled, with the terminal notice marking run end; replies in one thread never reach another run's context

**Checkpoint**: US3 complete — native multi-run Telegram interface behavior verified.

---

## Phase 7: Polish & Cross-Cutting Concerns

- [X] T024 Implement bridge-spawn run control in packages/rpiv-workflow-telegram-bridge/src/control.ts (depends on T021): handle `InboundMessage.intent = "start"` (`/start <name>`) per data-model.md routing rule 4, gated on config `spawn.enabled` and concurrency `< spawn.maxConcurrent` (self-mutex, Gap G6); fail closed per FR-013 — when disabled or at the concurrency bound, the command is answered with an in-thread reply and no workflow is started; spawn via `runWorkflowByName` with trigger `{kind:"external", source:"telegram", ref: chatId}` and an owned `AbortSignal`; create the `bridge-spawned` binding (research D6; FR-013)
- [X] T025 [P] Implement bridge diagnostics in packages/rpiv-workflow-telegram-bridge/src/runtime-events.ts (depends on T014): `recordTelegramRuntimeEvent()` from `@carlitose86/pi-telegram-reactive/outbound` for bridge lifecycle events visible via `/telegram-status`; optional status row `rpiv-bridge: N run(s) active` via `registerTelegramStatusLineProvider` from `.../status`, config-gated (research D8; FR-006/FR-008 diagnostics duty); wire into packages/rpiv-workflow-telegram-bridge/src/index.ts
- [X] T026 [P] Add disabled-baseline integration test in packages/rpiv-workflow-telegram-bridge/tests/integration/disabled-baseline.test.ts (depends on T014; SC-006, quickstart V5): with `enabled:false` or missing config, zero listeners/handlers registered, zero files written, and workflow behavior indistinguishable from the no-extension baseline
- [X] T027 [P] Add restart-reconciliation integration test in packages/rpiv-workflow-telegram-bridge/tests/integration/restart.test.ts (depends on T006, T014; quickstart V6): persisted bindings reconcile on session_start — terminal runs retired, non-terminals marked `ended-unknown` with one `⏹ run ended (bridge restarted)` notice, stale bindings dropped and never routed into
- [X] T028 [P] Write README.md: install/setup instructions, config schema reference (from contracts/bridge-config.md), the consolidated upstream gap register (research.md, per FR-008 written-justification requirement — thread provisioning and live-injection feature requests), and pointer to quickstart.md validation scenarios
- [X] T030 [P] Unit tests for FR-013 `/start` gating and fail-closed behavior in packages/rpiv-workflow-telegram-bridge/tests/unit/spawn.test.ts (depends on T024): `spawn.enabled=false` ⇒ in-thread refusal reply and no workflow started; at `spawn.maxConcurrent` bridge-spawned running bindings ⇒ in-thread refusal reply and nothing started; enabled and below the bound ⇒ spawn through the control path and register the `bridge-spawned` binding with its owned `AbortSignal` (data-model.md routing rule 4; FR-013 fail-closed requirement)
- [X] T029 Run the full quality-gate suite (depends on all prior tasks, incl. T030): `vitest` all green including the mandatory gates — fault injection (T015–T017), concurrent isolation (T022), import surface (T009), spawn gating (T030); verify bridge runs against unmodified published upstream installs (SC-007)

**Checkpoint**: All phases complete; bridge shippable per plan.md quality gates.

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: no dependencies — start immediately
- **Foundational (Phase 2)**: depends on Setup — BLOCKS all user stories
- **US1 (Phase 3)**: after Foundational — the MVP increment
- **US4 (Phase 4)**: after Foundational; its tests inject into the US1 outbound pipeline, so T015/T016 additionally require T012/T013
- **US2 (Phase 5)**: after Foundational only — inbound path is independent of the outbound pipeline (shares registry/labels/faults)
- **US3 (Phase 6)**: after US1 (extends the outbound pipeline)
- **Polish (Phase 7)**: after the stories they touch — T024 after US2, T025–T027 after T014

### User Story Dependency Graph

```text
Setup ──▶ Foundational ──┬─▶ US1 (MVP) ──┬─▶ US4 (fault tests ride the outbound pipeline)
                         │               └─▶ US3 (multi-run outbound)
                         └─▶ US2 (inbound — independent of US1)
All stories ──▶ Polish
```

### Parallel Opportunities

- Phase 1: T002, T003 parallel with each other (after T001)
- Phase 2: T009 parallel with T004–T008 (test-only, different file)
- US1: T010 ∥ T011; US4: T015–T017 serialized (all three write packages/rpiv-workflow-telegram-bridge/tests/integration/fault-injection.test.ts — [P] requires different files); US2/US3 test tasks parallel with their own implementation start
- US1 stream and US2 stream run independently after Foundational
- Phase 7: T025 ∥ T026 ∥ T027 ∥ T028; T030 after T024 (different file, may run parallel with T025–T028)

### Implementation Strategy

**MVP scope**: Phase 1 + Phase 2 + Phase 3 (T001–T014) — outbound observation with attribution, which solves the core problem (workflow-context messages invisible to Telegram). Immediately follow with the US4 mandatory fault-isolation gate (Constitution I is blocking), then US2, US3, and polish.

**Incremental delivery**: each phase is a complete independently-testable increment, validated through its checkpoint and the matching quickstart scenario (V1 outbound, V4 faults, V3 inbound, V2 concurrency, V5 disabled baseline, V6 restart, V7 immutability).

---

## Notes

- [P] tasks = different files and no dependency on incomplete tasks
- Test tasks are included because plan.md's Technical Context and Constitution quality gates explicitly mandate them (fault isolation, isolation, upstream immutability)
- Gap G2 (no live context injection) and instance-granularity thread binding (amended Principle V, constitution v2.0.0) are upstream gaps: tasks implement the documented degradations (cancel/resume/continue, attributed multiplexing), never new bridging mechanisms (FR-008)
- Every task cites data-model.md entity fields where constraints are canonical; constraints are not restated beyond task-specific narrowing (e.g., `spawn.maxConcurrent` cap 10)
---

## Phase 8: Convergence

**Purpose**: Close gaps found by converge assessment of the assembled extension (production wiring, diagnostic completeness, artifact-vs-code divergences). No constitution MUST violation (no CRITICAL findings).

- [X] T031 Wire the bridge-spawn claim path into production and unblock the inbound queue during a spawned run: in packages/rpiv-workflow-telegram-bridge/src/index.ts pass `claimSpawn: (runId) => control.claimSpawnSignal(runId)` into the `OutboundPipeline` deps (construct `RunControl` before the pipeline) so an external-triggered run is claimed as `bridge-spawned` with its owned `AbortSignal` while live, and stop awaiting full-run completion inside the serialized inbound queue (reply `✅ started` / hand off before the run settles) so `/cancel` finds a cancellable `bridge-spawned`+`running` binding mid-run and other threads' `/cancel`/`/status`/resume acks are not delayed (SC-005); add a wiring-level test through `createBridgeSession` with an external-triggered run (FR-013/US2-AC1/FR-003, partial)
- [X] T032 Populate `FailureRecord` diagnostic context for unexpected listener/handler throws: in packages/rpiv-workflow-telegram-bridge/src/outbound.ts `guarded` and the top-level wrapper in packages/rpiv-workflow-telegram-bridge/src/inbound.ts, extract `runId`/`workflow`/`stage`/`threadId` from the lifecycle event context instead of passing `{}` to `faults.contain`, so every contained failure logs run/stage/thread/cause per FR-006 (FR-006 / Constitution I, partial)
- [X] T033 Resolve the inert `targetProfile` config field: either consume it in outbound target resolution or mark it reserved (parse-only) in contracts/bridge-config.md and README config reference, so accepted config is not dead (plan: T004 / data-model.md BridgeConfig invariant I3, partial)
- [X] T034 Wrap the two remaining unwrapped callbacks in containment: the `registerTelegramActivityHandler` body in packages/rpiv-workflow-telegram-bridge/src/index.ts and the `pi.on("session_start")` handler (try/catch around `createBridgeSession`), matching the universal-containment pattern of FR-005 (FR-005 / Constitution I, partial)
- [X] T035 Implement the data-model resume transition details: set `continuationOf` on the resumed run's binding (currently never assigned) and use a fresh `AbortSignal` for `resumeWorkflowByRunId` instead of the possibly-already-aborted `spawnSignal`, so resume of a cancelled bridge-spawned run can actually succeed (data-model.md WorkflowRunBinding transition table, partial)
- [X] T036 Fix the dedup fallback key in packages/rpiv-workflow-telegram-bridge/src/inbound.ts: when the execution fence is absent, bypass dedup instead of sharing the `-1` bucket that marks the first matched update seen and later fence-less updates as duplicates (contracts/telegram-surface.md Inbound dedup rule, partial)
- [X] T037 Add packages/rpiv-workflow-telegram-bridge/tests/unit/config.test.ts covering loadBridgeConfig precedence (repo-local then agent-global), unparseable ⇒ disabled + diagnostic, secret-like field rejection, unknown-key warnings, and spawn bound narrowing (cap 10), matching the plan's enumerated unit-test layout (plan: Project Structure packages/rpiv-workflow-telegram-bridge/tests/unit, partial)
