# Quickstart Validation Guide: RPIV Workflow Telegram Bridge

**Purpose**: Runnable scenarios that prove the feature works end-to-end.
References: [data-model.md](./data-model.md), [contracts/](./contracts/),
[research.md](./research.md). This is a validation guide, not implementation
detail — task-level breakdown belongs to `/speckit.tasks`.

## Prerequisites

- Node 22; pnpm/npm available; repo checked out on `main` (the implementation
  shipped on main).
- Pi coding agent installed with both upstream extensions available:
  `@juicesharp/rpiv-workflow` and `@carlitose86/pi-telegram-reactive`
  (unmodified published installs — SC-007).
- Known upstream gap G7 (research.md): pi-telegram-reactive does not declare
  `pi.ambientObserver`; until a patched install ships, add
  `"ambientObserver": true` to the installed package's `package.json` **and**
  `dist/package.json`, then fully restart Pi (see README "Child-session
  isolation").
- A configured Telegram connection: `/telegram-setup` + `/telegram-connect`
  completed in the host Pi session (leader instance with a live thread).
- The bridge built and installed as a sibling Pi extension
  (`pi.extensions` → `packages/rpiv-workflow-telegram-bridge/src/index.ts` per package.json).

## Setup

```bash
npm install            # installs bridge deps (both upstreams as dependencies)
                     # (no build step — TS sources load directly)
npm test               # vitest: unit + integration + import allow-list gate (see scenarios V1-V7 below automated)
```

Enable the bridge (contracts/bridge-config.md):

```jsonc
// .rpiv/telegram-bridge.json
{ "enabled": true, "spawn": { "enabled": true, "maxConcurrent": 3 } }
```

## Validation scenarios

### V1 — Outbound observation (US1 / FR-001, FR-011, SC-001, SC-004)

1. Start any multi-stage workflow run in the host session.
2. **Expect**: in the Telegram chat, one attributed message per lifecycle
   event, each headed `[rpiv | <workflow> | run <id8> | stage N:<name>]`;
   stage completion messages include the `Output` rendering; a terminal notice
   (`✅ run completed`) appears at `onWorkflowEnd`.
3. **Expect**: 100% of stage events delivered while the connection is healthy
   (no silent drops).

### V2 — Concurrent isolation (US3 / FR-004, FR-009, SC-002)

1. Start ≥3 workflows concurrently (bridge `/start <name>` ×3 or host-spawned).
2. **Expect**: every delivered message carries its own run identity; no
   message body, error, or status from run A ever appears under run B's
   binding; all runs complete.
3. Automated gate: `packages/rpiv-workflow-telegram-bridge/tests/integration/isolation.test.ts` (two concurrent fake
   runs; assert zero cross-delivery).

### V3 — Inbound interaction (US2 / FR-003, FR-012, SC-005)

1. Bridge-spawn a run; send `/cancel` in its thread → **expect** abort
   confirmation and `⛔ run cancelled` notice; workflow outcome recorded as
   cancelled, host unaffected.
2. After a run ends, send plain text in its thread → **expect** "run has
   ended / captured" response (or continuation resume when configured); no
   error anywhere (US2 scenario 3).
3. Send `/status` → **expect** binding state row.
4. **Expect**: reply handling latency <5 s from Telegram receipt to bridge
   action (SC-005); measure via fence timestamps in logs.

### V4 — Fault injection (US4 / FR-005, FR-006, SC-003) — mandatory gate

Inject each failure class and verify workflow outcome is **unchanged** vs
baseline, and every failure produced a log record (+ best-effort Telegram
notice where a channel existed):

| Injected failure | Expect |
|---|---|
| Telegram API unreachable during stage output | workflow completes; delivery failure logged (`sink: both` after one instance-scope retry, or `dropped` when no channel exists); no crash |
| Malformed inbound update in a bound thread | handler returns promptly, FailureRecord logged, `"consume"` or safe `"pass"`; no throw escapes |
| Update for unknown thread | `"pass"`; default routing intact; zero bridge state change |
| Stale delivery handle (`stale-handle`) | one re-send attempt via instance scope, then logged; never fatal |
| Bridge config invalid/unparseable | bridge disabled at `session_start`; workflows run baseline-identical |

### V5 — Disabled baseline (FR-010, SC-006)

1. Set `enabled: false` (or delete config); restart host session.
2. Run workflows → **expect**: no bridge listeners registered (assert via
   log/`recordTelegramRuntimeEvent` absence), behavior identical to
   uninstalled baseline.

### V6 — Restart reconciliation (spec edge case)

1. Start a run, kill the host process mid-run, restart.
2. **Expect**: binding reconciled from `bindings.json` + upstream run readers;
   thread receives `⏹ run ended (bridge restarted)`; no stale binding routes
   inbound messages; no duplicate terminal notices.

### V7 — Upstream immutability (SC-007) — mandatory gate

```bash
npm test                 # includes the static import allow-list scan (packages/rpiv-workflow-telegram-bridge/tests/integration/import-surface.test.ts; contracts/upstream-imports.md)
git diff --stat node_modules/@juicesharp/rpiv-workflow node_modules/@carlitose86/pi-telegram-reactive 2>/dev/null || true
grep -R "patch-package\|overrides" package.json || echo "no patches"
```

**Expect**: zero imports outside the allow-list; zero modifications to either
upstream install.

## Expected end state

All of V1–V7 pass ⇒ the bridge satisfies US1–US4, FR-001…FR-012 at the
granularity the upstream public contracts allow (see research.md gap register
G1–G7 for the documented degradations: thread multiplexing, no
live-context injection, and no child-session opt-out).