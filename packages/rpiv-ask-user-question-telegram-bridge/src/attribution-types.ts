/**
 * Attribution types (shared, dependency-free). Best-effort display metadata —
 * never a routing input (research D6, Principle V).
 */

/** Explicit note carried by session-scope attribution (never a guessed run). */
export const NO_RUN_ATTRIBUTION_NOTE = "no run attribution";

/** Exactly one live run ⇒ run attribution; otherwise session scope with an explicit note. */
export type Attribution =
	| { kind: "run"; runId: string; workflow: string }
	| { kind: "session"; note: string };