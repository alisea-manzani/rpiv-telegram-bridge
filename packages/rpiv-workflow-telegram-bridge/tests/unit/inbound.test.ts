/**
 * T018 [US2] — Unit tests for inbound allow-list matching and intent parsing
 * (tests/unit/inbound.test.ts).
 *
 * Covers data-model.md `InboundMessage` routing rules and the
 * contracts/telegram-surface.md command grammar, including the FR-003
 * disambiguation rule under thread multiplexing, `updateId` dedup,
 * consume-logging with runId + intent, and the SC-005 latency gate
 * (/cancel confirmation, /status reply, resume-continuation
 * acknowledgement/queueing each resolve within the 5 s budget from
 * Telegram receipt).
 */

import { describe, it, expect, beforeEach } from "vitest";
import type { TelegramDeliveryScope, TelegramDeliveryView } from "@carlitose86/pi-telegram-reactive/delivery";
import {
	BindingRegistry,
	type WorkflowRunBinding,
} from "../../src/registry.ts";
import { FaultContainment } from "../../src/faults.ts";
import { InboundInterception, parseCommand, bindingsForThread, cancellableCandidates } from "../../src/inbound.ts";
import { RunControl } from "../../src/control.ts";
import type { BridgeConfig } from "../../src/config.ts";

const CHAT = 42;
const THREAD = 7;

const CFG: BridgeConfig = {
	enabled: true,
	spawn: { enabled: false, maxConcurrent: 3 },
	logLevel: "info",
};

interface SentNotice {
	text: string;
	scope: TelegramDeliveryScope;
}

function makeHarness(opts: {
	bindings: WorkflowRunBinding[];
	config?: BridgeConfig;
	spawnCalls?: string[];
}) {
	const registry = new BindingRegistry();
	for (const b of opts.bindings) registry.upsert(b);
	const notices: SentNotice[] = [];
	const lines: string[] = [];
	const spawnCalls = opts.spawnCalls ?? [];
	const faults = new FaultContainment({
		log: () => {},
		trySurface: async () => true,
	});
	const send = async (view: TelegramDeliveryView, options: { scope: TelegramDeliveryScope }) => {
		notices.push({ text: view.text, scope: options.scope });
		return { ok: true as const, value: { target: { chatId: CHAT }, messageIds: [1], generation: "g" } };
	};
	const control = new RunControl({
		registry,
		config: opts.config ?? CFG,
		host: {} as never,
		log: (l) => lines.push(l),
		send: send as never,
		runWorkflowByName: (async (_host: unknown, name: string) => {
			spawnCalls.push(name);
			return { success: true, stagesCompleted: 0, runId: `spawned-${name}` };
		}) as never,
	});
	for (const [runId, controller] of HARNESS_CONTROLLERS) control.attachController(runId, controller);
	let captured: ((update: unknown, execution?: { updateId: number; generation: number; signal: AbortSignal; isCurrent: () => boolean; assertCurrent: () => void }) => unknown) | undefined;
	const inbound = new InboundInterception({
		registry,
		faults,
		control,
		log: (l) => lines.push(l),
		register: (handler) => {
			captured = handler as never;
			return () => {};
		},
	});
	inbound.register();
	return { registry, inbound, notices, lines, spawnCalls, handler: captured! };
}

function spawnedBinding(runId: string, over: Partial<WorkflowRunBinding> = {}): WorkflowRunBinding {
	const controller = new AbortController();
	// The harness stands in for the bridge spawn path: the owned controller
	// is attached to the control (as claimSpawnSignal/handleStart do in prod).
	HARNESS_CONTROLLERS.set(runId, controller);
	return {
		runId,
		workflow: "wf",
		cwd: "/tmp",
		state: "running",
		origin: "bridge-spawned",
		target: { chatId: CHAT, threadId: THREAD },
		spawnSignal: controller.signal,
		pendingContinuations: [],
		...over,
	};
}

const HARNESS_CONTROLLERS = new Map<string, AbortController>();

function fence(updateId: number) {
	return {
		updateId,
		generation: 1,
		signal: new AbortController().signal,
		isCurrent: () => true,
		assertCurrent: () => {},
	};
}

function update(text: string, over: Record<string, unknown> = {}) {
	return { message: { chat: { id: CHAT }, message_thread_id: THREAD, text, ...over } };
}

describe("parseCommand (command grammar)", () => {
	it("parses /cancel, /cancel <token>, /status, /start <name>, free text", () => {
		expect(parseCommand("/cancel")).toEqual({ intent: "cancel" });
		expect(parseCommand("/cancel abcd1234")).toEqual({ intent: "cancel-identified", token: "abcd1234" });
		expect(parseCommand("/status")).toEqual({ intent: "status" });
		expect(parseCommand("/start nightly")).toEqual({ intent: "start", token: "nightly" });
		expect(parseCommand("keep going")).toMatchObject({ intent: "resume-continue", text: "keep going" });
		expect(parseCommand("   ").intent).toBe("ignored");
	});
});

describe("allow-list matching (routing rule 1)", () => {
	it("matches only on exact threadId (+ chatId when known)", () => {
		const registry = new BindingRegistry();
		registry.upsert(spawnedBinding("r1"));
		expect(bindingsForThread(registry, THREAD, CHAT)).toHaveLength(1);
		expect(bindingsForThread(registry, THREAD + 1, CHAT)).toHaveLength(0);
		expect(bindingsForThread(registry, THREAD, CHAT + 1)).toHaveLength(0);
		expect(bindingsForThread(registry, undefined, CHAT)).toHaveLength(0);
	});

	it("cancellableCandidates filters to bridge-spawned + running only", () => {
		const a = spawnedBinding("a");
		const observed = spawnedBinding("b", { origin: "observed" });
		const terminal = spawnedBinding("c", { state: "completed" });
		expect(cancellableCandidates([a, observed, terminal]).map((b) => b.runId)).toEqual(["a"]);
	});
});

describe("inbound handler verdicts + command handling", () => {
	let h: ReturnType<typeof makeHarness>;

	beforeEach(() => {
		h = makeHarness({ bindings: [] });
	});

	it("unknown thread ⇒ unconditional \"pass\"", async () => {
		h = makeHarness({ bindings: [spawnedBinding("r1")] });
		const verdict = await h.handler({ message: { chat: { id: CHAT }, message_thread_id: 999, text: "/cancel" } }, fence(1));
		expect(verdict).toBe("pass");
	});

	it("exact thread match ⇒ \"consume\", logged with runId + intent", async () => {
		h = makeHarness({ bindings: [spawnedBinding("run-aaaa1111")] });
		const verdict = await h.handler(update("/status"), fence(2));
		expect(verdict).toBe("consume");
		await h.inbound.whenIdle();
		expect(h.lines.join("\n")).toContain("runId=run-aaaa1111");
		expect(h.lines.join("\n")).toContain("intent=status");
	});

	it("/status replies with state, workflow, runName, lastError", async () => {
		h = makeHarness({
			bindings: [
				spawnedBinding("run-stat01", {
					runName: "nightly",
					lastError: { cause: "boom", ts: "t0" },
				}),
			],
		});
		await h.handler(update("/status"), fence(3));
		await h.inbound.whenIdle();
		const reply = h.notices.find((n) => n.text.includes("state:"))!;
		expect(reply).toBeDefined();
		expect(reply.text).toContain("state: running");
		expect(reply.text).toContain("workflow: wf");
		expect(reply.text).toContain("runName: nightly");
		expect(reply.text).toContain("lastError: boom");
		expect(reply.scope).toEqual({ kind: "target", target: { chatId: CHAT, threadId: THREAD } });
	});

	it("unqualified /cancel with ONE bridge-spawned running binding cancels it and confirms", async () => {
		const binding = spawnedBinding("run-cancel1");
		h = makeHarness({ bindings: [binding] });
		const verdict = await h.handler(update("/cancel"), fence(4));
		expect(verdict).toBe("consume");
		await h.inbound.whenIdle();
		expect(binding.spawnSignal?.aborted).toBe(true);
		expect(h.notices.some((n) => n.text.includes("cancellation requested"))).toBe(true);
	});

	it("FR-003: ambiguous unqualified /cancel ⇒ clarification listing candidates, cancels nothing", async () => {
		const a = spawnedBinding("run-aaa11111");
		const b = spawnedBinding("run-bbb22222", { runName: "second" });
		h = makeHarness({ bindings: [a, b] });
		await h.handler(update("/cancel"), fence(5));
		await h.inbound.whenIdle();
		expect(a.spawnSignal?.aborted).toBe(false);
		expect(b.spawnSignal?.aborted).toBe(false);
		const clarification = h.notices.find((n) => n.text.includes("/cancel <runId8>"))!;
		expect(clarification).toBeDefined();
		expect(clarification.text).toContain("run-aaa1");
		expect(clarification.text).toContain("run-bbb2");
		expect(clarification.text).toContain("second");
	});

	it("FR-003: /cancel <runId8> cancels exactly the identified binding; unknown token ⇒ error reply", async () => {
		const a = spawnedBinding("run-ccc33333");
		const b = spawnedBinding("run-ddd44444");
		h = makeHarness({ bindings: [a, b] });
		await h.handler(update("/cancel run-ddd4"), fence(6));
		await h.inbound.whenIdle();
		expect(a.spawnSignal?.aborted).toBe(false);
		expect(b.spawnSignal?.aborted).toBe(true);

		h = makeHarness({ bindings: [a] });
		await h.handler(update("/cancel zzz99999"), fence(7));
		await h.inbound.whenIdle();
		expect(a.spawnSignal?.aborted).toBe(false);
		expect(h.notices.some((n) => n.text.includes("nothing cancelled"))).toBe(true);
	});

	it("/cancel on an observed binding ⇒ \"not started by the bridge\" reply", async () => {
		h = makeHarness({ bindings: [spawnedBinding("run-obs001", { origin: "observed" })] });
		await h.handler(update("/cancel"), fence(8));
		await h.inbound.whenIdle();
		expect(h.notices.some((n) => n.text.includes("not started by the bridge"))).toBe(true);
	});

	it("free text on a terminal binding queues continuation and answers \"captured — run has ended\"", async () => {
		const binding = spawnedBinding("run-term01", { state: "completed" });
		h = makeHarness({ bindings: [binding] });
		await h.handler(update("please continue"), fence(9));
		await h.inbound.whenIdle();
		expect(h.registry.get("run-term01")?.pendingContinuations).toHaveLength(1);
		expect(h.registry.get("run-term01")?.pendingContinuations[0]?.text).toBe("please continue");
		expect(h.notices.some((n) => n.text.includes("captured — run has ended"))).toBe(true);
	});

	it("free text on a running binding ⇒ status note, no injection (Gap G2)", async () => {
		h = makeHarness({ bindings: [spawnedBinding("run-live01")] });
		await h.handler(update("do more"), fence(10));
		await h.inbound.whenIdle();
		expect(h.notices.some((n) => n.text.includes("run is live"))).toBe(true);
		expect(h.notices.some((n) => n.text.includes("live injection"))).toBe(true);
	});

	it("updateId dedup: a replayed updateId is not consumed twice", async () => {
		h = makeHarness({ bindings: [spawnedBinding("run-ded001")] });
		const first = await h.handler(update("/status"), fence(11));
		const second = await h.handler(update("/status"), fence(11));
		expect(first).toBe("consume");
		expect(second).toBe("pass");
		await h.inbound.whenIdle();
		expect(h.notices.filter((n) => n.text.includes("state:"))).toHaveLength(1);
	});

	it("T036: fence-less updates bypass dedup — no shared fallback key marks later updates duplicates", async () => {
		// contracts/telegram-surface.md: the dedup key is fence-provided. When
		// the execution fence is absent there is no stable identity, so dedup is
		// BYPASSED — not collapsed into a shared `-1` bucket that would treat
		// every later fence-less update as a duplicate of the first.
		h = makeHarness({ bindings: [spawnedBinding("run-nofence")] });
		const first = await h.handler(update("/status"), undefined);
		const second = await h.handler(update("/status"), undefined);
		expect(first).toBe("consume");
		expect(second).toBe("consume");
		await h.inbound.whenIdle();
		expect(h.notices.filter((n) => n.text.includes("state:"))).toHaveLength(2);
	});

	it("stale generation aborts silently with no delivery", async () => {
		h = makeHarness({ bindings: [spawnedBinding("run-stale1")] });
		const staleFence = { ...fence(12), isCurrent: () => false };
		const verdict = await h.handler(update("/status"), staleFence);
		expect(verdict).toBe("consume");
		await h.inbound.whenIdle();
		expect(h.notices.filter((n) => n.text.includes("state:"))).toHaveLength(0);
	});

	it("SC-005 latency gate: control interactions resolve within the 5 s budget", async () => {
		// Measurable criterion (spec.md SC-005): /cancel confirmation, /status
		// reply, and resume-continuation queueing each resolve within 5 s of
		// Telegram receipt. The bridge processes on microtasks only — no timer
		// waits — so elapsed real time bounds the budget.
		h = makeHarness({
			bindings: [spawnedBinding("run-lat001"), spawnedBinding("run-lat002", { state: "completed" })],
		});
		const start = Date.now();
		await h.handler(update("/cancel"), fence(13));
		await h.handler(update("/status"), fence(14));
		await h.handler(update("continue me"), fence(15));
		await h.inbound.whenIdle();
		const elapsedMs = Date.now() - start;
		expect(elapsedMs).toBeLessThan(5000);
		// All three interactions were answered/queued.
		expect(h.notices.some((n) => n.text.includes("cancellation requested") || n.text.includes("clarification") || n.text.includes("/cancel <runId8>"))).toBe(true);
		expect(h.notices.some((n) => n.text.includes("state:"))).toBe(true);
		expect(h.registry.get("run-lat002")?.pendingContinuations.length).toBe(1);
	});
});