/**
 * T018 — inbound callback parsing + pass-through policy unit tests
 * (contracts/telegram-presentation.md; FR-005).
 */

import { describe, it, expect } from "vitest";
import { parseCallbackData, InboundInterception } from "../../src/inbound.ts";
import { PendingQuestionRegistry } from "../../src/questions.ts";
import { FaultContainment } from "../../src/faults.ts";
import type { InboundActions, ParsedCallbackTarget } from "../../src/inbound.ts";
import { callbackUpdate, textUpdate } from "../helpers.ts";
import type { AskUserPromptQuestion } from "@juicesharp/rpiv-ask-user-question/events";

function question(multiSelect = false): AskUserPromptQuestion {
	return {
		question: "q",
		header: "h",
		multiSelect,
		options: [
			{ label: "A", description: "", hasPreview: false },
			{ label: "B", description: "", hasPreview: false },
		],
	};
}

const SESSION = { kind: "session", note: "no run attribution" } as const;

describe("T015/T018 — parseCallbackData", () => {
	it("parses opt/send/text actions with in-shape data", () => {
		expect(parseCallbackData("raq:a1b2c3d4:0:opt:2")).toEqual({
			token: "a1b2c3d4",
			questionIndex: 0,
			action: "opt",
			optionIndex: 2,
		});
		expect(parseCallbackData("raq:a1b2c3d4:1:send")).toEqual({ token: "a1b2c3d4", questionIndex: 1, action: "send" });
		expect(parseCallbackData("raq:a1b2c3d4:1:text")).toEqual({ token: "a1b2c3d4", questionIndex: 1, action: "text" });
	});

	it("rejects malformed data: bad namespace, bad token, bad indices, extra args", () => {
		expect(parseCallbackData("compact:foo")).toBeUndefined(); // foreign namespace
		expect(parseCallbackData("tgbtn:1:0:opt:0")).toBeUndefined();
		expect(parseCallbackData("raq:ZZZZZZZZ:0:opt:0")).toBeUndefined(); // non-hex token
		expect(parseCallbackData("raq:a1b2c3d:0:opt:0")).toBeUndefined(); // 7-hex token
		expect(parseCallbackData("raq:a1b2c3d4:x:opt:0")).toBeUndefined(); // non-numeric qi
		expect(parseCallbackData("raq:a1b2c3d4:0:opt")).toBeUndefined(); // opt without index
		expect(parseCallbackData("raq:a1b2c3d4:0:text:extra")).toBeUndefined(); // text takes no arg
		expect(parseCallbackData("raq:a1b2c3d4:0:unknown:1")).toBeUndefined(); // unknown action
	});
});

function makeInterception() {
	const registry = new PendingQuestionRegistry();
	const notices: string[] = [];
	const actions: Array<{ kind: string; target: ParsedCallbackTarget; arg?: unknown }> = [];
	const faults = new FaultContainment({ log: () => {}, trySurface: async () => false });
	const inboundActions: InboundActions = {
		optionTap: async (target, optionIndex) => {
			actions.push({ kind: "opt", target, arg: optionIndex });
		},
		submit: async (target) => {
			actions.push({ kind: "send", target });
		},
		armText: async (target) => {
			actions.push({ kind: "arm", target });
		},
		textAnswer: async (target, text) => {
			actions.push({ kind: "text", target, arg: text });
		},
		notify: async (text) => {
			notices.push(text);
			return true;
		},
	};
	const inbound = new InboundInterception({ registry, faults, actions: inboundActions, log: () => {} });
	return { registry, inbound, notices, actions };
}

describe("T015/T018 — inbound policy", () => {
	it("foreign callbacks and unarmed text pass unconditionally (FR-005)", async () => {
		const { inbound, registry, notices } = makeInterception();
		registry.create("tc-1", [question()], SESSION);
		expect(await inbound.handle(callbackUpdate("compact:x"))).toBe("pass");
		expect(await inbound.handle(callbackUpdate("tgbtn:1"))).toBe("pass");
		expect(await inbound.handle(callbackUpdate("menu:open"))).toBe("pass");
		expect(await inbound.handle(textUpdate("hello world"))).toBe("pass"); // zero armed
		expect(notices).toHaveLength(0);
	});

	it("live-token callback executes the action and consumes", async () => {
		const { inbound, registry, actions } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const token = record.questionsState[0]!.token;
		expect(await inbound.handle(callbackUpdate(`raq:${token}:0:opt:1`))).toBe("consume");
		expect(actions).toEqual([{ kind: "opt", target: { toolCallId: "tc-1", questionIndex: 0, token }, arg: 1 }]);
	});

	it("unknown token ⇒ pass with no notice (a later instance may own it; never starve the owner)", async () => {
		const { inbound, notices, actions } = makeInterception();
		expect(await inbound.handle(callbackUpdate("raq:deadbeef:0:opt:0"))).toBe("pass");
		expect(actions).toHaveLength(0);
		expect(notices).toHaveLength(0); // no "button no longer valid" on unowned tokens
	});

	it("malformed raq callback ⇒ pass with no notice (never routed, never consumed)", async () => {
		const { inbound, notices, actions } = makeInterception();
		expect(await inbound.handle(callbackUpdate("raq:ZZZZZZZZ:0:opt:0"))).toBe("pass");
		expect(await inbound.handle(callbackUpdate("raq:a1b2c3d4:0:unknown:1"))).toBe("pass");
		expect(actions).toHaveLength(0);
		expect(notices).toHaveLength(0);
	});

	it("out-of-range question index on an OWNED token ⇒ consume + clarification", async () => {
		const { inbound, registry, notices } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const token = record.questionsState[0]!.token;
		expect(await inbound.handle(callbackUpdate(`raq:${token}:5:opt:0`))).toBe("consume");
		expect(notices).toHaveLength(1);
	});

	it("non-pending (resolved) record ⇒ consume + already-answered notice, no action (FR-008)", async () => {
		const { inbound, registry, actions, notices } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const q = record.questionsState[0]!;
		q.state = "resolved";
		expect(await inbound.handle(callbackUpdate(`raq:${q.token}:0:opt:0`))).toBe("consume");
		expect(actions).toHaveLength(0);
		expect(notices.join("\n")).toContain("already answered");
	});

	it("expired record ⇒ consume + expired notice", async () => {
		const { inbound, registry, notices } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const q = record.questionsState[0]!;
		q.state = "expired";
		expect(await inbound.handle(callbackUpdate(`raq:${q.token}:0:opt:0`))).toBe("consume");
		expect(notices.join("\n")).toContain("expired");
	});

	it("exactly-one armed question: text consumed and delivered verbatim (D4)", async () => {
		const { inbound, registry, actions } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const q = record.questionsState[0]!;
		q.state = "textArmed";
		q.textArmed = true;
		const text = "  multi\nline 🎉  ";
		expect(await inbound.handle(textUpdate(text))).toBe("consume");
		expect(actions).toEqual([
			{ kind: "text", target: { toolCallId: "tc-1", questionIndex: 0, token: q.token }, arg: text },
		]);
	});

	it("multiple armed questions ⇒ ambiguous refusal note listing candidates (never guessed)", async () => {
		const { inbound, registry, notices, actions } = makeInterception();
		const record = registry.create("tc-1", [question(), question()], SESSION);
		for (const q of record.questionsState) {
			q.state = "textArmed";
			q.textArmed = true;
		}
		expect(await inbound.handle(textUpdate("guess?"))).toBe("pass");
		expect(actions).toHaveLength(0); // never guessed
		expect(notices.join("\n")).toContain("several questions");
	});

	it("duplicate update_id is idempotent-passed (rapid double-tap ⇒ one answer)", async () => {
		const { inbound, registry, actions } = makeInterception();
		const record = registry.create("tc-1", [question()], SESSION);
		const token = record.questionsState[0]!.token;
		const update = callbackUpdate(`raq:${token}:0:opt:0`, 777);
		expect(await inbound.handle(update)).toBe("consume");
		expect(await inbound.handle(update)).toBe("pass"); // duplicate ⇒ pass
		expect(actions).toHaveLength(1);
	});

	it("register/dispose manage the handler lifecycle", () => {
		let registered = 0;
		const inbound = new InboundInterception({
			registry: new PendingQuestionRegistry(),
			faults: new FaultContainment({ log: () => {}, trySurface: async () => false }),
			actions: {} as InboundActions,
			register: () => {
				registered += 1;
				return () => {
					registered -= 1;
				};
			},
		});
		const off = inbound.register();
		expect(registered).toBe(1);
		off();
		expect(registered).toBe(0);
	});
});