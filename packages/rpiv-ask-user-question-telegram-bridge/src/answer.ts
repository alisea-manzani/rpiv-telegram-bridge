/**
 * Answer assembly & emission (T016) — contracts/question-event-contract.md,
 * data-model.md `AnswerRecord`.
 *
 * Emits `rpiv:ask-user:answer` ONLY when EVERY question of the questionnaire
 * has a recorded answer (upstream all-or-nothing rule), and never for a
 * `toolCallId` absent from the registry (I1 — no fabricated resolutions).
 * All emissions are JSON-safe (I4) and carry no secrets.
 *
 * Bridge-side validation runs before any emit (defense in depth; upstream
 * re-validates): `optionIndexes` distinct, in range, matching the question's
 * `multiSelect` cardinality; `text` non-blank (verbatim otherwise — never
 * trimmed or transformed, FR-002).
 *
 * Verdict handling (T024): `answer-result` and `blocked` transitions with the
 * contract's deterministic discriminator; every verdict is contained (FR-009).
 * Expiry (T028): cancel payload with the canonical decline note (D7).
 */

import {
	ASK_USER_ANSWER_EVENT,
	ASK_USER_ANSWER_RESULT_EVENT,
	ASK_USER_BLOCKED_EVENT,
} from "@juicesharp/rpiv-ask-user-question/events";
import type {
	AskUserAnswerEntry,
	AskUserAnswerResultEventPayload,
	AskUserBlockedEventPayload,
} from "@juicesharp/rpiv-ask-user-question/events";
import type {
	AnsweredEntry,
	PendingQuestionRegistry,
	QuestionRecord,
	QuestionnaireRecord,
} from "./questions.ts";
import type { QuestionPresentation } from "./presentation.ts";
import {
	EXPIRY_GLOBAL_NOTE,
	abandonedNotice,
	expiredMessageNotice,
	questionEndedNotice,
	resolvedNotice,
	resolvedTuiNotice,
} from "./labels.ts";

export type EmitFn = (channel: string, payload: unknown) => void | Promise<void>;

export interface AnswerServiceDeps {
	registry: PendingQuestionRegistry;
	emit: EmitFn;
	presentation: QuestionPresentation;
	log: (line: string) => void;
}

/** Non-blank check (upstream's rule); the text itself stays verbatim. */
function isBlank(text: string): boolean {
	return text.trim().length === 0;
}

export class AnswerService {
	private readonly deps: AnswerServiceDeps;

	constructor(deps: AnswerServiceDeps) {
		this.deps = deps;
	}

	private get registry(): PendingQuestionRegistry {
		return this.deps.registry;
	}

	/** Locate a live record + question pair (I1: absent ⇒ nothing happens). */
	private locate(
		toolCallId: string,
		questionIndex: number,
	): { record: QuestionnaireRecord; question: QuestionRecord } | undefined {
		const record = this.registry.get(toolCallId);
		if (record === undefined) return undefined;
		const question = record.questionsState.find((q) => q.questionIndex === questionIndex);
		if (question === undefined) return undefined;
		return { record, question };
	}

	// ---------------------------------------------------------------- actions

	/** Single-select tap (resolves immediately) or multi-select accumulation. */
	async optionTap(toolCallId: string, questionIndex: number, optionIndex: number): Promise<void> {
		const found = this.locate(toolCallId, questionIndex);
		if (found === undefined) return;
		const { record, question } = found;
		const source = record.questions[questionIndex];
		if (source === undefined) return;
		const multiSelect = source.multiSelect === true;
		if (optionIndex < 0 || optionIndex >= source.options.length) {
			this.deps.log(
				`rpiv-ask-user-question-telegram-bridge: option ${optionIndex} out of range toolCall=${toolCallId} q=${questionIndex}`,
			);
			return;
		}
		if (question.answer !== undefined) return; // stale — inbound already refused

		if (!multiSelect) {
			// Single-select: overwrite with exactly one index, resolve now.
			this.recordAnswer(question, { questionIndex, optionIndexes: [optionIndex] }, "telegram_button");
			await this.maybeEmitAnswer(record);
			return;
		}
		// Multi-select: accumulate until "✔ Submit".
		if (!question.selection.includes(optionIndex)) question.selection.push(optionIndex);
		await this.deps.presentation.applySelectionEdit(record, question);
	}

	/** Multi-select "✔ Submit": record the accumulated selection. */
	async submit(toolCallId: string, questionIndex: number): Promise<void> {
		const found = this.locate(toolCallId, questionIndex);
		if (found === undefined) return;
		const { record, question } = found;
		const source = record.questions[questionIndex];
		if (source === undefined || source.multiSelect !== true) return;
		if (question.answer !== undefined) return;
		if (question.selection.length === 0) {
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: submit with empty selection toolCall=${toolCallId} q=${questionIndex}`);
			return;
		}
		this.recordAnswer(
			question,
			{ questionIndex, optionIndexes: [...question.selection].sort((a, b) => a - b) },
			"telegram_button",
		);
		await this.maybeEmitAnswer(record);
	}

	/** "✏️ Type something" tap: arm capture (research D4). */
	armText(toolCallId: string, questionIndex: number): void {
		const found = this.locate(toolCallId, questionIndex);
		if (found === undefined) return;
		const { question } = found;
		if (question.answer !== undefined) return;
		question.state = "textArmed";
		question.textArmed = true;
	}

	/** Disarm text capture without resolving (record leaves pending, etc.). */
	disarmText(record: QuestionnaireRecord): void {
		for (const question of record.questionsState) {
			if (question.textArmed) {
				question.state = "pending";
				question.textArmed = false;
			}
		}
	}

	/** Typed answer for the armed question — verbatim, never transformed (FR-002). */
	async textAnswer(toolCallId: string, questionIndex: number, text: string): Promise<void> {
		const found = this.locate(toolCallId, questionIndex);
		if (found === undefined) return;
		const { record, question } = found;
		if (question.answer !== undefined) return;
		if (isBlank(text)) {
			// Upstream requires non-blank text; refuse locally, keep armed state.
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: blank typed answer refused toolCall=${toolCallId} q=${questionIndex}`);
			return;
		}
		this.recordAnswer(question, { questionIndex, text }, "telegram_text");
		await this.maybeEmitAnswer(record);
	}

	// ----------------------------------------------------------------- emit

	private recordAnswer(
		question: QuestionRecord,
		entry: AnsweredEntry,
		via: NonNullable<QuestionRecord["answeredVia"]>,
	): void {
		question.answer = entry;
		question.answeredVia = via;
		// Arrival time at the bridge (data-model AnswerRecord `answeredAt`).
		question.answeredAt = this.registry.now();
		question.textArmed = false;
		if (question.state === "textArmed") question.state = "pending";
	}

	/** Stamp the answering surface + arrival time — paired, first-write-wins. */
	private stampAnswered(
		question: QuestionRecord,
		via: NonNullable<QuestionRecord["answeredVia"]>,
	): void {
		if (question.answeredVia === undefined) {
			question.answeredVia = via;
			question.answeredAt = this.registry.now();
		}
	}

	/**
	 * All-or-nothing emit: ONLY when every question has a recorded answer and
	 * the questionnaire has not emitted yet (I2 — never twice).
	 */
	async maybeEmitAnswer(record: QuestionnaireRecord): Promise<boolean> {
		if (record.answerEmitted) return false;
		const answers: AskUserAnswerEntry[] = [];
		for (const question of record.questionsState) {
			if (question.answer === undefined) return false; // incomplete — wait
			answers.push(this.validateEntry(record, question.answer));
		}
		record.answerEmitted = true;
		this.registry.clearExpiry(record.toolCallId); // verdict pending — timer cleared on answer (D7)
		await this.deps.emit(ASK_USER_ANSWER_EVENT, { toolCallId: record.toolCallId, answers });
		this.deps.log(`rpiv-ask-user-question-telegram-bridge: emitted answer toolCall=${record.toolCallId} questions=${answers.length}`);
		return true;
	}

	/** Defense-in-depth validation (upstream re-validates). JSON-safe only (I4). */
	private validateEntry(record: QuestionnaireRecord, entry: AnsweredEntry): AskUserAnswerEntry {
		const source = record.questions[entry.questionIndex];
		if (entry.text !== undefined) {
			// Verbatim — never trimmed or transformed (FR-002).
			return { questionIndex: entry.questionIndex, text: entry.text };
		}
		const indexes = entry.optionIndexes ?? [];
		if (source === undefined) return { questionIndex: entry.questionIndex, optionIndexes: [...indexes] };
		const distinct = [...new Set(indexes)];
		const inRange = distinct.filter((i) => i >= 0 && i < source.options.length);
		if (source.multiSelect !== true && inRange.length !== 1) {
			this.deps.log(
				`rpiv-ask-user-question-telegram-bridge: single-select cardinality violation toolCall=${record.toolCallId} q=${entry.questionIndex}`,
			);
		}
		return { questionIndex: entry.questionIndex, optionIndexes: inRange };
	}

	// -------------------------------------------------------------- verdicts

	/** `rpiv:ask-user:answer-result` handling (T024, question-event-contract). */
	async handleAnswerResult(payload: unknown): Promise<void> {
		if (typeof payload !== "object" || payload === null) {
			this.deps.log("rpiv-ask-user-question-telegram-bridge: malformed answer-result payload ignored");
			return;
		}
		const verdict = payload as AskUserAnswerResultEventPayload;
		const toolCallId = verdict.toolCallId;
		if (typeof toolCallId !== "string") {
			this.deps.log("rpiv-ask-user-question-telegram-bridge: answer-result without toolCallId ignored (never fabricated, I1)");
			return;
		}
		const record = this.registry.get(toolCallId);
		if (record === undefined) {
			// I1: never emit/act for a toolCallId absent from the registry.
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: answer-result for unknown toolCall ${toolCallId} ignored`);
			return;
		}
		if (verdict.ok === true) {
			record.sawVerdictOk = true;
			this.registry.clearExpiry(toolCallId);
			for (const question of record.questionsState) {
				question.state = "resolved";
				question.textArmed = false;
				// TUI resolution: any question the bridge did not capture on a
				// surface was answered in the terminal (FR-007) — stamp the
				// surface + arrival time (data-model AnswerRecord `via`/`answeredAt`).
				this.stampAnswered(question, "tui");
			}
			await this.deps.presentation.resolveEdit(record, resolvedNotice());
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: resolved toolCall=${toolCallId}`);
			return;
		}
		if (verdict.code === "not_found") {
			// Questionnaire closed first — abandoned (drift), no silent retry.
			this.registry.clearExpiry(toolCallId);
			for (const question of record.questionsState) {
				if (question.state !== "resolved") question.state = "abandoned";
				question.textArmed = false;
			}
			await this.deps.presentation.resolveEdit(record, questionEndedNotice());
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: abandoned (drift) toolCall=${toolCallId} reason=${verdict.reason ?? "-"}`);
			return;
		}
		// Other reject codes: refuse, log with the code, surface once; record
		// stays pending ONLY if still answerable (an unanswered question and no
		// emit in flight), else abandoned (drift).
		this.deps.log(
			`rpiv-ask-user-question-telegram-bridge: answer rejected toolCall=${toolCallId} code=${verdict.code ?? "-"} reason=${verdict.reason ?? "-"}`,
		);
		const stillAnswerable = !record.answerEmitted && record.questionsState.some((q) => q.answer === undefined);
		if (stillAnswerable) return;
		this.registry.clearExpiry(toolCallId);
		for (const question of record.questionsState) {
			if (question.state !== "resolved") question.state = "abandoned";
			question.textArmed = false;
		}
		await this.deps.presentation.resolveEdit(record, questionEndedNotice());
	}

	/**
	 * `rpiv:ask-user:blocked` lifecycle corroboration (T017/T024).
	 * `active: true` corroborates the prompt (idempotent on toolCallId).
	 * `active: false` applies the deterministic discriminator: resolved (via
	 * tui) iff an ok:true verdict was observed earlier, else abandoned (TUI
	 * dismissal/Esc). The TUI path is never intercepted (FR-007).
	 */
	async handleBlocked(payload: unknown): Promise<void> {
		if (typeof payload !== "object" || payload === null) {
			this.deps.log("rpiv-ask-user-question-telegram-bridge: malformed blocked payload ignored");
			return;
		}
		const blocked = payload as AskUserBlockedEventPayload;
		const toolCallId = blocked.toolCallId;
		if (typeof toolCallId !== "string") {
			this.deps.log("rpiv-ask-user-question-telegram-bridge: blocked without toolCallId ignored");
			return;
		}
		const record = this.registry.get(toolCallId);
		if (record === undefined) {
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: blocked for unknown toolCall ${toolCallId} ignored (prompt event missed — TUI-answerable)`);
			return;
		}
		if (blocked.active === true) {
			// Corroboration only — delivery already happened (or couldn't;
			// without a prompt payload there are no questions to render).
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: blocked{active} corroborates toolCall=${toolCallId}`);
			return;
		}
		// Wait ended. Still-pending record: deterministic discriminator.
		const allTerminal = record.questionsState.every(
			(q) => q.state === "resolved" || q.state === "abandoned" || q.state === "expired",
		);
		if (allTerminal) return;
		this.registry.clearExpiry(toolCallId);
		if (record.sawVerdictOk) {
			for (const question of record.questionsState) {
				if (question.state !== "expired") question.state = "resolved";
				this.stampAnswered(question, "tui");
				question.textArmed = false;
			}
			await this.deps.presentation.resolveEdit(record, resolvedTuiNotice());
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: resolved (via tui) toolCall=${toolCallId}`);
		} else {
			for (const question of record.questionsState) {
				if (question.state !== "resolved" && question.state !== "expired") question.state = "abandoned";
				question.textArmed = false;
			}
			await this.deps.presentation.resolveEdit(record, abandonedNotice());
			this.deps.log(`rpiv-ask-user-question-telegram-bridge: abandoned (tui dismissal) toolCall=${toolCallId}`);
		}
	}

	// ---------------------------------------------------------------- expiry

	/**
	 * FR-010/D7 expiry: emit the cancel payload (the model receives the
	 * canonical decline signal; the note survives in `details.globalNote`),
	 * transition to `expired`, edit messages to "⏱ expired".
	 */
	async handleExpiry(record: QuestionnaireRecord): Promise<void> {
		if (record.answerEmitted) return; // verdict path already owns the record
		const anyPending = record.questionsState.some(
			(q) => q.state !== "resolved" && q.state !== "abandoned" && q.state !== "expired",
		);
		if (!anyPending) return;
		record.answerEmitted = true;
		for (const question of record.questionsState) {
			if (question.state !== "resolved" && question.state !== "abandoned") {
				question.state = "expired";
				this.stampAnswered(question, "expiry");
				question.textArmed = false;
			}
		}
		await this.deps.emit(ASK_USER_ANSWER_EVENT, {
			toolCallId: record.toolCallId,
			cancel: true,
			globalNote: EXPIRY_GLOBAL_NOTE,
		});
		await this.deps.presentation.resolveEdit(record, expiredMessageNotice());
		this.deps.log(`rpiv-ask-user-question-telegram-bridge: expired toolCall=${record.toolCallId}`);
	}
}

/** Re-export for the wiring (index.ts) — channel names from the public surface. */
export { ASK_USER_BLOCKED_EVENT, ASK_USER_ANSWER_RESULT_EVENT };