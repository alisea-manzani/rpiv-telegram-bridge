/**
 * T013 — US1 standalone round trip (integration): fake upstreams for
 * `pi.events` (rpiv:ask-user:prompt / answer / answer-result) and
 * telegram-reactive (sendTelegramView, registerTelegramUpdateHandler).
 * Asserts: 1 message per question with per-option buttons + type-something;
 * single-select tap → exactly-one `rpiv:ask-user:answer` emit; typed text
 * round-trips verbatim (contracts/question-event-contract.md; spec US1).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
	ASK_USER_ANSWER_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_PROMPT_EVENT,
} from "@juicesharp/rpiv-ask-user-question/events";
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
let lines: string[];
let wiring: AskUserBridgeWiring | undefined;
let agentDir: string;

beforeEach(async () => {
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
	lines = [];
	agentDir = await makeEnabledAgentDir();
	wiring = await createAskUserBridgeSession({
		agentDir,
		log: (line) => lines.push(line),
		sendView: telegram.sendView,
		editView: telegram.editView,
		registerUpdateHandler: updates.register,
		events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
	});
});

function answerEmissions(): Array<Record<string, unknown>> {
	return bus.emissions
		.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)
		.map((e) => e.payload as Record<string, unknown>);
}

describe("T013 — US1 standalone round trip (quickstart S1)", () => {
	it("prompt delivers exactly one message per question with per-option buttons + type-something", async () => {
		expect(wiring).toBeDefined();
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-1", questionCount: 2, optionCount: 3 }));

		expect(telegram.sent).toHaveLength(2); // 1 message per question
		for (const { view, options } of telegram.sent) {
			expect(options.scope).toEqual({ kind: "instance" });
			const markup = view.replyMarkup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
			expect(markup).toBeDefined();
			const buttons = markup.inline_keyboard.flat();
			expect(buttons).toHaveLength(4); // 3 options + type-something (single-select: no Submit)
			expect(buttons[buttons.length - 1]!.text).toContain("Type something");
			for (const button of buttons) {
				expect(button.callback_data).toMatch(/^raq:[0-9a-f]{8}:\d+:(opt:\d+|send|text)$/);
				expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
			}
			expect(view.text).toContain("Question");
		}
		// Multi-select adds the Submit button (contract).
		const multiDir = await makeEnabledAgentDir();
		const multiWiring = await createAskUserBridgeSession({
			agentDir: multiDir,
			log: () => {},
			sendView: telegram.sendView,
			editView: telegram.editView,
			registerUpdateHandler: updates.register,
			events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
		});
		expect(multiWiring).toBeDefined();
		telegram.sent.length = 0;
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-multi", multiSelect: true }));
		const multiButtons = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard.flat();
		expect(multiButtons.some((b) => b.text.includes("Submit"))).toBe(true);
	});

	it("single-select tap emits exactly one rpiv:ask-user:answer with exactly that option", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-2", optionCount: 3 }));
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[1]!
			.callback_data; // option B (index 1)

		const verdict = await updates.dispatch(callbackUpdate(token));
		expect(verdict).toBe("consume");

		const answers = answerEmissions();
		expect(answers).toHaveLength(1); // exactly-one emit
		expect(answers[0]).toEqual({ toolCallId: "tc-2", answers: [{ questionIndex: 0, optionIndexes: [1] }] });

		// T034: the tap stamps via + the bridge arrival time (epoch ms).
		const q = wiring!.registry.get("tc-2")!.questionsState[0]!;
		expect(q.answeredVia).toBe("telegram_button");
		expect(typeof q.answeredAt).toBe("number");
		expect(q.answeredAt!).toBeGreaterThanOrEqual(wiring!.registry.get("tc-2")!.receivedAt);
	});

	it("multi-question questionnaire emits only when EVERY question is answered (all-or-nothing)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-3", questionCount: 2 }));
		expect(telegram.sent).toHaveLength(2);
		const token0 = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;
		const token1 = (telegram.sent[1]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;

		await updates.dispatch(callbackUpdate(token0));
		expect(answerEmissions()).toHaveLength(0); // incomplete — no emit yet
		await updates.dispatch(callbackUpdate(token1));
		const answers = answerEmissions();
		expect(answers).toHaveLength(1);
		expect((answers[0]!.answers as unknown[])).toHaveLength(2);
	});

	it("multi-select accumulates until Submit, then emits one entry with all selections", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-4", multiSelect: true, optionCount: 3 }));
		const buttons = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat();
		const opt0 = buttons.find((b) => b.callback_data.endsWith(":opt:0"))!;
		const opt2 = buttons.find((b) => b.callback_data.endsWith(":opt:2"))!;
		const send = buttons.find((b) => b.callback_data.endsWith(":send"))!;

		await updates.dispatch(callbackUpdate(opt0.callback_data));
		expect(answerEmissions()).toHaveLength(0); // accumulation, not resolution
		await updates.dispatch(callbackUpdate(opt2.callback_data));
		expect(answerEmissions()).toHaveLength(0);
		await updates.dispatch(callbackUpdate(send.callback_data));
		const answers = answerEmissions();
		expect(answers).toHaveLength(1);
		expect(answers[0]!.answers).toEqual([{ questionIndex: 0, optionIndexes: [0, 2] }]);
	});

	it("typed text round-trips verbatim (multi-line + emoji preserved, FR-002)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-5" }));
		const buttons = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat();
		const textButton = buttons.find((b) => b.callback_data.endsWith(":text"))!;

		await updates.dispatch(callbackUpdate(textButton.callback_data)); // arm
		const answer = "line one 🎉\nline two — verbatim  trailing ";
		await updates.dispatch(textUpdate(answer));

		const answers = answerEmissions();
		expect(answers).toHaveLength(1);
		expect(answers[0]!.answers).toEqual([{ questionIndex: 0, text: answer }]); // verbatim — never trimmed

		// T034: the typed answer stamps via + the bridge arrival time.
		const q = wiring!.registry.get("tc-5")!.questionsState[0]!;
		expect(q.answeredVia).toBe("telegram_text");
		expect(typeof q.answeredAt).toBe("number");
		expect(q.answeredAt!).toBeGreaterThanOrEqual(wiring!.registry.get("tc-5")!.receivedAt);
	});

	it("prompt without toolCallId is logged and ignored (an answer could never name it)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({}));
		expect(telegram.sent).toHaveLength(0);
		expect(lines.join("\n")).toContain("prompt without toolCallId ignored");
	});

	it("delivery failure: one re-delivery attempt max, then TUI-answerable (FR-009)", async () => {
		telegram.failSends = 2; // first attempt fails, re-delivery also fails
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-6" }));
		// No question message landed (the only send that survives is the
		// best-effort fault notice — it carries no keyboard).
		expect(telegram.sent.filter((s) => s.view.replyMarkup !== undefined)).toHaveLength(0);
		expect(lines.join("\n")).toContain("delivery refused");
		const record = wiring!.registry.get("tc-6");
		expect(record?.deliveryState).toBe("delivery_failed");
		expect(record?.deliveryAttempts).toBe(2); // exactly one re-delivery, no storm
		// The verdict path stays unbroken: TUI dismissal is reflected, not thrown.
		await bus.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-6" });
		expect(lines.join("\n")).toContain("abandoned");
	});

	it("answer-result ok:true resolves and disarms; second local resolution is refused (I2)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-7" }));
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;
		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(1);

		// TUI-style verdict arrives (or a duplicate tap): record resolved.
		await bus.emit("rpiv:ask-user:answer-result", { ok: true, toolCallId: "tc-7" });
		const record = wiring!.registry.get("tc-7");
		expect(record?.questionsState[0]?.state).toBe("resolved");

		// A later tap on the same question is stale-refused, never re-emitted.
		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(1);
		expect(telegram.sent.at(-1)?.view.text).toContain("already answered");
	});
});