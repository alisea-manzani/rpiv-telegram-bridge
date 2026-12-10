# rpiv-ask-user-question-telegram-bridge

A Pi extension that bridges the host's structured-question capability
(`ask_user_question`, provided by `@juicesharp/rpiv-ask-user-question`) to
Telegram — without touching the TUI, the questionnaire package, or any
upstream internals.

Every posed questionnaire is delivered as an attributed message with **one
inline button per proposed answer** plus a **"✏️ Type something"** free-text
affordance. Taps and typed text resolve the question **exactly once** through
the questionnaire package's documented public event contract
(`rpiv:ask-user:*` channels on `pi.events`), and the waiting agent continues.

## What it does

- **Standalone (MVP)** — works with no workflow bridge installed: question →
  one Telegram message per question with buttons; tap or type → the answer
  returns to the agent verbatim.
- **Workflow attribution** — with `@juicesharp/rpiv-workflow` present,
  questions raised while exactly one run is live carry a
  `[rpiv | <workflow> | run <runId8>]` header; otherwise an explicit "no run
  attribution" note (ambiguity is never guessed).
- **Dual-surface safety** — TUI and Telegram answers are mutually exclusive:
  the first answer stands, the other surface's message is edited to the
  resolution (buttons removed), later attempts are refused.
- **Bounded wait** — unanswered questions expire after `waitSeconds`
  (default 1800 s); the agent receives the canonical decline signal and the
  Telegram message shows "⏱ expired".
- **Fault isolation** — every listener/handler is contained: a bridge failure
  is logged and surfaced once, never alters the agent, a running workflow, or
  the questionnaire (which stays fully TUI-answerable).

## Install

This package is a workspace member (`packages/rpiv-ask-user-question-telegram-bridge`). In a
Pi host, install it as an extension package (same posture as any Pi extension).
It requires `@carlitose86/pi-telegram-reactive` connected in the same process
(Telegram credentials/chat come from telegram-reactive's **existing profile** —
this extension never stores or re-configures them).

`@juicesharp/rpiv-workflow` is an **optional peer** (attribution only); the
extension functions fully without it.

## Enable

Create `~/.pi/agent/rpiv-ask-user-telegram.json` (or
`$PI_CODING_AGENT_DIR/rpiv-ask-user-telegram.json`):

```json
{
  "enabled": true,
  "waitSeconds": 1800,
  "labels": {
    "questionGlyph": "❓",
    "typeSomethingLabel": "✏️ Type something"
  }
}
```

| Field | Default | Notes |
|---|---|---|
| `enabled` | `false` | `false`/absent ⇒ the extension registers **zero** listeners and zero update handlers — behavior indistinguishable from the unmodified host. Re-read on `session_start` only (no hot reload). |
| `waitSeconds` | `1800` | Valid 60–86400; out-of-range values are clamped with a warning. |
| `labels` | — | Optional non-secret display tweaks. |

No secrets, ever: a bot token or chat id in this file is a defect (the config
is rejected and the bridge stays disabled). Telegram credentials live in
telegram-reactive's profile config.

## Relationship to the workflow bridge (feature 001)

Peer, not dependency. `rpiv-workflow-telegram-bridge` (repo root) and this
package are independent extensions; both may be installed side-by-side on the
same Telegram profile. This extension consumes only `raq:`-namespaced
callbacks and armed text — everything else passes untouched to the workflow
bridge and pi-telegram's own routing (proven by the coexistence test).

**Multi-instance deployments.** RPIV workflow stages run as child Pi sessions
*inside the launcher process*, each wiring its own bridge instance — and
pi-telegram dispatches every update through a process-global handler registry
where the first `consume` wins. The bridge therefore consumes **only tokens
this instance created**: unknown-token and malformed `raq:` callbacks pass
with no notice, so the owning instance later in the chain can still record
the tap (bug `when-press-button-via-telegram-answer`). Do not "fix" this by
consuming unknown tokens — that starves the owner. Trade-off: a tap on a
deferred button whose owner session is gone falls through to pi-telegram's
default callback routing (`[callback] <data>` prompt turn).

## Imports (Constitution III)

Only documented public surfaces: `@juicesharp/rpiv-ask-user-question/events`,
`@carlitose86/pi-telegram-reactive/delivery` + `/updates`, and (optionally,
behind a dynamic-import guard) `@juicesharp/rpiv-workflow/startup`. Enforced
by `tests/unit/import-allowlist.test.ts`.

## Quickstart scenarios

- **S1** — install alone, pose a question, tap an option ⇒ agent receives
  exactly it; repeat with a multi-line/emoji custom answer.
- **S2** — two live workflow runs ⇒ correct attribution per question; answers
  route back only to their originating context.
- **S3** — TUI-answer then observe the Telegram edit; Telegram-answer then
  observe TUI resolution; stale taps ⇒ "already answered".
- **S6** — `waitSeconds: 60`, do not answer ⇒ decline signal + "⏱ expired";
  late taps stale-refused.

## Development

```sh
npm test         # vitest (unit + integration, from this package)
npm run typecheck
```

From the repo root, `npm test` / `npm run typecheck` run the workspace gate
across both packages.