# Contract: Telegram Surface (outbound + inbound)

**Scope**: Everything the bridge shows to, and accepts from, the user in
Telegram. All traffic flows through pi-telegram-reactive `/api` membranes only.

## Outbound (bridge → Telegram)

### Delivery mechanism

- API: `sendTelegramView(view, { scope })`, `editTelegramView`, `deleteTelegramView`
  from `@carlitose86/pi-telegram-reactive/delivery`.
- Scope selection per message:
  - binding has resolved `target` → `{ kind: "target", target }`
  - otherwise → `{ kind: "instance" }` (current process thread / paired chat)
- Chunking, parse mode, and ordering are the delivery layer's job (reuse,
  spec Assumptions). The bridge sends **text views only** (Gap G4: no public
  media send; `fs`/`url` artifacts appear as references, `inline` as text).

### Message format (FR-011 / SC-004)

Every outbound message begins with an authored attribution header:

```text
[rpiv | <workflow> | run <runId8> | stage <stageNumber>:<name>]   # stage-scoped
[rpiv | <workflow> | run <runId8>]                                 # run-scoped
```

- `runId8` = first 8 chars of `runId` (display only; full id in logs).
- `runName` (when set) replaces/augments the workflow label.
- Terminal notices (FR-012): `✅ run completed`, `⛔ run cancelled`,
  `❌ run failed: <cause>`, `⏹ run ended (bridge restarted)`.
- Replies to inbound commands are sent with the same header convention.

### Failure surfacing (FR-006)

When a delivery fails structurally (`{ok:false, reason}`) or a lifecycle
handler throws inside the bridge, the bridge logs a FailureRecord and attempts
one best-effort notice **through a different scope** (target→instance fallback);
if no channel exists, log-only. Never retried in a loop; never propagated.

**Bounded degrade-retry (target-scope delivery)**: for `target-unauthorized` /
`target-unavailable` on a target-scope send, the bridge retires the offending
target — binding target, learned instance target, or config `chatId` (a failed
config chatId is never routed into again) — and re-sends the **same rendered
message once** in instance scope; exactly one FailureRecord is logged even when
the retry delivers. `commit-unknown`, `transport-*`, and `runtime-unavailable`
are explicitly **not** retried (double-post guard).

## Inbound (Telegram → bridge)

### Interception mechanism

- API: `registerTelegramUpdateHandler` from `@carlitose86/pi-telegram-reactive/updates`.
- Handler contract: inspect `update.message?.message_thread_id`;
  - thread matches a live binding's `target.threadId` → process, return `"consume"`
  - otherwise → return `"pass"` **unconditionally** (main conversation and
    unknown threads keep default routing; spec edge case preserved)
- Handlers return promptly; processing is handed to an async queue bounded by
  the execution fence (`signal`, `generation`, `assertCurrent()`); stale
  generation ⇒ abort silently (no delivery).
- Dedup key: `updateId` (fence-provided).

### Command grammar (thread-scoped; plain text, v1 — no buttons/generative apps)

| User message in a bound thread | Intent | Precondition | Bridge action |
|---|---|---|---|
| `/cancel` | cancel | exactly one binding with `origin: bridge-spawned`, `state: running` matches the thread | abort owned `AbortSignal`; confirm in-thread |
| `/cancel` (ambiguous) | cancel refused | ≥2 bridge-spawned running bindings match the same `threadId` (instance multiplexing) | cancel nothing; reply listing the candidates (`runId8`, workflow, runName) and instruct `/cancel <runId8>` (spec FR-003 disambiguation) |
| `/cancel <runId8>` | cancel-identified | the identified run is among the bridge-spawned running bindings matching the thread | abort that binding's owned `AbortSignal`; confirm in-thread; unknown/mismatched token → error reply, nothing cancelled |
| `/cancel` otherwise | rejected | — | reply: "this run was not started by the bridge; cancellation is unavailable" (Gap G2/G7) |
| any text | resume-continue | binding terminal (`completed/failed/cancelled`) | queue continuation; if a resume target workflow is configured, `resumeWorkflowByRunId`; else reply "captured — run has ended" |
| any text | status note | binding `running` | reply: run is live; live injection unavailable (Gap G2); use `/cancel` if bridge-spawned |
| `/status` | status | any binding | reply with binding state, workflow, runName, lastError |
| `/start <name>` | spawn | config `spawn.enabled` and concurrency < max | `runWorkflowByName` with trigger `{kind:"external", source:"telegram", ref: chatId}`, owned signal; new binding; replies `✅ started "<name>"` optimistically **before the run settles** (post-reply failures are log-only) |
| `/start <name>` (busy) | spawn refused | the bridge is already spawning a run | reply: "the bridge is already spawning a run — try again" (self-mutex, Gap G6) |

### Invariants

- **I1 — No cross-thread leakage**: a `"consume"` decision requires an exact
  `threadId` match to a binding; matching is per-binding, never global (FR-004).
- **I2 — No injection into live contexts**: the bridge never attempts to write
  into a running workflow's agent context (no public API exists; Gap G2).
- **I3 — Terminal clarity**: after a terminal notice, no further messages
  implying liveness for that runId are sent (spec edge case).
- **I4 — Callback namespace**: any future interactive controls use a
  `rpivbridge:` prefix (reserved prefixes like `tgbtn:`, `section:` are
  upstream-owned and must not be reused).

## Diagnostics

- `recordTelegramRuntimeEvent()` (`/outbound`) for bridge lifecycle diagnostics
  visible via `/telegram-status`.
- `/status` row: `rpiv-bridge: N run(s) active` via
  `registerTelegramStatusLineProvider` (optional, config-gated).