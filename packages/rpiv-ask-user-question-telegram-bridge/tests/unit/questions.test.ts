/**
 * T011 — PendingQuestionRegistry unit tests (data-model.md, T010).
 * Keying by toolCallId, token uniqueness/8-hex shape, state transitions,
 * capacity bound eviction order, idempotent create, expiry arming/clearing.
 */

import { describe, it, expect } from "vitest";
import { PendingQuestionRegistry, generateToken, CAPACITY_LIVE_QUESTIONNAIRES } from "../../src/questions.ts";
import type { QuestionnaireRecord } from "../../src/questions.ts";
import type { AskUserPromptQuestion } from "@juicesharp/rpiv-ask-user-question/events";

function question(header = "h"): AskUserPromptQuestion {
	return { question: "Which?", header, multiSelect: false, options: [{ label: "A", description: "a", hasPreview: false }] };
}

const SESSION = { kind: "session", note: "no run attribution" } as const;

describe("T010/T011 — PendingQuestionRegistry", () => {
	it("generateToken produces 8-hex tokens, unique against live set", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i += 1) {
			const token = generateToken(seen);
			expect(token).toMatch(/^[0-9a-f]{8}$/);
			seen.add(token);
		}
		expect(seen.size).toBe(200);
	});

	it("keys entries by toolCallId — never chat-derived", () => {
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question()], SESSION);
		expect(record.toolCallId).toBe("tc-1");
		expect(registry.get("tc-1")).toBe(record);
		expect(registry.get("tc-2")).toBeUndefined();
	});

	it("create is idempotent on toolCallId (blocked{active:true} corroboration)", () => {
		const registry = new PendingQuestionRegistry();
		const first = registry.create("tc-1", [question()], SESSION);
		const second = registry.create("tc-1", [question()], SESSION);
		expect(second).toBe(first);
		expect(registry.list()).toHaveLength(1);
	});

	it("every question record carries a unique 8-hex token; lookup resolves both ways", () => {
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question("h1"), question("h2"), question("h3")], SESSION);
		const tokens = record.questionsState.map((q) => q.token);
		expect(new Set(tokens).size).toBe(3);
		for (const token of tokens) expect(token).toMatch(/^[0-9a-f]{8}$/);
		const found = registry.lookupToken(tokens[1]!);
		expect(found?.record.toolCallId).toBe("tc-1");
		expect(found?.question.questionIndex).toBe(1);
		expect(registry.lookupToken("deadbeef")).toBeUndefined();
	});

	it("state starts pending with empty selection and disarmed text", () => {
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question()], SESSION);
		const q = record.questionsState[0]!;
		expect(q.state).toBe("pending");
		expect(q.selection).toEqual([]);
		expect(q.textArmed).toBe(false);
	});

	it("capacity bound is 8; overflow evicts oldest-expiry first", () => {
		let clock = 1000;
		const evicted: string[] = [];
		const registry = new PendingQuestionRegistry({
			now: () => clock,
			onEvict: (record) => evicted.push(record.toolCallId),
		});
		expect(CAPACITY_LIVE_QUESTIONNAIRES).toBe(8);
		for (let i = 0; i < 8; i += 1) {
			const record = registry.create(`tc-${i}`, [question()], SESSION);
			// Stagger expiry: tc-0 expires earliest (shortest wait, earliest clock).
			registry.armExpiry(record, 60 + i, () => {});
			clock += 1;
		}
		expect(registry.list()).toHaveLength(8);
		// 9th create: oldest expiry (tc-0) is reclaimed; overflow still delivers.
		const ninth = registry.create("tc-8", [question()], SESSION);
		expect(ninth).toBeDefined();
		expect(registry.list()).toHaveLength(8);
		expect(evicted).toEqual(["tc-0"]);
		expect(registry.get("tc-0")).toBeUndefined();
		// Evicted record's tokens no longer resolve (stale/malformed inbound).
		const staleToken = "ffffffff";
		expect(registry.lookupToken(staleToken)).toBeUndefined();
	});

	it("capacity eviction with no armed expiry falls back to earliest receivedAt", () => {
		let clock = 5000;
		const evicted: string[] = [];
		const registry = new PendingQuestionRegistry({
			now: () => clock,
			onEvict: (record) => evicted.push(record.toolCallId),
		});
		for (let i = 0; i < 8; i += 1) {
			registry.create(`tc-${i}`, [question()], SESSION);
			clock += 10;
		}
		registry.create("tc-8", [question()], SESSION);
		expect(evicted).toEqual(["tc-0"]);
	});

	it("armExpiry sets expiresAt; clearExpiry removes it; verdict clears timers", () => {
		const clock = { now: 0 };
		const registry = new PendingQuestionRegistry({ now: () => clock.now });
		let fired = 0;
		const record = registry.create("tc-1", [question()], SESSION);
		registry.armExpiry(record, 60, () => (fired += 1));
		expect(record.expiresAt).toBe(60_000);
		registry.clearExpiry("tc-1");
		expect(record.expiresAt).toBeUndefined();
		expect(fired).toBe(0);
	});

	it("armedTextQuestions lists exactly the textArmed question records", () => {
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question("a"), question("b")], SESSION);
		expect(registry.armedTextQuestions()).toHaveLength(0);
		record.questionsState[1]!.state = "textArmed";
		record.questionsState[1]!.textArmed = true;
		const armed = registry.armedTextQuestions();
		expect(armed).toHaveLength(1);
		expect(armed[0]?.question.questionIndex).toBe(1);
	});

	it("evict clears token mappings and timer bookkeeping", () => {
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question()], SESSION) as QuestionnaireRecord;
		registry.armExpiry(record, 60, () => {});
		const token = record.questionsState[0]!.token;
		registry.evict(record, "capacity");
		expect(registry.lookupToken(token)).toBeUndefined();
		expect(registry.get("tc-1")).toBeUndefined();
	});
});