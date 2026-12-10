/**
 * Bug when-press-button-via-telegram-answer — multi-instance routing tests.
 *
 * RPIV workflow stages run as child Pi sessions INSIDE the launcher process;
 * each wires its own bridge instance into pi-telegram's process-global update
 * handler registry (first `consume` wins). These tests pin:
 *
 *  1. A non-owner instance (registered FIRST, like the launcher) PASSES a
 *     callback carrying another instance's token — no consume, no notice —
 *     so the owning instance later in the chain records the answer.
 *  2. `blocked{active:true}` emitted immediately after the prompt event finds
 *     the registry record already created (no "prompt event missed" noise),
 *     even while the attribution tracker import is still pending.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
	ASK_USER_PROMPT_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_ANSWER_EVENT,
} from "@juicesharp/rpiv-ask-user-question/events";
import { createAskUserBridgeSession } from "../../src/index.ts";
import type { AskUserBridgeWiring } from "../../src/index.ts";
import type { AttributionTracker } from "../../src/attribution.ts";
import {
	FakeBus,
	createFakeTelegram,
	createFakeUpdateRegistry,
	callbackUpdate,
	promptPayload,
	makeEnabledAgentDir,
} from "../helpers.ts";

const SESSION_ATTRIBUTION = { kind: "session", note: "no run attribution" } as const;
const FAKE_TRACKER: AttributionTracker = {
	current: () => SESSION_ATTRIBUTION,
	liveRunCount: () => 0,
	dispose: () => {},
};

let bus: FakeBus;
let telegram: ReturnType<typeof createFakeTelegram>;
let updates: ReturnType<typeof createFakeUpdateRegistry>;
let lines: string[];
let agentDir: string;

beforeEach(async () => {
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
	lines = [];
	agentDir = await makeEnabledAgentDir();
});

async function makeWiring(overrides: {
	bus?: FakeBus;
	telegram?: ReturnType<typeof createFakeTelegram>;
	createAttribution?: () => Promise<AttributionTracker>;
} = {}): Promise<AskUserBridgeWiring | undefined> {
	const targetBus = overrides.bus ?? bus;
	const targetTelegram = overrides.telegram ?? telegram;
	return createAskUserBridgeSession({
		agentDir,
		log: (line) => lines.push(line),
		sendView: targetTelegram.sendView,
		editView: targetTelegram.editView,
		registerUpdateHandler: updates.register,
		events: { on: (c, h) => targetBus.on(c, h), emit: (c, p) => targetBus.emit(c, p) },
		createAttribution: overrides.createAttribution ?? (async () => FAKE_TRACKER),
	});
}

function firstCallbackData(sent: Array<{ view: { replyMarkup?: unknown } }>): string {
	const markup = sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
	return markup.inline_keyboard.flat()[0]!.callback_data;
}

describe("multi-instance routing (launcher + workflow-child bridge instances)", () => {
	it("non-owner instance passes another instance's token; the owner consumes and records the answer", async () => {
		// Instance L = launcher session (registered FIRST, empty registry).
		const busL = new FakeBus();
		const telegramL = createFakeTelegram();
		const wiringL = await makeWiring({ bus: busL, telegram: telegramL });
		// Instance C = workflow child (registered SECOND, receives the prompt).
		const busC = new FakeBus();
		const telegramC = createFakeTelegram();
		const wiringC = await makeWiring({ bus: busC, telegram: telegramC });

		// The child's question is delivered only on the child's bus/telegram.
		await busC.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-child", optionCount: 3 }));
		expect(wiringL).toBeDefined();
		expect(wiringC).toBeDefined();
		expect(telegramL.sent).toHaveLength(0);
		expect(telegramC.sent).toHaveLength(1);
		const tokenData = firstCallbackData(telegramC.sent);
		const token = tokenData.split(":")[1]!;

		// The user taps. Dispatch runs through the SHARED registry: L's handler
		// first (non-owner), then C's (owner).
		const verdict = await updates.dispatch(callbackUpdate(tokenData));
		expect(verdict).toBe("consume"); // the OWNER consumes
		expect(telegramL.sent).toHaveLength(0); // non-owner sent NO clarification notice
		expect(telegramC.sent).toHaveLength(1); // owner sent nothing extra either
		expect(wiringL!.registry.lookupToken(token)).toBeUndefined(); // L never claimed it

		// The owner recorded the answer and emitted it upstream exactly once.
		const record = wiringC!.registry.get("tc-child")!;
		expect(record.questionsState[0]!.answer).toEqual({ questionIndex: 0, optionIndexes: [0] });
		expect(record.questionsState[0]!.answeredVia).toBe("telegram_button");
		expect(busC.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)).toHaveLength(1);
		expect(busL.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)).toHaveLength(0);
		// TUI log: L passed the unowned token (no "consume unknown-token" line).
		expect(lines.join("\n")).toContain("pass unowned-token raq callback");
		expect(lines.join("\n")).not.toContain("consume unknown-token raq callback");
	});

	it("blocked{active:true} right after the prompt finds the record even while attribution is pending (no 'prompt event missed')", async () => {
		// Tracker import stays pending — the OLD wiring awaited it BEFORE
		// registry.create, so the blocked event landed on an empty registry.
		let releaseTracker!: (tracker: AttributionTracker) => void;
		const trackerPromise = new Promise<AttributionTracker>((resolve) => {
			releaseTracker = resolve;
		});
		const wiringP = makeWiring({ createAttribution: () => trackerPromise });

		// Emit prompt, then blocked WITHOUT awaiting the prompt handler — the
		// upstream tool emits both back-to-back (ask-user-question.ts).
		const promptP = bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-race" }));
		const blockedP = bus.emit(ASK_USER_BLOCKED_EVENT, { toolCallId: "tc-race", active: true });
		releaseTracker(FAKE_TRACKER);
		await Promise.all([promptP, blockedP, wiringP]);

		expect(lines.join("\n")).not.toContain("prompt event missed");
		expect(lines.join("\n")).toContain("blocked{active} corroborates toolCall=tc-race");
		// Delivery still happened exactly once after attribution stamped.
		expect(telegram.sent).toHaveLength(1);
		expect((await wiringP)!.registry.get("tc-race")!.attribution).toEqual(SESSION_ATTRIBUTION);
	});

	it("truly unowned token (no instance owns it) still passes — falls through to pi-telegram's default routing", async () => {
		const wiring = await makeWiring();
		expect(wiring).toBeDefined();
		const verdict = await updates.dispatch(callbackUpdate("raq:deadbeef:0:opt:0"));
		expect(verdict).toBe("pass"); // registry exhausted ⇒ pi-telegram default handles it
		expect(telegram.sent).toHaveLength(0); // no bridge notice
		expect(bus.emissions).toHaveLength(0); // nothing fabricated
	});
});