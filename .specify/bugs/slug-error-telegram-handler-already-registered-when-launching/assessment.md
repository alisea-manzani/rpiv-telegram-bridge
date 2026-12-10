# Bug Assessment: "Telegram activity handler is already registered" + repeated "delivery target is not authorized" when a workflow spawns stage child sessions

- **Slug**: slug-error-telegram-handler-already-registered-when-launching
- **Created**: 2026-12-09T21:54Z
- **Source**: pasted text (no URL supplied — URL Trust Policy not applicable; nothing fetched)
- **Verdict**: valid
- **Severity**: high

## Report (verbatim or summarized)

> slug=error-telegram-handler-already-registered When launching a spec-bug workflow, the main telegram thread recieves updates about which stage we're in and out of until the start of stage 4 (assess). After "stage 4:assess started" the TUI shows an error "Telegram activity handler is already registered: rpiv-telegram-bridge-targets", and then, once the stage ends, the TUI shows multiple errors "Telegram delivery target is not authorized for this runtime". This is probably not unique to the spec-bug workflow, just using it as an example. You can look at run 2026-12-09_21-42-37-15fd for reference.

Referenced run: `.rpiv/workflows/runs/2026-12-09_21-42-37-15fd/` — its single session file is a workflow-spawned stage child session (assess stage, dispatched for a different bug slug). The session journal itself contains no error records; the reported errors surface on the launcher TUI/stderr, not in the session log.

Related prior bug: `.specify/bugs/slug-auth-issue-workflows-not-send-any-message/` (same error family; remediation for the pipeline's `target-unauthorized` handling is applied in the working tree, uncommitted).

## Symptom

When a workflow run spawns child stage sessions (SdkWorkflowHost), the TUI logs "Telegram activity handler is already registered: rpiv-telegram-bridge-targets" at child-session start, and multiple "Telegram delivery target is not authorized for this runtime" errors at stage end. Expected: the bridge wires once per process (in the launcher session), child stage sessions either don't load the bridge or wire it without colliding, and no authorization errors leak into the TUI.

## Reproduction

1. Start a pi TUI in a repo with `rpiv-telegram-bridge` loaded as a project extension and an enabled agent-global bridge config (`/root/.pi/agent/rpiv-telegram-bridge.json`, `enabled: true`, `chatId: 381981956`).
2. Launch a workflow (e.g. spec-bug) that runs stages via `ctx.spawnChild` / SdkWorkflowHost child `AgentSession`s.
3. Observe the launcher TUI as the first child stage session spawns: "Telegram activity handler is already registered: rpiv-telegram-bridge-targets" is logged.
4. Observe at stage end: multiple "Telegram delivery target is not authorized for this runtime." errors.

[NEEDS CLARIFICATION: why the error was first noticed at stage 4 (assess) rather than stage 1 — either earlier stages ran inline in the launcher session (no child spawn, no collision) and assess was the first dispatched/lane child, or the same error fired for stages 1–3 unobserved. The launcher-session transcript for run 15fd is not available to confirm.]

## Suspected Code Paths

- `src/index.ts:29` (`BRIDGE_ACTIVITY_HANDLER_ID = "rpiv-telegram-bridge-targets"`) and `src/index.ts:143-152` (`registerTelegramActivityHandler` inside `createBridgeSession`) — fixed handler id, process-global registration.
- `node_modules/@carlitose86/pi-telegram-reactive/lib/activity.ts:147-183` — `getOrCreateTelegramActivityRegistry()` is keyed on `globalThis` (process-wide, shared across every session in one pi process); `registerTelegramActivityHandler` throws `Telegram activity handler is already registered: ${id}` on a second registration of the same id.
- `node_modules/@juicesharp/rpiv-pi/extensions/rpiv-core/sdk-workflow-host.ts:92-152,420` — child sessions are created with `extensionsOverride: withoutAmbientExtensions`, which drops ONLY extensions declaring `pi.ambientObserver: true` (or the transitional `rpiv-warp` denylist). `package.json` of this repo declares `"pi": { "extensions": [...] }` with **no** `ambientObserver` flag → the bridge factory loads into every child stage session.
- `src/index.ts:196-215` (`rpivTelegramBridge` → `pi.on("session_start")` → `createBridgeSession`) — in each child session, `session_start` fires and re-runs the full wiring in the same process.
- `src/index.ts:132-152` + `node_modules/@juicesharp/rpiv-workflow/events.ts:293-301` (`registerLifecycle`) — the lifecycle bundle is registered on a module-global registry BEFORE the throwing activity-handler registration; the throw discards the `disposers` array un-disposed → the child's `pipeline.listeners()` bundle leaks into the global lifecycle registry permanently.
- `src/outbound.ts:235-341` (`deliver`) and `node_modules/@carlitose86/pi-telegram-reactive/lib/delivery.ts:396-405` — stage-end lifecycle events fire every registered pipeline listener (launcher's + each leaked child's); a child pipeline has no bindings and no learned instance target, so it resolves the config `chatId` target and attempts target-scope sends; any target not matching the runtime's `allowedChatId`/live-thread policy yields `target-unauthorized` → "Telegram delivery target is not authorized for this runtime.", logged per event (multiple errors at stage end).

## Root Cause Hypothesis

**Error 1 (high confidence).** The bridge extension is a launcher-session concern, but it carries no `pi.ambientObserver` manifest marker, so SdkWorkflowHost loads it into every child stage session. Each child's `session_start` re-runs `createBridgeSession` in the same process, where the `globalThis`-keyed activity registry already holds the fixed id `rpiv-telegram-bridge-targets` from the launcher wiring — `registerTelegramActivityHandler` throws. The throw is caught by the `session_start` handler and logged (visible in the TUI), leaving the child bridge inactive (harmless for delivery, since the launcher's wiring owns the global lifecycle stream) but noisy.

**Secondary defect from the same path (high confidence).** The throw happens AFTER `registerLifecycle(pipeline.listeners())` succeeded; the catch in `rpivTelegramBridge` never disposes the partial wiring, so the child's lifecycle listener bundle leaks into the global registry. Every subsequent workflow lifecycle event then also drives a zombie pipeline with no bindings — which resolves a config-`chatId` target and attempts target-scope delivery. When that target isn't authorized in the current runtime (chat/thread mismatch, or runtime policy view lacking authority), each event logs "Telegram delivery target is not authorized for this runtime." — and the leak accumulates one more zombie per child session for the process's lifetime.

**Error 2 attribution (medium confidence).** The multiple stage-end "not authorized" errors are consistent with the zombie-listener fan-out above and/or the launcher pipeline's own `target-unauthorized` path before the uncommitted working-tree degrade-retry fix (`src/outbound.ts`, part of the prior bug `slug-auth-issue-workflows-not-send-any-message`). Whether the TUI process for run 15fd was executing pre- or post-fix outbound code is unknown (extensions load at session_start; no reload record found).

## Proposed Remediation

**Preferred** (two-part, both in this repo):

1. **Keep the bridge out of child sessions.** Declare `"ambientObserver": true` under `pi` in `package.json` so SdkWorkflowHost's `withoutAmbientExtensions` drops the bridge before its factory runs in child sessions (`readPiManifestFlag` support exists in installed rpiv-pi ≥ 2.16). This is the documented, self-declared mechanism and eliminates the collision at its source for every workflow, not just spec-bug.
2. **Make wiring failure-safe (defense in depth).** In `createBridgeSession`, wrap the registration sequence so a mid-way failure disposes everything already registered (run `disposers` in reverse on throw, or register the activity handler first and the lifecycle bundle last), and in `rpivTelegramBridge`, guard against a second `session_start` in the same process disposing the previous `wiring` before creating a new one (or short-circuiting when already wired). This removes the class of "leaked lifecycle listener" defects regardless of what throws.

**Alternatives**:
- Try/catch around `registerTelegramActivityHandler` only (swallow duplicate-id): quieter, but leaves the child half-wired (lifecycle bundle still registers or leaks depending on order) — weaker than 1+2.
- Generate a per-session handler id (`rpiv-telegram-bridge-targets:<sessionId>`): avoids the throw but creates N duplicate activity handlers observing the same events in one process — duplicates every `observeActivityTarget` write; not recommended.

**Files likely to change**:
- `package.json` (add `pi.ambientObserver: true`)
- `src/index.ts` (disposal-on-partial-failure; re-`session_start` guard)
- `tests/` (new cases; see below)

**Tests to add or update**:
- Unit: simulating two `session_start` wirings in one process — second must not throw and must not leak a lifecycle bundle (dispose-previous or short-circuit).
- Unit: a failing registration mid-`createBridgeSession` leaves zero registered disposers (no lifecycle leak) — e.g. stub `registerTelegramActivityHandler` to throw and assert `registerLifecycle`'s registry is empty afterward.
- Manifest: `package.json` carries `pi.ambientObserver === true` (guards regressions against child-session loading).

## Risks & Considerations

- `ambientObserver: true` is consumed by rpiv-pi's SdkWorkflowHost (`readPiManifestFlag`, installed ^2.16.0 has it); older hosts without marker support would fall back to the current behavior — the defense-in-depth fix (2) covers that gap.
- If any future feature genuinely needs bridge behavior inside a child session, the flag would have to be revisited — the launcher-session wiring already observes the global lifecycle stream, so child wiring has no unique capability today.
- The uncommitted working-tree changes in `src/outbound.ts` (+73) / `tests/integration/fault-injection.test.ts` (+197) from the prior bug are unlanded; this fix touches adjacent code paths (`src/index.ts` mainly) — coordinate commits to avoid entangling the two fixes.
- No API/migration/security surface; risk is operational noise and duplicate/lost notices, which this fix reduces.

## Open Questions

- [NEEDS CLARIFICATION: were stages 1–3 of the spec-bug run executed inline (no child spawn) with assess (stage 4) being the first dispatched child session, or did the collision fire earlier unobserved? The launcher session transcript for run 15fd is not in the repo.]
- [NEEDS CLARIFICATION: was the TUI process observing run 15fd running pre-fix or post-fix `src/outbound.ts` code (extension loaded at session_start; no reload evidence either way)?]
- [NEEDS CLARIFICATION: exact per-occurrence attribution of the "not authorized" errors — zombie child pipelines vs. the launcher pipeline's pre-fix `target-unauthorized` path — cannot be separated from available logs; no stack traces were captured.]
- [NEEDS CLARIFICATION: whether the runtime's `allowedChatId` for that TUI session equaled the configured chatId 381981956 (would disambiguate why even the config-target sends were unauthorized at stage end).]