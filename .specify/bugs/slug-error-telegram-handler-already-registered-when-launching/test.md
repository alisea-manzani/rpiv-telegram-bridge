# Bug Verification: Telegram activity-handler collision + zombie lifecycle listeners in workflow child sessions

- **Slug**: slug-error-telegram-handler-already-registered-when-launching
- **Tested**: 2026-12-09T21:59Z
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: partial

## Summary

The fix's deterministic regression tests (manifest marker, zero-residue on mid-wiring failure, re-entered `session_start` guard) all pass, the full suite (12 files / 96 tests) and type-check are clean, and the installed rpiv-pi 2.16.0 consumer of `pi.ambientObserver` is statically confirmed. However, the original end-to-end reproduction — launching a live workflow from a pi TUI with the Telegram bridge active and observing both error strings disappear — was **not exercised** in this session (requires a live TUI, an enabled agent-global bridge config, and a real Telegram chat), so the result is recorded as `partial` per the skill's no-over-claim rule.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| Reproduction (post-fix, original steps) | Launch workflow from live pi TUI with bridge extension + Telegram chat | not-run | Requires live TUI + enabled bridge config + real chat; destructive/network-dependent — no explicit consent to run in this dispatch. Automated equivalent below. |
| Automated equivalent: collision mechanism pinned | `npx vitest run tests/integration/child-session-collision.test.ts` | pass | 3/3 tests: manifest flag, zero lifecycle residue on throw, re-entry guard (7ms) |
| New / updated tests | covered by row above (`child-session-collision.test.ts`) | pass | Exactly the 3 cases listed in fix.md |
| Regression suite | `npx vitest run` | pass | 12 files / 96 tests passed, exit 0 — includes the pre-existing 93 unaffected |
| Lint / type-check | `npm run typecheck` | pass | "no errors in src/ or tests/" (upstream .ts-source diagnostics filtered), exit 0 |
| Static: fix artifacts present | grep `package.json`, `src/index.ts`, test file | pass | `ambientObserver: true` at package.json:14; `disposeAll` (index.ts:120) with rethrow at :178/:194; re-entry guard at :225 |
| Static: consumer of manifest flag exists | grep installed rpiv-pi `sdk-workflow-host.ts` | pass | rpiv-pi 2.16.0: `AMBIENT_OBSERVER_MANIFEST_FLAG`, `readPiManifestFlag` (:114), `isAmbientChildExtension` (:138), pre-factory filter in `withoutAmbientExtensions` (:150) |

## Output Excerpts

```text
$ npx vitest run tests/integration/child-session-collision.test.ts
 ✓ tests/integration/child-session-collision.test.ts (3 tests) 7ms
 Test Files  1 passed (1)
      Tests  3 passed (3)

$ npx vitest run
 Test Files  12 passed (12)
      Tests  96 passed (96)

$ npm run typecheck
typecheck: no errors in src/ or tests/ (upstream .ts-source diagnostics filtered)
```

```text
$ grep -n "ambientObserver" package.json
14:    "ambientObserver": true,

$ grep -n "ambientObserver|readPiManifestFlag|isAmbientChildExtension" .../rpiv-pi/extensions/rpiv-core/sdk-workflow-host.ts
92:export const AMBIENT_OBSERVER_MANIFEST_FLAG = "ambientObserver";
114:export function readPiManifestFlag(resolvedPath: string, flag: string): boolean {
139:	if (readPiManifestFlag(ext.resolvedPath ?? "", AMBIENT_OBSERVER_MANIFEST_FLAG)) return true;
```

## Residual Risks

- **End-to-end reproduction not performed.** The TUI-level symptom ("Telegram activity handler is already registered" at child spawn; multiple "delivery target is not authorized" at stage end) was not re-observed absent in a live run. Confidence rests on the deterministic unit/integration pins of the exact collision and leak mechanism.
- The second symptom's per-occurrence attribution (zombie child pipelines vs. the launcher's pre-fix `target-unauthorized` path from the prior bug `slug-auth-issue-workflows-not-send-any-message`, whose outbound fix is uncommitted in the same working tree) remains open — see the assessment's Open Questions.
- Older rpiv-pi hosts (< 2.16, no `readPiManifestFlag` support) fall back to child-session loading; the defense-in-depth wiring changes cover the residue/leak there, but the "already registered" log line itself can still fire (caught and handled) on such hosts.
- Test results reflect the current working tree, which also contains the uncommitted `src/outbound.ts` changes from the prior bug — regression results are joint, not isolated to this fix's diff.

## Recommendation

Hold as `partial` — every automated check passes and the mechanism-level regression tests are green, but the live TUI/Telegram reproduction from the assessment was not exercised, so this cannot be marked `verified`. If a live launcher run with the bridge enabled is available (or explicitly consented for a test chat), re-run the original reproduction once and flip the result to `verified`; otherwise close with the recorded caveat.
