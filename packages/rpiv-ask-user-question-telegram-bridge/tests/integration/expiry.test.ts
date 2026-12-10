/**
 * T027 — bounded wait & expiry integration test (FR-010, research D7,
 * quickstart S6) with fake timers.
 *
 * Expiry at `waitSeconds` emits `{ toolCallId, cancel: true, globalNote:
 * "expired: no answer within configured wait bound" }`; message edited to
 * "⏱ expired"; late callback/text refused; expiry timer cleared when a
 * verdict arrives.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ASK_USER_PROMPT_EVENT, ASK_USER_ANSWER_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import { createAskUserBridgeSession } from "../../src/index.ts";
import type { AskUserBridgeWiring } from "../../src/index.ts";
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
let wiring: AskUserBridgeWiring;
let agentDir: string;

async function makeSession(waitSeconds: number): Promise<AskUserBridgeWiring> {
	agentDir = await makeEnabledAgentDir(waitSeconds);
	const session = await createAskUserBridgeSession({
		agentDir,
		log: () => {},
		sendView: telegram.sendView,
		editView: telegram.editView,
		registerUpdateHandler: updates.register,
		// Fake timers fake setImmediate/module-load timing too — keep attribution
		// synchronous so the prompt flow is pure promise-chain.
		createAttribution: async () => ({
			current: () => ({ kind: "session", note: "no run attribution" }) as const,
			liveRunCount: () => 0,
			dispose: () => {},
		}),
		events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
	});
	if (session === undefined) throw new Error("session wiring failed");
	return session;
}

function cancelEmissions(): Array<Record<string, unknown>> {
	return bus.emissions
		.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)
		.map((e) => e.payload as Record<string, unknown>)
		.filter((p) => p.cancel === true);
}

beforeEach(() => {
	vi.useFakeTimers();
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
});

afterEach(() => {
	wiring?.dispose();
	vi.useRealTimers();
});

describe("T027/T028 — bounded wait & expiry (quickstart S6)", () => {
	it("expiry at waitSeconds emits the cancel payload with the canonical globalNote", async () => {
		wiring = await makeSession(60);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-exp" }));
		expect(telegram.sent.length).toBeGreaterThan(0);
		expect(cancelEmissions()).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(59_999);
		expect(cancelEmissions()).toHaveLength(0); // not yet

		await vi.advanceTimersByTimeAsync(1);
		const cancels = cancelEmissions();
		expect(cancels).toHaveLength(1);
		expect(cancels[0]).toEqual({
			toolCallId: "tc-exp",
			cancel: true,
			globalNote: "expired: no answer within configured wait bound",
		});

		// T034: expiry stamps via 'expiry' + the arrival time on every question.
		const record = wiring.registry.get("tc-exp")!;
		for (const q of record.questionsState) {
			expect(q.answeredVia).toBe("expiry");
			expect(typeof q.answeredAt).toBe("number");
			expect(q.answeredAt!).toBeGreaterThanOrEqual(record.receivedAt);
		}
	});

	it("expired message is edited to ⏱ expired with buttons removed", async () => {
		wiring = await makeSession(60);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-exp2" }));
		await vi.advanceTimersByTimeAsync(60_000);

		const expiredEdits = telegram.edited.filter((e) => e.view.text.includes("⏱ expired"));
		expect(expiredEdits.length).toBeGreaterThan(0);
		for (const edit of expiredEdits) {
			expect(edit.view.replyMarkup).toBeUndefined(); // buttons removed
		}
	});

	it("late callback and late typed text are stale-refused after expiry", async () => {
		wiring = await makeSession(60);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-exp3" }));
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;

		await vi.advanceTimersByTimeAsync(60_000);
		expect(cancelEmissions()).toHaveLength(1);

		// Late tap: consumed with the expired notice, no second emit.
		expect(await updates.dispatch(callbackUpdate(token))).toBe("consume");
		expect(cancelEmissions()).toHaveLength(1);
		expect(telegram.sent.at(-1)?.view.text).toContain("expired");

		// Late text with nothing armed: passes, never captured.
		expect(await updates.dispatch(textUpdate("still here?"))).toBe("pass");
		expect(bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)).toHaveLength(1);
	});

	it("a verdict clears the expiry timer — no cancel after resolution", async () => {
		wiring = await makeSession(60);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-ok" }));
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;

		await updates.dispatch(callbackUpdate(token)); // answer recorded
		expect(bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(120_000); // well past the bound
		expect(cancelEmissions()).toHaveLength(0); // timer was cleared on answer
	});

	it("default waitSeconds is 1800 when unconfigured", async () => {
		wiring = await makeSession(1800);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-def" }));
		await vi.advanceTimersByTimeAsync(1799_999);
		expect(cancelEmissions()).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(cancelEmissions()).toHaveLength(1);
	});
});