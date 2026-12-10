# Phase 0 Research: Ask-User-Question over Telegram

**Feature**: `002-rpiv-ask-user-question-telegram-reactive` · **Date**: 2026-12-09
**Stack (mandatory input)**: typescript / node / vitest (`tech-stack.json`, high confidence) — all decisions below are made against that stack only.

All findings were grounded by reading the installed public docs and type
declarations of the three upstream packages and the host (`pi.events` is
documented in the host's `docs/extensions.md`, "Inter-extension events").

---

## D1 — Question source integration: consume the `rpiv:ask-user:*` public event contract

**Decision**: Integrate with the host's structured-question capability through
the public event contract exported by `@juicesharp/rpiv-ask-user-question`
(subpath `./events`):

- **Observe**: `pi.events.on("rpiv:ask-user:prompt", …)` — carries the full
  question set (question text, header, options with label/description/hasPreview,
  normalized `multiSelect`) and the questionnaire's `toolCallId` (always set).
  `pi.events.on("rpiv:ask-user:blocked", …)` — `active: true/false` pairs with
  the prompt by `toolCallId`, distinguishing "waiting on a human" from working.
- **Answer**: `pi.events.emit("rpiv:ask-user:answer", …)` — the contract's only
  inbound channel, explicitly designed "so a program driving Pi from outside — a
  pane supervisor, **a phone or web bridge**, a test harness — need not
  synthesize keys against a rendered dialog." Payload: `toolCallId`, per-question
  entries (`optionIndexes` / `text` / `notes`), optional `globalNote`, or
  `cancel: true`.
- **Verdict**: `pi.events.on("rpiv:ask-user:answer-result", …)` — exactly one
  verdict per attempt with a machine-readable reject code
  (`not_found | invalid_payload | invalid_answer | unsupported_host`).

Upstream guarantees that map directly onto spec requirements:

| Upstream guarantee (documented) | Spec requirement |
|---|---|
| First answer wins, whether typed in the terminal or sent via the event | FR-003, FR-008, SC-004 (single resolution, dual-surface race) |
| All-or-nothing validation — partial answers never reach the model | FR-002 integrity |
| `toolCallId` names the questionnaire; answers accepted from prompt-emit until close | FR-003, FR-011 (per-question identity) |
| JSON-safe payloads (no Set/Map/Date) | FR-002 verbatim text round-trip |
| Reject codes instead of thrown errors | FR-009 containment |

**Rationale**: This is the documented public surface for exactly this consumer
class (external bridges), satisfying Constitution III (public API only) and IV
(reuse before reinvention) with the thinnest possible bridge code.

**Alternatives considered**:
- *Intercept the `ask_user_question` tool via `pi.on("tool_call")` and re-execute the questionnaire through telegram-reactive controls* — rejected: the bridge would own delivery, validation, first-wins, and result-envelope semantics the questionnaire already implements; races against the TUI dialog; result fabrication risks. Violates Principle IV.
- *Synthesize TUI keystrokes* — rejected: no public keystroke API exists; the event contract exists precisely to make this unnecessary.
- *Register a shadow tool* — rejected: duplicates the model-facing tool and changes host behavior (FR-007 zero-regression).

## D2 — Packaging: second standalone workspace package, peer not sibling code

**Decision**: Ship the feature as a new extension package
`packages/rpiv-ask-user-question-telegram-bridge/` under npm workspaces (root `package.json`
gains only `"workspaces": ["packages/*"]`). It declares its own
`pi.extensions` entry and its own dependencies; it does **not** import anything
from the feature-001 root package.

**Rationale**: FR-004 requires working with the workflow-bridge extension not
installed; the spec Assumptions treat feature 001 as "a peer, not a
dependency". Separate packages give genuinely separate install/uninstall,
separate config, and clean update-handler ownership — the strongest possible
FR-005 posture (no shared mutable state between the two extensions at all).

**Alternatives considered**:
- *Second entry in the feature-001 package's `pi.extensions` array* — rejected: users could not install feature-002 without feature-001, contradicting FR-004 as literally specified.
- *Separate repository* — rejected: the pipeline owns this repo as the feature workspace and the spec/checklist live here; a workspace package keeps one lockfile/CI.

## D3 — Telegram presentation: `sendTelegramView` + `replyMarkup`, `raq:` callback namespace, update-handler ownership

**Decision**:
- **Outbound**: one Telegram message per questionnaire question (a 1–4-question
  questionnaire renders 1–4 attributed messages sharing a questionnaire header),
  delivered via `sendTelegramView()` (`@carlitose86/pi-telegram-reactive/delivery`)
  with `replyMarkup: TelegramInlineKeyboardMarkup` — one callback button per
  option (label ≤60 chars, callback-data ≤64 bytes), plus a "✏️ Type something"
  button and, for `multiSelect` questions, a "✔ Submit" button.
- **Inbound**: `registerTelegramUpdateHandler()` (`.../updates`) with an
  allow-list that returns `"consume"` only for (a) `callback_data` in the
  extension-owned `raq:` namespace matching a **live pending token owned by
  this instance**, (b) `raq:` callbacks whose token maps to a **non-pending
  record this instance owns** (consume + already-answered/expired notice), and
  (c) plain text arriving while exactly one question is armed for text capture
  on the same chat. Everything else returns `"pass"` — tokens not owned by this
  instance pass without a notice (they may be routed by pi-telegram's default
  callback handler; corrected post-bugfix when-press-button-via-telegram-answer),
  and pi-telegram's own prefixes and all other traffic are untouched
  (documented rule in `updates.md`).
- **Callback namespace**: `raq:<qtoken8>:<qi>:<action>[:<optIdx>]` where
  `qtoken8` is a stable 8-hex token mapped to the `toolCallId` in the local
  registry (only opaque ids travel in `callback_data`, per
  `callback-namespaces.md`); `raq:` is not a pi-telegram-owned prefix.

**Rationale**: `delivery.md` documents that `replyMarkup` "accepts only
structural keyboard data" and that callback ownership belongs to "Sections or a
registered raw update handler" — the update handler is the documented ownership
path for consumer-authored keyboards. The namespace standard mandates opaque
short payloads and untrusted-input validation.

**Alternatives considered**:
- *Assistant-message action comments (tgbtn-style markup)* — rejected: those
  are model-authored assistant controls; the bridge must render
  agent-tool questionnaires, not ask the model to emit markup.
- *pi-telegram owned `question:` prefix* — rejected: reserved for host-gated
  typed question offers; using it would violate the namespace standard.
- *Extension Sections* — rejected: heavier-weight durable UI contract than a
  transient question presentation needs; adds lifecycle the spec doesn't want.

## D4 — "Type something" free-text affordance: arm-then-capture

**Decision**: Tapping "✏️ Type something" arms text capture for that question
(message edited to "Send your answer as the next message"; any other callback on
that message disarms nothing). While armed, the next plain-text message from the
configured chat is the custom answer: delivered verbatim (JSON-safe payload,
multi-line and emoji preserved) as `AskUserAnswerEntry.text` and capture
disarms. An unarmed stray text message is never captured (Constitution II —
no arbitrary routing); if several questions are armed simultaneously, text is
refused with a clarification listing the candidates (spec Edge Case
"Ambiguous target").

**Rationale**: Telegram has no modal text input for callback buttons; arm-then-capture
is the deterministic public-surface pattern, and refusal-on-ambiguity is exactly
the spec's mandated behavior.

**Alternatives considered**: *treat all chat text as answers whenever a
question is pending* — rejected: hijacks normal conversation, violates
Context Isolation.

## D5 — Single resolution & dual-surface reflection: upstream first-wins + bridge-side refusal + message edit

**Decision**:
- The extension keeps a per-question record state machine
  `pending → resolved | abandoned | expired`.
- **Telegram answer**: emit `rpiv:ask-user:answer`; on `ok` verdict, mark
  resolved, edit the message via `editTelegramView()` to a resolution note with
  `replyMarkup: null` (buttons removed).
- **TUI answer/cancel**: observed via `rpiv:ask-user:blocked {active:false}`
  (and `answer-result` where applicable) — the bridge never intercepts the TUI;
  it edits its own messages to "resolved on terminal" / "abandoned" (FR-007,
  Story 3).
- **Late/stale taps**: callbacks whose token maps to a non-pending record
  **owned by this instance** are `"consume"`d with an "already answered/expired"
  notice, never forwarded (tokens this instance does not own are passed without
  a notice — they may be routed by pi-telegram's default callback handler;
  corrected post-bugfix when-press-button-via-telegram-answer) —
  server-side enforcement of FR-008 even where a rendered button cannot be
  retracted (spec Assumptions). Rapid double-taps collapse because the first
  verdict transitions the record and the second fails the pending check locally
  *and* upstream.

**Rationale**: Layered enforcement (upstream first-wins + local state machine)
gives SC-004 without racing the TUI or patching anything.

**Alternatives considered**: *rely on upstream first-wins alone* — rejected:
stale taps would still consume user attention and produce confusing verdicts;
the spec explicitly requires the other surface to reflect resolution and later
attempts to be refused.

## D6 — Workflow attribution: best-effort display metadata, never a routing input

**Decision**: Routing correctness comes exclusively from `toolCallId`-keyed
records (SC-002 holds by construction: an answer can only ever be emitted
against the questionnaire that posed it). For Principle V attribution, the
extension registers an **optional** lifecycle listener
(`registerLifecycle` from `@juicesharp/rpiv-workflow/startup`, throw-isolated)
to track live runs in the process: with exactly one live run, the question
header carries `[rpiv | <workflow> | run <runId8>]`; with zero or multiple, it
carries session scope with an explicit "no run attribution" note. The prompt
payload carries no run/stage field and its stability policy is append-only, so
stage-level attribution and any run/stage enrichment are recorded as an
**upstream feature request** per the constitution's written-justification duty
(Principle IV / Governance). When
`@juicesharp/rpiv-workflow` is not installed, attribution is session-scope only
(FR-004 unaffected).

**Rationale**: Attribution is display-only; guessing a run under multiplexing
would violate Principle II's "refuse, never arbitrarily deliver" rule.

**Alternatives considered**: *require the workflow bridge for attribution* —
rejected: FR-004/peer assumption. *Parse session cwd or env for run identity* —
rejected: no documented public mapping exists; would be an invented, fragile
mechanism (Principle IV).

## D7 — Bounded wait (FR-010): configurable expiry that releases the wait via `cancel`

**Decision**: Config `waitSeconds` (default **1800**, validated 60–86400). On
expiry with no verdict: mark the record `expired`, edit the Telegram message to
"⏱ expired — no answer within <duration>", and release the blocked questionnaire
by emitting `rpiv:ask-user:answer { toolCallId, cancel: true, globalNote:
"expired: no answer within configured wait bound" }`. The model then receives
the canonical decline signal (documented approximation: the public contract
offers no distinct "timed out" outcome; the note survives in
`details.globalNote`). Any later inbound for the token is stale-refused.

**Rationale**: `cancel` is the only documented public way to end a wait; the
spec requires the agent to be informed the question went unanswered and
subsequent inbounds treated as stale — both satisfied, with the approximation
recorded.

**Alternatives considered**: *leave the questionnaire open forever* — rejected:
violates FR-010 directly. *Block/terminate the tool call from outside* — no
public surface exists; would require interception rejected in D1.

## D8 — Fault containment & configuration/coexistence

**Decision**:
- **Containment (FR-009)**: every event listener and update-handler body runs
  inside a containment wrapper (mirroring feature-001's `FaultContainment`
  pattern, reimplemented thin in the new package — no cross-package import):
  log with diagnosing context (`toolCallId`, question index, callback data,
  cause), best-effort surface a single notice at instance scope where a
  delivery channel survives, and rethrow nothing. A delivery failure leaves the
  questionnaire fully answerable in the TUI (SC-003).
- **Config (FR-012)**: extension-owned JSON config under the agent dir
  (`{ enabled, waitSeconds, … }`); absent/disabled ⇒ zero listeners registered,
  zero messages, host indistinguishable from baseline (SC-005). Telegram
  credentials/chat/target are **not** re-configured here — delivery resolves
  them from telegram-reactive's existing profile config, which is precisely how
  FR-005 "shared Telegram configuration honored" is satisfied.
- **Coexistence (FR-005)**: the two extensions register distinct update
  handlers with disjoint consume allow-lists (`raq:` tokens vs feature-001's
  binding-matched traffic) and never share mutable state; the public registry
  contract supports multiple handlers precisely for layered extensions.
- **Diagnostics**: `recordTelegramRuntimeEvent`-style redacted logging via
  console diagnostics with a `[rpiv-ask-user-telegram]` prefix; no bot tokens,
  no unrestricted message bodies in logs.

**Rationale**: Reuses the proven containment/config/inert patterns from feature
001 while staying a separate package; the config split (bridge-local enablement
vs shared Telegram profile) keeps secrets single-sourced.

**Alternatives considered**: *own Telegram credentials in the new config* —
rejected: duplicates secrets, contradicts FR-005's shared-configuration
requirement and the constitution's secrets rule.

---

## Unknowns resolved

The Technical Context in `plan.md` contains **no NEEDS CLARIFICATION markers** —
every integration point was verified against installed public docs/types:

1. Question source → D1 (event contract verified in `events.ts` + `docs/tool-schema.md`).
2. Delivery/callback ownership → D3 (`delivery.md` replyMarkup + issue #126 note; `callback-namespaces.md`; `updates.md` rules).
3. Host event bus → `pi.events` documented in host `docs/extensions.md` §"pi.events".
4. Packaging → D2; stack → `tech-stack.json` (mandatory input).
5. Wait-bound mechanics → D7; coexistence → D8.