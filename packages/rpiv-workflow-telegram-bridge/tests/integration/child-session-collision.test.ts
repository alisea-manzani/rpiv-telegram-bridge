/**
 * Child-session collision regression tests
 * (slug: error-telegram-handler-already-registered-when-launching).
 *
 * Bug: SdkWorkflowHost loaded this bridge into every child stage session
 * (no `pi.ambientObserver` manifest marker), where each child's
 * `session_start` re-ran `createBridgeSession` in the same process. The
 * process-global activity registry threw "Telegram activity handler is
 * already registered: rpiv-telegram-bridge-targets" AFTER the lifecycle
 * bundle had been registered — the throw discarded the disposers un-disposed,
 * leaking a zombie lifecycle listener per child into the global registry.
 *
 * Three guards are pinned here:
 *  1. `package.json` declares `pi.ambientObserver: true` (host drops the
 *     bridge before its factory runs in child sessions).
 *  2. A mid-sequence registration failure inside `createBridgeSession`
 *     disposes everything already registered — zero lifecycle residue.
 *  3. A re-entered `session_start` in one extension instance disposes the
 *     previous wiring before re-wiring — no throw, no leaked bundle.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

// --- Upstream registration membranes (same pattern as the baseline tests) ---
// liveListeners tracks which lifecycle listener bundles are currently
// registered — the leak this bug produced is visible as a growing count.
let liveListeners: unknown[] = [];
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
	return {
		...actual,
		registerLifecycle: (listeners: unknown) => {
			liveListeners.push(listeners);
			return () => {
				const idx = liveListeners.indexOf(listeners);
				if (idx >= 0) liveListeners.splice(idx, 1);
			};
		},
	};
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
vi.mock("@carlitose86/pi-telegram-reactive/delivery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/delivery")>();
	return {
		...actual,
		sendTelegramView: async () => ({ ok: true as const, value: { target: { chatId: 42, threadId: 7 }, messageIds: [1], generation: "g" } }),
		editTelegramView: async () => ({ ok: true as const, value: { generation: "g" } }),
		deleteTelegramView: async () => ({ ok: true as const }),
	};
});

const { createBridgeSession, default: rpivTelegramBridge } = await import("../../src/index.ts");

const HOST = { cwd: "/tmp", hasUI: true, ui: { notify: () => {} } } as never;

function makeAgentDir(): string {
	const agentDir = mkdtempSync(path.join(os.tmpdir(), "bridge-collision-agent-"));
	writeFileSync(
		path.join(agentDir, "rpiv-telegram-bridge.json"),
		JSON.stringify({ enabled: true, spawn: { enabled: false, maxConcurrent: 1 } }),
	);
	return agentDir;
}

describe("child-session bridge collision guards", () => {
	let cwd: string;
	let agentDir: string;
	let lines: string[];
	let errorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		cwd = mkdtempSync(path.join(os.tmpdir(), "bridge-collision-cwd-"));
		agentDir = makeAgentDir();
		lines = [];
		liveListeners = [];
		regActivity.mockReset();
		regActivity.mockImplementation(() => () => {});
		regUpdates.mockReset();
		regUpdates.mockImplementation(() => () => {});
		regStatusLine.mockReset();
		regStatusLine.mockImplementation(() => () => {});
		runtimeEvents.length = 0;
		runWorkflowByNameMock.mockReset();
		resumeWorkflowByRunIdMock.mockReset();
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		errorSpy.mockRestore();
		delete process.env.PI_AGENT_DIR;
	});

	it("manifest declares pi.ambientObserver so SdkWorkflowHost keeps the bridge out of child sessions", () => {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
			pi?: { ambientObserver?: unknown };
		};
		expect(pkg.pi?.ambientObserver).toBe(true);
	});

	it("a failing activity-handler registration mid-wiring leaves zero lifecycle residue", () => {
		// Simulate the child-session collision: the process-global activity
		// registry already holds the fixed handler id, so the second
		// registration throws AFTER the lifecycle bundle was registered.
		regActivity.mockImplementation(() => {
			throw new Error("Telegram activity handler is already registered: rpiv-telegram-bridge-targets");
		});

		expect(() => createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l))).toThrow(
			/already registered/,
		);

		// Defense in depth: the lifecycle bundle registered before the throw
		// must have been disposed — no zombie listener in the global registry.
		expect(liveListeners).toHaveLength(0);
	});

	it("a re-entered session_start disposes the previous wiring instead of leaking a second bundle", async () => {
		// Drive the extension entry with a fake ExtensionAPI: two
		// session_start events in the same process must not throw and must
		// not stack lifecycle bundles.
		const handlers = new Map<string, Array<(arg?: unknown) => Promise<void>>>();
		const pi = {
			on: (event: string, handler: (arg?: unknown) => Promise<void>) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
		};
		rpivTelegramBridge(pi as never);

		const start = handlers.get("session_start")![0]!;
		const shutdown = handlers.get("session_shutdown")![0]!;

		process.env.PI_AGENT_DIR = agentDir;
		await start();
		expect(liveListeners).toHaveLength(1);

		// Second session_start (re-entry) — must not throw, must re-wire
		// without stacking: exactly one live bundle afterwards.
		await expect(start()).resolves.toBeUndefined();
		expect(liveListeners).toHaveLength(1);

		await shutdown();
		expect(liveListeners).toHaveLength(0);
	});
});