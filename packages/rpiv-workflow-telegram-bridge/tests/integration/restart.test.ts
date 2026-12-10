/**
 * T027 [Polish] — Restart-reconciliation integration test
 * (tests/integration/restart.test.ts), quickstart scenario V6.
 *
 * Persisted bindings reconcile on session_start: terminal runs retired,
 * non-terminals marked `ended-unknown` with one `⏹ run ended (bridge
 * restarted)` notice, stale bindings dropped and never routed into.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const sentViews: string[] = [];

vi.mock("@carlitose86/pi-telegram-reactive/delivery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/delivery")>();
	return {
		...actual,
		sendTelegramView: async (view: { text: string }) => {
			sentViews.push(view.text);
			return { ok: true, value: { target: { chatId: 1 }, messageIds: [1], generation: "g" } };
		},
		editTelegramView: async () => ({ ok: false, reason: "stale-handle", message: "" }),
		deleteTelegramView: async () => ({ ok: true, value: undefined }),
	};
});

const { createBridgeSession } = await import("../../src/index.ts");
const { bindingsFileFor, RECONCILE_STALE_AFTER_MS } = await import("../../src/registry.ts");

const HOST = { cwd: "/tmp", hasUI: true, ui: { notify: () => {} } } as never;

function setup(enabled = true): { cwd: string; agentDir: string; lines: string[] } {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "bridge-restart-cwd-"));
	const agentDir = mkdtempSync(path.join(os.tmpdir(), "bridge-restart-agent-"));
	if (enabled) {
		const rpiv = path.join(cwd, ".rpiv");
		mkdirSync(rpiv, { recursive: true });
		writeFileSync(
			path.join(rpiv, "telegram-bridge.json"),
			JSON.stringify({ enabled: true }),
		);
	}
	return { cwd, agentDir, lines: [] };
}

function writeBindings(agentDir: string, records: unknown[]): void {
	const file = bindingsFileFor(agentDir);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify({ version: 1, bindings: records }, null, 2));
}

describe("T027 — restart reconciliation (quickstart V6)", () => {
	let env: ReturnType<typeof setup>;
	beforeEach(() => {
		sentViews.length = 0;
		env = setup();
	});

	it("terminal runs retired; non-terminals marked ended-unknown with one restart notice; stale targets dropped", async () => {
		writeBindings(env.agentDir, [
			{ runId: "pre-done-0001", workflow: "wf", cwd: "/c", state: "completed", origin: "observed" },
			{
				runId: "pre-live-0002",
				workflow: "wf",
				cwd: "/c",
				state: "running",
				origin: "observed",
				target: { chatId: 42, threadId: 9 }, // stale — must be dropped
			},
		]);
		const wiring = createBridgeSession(env.cwd, env.agentDir, HOST, (l) => env.lines.push(l));
		expect(wiring).toBeDefined();

		const registry = wiring!.registry;
		// Terminal run retired — never resurfaced.
		expect(registry.get("pre-done-0001")).toBeUndefined();
		// Non-terminal run marked ended-unknown...
		const live = registry.get("pre-live-0002");
		expect(live?.state).toBe("ended-unknown");
		// ...stale target dropped — never routed into.
		expect(live?.target).toBeUndefined();

		// One terminal "run ended (bridge restarted)" notice for the non-terminal run.
		// (Delivery is async fire-and-forget; let it settle.)
		await new Promise((resolve) => setTimeout(resolve, 10));
		const restartNotices = sentViews.filter((t) => t.includes("run ended (bridge restarted)"));
		expect(restartNotices).toHaveLength(1);
		expect(restartNotices[0]).toContain("pre-live");

		wiring!.dispose();
	});

	it("stale bindings file (beyond reconciliation window) is deleted wholesale and not reconciled", () => {
		writeBindings(env.agentDir, [
			{ runId: "ancient-0001", workflow: "wf", cwd: "/c", state: "running", origin: "observed" },
		]);
		const file = bindingsFileFor(env.agentDir);
		const old = (Date.now() - RECONCILE_STALE_AFTER_MS - 60_000) / 1000;
		utimesSync(file, old, old);
		const wiring = createBridgeSession(env.cwd, env.agentDir, HOST, (l) => env.lines.push(l));
		expect(wiring).toBeDefined();
		expect(existsSync(file)).toBe(false);
		expect(env.lines.join("\n")).toContain("stale bindings file");
		// The ancient run is NOT resurrected.
		expect(wiring!.registry.get("ancient-0001")).toBeUndefined();
		wiring!.dispose();
		// Disposing after wholesale deletion must not resurrect the file with
		// the stale record (persistence flush writes only live bindings).
		const after = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { bindings: [] };
		expect(after.bindings.find((b: { runId: string }) => b.runId === "ancient-0001")).toBeUndefined();
	});

	it("no persisted file ⇒ clean start, nothing noticed", () => {
		const wiring = createBridgeSession(env.cwd, env.agentDir, HOST, (l) => env.lines.push(l));
		expect(wiring).toBeDefined();
		expect(sentViews).toHaveLength(0);
		expect(wiring!.registry.list()).toHaveLength(0);
		wiring!.dispose();
	});
});