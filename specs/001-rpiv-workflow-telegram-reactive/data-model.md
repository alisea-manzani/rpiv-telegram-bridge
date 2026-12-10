# Phase 1 Data Model: RPIV Workflow Telegram Bridge

**Date**: 2026-12-08 | Derived from spec.md "Key Entities" + research.md decisions.

All identifiers are opaque strings from the upstream packages; the bridge never
parses or constructs them. One derived display token: **`runId8`** — the first
8 characters of `runId`, used only for human-facing display (attribution labels,
`/cancel <runId8>` disambiguation argument per FR-003); it is never a routing,
persistence, or matching key (Constitution II).

---

## Entity: BridgeConfig

Bridge-owned, read at `session_start`; immutable for the session's lifetime.

| Field | Type | Rules |
|---|---|---|
| `enabled` | boolean | Required. `false`/missing file → extension registers nothing (SC-006). |
| `targetProfile` | string? | Optional telegram-reactive profile name. v1: **reserved (parse-only)** — accepted and typed, but not consumed by outbound target resolution (`binding.target` → instance target → `chatId`) and not validated against `telegram.json`. Consumption or validation is a later non-breaking addition (contracts/bridge-config.md; tasks.md T033). |
| `chatId` | string? | Optional explicit chat override; validated against the live profile by `/delivery` `target` scope — bridge does not re-implement authorization. |
| `spawn.enabled` | boolean | Default `false`. Allows inbound commands to start named workflows. |
| `spawn.maxConcurrent` | number | Default 3, max 10. Gates bridge-spawned runs (research D6). |
| `logLevel` | `"info"\|"warn"\|"error"` | Default `"info"`. |

**Validation**: no secrets allowed (Constitution: Integration Boundaries);
unknown keys are logged and ignored — the config still loads and enables
(forward-compatible); only secret-like fields or type violations disable.

## Entity: WorkflowRunBinding

The routing table's core record — one per observed (or spawned) run. Keyed by
`runId` (Constitution II: the only legal key).

| Field | Type | Rules |
|---|---|---|
| `runId` | string | Primary key. From `LifecycleContext.runId` / spawn result. |
| `workflow` | string | Workflow name from `LifecycleContext.workflow`. |
| `runName` | string? | Human alias (`RunSummary.name`) when set; used in labels. |
| `cwd` | string | From `LifecycleContext.cwd`; scopes run-file readers. |
| `state` | enum: `running \| completed \| cancelled \| failed \| ended-unknown` | Mirrors FR-012 lifecycle; transitions below. |
| `target` | `{ chatId, threadId? }?` | Resolved live thread target (from `/activity` targets or `/delivery` results); never guessed by name. |
| `origin` | enum: `observed \| bridge-spawned` | Only `bridge-spawned` bindings carry an owned `AbortSignal` and are cancellable. |
| `spawnSignal?` | AbortSignal (memory-only) | Bridge-spawned runs only; never persisted. |
| `pendingContinuations` | InboundMessage[] | Captured replies for ended runs awaiting resume (memory-only). |
| `lastError?` | `{ cause, ts }` | Most recent contained failure (FR-006). |

**State transitions** (FR-012):

```text
running ──onWorkflowEnd(success)──▶ completed
running ──onWorkflowEnd(cancel)───▶ cancelled
running ──onWorkflowEnd(error)────▶ failed
running ──host shutdown w/o end──▶ ended-unknown   (reconciled at next session_start)
completed|cancelled|failed ──resume accepted──▶ running   (new runId; continuation link kept)
```

No transition delivers messages that imply liveness after a terminal state
(spec edge case: in-flight messages after terminal notice are dropped, with the
drop logged).

**Persistence**: bindings persist to a bridge-owned JSON file
(`<agent-dir>/rpiv-telegram-bridge/bindings.json`) containing only
`{runId, workflow, runName, cwd, state, target, origin}` — no signals, no
message content. On `session_start` the file is reconciled: bindings whose runs
are terminally recorded upstream (`readLastStage` public reader; `resolveRun` is
wired into `ReconcileReaders` but never invoked) are retired; non-terminal ones
are marked `ended-unknown` and their threads get one terminal "run ended
(bridge restarted)" notice — the notice rides **instance scope** because the
retired target is stripped first (`target: undefined`), so it never routes into
the stale thread. A bindings file whose mtime exceeds
`RECONCILE_STALE_AFTER_MS` (7 days) is deleted wholesale. Stale targets are
dropped — never routed into (spec edge case: restart reconciliation).

## Entity: BridgedMessage (outbound)

Memory-only; rendered immediately, never stored.

| Field | Type | Rules |
|---|---|---|
| `runId`, `workflow`, `runName?` | string | Attribution triple (FR-011/SC-004). |
| `stage?` | `{ name, stageNumber, skill? }` | From `StageRef`; absent for run-level events. |
| `unit?` | `{ role, index, unitId?, label }` | From `UnitEvent`; nested under stage. |
| `event` | enum: lifecycle event name | Drives the label glyph/section. |
| `body` | string (rendered) | `Output` envelope rendering or status line; authored header prepended: `[rpiv | <workflow> | run <runId8> | <stage label>]`. |
| `target` | `{ chatId, threadId? }` | From binding; unresolved → instance scope. |
| `viewHandle?` | delivery handle | For edit-on-retry / delete-on-supersede; generation-bound (may go stale → re-send, log). |

**Validation**: body length is delegated to the delivery layer's chunker
(reuse, not reinvention); the bridge never truncates itself.

## Entity: InboundMessage

Memory-only; processed or rejected within the handler's prompt-return budget
(`/updates` constraint: hand off long work via async queue).

| Field | Type | Rules |
|---|---|---|
| `updateId` | string | From the update fence; dedup key. |
| `chatId`, `threadId?` | string | From `update.message`; matched against bindings. |
| `intent` | enum: `cancel \| cancel-identified \| resume-continue \| status \| start \| ignored` | Parsed from the message against the binding's state (`cancel-identified` = `/cancel <runId8>`; `start` = `/start <name>`, FR-013). |
| `text` | string | User text; stored only as a pending continuation for ended runs. |
| `binding?` | runId | Matched binding; **absent → handler returns `"pass"`** (main-conversation traffic untouched). Under thread multiplexing (FR-002) a thread may match several bindings; resolution follows the routing rules below. |
| `generation` | number | Fence generation; bridge work aborts if generation advanced. |

**Routing rules (Constitution II, enforced in code review + tests)**:
1. `intent` resolution only for threads whose `threadId` matches a binding's
   resolved `target.threadId` exactly.
2. `cancel` acts only on `origin: bridge-spawned` + `state: running` bindings.
3. **Disambiguation under instance-thread multiplexing (spec FR-003)**: when
   more than one `origin: bridge-spawned` + `state: running` binding matches
   the same `threadId`, an unqualified `/cancel` resolves to **no** binding —
   the bridge replies with a clarification listing the candidates
   (`runId8`, workflow, runName) and cancels nothing. `/cancel <runId8>`
   resolves to exactly the one matching binding whose `runId8` equals the
   token (unknown/mismatched token → error reply, nothing cancelled). Only a
   single matching binding may be cancelled by unqualified `/cancel`.
4. **Telegram-initiated spawning (spec FR-013)**: `start` is accepted only
   from a thread whose `threadId` matches a live binding's resolved
   `target.threadId`, and spawns the named workflow only when
   `BridgeConfig.spawn.enabled` is `true` **and** the count of
   `origin: bridge-spawned` + `state: running` bindings is below
   `spawn.maxConcurrent`. When disabled or at the bound, the command is
   answered with an in-thread reply and **no workflow is started** (fail
   closed, FR-013). An accepted spawn registers the new run as a
   `WorkflowRunBinding` with `origin: bridge-spawned` and an owned
   `AbortSignal` (research D6).
5. `resume-continue` on a terminal binding queues a continuation; on a running
   binding it is answered with a status note (no injection — Gap G2).
6. Every `"consume"` decision is logged with runId + intent (auditability).

## Entity: FailureRecord (log + surfacing)

| Field | Type | Rules |
|---|---|---|
| `ts`, `runId?`, `workflow?`, `stage?`, `threadId?` | strings | Full diagnostic context per FR-006. |
| `cause` | string | Error message/class; never includes user message content. |
| `surfaced` | boolean | Whether a best-effort Telegram notice was delivered. |
| `sink` | enum: `log \| telegram \| both \| dropped` | `dropped` only when no channel exists (then log-only). Note: the code emits only `both` or `dropped` — the log sink is always invoked, so `log`/`telegram` are reserved/unreachable. |

**Invariant**: creating a FailureRecord never changes control flow of any
upstream callback; the containment wrapper in `faults.ts` is the only code path
allowed to swallow bridge errors, and it rethrows nothing into upstream code.

---

## Relationships

```text
BridgeConfig 1 ── shapes ─▶ BindingRegistry
BindingRegistry 1 ──* WorkflowRunBinding (keyed by runId)
WorkflowRunBinding 1 ──* BridgedMessage (outbound, rendered from lifecycle events)
WorkflowRunBinding 1 ──* InboundMessage (matched by threadId)
WorkflowRunBinding 1 ──* FailureRecord (contained failures)
```

No entity references another workflow's identity; no global collections exist
beyond the registry itself (Constitution II: "no global message bus or
catch-all handler").