---

description: "Task list for Ask-User-Question over Telegram"
---

# Tasks: Ask-User-Question over Telegram

**Input**: Design documents from `/specs/002-rpiv-ask-user-question-telegram-reactive/`

**Prerequisites**: plan.md, spec.md, research.md (D1–D8), data-model.md, contracts/ (question-event-contract, telegram-presentation, config, upstream-imports), quickstart.md

**Tests**: INCLUDED — the plan's Testing section and the constitution's quality gates (fault-injection, isolation, disabled-baseline, import allow-list) make tests mandatory, not optional.

**Organization**: Tasks are grouped by user story (US1 P1 standalone round trip, US2 P2 workflow attribution/isolation, US3 P2 dual-surface) so each story can be implemented, tested, and delivered independently.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: US1, US2, US3 — user-story phases only
- Exact file paths for every task; new code lives in `packages/rpiv-ask-user-question-telegram-bridge/` (feature-001 code at repo root is untouched)

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Turn the repo into an npm-workspaces monorepo root and scaffold the new extension package.

- [X] T001 Add `"workspaces": ["packages/*"]` to root `package.json` (no feature-001 source, script, or dependency changes)
- [X] T002 [P] Create `packages/rpiv-ask-user-question-telegram-bridge/package.json`: name `rpiv-ask-user-question-telegram-bridge`, `"type": "module"`, `"pi": { "extensions": ["./src/index.ts"] }`, dependencies `@juicesharp/rpiv-ask-user-question` (^2.16.0) and `@carlitose86/pi-telegram-reactive` (caret, as published), optional peer `@juicesharp/rpiv-workflow` (^2.16.0), peer `@earendil-works/pi-coding-agent`, scripts `test`/`typecheck` mirroring root
- [X] T003 [P] Create `packages/rpiv-ask-user-question-telegram-bridge/tsconfig.json` and `packages/rpiv-ask-user-question-telegram-bridge/vitest.config.ts` extending the root TypeScript/Vitest setup (TS ESM, Node ≥22)
- [X] T004 Run `npm install` from repo root to wire the workspace and refresh `package-lock.json`; confirm `npm run typecheck` and `npm test` still pass for feature-001 (depends on T001, T002, T003)

**Checkpoint**: workspace scaffold installs cleanly; feature-001 unaffected.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Config gating, fault containment, and the pending-question registry that ALL user stories depend on.

**⚠️ CRITICAL**: No user story work can begin until this phase is complete.

- [X] T005 [P] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/config.ts` — load/validate `<agent-dir>/rpiv-ask-user-telegram.json` per `contracts/config.md` rules V1–V3: per `data-model.md` TelegramBinding/Config `enabled` (boolean, default `false`, unparseable file ⇒ disabled + one diagnostic) and `waitSeconds` (default `1800`, valid 60–86400, out-of-range clamped to nearest bound with a warning); optional non-secret `labels` (`questionGlyph` default "❓", `typeSomethingLabel` default "✏️ Type something"); no secrets stored, ever (FR-012)
- [X] T006 [P] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/labels.ts` — display strings only: attribution header templates, question counter line, resolution/expiry/abandoned notices, clarification notes, "already answered" notice
- [X] T007 [P] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/faults.ts` — containment wrapper for every listener/handler: catch, log with diagnosing context, surface a diagnostic where a delivery channel survives, never rethrow into the event bus (FR-009, Constitution I, research D8)
- [X] T008 [P] Unit-test config validation in `packages/rpiv-ask-user-question-telegram-bridge/tests/unit/config.test.ts` (defaults, V1 unparseable⇒disabled, V2 clamping bounds 60/86400, V3 re-read timing, labels defaults)
- [X] T009 [P] Unit-test the containment wrapper in `packages/rpiv-ask-user-question-telegram-bridge/tests/unit/faults.test.ts` (throwing handler contained, diagnostic logged + surfaced, no rethrow)
- [X] T010 Implement `packages/rpiv-ask-user-question-telegram-bridge/src/questions.ts` — `PendingQuestionRegistry` per `data-model.md`: entries keyed by `data-model.md` Questionnaire `toolCallId` (primary key, never chat-derived, Constitution II) holding `receivedAt`, `attribution`, and `deliveryState` (`"pending" | "delivered" | "delivery_failed"`); per-question state with `data-model.md` Question `token` (stable 8-hex string — the only identifier allowed in `callback_data`), `state` (pending/textArmed/resolved/abandoned/expired), `selection`, `textArmed`, `messageId`; capacity bound ≤8 live questionnaires (overflow still delivers; oldest-expiry reclaims); expiry timers `unref`'d (wired in Phase 6)
- [X] T011 Unit-test the registry in `packages/rpiv-ask-user-question-telegram-bridge/tests/unit/questions.test.ts` (keying by `toolCallId`, token uniqueness/8-hex shape, state transitions, capacity bound eviction order)
- [X] T012 Implement `packages/rpiv-ask-user-question-telegram-bridge/src/index.ts` entry skeleton — `session_start` config load (V3: re-read on `session_start` only), disabled/missing config ⇒ register **zero** event listeners and **zero** update handlers (contracts/config.md V4, question-event-contract I5, SC-005), enabled ⇒ wire placeholder lifecycle + disposal on `session_shutdown` (depends on T005, T007)

**Checkpoint**: config-gated skeleton with containment and registry ready — user story work can begin.

---

## Phase 3: User Story 1 — Answer an agent's question from Telegram (Priority: P1) 🎯 MVP

**Goal**: With no workflow bridge installed, every structured question is delivered to Telegram as one message per question with one button per option plus "✏️ Type something"; taps/typed text resolve the question exactly once and the waiting agent continues (FR-001/002/003/004).

**Independent Test**: quickstart S1 — install this extension alone, pose a question, tap an option (agent receives exactly it), repeat with a multi-line/emoji custom answer.

### Tests for User Story 1 (write first, ensure they FAIL)

- [X] T013 [P] [US1] Integration test harness for the standalone round trip in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/roundtrip.test.ts` — fake upstreams for `pi.events` (`rpiv:ask-user:prompt`, `rpiv:ask-user:answer`, `rpiv:ask-user:answer-result`) and telegram-reactive (`sendTelegramView`, `registerTelegramUpdateHandler`); assert: 1 message per question with per-option buttons + type-something, single-select tap → exactly-one `rpiv:ask-user:answer` emit, typed text round-trips verbatim (contracts/question-event-contract.md; spec US1 scenarios 1–4)

### Implementation for User Story 1

- [X] T014 [P] [US1] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/presentation.ts` — render one Telegram view per question (shared questionnaire header line) with inline keyboard per `contracts/telegram-presentation.md`: button per `data-model.md` Question `options` entry (2–4 per question upstream-verified; `data-model.md` Questionnaire `questions` is 1–4), `callback_data` = `raq:<token8>:<qi>:opt:<idx>` ≤64 bytes using the Question `token` (no question text, no secrets); multi-select adds "✔ Submit" (`raq:<token8>:<qi>:send`); always "✏️ Type something" (`raq:<token8>:<qi>:text`); multi-select selection feedback re-edit with ✓/○ markers via `editTelegramView`
- [X] T015 [P] [US1] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/inbound.ts` — `registerTelegramUpdateHandler` with consume/pass policy per `contracts/telegram-presentation.md`: consume `raq:` callbacks whose token maps to a live pending record (validate namespace, live token, in-range `qi`/option idx); single-select tap resolves immediately into `selection`, multi-select accumulates until Send; text arm/disarm (research D4); malformed `raq:` (bad namespace shape/bad token) ⇒ pass, no notice; out-of-range question index on an OWNED token ⇒ consume + clarification note (corrected post-bugfix when-press-button-via-telegram-answer); ambiguous armed text (multiple armed questions) ⇒ refusal note listing candidates, never guessed (Constitution II); duplicate `update_id` ⇒ idempotent pass (one answer per double-tap); **everything else returns `"pass"` unconditionally** (FR-005, pi-telegram prefixes untouched)
- [X] T016 [US1] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/answer.ts` — assemble `AnswerRecord`s per `data-model.md` (`optionIndexes` distinct/in-range matching `multiSelect` cardinality — single: exactly 1; `text` verbatim, never trimmed/transformed; `via` surface tag; `answeredAt`) and emit `rpiv:ask-user:answer` **only when every question of the questionnaire has a recorded answer** (upstream all-or-nothing; contracts/question-event-contract.md I1: never emit for a `toolCallId` absent from the registry); JSON-safe payloads only (I4)
- [X] T017 [US1] Wire the prompt flow in `packages/rpiv-ask-user-question-telegram-bridge/src/index.ts` — on `rpiv:ask-user:prompt` (contained): create registry entry keyed by `toolCallId` (prompt without id ⇒ logged + ignored), attribution placeholder = session scope, `sendTelegramView` each rendered question (scope `{ kind: "instance" }`, credentials from telegram-reactive's existing profile — never re-configured, FR-005/FR-012); on delivery failure set `data-model.md` Questionnaire `deliveryState` to `"delivery_failed"`, log, best-effort notice, max one re-delivery attempt then give up silently — questionnaire stays TUI-answerable (FR-009); idempotent on `toolCallId` for `rpiv:ask-user:blocked { active: true }` corroboration (depends on T010–T016)
- [X] T018 [P] [US1] Unit tests for presentation rendering and callback parsing in `packages/rpiv-ask-user-question-telegram-bridge/tests/unit/presentation.test.ts` and `.../tests/unit/inbound.test.ts` (button/callback_data shape ≤64B, token→record mapping, in-range validation, pass-through policy for foreign callbacks and unarmed text)

**Checkpoint**: US1 complete — standalone Telegram Q&A works end-to-end (quickstart S1 passes). This is the MVP.

---

## Phase 4: User Story 2 — Answer a question raised inside a workflow stage (Priority: P2)

**Goal**: Questions from workflow/nested contexts carry best-effort run/stage attribution and route back to the exact originating context; coexists with the feature-001 workflow bridge without conflict (FR-005/006).

**Independent Test**: quickstart S2 — two live workflow runs, questions from each: correct attribution line; answer to run A reaches only A's context; both extensions installed side-by-side without duplicated messages or lost answers.

### Tests for User Story 2 (write first, ensure they FAIL)

- [X] T019 [P] [US2] Integration tests for attribution + isolation in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/attribution-isolation.test.ts` — fake rpiv-workflow lifecycle: exactly one live run ⇒ `[rpiv | <workflow> | run <runId8>]` header; otherwise explicit "no run attribution" note (never a guessed run, research D6); two concurrent questionnaires in one chat ⇒ answering one never touches the other (FR-011, telegram-presentation I2); rpiv-workflow absent ⇒ attribution degrades to session scope, everything else unaffected (FR-004)

### Implementation for User Story 2

- [X] T020 [P] [US2] Implement `packages/rpiv-ask-user-question-telegram-bridge/src/attribution.ts` — optional `@juicesharp/rpiv-workflow` integration **behind a dynamic-import guard** (absence must not affect any other behavior): `registerLifecycle` from `/startup` to track live runs, run/header readers from `/registration`; produce `Attribution` = `{ kind: "run", runId, workflow }` iff exactly one live run, else `{ kind: "session", note }` (research D6); imports limited to the allow-list in `contracts/upstream-imports.md`
- [X] T021 [US2] Wire attribution into the prompt flow — extend `presentation.ts` header rendering and the `index.ts` prompt handler to consume `attribution.ts` output via `labels.ts` templates (depends on T020, T014)
- [X] T022 [US2] Coexistence integration test in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/coexistence.test.ts` — load this extension's handler alongside feature-001's handler and pi-telegram's own routing with the same telegram profile: non-`raq` updates pass through untouched, no duplicated question messages, no dropped answers (FR-005)

**Checkpoint**: US1 + US2 both independently functional; workflow-attributed, coexistence-safe.

---

## Phase 5: User Story 3 — TUI and Telegram interchangeably, without double answers (Priority: P2)

**Goal**: Single resolution across surfaces — first answer stands, the other surface reflects resolution (edited message, inert buttons), later attempts refused; TUI questionnaire behavior otherwise untouched (FR-007/008).

**Independent Test**: quickstart S3 — TUI-answer then observe Telegram edit; Telegram-answer then observe TUI resolution; stale tap ⇒ "already answered" notice; rapid double-tap ⇒ exactly one answer.

### Tests for User Story 3 (write first, ensure they FAIL)

- [X] T023 [P] [US3] Integration test for the dual-surface race in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/dual-surface.test.ts` — TUI answer (`blocked { active: false }` preceded by `answer-result { ok: true }`, per the T024 discriminator) ⇒ Telegram message edited to resolution note, buttons removed; TUI dismissal (`blocked { active: false }` without a prior ok:true verdict) ⇒ record abandoned, message edited accordingly; Telegram answer ⇒ record resolved, second local resolution attempt refused (question-event-contract I2); rapid double-tap ⇒ one answer (duplicate `update_id` idempotence + first-wins) (SC-004)

### Implementation for User Story 3

- [X] T024 [US3] Implement lifecycle corroboration and verdict-drift handling in `src/answer.ts` + `src/index.ts` (contracts/question-event-contract.md): `blocked { active: false }` on a still-pending record ⇒ deterministic discriminator per contracts/question-event-contract.md — transition to `resolved (via: "tui")` **iff** an `answer-result { ok: true }` was observed earlier for that `toolCallId` (TUI answer); otherwise `abandoned` (TUI dismissal/Esc) — and edit rendered messages (TUI path observed, never intercepted — FR-007); `answer-result { ok: true }` ⇒ `resolved`, disarm text capture; `ok: false, code: "not_found"` ⇒ `abandoned (drift)` + "question ended" edit, no silent retry; other reject codes ⇒ refuse, log with code, surface once, record stays `pending` only if still answerable; every verdict contained (FR-009)
- [X] T025 [US3] Implement resolution/expiry message edits in `presentation.ts` via `editTelegramView` with the resolution note and `replyMarkup: null` (buttons disappear), plus stale-tap refusal notice ("already answered/expired") for non-pending records per telegram-presentation policy rule 2 (FR-008 server-side) (depends on T024, T015)
- [X] T026 [P] [US3] Disabled-baseline equivalence test in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/disabled-baseline.test.ts` — `enabled: false`/missing config ⇒ zero listeners registered, `ask_user_question` behavior indistinguishable from the unmodified host (SC-005, contracts/config.md V4)

**Checkpoint**: US1 + US2 + US3 independently functional; dual-surface safety proven.

---

## Phase 6: Bounded Wait & Expiry (FR-010, cross-cutting)

**Goal**: No question blocks the agent forever — configurable wait bound; expiry releases the wait via the public answer channel and marks the record expired so late inbounds are stale-refused (research D7, quickstart S6).

**Independent Test**: quickstart S6 — `waitSeconds: 60`, pose a question, do not answer; model receives the decline signal with the expiry note; Telegram shows "⏱ expired"; a late tap is stale-refused.

- [X] T027 [P] Integration test with fake timers in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/expiry.test.ts` — expiry at `waitSeconds` emits `{ toolCallId, cancel: true, globalNote: "expired: no answer within configured wait bound" }`; message edited to "⏱ expired"; late callback/text refused; expiry timer cleared when a verdict arrives
- [X] T028 Implement expiry in `src/questions.ts` + `src/answer.ts` — arm the `unref`'d timer from `data-model.md` TelegramBinding/Config `waitSeconds` (default `1800`, clamped 60–86400 by T005) at record creation; on elapse emit the cancel payload above and transition record to `expired`; clear timers on any verdict (D7) (depends on T016, T025)

---

## Phase 7: Polish & Cross-Cutting Concerns

- [X] T029 [P] Static import allow-list enforcement test in `packages/rpiv-ask-user-question-telegram-bridge/tests/unit/import-allowlist.test.ts` — scan `packages/rpiv-ask-user-question-telegram-bridge/src/**` imports and assert every cross-package specifier appears in `contracts/upstream-imports.md` (Constitution III gate; questionnaire root import, `lib/*`, deep `dist/` paths, pi-telegram reserved callback prefixes all forbidden)
- [X] T030 [P] Write `packages/rpiv-ask-user-question-telegram-bridge/README.md` — install, enable via `~/.pi/agent/rpiv-ask-user-telegram.json` schema (from contracts/config.md), relationship to feature-001 (peer, not dependency), quickstart scenario summary; add a workspace pointer in root `README.md`
- [X] T033 [P] Integration fault-injection tests for SC-003 (constitution quality gate: fault-isolation testing mandatory) in `packages/rpiv-ask-user-question-telegram-bridge/tests/integration/fault-injection.test.ts` — inject each failure mode: Telegram API error (`sendTelegramView`/`editTelegramView` throwing), disconnected client (update handler delivery failure), malformed inbound (garbage `raq:` callbacks/text, malformed verdict payloads); assert for each: no throw escapes into the event bus, the host agent and any running workflow continue unaffected, the question remains TUI-answerable (record falls back to TUI-only; verdict path unbroken) (FR-009, SC-003; depends on T017, T021 — run before T031)
- [X] T031 Run the full workspace gate: `npm test` (all packages) and `npm run typecheck` (host-wide); fix any regression introduced by the new package
- [ ] T032 Execute `quickstart.md` manual validation S1–S6 against a live Pi host and record outcomes (MVP gate for demo); additionally run the SC-006 measurement protocol: time question delivery → resolved answer for at least 5 single-question prompts answered from a phone, record each duration and the median (SC-006)

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: no dependencies — start immediately
- **Foundational (Phase 2)**: depends on Setup — **BLOCKS all user stories**
- **US1 (Phase 3)**: after Foundational
- **US2 (Phase 4)**: after Foundational; integrates US1's presentation/prompt flow (T021 depends on T014) but is independently testable per its own harness
- **US3 (Phase 5)**: after Foundational; extends US1's answer/inbound modules (T024/T025 depend on T015/T016)
- **Bounded Wait (Phase 6)**: after US1 implementation (T028 depends on T016, T025)
- **Polish (Phase 7)**: after all desired stories are complete

### User Story Dependencies

- **US1 (P1)**: Foundational only — the MVP; works with no workflow bridge installed
- **US2 (P2)**: Foundational + US1's rendering/wiring (attribution is a display-layer extension over T014/T017)
- **US3 (P2)**: Foundational + US1's answer path (adds cross-surface reflection over T015/T016)

### Within Each User Story

- Integration tests written first and failing before implementation
- Registry/parsing before presentation before wiring
- Core resolution before cross-surface/lifecycle handling
- Story complete before moving to the next priority

### Parallel Opportunities

- T002/T003 parallel; T005/T006/T007 parallel; T008/T009 parallel
- Within US1: T013 (test) alongside nothing else needed; T014/T015 parallel with each other (different files)
- Within US2: T019/T020 parallel; T022 after US2 wiring
- Within US3: T023/T026 parallel with each other
- T029/T030/T033 parallel in Polish (T033 before the T031 full gate)

---

## Parallel Example: User Story 1

```bash
# Launch story-1 implementation tasks together after the registry (T010) lands:
Task: "Render presentation + keyboard in packages/rpiv-ask-user-question-telegram-bridge/src/presentation.ts"   # T014
Task: "Implement update-handler policy in packages/rpiv-ask-user-question-telegram-bridge/src/inbound.ts"        # T015
# Then serialize the answer/wiring chain:
Task: "Assemble + emit answers in src/answer.ts"      # T016 (needs T014, T015 types)
Task: "Wire prompt flow in src/index.ts"             # T017 (needs T016)
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Phase 1 Setup → Phase 2 Foundational (CRITICAL — blocks everything)
2. Phase 3 US1 → **STOP and VALIDATE** via quickstart S1
3. Demo: answer a live agent question from a phone (SC-001, SC-006)

### Incremental Delivery

1. Setup + Foundational → gated, contained skeleton (disabled = zero regression)
2. + US1 → standalone Telegram Q&A (MVP)
3. + US2 → workflow attribution, isolation, coexistence with feature-001
4. + US3 → dual-surface single resolution
5. + Phase 6 → bounded wait (FR-010)
6. Polish → constitution gates (import allow-list), docs, quickstart validation

### Notes

- [P] = different files, no dependencies on incomplete tasks
- Every listener/handler goes through `faults.ts` containment (Constitution I) — no exceptions
- State is keyed by `toolCallId` only; never chat-derived, never global (Constitution II)
- Imports strictly per `contracts/upstream-imports.md` (Constitution III); rpiv-workflow only behind a dynamic-import guard
- Telegram credentials/chat are never stored or re-configured here (FR-012, FR-005)
- Commit after each task or logical group; stop at any checkpoint to validate a story independently
---

## Phase 8: Convergence

- [X] T034 Record the answer arrival timestamp per data-model.md `AnswerRecord.answeredAt` and the spec Key Entity "Answer" ("the time of arrival"): in `packages/rpiv-ask-user-question-telegram-bridge/src/answer.ts` `recordAnswer()`, stamp `answeredAt` (epoch ms at bridge arrival, via the registry's injectable clock) alongside `answeredVia` on the question record, and extend the unit/integration tests to assert it is captured for telegram_button / telegram_text / tui / expiry resolutions per T016 (partial)
