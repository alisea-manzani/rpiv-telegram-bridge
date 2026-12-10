/**
 * T011 [US1] — Unit tests for registry lifecycle transitions
 * (tests/unit/registry.test.ts).
 *
 * Covers FR-012 state mapping (success→completed, cancel→cancelled,
 * error→failed, shutdown-without-end→ended-unknown) and the
 * no-liveness-after-terminal drop rule from data-model.md
 * `WorkflowRunBinding`, plus persistence/reconciliation rules (T006).
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	BindingRegistry,
	stateFromRunResult,
	MAX_CONCURRENT_BINDINGS,
	type PersistedBinding,
	type WorkflowRunBinding,
} from "../../src/registry.ts";

function binding(runId: string, over: Partial<WorkflowRunBinding> = {}): WorkflowRunBinding {
	return {
		runId,
		workflow: "wf",
		cwd: "/tmp/cwd",
		state: "running",
		origin: "observed",
		pendingContinuations: [],
		...over,
	};
}

describe("FR-012 state mapping (stateFromRunResult)", () => {
	it("success → completed", () => {
		expect(stateFromRunResult({ success: true, termination: { status: "completed" } })).toBe("completed");
	});

	it("cancel → cancelled (both user-cancelled and signal-aborted)", () => {
		expect(stateFromRunResult({ success: false, termination: { status: "cancelled", error: "x" } })).toBe("cancelled");
		expect(stateFromRunResult({ success: false, termination: { status: "aborted", error: "x" } })).toBe("cancelled");
	});

	it("error → failed", () => {
		expect(stateFromRunResult({ success: false, termination: { status: "failed", error: "boom" } })).toBe("failed");
	});

	it("unwound without terminal write → failed", () => {
		expect(stateFromRunResult({ success: false, termination: { status: "running" } })).toBe("failed");
	});

	it("no termination field falls back to the success projection", () => {
		expect(stateFromRunResult({ success: true })).toBe("completed");
		expect(stateFromRunResult({ success: false })).toBe("failed");
	});
});

describe("BindingRegistry", () => {
	let registry: BindingRegistry;
	beforeEach(() => {
		registry = new BindingRegistry();
	});

	it("keys bindings by runId only (Constitution II)", () => {
		registry.upsert(binding("run-a"));
		registry.upsert(binding("run-b"));
		expect(registry.get("run-a")?.workflow).toBe("wf");
		expect(registry.list()).toHaveLength(2);
	});

	it("addRunning enforces the 10-binding design bound", () => {
		for (let i = 0; i < MAX_CONCURRENT_BINDINGS; i++) {
			expect(registry.addRunning(binding(`run-${i}`))).toBeDefined();
		}
		expect(registry.addRunning(binding("run-overflow"))).toBeUndefined();
	});

	it("runningCount can be filtered by origin", () => {
		registry.upsert(binding("a", { origin: "bridge-spawned" }));
		registry.upsert(binding("b", { origin: "observed" }));
		registry.setState("b", "completed");
		expect(registry.runningCount()).toBe(1);
		expect(registry.runningCount("bridge-spawned")).toBe(1);
		expect(registry.runningCount("observed")).toBe(0);
	});

	it("no-liveness-after-terminal: terminalNoticeSent marks the run for drop", () => {
		registry.upsert(binding("run-x"));
		expect(registry.terminalNoticeSent.has("run-x")).toBe(false);
		registry.markTerminalNoticeSent("run-x");
		expect(registry.terminalNoticeSent.has("run-x")).toBe(true);
	});

	it("setState transitions running → terminal per FR-012", () => {
		registry.upsert(binding("run-y"));
		registry.setState("run-y", "completed");
		expect(registry.isTerminal("run-y")).toBe(true);
		registry.setState("run-z", "cancelled");
	});

	it("resume accepted → new runId with continuation link kept", () => {
		registry.upsert(binding("run-old", { state: "completed" }));
		registry.upsert(binding("run-new", { continuationOf: "run-old" }));
		expect(registry.get("run-new")?.continuationOf).toBe("run-old");
	});

	it("queueContinuation captures replies for ended runs (memory-only)", () => {
		registry.upsert(binding("run-q", { state: "failed" }));
		registry.queueContinuation("run-q", "keep going", "2026-12-08T00:00:00.000Z");
		expect(registry.get("run-q")?.pendingContinuations).toHaveLength(1);
		expect(registry.get("run-q")?.pendingContinuations[0]?.text).toBe("keep going");
	});

	it("setTarget can retire a stale target (never routed into)", () => {
		registry.upsert(binding("run-t", { target: { chatId: 42, threadId: 7 } }));
		registry.setTarget("run-t", undefined);
		expect(registry.get("run-t")?.target).toBeUndefined();
	});
});

describe("persistence + restart reconciliation (T006)", () => {
	let dir: string;
	let file: string;
	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "bridge-registry-"));
		file = path.join(dir, "bindings.json");
	});

	function writePersisted(records: PersistedBinding[]): void {
		writeFileSync(file, JSON.stringify({ version: 1, bindings: records }, null, 2));
	}

	it("persists only non-secret fields (no signals, no message content)", () => {
		const registry = new BindingRegistry();
		const controller = new AbortController();
		registry.upsert(
			binding("run-p", {
				runName: "nightly",
				target: { chatId: 99, threadId: 3 },
				origin: "bridge-spawned",
				spawnSignal: controller.signal,
				lastError: { cause: "boom", ts: "t" },
			}),
		);
		registry.queueContinuation("run-p", "secret-ish content", "t");
		registry.persist(file);
		const raw = JSON.parse(readFileSync(file, "utf8"));
		const record = raw.bindings[0];
		expect(Object.keys(record).sort()).toEqual(
			["cwd", "origin", "runId", "runName", "state", "target", "workflow"].sort(),
		);
		expect(record.spawnSignal).toBeUndefined();
		expect(record.pendingContinuations).toBeUndefined();
		expect(record.lastError).toBeUndefined();
		expect(JSON.stringify(raw)).not.toContain("secret-ish content");
	});

	it("reconcile retires terminally-recorded bindings and marks non-terminals ended-unknown", () => {
		writePersisted([
			{ runId: "done-run", workflow: "wf", cwd: "/c", state: "completed", origin: "observed" },
			{ runId: "live-run", workflow: "wf", cwd: "/c", state: "running", origin: "observed", target: { chatId: 5 } },
		]);
		const registry = new BindingRegistry();
		const notices: PersistedBinding[] = [];
		const outcome = registry.reconcile(
			file,
			(record) => notices.push(record),
			{
				resolveRun: (cwd, ref) => (ref === "live-run" ? { runId: ref, workflow: "wf", input: "", ts: "" } : undefined),
				readLastStage: (cwd, runId) =>
					runId === "live-run" ? undefined : { status: "completed" } as never,
			},
		);
		expect(outcome.retired).toContain("done-run");
		expect(outcome.endedUnknown).toContain("live-run");
		expect(notices).toHaveLength(1);
		// Stale target dropped — never routed into.
		expect(registry.get("live-run")?.target).toBeUndefined();
		expect(registry.get("live-run")?.state).toBe("ended-unknown");
	});

	it("reconcile uses upstream readers: terminally-recorded upstream ⇒ retire", () => {
		writePersisted([
			{ runId: "upstream-failed", workflow: "wf", cwd: "/c", state: "running", origin: "observed" },
		]);
		const registry = new BindingRegistry();
		const outcome = registry.reconcile(file, () => {}, {
			resolveRun: () => ({ runId: "upstream-failed", workflow: "wf", input: "", ts: "" }),
			readLastStage: () => ({ status: "failed" } as never),
		});
		expect(outcome.retired).toContain("upstream-failed");
		expect(registry.get("upstream-failed")).toBeUndefined();
	});

	it("deletes the file wholesale when stale beyond reconciliation", () => {
		writePersisted([
			{ runId: "old", workflow: "wf", cwd: "/c", state: "running", origin: "observed" },
		]);
		const registry = new BindingRegistry();
		const future = Date.now() + 8 * 24 * 60 * 60 * 1000; // > 7-day staleness
		const outcome = registry.reconcile(file, () => {}, { resolveRun: () => undefined, readLastStage: () => undefined }, future);
		expect(outcome.droppedStaleFile).toBe(true);
		expect(outcome.reconciled).toBe(false);
	});

	it("missing file is a no-op", () => {
		const registry = new BindingRegistry();
		const outcome = registry.reconcile(path.join(dir, "nope.json"), () => {}, {
			resolveRun: () => undefined,
			readLastStage: () => undefined,
		});
		expect(outcome.reconciled).toBe(false);
	});
});