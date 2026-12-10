/**
 * Outbound rendering (T014) — contracts/telegram-presentation.md.
 *
 * One message per question of a questionnaire, sharing a questionnaire header
 * line, with an inline keyboard per question:
 *   - one button per option: `callback_data` = `raq:<token8>:<qi>:opt:<idx>`
 *   - multi-select only: "✔ Submit" → `raq:<token8>:<qi>:send`
 *   - always: "✏️ Type something" → `raq:<token8>:<qi>:text`
 * `callback_data` stays ≤64 bytes: the token is 8 hex chars; no question text,
 * no secrets. Multi-select selection feedback re-edits the keyboard with ✓/○
 * markers via `editTelegramView`.
 *
 * Resolution/expiry edits (D5): `editTelegramView` with the note and
 * `replyMarkup: null` — buttons disappear.
 *
 * Delivery uses `scope: { kind: "instance" }` — the configured profile's
 * target; credentials and chat are never re-configured here (FR-005/FR-012).
 */

import { sendTelegramView, editTelegramView } from "@carlitose86/pi-telegram-reactive/delivery";
import type {
	TelegramDeliveryHandle,
	TelegramDeliveryResult,
	TelegramDeliveryView,
} from "@carlitose86/pi-telegram-reactive/delivery";
import type { AskUserTelegramLabels } from "./config.ts";
import type { QuestionRecord, QuestionnaireRecord } from "./questions.ts";
import {
	attributionRunHeader,
	attributionSessionHeader,
	questionCounter,
	questionHeader,
	textArmedNotice,
	truncateButtonLabel,
} from "./labels.ts";

export type SendViewFn = typeof sendTelegramView;
export type EditViewFn = typeof editTelegramView;

/** Callback namespace owned by this extension (contracts/telegram-presentation.md). */
export const CALLBACK_NAMESPACE = "raq:";
export const CALLBACK_MAX_BYTES = 64;

/**
 * Structural inline-keyboard types (contracts/upstream-imports.md allows only
 * `/delivery` + `/updates` — the markup TYPE membrane `/keyboard` is not on the
 * allow-list, so the bridge carries its own structural declaration; TypeScript
 * checks it against `TelegramDeliveryView["replyMarkup"]` structurally).
 */
export interface InlineKeyboardButton {
	text: string;
	callback_data: string;
}
export interface InlineKeyboardMarkup {
	inline_keyboard: InlineKeyboardButton[][];
}

/** Build `raq:<token8>:<qi>:<action>[:<arg>]` (asserted ≤64 bytes). */
export function callbackData(token: string, questionIndex: number, action: string, arg?: number | string): string {
	const base = `${CALLBACK_NAMESPACE}${token}:${questionIndex}:${action}`;
	return arg === undefined ? base : `${base}:${arg}`;
}

export interface PresentationDeps {
	labels: AskUserTelegramLabels;
	sendView?: SendViewFn;
	editView?: EditViewFn;
	log?: (line: string) => void;
}

export class QuestionPresentation {
	private readonly deps: PresentationDeps;
	private readonly sendView: SendViewFn;
	private readonly editView: EditViewFn;
	private readonly log: (line: string) => void;

	constructor(deps: PresentationDeps) {
		this.deps = deps;
		this.sendView = deps.sendView ?? sendTelegramView;
		this.editView = deps.editView ?? editTelegramView;
		this.log = deps.log ?? (() => {});
	}

	/** `[rpiv | <workflow> | run <runId8>]` or the explicit session-scope line (D6). */
	attributionLine(record: QuestionnaireRecord): string {
		const attribution = record.attribution;
		if (attribution.kind === "run") {
			return attributionRunHeader(attribution.workflow, attribution.runId.slice(0, 8));
		}
		return attributionSessionHeader();
	}

	/** Message text for one question: shared header line + counter + full question. */
	questionText(record: QuestionnaireRecord, question: QuestionRecord): string {
		const source = record.questions[question.questionIndex];
		const header = source?.header ?? "";
		const text = source?.question ?? "";
		const head = questionHeader(
			this.deps.labels,
			this.attributionLine(record),
			questionCounter(question.questionIndex, record.questions.length),
			header,
		);
		const body = `${head}\n${text}`;
		if (question.state === "textArmed") return `${body}\n\n${textArmedNotice(this.deps.labels)}`;
		return body;
	}

	/**
	 * Inline keyboard for one question. `showSelection` renders ✓/○ markers
	 * (multi-select selection feedback re-edit).
	 */
	buildKeyboard(
		record: QuestionnaireRecord,
		question: QuestionRecord,
		options?: { showSelection?: boolean },
	): InlineKeyboardMarkup {
		const source = record.questions[question.questionIndex];
		const multiSelect = source?.multiSelect === true;
		const rows: InlineKeyboardButton[] = [];
		const options2 = source?.options ?? [];
		options2.forEach((option, idx) => {
			let marker = "";
			if (options?.showSelection === true && multiSelect) {
				marker = question.selection.includes(idx) ? "✓ " : "○ ";
			}
			const data = callbackData(question.token, question.questionIndex, "opt", idx);
			rows.push({ text: `${marker}${truncateButtonLabel(option.label)}`, callback_data: data });
		});
		if (multiSelect) {
			rows.push({ text: "✔ Submit", callback_data: callbackData(question.token, question.questionIndex, "send") });
		}
		rows.push({
			text: truncateButtonLabel(this.deps.labels.typeSomethingLabel),
			callback_data: callbackData(question.token, question.questionIndex, "text"),
		});
		// One button per row (the contract mockup stacks options vertically).
		return { inline_keyboard: rows.map((button) => [button]) };
	}

	/** Render the full delivery view for one question. */
	renderQuestion(
		record: QuestionnaireRecord,
		question: QuestionRecord,
		options?: { showSelection?: boolean },
	): TelegramDeliveryView {
		return {
			text: this.questionText(record, question),
			parseMode: "plain",
			replyMarkup: this.buildKeyboard(record, question, options),
		};
	}

	/**
	 * Deliver one question's message. Returns the structured result — the
	 * delivery-failure policy (one re-delivery max, TUI fallback) is the
	 * caller's (index.ts prompt flow), so this stays a thin membrane.
	 */
	async deliverQuestion(
		record: QuestionnaireRecord,
		question: QuestionRecord,
	): Promise<TelegramDeliveryResult<TelegramDeliveryHandle>> {
		record.deliveryAttempts += 1;
		// The delivery membrane is throw-free: a throwing upstream becomes a
		// structured failure so the caller's bounded retry policy still runs.
		let result: TelegramDeliveryResult<TelegramDeliveryHandle>;
		try {
			result = await this.sendView(this.renderQuestion(record, question), { scope: { kind: "instance" } });
		} catch (err) {
			const cause = err instanceof Error ? err.message : String(err);
			this.log(`rpiv-ask-user-question-telegram-bridge: delivery threw toolCall=${record.toolCallId} q=${question.questionIndex} cause=${cause}`);
			result = { ok: false, reason: "transport-failed", message: cause };
		}
		if (result.ok) {
			question.messageId = result.value.messageIds[0];
			question.handle = result.value;
			this.log(
				`rpiv-ask-user-question-telegram-bridge: delivered toolCall=${record.toolCallId} q=${question.questionIndex} message=${question.messageId ?? "-"}`,
			);
		}
		return result;
	}

	/** Re-edit a question's message after a state change (selection markers,
	 * armed-text notice). Best-effort; returns whether the edit landed. */
	async refreshEdit(record: QuestionnaireRecord, question: QuestionRecord): Promise<boolean> {
		if (question.handle === undefined) return false;
		const multiSelect = record.questions[question.questionIndex]?.multiSelect === true;
		const view: TelegramDeliveryView = {
			text: this.questionText(record, question),
			parseMode: "plain",
			replyMarkup: this.buildKeyboard(record, question, { showSelection: multiSelect }),
		};
		const result = await this.editView(question.handle, view);
		return result.ok;
	}

	/** Re-edit after "✏️ Type something" armed (shows the send-next-message note). */
	async applyArmedEdit(record: QuestionnaireRecord, question: QuestionRecord): Promise<boolean> {
		return this.refreshEdit(record, question);
	}

	/** Re-edit a question's keyboard with ✓/○ selection markers (multi-select). */
	async applySelectionEdit(record: QuestionnaireRecord, question: QuestionRecord): Promise<boolean> {
		if (question.handle === undefined) return false;
		const view: TelegramDeliveryView = {
			text: this.questionText(record, question),
			parseMode: "plain",
			replyMarkup: this.buildKeyboard(record, question, { showSelection: true }),
		};
		const result = await this.editView(question.handle, view);
		return result.ok;
	}

	/**
	 * Resolution/expiry edit (D5): note + `replyMarkup: null` — buttons
	 * disappear. Best-effort per message; returns whether all edits landed.
	 */
	async resolveEdit(record: QuestionnaireRecord, note: string): Promise<boolean> {
		let allOk = true;
		for (const question of record.questionsState) {
			if (question.handle === undefined) continue;
			// Omitting `replyMarkup` on an EDIT removes the inline keyboard
			// (delivery membrane maps an absent markup on edit to an explicit
			// removal); buttons disappear without a non-allow-listed type.
			const view: TelegramDeliveryView = { text: note, parseMode: "plain" };
			const result = await this.editView(question.handle, view);
			if (!result.ok) {
				allOk = false;
				this.log(
					`rpiv-ask-user-question-telegram-bridge: resolve edit failed toolCall=${record.toolCallId} q=${question.questionIndex} reason=${result.reason}`,
				);
			}
		}
		return allOk;
	}

	/** One best-effort plain notice (fault surfacing / clarifications). */
	async notice(text: string): Promise<boolean> {
		const result = await this.sendView({ text, parseMode: "plain" }, { scope: { kind: "instance" } });
		return result.ok;
	}
}

/** Row shape re-exported for tests (structure of TelegramInlineKeyboardMarkup). */
export type TelegramInlineKeyboardButtonRow = { text: string; callback_data: string };