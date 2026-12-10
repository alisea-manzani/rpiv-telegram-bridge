# Feature Specification: RPIV Workflow Telegram Bridge

**Feature Branch**: `001-rpiv-workflow-telegram-reactive`

**Created**: 2026-12-08

**Status**: Draft

**Input**: User description: "We're building a Pi extension that bridges `@juicesharp/rpiv-workflow` and `@carlitose86/pi-telegram-reactive`. **Problem:** rpiv-workflow creates separate agent contexts for workflow execution. Messages produced in these contexts are invisible to telegram-reactive because it only listens to the main context. **Goal:** Make workflow contexts fully accessible through Telegram, leveraging telegram-reactive's thread mode. **Requirements:** 1. Create a bridge extension that forwards messages from rpiv workflow contexts to Telegram. 2. Use Telegram thread mode to give each workflow stage its own thread, allowing multiple workflows and stages to communicate independently in the same Telegram chat. 3. Route incoming Telegram messages from each thread back to the corresponding rpiv context, so users can interact with individual workflows. 4. Preserve context isolation: never mix messages or responses between workflows. 5. Handle errors gracefully, the extension MUST NEVER crash or fail a rpiv workflow. 6. Leverage existing telegram-reactive and rpiv-workflow features and extensibility frameworks rather than implementing new ones whenever possible. 7. MUST NOT MODIFY either upstream extension. The result should feel like a native multi-threaded Telegram interface for rpiv workflows."

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Observe workflow activity from Telegram (Priority: P1)

As a user supervising an rpiv workflow from Telegram, I want every message produced inside a workflow's agent contexts (stage output, prompts, status updates) to appear in my Telegram chat, so that I can follow a workflow's progress without opening the terminal session where it runs.

**Why this priority**: Outbound visibility is the core problem this feature solves — today workflow-context messages are invisible because the Telegram bridge only listens to the main context. Without one-way observation there is no interaction, no monitoring, and no value.

**Independent Test**: Can be fully tested by starting a workflow that executes at least one stage and verifying that the stage's messages appear in the expected Telegram thread while the workflow itself runs and completes normally, with no reply interaction involved.

**Acceptance Scenarios**:

1. **Given** a Telegram connection is active and a workflow run starts, **When** a stage in the run produces a message, **Then** that message is delivered to the run's bound Telegram target, attributed to its workflow/run/stage.
2. **Given** two workflows are running concurrently, **When** both produce messages, **Then** each message carries only its own workflow's attribution and is delivered to that run's bound target, and both workflows continue to completion.
3. **Given** a workflow stage finishes while the Telegram connection drops, **When** the connection is restored, **Then** subsequent messages are delivered and the missed-delivery is logged without failing the workflow.

---

### User Story 2 - Control and interact with a workflow from Telegram (Priority: P2)

As a user, I want to send commands from a workflow's bound Telegram target and have them acted on for that workflow — cancel a bridge-spawned run, send free text that becomes a resume-continuation for an ended run, or ask for status — so that I can control individual workflows through Telegram without opening the terminal session.

**Why this priority**: Inbound interaction turns the bridge from a monitor into a control surface. It depends on outbound visibility (P1). Live injection into a *running* context is not available in either upstream package's public API (research.md D5, Gap G2); this story therefore covers the documented interaction surface the bridge owns — cancel, resume-continue, status, and terminal responses — with live injection recorded as an upstream feature request per FR-008.

**Independent Test**: Can be tested by starting a bridge-spawned workflow, sending `/cancel`, `/status`, and free text from its bound target, and verifying each command acts on only that run — nothing else — including the terminal-run response path.

**Acceptance Scenarios**:

1. **Given** a bridge-spawned run is live in its bound target, **When** the user sends `/cancel` there, **Then** the run is cancelled via the bridge's owned AbortSignal, the thread receives an in-thread confirmation, and no other run is affected.
2. **Given** a run has ended and a binding for it exists, **When** the user sends free text in the bound target, **Then** the bridge queues a resume-continuation for that run (or replies "captured — run has ended" when no resume target is configured) and no other workflow's context receives the message or sees its content.
3. **Given** a user message arrives for a run context that no longer exists (run ended or cancelled) or an unknown thread, **When** the bridge processes it, **Then** the user receives an informative response in the thread and no error propagates into any workflow or the host agent.
4. **Given** two bridge-spawned runs multiplex onto the same instance thread, **When** the user sends an unqualified `/cancel` there, **Then** no run is cancelled and the thread receives a clarification reply listing the matching runs; **When** the user sends `/cancel <runId8>` for one of them, **Then** exactly that run is cancelled and the other is unaffected (FR-003 disambiguation).

---

### User Story 3 - Multiple workflows coexist in one chat (Priority: P2)

As a user running several workflows in parallel from the same Telegram chat, I want every workflow's traffic to be clearly attributable — each message labeled with its workflow/run/stage identity — so that the chat stays comprehensible and no content leaks between concurrent runs, even where the platform binds threads at instance granularity rather than per run.

**Why this priority**: The stated goal requires multiple workflows and stages to communicate independently in the same chat; full per-message attribution is what keeps the conversation comprehensible when runs multiplex onto instance-level thread(s) (Constitution V, v2.0.0).

**Independent Test**: Can be tested by launching at least three concurrent workflows with overlapping stages and verifying that every delivered message carries its own workflow/run/stage attribution and that no content crosses run boundaries, in order, end to end.

**Acceptance Scenarios**:

1. **Given** two workflows are running in the same chat, **When** each has multiple stages producing output, **Then** each message's attribution makes its workflow and stage identity distinguishable.
2. **Given** a workflow completes, **When** the user later reviews the chat history, **Then** the historical conversation remains intact and its messages are clearly labeled with the run's identity.
3. **Given** a stage in workflow A and a stage in workflow B are active simultaneously, **When** both produce replies, **Then** content never crosses run boundaries and each run's target receives only its own messages.

---

### User Story 4 - Bridge failures never disrupt workflows (Priority: P1)

As a user (and as a maintainer of the workflows), I want any bridge failure — Telegram outage, malformed message, stale thread, misconfiguration — to be contained and reported, never to crash the host agent or fail a workflow, so that the bridge can be trusted as an optional surface.

**Why this priority**: This is a non-negotiable constitutional principle (Constitution I, Bridge Fault Isolation). It is P1 alongside observation because a bridge that can break workflows is worse than no bridge; it constrains every other story.

**Independent Test**: Can be tested by injecting each failure class (network loss, malformed inbound payload, unknown thread, delivery error) and verifying the workflow completes with unchanged outcome and the failure is logged and surfaced where possible.

**Acceptance Scenarios**:

1. **Given** the Telegram API is unreachable, **When** a workflow stage produces a message, **Then** the workflow completes normally and the delivery failure is recorded with diagnostic context.
2. **Given** an inbound Telegram update fails to map to any known workflow context, **When** the bridge handles it, **Then** the update is acknowledged or ignored with a log entry and no workflow or host process is affected.
3. **Given** the bridge is disabled or not configured, **When** workflows run, **Then** they behave exactly as they would without the bridge installed.

---

### Edge Cases

- What happens when a workflow's bound thread target is manually deleted or archived in Telegram while the workflow is still running? (Bridge should detect the lost channel, drop the stale target so it is never routed into, log it, and keep the workflow running; delivery degrades to instance scope where available.)
- What happens when two workflows start in rapid succession and binding/target resolution races? (Each run must still end up with exactly one binding; duplicate bindings must not result in duplicated routing.)
- What happens when a workflow run is cancelled or fails mid-stage with messages in flight? (In-flight messages are dropped or marked as run-ended; no messages are delivered to a thread after a terminal "run ended" notice that would imply the run is still live.)
- What happens when the host agent restarts while workflows are running? (Existing thread bindings are reconciled or cleanly retired on restart; no stale bindings route messages into unrelated contexts.)
- What happens when a user message arrives for a run that already completed? (User gets a clear "run has ended" response in the thread; nothing is injected into a dead context.)
- What happens with very large workflow messages (long tool output)? (Content is chunked or truncated per the Telegram delivery conventions already used by the reactive layer, preserving workflow/stage attribution.)
- What happens when the same chat is used for both the main agent conversation and workflow threads? (Workflow threads remain clearly distinguishable; main-context behavior is unchanged.)

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The bridge MUST forward messages produced in rpiv workflow execution contexts (stages, agents, child sessions) to Telegram so they are visible to the user.
- **FR-002**: The bridge MUST deliver each workflow run's messages to the configured Telegram chat, bound to a Telegram target (chat + optional thread) using the existing delivery-scope capabilities of the Telegram reactive layer rather than new threading mechanisms. Where the upstream public API provisions threads per instance rather than per run, runs MUST be distinguished by full per-message attribution (FR-011) on the instance's thread(s) instead of dedicated per-run threads (Constitution V, v2.0.0 run granularity); dedicated thread provisioning MUST be adopted if and when an upstream public surface exposes it.
- **FR-003**: The bridge MUST route inbound Telegram messages sent from a bound target back to the owning workflow run through the documented interaction surface it controls: cancellation of bridge-spawned runs, reply-as-resume-continuation for ended runs, status responses, and terminal "run has ended" responses. Live injection into a running context is out of v1 scope (no public upstream API; recorded as an upstream feature request per FR-008) and MUST be answered with an explicit status note rather than silently dropped. **Disambiguation under instance-thread multiplexing (FR-002)**: when a target `threadId` matches more than one live running bridge-spawned binding, an unqualified `/cancel` MUST NOT act on an arbitrarily chosen run — it MUST be refused with a clarification reply listing the matching runs, and `/cancel <runId8>` MUST act on exactly the identified run (and only if it is among the matching bindings). A `/cancel` that resolves to a single matching run acts on that run only; no other run is affected.
- **FR-004**: The bridge MUST enforce strict context isolation: messages, responses, and routing state MUST be keyed by workflow/stage/run identity, and MUST NEVER be delivered across workflow, stage, or run boundaries.
- **FR-005**: The bridge MUST contain all failures within its own boundary; no bridge error (delivery failure, malformed input, unknown thread, stale context, misconfiguration) MAY crash the host agent or cause an rpiv workflow, stage, or context to fail.
- **FR-006**: The bridge MUST log every contained failure with enough context to diagnose it (workflow/run identity, stage, thread, error cause) and MUST surface the failure to the user through Telegram whenever a delivery channel still exists.
- **FR-007**: The bridge MUST integrate exclusively through the documented public APIs, extension points, and lifecycle/hook surfaces of both `@juicesharp/rpiv-workflow` and `@carlitose86/pi-telegram-reactive`; it MUST NOT modify, fork, patch, or monkey-patch either upstream package or depend on its internal (non-public) modules.
- **FR-008**: The bridge MUST reuse existing extensibility frameworks of both packages (thread mode, lifecycle streams/observer surfaces, inbound routing) before introducing any new bridging mechanism; any new mechanism MUST carry a written justification of why the existing surface cannot satisfy the need.
- **FR-009**: The bridge MUST support multiple concurrent workflows and concurrent stages within one workflow communicating independently in the same Telegram chat.
- **FR-010**: The bridge MUST be configurable: the user MUST be able to enable/disable it and specify the target chat, with workflows behaving identically to an unbridged setup when the bridge is disabled or absent.
- **FR-011**: The bridge MUST label delivered workflow messages so the user can identify the originating workflow/run and stage (run identity + stage identity visible in the thread).
- **FR-012**: The bridge MUST handle run lifecycle transitions (start, stage progress, completion, cancellation, failure) so a thread's state reflects whether its workflow is live or ended, and inbound messages to ended runs receive a clear terminal response.
- **FR-013**: The bridge MUST support Telegram-initiated spawning of named rpiv workflows from a bound target (`/start <name>`), gated by bridge configuration (`spawn.enabled`) and bounded by `spawn.maxConcurrent` concurrent bridge-spawned runs. Each spawned run MUST be recorded with `origin: bridge-spawned`, carry an owned `AbortSignal` that makes it cancellable under FR-003, and be attributed in delivered messages exactly like an observed run (FR-002/FR-011). Spawning MUST fail closed: when disabled or at the concurrency bound, the command is answered with an in-thread reply and no workflow is started.

### Key Entities

- **Workflow Run**: One execution of an rpiv workflow; has a unique run identity, lifecycle state (running / completed / cancelled / failed), and is bound to one Telegram target (chat + optional thread id); concurrent runs are distinguished by full per-message attribution.
- **Stage / Agent Context**: A unit of execution inside a run with its own agent context; produces and consumes messages; identified by run + stage identity.
- **WorkflowRunBinding** (formerly "Thread Binding"; canonical name in data-model.md): The mapping between a workflow run's identity and a Telegram target (chat + optional thread id); the routing table's core record; must be reconcilable after restarts. Multiple bindings may share one instance-level `threadId` (FR-002 multiplexing), disambiguated per FR-003.
- **Bridged Message**: An outbound message with origin identity (run, stage) and delivery target (thread), or an inbound message with target thread and originating user.

(The plan's in-memory collection of WorkflowRunBinding records is the `BindingRegistry`; data-model.md defines both.)

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of messages produced by workflow stages during a run are visible in the user's Telegram threads (no silent drops under a healthy connection).
- **SC-002**: Zero cross-workflow or cross-stage message leaks across all verification runs, including at least three concurrent workflows in one chat.
- **SC-003**: Under every injected failure condition (network loss, malformed inbound, unknown thread, delivery error), 100% of workflows complete with the same outcome they would have without the bridge, and 100% of failures appear in the log.
- **SC-004**: A user can identify which workflow and stage any given thread message belongs to without opening the terminal, in 100% of delivered messages.
- **SC-005**: Inbound control and continuation interactions are acknowledged in the bound target within 5 seconds of Telegram receipt — `/cancel` confirmation and `/status` replies answered within 5 s, and resume-continuation acknowledged or queued within 5 s — under normal conditions, meaning a healthy Telegram connection (no outage or rate-limit backoff), a single supervising user, and a baseline host process without competing load; outage, malformed traffic, and delivery failures are governed by SC-003 instead. Delivery of free text into a *running* context's live input is out of v1 scope pending an upstream live-injection surface and is therefore not measured by this criterion.
- **SC-006**: With the bridge disabled or uninstalled, workflow behavior is indistinguishable from the baseline (no behavioral or performance difference detectable by the user).
- **SC-007**: No change to either upstream package's source or published artifacts is required for the bridge to function (verified by running the bridge against unmodified upstream installs).

## Assumptions

- Both `@juicesharp/rpiv-workflow` and `@carlitose86/pi-telegram-reactive` expose sufficiently capable public surfaces (lifecycle/observer hooks for workflow contexts; thread mode with inbound/outbound routing for Telegram) for the bridge to be built as a thin integration layer; the design phase validates and, if a gap exists, documents it per FR-008.
- The host environment is the Pi coding agent with a configured Telegram connection via the reactive extension; the bridge runs as a sibling extension in the same host process — **launcher-scoped, not child-scoped**: the bridge's `package.json` declares `"pi": { "ambientObserver": true }`, so rpiv-pi's `SdkWorkflowHost` keeps the bridge out of workflow child sessions.
- Wiring is fail-closed: a mid-sequence wiring failure disposes everything already registered, and a re-entered `session_start` in the same process disposes prior wiring before re-wiring.
- A single Telegram chat is the default target for workflow threads; multi-chat fan-out is out of scope for v1.
- Telegram rate limits and message-size limits are handled by reusing the reactive layer's existing delivery conventions (chunking/throttling), not by new bridge-local mechanisms.
- Bridge state (thread bindings) may persist across host restarts enough to reconcile or cleanly retire bindings; durable cross-machine state is out of scope.
- The target users are the operators of the workflows themselves (single-user supervision); multi-user thread permissions are out of scope.
- Voice, button/control surfaces, and generative apps within the reactive layer are out of scope for the bridge's v1; plain text in/out per thread is the interaction model.