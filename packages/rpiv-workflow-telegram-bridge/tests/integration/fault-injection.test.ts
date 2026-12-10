/**
 * T015–T017 [US4] — Fault-injection integration tests
 * (tests/integration/fault-injection.test.ts), quickstart scenario V4 —
 * mandatory Constitution I gate.
 *
 * Every bridge failure class is contained: the workflow outcome never
 * changes, failures are logged with diagnostic context, and exactly one
 * best-effort fallback notice is attempted where a channel exists.
 */

import { describe, it, expect, beforeEach } from "vitest";
import type { LifecycleContext } from "@juicesharp/rpiv-workflow/registration";
import type {
	TelegramDeliveryFailureReason,
	TelegramDeliveryHandle,
	TelegramDeliveryResult,
} from "@carlitose86/pi-telegram-reactive/delivery";
import {
	BindingRegistry,
	type WorkflowRunBinding,
} from "../../src/registry.ts";
import { FaultContainment, type FailureRecord } from "../../src/faults.ts";
import { OutboundPipeline } from "../../src/outbound.ts";
import { InboundInterception } from "../../src/inbound.ts";
import { RunControl } from "../../src/control.ts";
import type { BridgeConfig } from "../../src/config.ts";

const CFG: BridgeConfig = {
	enabled: true,
	spawn: { enabled: false, maxConcurrent: 3 },
	logLevel: "info",
};

function ctxFor(runId: string, workflow = "wf-a"): LifecycleContext {
	return {
		cwd: "/tmp/cwd",
		runId,
		workflow,
		totalStages: 2,
		trigger: { kind: "programmatic" },
		state: {} as never,
	};
}

function makeFaults(surfacable = true) {
	const notices: Array<{ record: FailureRecord; text: string }> = [];
	const logged: FailureRecord[] = [];
	const faults = new FaultContainment({
		log: (record) => logged.push(record),
		trySurface: async (_record, text) => {
			if (!surfacable) return false;
			notices.push({ record: _record, text });
			return true;
		},
	});
	return { faults, notices, logged };
}

const OK_META = {
	stage: "build",
	stageNumber: 1,
	ts: "2026-12-08T00:00:00.000Z",
	runId: "run-throw-1",
};

describe("T015 — sendTelegramView returning {ok:false} (delivery failure)", () => {
	let registry: BindingRegistry;
	let lines: string[];

	beforeEach(() => {
		registry = new BindingRegistry();
		lines = [];
		registry.upsert({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			cwd: "/tmp/cwd",
			state: "running",
			origin: "observed",
			target: { chatId: 42, threadId: 7 },
			pendingContinuations: [],
		} satisfies WorkflowRunBinding);
	});

	it("logs a FailureRecord, attempts exactly one fallback notice, never loops", async () => {
		const { faults, notices } = makeFaults(true);
		let sendCalls = 0;
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: async () => {
				sendCalls += 1;
				return { ok: false, reason: "transport-failed", message: "network loss" };
			},
		});

		await pipeline.onWorkflowEnd(
			{ success: false, stagesCompleted: 1, termination: { status: "failed", error: "boom" } },
			ctxFor("run-delivery-fail-1"),
		);

		// FailureRecord logged with run + cause context (FR-006).
		expect(faults.records).toHaveLength(1);
		const record = faults.records[0]!;
		expect(record.runId).toBe("run-delivery-fail-1");
		expect(record.cause).toContain("transport-failed");
		expect(record.cause).toContain("network loss");
		expect(record.threadId).toBe(7);
		// Exactly one best-effort fallback notice (target→instance), no retry loop.
		expect(notices).toHaveLength(1);
		expect(notices[0]!.text).toContain("bridge delivery error");
		// One original send + zero extra sends: the fallback went through the
		// surfacing dep (different scope), not a send loop.
		expect(sendCalls).toBe(1);
	});

	it("retires the stale target after terminal delivery failure and degrades to instance scope", async () => {
		const { faults } = makeFaults(false); // no channel at all
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: async (_view, options) => {
				scopes.push(options.scope);
				return { ok: false, reason: "target-unavailable", message: "thread deleted" };
			},
		});

		await pipeline.onWorkflowEnd(
			{ success: false, stagesCompleted: 1, termination: { status: "failed", error: "x" } },
			ctxFor("run-delivery-fail-1"),
		);

		// Stale target retired — never routed into again.
		expect(registry.get("run-delivery-fail-1")?.target).toBeUndefined();
		expect(lines.join("\n")).toContain("retiring stale target");
		expect(lines.join("\n")).toContain("lost channel");

		// A subsequent (non-terminal in-flight) message degrades to instance scope.
		await pipeline.deliver({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			event: "late-message",
			body: "in-flight straggler",
		});
		expect(scopes[scopes.length - 1]).toEqual({ kind: "instance" });
	});

	it("workflow outcome is unchanged — onWorkflowEnd never throws", async () => {
		const { faults } = makeFaults(false);
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			send: async () => {
				throw new Error("hard network failure");
			},
		});
		// A throw inside delivery is contained, not propagated.
		await expect(
			pipeline.onWorkflowEnd(
				{ success: false, stagesCompleted: 1, termination: { status: "failed", error: "x" } },
				ctxFor("run-delivery-fail-1"),
			),
		).resolves.toBeUndefined();
		expect(registry.get("run-delivery-fail-1")?.state).toBe("failed");
	});
});

describe("T016 — lifecycle listener body throws inside the bridge", () => {
	it("containment swallows, creates the FailureRecord, rethrows nothing", async () => {
		const registry = new BindingRegistry();
		const { faults, logged } = makeFaults(true);
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			send: async () => {
				throw new Error("listener blew up");
			},
		});
		const listeners = pipeline.listeners();

		// Realistic order: start binds the run first (its send throws — contained).
		await listeners.onWorkflowStart!(ctxFor("run-throw-1"));

		// The listener body throws inside the bridge — containment must swallow.
		await expect(
			listeners.onStageEnd!(
				{ kind: "script", name: "build", stageNumber: 1 },
				{ kind: "artifacts", artifacts: [], data: null, meta: OK_META },
				ctxFor("run-throw-1"),
			),
		).resolves.toBeUndefined();

		expect(faults.records.some((r) => r.cause.includes("listener blew up"))).toBe(true);
		expect(logged.length).toBeGreaterThanOrEqual(1);

		// T032 / FR-006: every contained failure carries the lifecycle event's
		// diagnostic context (runId + workflow) — never an empty FailureRecord.
		const throwRecord = faults.records.find((r) => r.cause.includes("listener blew up"))!;
		expect(throwRecord.runId).toBe("run-throw-1");
		expect(throwRecord.workflow).toBe("wf-a");

		// Workflow completes normally: a later event still processes.
		await listeners.onWorkflowEnd!(
			{ success: true, stagesCompleted: 1, termination: { status: "completed" } },
			ctxFor("run-throw-1"),
		);
		expect(registry.get("run-throw-1")?.state).toBe("completed");
	});
});

describe("T017 — malformed inbound update / unknown thread", () => {
	it("handler returns \"pass\" unconditionally; nothing is affected", async () => {
		const registry = new BindingRegistry();
		const { faults } = makeFaults(false);
		const control = new RunControl({ registry, config: CFG, host: {} as never });
		let captured: ((update: unknown, execution?: unknown) => unknown) | undefined;
		const inbound = new InboundInterception({
			registry,
			faults,
			control,
			register: (handler) => {
				captured = handler as never;
				return () => {};
			},
		});
		inbound.register();
		expect(captured).toBeDefined();
		const handler = captured!;

		// Malformed updates of every shape ⇒ "pass", never a throw.
		expect(await handler({})).toBe("pass");
		expect(await handler(undefined)).toBe("pass");
		expect(await handler({ message: {} })).toBe("pass");
		expect(await handler({ message: { text: "/cancel" } })).toBe("pass"); // no thread
		// Unknown thread ⇒ pass (main conversation untouched).
		expect(
			await handler({ message: { chat: { id: 42 }, message_thread_id: 999, text: "/cancel" } }),
		).toBe("pass");
		expect(inbound.processed).toHaveLength(0);
		expect(faults.records).toHaveLength(0);
	});

	it("T032: the top-level wrapper logs threadId context for unexpected handler throws", async () => {
		// A handler-body throw that escapes `handle` (e.g. a corrupted registry
		// read) is contained with the diagnostic context the raw update exposes.
		const registry = new BindingRegistry();
		const { faults } = makeFaults(false);
		const control = new RunControl({ registry, config: CFG, host: {} as never });
		let captured: ((update: unknown, execution?: unknown) => unknown) | undefined;
		const inbound = new InboundInterception({
			registry,
			faults,
			control,
			register: (handler) => {
				captured = handler as never;
				return () => {};
			},
		});
		inbound.register();
		// Force a throw inside the handler body via a corrupted registry read.
		// @ts-expect-error — deliberate corruption to exercise the wrapper
		registry.list = undefined;
		await captured!({ message: { chat: { id: 42 }, message_thread_id: 7, text: "/status" } });
		expect(faults.records).toHaveLength(1);
		expect(faults.records[0]!.threadId).toBe(7);
		expect(faults.records[0]!.cause).toBeTruthy();
	});
});
describe("target-scope authorization failure degrades instead of silencing the run (bug fix)", () => {
	const HANDLE: TelegramDeliveryHandle = { target: { chatId: 42 }, messageIds: [1], generation: "g" };
	let registry: BindingRegistry;
	let lines: string[];

	beforeEach(() => {
		registry = new BindingRegistry();
		lines = [];
		registry.upsert({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			cwd: "/tmp/cwd",
			state: "running",
			origin: "observed",
			target: { chatId: 42, threadId: 7 },
			pendingContinuations: [],
		} satisfies WorkflowRunBinding);
	});

	function degradeSend(
		failReason: TelegramDeliveryFailureReason,
		scopes: Array<unknown>,
		instanceOk = true,
	) {
		return async (
			_view: unknown,
			options: { scope: { kind: string } },
		): Promise<TelegramDeliveryResult<TelegramDeliveryHandle>> => {
			scopes.push(options.scope);
			if (options.scope.kind === "target") {
				return { ok: false as const, reason: failReason, message: "policy rejected target" };
			}
			if (!instanceOk) return { ok: false as const, reason: failReason, message: "instance scope also rejected" };
			return { ok: true as const, value: HANDLE };
		};
	}

	it("target-unauthorized ⇒ message re-attempted once in instance scope and delivered; target retired; exactly one FailureRecord", async () => {
		const { faults } = makeFaults(true);
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: degradeSend("target-unauthorized", scopes),
		});

		const result = await pipeline.deliver({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			event: "stage-start",
			body: "… stage 1:build started",
		});

		expect(result?.ok).toBe(true);
		expect(scopes).toEqual([{ kind: "target", target: { chatId: 42, threadId: 7 } }, { kind: "instance" }]);
		expect(registry.get("run-delivery-fail-1")?.target).toBeUndefined();
		expect(faults.records).toHaveLength(1);
		expect(faults.records[0]!.cause).toContain("target-unauthorized");
		expect(pipeline.deliveredMessageCount("run-delivery-fail-1")).toBe(1);
		expect(lines.join("\n")).toContain("retiring stale target");
	});

	it("both scopes fail ⇒ zero deliveries, exactly one logged failure, no throw escapes", async () => {
		const { faults } = makeFaults(false);
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: degradeSend("target-unauthorized", scopes, false),
		});

		const result = await pipeline.deliver({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			event: "stage-start",
			body: "… stage 1:build started",
		});

		expect(result?.ok).toBe(false);
		expect(scopes).toEqual([{ kind: "target", target: { chatId: 42, threadId: 7 } }, { kind: "instance" }]);
		expect(faults.records).toHaveLength(1);
		expect(pipeline.deliveredMessageCount("run-delivery-fail-1")).toBe(0);
	});

	it("a learned instance target that was the offending source is cleared (bounded to the attempted target)", async () => {
		const unbound = new BindingRegistry();
		const { faults } = makeFaults(true);
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry: unbound,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: degradeSend("target-unavailable", scopes),
		});
		pipeline.observeActivityTarget({ chatId: 99 });

		const result = await pipeline.deliver({
			runId: "run-no-binding",
			workflow: "wf-a",
			event: "stage-start",
			body: "… stage 1:build started",
		});

		expect(result?.ok).toBe(true);
		expect(scopes).toEqual([{ kind: "target", target: { chatId: 99 } }, { kind: "instance" }]);
		expect(pipeline.getInstanceTarget()).toBeUndefined();
	});

	it("a config chatId source that was the offending source is retired — later messages skip it", async () => {
		const unbound = new BindingRegistry();
		const { faults } = makeFaults(true);
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry: unbound,
			faults,
			config: { chatId: "42" },
			log: (l) => lines.push(l),
			send: degradeSend("target-unauthorized", scopes),
		});

		await pipeline.deliver({ runId: "run-no-binding", workflow: "wf-a", event: "a", body: "first" });
		await pipeline.deliver({ runId: "run-no-binding", workflow: "wf-a", event: "b", body: "second" });

		// First message: target attempt + instance retry. Second: straight to
		// instance scope — the retired config target is never routed into again.
		expect(scopes).toEqual([
			{ kind: "target", target: { chatId: 42 } },
			{ kind: "instance" },
			{ kind: "instance" },
		]);
	});

	it("no target resolvable at all ⇒ instance-scope attempt + one-time diagnostic, outcome unaffected", async () => {
		const unbound = new BindingRegistry();
		const { faults } = makeFaults(true);
		const scopes: Array<unknown> = [];
		const pipeline = new OutboundPipeline({
			registry: unbound,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: async (_view: unknown, options: { scope: { kind: string } }) => {
				scopes.push(options.scope);
				return { ok: true as const, value: HANDLE };
			},
		});

		await pipeline.deliver({ runId: "run-silent", workflow: "wf-a", event: "a", body: "one" });
		await pipeline.deliver({ runId: "run-silent", workflow: "wf-a", event: "b", body: "two" });

		expect(scopes).toEqual([{ kind: "instance" }, { kind: "instance" }]);
		const diagnostic = lines.filter((l) => l.includes("no Telegram target resolved"));
		expect(diagnostic).toHaveLength(1);
		expect(pipeline.deliveredMessageCount("run-silent")).toBe(2);
		expect(faults.records).toHaveLength(0);
	});

	it("commit-unknown is NEVER retried in instance scope (double-post guard)", async () => {
		const { faults } = makeFaults(false);
		let sendCalls = 0;
		const pipeline = new OutboundPipeline({
			registry,
			faults,
			config: CFG,
			log: (l) => lines.push(l),
			send: async () => {
				sendCalls += 1;
				return { ok: false as const, reason: "commit-unknown", message: "commit status unknown" };
			},
		});

		const result = await pipeline.deliver({
			runId: "run-delivery-fail-1",
			workflow: "wf-a",
			event: "stage-start",
			body: "… stage 1:build started",
		});

		expect(result?.ok).toBe(false);
		expect(sendCalls).toBe(1);
		expect(faults.records).toHaveLength(1);
		// Non-terminal: the target survives a commit-unknown failure.
		expect(registry.get("run-delivery-fail-1")?.target).toEqual({ chatId: 42, threadId: 7 });
	});
});
