# Contract: Extension Configuration (FR-012 / SC-005)

**Scope**: The bridge-local config file. Telegram credentials/chat are
**out of scope** — they are resolved by `@carlitose86/pi-telegram-reactive`'s
existing profile config (`~/.pi/agent/telegram.json` or
`PI_CODING_AGENT_DIR`-relative), which is how FR-005 "shared Telegram
configuration honored" is satisfied without duplicating secrets.

## File

- Location: `<agent-dir>/rpiv-ask-user-telegram.json` (agent dir resolved the
  same way as feature-001: `PI_CODING_AGENT_DIR` or `~/.pi/agent`).
- Format: JSON, UTF-8. Missing file ⇒ defaults with `enabled: false`.
- No secrets, ever (Constitution Integration Boundaries). A bot token or chat
  id found here is a defect — the **entire config** is rejected and the bridge
  disabled with the V1 diagnostic (V5).

## Schema

```ts
interface AskUserTelegramConfig {
  /** Master switch. false/absent ⇒ zero listeners, zero messages (SC-005). */
  enabled: boolean;                       // default: false
  /** FR-010 wait bound in seconds. Valid range 60–86400. */
  waitSeconds: number;                   // default: 1800
  /** Optional display tweaks; all optional, all non-secret. */
  labels?: {
    /** Prefix for the attribution header; default "❓". */
    questionGlyph?: string;
    /** Free-text button label; default "✏️ Type something". */
    typeSomethingLabel?: string;
  };
}
```

## Validation rules

- **V1**: Unparseable JSON or unknown-shape file ⇒ treat as disabled, log one
  diagnostic naming the file and the parse problem (fail inert, never crash —
  Principle I).
- **V2**: `waitSeconds` outside 60–86400 ⇒ clamp to the nearest bound and log
  a warning (a misconfigured bound must not disable the feature nor block the
  agent forever). A non-finite `waitSeconds` falls back to the 1800 default
  with a warning.
- **V3**: Config is re-read on `session_start` only (no hot reload in v1;
  documented).
- **V4**: Disabled ⇒ the extension registers **no** event listeners and **no**
  update handler; the integration test asserts byte-identical behavior against
  the no-extension baseline (SC-005).
- **V5**: Any secret-like key anywhere in the file (including `chatId`/
  `chat_id`/`botId`) ⇒ the ENTIRE config is rejected ⇒ bridge disabled with the
  V1 diagnostic (fail inert — a credential here is a defect, never a value to
  strip).
- **V6**: Unknown keys are logged and ignored (forward-compatible) — the config
  still loads.

## Environment

| Variable | Effect |
|---|---|
| `PI_CODING_AGENT_DIR` | Relocates the agent dir (config file + telegram profile together) |
| (none required) | Everything else runs on telegram-reactive's configured profile |