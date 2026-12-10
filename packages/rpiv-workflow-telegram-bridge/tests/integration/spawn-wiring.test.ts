/**
 * T031 — Wiring-level integration test
 * (tests/integration/spawn-wiring.test.ts) — FR-013/US2-AC1 + FR-003 + SC-005.
 *
 * Production wiring through `createBridgeSession`: an external-triggered run
 * (`/start`) is claimed as `bridge-spawned` with its owned AbortSignal WHILE
 * LIVE, `/start` answers before the run settles (the serialized inbound queue
 * is not blocked for the run's duration), and a mid-run `/cancel` finds a
 * cancellable candidate and aborts the owned signal. This is exactly the path
 * the unit tests masked by calling `claimSpawnSignal` directly with
 * instant-resolving stubs.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LifecycleContext, RunTrigger } from "@juicesharp/rpiv-workflow/registration";
import type { WorkflowRunBinding } from "../../src/registry.ts";

// --- Upstream registration membranes (same pattern as the baseline test) ---
const regLifecycle = vi.fn((_listeners: unknown) => () => {});
const regActivity = vi.fn((_reg: unknown) => () => {});
const regUpdates = vi.fn((_handler: unknown) => () => {});
const regStatusLine = vi.fn((_provider: unknown, _options: unknown) => () => {});
const runtimeEvents: string[] = [];
const runWorkflowByNameMock = vi.fn();
const resumeWorkflowByRunIdMock = vi.fn();

vi.mock("@juicesharp/rpiv-workflow", () => ({
	runWorkflowByName: (...args: unknown[]) => runWorkflowByNameMock(...args),
	resumeWorkflowByRunId: (...args: unknown[]) => resumeWorkflowByRunIdMock(...args),
}));
vi.mock("@juicesharp/rpiv-workflow/startup", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@juicesharp/rpiv-workflow/startup")>();
	return { ...actual, registerLifecycle: (listeners: unknown) => { regLifecycle(listeners); return () => {}; } };
});
vi.mock("@carlitose86/pi-telegram-reactive/activity", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/activity")>();
	return { ...actual, registerTelegramActivityHandler: (reg: unknown) => { regActivity(reg); return () => {}; } };
});
vi.mock("@carlitose86/pi-telegram-reactive/updates", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/updates")>();
	return { ...actual, registerTelegramUpdateHandler: (handler: unknown) => { regUpdates(handler); return () => {}; } };
});
vi.mock("@carlitose86/pi-telegram-reactive/status", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/status")>();
	return { ...actual, registerTelegramStatusLineProvider: (provider: unknown, options: unknown) => { regStatusLine(provider, options); return () => {}; } };
});
vi.mock("@carlitose86/pi-telegram-reactive/outbound", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/outbound")>();
	return { ...actual, recordTelegramRuntimeEvent: (category: string) => { runtimeEvents.push(category); } };
});
const sent: Array<{ text: string; scope: unknown }> = [];
vi.mock("@carlitose86/pi-telegram-reactive/delivery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/delivery")>();
	return {
		...actual,
		sendTelegramView: async (view: { text: string }, options: { scope: unknown }) => {
			sent.push({ text: view.text, scope: options.scope });
			return {
				ok: true as const,
				value: { target: { chatId: 42, threadId: 7 }, messageIds: [sent.length], generation: "g" },
			};
		},
		editTelegramView: async () => ({ ok: true as const, value: { generation: "g" } }),
		deleteTelegramView: async () => ({ ok: true as const }),
	};
});

const { createBridgeSession } = await import("../../src/index.ts");

const CHAT = 42;
const THREAD = 7;
const HOST = { cwd: "/tmp", hasUI: true, ui: { notify: () => {} } } as never;

interface Fence {
	updateId: number;
	generation: number;
	signal: AbortSignal;
	isCurrent: () => boolean;
	assertCurrent: () => void;
}

function fence(updateId: number): Fence {
	return {
		updateId,
		generation: 1,
		signal: new AbortController().signal,
		isCurrent: () => true,
		assertCurrent: () => {},
	};
}

function update(text: string): unknown {
	return { message: { chat: { id: CHAT }, message_thread_id: THREAD, text } };
}

function ctxFor(runId: string, workflow: string, trigger: RunTrigger): LifecycleContext {
	return { cwd: "/tmp/cwd", runId, workflow, totalStages: 1, trigger, state: {} as never };
}

type LifecycleListeners = {
	onWorkflowStart?: (ctx: LifecycleContext) => Promise<void>;
	onWorkflowEnd?: (result: { success: boolean; stagesCompleted: number; termination?: { status: string } }, ctx: LifecycleContext) => Promise<void>;
};

describe("T031 — bridge-spawn claim wiring through createBridgeSession (FR-013/FR-003/SC-005)", () => {
	let cwd: string;
	let agentDir: string;
	let lines: string[];
	let listeners: LifecycleListeners;
	let updateHandler: ((update: unknown, execution?: Fence) => Promise<string>) | undefined;
	let activityHandler: ((event: unknown) => void) | undefined;

	beforeEach(() => {
		cwd = mkdtempSync(path.join(os.tmpdir(), "bridge-wiring-"));
		agentDir = mkdtempSync(path.join(os.tmpdir(), "bridge-wiring-agent-"));
		lines = [];
		sent.length = 0;
		runtimeEvents.length = 0;
		regLifecycle.mockClear();
		regActivity.mockClear();
		regUpdates.mockClear();
		regStatusLine.mockClear();
		runWorkflowByNameMock.mockReset();
		resumeWorkflowByRunIdMock.mockReset();
		mkdirSync(path.join(cwd, ".rpiv"), { recursive: true });
		writeFileSync(
			path.join(cwd, ".rpiv", "telegram-bridge.json"),
			JSON.stringify({ enabled: true, spawn: { enabled: true, maxConcurrent: 3 } }),
		);

		const wiring = createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l));
		expect(wiring).toBeDefined();
		listeners = regLifecycle.mock.calls[0]![0] as LifecycleListeners;
		updateHandler = regUpdates.mock.calls[0]![0] as typeof updateHandler;
		activityHandler = (regActivity.mock.calls[0]![0] as { handle?: (event: unknown) => void })?.handle;

		// Seed a live binding so the thread is on the inbound allow-list, and
		// learn the instance target from /activity (research D4) so the spawned
		// run resolves a target for in-thread replies and cancellation.
		wiring!.registry.upsert({
			runId: "seed-run-1",
			workflow: "wf",
			cwd: "/tmp/cwd",
			state: "running",
			origin: "observed",
			target: { chatId: CHAT, threadId: THREAD },
			pendingContinuations: [],
		});
		activityHandler!({ target: { chatId: CHAT, threadId: THREAD } });

		// The run stub: announces the lifecycle start BEFORE completing (like
		// the real runner), then stays pending until the process exits.
		const runPromise = new Promise(() => {});
		runWorkflowByNameMock.mockImplementation(
			async (_host: unknown, name: string, _input: string, opts: { trigger: RunTrigger }) => {
				await listeners.onWorkflowStart!(ctxFor("spawn-run-9", name, opts.trigger));
				return runPromise;
			},
		);
		wiringRef = wiring!;
	});

	it("/start answers before the run settles; mid-run /cancel aborts the owned signal", async () => {
		// 1. /start is consumed and answered WHILE the run is still live.
		const verdict = await updateHandler!(update("/start nightly"), fence(1));
		expect(verdict).toBe("consume");
		await wiringRef.whenIdle();

		expect(runWorkflowByNameMock).toHaveBeenCalledTimes(1);
		const callOpts = runWorkflowByNameMock.mock.calls[0]![3] as {
			trigger: { kind: "external"; source: string; ref?: string };
			signal: AbortSignal;
		};
		expect(callOpts.trigger).toEqual({ kind: "external", source: "telegram", ref: String(CHAT) });
		expect(sent.some((n) => n.text.includes('✅ started "nightly"'))).toBe(true);

		// 2. The run is claimed as bridge-spawned with its owned signal WHILE LIVE.
		const binding = wiringRef.registry.get("spawn-run-9");
		expect(binding).toBeDefined();
		expect(binding!.origin).toBe("bridge-spawned");
		expect(binding!.state).toBe("running");
		expect(binding!.spawnSignal).toBeInstanceOf(AbortSignal);
		expect(binding!.target).toEqual({ chatId: CHAT, threadId: THREAD });

		// 3. The serialized queue is NOT blocked for the run's duration: another
		//    interaction is answered while the run promise is still pending.
		await updateHandler!(update("/status"), fence(2));
		await wiringRef.whenIdle();
		expect(sent.some((n) => n.text.includes("state: running"))).toBe(true);

		// 4. Mid-run /cancel finds the cancellable candidate and aborts it.
		await updateHandler!(update("/cancel"), fence(3));
		await wiringRef.whenIdle();
		expect(binding!.spawnSignal!.aborted).toBe(true);
		expect(sent.some((n) => n.text.includes("cancellation requested"))).toBe(true);

		// 5. The run settles later; the terminal transition still lands.
		await listeners.onWorkflowEnd!(
			{ success: false, stagesCompleted: 0, termination: { status: "cancelled" } },
			ctxFor("spawn-run-9", "nightly", callOpts.trigger),
		);
		await vi.waitFor(() => {
			expect(wiringRef.registry.get("spawn-run-9")?.state).toBe("cancelled");
		});
		wiringRef.dispose();
	});

	it("the session_start handler is contained (FR-005): missing config never throws into the host", async () => {
		const emptyAgent = mkdtempSync(path.join(os.tmpdir(), "bridge-wiring-empty-agent-"));
		const handlers: Record<string, (arg?: unknown) => Promise<void>> = {};
		const { default: rpivTelegramBridge } = await import("../../src/index.ts");
		rpivTelegramBridge({
			on: (event: string, fn: (arg?: unknown) => Promise<void>) => {
				handlers[event] = fn;
			},
		} as never);
		const prevAgentDir = process.env.PI_AGENT_DIR;
		process.env.PI_AGENT_DIR = emptyAgent;
		try {
			// process.cwd() of the test run carries no bridge config ⇒ the
			// handler completes with a logged diagnostic and no throw.
			await expect(handlers["session_start"]!()).resolves.toBeUndefined();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_AGENT_DIR;
			else process.env.PI_AGENT_DIR = prevAgentDir;
		}
		wiringRef.dispose();
	});
});

// The live session under test, assigned in beforeEach (shared by test bodies).
let wiringRef: {
	registry: { get(runId: string): WorkflowRunBinding | undefined };
	whenIdle: () => Promise<void>;
	dispose: () => void;
};