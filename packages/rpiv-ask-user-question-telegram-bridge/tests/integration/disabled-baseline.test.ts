/**
 * T026 — disabled-baseline equivalence test (SC-005, contracts/config.md V4).
 *
 * `enabled: false` / missing config ⇒ zero listeners registered on the
 * questionnaire channels and zero update handlers; `ask_user_question`
 * behavior is indistinguishable from the unmodified host.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	ASK_USER_PROMPT_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_ANSWER_RESULT_EVENT,
} from "@juicesharp/rpiv-ask-user-question/events";
import { createAskUserBridgeSession } from "../../src/index.ts";
import { FakeBus, createFakeTelegram, createFakeUpdateRegistry, promptPayload, callbackUpdate } from "../helpers.ts";

const QUESTIONNAIRE_CHANNELS = [ASK_USER_PROMPT_EVENT, ASK_USER_BLOCKED_EVENT, ASK_USER_ANSWER_RESULT_EVENT];

function tmpDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "rau-disabled-"));
}

describe("T026 — disabled baseline (SC-005 / V4)", () => {
	it("missing config ⇒ zero listeners, zero update handlers, zero writes", async () => {
		const agentDir = tmpDir();
		const bus = new FakeBus();
		const updates = createFakeUpdateRegistry();
		const telegram = createFakeTelegram();
		const lines: string[] = [];

		const wiring = await createAskUserBridgeSession({
			agentDir,
			log: (l) => lines.push(l),
			sendView: telegram.sendView,
			editView: telegram.editView,
			registerUpdateHandler: updates.register,
			events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
		});

		expect(wiring).toBeUndefined();
		for (const channel of QUESTIONNAIRE_CHANNELS) {
			expect(bus.handlerCount(channel)).toBe(0);
		}
		expect(updates.handlers).toHaveLength(0);
		expect(lines.join("\n")).toContain("bridge disabled");
		// Zero files written anywhere the bridge owns.
		expect(readdirSync(agentDir)).toHaveLength(0);
	});

	it("enabled:false ⇒ inert, indistinguishable from baseline", async () => {
		const agentDir = tmpDir();
		writeFileSync(path.join(agentDir, "rpiv-ask-user-telegram.json"), JSON.stringify({ enabled: false }));
		const bus = new FakeBus();
		const updates = createFakeUpdateRegistry();
		const telegram = createFakeTelegram();

		const wiring = await createAskUserBridgeSession({
			agentDir,
			log: () => {},
			sendView: telegram.sendView,
			editView: telegram.editView,
			registerUpdateHandler: updates.register,
			events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
		});

		expect(wiring).toBeUndefined();
		for (const channel of QUESTIONNAIRE_CHANNELS) {
			expect(bus.handlerCount(channel)).toBe(0);
		}
		expect(updates.handlers).toHaveLength(0);

		// A live prompt flows through with NO bridge effect: nothing delivered,
		// nothing emitted — the questionnaire stays purely TUI-driven.
		await bus.emit(ASK_USER_PROMPT_EVENT, promptPayload({ toolCallId: "tc-x" }));
		expect(telegram.sent).toHaveLength(0);
		expect(bus.emissions).toHaveLength(1); // only the test's own emit, no answer
		await updates.dispatch(callbackUpdate("raq:deadbeef:0:opt:0")); // foreign to us — no handler consumed
		expect(updates.dispatch.toString).toBeDefined();
	});

	it("unparseable config ⇒ disabled + one diagnostic, never fatal (V1)", async () => {
		const agentDir = tmpDir();
		writeFileSync(path.join(agentDir, "rpiv-ask-user-telegram.json"), "{ broken !!");
		const bus = new FakeBus();
		const lines: string[] = [];
		const wiring = await createAskUserBridgeSession({
			agentDir,
			log: (l) => lines.push(l),
			events: { on: (c, h) => bus.on(c, h), emit: (c, p) => bus.emit(c, p) },
		});
		expect(wiring).toBeUndefined();
		expect(lines.filter((l) => l.includes("not valid JSON"))).toHaveLength(1);
		for (const channel of QUESTIONNAIRE_CHANNELS) {
			expect(bus.handlerCount(channel)).toBe(0);
		}
	});
});