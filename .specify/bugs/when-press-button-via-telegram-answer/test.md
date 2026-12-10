# Bug Verification: Telegram button tap stolen by non-owning bridge instance

- **Slug**: when-press-button-via-telegram-answer
- **Tested**: 2026-12-10T00:01:06Z
- **Assessment**: ./assessment.md
- **Fix**: ./fix.md
- **Result**: verified

## Summary

The fix holds: the post-fix automated equivalent of the reported reproduction (two bridge instances sharing one process-global update-handler registry; a tap on the child instance's token first seen by the launcher instance) now passes through the non-owner and is consumed by the owner, which records the answer — the "button no longer valid" starvation no longer occurs. Full package suite (106 tests, including all new/updated tests) and the official type-check are green; no regressions found. Live end-to-end reproduction against a real Telegram deployment was not exercised (see Residual Risks); reproduction was performed via the multi-instance integration test designed to model assessment repro steps 5–6 exactly.

## Checks Performed

| Check | Command / Action | Result | Notes |
|-------|------------------|--------|-------|
| Reproduction (post-fix) | `npx vitest run tests/integration/multi-instance.test.ts` (automated equivalent of assessment repro) | pass | Non-owner passes, owner consumes and records the answer; blocked-after-prompt race finds the record; truly-unowned token falls through. Live Telegram E2E itself skipped — requires production launcher+workflow deployment and a real tap; not reproducible in this environment. |
| New / updated tests | `npx vitest run tests/integration/multi-instance.test.ts tests/unit/inbound.test.ts --reporter=verbose` | pass | 16/16 named tests pass, incl. "unknown token ⇒ pass with no notice", "malformed raq callback ⇒ pass with no notice", and the 3 multi-instance routing tests. |
| Regression suite | `npx vitest run` (packages/ask-user-telegram-bridge) | pass | 15 files, 106 tests passed (8.62s) — matches the count claimed in fix.md; stale/answered/expired consume+notice, idempotence, coexistence, fault-injection, roundtrip, dual-surface all green. |
| Lint / type-check | `npm run typecheck` (packages/ask-user-telegram-bridge) | pass | "no errors in src/ or tests/ (upstream .ts-source diagnostics filtered)"; raw `tsc --noEmit` errors exist only inside `node_modules/@juicesharp/rpiv-workflow` peers, pre-existing and untouched by this fix. |
| Source-vs-report diff audit | read `src/inbound.ts` (unknown/malformed branches → `return "pass"`, no notify; owned-token branches keep consume+notice) and `src/index.ts` (record created synchronously with `NO_RUN_ATTRIBUTION_NOTE` before first `await`, attribution stamped at L204) | pass | Changes match fix.md "Diff Highlights" verbatim; all listed modified/new files present in the working tree. |

## Output Excerpts

```
✓ tests/integration/multi-instance.test.ts > non-owner instance passes another instance's token; the owner consumes and records the answer 5ms
✓ tests/integration/multi-instance.test.ts > blocked{active:true} right after the prompt finds the record even while attribution is pending (no 'prompt event missed') 1ms
✓ tests/integration/multi-instance.test.ts > truly unowned token (no instance owns it) still passes — falls through to pi-telegram's default routing 0ms
✓ tests/unit/inbound.test.ts > unknown token ⇒ pass with no notice (a later instance may own it; never starve the owner) 0ms
✓ tests/unit/inbound.test.ts > malformed raq callback ⇒ pass with no notice (never routed, never consumed) 0ms
```

```
Test Files  15 passed (15)
     Tests  106 passed (106)
  Duration  8.62s
```

```
typecheck: no errors in src/ or tests/ (upstream .ts-source diagnostics filtered)
```

## Residual Risks

- **No live Telegram E2E**: the original reproduction (real Telegram tap inside a live RPIV workflow run) requires a production launcher deployment and was not exercised; verification rests on the multi-instance integration test, which models the process-global registry dispatch and consume-verdict chain the assessment identified as the root cause, plus code inspection confirming the branch-level behavior change.
- **Open question 4 from the assessment remains unresolved**: whether the reporter ever saw the failure for a question asked directly in the launcher session (would imply a second cause, e.g. session reload clearing the registry). The fix does not address that scenario either way.
- **Dead-button UX change**: taps on tokens owned by no live instance now fall through to pi-telegram's default routing (a `[callback] raq:…` prompt turn + silent callback answer, per fix.md gap-3 verification) instead of the bridge's clarification notice. Accepted trade-off, documented in contract/README; may prove noisy (follow-up already recorded in fix.md).
- Uncommitted working-tree changes were verified as-is; the pipeline checkpoint commits them.

## Recommendation

Close the bug — verified. The automated equivalent of the reported reproduction passes, the full regression suite (106 tests) and type-check are green, and the source changes match the fix report exactly. Keep the fix.md follow-ups open separately (reporter confirmation for launcher-session questions; dead-button UX noise watch), but none blocks closure.