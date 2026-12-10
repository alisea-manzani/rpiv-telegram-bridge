/**
 * T026 [Polish] — Disabled-baseline integration test
 * (tests/integration/disabled-baseline.test.ts), quickstart scenario V5 —
 * SC-006: with `enabled:false` or missing config, zero listeners/handlers
 * are registered, zero files are written, and workflow behavior is
 * indistinguishable from the no-extension baseline (contracts/bridge-config.md
 * invariant I2).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const regLifecycle = vi.fn((_listeners: unknown) => () => {});
const regActivity = vi.fn((_reg: unknown) => () => {});
const regUpdates = vi.fn((_handler: unknown) => () => {});
const regStatusLine = vi.fn((_provider: unknown, _options: unknown) => () => {});
const runtimeEvents: string[] = [];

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

const { createBridgeSession } = await import("../../src/index.ts");
const { bindingsFileFor } = await import("../../src/registry.ts");

function tmpDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "bridge-baseline-"));
}

const HOST = { cwd: "/tmp", hasUI: true, ui: { notify: () => {} } } as never;

describe("T026 — disabled baseline (SC-006)", () => {
	let cwd: string;
	let agentDir: string;
	let lines: string[];

	beforeEach(() => {
		cwd = tmpDir();
		agentDir = tmpDir();
		lines = [];
		regLifecycle.mockClear();
		regActivity.mockClear();
		regUpdates.mockClear();
		regStatusLine.mockClear();
		runtimeEvents.length = 0;
	});

	it("missing config ⇒ nothing registered, nothing written, one diagnostic", () => {
		const wiring = createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l));
		expect(wiring).toBeUndefined();
		expect(regLifecycle).not.toHaveBeenCalled();
		expect(regUpdates).not.toHaveBeenCalled();
		expect(regActivity).not.toHaveBeenCalled();
		expect(regStatusLine).not.toHaveBeenCalled();
		expect(runtimeEvents).toHaveLength(0);
		expect(lines.join("\n")).toContain("bridge disabled");
		// Zero files written anywhere the bridge owns.
		expect(existsSync(bindingsFileFor(agentDir))).toBe(false);
		expect(readdirSync(agentDir)).toHaveLength(0);
		expect(readdirSync(cwd)).toHaveLength(0);
	});

	it("enabled:false ⇒ inert (disabled == absent, invariant I2)", () => {
		const rpiv = path.join(cwd, ".rpiv");
		mkdirSync(rpiv, { recursive: true });
		writeFileSync(path.join(rpiv, "telegram-bridge.json"), JSON.stringify({ enabled: false }));
		const wiring = createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l));
		expect(wiring).toBeUndefined();
		expect(regLifecycle).not.toHaveBeenCalled();
		expect(regUpdates).not.toHaveBeenCalled();
		expect(existsSync(bindingsFileFor(agentDir))).toBe(false);
		expect(lines.join("\n")).toContain("inert");
	});

	it("unparseable config ⇒ disabled + one logged diagnostic, never fatal (I4)", () => {
		const rpiv = path.join(cwd, ".rpiv");
		mkdirSync(rpiv, { recursive: true });
		writeFileSync(path.join(rpiv, "telegram-bridge.json"), "{ not json !!");
		const wiring = createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l));
		expect(wiring).toBeUndefined();
		expect(lines.join("\n")).toContain("not valid JSON");
		expect(regLifecycle).not.toHaveBeenCalled();
	});

	it("enabled ⇒ registers lifecycle + updates + activity + status row, flushes persistence on dispose", () => {
		const rpiv = path.join(cwd, ".rpiv");
		mkdirSync(rpiv, { recursive: true });
		writeFileSync(
			path.join(rpiv, "telegram-bridge.json"),
			JSON.stringify({ enabled: true, spawn: { enabled: false, maxConcurrent: 3 }, logLevel: "info" }),
		);
		const wiring = createBridgeSession(cwd, agentDir, HOST, (l) => lines.push(l));
		expect(wiring).toBeDefined();
		expect(regLifecycle).toHaveBeenCalledTimes(1);
		expect(regUpdates).toHaveBeenCalledTimes(1);
		expect(regActivity).toHaveBeenCalledTimes(1);
		expect(regStatusLine).toHaveBeenCalledTimes(1);
		expect(runtimeEvents).toContain("bridge-started");
		expect(runtimeEvents).toContain("bridge-ready");
		// Dispose flushes registry persistence (T014).
		wiring!.dispose();
		expect(existsSync(bindingsFileFor(agentDir))).toBe(true);
		const persisted = JSON.parse(readFileSync(bindingsFileFor(agentDir), "utf8"));
		expect(persisted.version).toBe(1);
		expect(Array.isArray(persisted.bindings)).toBe(true);
	});
});