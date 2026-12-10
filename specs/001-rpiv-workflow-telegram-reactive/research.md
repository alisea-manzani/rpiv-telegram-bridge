# Phase 0 Research: RPIV Workflow Telegram Bridge

**Date**: 2026-12-08 | **Branch**: `001-rpiv-workflow-telegram-reactive`

All findings below were verified against the installed packages:
`/root/.pi/agent/npm/node_modules/@juicesharp/rpiv-workflow/` (v2.16.0) and
`/root/.pi/agent/npm/node_modules/@carlitose86/pi-telegram-reactive/` (v0.1.9).

Technical Context had **no NEEDS CLARIFICATION markers** (stack was pre-recorded:
`node-22/typescript/vitest`). Research tasks therefore came from: each dependency's
best-practice usage, and each integration's documented patterns.

---

## D1 — How does the bridge observe workflow runs?

**Decision**: `registerLifecycle(listeners)` from `@juicesharp/rpiv-workflow/startup`.

**Rationale**: This is the package's documented "side-effect bridge" seam
(`docs/embedding.md` §"Cross-package lifecycle", lines 251–310): *"When another
extension needs to observe every workflow run in the process — an overlay widget,
a metrics emitter, a side-effect bridge — register a listener bundle at extension
load."* 12 events (`events.ts:171–227`): `onWorkflowStart`, `onStageStart`,
`onStageEnd(stage, output, ctx)`, `onStageRetry`, `onStageError`, `onRoute`,
`onLoopStart`, `onUnitStart`, `onUnitEnd`, `onUnitHalt`, `onLoopCap`,
`onWorkflowEnd(result, ctx)`. Semantics that directly serve the constitution:

- Listener throws are caught and surfaced via `ctx.ui.notify(..., "warning")` — **never halt the run** (Principle I support, upstream-side).
- Callbacks may be async; the runner awaits them (back-pressure without new bridge machinery).
- Registry is anchored on `Symbol.for("@juicesharp/rpiv-workflow:lifecycle")` so duplicate module instances share one registry; registration returns a disposer (clean teardown, FR-010 disabled path).
- Events fire after their JSONL row lands on disk — bridge can safely read persisted state.

Identity for attribution (FR-011) is fully public via `LifecycleContext`
(`events.ts:41–49`): `{ cwd, runId, workflow, totalStages, trigger, state }`, plus
`StageRef { name, stageNumber, skill }` and `UnitEvent { role, index, unitId?, label, skill }`.

**Alternatives considered**:
- `/internal` exports — explicitly test-only ("NOT part of the authoring or embedding contract"); violates FR-007/Constitution III. Rejected.
- Polling run JSONL files under `.rpiv/workflows/runs/` — reinvention, racy, and row layout is runner-owned; rejected under Principle IV.
- telegram-reactive `/activity` events — describe the **host Pi instance's** agent runs, not rpiv runs; useful only for target resolution (see D4), not as the observation source.

## D2 — What payload does the bridge forward per event?

**Decision**: Forward the structured `Output` envelope carried by
`onStageEnd`/`onUnitEnd` (`{ kind, artifacts, data, meta }`, `output.ts:41–47`)
plus event-level status lines; render artifacts by kind (`fs` paths, `url`,
`inline` bytes as text, `opaque` ids as references). ~~Use `summarizeRun`
(public `/registration` reader) for terminal recaps on `onWorkflowEnd`.~~
**(corrected post-implementation)** Terminal recaps were never implemented:
the `onWorkflowEnd` terminal notice is a one-line `labels.ts` rendering
(`❌ run failed: <cause>` etc.); `summarizeRun` remains permitted by
contracts/upstream-imports.md but is unused.

**Rationale**: Lifecycle events intentionally carry validated stage outputs, not
raw assistant transcripts (Gap: no per-message/per-token stream exists publicly;
child session files are referenced opaquely via `SessionRef.file` and their layout
helpers are test-only). Spec FR-001 says "messages produced in workflow execution
contexts (stages, agents, child sessions)" — the public contract defines the
message granularity of a workflow context as its stage/unit outputs; forwarding
those with full attribution satisfies SC-001/SC-004 at the granularity the
upstream contract exposes.

**Alternatives considered**:
- Reading child session transcript files — internals/out-of-contract; rejected (FR-007).
- `transcript.ts` `readBranch` / audit layer — not exported publicly (only the `BranchEntry` type is); rejected.

## D3 — How does the bridge send to Telegram?

**Decision**: `sendTelegramView(view, { scope })` from
`@carlitose86/pi-telegram-reactive/delivery`, with scope `{ kind: "instance" }`
by default and `{ kind: "target", target: {chatId, threadId?} }` when a binding
resolves to a live thread. Bridges author its own attribution header into
`view.text` (FR-011); chunking/parse-modes are handled by the delivery layer
(reuses existing conventions per spec Assumptions — no new bridge-local chunker).

**Rationale**: `/delivery` is the documented public programmatic outbound path
(`docs/delivery.md`): logical multi-chunk handles, balanced HTML/markdown/plain
splitting, structured `{ok, reason}` failures (`target-unauthorized`,
`stale-handle`, …) — structured failures are exactly what FR-006 containment
needs. Handles are generation-bound (stale after reload) → bridge rebuilds
bindings at `session_start` (data-model: reconciliation).

**Alternatives considered**:
- `telegram_message` agent tool with `thread=` — model-facing tool, not a JS API; not callable from bridge code. Rejected.
- `/outbound` transform bus — rewrites the default Pi path's content; not a send API. Rejected.
- Media/artifact send — explicitly deferred upstream ("companion JavaScript has no general file/media send contract"); `fs`/`url` artifacts are forwarded as text references. Documented limitation, not a gap the bridge may paper over.

## D4 — How does thread mode map onto workflow runs? (Principle V tension)

**Decision**: **Attributed multiplexing onto instance-bound thread(s)**, with a
bridge-owned binding registry keyed by `runId`. The bridge resolves concrete
live targets from `/activity` event targets (`event.target {chatId, threadId?}`,
frozen per activity) and `/delivery` results — never by thread name (name
matching is a model-tool feature that "fails closed"). Per-run visibility is
additionally offered via `/status` rows (`registerTelegramStatusLineProvider`).
The thread-provisioning gap is recorded as an upstream feature request per
FR-008/Principle IV written-justification duty.

**Rationale**: pi-telegram-reactive binds threads to **Pi instances/sessions**,
not logical keys (`README.md:64,109,253–263`; `docs/multi-instance-bus.md`).
Thread provisioning (createForumTopic, naming, A–Z slots, teardown) is explicitly
"intentionally private" (`docs/public-api.md`; `docs/architecture.md:381`). No
public `createThread(key)`/`deleteThread(id)` exists in any `/api` membrane
(verified by export-list grep). There is also no public thread enumeration.
Therefore one-thread-per-run is not buildable on public surfaces; the only
publicly legal granularity is one thread per live Pi instance, with
message-level attribution (which FR-011 already requires and the spec's
edge-case section anticipates: "Workflow threads remain clearly distinguishable").

**Alternatives considered**:
- One visible Pi instance per workflow run (each auto-gets a thread): bridge cannot own instance lifecycle from inside a host process; threads are provisioned from Telegram by the operator; spawning headless instances is a heavy new mechanism (Principle IV violation) with its own fault surface (Principle I risk). Rejected — recorded in Complexity Tracking.
- New bridge-local thread provisioning: forbidden by Principles III/IV without constitution amendment; would fork upstream-owned behavior. Rejected.
- Waiting for upstream: not a plan; the feature request is recorded, v1 ships multiplexing.

## D5 — How do inbound Telegram messages reach workflow contexts?

**Decision**: Two-layer, public-surfaces-only:

1. **Interception**: `registerTelegramUpdateHandler` from
   `@carlitose86/pi-telegram-reactive/updates`. Handlers see every raw update
   before default routing and return `"consume"` (skip default routing) or
   `"pass"`. The bridge filters on `update.message?.message_thread_id` against
   its binding registry; **unknown thread → always `"pass"`** (never swallow
   main-conversation traffic; FR-004/edge-case "main-context behavior is
   unchanged"). Execution fence (`signal`, `updateId`, `generation`,
   `assertCurrent()`) provides cancellation; handlers must return promptly, so
   heavy work is queued asynchronously inside the bridge.
2. **Delivery into rpiv**: the public API has **no in-flight injection** into a
   running workflow context (exhaustive search: no ask-user, pending-input,
   steering, or message-injection API; `sendUserMessage` is confined to
   `withSession` callbacks; `registerWorkflowExecutionHost` is a single-slot,
   last-writer-wins registry with no disposer — interposing would displace
   rpiv-pi's `SdkWorkflowHost`, i.e. hostile interception). The bridge
   therefore implements interaction through documented patterns only:
   - **Cancel**: for runs the bridge itself spawned programmatically
     (`runWorkflow`/`runWorkflowByName` with its own `AbortSignal`), an inbound
     cancel command aborts that run (Gap #7: no cancel-by-id exists; owned
     signal is the documented control).
   - **Reply-as-continuation**: for finished/failed runs, replies are captured
     and applied via `resumeWorkflowByRunId` + run `name` alias +
     `sessionPolicy: "continue"` — the documented conversation-continuation
     pattern (`workflow-authoring.md` ~line 545).
   - **Terminal response**: messages to ended runs get a clear "run has ended"
     reply in-thread (FR-012, US2 scenario 3) via `/delivery`.

**Rationale**: FR-003's letter ("route inbound back to the corresponding rpiv
context") cannot be met for *in-flight* contexts on public surfaces; the
constitution's Reuse-before-Reinvention and Immutability principles outrank a
literal reading (Governance: constitution wins). This design meets the user
value — interact with individual workflows from their threads — through
cancellation and continuation, and records live-injection as the upstream gap
it is (FR-008 written justification).

**Alternatives considered**:
- `ctx.enqueuePrompt` (`/commands`, `/sections`): reaches only the *current
  instance's session* queue — that is the host conversation, not a workflow
  context; using it would cross context boundaries (Principle II violation). Rejected.
- Execution-host interposition: hostile, undocumented, displaces rpiv-pi. Rejected.
- Writing into child session files: out-of-contract internals. Rejected.

## D6 — Run spawning and serialization

**Decision**: The bridge MAY spawn runs programmatically via
`runWorkflowByName(cwd, name, { trigger: { kind: "external", source: "telegram",
ref: chatId, meta }, name, signal })` (public `.` entry). `RunTrigger.meta` is
the documented open payload escape-hatch for bridge context. The bridge
**serializes its own spawns** (Gap #6: "no process-wide run mutex — external
trigger sources must gate their own spawning"; Pi is single-active-session).
Concurrency cap and queue live in `control.ts` (≤10 concurrent bindings).

**Rationale**: Owning the spawn gives the bridge the `AbortSignal` (the only
public control handle) and the trigger metadata for attribution. Runs started
outside the bridge are observation-only (no cancel, continuation replies only).

**Alternatives considered**: Unbounded spawn-on-message — rejected; violates the
documented gating requirement and risks host-session contention.

## D7 — Configuration (FR-010)

**Decision**: Bridge-owned config file (e.g. `~/.pi/agent/rpiv-telegram-bridge.json`
or repo-local `.rpiv/telegram-bridge.json`): `{ enabled: boolean, targetProfile?: string,
chatId?: string, spawn?: { enabled, maxConcurrent }, logLevel }`. Secrets are never
in it — the bot token stays in telegram-reactive's own `telegram.json` (env-reference
support already exists there); the bridge only reads documented stable keys
(profile name, `allowedUserId`) for target validation. Optional Settings UI via
`/sections` (`TelegramSectionSettingsRegistration`) for enable/disable toggling.

**Rationale**: Config mutation of `telegram.json` is explicitly deferred upstream
("Companions own their configuration and Settings state") — bridge config must be
bridge-owned. Disabled/absent config → extension registers nothing and workflow
behavior is bit-identical to baseline (SC-006); registration/disposal follows the
documented smoke-checklist pattern (`pi.on("session_start")` register,
`pi.on("session_shutdown")` dispose, all registries return disposers).

**Alternatives considered**: Mutating `telegram.json` — out-of-contract. Rejected.

## D8 — Diagnostics and observability of the bridge itself

**Decision**: `recordTelegramRuntimeEvent()` (from `/outbound`) for bridge
diagnostics visible in `/telegram-status`; `/status` rows for live run count and
per-run state; structured log lines (run, stage, thread, cause) for every
contained failure (FR-006).

**Rationale**: Uses only public surfaces; gives operators the "bridge is alive and
what it's doing" signal without new mechanisms.

---

## Consolidated gap register (upstream feature requests, per FR-008)

| # | Gap | Upstream owner | Bridge v1 handling |
|---|-----|----------------|--------------------|
| G1 | No public thread provisioning per logical key | pi-telegram-reactive | Attributed multiplexing (D4); feature request filed |
| G2 | No in-flight injection into workflow contexts | rpiv-workflow | Cancel + resume-continuation + terminal replies (D5); feature request filed |
| G3 | No raw per-message stream from workflow contexts | rpiv-workflow | Stage/unit `Output` envelopes as the message granularity (D2) |
| G4 | No public media send for companion JS | pi-telegram-reactive | Artifacts forwarded as text references (D3) |
| G5 | No public thread enumeration | pi-telegram-reactive | Targets learned from `/activity` + `/delivery` results only (D4) |
| G6 | No process-wide run mutex | rpiv-workflow | Bridge self-gates spawns (D6) |
| G7 | No child-session opt-out for launcher-scoped runtime extensions (`ambientObserver` not declared by pi-telegram-reactive) | pi-telegram-reactive | Bridge self-declares the marker; operator workaround: patch the installed package's `package.json` **and** `dist/package.json`, then fully restart Pi |