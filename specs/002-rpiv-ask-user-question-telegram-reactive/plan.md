# Implementation Plan: Ask-User-Question over Telegram

**Branch**: `002-rpiv-ask-user-question-telegram-reactive` | **Date**: 2026-12-09 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/002-rpiv-ask-user-question-telegram-reactive/spec.md`; recorded stack choice `typescript / node / vitest` (mandatory input, `tech-stack.json` in this feature dir, confidence high — plan is written strictly against that stack: TypeScript ESM on Node ≥22, Vitest, npm with `package-lock.json`).

## Summary

Build a **standalone Pi extension** that bridges the host's structured-question
capability (`ask_user_question`, provided by `@juicesharp/rpiv-ask-user-question`)
to Telegram: every posed questionnaire is delivered as an attributed message with
one inline button per proposed answer plus a "Type something" free-text
affordance, and answers tapped or typed in Telegram are returned to the waiting
agent through the questionnaire package's **documented public event contract**
(`rpiv:ask-user:*` channels on `pi.events`).

- **Question source (FR-001/002/003, research D1)**: consume the public event
  contract exported by `@juicesharp/rpiv-ask-user-question/events` — listen on
  `rpiv:ask-user:prompt` (+ `rpiv:ask-user:blocked`), answer via
  `rpiv:ask-user:answer`, observe verdicts on `rpiv:ask-user:answer-result`.
  Upstream enforces first-answer-wins and all-or-nothing validation, which is
  the server-side guarantee behind FR-008. No new question format, no TUI
  interception, no synthesized keystrokes.
- **Telegram surface (FR-001/002, research D3)**: deliver one message per
  question of a questionnaire via `sendTelegramView()` with an inline keyboard
  (`replyMarkup`) from `@carlitose86/pi-telegram-reactive/delivery`; intercept
  callbacks and armed free-text via `registerTelegramUpdateHandler()` from
  `.../updates`, consuming **only** the extension-owned `raq:` callback
  namespace and only armed text — everything else passes untouched (no fight
  over inbound with the workflow bridge, FR-005).
- **Standalone + coexistence (FR-004/005, research D2)**: ships as a second,
  independently installable extension package in this repo
  (`packages/rpiv-ask-user-question-telegram-bridge/`, npm workspaces) with **no dependency**
  on the workflow-bridge package; Telegram credentials/chat come from the
  already-configured telegram-reactive profile, so configuration is shared when
  the bridge is present and independently usable without it.
- **Isolation + single resolution (FR-006/008/011, research D5)**: all state
  keyed by questionnaire `toolCallId` — never global, never chat-derived; the
  extension-side state machine (`pending → resolved | abandoned | expired`)
  refuses stale/duplicate answers even where a Telegram control cannot be
  retracted; ambiguous inbound is refused with a clarification, never guessed.
- **Bounded wait (FR-010, research D7)**: configurable `waitSeconds` (default
  1800); expiry releases the blocked questionnaire through the public answer
  channel with `cancel: true` and marks the record expired so later inbounds are
  stale-refused.
- **Fault isolation (FR-009, research D8)**: every listener/handler wrapped in a
  containment boundary (logged with diagnosing context, surfaced where a channel
  survives); questionnaire behavior in the TUI is never altered or blocked.

## Technical Context

**Language/Version**: TypeScript (ESM, `"type": "module"`) on Node ≥22 — recorded stack (`tech-stack.json`: `typescript`, `node`, `vitest`, `package-manager:package-lock`, confidence high).

**Primary Dependencies**:
- `@juicesharp/rpiv-ask-user-question` (^2.16.0) — **new** dependency of the new package; import limited to the `./events` subpath (channel-name constants + JSON-safe payload types) per `contracts/upstream-imports.md`.
- `@carlitose86/pi-telegram-reactive` (caret, as published) — import limited to `/delivery` (`sendTelegramView`, `editTelegramView`), `/updates` (`registerTelegramUpdateHandler`); `/activity` only if live target resolution proves necessary (same allow-list posture as feature 001).
- `@juicesharp/rpiv-workflow` (^2.16.0) — **optional, attribution-only**: `/startup` `registerLifecycle` + `/registration` run readers, best-effort run attribution for questions posed while workflow runs are live (research D6). The extension must function with the package absent (FR-004) — attribution degrades to session scope, never a guessed run.
- Peer: `@earendil-works/pi-coding-agent` — host extension API (`pi.on`, `pi.events.on/emit`, `pi.registerCommand` if needed).

**Storage**: No database. In-memory pending-question registry per process; extension-owned JSON config file under the agent dir (enable flag, `waitSeconds`, label tweaks). No secrets in source (FR-012) — Telegram credentials/chat live in telegram-reactive's existing profile config.

**Testing**: Vitest — unit (state machine, callback parsing, config, import allow-list static check — Constitution III gate, `tests/unit/import-allowlist.test.ts`, same pattern as feature 001), integration (prompt→deliver→answer round trip through fake upstreams, fault injection, dual-surface race, multi-questionnaire isolation), disabled-baseline test (zero listeners registered when disabled ⇒ indistinguishable from unmodified host).

**Target Platform**: Pi coding agent host process (Linux/macOS) with `@carlitose86/pi-telegram-reactive` connected in the same process; the questionnaire extension present in the same process (its absence simply means no prompt events — extension stays inert, FR-007).

**Project Type**: library/extension — a Pi companion extension package, not a service or CLI.

**Performance Goals**: SC-006 — question delivery to Telegram within ~5 s of the prompt event under normal conditions; answer acknowledgment (verdict round trip) within ~5 s of inbound receipt. Questionnaires are human-paced; throughput demands are low.

**Constraints**: Zero modification of any upstream package (FR-013, Constitution III); public-surface-only imports; extension failure must never alter agent/workflow/questionnaire outcome (Constitution I, blocking gate); TUI questionnaire path untouched (FR-007); single Telegram chat, single supervising user (constitution Integration Boundaries).

**Scale/Scope**: One configured chat; a handful of concurrent pending questionnaires (design bounded at ≤8 live questionnaires per process; overflow questions still deliver, oldest-expiry first per FR-010 bound); 1–4 questions per questionnaire, 2–4 options each (upstream-enforced limits).

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Gate | Status |
|---|---|---|
| I. Bridge Fault Isolation (blocking) | Every callback throw-isolated; failures logged + surfaced; agent/workflow/questionnaire outcome never altered; mandatory fault-injection tests | **PASS by design** — containment wrapper on every listener/handler (research D8); questionnaire waits are owned by the questionnaire package, the bridge only observes and answers; injection tests mandatory (SC-003) |
| II. Context Isolation (blocking) | State keyed by questionnaire/tool identity; no global bus or catch-all; ambiguous inbound refused, never guessed | **PASS by design** — single registry keyed by `toolCallId` (+ question index); update handler consumes only `raq:`-namespaced callbacks carrying tokens **this instance created** (live pending, or non-pending/stale with an already-answered/expired notice) and only exactly-one-armed text; everything else (including unowned-token callbacks) returns `"pass"` (research D3/D5) |
| III. Upstream Immutability | Only documented public surfaces of `@juicesharp/rpiv-ask-user-question` (`./events`), `@carlitose86/pi-telegram-reactive` (`/delivery`, `/updates`), `@juicesharp/rpiv-workflow` (`/startup`, `/registration` — optional), and host `pi.events`; no `lib/*`, no deep paths, no patching | **PASS by design** — allow-list enumerated in `contracts/upstream-imports.md`, enforced by a static import test. The constitution's Integration Boundaries were amended to v2.1.0 (2026-12-09 Sync Impact Report) naming `@juicesharp/rpiv-ask-user-question`'s documented public `./events` surface as a permitted third boundary for the host's structured-question capability; this gate row cites that amendment — no reinterpretation of FR-013 is needed or used. |
| IV. Reuse Before Reinvention | Reuse the questionnaire's public answer channel, telegram-reactive delivery/update membranes, and upstream first-wins validation before inventing anything | **PASS by design** — every mechanism maps to a documented surface (research D1/D3/D5); no new bridging framework; the only bridge-local logic is a thin pending-record state machine and `raq:` namespace ownership, with written justification (upstream provides no managed-button registry for consumer-authored keyboards — `delivery.md` issue #126 note — so the update handler is the documented ownership path) |
| V. Native Telegram Observability & Interaction (Run Granularity, v2.0.0) | Questions delivered with full attribution where determinable; inbound routed to the owning context via documented surfaces; association observable to the user | **PASS** per amended constitution — routing is by `toolCallId` (correctness never depends on attribution); attribution is best-effort display metadata (research D6): the prompt payload carries no run/stage field and payloads are append-only, so with exactly one live run the question is attributed to it, otherwise to session scope with an explicit "no run attribution" note; ambiguity is never guessed (Constitution II). Upstream feature request (run/stage attribution fields) recorded per the constitution's written-justification duty (Principle IV / Governance). |

Quality gates (Development Workflow section): fault-isolation testing, isolation testing, and upstream-immutability checking are all reflected in the test plan and will appear in `/speckit.tasks` scope.

No gate is violated → proceed.

## Project Structure

### Documentation (this feature)

```text
specs/002-rpiv-ask-user-question-telegram-reactive/
├── plan.md              # This file (/speckit.plan output)
├── research.md          # Phase 0 output
├── data-model.md        # Phase 1 output
├── quickstart.md        # Phase 1 output
├── contracts/           # Phase 1 output
│   ├── upstream-imports.md
│   ├── question-event-contract.md
│   ├── telegram-presentation.md
│   └── config.md
└── tasks.md             # Phase 2 output (/speckit.tasks — NOT created here)
```

### Source Code (repository root)

Single-project extension package added under `packages/` via npm workspaces
(root `package.json` gains only `"workspaces": ["packages/*"]`; feature-001
code at the repo root is untouched):

```text
rpiv-workflow-telegram-bridge/          # feature-001 package (unchanged)
├── package.json                        # + "workspaces": ["packages/*"]
├── src/ …                              # feature-001 extension (unchanged)
└── packages/
    └── rpiv-ask-user-question-telegram-bridge/       # feature-002 extension (NEW)
        ├── package.json                # pi.extensions: ["./src/index.ts"];
        │                               # deps: rpiv-ask-user-question,
        │                               # pi-telegram-reactive; optional: rpiv-workflow
        ├── src/
        │   ├── index.ts                # entry: config gate, listener registration,
        │   │                           # containment wiring, disposal
        │   ├── config.ts               # config load/validate (enable, waitSeconds)
        │   ├── questions.ts            # PendingQuestionRegistry (toolCallId-keyed
        │   │                           # state machine, expiry timers)
        │   ├── presentation.ts         # prompt → Telegram view + inline keyboard;
        │   │                           # resolution/expiry message updates
        │   ├── inbound.ts              # update handler: raq: callback parse,
        │   │                           # armed-text capture, consume/pass policy
        │   ├── answer.ts               # answer assembly → rpiv:ask-user:answer emit;
        │   │                           # verdict handling (answer-result, blocked)
        │   ├── attribution.ts          # optional rpiv-workflow lifecycle listener,
        │   │                           # best-effort run attribution
        │   ├── faults.ts               # containment wrapper + diagnostics surfacing
        │   └── labels.ts               # display strings (attribution header, notes)
        └── tests/
            ├── unit/                   # registry, parsing, config, labels,
            │                           # import allow-list static check
            │                           # (Constitution III gate)
            └── integration/            # round-trip, fault-injection, dual-surface
                                        # race, isolation, disabled-baseline
```

**Structure Decision**: Second workspace package rather than a second entry in
the feature-001 package, because FR-004 requires installation *without* the
workflow bridge and the spec's Assumptions treat the two extensions as peers —
separate packages give genuinely separate install, config, and update-handler
ownership. The root gains only the workspaces field; no feature-001 source or
test changes.

## Constitution Check — Post-Design Re-evaluation

*Re-check after Phase 1 design (per plan workflow step 3).*

Reviewed `data-model.md`, `contracts/*`, and `quickstart.md` against the table
above:

- **I**: every contract entry point (event listeners, update handler, verdict
  handling, delivery) carries an explicit containment/refusal rule; delivery
  failure degrades to TUI-answerable (question-event-contract; quickstart S4).
  **Still PASS.**
- **II**: registry keyed by `toolCallId` only; consume policy limited to
  live-token `raq:` callbacks and armed text; ambiguity refused with candidates
  (telegram-presentation I3; data-model validation rules). **Still PASS.**
- **III**: import allow-list finalized in `contracts/upstream-imports.md` with
  a static enforcement test; the third-package boundary is authorized by the
  constitution's amended Integration Boundaries (v2.1.0) and cited in the
  Principle III row. **Still PASS.**
- **IV**: no mechanism in the design lacks a documented upstream surface; the
  only bridge-local inventions (thin state machine, `raq:` namespace) have
  written justification (research D3/D5). **Still PASS.**
- **V**: attribution is display-only and never guessed; the run/stage
  enrichment gap is recorded as an upstream feature request per the
  constitution's written-justification duty (Principle IV / Governance;
  research D6). **Still PASS.**

No gate regressed between pre- and post-design checks → design approved to
proceed to `/speckit.tasks`.

## Complexity Tracking

> No Constitution Check violations — section intentionally empty.