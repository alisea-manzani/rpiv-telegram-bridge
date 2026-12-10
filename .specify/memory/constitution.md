<!--
SYNC IMPACT REPORT (amendment 2026-12-10, v2.2.0)
- Version change: 2.1.0 → 2.2.0 (MINOR: materially expanded section —
  Development Workflow & Quality Gates adopts a spec persistence convention)
- Modified sections: Development Workflow & Quality Gates
- Justification: the project follows the Spec Kit "flow-back spec"
  persistence model
  (https://github.github.io/spec-kit/how-to/persisting-specs.html#flow-back-spec):
  spec.md, plan.md, tasks.md, and the implementation inform each other, and
  post-delivery discoveries are reflected in maintenance edits to any
  artifact. The convention was already practiced in substance (post-fix
  spec-alignment commits, inline "(corrected …)" annotations) but never
  recorded; the spec-kit guidance directs teams to document their chosen
  model in the constitution or onboarding notes so contributors know how to
  handle changes. No principle is removed or redefined and no gate is
  weakened; the silent-divergence risk flow-back warns about is addressed by
  the explicit reconciliation duty added below. Contributor-facing guidance
  lives in CONTRIBUTING.md.
- Added sections: none (paragraph added within Development Workflow & Quality Gates)
- Removed sections: none
- Follow-up TODOs: none new; v2.0.0 follow-ups stand.
-->

<!--
SYNC IMPACT REPORT (amendment 2026-12-09, v2.1.0)
- Version change: 2.0.1 → 2.1.0 (MINOR: materially expanded section —
  Integration Boundaries gains a third permitted upstream)
- Modified sections: Integration Boundaries
- Justification: feature 002 (Ask-User-Question over Telegram, spec.md FR-013)
  consumes `@juicesharp/rpiv-ask-user-question` through its documented public
  `./events` surface — the package that ships the host's built-in
  structured-question capability. The previous boundary wording named only two
  upstreams, and a plan-level reinterpretation of the boundary is not a valid
  resolution for a spec/plan conflict. This amendment names the questionnaire's
  documented public `./events` surface as a permitted third integration boundary
  on identical conditions: public/extension surfaces only, no internal
  (non-public) modules, no modification or patching (Principle III unchanged in
  force for all three packages). Principles I–V, Development Workflow &
  Quality Gates, and Governance are unchanged; no blocking gate is weakened.
- Added sections: none
- Removed sections: none
- Follow-up TODOs: none new; v2.0.0 follow-ups stand.
-->

<!--
SYNC IMPACT REPORT (amendment 2026-12-08, v2.0.1)
- Version change: 2.0.0 → 2.0.1 (PATCH: clarifying wording fix per versioning
  policy — no principle removed or redefined, no gate weakened)
- Modified principles: II — reconciled wording with amended Principle V
  (v2.0.0 run granularity)
- Justification: v2.0.0's Principle V amendment endorsed instance-thread
  multiplexing (multiple runs may share one instance-level thread) while
  Principle II still mandated "exactly one Telegram thread" per execution
  context and routing "only to the corresponding workflow context" — stale
  wording that conflicts with the endorsed design. This clarification states
  the operative rule the design already implements: each context maps to
  exactly one WorkflowRunBinding; under multiplexing, inbound routes by
  run identity per the spec FR-003 disambiguation rule. The blocking
  non-leaking MUST of Principle II is preserved verbatim in force; nothing
  is weakened (no explicit I/II-weakening justification required).
- Added sections: none
- Removed sections: none
- Follow-up TODOs: none new; v2.0.0 follow-ups stand.
-->

<!--
SYNC IMPACT REPORT (amendment 2026-12-08)
- Version change: 1.0.0 → 2.0.0 (MAJOR: Principle V redefined per versioning policy)
- Modified principles: V — "Thread-per-Stage Native Interface" redefined as
  "Native Telegram Observability & Interaction (Run Granularity)"
- Justification: `@carlitose86/pi-telegram-reactive` v0.1.9 exposes no public
  thread-provisioning API (thread creation is intentionally private per
  docs/public-api.md; no `createThread(key)` exists), so per-stage/per-run
  dedicated threads are unimplementable through public APIs without violating
  Principle III (upstream immutability) or inventing a new bridging mechanism
  against Principle IV (research.md D4). Rather than record an ad-hoc
  "justified deviation" in plan text, the principle itself is amended to the
  granularity the public surfaces actually support. Principles I–IV, Integration
  Boundaries, Development Workflow & Quality Gates, and Governance are unchanged;
  no blocking gate was weakened.
- Added sections: none
- Removed sections: none
- Follow-up TODOs: re-evaluate Principle V if upstream exposes thread
  provisioning; file upstream feature requests (thread provisioning, live
  context injection) per FR-008 written-justification duty.
-->

# RPIV Telegram Bridge Constitution

## Core Principles

### I. Bridge Fault Isolation (NON-NEGOTIABLE)

The bridge extension MUST NEVER crash the host agent or cause an rpiv
workflow, stage, or agent context to fail. Any failure inside the bridge —
Telegram API errors, network loss, malformed or unexpected messages, missing
or stale workflow contexts, misconfigured threads — MUST be contained within
the bridge boundary. Failed operations MUST be logged with enough context to
diagnose, and surfaced to the user in Telegram where a delivery channel still
exists. The associated rpiv workflow MUST continue unaffected.

Rationale: the bridge is an optional observability/interaction surface; a
monitoring channel that can break the thing it monitors is worse than no
bridge at all.

### II. Context Isolation (NON-NEGOTIABLE)

Messages MUST NEVER cross workflow or stage boundaries. Each rpiv workflow
execution context maps to exactly one Telegram target binding (chat + optional
thread — the WorkflowRunBinding), and inbound messages MUST be routed only to
the owning workflow context, identified by that binding: where the platform
multiplexes several runs onto one instance-level thread, the owning run is
resolved by run identity under the disambiguation rule the design records
(refuse an ambiguous cancel with a clarification listing candidates; act only
on an explicitly identified run). Under-determined inbound is refused, never
arbitrarily delivered. Concurrent workflows and concurrent stages within one
workflow MUST be able to communicate in the same Telegram chat without leaking
or mixing content, responses, or routing state between them. Shared state
inside the bridge MUST be keyed by workflow/stage identity; no global message
bus or catch-all handler is permitted.

Rationale: users interact with individual workflows through threads; a
misrouted reply corrupts a workflow's interaction context and destroys trust
in the bridge.

### III. Upstream Immutability

The packages `@juicesharp/rpiv-workflow` and
`@carlitose86/pi-telegram-reactive` MUST be consumed exactly as published.
MUST NOT modify, fork, patch, or monkey-patch either upstream package, its
installed artifacts, or its internal (non-public) modules. All integration
MUST go through each package's documented public API, extension points, or
hook surfaces. A dependency on an internal symbol is a defect, not a shortcut.

Rationale: both projects evolve independently; a patched upstream breaks on
the next update and forks the maintenance burden permanently.

### IV. Reuse Before Reinvention

Existing extensibility frameworks of telegram-reactive (including thread
mode) and rpiv-workflow (including its context/lane and agent mechanisms)
MUST be leveraged before any new mechanism is implemented. Introducing a new
bridging mechanism requires a written justification of why the existing
extension point cannot satisfy the need. Bridge-local code MUST stay as thin
as the public surfaces allow.

Rationale: every invented mechanism is maintenance the upstream projects do
not carry; the goal is a native-feeling interface, not a parallel framework.

### V. Native Telegram Observability & Interaction (Run Granularity)

The result MUST feel like a native Telegram interface for rpiv workflows:
multiple workflow runs may run concurrently in the configured chat, and every
message produced in a workflow context MUST be delivered with full attribution
to its workflow/run/stage. Each run MUST be bound to a Telegram target
(chat + optional thread), and the granularity of that binding MUST be the
finest the upstream public API provides — where the platform provisions threads
per instance rather than per run, runs MUST be distinguished by attribution on
the instance's thread(s) instead of inventing a thread-provisioning mechanism.
Inbound Telegram messages from a bound target MUST be routed back to the
owning run via documented interaction surfaces (cancel, resume-continue,
status, terminal responses). Thread/target association and teardown MUST be
observable to the user (the user can tell which run a message belongs to and
whether its run is live or ended).

(Amended 2026-12-08, v2.0.0: previously "Thread-per-Stage Native Interface",
which mandated a dedicated thread per stage/run. Upstream thread provisioning
is intentionally private, making the original mandate unimplementable through
public APIs; see the Sync Impact Report above.)

Rationale: per-stage threads are what make invisible workflow contexts
legible and interactive; the native-feeling property is the acceptance
criterion for the whole bridge.

## Integration Boundaries

- The deliverable is a standalone Pi extension (the "bridge"); it is the only
  code this project owns and ships.
- The bridge MUST depend only on the public/extension surfaces of
  `@juicesharp/rpiv-workflow` and `@carlitose86/pi-telegram-reactive`, and —
  where the host's structured-question capability is consumed — the documented
  public `./events` surface of `@juicesharp/rpiv-ask-user-question` (amended
  v2.1.0, 2026-12-09). No internal (non-public) module of any upstream MAY be
  consumed (Principle III).
- All thread traffic lives in a single configured Telegram chat; isolation
  between workflows/stages is achieved through thread identity, not through
  multiple chats.
- Bridge failures degrade to "no Telegram visibility for that event" — they
  MUST NOT degrade workflow execution (Principle I).
- Secrets (Telegram bot token, chat/thread identifiers) MUST NOT be hard-coded
  in source; they MUST come from configuration.

## Development Workflow & Quality Gates

- Every change MUST demonstrate compliance with the five principles in its
  design and review notes; Principles I and II are blocking gates.
- Fault-isolation testing is mandatory: injected Telegram failures (API error,
  disconnected client, malformed inbound message) MUST be shown to leave the
  workflow running and the bridge alive.
- Isolation testing is mandatory: at least two concurrent workflows (or two
  stages of one workflow) MUST be shown to exchange messages without any
  cross-thread delivery.
- Upstream-immutability checking is mandatory: dependency review MUST confirm
  zero modifications to either upstream package (e.g., no `patch-package`
  overrides, no imports of internal module paths).
- Any new mechanism introduced in violation of Principle IV requires a
  constitution-level justification or an amendment.
- **Spec persistence model — flow-back**: this project follows the Spec Kit
  flow-back spec persistence convention
  (https://github.github.io/spec-kit/how-to/persisting-specs.html#flow-back-spec).
  `spec.md`, `plan.md`, `tasks.md`, and the implementation inform each other:
  accepted post-delivery discoveries (bug fixes, upstream changes, design
  corrections) MUST be reflected in maintenance edits to the affected
  artifacts, and the implementation is evidence for that reconciliation, not
  a replacement source of intent. To mitigate flow-back's silent-divergence
  risk: corrections are annotated inline (e.g. "(corrected post-…)") rather
  than silently rewritten, and a spec-vs-code alignment pass is expected
  whenever behavior changes materially. Contributor-facing guidance lives in
  CONTRIBUTING.md.

## Governance

This constitution supersedes all other project practices for the RPIV
Telegram Bridge feature. Where a task instruction conflicts with a principle
here, this constitution wins unless amended.

- **Amendment procedure**: amendments MUST be proposed as an edit to this
  file with a Sync Impact Report, reviewed against the Development Workflow
  gates, and committed with a version bump. Amendments that weaken Principles
  I or II require explicit written justification.
- **Versioning policy**: semantic versioning applies — MAJOR for removed or
  redefined principles or incompatible governance changes; MINOR for a new
  principle or materially expanded section; PATCH for clarifications and
  wording fixes.
- **Compliance review**: every specification, plan, and implementation slice
  for this feature MUST cite the principles it satisfies; reviewers MUST
  verify the Quality Gates above before approving a slice.

**Version**: 2.1.0 | **Ratified**: 2026-12-08 | **Last Amended**: 2026-12-09