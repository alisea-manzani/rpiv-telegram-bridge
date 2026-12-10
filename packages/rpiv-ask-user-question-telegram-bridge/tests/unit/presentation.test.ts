/**
 * T018 — presentation rendering unit tests (contracts/telegram-presentation.md).
 * Button/callback_data shape ≤64B, per-option buttons, Submit only for
 * multi-select, always type-something, ✓/○ selection markers, resolution edit.
 */

import { describe, it, expect } from "vitest";
import { QuestionPresentation, callbackData, CALLBACK_MAX_BYTES } from "../../src/presentation.ts";
import { PendingQuestionRegistry } from "../../src/questions.ts";
import type { AskUserPromptQuestion } from "@juicesharp/rpiv-ask-user-question/events";
import { QUESTION_GLYPH_DEFAULT, TYPE_SOMETHING_LABEL_DEFAULT } from "../../src/config.ts";

function question(multiSelect: boolean, optionCount = 3): AskUserPromptQuestion {
	return {
		question: "Which one?",
		header: "Auth method",
		multiSelect,
		options: Array.from({ length: optionCount }, (_, i) => ({
			label: `Option ${String.fromCharCode(65 + i)}`,
			description: `desc ${i}`,
			hasPreview: false,
		})),
	};
}

const SESSION = { kind: "session", note: "no run attribution" } as const;

function makePresentation() {
	const edits: Array<{ text: string; hasMarkup: boolean }> = [];
	const sends: string[] = [];
	const presentation = new QuestionPresentation({
		labels: { questionGlyph: QUESTION_GLYPH_DEFAULT, typeSomethingLabel: TYPE_SOMETHING_LABEL_DEFAULT },
		sendView: async () => {
			sends.push("sent");
			return { ok: true, value: { target: { chatId: -1 }, messageIds: [1], generation: "g" } } as never;
		},
		editView: async (_handle, view) => {
			edits.push({ text: view.text, hasMarkup: view.replyMarkup !== undefined });
			return { ok: true, value: { target: { chatId: -1 }, messageIds: [1], generation: "g" } } as never;
		},
	});
	return { presentation, edits, sends };
}

describe("T014/T018 — presentation rendering", () => {
	it("callback_data shape: raq:<token8>:<qi>:<action>[:arg], ≤64 bytes", () => {
		expect(callbackData("a1b2c3d4", 2, "opt", 1)).toBe("raq:a1b2c3d4:2:opt:1");
		expect(callbackData("a1b2c3d4", 0, "send")).toBe("raq:a1b2c3d4:0:send");
		expect(callbackData("a1b2c3d4", 0, "text")).toBe("raq:a1b2c3d4:0:text");
		expect(Buffer.byteLength(callbackData("ffffffff", 3, "opt", 2), "utf8")).toBeLessThanOrEqual(CALLBACK_MAX_BYTES);
		// No question text, no secrets in callback data.
		expect(callbackData("a1b2c3d4", 0, "opt", 0)).not.toContain("Question");
	});

	it("single-select keyboard: one button per option + type-something, NO Submit", () => {
		const { presentation } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(false)], SESSION);
		const keyboard = presentation.buildKeyboard(record, record.questionsState[0]!);
		const buttons = keyboard.inline_keyboard.flat();
		expect(buttons).toHaveLength(4);
		expect(buttons.map((b) => b.text)).toEqual(["Option A", "Option B", "Option C", "✏️ Type something"]);
		expect(buttons.some((b) => b.text.includes("Submit"))).toBe(false);
	});

	it("multi-select keyboard adds ✔ Submit", () => {
		const { presentation } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(true)], SESSION);
		const buttons = presentation.buildKeyboard(record, record.questionsState[0]!).inline_keyboard.flat();
		expect(buttons.map((b) => b.text)).toEqual(["Option A", "Option B", "Option C", "✔ Submit", "✏️ Type something"]);
	});

	it("option labels truncate to ≤60 chars", () => {
		const { presentation } = makePresentation();
		const long: AskUserPromptQuestion = {
			question: "q",
			header: "h",
			multiSelect: false,
			options: [{ label: "x".repeat(80), description: "", hasPreview: false }],
		};
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [long], SESSION);
		const buttons = presentation.buildKeyboard(record, record.questionsState[0]!).inline_keyboard.flat();
		expect(buttons[0]!.text.length).toBeLessThanOrEqual(60);
		expect(buttons[0]!.text.endsWith("…")).toBe(true);
	});

	it("question text carries the shared header line, counter, and full question", () => {
		const { presentation } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(false), question(false)], SESSION);
		const text = presentation.questionText(record, record.questionsState[1]!);
		expect(text).toContain("no run attribution");
		expect(text).toContain("Question 2/2");
		expect(text).toContain("Auth method");
		expect(text).toContain("Which one?");
		expect(text).toContain(QUESTION_GLYPH_DEFAULT);
	});

	it("run attribution renders [rpiv | workflow | run runId8]", () => {
		const { presentation } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create(
			"tc-1",
			[question(false)],
			{ kind: "run", runId: "abcdef1234567890", workflow: "design" },
		);
		const text = presentation.questionText(record, record.questionsState[0]!);
		expect(text).toContain("[rpiv | design | run abcdef12]");
	});

	it("multi-select selection feedback re-edit shows ✓/○ markers", async () => {
		const { presentation, edits } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(true)], SESSION);
		const q = record.questionsState[0]!;
		q.handle = { target: { chatId: -1 }, messageIds: [1], generation: "g" } as never;
		q.selection.push(0);
		const ok = await presentation.applySelectionEdit(record, q);
		expect(ok).toBe(true);
		expect(edits).toHaveLength(1);
		const view = presentation.buildKeyboard(record, q, { showSelection: true });
		const buttons = view.inline_keyboard.flat();
		expect(buttons[0]!.text).toBe("✓ Option A");
		expect(buttons[1]!.text).toBe("○ Option B");
	});

	it("resolution edit omits replyMarkup (buttons disappear) and uses the note", async () => {
		const { presentation, edits } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(false)], SESSION);
		const q = record.questionsState[0]!;
		q.handle = { target: { chatId: -1 }, messageIds: [1], generation: "g" } as never;
		await presentation.resolveEdit(record, "✅ answered");
		expect(edits).toEqual([{ text: "✅ answered", hasMarkup: false }]);
	});

	it("delivery records messageId/handle from the handle's messageIds", async () => {
		const { presentation } = makePresentation();
		const registry = new PendingQuestionRegistry();
		const record = registry.create("tc-1", [question(false)], SESSION);
		const q = record.questionsState[0]!;
		const result = await presentation.deliverQuestion(record, q);
		expect(result.ok).toBe(true);
		expect(q.messageId).toBe(1);
		expect(q.handle).toBeDefined();
		expect(record.deliveryAttempts).toBe(1);
	});
});