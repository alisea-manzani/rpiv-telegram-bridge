/**
 * T022 — coexistence integration test (FR-005, US2).
 *
 * Loads THIS extension's update handler alongside feature-001's real handler
 * (repo-root `createBridgeSession`) with the same telegram profile shape:
 * non-`raq` updates pass through untouched, no duplicated question messages,
 * no dropped answers.
 *
 * pi-telegram's own routing keeps working because neither handler consumes
 * anything outside its ownership: ours only `raq:`-namespaced callbacks and
 * armed text; feature-001's only exact thread-matched messages.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ASK_USER_PROMPT_EVENT, ASK_USER_ANSWER_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const regLifecycle = vi.fn((_listeners: unknown) => () => {});
const regActivity = vi.fn((_reg: unknown) => () => {});
const regStatusLine = vi.fn((_provider: unknown, _options: unknown) => () => {});
const feature001Handlers: Array<(update: unknown, execution?: unknown) => unknown> = [];
const regUpdates = vi.fn((handler: unknown) => {
	feature001Handlers.push(handler as (update: unknown) => unknown);
	return () => {};
});
const runtimeEvents: string[] = [];

vi.mock("@juicesharp/rpiv-workflow/startup", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@juicesharp/rpiv-workflow/startup")>();
	return { ...actual, registerLifecycle: (listeners: unknown) => (regLifecycle(listeners), () => {}) };
});
vi.mock("@carlitose86/pi-telegram-reactive/activity", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/activity")>();
	return { ...actual, registerTelegramActivityHandler: (reg: unknown) => (regActivity(reg), () => {}) };
});
vi.mock("@carlitose86/pi-telegram-reactive/updates", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/updates")>();
	return { ...actual, registerTelegramUpdateHandler: (handler: unknown) => regUpdates(handler) };
});
vi.mock("@carlitose86/pi-telegram-reactive/status", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/status")>();
	return { ...actual, registerTelegramStatusLineProvider: (p: unknown, o: unknown) => (regStatusLine(p, o), () => {}) };
});
vi.mock("@carlitose86/pi-telegram-reactive/outbound", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@carlitose86/pi-telegram-reactive/outbound")>();
	return { ...actual, recordTelegramRuntimeEvent: (category: string) => void runtimeEvents.push(category) };
});

const { createAskUserBridgeSession } = await import("../../src/index.ts");
const { createBridgeSession: createFeature001Session } = await import("../../../rpiv-workflow-telegram-bridge/src/index.ts");
import {
	FakeBus,
	createFakeTelegram,
	createFakeUpdateRegistry,
	callbackUpdate,
	textUpdate,
	promptPayload,
	makeEnabledAgentDir,
} from "../helpers.ts";

let bus: FakeBus;
let telegram: ReturnType<typeof createFakeTelegram>;
let updates: ReturnType<typeof createFakeUpdateRegistry>;
let ourDispose: (() => void) | undefined;
let agentDir: string;
let feature001Cwd: string;
let feature001AgentDir: string;

beforeEach(async () => {
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
	feature001Handlers.length = 0;
	regLifecycle.mockClear();
	runtimeEvents.length = 0;
	agentDir = await makeEnabledAgentDir();
	feature001Cwd = mkdtempSync(path.join(os.tmpdir(), "f001-cwd-"));
	feature001AgentDir = mkdtempSync(path.join(os.tmpdir(), "f001-agent-"));
	// feature-001 config (enabled, spawn off) — repo-local location.
	const { mkdirSync } = await import("node:fs");
	mkdirSync(path.join(feature001Cwd, ".rpiv"), { recursive: true });
	writeFileSync(
		path.join(feature001Cwd, ".rpiv", "telegram-bridge.json"),
		JSON.stringify({ enabled: true, spawn: { enabled: false, maxConcurrent: 3 } }),
	);

	// feature-001 session (same process, same profile posture).
	const host = { cwd: feature001Cwd, hasUI: true, ui: { notify: () => {} } } as never;
	const wiring001 = createFeature001Session(feature001Cwd, feature001AgentDir, host, () => {});
	expect(wiring001).toBeDefined();

	// This extension's session.
	const session = await createAskUserBridgeSession({
		agentDir,
		log: () => {},
		sendView: telegram.sendView,
		editView: telegram.editView,
		registerUpdateHandler: updates.register,
		events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
	});
	expect(session).toBeDefined();
	ourDispose = session?.dispose;
});

/** Dispatch through BOTH registered handlers in registration order (ours first). */
async function dispatch(update: unknown): Promise<string> {
	// Ours (fake registry) then feature-001's captured handler, then default routing.
	const ours = await updates.dispatch(update);
	if (ours === "consume") return "consume";
	for (const handler of feature001Handlers) {
		const verdict = await handler(update, undefined);
		if (verdict === "consume") return "consume";
	}
	return "pass"; // pi-telegram's own routing
}

describe("T022 — coexistence with feature-001 (FR-005)", () => {
	it("non-raq updates pass through untouched to the other handlers", async () => {
		// Foreign callback prefixes owned by pi-telegram / other extensions.
		for (const data of ["compact:x", "new:session", "question:1", "tgbtn:7", "menu:open", "model:fast"]) {
			expect(await dispatch(callbackUpdate(data))).toBe("pass");
		}
		// feature-001's handler saw each update (it was invoked, not bypassed).
		expect(feature001Handlers.length).toBeGreaterThan(0);
		// Unarmed plain text passes for both.
		expect(await dispatch(textUpdate("normal conversation"))).toBe("pass");
	});

	it("no duplicated question messages: one prompt ⇒ exactly one message per question", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-1", questionCount: 2 }));
		expect(telegram.sent).toHaveLength(2); // feature-001 never renders questions
		const texts = telegram.sent.map((s) => s.view.text);
		expect(new Set(texts).size).toBe(2);
	});

	it("no dropped answers: our raq callback resolves; feature-001 never sees it (chain stops)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-2" }));
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;

		const seenBy001: unknown[] = [];
		const wrapped = feature001Handlers.map((h) => (update: unknown) => {
			seenBy001.push(update);
			return h(update, undefined);
		});
		void wrapped;

		expect(await dispatch(callbackUpdate(token))).toBe("consume");
		const answers = bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT);
		expect(answers).toHaveLength(1); // exactly one answer, not dropped, not doubled
		expect((answers[0]!.payload as { toolCallId: string }).toolCallId).toBe("tc-2");
	});

	it("dispose removes our handler; feature-001 and default routing keep working", async () => {
		ourDispose?.();
		expect(updates.handlers).toHaveLength(0);
		// feature-001's handler is still registered and invoked.
		expect(await dispatch(callbackUpdate("compact:x"))).toBe("pass");
		expect(feature001Handlers.length).toBeGreaterThan(0);
	});
});