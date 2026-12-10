/**
 * T019 — US2 attribution + isolation integration tests.
 *
 * Fake rpiv-workflow lifecycle: exactly one live run ⇒ `[rpiv | <workflow> |
 * run <runId8>]` header; otherwise explicit "no run attribution" note (never
 * a guessed run, research D6); two concurrent questionnaires in one chat ⇒
 * answering one never touches the other (FR-011, telegram-presentation I2);
 * rpiv-workflow absent ⇒ attribution degrades to session scope, everything
 * else unaffected (FR-004).
 */

import { describe, it, expect, beforeEach } from "vitest";
import { ASK_USER_PROMPT_EVENT, ASK_USER_ANSWER_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import { createAskUserBridgeSession } from "../../src/index.ts";
import type { AskUserBridgeWiring } from "../../src/index.ts";
import { createAttributionTracker, NO_RUN_ATTRIBUTION_NOTE } from "../../src/attribution.ts";
import type { AttributionTracker } from "../../src/attribution.ts";
import {
	FakeBus,
	createFakeTelegram,
	createFakeUpdateRegistry,
	callbackUpdate,
	promptPayload,
	makeEnabledAgentDir,
} from "../helpers.ts";

/** Fake tracker whose live-run set the test drives (stands in for the lifecycle). */
function makeFakeTracker(): AttributionTracker & { setRuns(runs: Array<{ runId: string; workflow: string }>): void } {
	let runs: Array<{ runId: string; workflow: string }> = [];
	return {
		setRuns(next) {
			runs = next;
		},
		current() {
			if (runs.length === 1) {
				const [run] = runs;
				return { kind: "run", runId: run!.runId, workflow: run!.workflow };
			}
			return { kind: "session", note: NO_RUN_ATTRIBUTION_NOTE };
		},
		liveRunCount: () => runs.length,
		dispose: () => {
			runs = [];
		},
	};
}

let bus: FakeBus;
let telegram: ReturnType<typeof createFakeTelegram>;
let updates: ReturnType<typeof createFakeUpdateRegistry>;
let lines: string[];
let tracker: ReturnType<typeof makeFakeTracker>;
let wiring: AskUserBridgeWiring;
let agentDir: string;

async function makeSession(): Promise<AskUserBridgeWiring> {
	const session = await createAskUserBridgeSession({
		agentDir,
		log: (line) => lines.push(line),
		sendView: telegram.sendView,
		editView: telegram.editView,
		registerUpdateHandler: updates.register,
		createAttribution: async () => tracker,
		events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
	});
	if (session === undefined) throw new Error("session wiring failed");
	return session;
}

beforeEach(async () => {
	bus = new FakeBus();
	telegram = createFakeTelegram();
	updates = createFakeUpdateRegistry();
	lines = [];
	tracker = makeFakeTracker();
	agentDir = await makeEnabledAgentDir();
	wiring = await makeSession();
});

function sentTexts(): string[] {
	return telegram.sent.map((s) => s.view.text);
}

describe("T019/T020 — attribution + isolation (US2, quickstart S2)", () => {
	it("exactly one live run ⇒ run-attributed header [rpiv | workflow | run runId8]", async () => {
		tracker.setRuns([{ runId: "run-abcdef1234567890", workflow: "implement" }]);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-1" }));
		expect(sentTexts().join("\n")).toContain("[rpiv | implement | run run-abcd]");
	});

	it("zero live runs ⇒ explicit 'no run attribution' note, never a guessed run", async () => {
		tracker.setRuns([]);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-1" }));
		expect(sentTexts().join("\n")).toContain("no run attribution");
	});

	it("multiple live runs ⇒ no guessed run — session scope with the note", async () => {
		tracker.setRuns([
			{ runId: "run-a", workflow: "design" },
			{ runId: "run-b", workflow: "implement" },
		]);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-1" }));
		const text = sentTexts().join("\n");
		expect(text).toContain("no run attribution");
		expect(text).not.toContain("run-a");
		expect(text).not.toContain("run-b");
	});

	it("two concurrent questionnaires in one chat: answering one never touches the other (FR-011)", async () => {
		tracker.setRuns([{ runId: "run-xyz", workflow: "w" }]);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-A" }));
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-B" }));
		expect(telegram.sent).toHaveLength(2);

		// Answer tc-A only; its token names exactly one question of tc-A.
		const tokenA = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;
		const tokenB = (telegram.sent[1]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;

		await updates.dispatch(callbackUpdate(tokenA));
		const emissions = bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT);
		expect(emissions).toHaveLength(1);
		expect((emissions[0]!.payload as { toolCallId: string }).toolCallId).toBe("tc-A");

		// tc-B is untouched: still pending, no state change, still deliverable.
		const recordB = wiring.registry.get("tc-B");
		expect(recordB?.questionsState[0]?.state).toBe("pending");
		expect(recordB?.questionsState[0]?.answer).toBeUndefined();
		expect(tokenB).not.toBe(tokenA);

		// And answering B afterwards works independently.
		await updates.dispatch(callbackUpdate(tokenB));
		const emissions2 = bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT);
		expect(emissions2).toHaveLength(2);
		expect((emissions2[1]!.payload as { toolCallId: string }).toolCallId).toBe("tc-B");
	});

	it("rpiv-workflow absent ⇒ attribution degrades to session scope, everything else unaffected (FR-004)", async () => {
		// The REAL tracker with a failing dynamic import (package absent).
		const degraded = await createAttributionTracker({
			log: () => {},
			importLifecycle: async () => {
				throw new Error("Cannot find module '@juicesharp/rpiv-workflow/startup'");
			},
		});
		expect(degraded.current()).toEqual({ kind: "session", note: NO_RUN_ATTRIBUTION_NOTE });
		expect(degraded.liveRunCount()).toBe(0);
		degraded.dispose();

		// And the full session still works end-to-end with a session-scope tracker.
		tracker.setRuns([]);
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-9" }));
		expect(sentTexts().join("\n")).toContain("no run attribution");
		const token = (telegram.sent[0]!.view.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
			.inline_keyboard.flat()[0]!
			.callback_data;
		await updates.dispatch(callbackUpdate(token));
		expect(bus.emissions.filter((e) => e.channel === ASK_USER_ANSWER_EVENT)).toHaveLength(1);
	});

	it("real tracker with an injected lifecycle sees runs via onWorkflowStart/onWorkflowEnd", async () => {
		type Listener = {
			onWorkflowStart?(ctx: { runId: string; workflow: string }): void;
			onWorkflowEnd?(r: unknown, ctx: { runId: string; workflow: string }): void;
		};
		let captured: Listener | undefined;
		const real = await createAttributionTracker({
			log: () => {},
			importLifecycle: async () => ({
				registerLifecycle: (listeners: Listener) => {
					captured = listeners;
					return () => {
						captured = undefined;
					};
				},
			}),
		});
		expect(real.current().kind).toBe("session");
		captured?.onWorkflowStart?.({ runId: "run-live-1", workflow: "research" });
		expect(real.current()).toEqual({ kind: "run", runId: "run-live-1", workflow: "research" });
		captured?.onWorkflowEnd?.({}, { runId: "run-live-1", workflow: "research" });
		expect(real.current().kind).toBe("session");
		real.dispose();
	});
});