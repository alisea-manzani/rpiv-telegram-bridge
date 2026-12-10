/**
 * Optional workflow attribution (T020, research D6, FR-004/FR-005/FR-006).
 *
 * `@juicesharp/rpiv-workflow` is an OPTIONAL peer — integration lives behind a
 * dynamic-import guard so its absence must not affect any other behavior:
 * attribution degrades to session scope, everything else is unaffected.
 *
 * Attribution is best-effort DISPLAY metadata, never a routing input:
 * exactly one live run ⇒ `{ kind: "run", runId, workflow }`; zero or multiple
 * ⇒ `{ kind: "session", note }` with an explicit "no run attribution" note —
 * ambiguity is never guessed (Constitution II). Routing correctness comes
 * exclusively from `toolCallId`-keyed records.
 *
 * Imports are limited to contracts/upstream-imports.md: `registerLifecycle`
 * from `/startup` (tracked live runs). No `/internal`, no `/runner`.
 */

import { NO_RUN_ATTRIBUTION_NOTE } from "./attribution-types.ts";
import type { Attribution } from "./attribution-types.ts";

export { NO_RUN_ATTRIBUTION_NOTE };
export type { Attribution };

/** Minimal lifecycle-listener surface this tracker installs (structural). */
interface LifecycleListenerBundle {
	onWorkflowStart?(ctx: { runId: string; workflow: string }): void;
	onWorkflowEnd?(result: unknown, ctx: { runId: string; workflow: string }): void;
	onStageError?(stage: unknown, error: string, ctx: { runId: string; workflow: string }): void;
}

interface LiveRun {
	runId: string;
	workflow: string;
}

export interface AttributionTracker {
	/** Snapshot: run attribution iff exactly one live run, else session scope. */
	current(): Attribution;
	/** Number of live runs tracked (tests/inspection). */
	liveRunCount(): number;
	dispose(): void;
}

export interface AttributionTrackerDeps {
	log?: (line: string) => void;
	/** Injection seam: the lifecycle registration (tests). Defaults to the real dynamic import. */
	importLifecycle?: () => Promise<{ registerLifecycle: (listeners: LifecycleListenerBundle) => () => void }>;
}

async function defaultImportLifecycle(): Promise<{
	registerLifecycle: (listeners: LifecycleListenerBundle) => () => void;
}> {
	// Dynamic-import guard (FR-004): absence of the optional peer must not
	// affect any other behavior — the caller degrades to session scope.
	// SAFETY: the module is loaded dynamically from an optional peer, so there
	// is no static type to check against; the narrowed port names exactly the
	// one documented public symbol the tracker calls (`registerLifecycle`), and
	// every call site is inside the try/catch guard that degrades to session
	// scope — a shape mismatch can never reach agent or workflow behavior.
	const mod = (await import("@juicesharp/rpiv-workflow/startup")) as unknown as {
		registerLifecycle: (listeners: LifecycleListenerBundle) => () => void;
	};
	return { registerLifecycle: mod.registerLifecycle };
}

/**
 * Build the attribution tracker. Never throws: a failing dynamic import or a
 * failing registration degrades to session-scope attribution with one log line.
 */
export async function createAttributionTracker(deps: AttributionTrackerDeps = {}): Promise<AttributionTracker> {
	const log = deps.log ?? (() => {});
	const liveRuns = new Map<string, LiveRun>();
	let disposeRegistration: (() => void) | undefined;

	try {
		const { registerLifecycle } = await (deps.importLifecycle ?? defaultImportLifecycle)();
		disposeRegistration = registerLifecycle({
			onWorkflowStart: (ctx) => {
				liveRuns.set(ctx.runId, { runId: ctx.runId, workflow: ctx.workflow });
			},
			onWorkflowEnd: (_result, ctx) => {
				liveRuns.delete(ctx.runId);
			},
			// onStageError is terminal for the run (upstream events.ts contract).
			onStageError: (_stage, _error, ctx) => {
				liveRuns.delete(ctx.runId);
			},
		});
	} catch {
		// Optional peer absent (or registration failed) — session scope only (FR-004).
		log("rpiv-ask-user-question-telegram-bridge: rpiv-workflow unavailable — attribution degrades to session scope");
	}

	return {
		current(): Attribution {
			if (liveRuns.size === 1) {
				const [run] = [...liveRuns.values()];
				if (run !== undefined) return { kind: "run", runId: run.runId, workflow: run.workflow };
			}
			return { kind: "session", note: NO_RUN_ATTRIBUTION_NOTE };
		},
		liveRunCount(): number {
			return liveRuns.size;
		},
		dispose(): void {
			disposeRegistration?.();
			disposeRegistration = undefined;
			liveRuns.clear();
		},
	};
}