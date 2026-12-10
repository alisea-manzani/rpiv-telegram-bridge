# Bug Assessment: Telegram button tap on workflow-child ask-user question is consumed by a non-owning bridge instance

- **Slug**: when-press-button-via-telegram-answer
- **Created**: 2026-12-09
- **Source**: pasted text (no URL supplied — URL Trust Policy not engaged)
- **Verdict**: valid
- **Severity**: high

## Report (verbatim)

> When I press a button via telegram to answer a question, it says "that button is n longer valid - the question was closed or replaced", and on the TUI it says "consume unknown-token raq callback update=(guid) (prompt event missed - TUI-answerable).

## Symptom

Tapping an option button on a Telegram question message renders "⚠ that button is no longer valid — the question was closed or replaced." instead of recording the answer, while the TUI log shows `consume unknown-token raq callback update=…` and `blocked for unknown toolCall … ignored (prompt event missed — TUI-answerable)`. Expected: the tap resolves the question and the answer is emitted upstream (`rpiv:ask-user:answer`), exactly as it works for questions asked directly in the launcher session.

## Reproduction

1. Start Pi with both `rpiv-workflow-telegram-bridge` and `packages/ask-user-telegram-bridge` installed (as in `~/.pi/agent/settings.json`), Telegram connected. The launcher session wires bridge instance **L**.
2. Start an RPIV workflow. Stages run as child Pi sessions **inside the launcher process** (rpiv-pi `SdkWorkflowHost`, per-child resource loader + per-child `eventBus`; see README §"Child-session isolation"). `ask-user-telegram-bridge` does not declare `pi.ambientObserver`, so it is loaded into each child too — wiring bridge instance **C** with its own empty registry.
3. The child stage calls `ask_user_question`. The prompt event goes out on the **child's** bus, so only instance C creates a record, generates the per-question token, and delivers the Telegram message with `raq:<token>:<qi>:opt:<idx>` buttons. (Instance L never sees this prompt — buses are per-session, confirmed in `rpiv-pi/extensions/rpiv-core/sdk-workflow-host.ts` "PER-CHILD eventBus".)
4. Meanwhile the tool synchronously emits `rpiv:ask-user:blocked {active:true}` immediately after the prompt emit; the bridge's async prompt handler is still suspended at `await attributionPromise` (dynamic import) before `registry.create`, so instance C logs `blocked for unknown toolCall … (prompt event missed — TUI-answerable)` — a benign-but-confusing race log, emitted for essentially every bridged question.
5. The user taps a button. pi-telegram dispatches every update through the **process-global** handler registry (`globalThis.__piTelegramUpdateHandlerRegistry__`, `lib/updates.ts`), invoking handlers in registration order; **the first handler returning `"consume"` wins and stops the chain**. Instance L registered first (launcher `session_start`), instance C second.
6. L's handler runs first: `registry.lookupToken(token)` misses (L has no record) → it sends `malformedCallbackNotice()` ("⚠ that button is no longer valid — the question was closed or replaced.") to Telegram, logs `consume unknown-token raq callback update=…`, and returns `"consume"` → **instance C's handler is never invoked**. The tap is silently lost; C's record stays pending until expiry.

Deterministic for every workflow-child question. Questions asked directly in the launcher session work (L owns those tokens and is first in the chain).

[NEEDS CLARIFICATION: the report's `update=(guid)` — Telegram `update_id` is numeric; presumably user-masked, but confirm whether the observed value was a GUID (which would not match `RawInboundUpdate.update_id?: number` handling).]

[NEEDS CLARIFICATION: which of the two TUI lines the user saw together/attributed to one message — evidence indicates two separate log lines from two bridge instances (or one instance racing), both explained above.]

## Suspected Code Paths

- `packages/ask-user-telegram-bridge/src/inbound.ts:194-201` — unknown-token branch: sends `malformedCallbackNotice()` and returns `"consume"` for any `raq:` token this instance doesn't own. With multiple bridge instances in one process, a non-owner consumes and starves the owner.
- `node_modules/@carlitose86/pi-telegram-reactive/lib/updates.ts:3575-3600` (`getOrCreateUpdateHandlerRegistry`) — process-global `globalThis` handler Set; "first `consume` wins and stops the chain". The bridge's consume policy was designed assuming a single instance per process.
- `packages/ask-user-telegram-bridge/src/index.ts:169-199` — prompt handler awaits `attributionPromise` (dynamic import, `attribution.ts:52-64`) **before** `registry.create`; `subscribe()` fires handlers with `void handler(payload)` (no sequencing), so the upstream `blocked{active:true}` (emitted synchronously by `ask-user-question.ts:383` right after the prompt emit at `:543`) reaches `handleBlocked` before the record exists → `answer.ts:312` logs "blocked for unknown toolCall … (prompt event missed — TUI-answerable)".
- `packages/ask-user-telegram-bridge/src/labels.ts:83-85` — `malformedCallbackNotice()` is the exact Telegram string in the report; also used for the malformed-callback branch (`inbound.ts:184-190`), which has the same cross-instance consume problem.
- `packages/ask-user-telegram-bridge/package.json` — no `pi.ambientObserver`, so the bridge loads into the launcher **and every workflow child** (intended for bus wiring, but it multiplies update-handler registrations into the shared process-global chain).
- `README.md:71-82` — documents the child-session topology and that only `ambientObserver`-declaring extensions are excluded; the ask-user bridge's multi-instance consequence is undocumented.

## Root Cause Hypothesis

Confidence: **high**. The `raq:` callback-consume policy assumes exactly one bridge instance per process. In the real deployment (workflow stages as child sessions in the launcher process), every live session wires its own `InboundInterception` into the process-global update handler registry. A tap on instance C's button is first seen by the earliest-registered handler (the launcher's instance L), which does not recognize C's token, notifies "button no longer valid", and returns `"consume"` — stopping the chain before the owning instance can act. The secondary "prompt event missed" TUI line is a separate, benign ordering race: the prompt handler yields at `await attributionPromise` before `registry.create`, while upstream emits `blocked{active:true}` synchronously right after the prompt event.

## Proposed Remediation

**Preferred**: stop consuming (and stop notifying on) callbacks the instance cannot prove it owns. In `inbound.ts`, change the unknown-token branch (and ideally the malformed branch) to return `"pass"` **without** sending a notice, so the owning instance later in the chain can handle the tap. Only the branch where the record exists but is non-pending (stale/answered/expired — genuinely owned) keeps consume + notice. Trade-off: a tap on a truly dead token (owner session already shut down) no longer gets the bridge's clarification wording and falls through to pi-telegram's default callback handling — verify in the fix stage what the built-in chain does with an unconsumed `raq:` callback (per pi-telegram guidance, unknown callback data reaches extension handlers only after built-in namespaces decline, so the fallback is likely a generic alert/spinner-timeout, acceptable for dead buttons). If the clarify wording must be preserved, gate the notice on a process-global "no live instance knows this token" check — but that reintroduces global mutable state, so prefer the simple pass.

Secondary (same fix batch): create the registry record **synchronously** in the prompt handler before `await attributionPromise` (create with session-scope attribution, then stamp run attribution when the tracker resolves). This removes the `blocked{active:true}` "prompt event missed" log noise and the window where a fast Telegram answer arriving between prompt and record creation would hit an empty registry.

**Alternatives**:
- Process-global shared `PendingQuestionRegistry` (`globalThis`), so every instance resolves every token and the first handler executes against the shared record. Fixes routing but adds process-global lifecycle state — the exact class of collision the root bridge hit and fixed via `ambientObserver` (README G7); heavier and riskier.
- Declare the bridge process-singleton for update handling only (register handlers once, route by token to the owning instance's wiring). Functionally equivalent to the shared-registry alternative with extra indirection; the pass-through fix is smaller.

**Files likely to change**:
- `packages/ask-user-telegram-bridge/src/inbound.ts` (verdict policy for unknown/malformed tokens)
- `packages/ask-user-telegram-bridge/src/index.ts` (record creation before attribution await)
- `packages/ask-user-telegram-bridge/README.md` / `specs/002-…/contracts/telegram-presentation.md` (document multi-instance consume policy)

**Tests to add or update**:
- Integration: two bridge instances in one process sharing a fake global handler registry — instance A (registered first, non-owner) receives a callback for instance B's token → verdict must be `"pass"` with **no** notify; B's handler consumes and records the answer.
- Unit: unknown-token and malformed-callback branches return `"pass"` and emit zero notices (post-fix contract).
- Regression: `blocked{active:true}` emitted immediately after the prompt event finds the record already registered (no "prompt event missed" log; answer path unaffected).
- Keep existing stale/answered/expired consume+notice tests green (owned records still consume).

## Risks & Considerations

- Contract drift: `contracts/telegram-presentation.md` policy rule ("malformed/unknown ⇒ consume + clarify") changes; update the spec artifact so `/speckit.bug.fix` and future audits stay truthful.
- Pass-through on unknown tokens delegates dead-button UX to pi-telegram's built-in handling (unverified here — check `lib/updates.ts` default path during fix).
- The fix must NOT be "declare ambientObserver on the ask-user bridge": child sessions genuinely need their own instance to receive per-child-bus prompt events; excluding them from children would break delivery entirely.
- Multi-instance also means concurrent child sessions each hold separate registries; capacity bound (8 questionnaires) is per instance, not per process — out of scope for this bug but worth a follow-up note.
- No data-loss risk beyond the lost Telegram tap itself: the TUI answer path is never intercepted (FR-007), so users can always answer in the terminal.

## Open Questions

- [NEEDS CLARIFICATION: `update=(guid)` in the report — confirm the actual `update_id` shape observed (numeric vs GUID-like), to rule out an update-shape mismatch in `RawInboundUpdate`.]
- [NEEDS CLARIFICATION: exact pi-telegram behavior for an unconsumed `raq:` callback (alert text / spinner timeout) — determines whether the stale-tap clarification wording must be preserved via a global-ownership check instead of plain pass.]
- [NEEDS CLARIFICATION: whether the reporter ever observed the failure for a question asked directly in the launcher session (would indicate an additional cause, e.g. session reload clearing the registry while Telegram messages persist).]