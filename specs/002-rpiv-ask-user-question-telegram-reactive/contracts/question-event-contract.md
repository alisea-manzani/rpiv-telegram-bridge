# Contract: Questionnaire Event Consumption (FR-001/002/003/006/008/010)

**Scope**: How the bridge consumes and drives the host's structured-question
capability through `@juicesharp/rpiv-ask-user-question/events` (research D1,
D5, D7). Channel names, payload shapes, and semantics are upstream's
append-only public contract; the bridge is a listener/emitter only.

## Outbound observation (bridge listens)

### `rpiv:ask-user:prompt` → deliver

Payload: `{ questions: ReadonlyArray<{ question, header, multiSelect,
options: ReadonlyArray<{ label, description, hasPreview }> }>, toolCallId? }`.

Bridge behavior:

1. Create the `PendingQuestionRegistry` entry keyed by `toolCallId`
   **synchronously, before the first `await`** in the prompt handler (bug
   `when-press-button-via-telegram-answer`: `blocked{active:true}` is emitted
   right after the prompt event, so the record must already exist — no race;
   a fast Telegram answer arriving in that window cannot hit an empty
   registry). `toolCallId` is always set in practice; a prompt without id is
   logged and ignored — an answer could never name it.
2. Stamp run attribution best-effort **after** record creation (research D6):
   exactly one live run ⇒ run header; otherwise session scope with an explicit
   "no run attribution" note.
3. Render one message per question (see `telegram-presentation.md`) and
   `sendTelegramView` each. Delivery failure ⇒ `deliveryState:
   "delivery_failed"`, log, best-effort notice; the questionnaire stays fully
   answerable in the TUI (FR-009, SC-003). No retry storm: one re-delivery
   attempt max, then give up silently for that questionnaire.

### `rpiv:ask-user:blocked` → lifecycle corroboration

Payload: `{ active: boolean, toolCallId? }`. `active: true` corroborates the
prompt for a record this instance knows (idempotent on `toolCallId`); a
`blocked` for an **unknown** `toolCallId` is logged and ignored — the bridge
has no question text to render, so there is no delivery path when the prompt
event was missed (TUI-answerable);
`active: false` means the wait ended: for a record still `pending`, the bridge
applies the deterministic discriminator — transition to `resolved (via: tui)`
**iff** an `answer-result { ok: true }` was observed earlier for that
`toolCallId` (TUI answer); otherwise `abandoned` (TUI dismissal/Esc). The bridge
never probes the TUI to tell the two apart; this rule is what makes the
dual-surface test (T023) and implementation (T024) deterministic. Edit the
rendered messages (Story 3; FR-007 — observation only, the TUI path is never
intercepted).

## Inbound emission (bridge emits)

### `rpiv:ask-user:answer` → resolve

Payload: `{ toolCallId, requestId?, answers?: AskUserAnswerEntry[],
globalNote?, cancel? }`.

Bridge emission rules:

- `answers` is emitted **only when every question of the questionnaire has a
  recorded answer** (upstream all-or-nothing). Single-select questions resolve
  immediately on tap into `selection`; multi-select accumulates until "✔
  Submit".
- Single-select entry: `{ questionIndex, optionIndexes: [i] }`.
- Multi-select entry: `{ questionIndex, optionIndexes: [...], text? }`.
- Free-text entry: `{ questionIndex, text }` — verbatim user text, never
  trimmed or transformed (FR-002).
- Cancel (TUI-observed Esc is *not* re-emitted; expiry is): on `waitSeconds`
  expiry, `{ toolCallId, cancel: true, globalNote: "expired: no answer within
  configured wait bound" }` (research D7 — the model receives the canonical
  decline signal; the note survives in `details.globalNote`).

### `rpiv:ask-user:answer-result` → verdict handling

Payload: `{ ok, code?, reason?, requestId?, toolCallId? }`.

- `ok: true` ⇒ record `resolved`; edit messages to the resolution note,
  `replyMarkup: null`; disarm text capture.
- `ok: false, code: "not_found"` ⇒ the questionnaire closed first; record
  `abandoned (drift)`, log, edit messages to "question ended". No silent retry.
- `ok: false`, other codes ⇒ refuse, log with the code; while the record is
  still answerable this is log-only (no notice sent), and the abandon path
  surfaces via the question-ended message edit; record stays `pending` only if
  still answerable, else `abandoned (drift)`.
- Every verdict is contained (FR-009): a malformed payload is logged, never
  thrown into the event bus.

## Invariants

- **I1**: The bridge never emits `rpiv:ask-user:answer` for a `toolCallId`
  absent from its registry (FR-011; no fabricated resolutions).
- **I2**: First answer wins upstream; the bridge additionally refuses any
  second local resolution attempt (stale tap ⇒ consume + notice, never a
  second emit) — FR-008 server-side.
- **I3**: The bridge never mutates prompt payloads and never registers a tool
  or command that shadows `ask_user_question` (FR-007).
- **I4**: All emissions are JSON-safe (upstream stability policy rule 5) and
  carry no secrets.
- **I5**: Disabled/unconfigured ⇒ zero listeners on these channels; behavior
  indistinguishable from baseline (SC-005).