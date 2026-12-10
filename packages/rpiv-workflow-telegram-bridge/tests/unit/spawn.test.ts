/**
 * T030 [Polish] — Unit tests for FR-013 `/start` gating and fail-closed
 * behavior (tests/unit/spawn.test.ts).
 *
 * data-model.md routing rule 4: `spawn.enabled=false` ⇒ in-thread refusal
 * reply and no workflow started; at `spawn.maxConcurrent` bridge-spawned
 * running bindings ⇒ refusal and nothing started; enabled and below the
 * bound ⇒ spawn through the control path and register the `bridge-spawned`
 * binding with its owned `AbortSignal` (fail closed, FR-013).
 */

import { describe, it, expect } from "vitest";
import { BindingRegistry, type WorkflowRunBinding } from "../../src/registry.ts";
import { RunControl } from "../../src/control.ts";
import type { BridgeConfig } from "../../src/config.ts";

function cfg(spawn: Partial<BridgeConfig["spawn"]> = {}): BridgeConfig {
	return {
		enabled: true,
		spawn: { enabled: true, maxConcurrent: 2, ...spawn },
		logLevel: "info",
	};
}

interface SpawnCall {
	name: string;
	input: string;
	opts: { trigger?: { kind: string; source?: string; ref?: string }; signal?: AbortSignal };
}

function harness(config: BridgeConfig, spawnedRunning = 0) {
	const registry = new BindingRegistry();
	for (let i = 0; i < spawnedRunning; i++) {
		registry.upsert({
			runId: `existing-spawn-${i}`,
			workflow: "wf",
			cwd: "/tmp",
			state: "running",
			origin: "bridge-spawned",
			pendingContinuations: [],
		} satisfies WorkflowRunBinding);
	}
	const calls: SpawnCall[] = [];
	let capturedSignal: AbortSignal | undefined;
	const control = new RunControl({
		registry,
		config,
		host: {} as never,
		runWorkflowByName: (async (_host: unknown, name: string, input: string, opts: SpawnCall["opts"]) => {
			calls.push({ name, input, opts });
			capturedSignal = opts.signal;
			return { success: true, stagesCompleted: 0, runId: `spawn-run-${calls.length}` };
		}) as never,
	});
	return { registry, control, calls, getSignal: () => capturedSignal };
}

describe("FR-013 /start gating (fail closed)", () => {
	it("spawn.enabled=false ⇒ in-thread refusal reply, no workflow started", async () => {
		const h = harness(cfg({ enabled: false }));
		const outcome = await h.control.handleStart("nightly", "42");
		expect(outcome.started).toBe(false);
		expect(outcome.reply).toContain("disabled");
		expect(h.calls).toHaveLength(0);
	});

	it("at spawn.maxConcurrent bridge-spawned running bindings ⇒ refusal, nothing started", async () => {
		const h = harness(cfg({ enabled: true, maxConcurrent: 2 }), 2);
		const outcome = await h.control.handleStart("nightly", "42");
		expect(outcome.started).toBe(false);
		expect(outcome.reply).toContain("concurrency bound");
		expect(h.calls).toHaveLength(0);
	});

	it("observed runs do not count against the spawn bound", async () => {
		const registry = new BindingRegistry();
		registry.upsert({
			runId: "observed-1",
			workflow: "wf",
			cwd: "/tmp",
			state: "running",
			origin: "observed",
			pendingContinuations: [],
		});
		const control = new RunControl({
			registry,
			config: cfg({ maxConcurrent: 1 }),
			host: {} as never,
			runWorkflowByName: (async () => ({ success: true, stagesCompleted: 0 })) as never,
		});
		const outcome = await control.handleStart("nightly", "42");
		expect(outcome.started).toBe(true);
	});

	it("enabled and below the bound ⇒ spawn via external trigger + owned signal, binding upgraded to bridge-spawned", async () => {
		const h = harness(cfg({ enabled: true, maxConcurrent: 2 }));
		// Pre-register the run as the lifecycle stream would (observed), then
		// let the control claim its spawn mid-flight (research D6).
		h.registry.upsert({
			runId: "spawn-run-1",
			workflow: "nightly",
			cwd: "/tmp",
			state: "running",
			origin: "observed",
			target: { chatId: 42, threadId: 7 },
			pendingContinuations: [],
		});
		const outcomePromise = h.control.handleStart("nightly", "42");
		// The lifecycle onWorkflowStart for the external-triggered run claims
		// the owned signal before the spawn promise resolves.
		const claimed = h.control.claimSpawnSignal("spawn-run-1");
		expect(claimed).toBeDefined();
		expect(claimed!.signal).toBeInstanceOf(AbortSignal);
		const outcome = await outcomePromise;

		expect(outcome.started).toBe(true);
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]!.name).toBe("nightly");
		expect(h.calls[0]!.opts.trigger).toEqual({ kind: "external", source: "telegram", ref: "42" });
		expect(h.calls[0]!.opts.signal).toBeInstanceOf(AbortSignal);

		// Binding registered/upgraded as bridge-spawned with its owned signal.
		const binding = h.registry.get("spawn-run-1");
		expect(binding?.origin).toBe("bridge-spawned");
		expect(binding?.spawnSignal).toBeDefined();
		// The learned target survives the upgrade (never lost on claim).
		expect(binding?.target).toEqual({ chatId: 42, threadId: 7 });

		// Cancellation works through the owned controller.
		expect(h.control.cancelRun("spawn-run-1")).toBe(true);
		expect(binding?.spawnSignal?.aborted).toBe(true);
	});

	it("cancel refuses non-bridge-spawned and non-running runs", async () => {
		const h = harness(cfg());
		h.registry.upsert({
			runId: "observed-x",
			workflow: "wf",
			cwd: "/tmp",
			state: "running",
			origin: "observed",
			pendingContinuations: [],
		});
		expect(h.control.cancelRun("observed-x")).toBe(false);
		expect(h.control.cancelRun("missing-run")).toBe(false);
	});
});

/**
 * T035 — data-model.md WorkflowRunBinding transition table:
 * `completed|cancelled|failed ──resume accepted──▶ running (new runId;
 * continuation link kept)`. The resume carries a FRESH AbortSignal (a
 * cancelled bridge-spawned run's spawnSignal is already aborted — passing it
 * through could never succeed) and the resumed run's binding records
 * `continuationOf`.
 */
describe("reply-as-continuation resume transition (T035)", () => {
	const tick = () => new Promise((r) => setTimeout(r, 0));

	function resumeHarness(opts: { spawnSignal: AbortSignal }) {
		const registry = new BindingRegistry();
		registry.upsert({
			runId: "old-run-1",
			workflow: "nightly",
			cwd: "/tmp",
			state: "cancelled",
			origin: "bridge-spawned",
			runName: "nightly",
			spawnSignal: opts.spawnSignal,
			pendingContinuations: [],
		});
		const calls: Array<{ ref: string; signal?: AbortSignal }> = [];
		let settle: ((result: { success: boolean; stagesCompleted: number; runId?: string; error?: string }) => void) | undefined;
		const control = new RunControl({
			registry,
			config: cfg(),
			host: {} as never,
			resumeWorkflowByRunId: ((
				_host: unknown,
				ref: string,
				opts2: { signal?: AbortSignal },
			) => {
				calls.push({ ref, signal: opts2.signal });
				return new Promise((resolve) => {
					settle = resolve;
				});
			}) as never,
		});
		return { registry, control, calls, settle: () => settle! };
	}

	it("resume of a cancelled bridge-spawned run uses a fresh, un-aborted signal", async () => {
		const deadController = new AbortController();
		deadController.abort();
		const h = resumeHarness({ spawnSignal: deadController.signal });
		expect(h.registry.get("old-run-1")!.spawnSignal!.aborted).toBe(true);

		const outcome = await h.control.handleResumeContinuation(h.registry.get("old-run-1")!, "keep going");
		expect(outcome.resumed).toBe(true);
		expect(outcome.reply).toContain("continuation applied");
		expect(h.calls).toHaveLength(1);
		expect(h.calls[0]!.ref).toBe("nightly");
		// The resume signal is fresh — NOT the already-aborted spawnSignal.
		expect(h.calls[0]!.signal).toBeInstanceOf(AbortSignal);
		expect(h.calls[0]!.signal).not.toBe(deadController.signal);
		expect(h.calls[0]!.signal!.aborted).toBe(false);
	});

	it("resume-accepted keeps the continuation link (continuationOf on the new runId)", async () => {
		const h = resumeHarness({ spawnSignal: new AbortController().signal });
		await h.control.handleResumeContinuation(h.registry.get("old-run-1")!, "keep going");
		// The lifecycle registers the resumed run under a NEW runId while live.
		h.registry.upsert({
			runId: "new-run-2",
			workflow: "nightly",
			cwd: "/tmp",
			state: "running",
			origin: "observed",
			pendingContinuations: [],
		});
		h.settle()({ success: true, stagesCompleted: 0, runId: "new-run-2" });
		await tick();
		// data-model: resume accepted → new runId carries the continuation link.
		expect(h.registry.get("new-run-2")?.continuationOf).toBe("old-run-1");
		// The original binding stays terminal (the link lives on the new run).
		expect(h.registry.get("old-run-1")?.state).toBe("cancelled");
	});

	it("resume refused at settle ⇒ continuation captured, not lost", async () => {
		const h = resumeHarness({ spawnSignal: new AbortController().signal });
		await h.control.handleResumeContinuation(h.registry.get("old-run-1")!, "keep going");
		h.settle()({ success: false, stagesCompleted: 0, error: "run not found" });
		await tick();
		const queued = h.registry.get("old-run-1")?.pendingContinuations ?? [];
		expect(queued).toHaveLength(1);
		expect(queued[0]!.text).toBe("keep going");
	});
});