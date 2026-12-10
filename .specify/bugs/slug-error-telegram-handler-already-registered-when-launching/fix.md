# Bug Fix: Telegram activity handler collision + zombie lifecycle listeners in workflow child sessions

- **Slug**: slug-error-telegram-handler-already-registered-when-launching
- **Fixed**: 2026-12-09T22:05Z
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Declared `pi.ambientObserver: true` in `package.json` so SdkWorkflowHost's `withoutAmbientExtensions` drops the bridge before its factory runs in child stage sessions (eliminating the "activity handler is already registered" collision at its source), and made `createBridgeSession` disposal-safe on mid-sequence registration failure plus guarded re-entered `session_start` so no lifecycle-listener bundle can leak into the global registry (defense in depth for older hosts without marker support).

## Changes

| File | Change | Notes |
|------|--------|-------|
| `package.json` | modified | added `"ambientObserver": true` under `pi`; consumed by installed rpiv-pi 2.16.0 `readPiManifestFlag`/`isAmbientChildExtension` (verified present in `sdk-workflow-host.ts`) |
| `src/index.ts` | modified | `createBridgeSession`: registration sequence (lifecycle bundle → activity handler → inbound → status line) wrapped in try/catch that runs disposers in reverse and rethrows on mid-way failure; `rpivTelegramBridge`: re-entered `session_start` disposes the previous `wiring` before re-wiring |
| `tests/integration/child-session-collision.test.ts` | added test | 3 regression cases pinning the manifest flag, zero-residue on failing registration, and re-entry guard |

## Diff Highlights

```ts
// src/index.ts — partial-failure disposal (no lifecycle leak on throw)
const disposeAll = (): void => {
    for (const dispose of disposers.splice(0).reverse()) {
        try { dispose(); } catch { /* best-effort teardown */ }
    }
};
try {
    disposers.push(registerLifecycle(pipeline.listeners()));
    disposers.push(registerTelegramActivityHandler({ id: BRIDGE_ACTIVITY_HANDLER_ID, ... }));
    ...
} catch (err) {
    // Mid-way registration failure: undo everything already wired so the
    // child session (or any second wiring attempt) leaves zero residue.
    disposeAll();
    throw err;
}
```

```ts
// src/index.ts — re-entered session_start guard
if (wiring !== undefined) {
    log("rpiv-telegram-bridge: session_start re-entry — disposing previous wiring");
    wiring.dispose();
    wiring = undefined;
}
```

```json
// package.json
"pi": { "ambientObserver": true, "extensions": ["./src/index.ts"] }
```

## Tests Added or Updated

- `tests/integration/child-session-collision.test.ts::manifest declares pi.ambientObserver so SdkWorkflowHost keeps the bridge out of child sessions` — guards the manifest marker against regression (child-session loading).
- `tests/integration/child-session-collision.test.ts::a failing activity-handler registration mid-wiring leaves zero lifecycle residue` — stubs `registerTelegramActivityHandler` to throw the production duplicate-id error; asserts the lifecycle listener registered before the throw is disposed (live-registry count 0).
- `tests/integration/child-session-collision.test.ts::a re-entered session_start disposes the previous wiring instead of leaking a second bundle` — drives `rpivTelegramBridge` with a fake ExtensionAPI; two `session_start` events must not throw, must keep exactly one live lifecycle bundle, and `session_shutdown` must dispose it.

## Local Verification

- Commands run: `npx vitest run` → 12 files / 96 tests passed (includes the 3 new cases; the pre-existing 93 unaffected)
- Commands run: `npm run typecheck` → no errors in src/ or tests/
- Manual checks: verified installed rpiv-pi 2.16.0 `extensions/rpiv-core/sdk-workflow-host.ts` reads `pi.ambientObserver === true` from the manifest owning `resolvedPath` via `readPiManifestFlag` (memoized, fail-soft) and filters extensions pre-factory in `withoutAmbientExtensions` — so the marker takes effect without any bridge-side code change.

## Deviations from Assessment

None. Both parts of the preferred remediation were applied as proposed (manifest marker + failure-safe wiring with previous-wiring disposal on re-`session_start`, per the assessment's first listed option).

## Notes on Assessment Open Questions (not blocking; recorded for the pipeline record)

- The launcher-session transcript for run `2026-12-09_21-42-37-15fd` is still unavailable, so whether stages 1–3 ran inline or the collision fired unobserved earlier remains unconfirmed. This does not affect the fix: the collision mechanism is process-level and reproduces for any dispatched child, which the new tests pin deterministically.
- Whether the observing TUI ran pre- or post-fix `src/outbound.ts` (prior bug `slug-auth-issue-workflows-not-send-any-message`, uncommitted in the same working tree), the `allowedChatId` equality for that session, and per-occurrence error attribution likewise remain open. The zombie-listener leak fixed here was firing regardless of the outbound-code version, and the uncommitted outbound degrade-retry work remains a separate concern per the assessment's Risks section.

## Follow-ups

- Commit this fix separately from the uncommitted `src/outbound.ts` (+73) / `tests/integration/fault-injection.test.ts` (+197) changes from `slug-auth-issue-workflows-not-send-any-message` to avoid entangling the two fixes (per assessment Risks).
- If any future feature genuinely needs bridge behavior inside a child stage session, revisit `ambientObserver: true` — today the launcher wiring already owns the global lifecycle stream and child wiring has no unique capability.
- Optional: capture stack traces (or a `console.error(err)` of the original Error object) in the `session_start` wiring-failure log so future occurrences of this error family are attributable per-occurrence.