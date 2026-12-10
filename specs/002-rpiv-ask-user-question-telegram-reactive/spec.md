# Feature Specification: Ask-User-Question over Telegram

**Feature Branch**: `002-rpiv-ask-user-question-telegram-reactive`

**Created**: 2026-12-09

**Status**: Draft

**Input**: User description: "We built a rpiv-workflow/telegram-reactive compatibility extension, now I'd like you to build a rpiv-ask-user-question one. It should work with or without the workflow one. The user should be able to answer questions from both outside and inside a workflow stage. The user should be able to answer both via TUI and via telegram, alternatively. The telegram ui should use buttons for proposed answers, and accept written text for the \"type something\" one."

**Constitution**: This feature is governed by the RPIV Telegram Bridge Constitution v2.1.0 (`.specify/memory/constitution.md`). It satisfies Principle I (Bridge Fault Isolation), Principle II (Context Isolation), Principle III (Upstream Immutability), Principle IV (Reuse Before Reinvention), and Principle V (Native Telegram Interaction — questions are attributed to their originating session/run/stage).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Answer an agent's question from Telegram while away from the terminal (Priority: P1)

The user is working with a coding agent from a phone. The agent needs a decision — for example, which of three implementation approaches to take — and poses a structured question with proposed answers. Instead of the question only appearing on a terminal the user has walked away from, the question is delivered to the user's configured Telegram chat as a message with one button per proposed answer, plus a "Type something" free-text option. The user taps a button (or types a custom answer), and the waiting agent receives that answer and continues its work.

This story works with **no workflow extension installed at all**: the extension stands on its own for questions asked in the main agent session.

**Why this priority**: This is the core value — the user can keep an agent moving from anywhere, and questions stop blocking on terminal presence. Every other story is an extension of this one.

**Independent Test**: Install the extension alone (without the workflow bridge). Have the agent pose a structured question. Verify a Telegram message with the correct option buttons arrives; tap one option; verify the agent receives exactly that option as the answer and continues. Then repeat once typing a custom "Type something" answer.

**Acceptance Scenarios**:

1. **Given** the extension is installed and the workflow bridge is NOT installed, **When** the agent poses a structured question with proposed answers, **Then** the user's Telegram chat receives a question message listing every proposed answer as a tappable button plus a free-text ("Type something") affordance.
2. **Given** a question was delivered to Telegram, **When** the user taps one of its option buttons, **Then** the waiting question resolves with exactly the tapped option as its answer, and the agent continues.
3. **Given** a question was delivered to Telegram, **When** the user submits written text via the "Type something" affordance, **Then** the question resolves with that text verbatim as a custom answer, and the agent continues.
4. **Given** a question allows multiple selections, **When** the user picks several options and submits, **Then** the question resolves with all selected options.

---

### User Story 2 - Answer a question raised inside a workflow stage (Priority: P2)

The user runs an rpiv workflow. A stage or subagent inside that workflow needs a user decision and poses a structured question. The question reaches the user's Telegram chat **attributed to its workflow run/stage where determinable** (otherwise session scope with an explicit note), and the answer the user gives is delivered back into that exact stage's waiting context — never into a different workflow or stage, even when several runs are live in the same chat. The extension works whether or not the workflow bridge extension is also installed; when both are installed they cooperate without conflict.

**Why this priority**: Answering questions from inside workflow stages is what makes long autonomous pipeline runs resumable from a phone. It builds directly on Story 1's delivery/answer mechanism but adds origin attribution, routing, and coexistence with the workflow bridge.

**Independent Test**: With a workflow running (and separately, with only this extension installed and a workflow-like nested context active), pose a question from within a stage context. Verify the Telegram message carries run/stage attribution and the answer lands in the originating stage context, while a concurrent second workflow's context receives nothing.

**Acceptance Scenarios**:

1. **Given** a workflow run is in progress and a stage poses a structured question, **When** the question is delivered to Telegram, **Then** the message identifies the workflow run and stage it came from where determinable (exactly one live run); where not determinable (no run/stage field in the prompt context, or multiple live runs), the message carries session-scope attribution with an explicit "no run attribution" note — a run is never guessed.
2. **Given** two workflow runs are live in the same chat, **When** the user answers a question from run A, **Then** only run A's stage receives the answer and run B sees no cross-delivery.
3. **Given** the workflow bridge extension is installed alongside this one, **When** questions are posed and answered, **Then** both extensions operate without conflict (no duplicated messages, no lost answers, shared Telegram configuration honored).
4. **Given** the workflow bridge extension is NOT installed, **When** a question is posed from a workflow stage context, **Then** this extension still delivers and resolves the question on its own.

---

### User Story 3 - Answer via TUI and Telegram interchangeably, without double answers (Priority: P2)

The same question may be visible on both surfaces: the native terminal questionnaire and the Telegram message. The user answers it on whichever surface they are actually looking at — tapping buttons on the phone or using the TUI questionnaire in the terminal. Once answered on one surface, the other surface reflects that the question is resolved (buttons show the chosen answer / become inert, or a resolution note appears), so the user cannot accidentally answer the same question twice with conflicting results.

**Why this priority**: "Answer via TUI and via Telegram, alternatively" is an explicit requirement; the dual-surface race (answering on both) is the main failure mode to prevent. It is P2 because the system is fully usable answering on a single surface.

**Independent Test**: Pose one question, then answer it in the TUI. Verify the Telegram message updates to show the resolved answer and its buttons no longer accept input. In a second run, answer via Telegram and verify the TUI reflects resolution.

**Acceptance Scenarios**:

1. **Given** a question is pending on both TUI and Telegram, **When** the user answers via the TUI, **Then** the Telegram message shows the question as resolved with that answer and its option buttons no longer accept a second answer.
2. **Given** a question is pending on both TUI and Telegram, **When** the user answers via Telegram, **Then** the TUI no longer accepts a conflicting answer for that question and shows it as resolved.
3. **Given** the user attempts a second answer on either surface after resolution, **Then** the attempt is refused (button inert or "already answered" notice) and the original answer stands unchanged.
4. **Given** no Telegram surface is configured, **When** a question is posed, **Then** the TUI questionnaire behaves exactly as it does today with no regression.

---

### Edge Cases

- **Multiple concurrent pending questions**: Several questions pending at once (from a multi-question request, or from different stages/runs) must each remain distinguishable on Telegram; answering one must not resolve another.
- **Question abandoned in TUI**: If the user dismisses the question in the TUI (e.g., Esc) while the Telegram copy is live, the Telegram copy must show it as abandoned and stop accepting answers.
- **Late answer**: If the user answers after the question already timed out, expired, or the agent's turn ended, the answer is treated as stale — acknowledged with a note, never injected into a dead or recycled context.
- **Race between surfaces**: Simultaneous TUI and Telegram answers resolve first-writer-wins; the second attempt is refused as already-answered.
- **Telegram delivery failure**: If the question cannot be delivered (network loss, API error, chat not configured), the agent and workflow are unaffected (Constitution I); the question remains answerable in the TUI and a failure is logged and, where a channel survives, surfaced to the user.
- **Malformed inbound callback**: A callback that does not match a token this instance owns is passed **without a notice** so the owning instance (or pi-telegram's default callback routing, if no instance owns it) handles it — consuming an unowned token would starve its owner (bug `when-press-button-via-telegram-answer`); only owned-token problems (out-of-range question index, already answered/expired) get a clarification/stale notice (Constitution II).
- **Ambiguous target**: When several live contexts in the same chat could own a question and the inbound does not identify one, the answer is refused with a clarification listing candidates — never guessed.
- **Answer text with special characters**: Custom text answers (including long text, emoji, newlines) round-trip to the agent verbatim.
- **Rapid repeated taps**: Double-tapping a button yields exactly one answer, not two.
- **Extension disabled/unconfigured**: With no Telegram configuration present, the extension is inert and the host agent behaves exactly as without it.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST present every structured question posed by the agent to the user's configured Telegram chat as a message containing one tappable button per proposed answer, plus a free-text ("Type something") affordance for custom answers.
- **FR-002**: The system MUST accept a tapped option as the answer, accept written text submitted through the "Type something" affordance as a custom answer (verbatim, including multi-line and special characters), and support multi-select questions where the question declares them.
- **FR-003**: The system MUST resolve the originating question exactly once with the user's answer and return it to the waiting agent context, allowing the agent to continue.
- **FR-004**: The system MUST work standalone: with the rpiv-workflow Telegram bridge extension NOT installed, questions posed in the main agent session MUST be deliverable and answerable via Telegram.
- **FR-005**: The system MUST coexist with the rpiv-workflow Telegram bridge extension when both are installed: shared Telegram configuration MUST be honored, and the two extensions MUST NOT duplicate messages, drop answers, or fight over inbound handling.
- **FR-006**: Questions posed from inside a workflow stage (or any nested agent context) MUST be attributed in the Telegram message to their originating workflow run and stage **where determinable** (exactly one live run); where not determinable, the message MUST be attributed to session scope with an explicit "no run attribution" note — attribution is never guessed. Inbound answers MUST be routed back to the exact originating context by questionnaire identity; under-determined or ambiguous inbound answers MUST be refused with a clarification, never delivered arbitrarily (Constitution II).
- **FR-007**: The native TUI questionnaire MUST keep working unchanged when this extension is installed; the Telegram surface is additive and never replaces or blocks the TUI path.
- **FR-008**: When the same question is answerable on both surfaces, the system MUST enforce single-resolution: the first answer stands, the other surface reflects resolution (updated message and/or inert controls), and later attempts are refused as already-answered.
- **FR-009**: Any failure inside the extension (Telegram API errors, disconnected client, malformed inbound, expired questions) MUST be contained within the extension boundary: the host agent and any workflow MUST continue unaffected, and failures MUST be logged with diagnosing context and surfaced to the user where a delivery channel still exists (Constitution I).
- **FR-010**: An unanswered question MUST NOT block the agent indefinitely: the system MUST support a bounded wait after which the question is expired/abandoned, the agent is informed the question went unanswered, and any subsequent inbound for it is treated as stale. The wait duration is configurable with a sensible default.
- **FR-011**: The system MUST keep concurrent pending questions distinct — each pending question carries its own identity, its Telegram presentation, and its own resolution state; answering one never resolves another.
- **FR-012**: All configuration (Telegram credentials, chat/target identifiers, wait duration, enablement) MUST come from configuration, never hard-coded secrets (Constitution Integration Boundaries).
- **FR-013**: Integration MUST use only the documented public/extension surfaces of the host agent, `@carlitose86/pi-telegram-reactive`, and (where present) `@juicesharp/rpiv-workflow`; MUST NOT modify, fork, or reach into internal modules of any dependency (Constitution III, IV).

### Key Entities *(include if feature involves data)*

- **Questionnaire**: One structured-question request — 1–4 questions posed together and resolved all-or-nothing (every question answered, or the whole questionnaire cancelled/expired). The **Question** entity below is the per-question projection of a questionnaire; the bridge keys all state by questionnaire identity.
- **Question**: A structured question posed by the agent — identity, originating context (session, and where applicable workflow run/stage), the list of proposed answers, whether free-text ("Type something") is offered, whether multiple selections are allowed, presentation state (pending/resolved/abandoned/expired), and resolution (chosen options and/or custom text, the answering surface, and when it was answered).
- **Answer**: The user's response to one question — either one or more proposed options, or custom written text — tagged with the surface it arrived on (Telegram button, Telegram free text, or TUI) and the time of arrival.
- **Pending Question Record**: The bridge-local tracking entry linking a live question to its Telegram presentation and its owning context; keyed by question identity, never global (Constitution II).
- **Telegram Binding / Configuration**: The configured chat/target and credentials the extension delivers questions to and listens on; shared with the workflow bridge when present, independently usable without it.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A question posed to the agent is delivered to Telegram and is answerable end-to-end (answer received by the waiting agent) in 100% of scripted acceptance runs, in both standalone mode and with the workflow bridge installed.
- **SC-002**: With two or more concurrent workflow contexts live in the same chat, 0% of answers are delivered to the wrong context across isolation testing.
- **SC-003**: Under injected Telegram failures (API error, disconnected client, malformed inbound message), the host agent and any running workflow complete unaffected in 100% of fault-injection tests, and the affected question remains answerable in the TUI.
- **SC-004**: Answering a question on one surface prevents any second, conflicting answer in 100% of dual-surface race tests (including rapid double-taps).
- **SC-005**: With the extension unconfigured or disabled, the agent's question behavior is indistinguishable from the unmodified host agent (zero regression in TUI questionnaire tests).
- **SC-006**: A user answering from a phone can keep a blocked agent moving: median time from question delivery to a resolved answer in usability testing is under 2 minutes for a single-question prompt.

## Assumptions

- The question source is the host agent's built-in structured-question capability (the questionnaire with proposed answers, optional multi-select, and a built-in free-text "Type something" row) — the extension bridges that capability rather than defining a new question format.
- Telegram delivery and button controls are provided by the already-integrated `@carlitose86/pi-telegram-reactive` public control-surface mechanisms (Constitution IV: reuse before reinvention); no new bridging framework is introduced.
- All traffic lives in a single configured Telegram chat (per the constitution's Integration Boundaries); context isolation is achieved through question/run/stage identity and attribution, not multiple chats.
- A configurable wait bound exists for unanswered questions; the default is chosen so an agent is never blocked forever by an unanswered question (FR-010), and expiry notifies the agent rather than failing it.
- The workflow bridge extension (feature 001) is treated as a peer, not a dependency: this extension never requires it to be installed, and does not modify its behavior when it is.
- Users are the owner(s) of the configured Telegram chat; authentication/authorization beyond the platform's chat membership is out of scope for this feature.
- Live push updates to an already-rendered Telegram message and disabling its buttons are best-effort through the upstream public surface; where a control cannot be retracted, the refusal-on-answer rule (FR-008) is enforced server-side in the extension so a stale tap can never produce a second answer.