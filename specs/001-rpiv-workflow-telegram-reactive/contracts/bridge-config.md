# Contract: Bridge Configuration (FR-010)

**Scope**: The bridge's own configuration surface. The bridge never mutates
`telegram.json` (upstream defers config mutation to companions/operators).

## File location & precedence

1. Repo-local: `<cwd>/.rpiv/telegram-bridge.json` (per-project overrides)
2. Agent-global: `<agent-dir>/rpiv-telegram-bridge.json`

Missing or unparseable file ⇒ bridge **disabled** (logged once at
`session_start`, never fatal).

## Schema

```jsonc
{
  "enabled": true,                 // required; false/absent ⇒ inert extension
  "targetProfile": "work",         // optional; telegram-reactive profile name — v1 RESERVED (parse-only)
  "chatId": "123456789",           // optional; explicit chat for target-scope delivery
  "spawn": {
    "enabled": false,              // allow inbound commands to start workflows
    "maxConcurrent": 3             // 1..10; gates bridge-spawned runs (self-mutex, Gap G6)
  },
  "logLevel": "info"               // "info" | "warn" | "error"
}
```

`targetProfile` is **reserved (parse-only)** in v1: it is accepted, typed,
and preserved, but no code consumes it — outbound target resolution uses only
`binding.target` → instance target → `chatId` — and it is not validated
against `telegram.json`. Declaring it reserved keeps accepted config honest
(documented as reserved, not dead); consuming or validating it later is a
non-breaking addition. README/config reference must carry the same
reserved marking (tasks.md T033).

## Invariants

- **I1 — No secrets**: the schema rejects any field resembling a token/key; the
  bot token remains solely in telegram-reactive's `telegram.json` (env-reference
  support is an upstream feature). Constitution: Integration Boundaries.
- **I2 — Disabled == absent**: with `enabled: false` or no file, the extension
  registers zero listeners, zero update handlers, and writes zero files.
  Workflow behavior is indistinguishable from no-extension baseline (SC-006).
- **I3 — Read-only upstream config**: the bridge may read documented stable keys
  of `telegram.json` (profile existence, `allowedUserId`) for validation only.
  No v1 code path reads `telegram.json`, so this permission is permissive, not
  an obligation; `targetProfile` is accordingly reserved (parse-only) and its
  acceptance creates no validation duty.
- **I4 — Fail-safe parse**: invalid JSON or schema violation ⇒ disabled + one
  logged diagnostic; the host agent and all workflows are unaffected (FR-005).

## Runtime state file (not user config)

`<agent-dir>/rpiv-telegram-bridge/bindings.json` — bridge-managed reconciliation
state per data-model.md (WorkflowRunBinding, non-secret fields only). The user
never edits it; it is deleted wholesale when stale beyond reconciliation.