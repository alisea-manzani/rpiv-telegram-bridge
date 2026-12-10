/**
 * Inbound interception (T015) — contracts/telegram-presentation.md policy.
 *
 * `registerTelegramUpdateHandler()` from `.../updates`. Consume/pass policy:
 *
 *  1. `callback_data` matching `raq:` whose token maps to a LIVE pending
 *     record → execute the action, consume (logged with toolCallId + action).
 *  2. `callback_data` matching `raq:` whose token maps to a NON-pending
 *     record → consume + "already answered/expired" notice (FR-008 — never
 *     forwarded, never a second emit). An out-of-range question index on an
 *     OWNED token → consume + clarification (ownership proven by the token).
 *  3. Plain text while EXACTLY ONE question is armed → the answer (D4);
 *     disarm after use; consume.
 *
 * Everything else returns `"pass"` unconditionally: all pi-telegram-owned
 * prefixes and non-`raq` callbacks; plain text with zero armed questions;
 * plain text with MULTIPLE armed questions (ambiguous ⇒ refusal note listing
 * candidates, never guessed — Constitution II). Malformed `raq:` data and
 * `raq:` callbacks whose token this instance does not own ⇒ PASS with no
 * notice: in multi-instance deployments (RPIV workflow child sessions each
 * wire their own bridge instance into pi-telegram's process-global handler
 * registry, first `consume` wins) consuming an unprovable token would starve
 * the owning instance — only records this instance created may be consumed
 * (I3; bug when-press-button-via-telegram-answer). Duplicate `update_id`s
 * are idempotent-passed (rapid double-tap ⇒ one answer, SC-004).
 *
 * Callbacks are untrusted input: namespace, live token, and in-range indices
 * are fully validated before any side effect.
 */

import { registerTelegramUpdateHandler as defaultRegisterTelegramUpdateHandler } from "@carlitose86/pi-telegram-reactive/updates";
import type {
	TelegramUpdateHandler,
	TelegramUpdateHandlerVerdict,
} from "@carlitose86/pi-telegram-reactive/updates";
import type { PendingQuestionRegistry } from "./questions.ts";
import type { FaultContainment } from "./faults.ts";
import { alreadyAnsweredNotice, ambiguousTextRefusal, expiredNotice, malformedCallbackNotice } from "./labels.ts";

export type RegisterUpdateHandlerFn = typeof defaultRegisterTelegramUpdateHandler;

/** Callback actions (contracts/telegram-presentation.md). */
export type CallbackAction = "opt" | "send" | "text";

export interface ParsedCallback {
	token: string;
	questionIndex: number;
	action: CallbackAction;
	/** Option index for `opt` actions. */
	optionIndex?: number;
}

const TOKEN_HEX = /^[0-9a-f]{8}$/;
const NON_NEGATIVE_INT = /^\d+$/;

/**
 * Parse `raq:<token8>:<qi>:<action>[:<arg>]`. Returns `undefined` for anything
 * malformed (wrong namespace shape, bad token, bad indices) — the caller
 * consumes + clarifies rather than routing arbitrarily.
 */
export function parseCallbackData(data: string): ParsedCallback | undefined {
	if (!data.startsWith("raq:")) return undefined;
	const parts = data.split(":");
	if (parts.length !== 4 && parts.length !== 5) return undefined;
	const [, token, qiRaw, actionRaw, argRaw] = parts as [string, string, string, string, string?];
	if (!TOKEN_HEX.test(token ?? "")) return undefined;
	const questionIndex = Number.parseInt(qiRaw ?? "", 10);
	if (!NON_NEGATIVE_INT.test(qiRaw ?? "") || !Number.isInteger(questionIndex)) return undefined;
	const action = actionRaw as CallbackAction;
	if (action === "opt") {
		if (argRaw === undefined || !NON_NEGATIVE_INT.test(argRaw)) return undefined;
		return { token: token!, questionIndex, action: "opt", optionIndex: Number.parseInt(argRaw, 10) };
	}
	if (action === "send" || action === "text") {
		if (argRaw !== undefined) return undefined; // no extra arg for these actions
		return { token: token!, questionIndex, action };
	}
	return undefined;
}

/** Actions the inbound policy drives (implemented by the session wiring). */
export interface InboundActions {
	/** Single-select tap (resolves immediately) or multi-select accumulation. */
	optionTap(record: ParsedCallbackTarget, optionIndex: number): Promise<void>;
	/** Multi-select "✔ Submit". */
	submit(target: ParsedCallbackTarget): Promise<void>;
	/** "✏️ Type something" tap — arm text capture (research D4). */
	armText(target: ParsedCallbackTarget): Promise<void>;
	/** Typed answer for the exactly-one-armed question (verbatim). */
	textAnswer(target: ParsedCallbackTarget, text: string): Promise<void>;
	/** Best-effort notice (clarifications, refusals). */
	notify(text: string): Promise<boolean>;
}

/** A validated callback target: the live record + its question record. */
export interface ParsedCallbackTarget {
	toolCallId: string;
	questionIndex: number;
	token: string;
}

/** Minimal raw update shapes the policy reads (updates arrive as `unknown`). */
export interface RawInboundUpdate {
	update_id?: number;
	callback_query?: {
		id?: string;
		data?: unknown;
		message?: { message_id?: number };
	};
	message?: {
		chat?: { id?: number };
		text?: unknown;
	};
}

const DEDUP_BOUND = 500;

export interface InboundDeps {
	registry: PendingQuestionRegistry;
	faults: FaultContainment;
	actions: InboundActions;
	register?: RegisterUpdateHandlerFn;
	log?: (line: string) => void;
}

export class InboundInterception {
	private readonly deps: InboundDeps;
	private readonly log: (line: string) => void;
	private readonly seenUpdateIds = new Set<number>();
	private disposeFn: (() => void) | undefined;

	constructor(deps: InboundDeps) {
		this.deps = deps;
		this.log = deps.log ?? (() => {});
	}

	register(): () => void {
		const register = this.deps.register ?? defaultRegisterTelegramUpdateHandler;
		this.disposeFn = register(((update: unknown) => {
			// Constitution I: every handler goes through containment — nothing
			// is rethrown into telegram-reactive's dispatch chain.
			return this.deps.faults.contain({ phase: "inbound" }, () => this.handle(update));
		}) as TelegramUpdateHandler);
		return () => this.dispose();
	}

	dispose(): void {
		this.disposeFn?.();
		this.disposeFn = undefined;
	}

	/** Idempotent duplicate detection (rapid double-tap ⇒ one answer). */
	private isDuplicate(updateId: number): boolean {
		if (this.seenUpdateIds.has(updateId)) return true;
		this.seenUpdateIds.add(updateId);
		if (this.seenUpdateIds.size > DEDUP_BOUND) {
			const oldest = this.seenUpdateIds.values().next();
			if (!oldest.done) this.seenUpdateIds.delete(oldest.value);
		}
		return false;
	}

	/** Pure policy evaluation — returns the verdict for one update. */
	async handle(update: unknown): Promise<TelegramUpdateHandlerVerdict> {
		const raw = update as RawInboundUpdate | undefined;
		if (raw === undefined || typeof raw !== "object") return "pass";

		const updateId = raw.update_id;
		if (updateId !== undefined && this.isDuplicate(updateId)) return "pass";

		const data = raw.callback_query?.data;
		if (typeof data === "string" && data.startsWith("raq:")) {
			return this.handleCallback(updateId, data);
		}
		// Everything that is not OUR namespace passes unconditionally —
		// pi-telegram prefixes and foreign callbacks are never consumed.
		if (data !== undefined) return "pass";

		const text = raw.message?.text;
		if (typeof text === "string") {
			return this.handleText(updateId, text);
		}
		return "pass";
	}

	private async handleCallback(updateId: number | undefined, data: string): Promise<TelegramUpdateHandlerVerdict> {
		const parsed = parseCallbackData(data);
		if (parsed === undefined) {
			// Malformed raq: ⇒ pass, no notice. No instance can own malformed
			// data, and consuming would both mislead the user and starve
			// pi-telegram's own fallback routing.
			this.log(`rpiv-ask-user-question-telegram-bridge: pass malformed raq callback update=${updateId ?? "-"}`);
			return "pass";
		}

		const found = this.deps.registry.lookupToken(parsed.token);
		if (found === undefined) {
			// Token not owned by THIS instance ⇒ pass, no notice. In a
			// multi-instance deployment (launcher + workflow children each
			// wiring a bridge into the process-global handler registry) a
			// later-registered handler may own the token; consuming here would
			// render "button no longer valid" and starve the owner (root cause
			// of bug when-press-button-via-telegram-answer). If no instance
			// owns the token (owner session disposed), the tap falls through
			// to pi-telegram's default callback routing.
			this.log(`rpiv-ask-user-question-telegram-bridge: pass unowned-token raq callback update=${updateId ?? "-"}`);
			return "pass";
		}

		const { record, question } = found;
		// Question index must match the record's projection.
		if (question.questionIndex !== parsed.questionIndex || parsed.questionIndex >= record.questions.length) {
			await this.deps.faults.contain({ phase: "inbound-callback", updateId, toolCallId: record.toolCallId }, async () => {
				await this.deps.actions.notify(malformedCallbackNotice());
			});
			this.log(
				`rpiv-ask-user-question-telegram-bridge: consume out-of-range raq callback toolCall=${record.toolCallId} update=${updateId ?? "-"}`,
			);
			return "consume";
		}

		// Non-pending record ⇒ stale refusal (FR-008 server-side).
		if (question.state === "resolved" || question.state === "abandoned" || question.state === "expired") {
			const notice = question.state === "expired" ? expiredNotice() : alreadyAnsweredNotice();
			await this.deps.faults.contain({ phase: "inbound-callback", updateId, toolCallId: record.toolCallId }, async () => {
				await this.deps.actions.notify(notice);
			});
			this.log(
				`rpiv-ask-user-question-telegram-bridge: consume stale raq callback toolCall=${record.toolCallId} q=${question.questionIndex} state=${question.state}`,
			);
			return "consume";
		}
		// A question that already has a recorded answer refuses a second one.
		if (question.answer !== undefined) {
			await this.deps.faults.contain({ phase: "inbound-callback", updateId, toolCallId: record.toolCallId }, async () => {
				await this.deps.actions.notify(alreadyAnsweredNotice());
			});
			this.log(
				`rpiv-ask-user-question-telegram-bridge: consume answered raq callback toolCall=${record.toolCallId} q=${question.questionIndex}`,
			);
			return "consume";
		}

		const target: ParsedCallbackTarget = {
			toolCallId: record.toolCallId,
			questionIndex: question.questionIndex,
			token: question.token,
		};
		this.log(
			`rpiv-ask-user-question-telegram-bridge: consume raq callback toolCall=${record.toolCallId} q=${question.questionIndex} action=${parsed.action}`,
		);
		await this.deps.faults.contain({ phase: "inbound-callback", updateId, toolCallId: record.toolCallId }, async () => {
			if (parsed.action === "opt" && parsed.optionIndex !== undefined) {
				await this.deps.actions.optionTap(target, parsed.optionIndex);
			} else if (parsed.action === "send") {
				await this.deps.actions.submit(target);
			} else {
				await this.deps.actions.armText(target);
			}
		});
		return "consume";
	}

	private async handleText(updateId: number | undefined, text: string): Promise<TelegramUpdateHandlerVerdict> {
		const armed = this.deps.registry.armedTextQuestions();
		if (armed.length === 0) {
			// Zero armed questions ⇒ plain pass (normal conversation untouched).
			return "pass";
		}
		if (armed.length > 1) {
			// Ambiguous ⇒ refusal note listing candidates, never guessed.
			// Verdict stays "pass" per the contract's pass bucket; the note is
			// best-effort and contained.
			const candidates = armed.map(({ record, question }) => {
				const source = record.questions[question.questionIndex];
				const label = source?.header || source?.question || `question ${question.questionIndex + 1}`;
				return `${record.toolCallId} · ${label}`;
			});
			await this.deps.faults.contain({ phase: "inbound-text", updateId }, async () => {
				await this.deps.actions.notify(ambiguousTextRefusal(candidates));
			});
			this.log(`rpiv-ask-user-question-telegram-bridge: ambiguous armed text refused update=${updateId ?? "-"} armed=${armed.length}`);
			return "pass";
		}
		const { record, question } = armed[0]!;
		this.log(
			`rpiv-ask-user-question-telegram-bridge: consume armed text toolCall=${record.toolCallId} q=${question.questionIndex}`,
		);
		const target: ParsedCallbackTarget = {
			toolCallId: record.toolCallId,
			questionIndex: question.questionIndex,
			token: question.token,
		};
		await this.deps.faults.contain({ phase: "inbound-text", updateId, toolCallId: record.toolCallId }, async () => {
			await this.deps.actions.textAnswer(target, text);
		});
		return "consume";
	}
}