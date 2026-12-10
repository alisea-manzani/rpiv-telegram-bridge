# Phase 1 Data Model: Ask-User-Question over Telegram

**Feature**: `002-rpiv-ask-user-question-telegram-reactive` · **Date**: 2026-12-09

All entities are bridge-local, in-memory, and keyed by questionnaire identity
(`toolCallId`) — never global, never chat-derived (Constitution II). Telegram
payload types come from `@carlitose86/pi-telegram-reactive`; questionnaire types
are imported from `@juicesharp/rpiv-ask-user-question/events` (public surface).

## Entities

### Questionnaire

The unit posed by one `ask_user_question` tool call — mirrored from the upstream
prompt event (read-only projection; the bridge never mutates it).

| Field | Type | Source / rule |
|---|---|---|
| `toolCallId` | `string` | Upstream prompt event; always set; **primary key** of every registry entry |
| `questions` | `Question[]` (1–4) | Upstream prompt event, normalized by upstream |
| `receivedAt` | epoch ms (bridge clock) | Set when the prompt event is handled |
| `attribution` | `Attribution` | D6: `{ kind: "run", runId, workflow } | { kind: "session", note }` |
| `deliveryState` | `"pending" | "delivered" | "delivery_failed"` | One state per questionnaire; per-question messages derive from it |

### Question (per-question projection)

| Field | Type | Rule |
|---|---|---|
| `questionIndex` | number (0-based) | Index into the questionnaire's `questions` |
| `text`, `header`, `multiSelect` | string / string / boolean | Upstream values, verbatim |
| `options` | `{ label, description, hasPreview }[]` (2–4) | Upstream values, verbatim |
| `token` | 8-hex string | Stable opaque token; mapping `token → toolCallId` lives only in the local registry; the **only** identifier that may appear in `callback_data` |
| `state` | see state machine below | Per-question resolution state |
| `selection` | `number[]` | Chosen option indexes (multi-select accumulates; single-select overwrites) |
| `textArmed` | boolean | True after "✏️ Type something" tap; false once consumed, superseded, or the record leaves `pending` |
| `messageId` | number | Telegram message id of this question's rendered message (for `editTelegramView`) |

### AnswerRecord

The resolution captured when a question resolves — maps 1:1 onto the upstream
`AskUserAnswerEntry` (JSON-safe by contract).

| Field | Type | Rule |
|---|---|---|
| `questionIndex` | number | Target question |
| `optionIndexes` | `number[]?` | Exactly one for single-select; ≥0 distinct for multi-select |
| `text` | `string?` | Verbatim custom text (multi-line/emoji preserved); must not be blank upstream |
| `via` | `"telegram_button" | "telegram_text" | "tui" | "expiry"` | Answering surface (spec Key Entity: Answer) |
| `answeredAt` | epoch ms | Time of arrival at the bridge |

### PendingQuestionRegistry

Bridge-local tracking structure (spec Key Entity: Pending Question Record).

- Keyed by `toolCallId`; value = `{ questionnaire, questions: QuestionState[], expiresAt }`.
- Capacity bound: ≤8 live questionnaires (overflow still delivers; expiry reclaims).
- Expiry timers `unref`'d; cleared on any verdict (D7).
- No cross-process persistence (spec Assumptions: durable cross-machine state
  out of scope); a process restart leaves in-flight questionnaires to their
  TUI — the bridge simply stops observing them.

### TelegramBinding / Config (spec Key Entity)

| Field | Type | Rule |
|---|---|---|
| `enabled` | boolean (default `false`) | `false`/absent ⇒ zero listeners, zero messages (SC-005) |
| `waitSeconds` | number (default `1800`, valid 60–86400) | FR-010 bound (D7) |
| `labels` | `{ questionGlyph?: string; typeSomethingLabel?: string }` (defaults "❓", "✏️ Type something") | Optional non-secret display tweaks (`contracts/config.md`; T005) |
| Telegram credentials/chat | — | **Not stored here**; resolved by telegram-reactive's existing profile config (FR-005 shared configuration, FR-012 no secrets in source) |

Storage location: extension-owned JSON file under the agent dir (same posture
as feature-001 config); schema in `contracts/config.md`.

## State transitions

Per-question state machine (questionnaire resolves only when **every** question
has an answer or the whole thing is cancelled — upstream all-or-nothing rule):

```text
            ┌───────────── tap option (single-select: resolve immediately) ─────────┐
            │             tap option (multi-select: accumulate selection)           │
            ▼                                                                       │
 pending ──┬── tap "✏️ Type something" ──► textArmed ── text message ──────────────┤
           │                                     └─ disarmed on timeout/other tap ─┘
           ├── emit rpiv:ask-user:answer (all questions answered / Submit) ──► verdict
           │        verdict.ok ──────────────────────────────────────────► resolved
           │        verdict reject "not_found" ─────────────────► abandoned (drift)*
           │        verdict reject (other codes) ────► stays pending only if still
           │                                            answerable, else abandoned (drift)*
           ├── blocked{active:false} with prior answer-result ok:true ──► resolved (via=tui)
           ├── blocked{active:false} without prior ok:true verdict ────► abandoned (via=tui)
           └── waitSeconds elapses ──► emit cancel+globalNote ────────────► expired
 resolved | abandoned | expired ── any later callback/text for the token
           (owned by THIS instance) ──► refused (consume + "already answered/
           expired" notice; never forwarded). Callbacks for tokens no record in
           this instance owns pass silently (no notice).
```

\* A verdict reject means the local record drifted from upstream: `not_found`
always transitions the record to `abandoned`; other reject codes abandon it only
when it is no longer answerable — in both cases with a logged cause, and the
bridge never retries a refused answer silently (matches
`contracts/question-event-contract.md` and T024). The two `blocked{active:false}`
edges use the contract's deterministic discriminator: a preceding
`answer-result { ok: true }` for the same `toolCallId` means TUI answer
(`resolved`); without it, TUI dismissal/Esc (`abandoned`).

Validation rules enforced bridge-side before any emit (defense in depth;
upstream re-validates):

- `optionIndexes` distinct, in range, and matching the question's `multiSelect`
  cardinality (single: exactly 1).
- `text` non-blank after trim check upstream's rule (verbatim otherwise).
- All questions of a questionnaire answered before the all-or-nothing emit —
  except single-select flow, which may emit as soon as the last question
  resolves.
- Callback data: namespace `raq:`; consume + notice applies **only to tokens
  owned by this instance** — live pending (execute), non-pending
  (already-answered/expired notice), or out-of-range question index
  (clarification); unowned tokens pass silently — ownership-based policy per
  `contracts/telegram-presentation.md`.