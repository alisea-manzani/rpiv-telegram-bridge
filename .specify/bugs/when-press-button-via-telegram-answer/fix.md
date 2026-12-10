# Bug Fix: Telegram button tap stolen by non-owning bridge instance in multi-instance deployments

- **Slug**: when-press-button-via-telegram-answer
- **Fixed**: 2026-12-09T23:58:13Z
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

The `raq:` callback-consume policy assumed one bridge instance per process; in real deployments (RPIV workflow child sessions inside the launcher process) every session wires its own instance into pi-telegram's process-global handler registry, and the earliest-registered non-owner consumed unknown tokens with a "button no longer valid" notice, starving the owner. The unknown-token and malformed-callback branches now **pass with no notice** (only records the instance itself created may be consumed), and the registry record is created **synchronously** in the prompt handler before the attribution await, eliminating the "prompt event missed" race log.

## Changes

| File | Change | Notes |
|------|--------|-------|
| `packages/ask-user-telegram-bridge/src/inbound.ts` | modified | Unknown-token branch and malformed-callback branch return `"pass"` with **no** notify; log wording changed `consume …` → `pass …`. Owned-token branches (out-of-range index, stale/answered/expired) keep consume + notice. Header policy docstring updated. |
| `packages/ask-user-telegram-bridge/src/index.ts` | modified | Prompt handler creates the registry record synchronously with session-scope attribution (`NO_RUN_ATTRIBUTION_NOTE`) before the first `await`, then stamps `record.attribution` from the tracker when it resolves (before delivery). |
| `packages/ask-user-telegram-bridge/tests/unit/inbound.test.ts` | modified test + added test | Unknown-token test flipped to `pass` + zero notices; new malformed-callback `pass` test; out-of-range (owned) test renamed to make ownership explicit. |
| `packages/ask-user-telegram-bridge/tests/integration/multi-instance.test.ts` | added test | Two instances on one shared fake registry: non-owner passes, owner consumes and records; blocked-after-prompt race with a **pending** attribution tracker; truly-unowned token falls through. |
| `specs/002-rpiv-ask-user-question-telegram-reactive/contracts/telegram-presentation.md` | modified | Policy section updated: consume list now includes out-of-range-on-owned-token; malformed/unknown-token moved to the pass bucket with the multi-instance rationale and the verified pi-telegram fallback behavior. I3 tightened to "owned by this instance". |
| `packages/ask-user-telegram-bridge/README.md` | modified | New "Multi-instance deployments" paragraph documenting the consume-only-what-you-own policy and the dead-button trade-off. |

## Diff Highlights

```ts
// inbound.ts — unknown token (was: notify + "consume")
const found = this.deps.registry.lookupToken(parsed.token);
if (found === undefined) {
  // Token not owned by THIS instance ⇒ pass, no notice. … a later-registered
  // handler may own the token; consuming here would starve the owner.
  this.log(`ask-user-telegram-bridge: pass unowned-token raq callback update=${updateId ?? "-"}`);
  return "pass";
}
```

```ts
// index.ts — record exists before the first await (was: await attribution → create)
const record = registry.create(toolCallId, prompt.questions, {
  kind: "session",
  note: NO_RUN_ATTRIBUTION_NOTE,
});
if (record.deliveryState !== "pending") return; // idempotent on toolCallId
record.attribution = (await attributionPromise).current(); // stamp before delivery
```

## Tests Added or Updated

- `tests/integration/multi-instance.test.ts::non-owner instance passes another instance's token; the owner consumes and records the answer` — pins the primary fix: launcher instance (registered first, non-owner) returns `"pass"` with zero notices; child instance consumes and emits exactly one `rpiv:ask-user:answer`.
- `tests/integration/multi-instance.test.ts::blocked{active:true} right after the prompt finds the record even while attribution is pending` — pins the race fix: record created before the attribution await; no "prompt event missed" log; delivery + attribution stamp unaffected.
- `tests/integration/multi-instance.test.ts::truly unowned token … falls through to pi-telegram's default routing` — dead-token taps pass through untouched (no bridge notice, nothing fabricated).
- `tests/unit/inbound.test.ts::unknown token ⇒ pass with no notice` and `::malformed raq callback ⇒ pass with no notice` — post-fix unit contract.
- Kept green unchanged: stale/answered/expired consume+notice, out-of-range-on-owned consume+notice, duplicate-`update_id` idempotence, all coexistence/fault-injection tests.

## Local Verification

- Commands run: `npx vitest run` (packages/ask-user-telegram-bridge) → **15 files, 106 tests passed** (was 104; +2 new integration, +1 new unit, 1 flipped).
- Commands run: `npx tsc --noEmit` → no errors in package source/tests; only pre-existing errors inside `node_modules/@juicesharp/rpiv-workflow` peers (untouched by this fix).
- Manual checks: read pi-telegram `lib/updates.ts` dispatch (first `"consume"` wins, `globalThis` registry) and `lib/routing.ts` default callback path to confirm the fall-through behavior (see clarification resolutions below).

### Clarification gaps closed (from the assessment's Open Questions / triage findings)

1. **`update=(guid)` shape** — RESOLVED (ruled out). The bridge logs `update=${raw.update_id ?? "-"}`, and pi-telegram's update admission (`lib/updates.ts:524`) rejects any `update_id` that is not a safe non-negative integer *before* dispatch — a GUID could never reach a handler. The `(guid)` in the user report is user masking; no `RawInboundUpdate` shape mismatch exists and none is implicated in this bug.
2. **Which TUI lines the user saw** — RESOLVED (evidence-based). The report conflates two separate log lines: `consume unknown-token raq callback …` is emitted by the launcher instance L (step 6 of the repro), while `blocked for unknown toolCall … (prompt event missed — TUI-answerable)` is emitted by the child instance C's ordering race (step 4). Both are explained by the assessment; this fix removes the first (pass, no consume) and the second (synchronous record creation).
3. **pi-telegram behavior for an unconsumed `raq:` callback** — RESOLVED, and it differs from the assessment's expectation. Verified in `lib/routing.ts` (~L2123–2160): callback data that no extension consumes and pi-telegram does not own is enqueued as a **prompt turn** with content `[callback] <data>` (priority lane) and the callback query is answered **silently** (`answerCallbackQuery(query.id)` with no text) — *not* an alert or spinner timeout. The assessment preferred plain pass anyway (global-ownership check rejected as reintroducing global mutable state); the fix follows that preference. The corrected fallback behavior is documented in the contract artifact and README instead.
4. **Whether the reporter saw the failure for a launcher-session question** — NOT RESOLVABLE from code; requires the reporter. Noted as an open follow-up below. If it occurred, a second cause (e.g. session reload clearing the registry while Telegram messages persist) would apply — the fix does not address that scenario either way.

## Deviations from Assessment

- **No remediation deviation** — the preferred fix was applied exactly as proposed (pass-without-notice on unknown/malformed; synchronous record creation; consume+notice retained only for owned records).
- **One risk-assessment correction**: the assessment expected the dead-button fall-through to be "likely a generic alert/spinner-timeout"; verification showed it is a `[callback] <data>` **prompt turn enqueued to the agent** plus a silent callback answer (see gap 3 above). This is slightly worse UX for truly dead buttons (the agent receives the raw callback string as a turn) but strictly better for the reported bug, and the assessment's decision criterion (prefer plain pass over a global-ownership check) stands. Documented in the contract/README rather than re-litigated.

## Follow-ups

- Ask the reporter whether the failure ever occurred for a question asked **directly in the launcher session** (open question 4); if yes, re-assess for a session-reload cause.
- Dead-button UX: a tap after the owner session is disposed now reaches the agent as a `[callback] raq:…` prompt turn. If this proves noisy, a future (separate) change could add a process-global "no live instance knows this token" ownership check — deliberately rejected here per the assessment.
- Per-instance capacity bound (8 live questionnaires) is per instance, not per process — noted in the assessment's risks; out of scope, worth a follow-up issue.
- Commit the changed source paths together with this report (pipeline checkpoint will do so — not committed by this stage).