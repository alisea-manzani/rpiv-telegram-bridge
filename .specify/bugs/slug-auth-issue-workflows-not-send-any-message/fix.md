# Bug Fix: Workflows deliver nothing to Telegram — target-scope authorization failures now degrade instead of silencing the run

- **Slug**: slug-auth-issue-workflows-not-send-any-message
- **Fixed**: 2026-12-09
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

`OutboundPipeline.deliver()` now degrades instead of dying: when a target-scope send fails with `target-unauthorized` or `target-unavailable`, the offending explicit target is retired (bounded to the source actually attempted) and the same rendered message is retried **once** in instance scope, so a single bad target (mismatched `config.chatId` or a stale `/activity`-learned target) can no longer silence an entire run's Telegram stream. A one-time diagnostic now logs when a run's first delivery resolves no target at all, closing the "silent until error" gap.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `src/outbound.ts` | modified | degrade-retry-once in instance scope on `target-unauthorized`/`target-unavailable`; `retireOffendingTarget()` + `retiredConfigChatId` (config-sourced targets also stop being routed into); one-time no-target-resolved diagnostic per run |
| `tests/integration/fault-injection.test.ts` | added tests | 6 new cases in a dedicated describe block (see below) |

No change was needed in `src/index.ts` (the assessment listed it as "possibly"); the one-time target-resolution diagnostic lives naturally inside `deliver()` where target resolution happens. Scope was not expanded beyond the assessment's primary file.

## Diff Highlights

```ts
// src/outbound.ts — deliver(), after a non-ok structured result:
if (target !== undefined && DEGRADABLE_FAILURE_REASONS.has(result.reason)) {
    this.retireOffendingTarget(msg.runId, target);
    this.log(`rpiv-telegram-bridge: retiring stale target for run ${msg.runId} (${result.reason}) — lost channel logged, degrading to instance scope`);
    const retry = await this.send(view, { scope: { kind: "instance" } });
    if (retry.ok) {
        this.handles.set(key, retry.value);
        this.deliveredCount.set(...);
        await this.faults.recordFailure(...); // exactly one FailureRecord even when the retry delivered
        return retry;
    }
}
```

`DEGRADABLE_FAILURE_REASONS` is deliberately `{target-unauthorized, target-unavailable}` only — `commit-unknown`/`transport-*` are never retried (double-post risk per the assessment's Risks section), and `runtime-unavailable` is excluded because instance scope fails identically when the delivery runtime is unbound.

`retireOffendingTarget()` clears exactly the source that failed: the binding target (via `registry.setTarget`), the learned `instanceTarget` if it matched, or the config `chatId` (recorded in `retiredConfigChatId`, skipped by `configTarget()` thereafter). Existing terminal-failure retirement in `handleDeliveryFailure()` is unchanged.

## Tests Added or Updated

- `tests/integration/fault-injection.test.ts` — `target-unauthorized ⇒ message re-attempted once in instance scope and delivered; target retired; exactly one FailureRecord` — pins the preferred remediation core.
- `… :: both scopes fail ⇒ zero deliveries, exactly one logged failure, no throw escapes` — containment invariant preserved.
- `… :: a learned instance target that was the offending source is cleared` — bounded clearing (Risks consideration).
- `… :: a config chatId source that was the offending source is retired — later messages skip it` — resolution-chain fall-through.
- `… :: no target resolvable at all ⇒ instance-scope attempt + one-time diagnostic, outcome unaffected` — diagnostic fires exactly once; Constitution I.
- `… :: commit-unknown is NEVER retried in instance scope` — double-post guard; non-terminal target survives.
- Regression guard "restart reconciliation still strips targets": already covered by `tests/integration/restart.test.ts` (3 tests, still green) — no new test needed.

## Local Verification

- `npm run typecheck` → no errors in `src/` or `tests/` (upstream `.ts` diagnostics filtered).
- `npx vitest run` → **93 passed / 93**, 11 files (incl. fault-injection 12 tests with the 6 new cases; restart reconciliation intact; isolation green).
- Manual check: the existing terminal-`target-unavailable` degradation test still passes — the new retry adds one instance-scope attempt but the final observed scope and retirement behavior are unchanged.
- Re-verified on fix-stage re-dispatch (2026-12-09 21:13 UTC): `npx vitest run` → 11 files, 93/93 pass (fault-injection 12/12); `npm run typecheck` → no errors in `src/` or `tests/`. Working-tree diff re-inspected and confirmed complete against the revised assessment's Preferred Remediation; no source changes were needed on this dispatch.

## Deviations from Assessment

- **Crash-reconciliation**: this stage run followed failed/aborted attempts (assess stage re-entered 4×). Its uncommitted working-tree changes (`src/outbound.ts` +72/−1, `tests/integration/fault-injection.test.ts` +196/−1) were inspected, found complete and consistent with the assessment's Preferred Remediation, and adopted as-is rather than re-applied. No failure memos existed (`.rpiv/artifacts/failures/` absent). Per dispatch, the changed source paths and this report are committed by the pipeline checkpoint — this stage did not commit.
- **Proceeded despite unresolved `[NEEDS CLARIFICATION]` items.** The verdict was `likely valid, needs reproduction`; the dispatch's triage findings direct the fix/tests to close the evidence gaps rather than block, and the applied remediation is branch-agnostic: it cures the structural defect (one bad explicit target silences the whole run) whether the fired branch was `target-unauthorized`, `target-unavailable`, or a config/learned-target mismatch. The remaining clarification items (verbatim TUI error text, `config.chatId` vs `allowedChatId`, extension enabled-state, `/activity` history, start path) are reporter-environment evidence gaps not closable from this repository — they remain open on the assessment. If the verbatim errors turn out to be `runtime-unavailable` or pi-telegram-reactive's own "authority" strings (outbound.js:484-495), the fix does not resolve those — they are deployment/upstream causes and would need re-assessment.
- **Config-target retirement goes one step beyond the assessment's letter** ("clear `binding.target`, and clear `instanceTarget` if it was the source"): a config-sourced failing target is also retired (`retiredConfigChatId`) so subsequent messages fall through instead of re-attempting the same unauthorized chat on every message. This is consistent with the assessment's stated intent and its bounded-retry requirement.
- `src/index.ts` was not modified (listed as "possibly" in the assessment); the diagnostic was implemented in `deliver()` where the resolution chain lives.

## Follow-ups

- Reproduce with the reporter's actual environment to identify which failure branch fired; if `runtime-unavailable` or upstream "authority" strings, re-run `/speckit.bug.assess` (fix is deployment/configuration or upstream, not this code).
- Validate `config.chatId` against the runtime's target policy at first use once pi-telegram-reactive exposes a public target-policy check (currently `@internal`; upstream feature request per gap register).
- Consider learning the instance target from `/delivery` results (assessment alternative D4) to reduce reliance on `config.chatId`.
- `deliver()` cyclomatic complexity rose to ~26 (lint advisory); a future refactor could extract the degrade-retry block — intentionally not done here to keep the change minimal.
- Remove superseded duplicate assessment directories `.specify/bugs/…-2/` and `…-3/` at the pipeline's discretion (noted in the revised assessment's revision note).