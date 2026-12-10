# Contract: Upstream Import Surface (FR-013 / Constitution III)

**Scope**: The exhaustive allow-list of cross-package imports
`packages/rpiv-ask-user-question-telegram-bridge/src/**` may use. Any import outside this
list is a defect (Constitution III: "A dependency on an internal symbol is a
defect, not a shortcut").

## `@juicesharp/rpiv-ask-user-question` (^2.16.0) — allowed specifiers

| Specifier | Symbols used | Purpose |
|---|---|---|
| `@juicesharp/rpiv-ask-user-question/events` | `ASK_USER_PROMPT_EVENT`, `ASK_USER_BLOCKED_EVENT`, `ASK_USER_ANSWER_EVENT`, `ASK_USER_ANSWER_RESULT_EVENT` + payload/entry types | The documented public event contract (research D1): observe prompts/blocks, emit answers, read verdicts |

**Forbidden**: root import (`./index.ts` — the extension composition root; this
package must never load a second copy of the questionnaire extension),
`./ask-user-question`, `./answer-channel`, `./rpc-fallback`, `./presentation`,
`./config`, `./reconcile` internals, any `dist/` deep path.

## `@carlitose86/pi-telegram-reactive` (caret, as published) — allowed specifiers

| Specifier | Symbols used | Purpose |
|---|---|---|
| `@carlitose86/pi-telegram-reactive/delivery` | `sendTelegramView`, `editTelegramView` + view/scope/markup types | Outbound question presentation and resolution edits (D3/D5) |
| `@carlitose86/pi-telegram-reactive/updates` | `registerTelegramUpdateHandler` + update types | Inbound interception, consume/pass allow-list (D3) |

**Conditional**: `/activity` (`registerTelegramActivityHandler`) may be added
only if live target resolution proves necessary — same membrane posture as
feature 001; requires a plan amendment note.

**Forbidden**: root import, `lib/*` ("Intentionally not exposed through a
`./lib/*.ts` export wildcard"), `globalThis.__piTelegramUpdateHandlerRegistry__`
direct use, any `dist/` deep path, pi-telegram-owned callback prefixes
(`compact:`, `new:`, `question:`, `tgbtn:`, `menu:`, `model:`, `thinking:`,
`status:`, `queue:`, `settings:`, `section:`).

## `@juicesharp/rpiv-workflow` (^2.16.0) — OPTIONAL, attribution-only (research D6)

| Specifier | Symbols used | Purpose |
|---|---|---|
| `@juicesharp/rpiv-workflow/startup` | `registerLifecycle` | Track live runs for best-effort display attribution |
| `@juicesharp/rpiv-workflow/registration` | types + run readers (`resolveRun`, `readHeader`, …) | Run/workflow labels for the attribution header |

Loaded behind a dynamic-import guard: absence must not affect any other
behavior (FR-004). **Forbidden**: `/internal`, `/runner`, deep imports.

## Host

| Specifier | Symbols | Purpose |
|---|---|---|
| `@earendil-works/pi-coding-agent` (peer) | `ExtensionAPI` type; `pi.on("session_start"/"session_shutdown")`, `pi.events.on/emit` | Lifecycle + the documented inter-extension event bus (host `docs/extensions.md` § pi.events) |

## Enforcement

- **Static check (test)**: a vitest case scans `packages/rpiv-ask-user-question-telegram-bridge/src/**`
  imports and asserts every cross-package specifier appears in the allow-list
  above (same gate pattern as feature 001).
- **Dependency review**: no `patch-package`, no `overrides`, no postinstall
  patches, no vendored copies; caret ranges on upstreams; CI runs against
  unmodified published installs.
- **Constitution note**: the Integration Boundaries section names two upstreams;
  this feature adds the questionnaire's public `./events` surface as a third
  documented consumer boundary, justified in `plan.md` Constitution Check
  (Principle III row) and research D1.