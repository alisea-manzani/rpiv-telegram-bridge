/**
 * BindingRegistry (T005/T006) — data-model.md `WorkflowRunBinding`.
 *
 * Keyed by `runId` ONLY (Constitution II — the only legal key). In-memory
 * registry + bridge-owned persistence for restart reconciliation. Persisted
 * records carry only non-secret fields `{runId, workflow, runName, cwd,
 * state, target, origin}` — no signals, no message content.
 */

import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import type {
	RunSummary,
	WorkflowHeader,
	WorkflowStage,
} from "@juicesharp/rpiv-workflow/registration";
import { readLastStage as defaultReadLastStage, resolveRun as defaultResolveRun } from "@juicesharp/rpiv-workflow/registration";

export type BindingState = "running" | "completed" | "cancelled" | "failed" | "ended-unknown";
export type BindingOrigin = "observed" | "bridge-spawned";

export const TERMINAL_STATES: readonly BindingState[] = [
	"completed",
	"cancelled",
	"failed",
	"ended-unknown",
];

/** Design bound (plan.md Scale/Scope): at most 10 concurrent run bindings. */
export const MAX_CONCURRENT_BINDINGS = 10;

/** A live thread target — delivery-scope shape; never guessed by name. */
export interface BindingTarget {
	chatId: number;
	threadId?: number;
}

/** A captured reply for an ended run awaiting resume (memory-only). */
export interface PendingContinuation {
	text: string;
	ts: string;
}

export interface WorkflowRunBinding {
	runId: string;
	workflow: string;
	runName?: string;
	cwd: string;
	state: BindingState;
	target?: BindingTarget;
	origin: BindingOrigin;
	/** Bridge-spawned runs only; memory-only, never persisted. */
	spawnSignal?: AbortSignal;
	/** Memory-only captured replies for ended runs. */
	pendingContinuations: PendingContinuation[];
	lastError?: { cause: string; ts: string };
	/** runId this run continues from (resume accepted → new runId link). */
	continuationOf?: string;
}

/** The ONLY persisted shape (no signals, no message content). */
export interface PersistedBinding {
	runId: string;
	runName?: string;
	workflow: string;
	cwd: string;
	state: BindingState;
	target?: BindingTarget;
	origin: BindingOrigin;
}

export interface ReconcileReaders {
	resolveRun(cwd: string, ref: string): WorkflowHeader | undefined;
	readLastStage(cwd: string, runId: string): WorkflowStage | undefined;
}

const DEFAULT_READERS: ReconcileReaders = {
	resolveRun: (cwd, ref) => defaultResolveRun(cwd, ref) as WorkflowHeader | undefined,
	readLastStage: (cwd, runId) => defaultReadLastStage(cwd, runId) as WorkflowStage | undefined,
};

/** Bindings stale beyond this window are dropped wholesale (file deleted). */
export const RECONCILE_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function bindingsFileFor(agentDir: string): string {
	return path.join(agentDir, "rpiv-telegram-bridge", "bindings.json");
}

export interface ReconcileOutcome {
	/** runIds retired because they are terminally recorded upstream. */
	retired: string[];
	/** runIds marked `ended-unknown` (non-terminal upstream). */
	endedUnknown: string[];
	/** True when the persisted file was deleted wholesale as stale. */
	droppedStaleFile: boolean;
	/** True when a persisted file existed and was reconciled. */
	reconciled: boolean;
}

export class BindingRegistry {
	private readonly bindings = new Map<string, WorkflowRunBinding>();

	/** Add or refresh a binding. Returns the stored binding. */
	upsert(binding: WorkflowRunBinding): WorkflowRunBinding {
		const existing = this.bindings.get(binding.runId);
		const merged: WorkflowRunBinding = {
			...binding,
			// memory-only fields are never resurrected from a fresh event
			spawnSignal: binding.spawnSignal ?? existing?.spawnSignal,
			pendingContinuations: binding.pendingContinuations ?? existing?.pendingContinuations ?? [],
			lastError: binding.lastError ?? existing?.lastError,
			continuationOf: binding.continuationOf ?? existing?.continuationOf,
			target: binding.target ?? existing?.target,
		};
		this.bindings.set(binding.runId, merged);
		return merged;
	}

	/**
	 * Register a freshly observed/spawned run. Enforces the design bound:
	 * refuses when the count of running bindings would exceed
	 * MAX_CONCURRENT_BINDINGS (returns undefined).
	 */
	addRunning(binding: WorkflowRunBinding): WorkflowRunBinding | undefined {
		if (this.runningCount() >= MAX_CONCURRENT_BINDINGS) return undefined;
		return this.upsert({ ...binding, state: "running", pendingContinuations: [] });
	}

	get(runId: string): WorkflowRunBinding | undefined {
		return this.bindings.get(runId);
	}

	list(): WorkflowRunBinding[] {
		return [...this.bindings.values()];
	}

	runningCount(origin?: BindingOrigin): number {
		let n = 0;
		for (const b of this.bindings.values()) {
			if (b.state !== "running") continue;
			if (origin !== undefined && b.origin !== origin) continue;
			n += 1;
		}
		return n;
	}

	isTerminal(runId: string): boolean {
		const b = this.bindings.get(runId);
		return b !== undefined && TERMINAL_STATES.includes(b.state);
	}

	/** Terminal notice already delivered for this run (no-liveness rule). */
	terminalNoticeSent = new Set<string>();

	markTerminalNoticeSent(runId: string): void {
		this.terminalNoticeSent.add(runId);
	}

	setTarget(runId: string, target: BindingTarget | undefined): void {
		const b = this.bindings.get(runId);
		if (!b) return;
		if (target === undefined) delete b.target;
		else b.target = target;
	}

	setState(runId: string, state: BindingState): void {
		const b = this.bindings.get(runId);
		if (b) b.state = state;
	}

	setLastError(runId: string, cause: string, ts: string): void {
		const b = this.bindings.get(runId);
		if (b) b.lastError = { cause, ts };
	}

	queueContinuation(runId: string, text: string, ts: string): void {
		const b = this.bindings.get(runId);
		if (b) b.pendingContinuations.push({ text, ts });
	}

	retire(runId: string): void {
		this.bindings.delete(runId);
		this.terminalNoticeSent.delete(runId);
	}

	clear(): void {
		this.bindings.clear();
		this.terminalNoticeSent.clear();
	}

	/** Non-secret persisted shape for one binding. */
	static toPersisted(b: WorkflowRunBinding): PersistedBinding {
		const out: PersistedBinding = {
			runId: b.runId,
			workflow: b.workflow,
			cwd: b.cwd,
			state: b.state,
			origin: b.origin,
		};
		if (b.runName !== undefined) out.runName = b.runName;
		if (b.target !== undefined) out.target = b.target;
		return out;
	}

	/** Persist all bindings (non-secret fields only). Creates the directory. */
	persist(file: string): void {
		const records = this.list().map(BindingRegistry.toPersisted);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify({ version: 1, bindings: records }, null, 2)}\n`, "utf8");
	}

	/** Load persisted bindings (no reconciliation). */
	loadPersisted(file: string): PersistedBinding[] {
		if (!existsSync(file)) return [];
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as {
				version?: number;
				bindings?: PersistedBinding[];
			};
			if (!Array.isArray(parsed.bindings)) return [];
			return parsed.bindings.filter(
				(b) => typeof b?.runId === "string" && typeof b?.workflow === "string",
			);
		} catch {
			return [];
		}
	}

	/**
	 * Restart reconciliation (data-model.md WorkflowRunBinding persistence
	 * rules):
	 *  - stale file (mtime beyond RECONCILE_STALE_AFTER_MS) ⇒ delete wholesale
	 *  - terminally recorded upstream (readLastStage terminal status) ⇒ retire
	 *  - non-terminal upstream ⇒ mark `ended-unknown` + one restart notice
	 *  - stale targets are dropped — never routed into
	 */
	reconcile(
		file: string,
		notify: (binding: PersistedBinding) => void,
		readers: ReconcileReaders = DEFAULT_READERS,
		nowMs: number = Date.now(),
	): ReconcileOutcome {
		const outcome: ReconcileOutcome = {
			retired: [],
			endedUnknown: [],
			droppedStaleFile: false,
			reconciled: false,
		};
		if (!existsSync(file)) return outcome;
		let mtimeMs: number;
		try {
			mtimeMs = statSync(file).mtimeMs;
		} catch {
			mtimeMs = nowMs;
		}
		if (nowMs - mtimeMs > RECONCILE_STALE_AFTER_MS) {
			try {
				unlinkSync(file);
			} catch {
				/* best-effort */
			}
			outcome.droppedStaleFile = true;
			return outcome;
		}
		outcome.reconciled = true;
		const persisted = this.loadPersisted(file);
		this.clear();
		for (const record of persisted) {
			// Stale targets are never routed into after a restart.
			const safeRecord: PersistedBinding = { ...record, target: undefined };
			if (TERMINAL_STATES.includes(record.state) && record.state !== "ended-unknown") {
				// Terminally recorded before shutdown — retire.
				outcome.retired.push(record.runId);
				continue;
			}
			const last = readers.readLastStage(record.cwd, record.runId);
			const upstreamTerminal =
				last !== undefined && (last.status === "failed" || last.status === "aborted" || last.status === "skipped");
			if (upstreamTerminal) {
				outcome.retired.push(record.runId);
				continue;
			}
			// Upstream terminally recorded (or unreadable, but not confirmed
			// terminal) ⇒ ended-unknown with one restart notice; stale targets
			// are already dropped above (never routed into).
			const binding: WorkflowRunBinding = {
				runId: safeRecord.runId,
				workflow: safeRecord.workflow,
				cwd: safeRecord.cwd,
				state: "ended-unknown",
				origin: safeRecord.origin,
				pendingContinuations: [],
			};
			if (safeRecord.runName !== undefined) binding.runName = safeRecord.runName;
			this.bindings.set(binding.runId, binding);
			outcome.endedUnknown.push(record.runId);
			notify(safeRecord);
		}
		return outcome;
	}
}

/** Map an upstream `RunTermination.status`-bearing result onto binding state (FR-012). */
export function stateFromRunResult(result: {
	success: boolean;
	termination?: { status: string; error?: string };
}): BindingState {
	switch (result.termination?.status) {
		case "completed":
			return "completed";
		case "cancelled":
		case "aborted":
			return "cancelled";
		default:
			return result.success ? "completed" : "failed";
	}
}

export type { RunSummary };