# Quickstart Validation Guide: Ask-User-Question over Telegram

**Feature**: `002-rpiv-ask-user-question-telegram-reactive`

Runnable validation scenarios that prove the feature works end-to-end.
References: [data-model.md](./data-model.md),
[contracts/](./contracts/) (question-event-contract, telegram-presentation,
config, upstream-imports), [research.md](./research.md) (decisions D1–D8).
Implementation detail belongs in `tasks.md` / the implement stage — this guide
is the validation runbook only.

## Prerequisites

- Node ≥22, npm (lockfile-based installs — recorded stack).
- A Pi host with `@carlitose86/pi-telegram-reactive` configured
  (`~/.pi/agent/telegram.json` with a working bot profile + chat) and
  `@juicesharp/rpiv-ask-user-question` installed (provides `ask_user_question`).
- For workflow-attribution scenarios (Story 2): `@juicesharp/rpiv-workflow`
  present; the feature-001 bridge is **optional** in every scenario.

## Setup

```sh
# from repo root (npm workspaces)
npm install
npm run typecheck

# enable the extension
mkdir -p ~/.pi/agent
cat > ~/.pi/agent/rpiv-ask-user-telegram.json <<'EOF'
{ "enabled": true, "waitSeconds": 300 }
EOF
```

Install the extension into the agent's extension path (or run Pi with
`-e packages/rpiv-ask-user-question-telegram-bridge/src/index.ts`).

## Scenarios

### S1 — Standalone round trip (US1, SC-001) — *without* feature-001 installed

1. Start Pi with only this extension installed (verify feature-001 absent).
2. Ask the agent to use `ask_user_question` (e.g. "ask me which of three
   approaches to take").
3. **Expect**: Telegram chat receives the question message(s) with one button
   per option + "✏️ Type something"; agent is blocked.
4. Tap one option → **expect**: agent continues with exactly that option;
   message edited to the resolution note, buttons gone.
5. Repeat with a custom typed answer (tap "✏️ Type something", send multi-line
   text with emoji) → **expect**: verbatim text reaches the agent.

### S2 — Workflow attribution + isolation (US2, SC-002, FR-006)

1. With rpiv-workflow available, start two workflow runs; have a stage in each
   pose a question.
2. **Expect**: messages carry `[rpiv | <workflow> | run <runId8>]` when exactly
   one run is live, else an explicit "no run attribution" note (research D6 —
   never a guessed run).
3. Answer run A's question → **expect**: only A's context receives it; B's
   question stays pending. Repeat the other direction.

### S3 — Dual-surface race (US3, SC-004, FR-008)

1. Pose one question; answer it in the TUI → **expect**: Telegram message shows
   "resolved on terminal", buttons inert/removed.
2. Pose another; answer via Telegram → **expect**: TUI questionnaire closes and
   the model proceeds; a stale tap on the old message yields the
   "already answered" notice, never a second answer.
3. Rapid double-tap a button → **expect**: exactly one answer (duplicate
   `update_id` idempotence + first-wins).

### S4 — Fault injection (SC-003, FR-009)

Inject each failure with the test harness fakes (unit/integration level):

- Telegram API error on delivery → **expect**: agent unaffected, question
  answerable in TUI, one logged diagnostic + best-effort notice.
- Malformed `raq:` callback / unknown token → **expect**: both pass with
  **no notice** (logged only); unowned-token taps fall through to pi-telegram's
  default callback routing (multi-instance safety, bug
  `when-press-button-via-telegram-answer`); no crash.
- Disconnected client mid-answer → **expect**: contained; verdict drift handled
  per question-event-contract I-invariants.

### S5 — Disabled baseline (SC-005, FR-007)

1. Set `enabled: false` (or delete the config) and start Pi.
2. **Expect**: zero listeners registered; `ask_user_question` behaves exactly
   as the unmodified host (TUI questionnaire regression suite passes).

### S6 — Bounded wait (FR-010)

1. Set `waitSeconds: 60`; pose a question; do not answer.
2. **Expect**: after ~60 s the model receives the decline signal with the
   expiry note; Telegram message shows "⏱ expired"; a late tap is stale-refused.

## Test commands

```sh
npm test                                        # all workspace packages
npm test -w rpiv-ask-user-question-telegram-bridge            # this feature only
npm run typecheck                               # host-wide type gate
```

 automated coverage must include: unit (registry state machine, callback
 parsing, config validation), integration (S1–S6 harnesses), the static import
 allow-list check (contracts/upstream-imports.md), and the disabled-baseline
 equivalence test.

## Expected outcomes summary

| Scenario | Proves |
|---|---|
| S1 | FR-001/002/003/004, SC-001 (standalone) |
| S2 | FR-006, SC-002, Constitution II |
| S3 | FR-007/008, SC-004 |
| S4 | FR-009, SC-003, Constitution I |
| S5 | FR-007, SC-005 |
| S6 | FR-010 |