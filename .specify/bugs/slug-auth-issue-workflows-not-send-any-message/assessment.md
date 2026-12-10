# Bug Assessment: Workflows deliver nothing to Telegram; authorization/authority errors surface in the TUI instead

- **Slug**: slug-auth-issue-workflows-not-send-any-message
- **Created**: 2026-12-09
- **Revised**: 2026-12-09 (crash-reconciliation re-run of the assess stage; re-confirmed 2026-12-09 21:15 UTC on post-crash dispatch)
- **Source**: pasted text (no URL supplied — URL Trust Policy not applicable)
- **Verdict**: likely valid, needs reproduction
- **Severity**: high
- **Status**: remediation applied in working tree (uncommitted) — tests green (93/93); reporter evidence gaps remain open

## Revision note (this run)

This assessment is a reconciliation re-run. Prior crashed attempts of this pipeline
(`assess` re-entered 4 times, max 3, "Backward-jump limit exceeded") left:

- This directory: an earlier `assessment.md` (verdict: likely valid, high) plus a `fix.md`
  (status: applied) — reconciled and preserved below.
- Uncommitted working-tree changes in `src/outbound.ts` (+73) and
  `tests/integration/fault-injection.test.ts` (+197) — verified consistent with `fix.md`
  (degrade-retry-once in instance scope, `retireOffendingTarget()`, `retiredConfigChatId`,
  one-time no-target-resolved diagnostic, 6 new tests). Test suite passes: 11 files, 93 tests,
  0 failures (`npx vitest run`, 2026-12-09).
- Duplicate directories `…-2/` and `…-3/`, each holding only an `assessment.md` for the same
  report. Both were produced by attempts that refused this pinned slug per the automated-mode
  uniqueness rule and suffixed instead — that churn is the most plausible cause of the assess
  stage re-entry loop. This run uses the pinned slug/directory as dispatched; `-2` and `-3` are
  superseded duplicates and were deleted in this reconciliation run (their content was strictly
  stale: `-2` still described this file as "corrupted remnants", a claim superseded by the
  completed reconciliation below).
- Re-verified this run (2026-12-09 21:11 UTC): `npx vitest run` → 11 files, 93/93 tests pass,
  including the 12 fault-injection tests with the 6 fix cases — the applied remediation and this
  assessment are consistent with the current working tree.
- Post-crash re-verification (2026-12-09 21:15 UTC, after the assess stage's backward-jump abort):
  `.specify/bugs/` contains only this directory (the `-2`/`-3` duplicates remain deleted);
  `src/outbound.ts` (+73) and `tests/integration/fault-injection.test.ts` (+197) re-inspected and
  confirmed complete against `./fix.md` (degrade-retry-once, `retireOffendingTarget()`,
  `retiredConfigChatId`, one-time no-target diagnostic, 6 new tests); `npx vitest run` → 11 files,
  93/93 pass. `.rpiv/artifacts/failures/` still absent — the only failure record for this bug is
  `.rpiv/artifacts/verdicts/2026-12-09_20-44-33-0ad5/` (triage: `bug`, fix-outcome: `re-assess`).
  No source files were modified by this assess run; verdict and severity are unchanged.
- The fix-review verdict (`.rpiv/artifacts/verdicts/2026-12-09_20-44-33-0ad5/fix-outcome.json`)
  returned `outcome: re-assess` because the fix proceeded despite unresolved
  `[NEEDS CLARIFICATION]` items; it is branch-agnostic and this re-assessment folds that
  finding in below.
- `.rpiv/artifacts/failures/` does not exist — no failure memos to consult.
- No extension hooks are registered (`.specify/extensions.yml` → `hooks: {}`); pre/post hook
  checks skipped.

## Report (verbatim or summarized)

Verbatim report:

> slug=auth-issue Workflows do not send any message to telegram, spawning authorization/authority errors in the TUI instead

No stack trace, no verbatim TUI error text, no environment description (bridge config contents,
telegram-reactive profile state, how the workflow was started) was supplied.

## Symptom

When a rpiv-workflow run executes, the bridge is expected to deliver attributed lifecycle messages
(`▶ workflow started`, `… stage … started`, terminal notice, etc.) to Telegram; instead no messages
arrive in Telegram and errors matching the "authorization/authority" vocabulary appear in the TUI
(via the bridge's `console.error` log sink, which surfaces in the terminal/TUI).

The phrase "authorization/authority" maps precisely onto strings reachable in this stack:

- `target-unauthorized: "Telegram delivery target is not authorized for this runtime."` —
  `node_modules/@carlitose86/pi-telegram-reactive/dist/lib/delivery.js:157` (returned by
  `sendTelegramView` when an explicit `{kind:"target"}` scope fails the runtime's target-policy
  check).
- `runtime-unavailable: "Telegram delivery runtime is unavailable in this Pi session."` —
  `dist/lib/delivery.js:471` (no bound delivery runtime).
- `target-unavailable: "Telegram delivery instance target is unavailable."` —
  `dist/lib/delivery.js:167` (runtime bound but no instance target: no follower/leader/allowedChatId).
- `"Assistant output has no authorized Telegram target."` / `"…lost admission authority…"` —
  `dist/lib/outbound.js:495,484` (pi-telegram-reactive's internal *authority* vocabulary — likely
  what the reporter means by "authority errors").

## Reproduction

1. Install the bridge and run `pi-telegram-reactive` in the same Pi process; set
   `.rpiv/telegram-bridge.json` `enabled: true`.
2. Run any named workflow in the TUI (not via Telegram `/start`).
3. Observe: zero attributed messages in Telegram; TUI shows bridge diagnostics containing
   delivery-failure text (`delivery failed (target-unauthorized: …)` /
   `⚠ bridge delivery error …` or `runtime-unavailable` / `target-unavailable`).

Exact reproduction is environment-dependent; the following are unverified:

- [NEEDS CLARIFICATION: the verbatim TUI error text(s) the reporter saw — `target-unauthorized`
  vs `runtime-unavailable` vs `target-unavailable` vs an "authority" string from
  pi-telegram-reactive itself. Each points to a different branch below.]
- [NEEDS CLARIFICATION: bridge config contents — whether `chatId` is set, and whether it matches
  the telegram-reactive `allowedChatId` (the chat the bot runtime is bound to).]
- [NEEDS CLARIFICATION: whether the telegram-reactive extension is enabled/initialized in the same
  Pi process/profile the workflow runs in, and whether `/activity` ever fired (i.e., whether the
  bridge ever learned an instance target).]
- [NEEDS CLARIFICATION: how the workflow was started (TUI skill invocation vs Telegram `/start`) —
  `/start` additionally requires an execution-host integration and fails closed with a different
  message (`bridge-spawn requires an execution-host integration (rpiv-pi)`), which is a distinct
  known behavior, not this bug.]

## Suspected Code Paths

Pre-fix (commit `1625ffc`) locations of the structural defect; the applied working-tree fix
changes `deliver()` behavior at these sites:

- `src/outbound.ts` (`resolveTarget`/`scopeFor`/`configTarget`) — target resolution order
  `binding.target → instanceTarget → config.chatId`; any resolved target becomes an explicit
  `{kind:"target"}` scope, which the delivery runtime only accepts if it exactly matches the
  runtime's allowed chat and (for thread targets) a follower/leader/live target. A mismatch ⇒
  `target-unauthorized` for **every** message.
- `src/outbound.ts` (`deliver`) — pre-fix, a `{ok:false}` target-scope result went straight to
  `handleDeliveryFailure` with **no retry of the message itself** in instance scope, so a single
  bad target silenced the entire run's stream.
- `src/index.ts` (`trySurfaceNotice`) — the single fallback notice uses `{kind:"instance"}` scope;
  if the delivery runtime is unbound or has no instance target this also fails
  (`runtime-unavailable`/`target-unavailable`), so the user gets **nothing in Telegram** — matching
  the report exactly.
- `src/index.ts` (`log = console.error`) — every failure diagnostic is emitted via `console.error`,
  which surfaces in the TUI — the observed "errors in the TUI instead".
- `src/outbound.ts` + `src/index.ts` — `instanceTarget` is learned **only** from `/activity` events
  (upstream Gap G5); in a TUI-only session where `/activity` never fires, no instance target exists
  and delivery depends entirely on `config.chatId`.
- `node_modules/@carlitose86/pi-telegram-reactive/dist/lib/delivery.js:157,167,471` — the three
  failure strings that produce the reported symptom classes (authorization / unavailable).
- `src/registry.ts` — restart reconciliation strips persisted targets ("stale targets are never
  routed into after a restart"), so a persisted-target mismatch is less likely than a live
  config/learned-target mismatch, but mid-session thread churn can still stale a learned
  `{chatId, threadId}` target (`isTelegramDeliveryExplicitTargetAuthorized`, delivery.js:129-142).

## Root Cause Hypothesis

**Confidence: medium.** The delivery pipeline was almost certainly executing (the reporter sees its
error diagnostics), but every delivery attempt failed at target resolution and the pre-fix failure
path structurally could not deliver anything: explicit-target scope fails authorization when the
resolved target (config `chatId`, or an `/activity`-learned target) does not match the delivery
runtime's allowed chat/live targets, and the one fallback notice (instance scope) also fails when
the telegram-reactive delivery runtime is unbound or has no instance target — leaving zero Telegram
messages and only `console.error` diagnostics in the TUI. The most probable single trigger is a
target/configuration mismatch: `config.chatId` that does not equal the runtime's `allowedChatId`
(the bridge never validates it against `telegram.json` — `targetProfile` is reserved/parse-only per
contracts/bridge-config.md I3), or an instance target never learned because `/activity` never fired
in a TUI-driven session. A secondary contributing defect: on `target-unauthorized`/`target-unavailable`
for the *message itself*, pre-fix `deliver()` recorded a failure but never retried the message in
instance scope, so a single bad target silenced the entire run's stream even when instance scope
would work.

## Proposed Remediation

**Preferred — APPLIED (uncommitted, tests green)**: Make delivery degrade instead of dying. In
`OutboundPipeline.deliver()` (`src/outbound.ts`), when a target-scope send fails with
`target-unauthorized` or `target-unavailable` (`DEGRADABLE_FAILURE_REASONS` — deliberately excludes
`commit-unknown`/`transport-*` double-post risk and `runtime-unavailable`, where instance scope
fails identically): (a) retire the offending explicit target via `retireOffendingTarget()` — bounded
to the source actually attempted (binding target, learned instance target, or config `chatId` via
`retiredConfigChatId`) — and (b) retry the same rendered message **once** in instance scope,
recording exactly one FailureRecord even when the retry delivers. A one-time per-run diagnostic now
logs when the first delivery resolves no target at all, closing the "silent until error" gap. Full
detail in `./fix.md`.

**Alternatives** (not taken):
- *Config-validation only*: reject/warn at `session_start` when `config.chatId` looks mismatched —
  impossible without a public target-policy API (pi-telegram-reactive v0.1.9 exposes none;
  `isExplicitTargetAuthorized` is `@internal`); would require an upstream change.
- *Learn instance target eagerly*: also learn targets from `/delivery` results or any successful
  send — narrower fix, does not cure a wrong `config.chatId`.

**Files changed** (working tree, uncommitted):
- `src/outbound.ts`
- `tests/integration/fault-injection.test.ts`

`src/index.ts` needed no change — the diagnostic lives in `deliver()` where target resolution
happens (noted as a deviation in `fix.md`).

**Tests added** (all passing — 6 new cases in `tests/integration/fault-injection.test.ts`):
- `target-unauthorized` ⇒ message re-attempted once in instance scope and delivered; target retired;
  exactly one FailureRecord.
- `target-unavailable` ⇒ same degrade behavior.
- Target and instance scope both fail ⇒ zero deliveries, logged failure, no throw escapes
  (containment invariant).
- `commit-unknown`/`transport-*` are never retried.
- No target resolvable at all ⇒ instance-scope attempt + one-time diagnostic, run unaffected.
- Retired config chatId is never routed into again.

## Risks & Considerations

- Retry-once in instance scope could double-post if a send partially committed — mitigated: retry
  is restricted to `target-unauthorized`/`target-unavailable` only, never `commit-unknown`/`transport-*`.
- Clearing `instanceTarget` on unauthorized failure could over-react if the mismatch is transient
  (runtime rebind) — mitigated: clearing is bounded to the source target actually attempted.
- Invariants preserved: I2 (disabled ⇒ inert) and Constitution I (bridge failures never alter
  workflow outcomes) — the full suite (93 tests) passes with the fix.
- The report's "authority" wording may partly come from pi-telegram-reactive's own assistant-output
  authority path (outbound.js:484-495); if the verbatim errors turn out to be those, or
  `runtime-unavailable`, the root cause is the upstream extension's turn-admission or deployment
  configuration, and the applied fix does **not** resolve those — re-scope required (this is the
  fix-review verdict's `re-assess` trigger; see Open Questions).
- The fix is uncommitted; if the pipeline discards the working tree, the remediation must be
  re-applied (the `fix.md` diff highlights are sufficient to reconstruct it).

## Open Questions

- [NEEDS CLARIFICATION: verbatim TUI error text — determines which failure branch
  (`target-unauthorized` / `runtime-unavailable` / `target-unavailable` / upstream "authority"
  strings) actually fired. The applied fix cures only the first two-bridge-reason branches;
  `runtime-unavailable` and upstream authority strings are deployment/upstream causes.]
- [NEEDS CLARIFICATION: bridge config `chatId` value vs the telegram-reactive `allowedChatId`
  (bound chat) — mismatch would make every explicit-target send unauthorized.]
- [NEEDS CLARIFICATION: was the telegram-reactive extension enabled and initialized in the same Pi
  process when the workflow ran? If not, `runtime-unavailable` explains everything and the fix is
  deployment/configuration, not code.]
- [NEEDS CLARIFICATION: did `/activity` ever fire in the session (any prior Telegram-driven turn)?
  Without it the bridge has no instance target and depends solely on `config.chatId` (pre-fix).]