# Contract: Telegram Presentation & Inbound (FR-001/002/005/006/008/011)

**Scope**: Message rendering, callback namespace, and update-handler policy for
question delivery and answers (research D3, D4, D5).

## Outbound message shape

One message per question (a 1–4-question questionnaire renders 1–4 messages
sharing a questionnaire header line). Delivered via `sendTelegramView()` with
`scope: { kind: "instance" }` (the configured profile's target; credentials and
chat are **not** re-configured here — FR-005/FR-012).

```text
❓ [rpiv | <workflow> | run <runId8>]   ← attribution line (research D6;
   Question 2/3 · "Auth method"           omitted → "Session question 2/3")
   <full question text>
   ○ Option A — description…             ← rendered as inline buttons below
   ○ Option B — description…
   [replyMarkup: inline keyboard]
```

Inline keyboard (`TelegramInlineKeyboardMarkup`), per question:

- One button per option: `label` = option label truncated to fit (≤60 chars
  upstream), `callback_data` = `raq:<token8>:<qi>:opt:<idx>`.
- Multi-select only: "✔ Submit" → `raq:<token8>:<qi>:send`.
- Always: "✏️ Type something" → `raq:<token8>:<qi>:text` (arms capture, D4).
- `callback_data` stays ≤64 bytes: token is 8 hex chars; no question text, no
  secrets (callback-namespaces.md).

Selection feedback on multi-select: after each option tap the keyboard is
re-edited (`editTelegramView`) with checked markers (`✓ A`, `✓ B`, `○ C`).

Resolution/expiry edits (D5): `editTelegramView` with the resolution note and
`replyMarkup: null` — buttons disappear; a non-retractable tap is then refused
by the handler policy below.

## Callback namespace

`raq:<token8>:<qi>:<action>[:<arg>]` — actions: `opt:<idx>`, `text`, `send`.
`raq:` is extension-owned (not a pi-telegram reserved prefix). `token8` maps to
`toolCallId` **only** in the local registry; callbacks are untrusted input and
are validated fully (namespace, live token, in-range indices) before any
side effect.

## Update-handler policy (`registerTelegramUpdateHandler`)

Return `"consume"` **only** for:

1. `callback_data` matching `raq:` whose token maps to a **live pending**
   record → execute the action, log the consume with `toolCallId` + action.
2. `callback_data` matching `raq:` whose token maps to a **non-pending**
   record → consume + "already answered/expired" notice (FR-008; never
   forwarded, never a second emit).
3. `callback_data` matching `raq:` whose token maps to a record **this
   instance owns** but the question index is out of range → consume +
   clarification note (ownership is proven by the token).
4. Plain text from the configured chat **while exactly one question is armed**
   for text capture on that chat → the answer (D4); disarm after use.

Everything else returns `"pass"` unconditionally:

- All pi-telegram-owned prefixes and non-`raq` callbacks (never consume what
  another extension or the host owns — `updates.md` rule).
- Plain text with zero armed questions, or with **multiple** armed questions
  (ambiguous ⇒ refusal note listing candidates, spec Edge Case "Ambiguous
  target"; Constitution II — never guessed).
- Malformed `raq:` data (bad namespace shape, bad token, bad indices) →
  pass, **no notice** (never routed; no instance can prove ownership).
- `raq:` callbacks whose token maps to **no record in this instance** →
  pass, **no notice**. Multi-instance deployment note: RPIV workflow child
  sessions each wire their own bridge instance into pi-telegram's
  process-global update-handler registry (`globalThis`, first `consume`
  wins). A non-owning instance that consumed another instance's token would
  starve the owner — the user sees "button no longer valid" while the owning
  instance never receives the tap (bug `when-press-button-via-telegram-answer`).
  Only tokens this instance created may be consumed. If **no** instance owns
  the token (owner session already disposed), the tap falls through to
  pi-telegram's default callback routing, which enqueues the raw
  `[callback] <data>` string as a prompt turn and answers the callback query
  silently (verified in `routing.ts`).
- Duplicate `update_id`s are idempotent-passed (rapid double-tap ⇒ one answer,
  SC-004).

## Concurrency invariants

- **I1**: Each question message carries exactly one question's token/index —
  answering one never touches another (FR-011).
- **I2**: Several questionnaires may be live in one chat; every message is
  self-identifying (header + token) so no chat-level routing guess is ever
  needed.
- **I3**: The handler never consumes updates it cannot attribute to a live
  pending question **owned by this instance** — feature-001's handler, other
  bridge instances, and pi-telegram's own routing keep working untouched
  (FR-005).