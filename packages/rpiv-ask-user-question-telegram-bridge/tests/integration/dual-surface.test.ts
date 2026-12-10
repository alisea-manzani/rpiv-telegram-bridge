/**
 * T023 — US3 dual-surface race integration test.
 *
 * Single resolution across surfaces (FR-007/FR-008, SC-004): TUI answer
 * (`blocked { active: false }` preceded by `answer-result { ok: true }`, per
 * the T024 discriminator) ⇒ Telegram message edited to resolution note,
 * buttons removed; TUI dismissal (`blocked { active: false }` without a prior
 * ok:true verdict) ⇒ record abandoned, message edited accordingly; Telegram
 * answer ⇒ record resolved, second local resolution attempt refused
 * (question-event-contract I2); rapid double-tap ⇒ one answer (duplicate
 * `update_id` idempotence + first-wins).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
	ASK_USER_PROMPT_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_ANSWER_EVENT,
	ASK_USER_ANSWER_RESULT_EVENT,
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
let wiring: AskUserBridgeWiring;
let agentDir: string;

beforeEach(async () => {
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
	agentDir = await makeEnabledAgentDir();
	const session = await createAskUserBridgeSession({
		agentDir,
		log: () => {},
		sendView: telegram.sendView,
		editView: telegram.editView,
		registerUpdateHandler: updates.register,
		events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
	});
	if (session === undefined) throw new Error("session wiring failed");
	wiring = session;
});

function firstToken(): string {
	return (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
		.inline_keyboard.flat()[0]!
		.callback_data;
}

function answerEmissions(): Array<Record<string, unknown>> {
	return bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT).map((e) => e.payload as Record<string, unknown>);
}

describe("T023/T024/T025 — dual-surface single resolution (quickstart S3)", () => {
	it("TUI answer (ok:true verdict then blocked{active:false}) ⇒ resolved edit, buttons removed", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-tui" }));
		// TUI answers: upstream emits the verdict, then the wait ends.
		await bus.emit(ASK_USER_ANSWER_RESULT_EVENT, { ok: true, toolCallId: "tc-tui" });
		await bus.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-tui" });

		const record = wiring.registry.get("tc-tui");
		expect(record?.questionsState[0]?.state).toBe("resolved");
		// T034: the TUI resolution stamps via 'tui' + the arrival time.
		expect(record?.questionsState[0]?.answeredVia).toBe("tui");
		expect(typeof record?.questionsState[0]?.answeredAt).toBe("number");
		// Resolution edit landed with no keyboard (buttons removed).
		const resolutionEdits = telegram.edited.filter((e) => e.view.text.includes("answered"));
		expect(resolutionEdits.length).toBeGreaterThan(0);
		for (const edit of resolutionEdits) {
			expect(edit.view.replyMarkup).toBeUndefined();
		}
		// The TUI path was never intercepted: no answer emitted by the bridge.
		expect(answerEmissions()).toHaveLength(0);
	});

	it("TUI dismissal (blocked{active:false} without prior ok:true) ⇒ abandoned edit", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-esc" }));
		await bus.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-esc" });

		const record = wiring.registry.get("tc-esc");
		expect(record?.questionsState[0]?.state).toBe("abandoned");
		const edits = telegram.edited.map((e) => e.view.text);
		expect(edits.join("\n")).toMatch(/ended|abandoned|without an answer/);
		expect(answerEmissions()).toHaveLength(0);
	});

	it("Telegram answer ⇒ resolved on ok verdict; second local resolution attempt refused (I2)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-tg" }));
		const token = firstToken();

		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(1);
		await bus.emit(ASK_USER_ANSWER_RESULT_EVENT, { ok: true, toolCallId: "tc-tg" });
		expect(wiring.registry.get("tc-tg")?.questionsState[0]?.state).toBe("resolved");

		// A later local resolution attempt (tap or typed text) is refused, not re-emitted.
		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(1);
		const lastSent = telegram.sent.at(-1)?.view.text ?? "";
		expect(lastSent).toContain("already answered");
	});

	it("rapid double-tap ⇒ exactly one answer (duplicate update_id + first-wins)", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-dbl" }));
		const token = firstToken();
		const update = callbackUpdate(token, 555001); // fixed update_id

		const first = await updates.dispatch(update);
		const second = await updates.dispatch(update); // same update_id again
		expect(first).toBe("consume");
		expect(second).toBe("pass"); // idempotent pass

		expect(answerEmissions()).toHaveLength(1);

		// Even a DIFFERENT update_id for the same answered question is refused
		// by the record state machine (first-wins, FR-008 server-side).
		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(1);
	});

	it("stale tap after TUI resolution is refused with a notice", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-stale" }));
		const token = firstToken();
		await bus.emit(ASK_USER_ANSWER_RESULT_EVENT, { ok: true, toolCallId: "tc-stale" });
		await bus.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-stale" });

		expect(await updates.dispatch(callbackUpdate(token))).toBe("consume");
		expect(answerEmissions()).toHaveLength(0);
		expect(telegram.sent.at(-1)?.view.text).toContain("already answered");
	});

	it("not_found verdict ⇒ abandoned (drift) + 'question ended' edit, no silent retry", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-drift" }));
		await bus.emit(ASK_USER_ANSWER_RESULT_EVENT, { ok: false, code: "not_found", toolCallId: "tc-drift" });

		const record = wiring.registry.get("tc-drift");
		expect(record?.questionsState[0]?.state).toBe("abandoned");
		expect(telegram.edited.map((e) => e.view.text).join("\n")).toContain("question ended");

		// A tap after the drift is stale-refused; nothing is re-emitted.
		const token = firstToken();
		await updates.dispatch(callbackUpdate(token));
		expect(answerEmissions()).toHaveLength(0);
	});

	it("armed text then TUI dismissal: typed text after abandonment is not captured", async () => {
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-armed" }));
		const buttons = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat();
		const textButton = buttons.find((b) => b.callback_data.endsWith(":text"))!;
		await updates.dispatch(callbackUpdate(textButton.callback_data));
		// TUI dismisses while armed.
		await bus.emit(ASK_USER_BLOCKED_EVENT, { active: false, toolCallId: "tc-armed" });

		expect(await updates.dispatch(textUpdate("too late"))).toBe("pass"); // not armed anymore
		expect(answerEmissions()).toHaveLength(0);
	});
});