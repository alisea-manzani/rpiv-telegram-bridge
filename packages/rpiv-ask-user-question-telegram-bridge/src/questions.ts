/**
 * PendingQuestionRegistry (T010) — data-model.md `PendingQuestionRegistry` /
 * `Questionnaire` / `Question`.
 *
 * Bridge-local, in-memory, keyed by questionnaire `toolCallId` — the primary
 * key is NEVER chat-derived (Constitution II). Per-question records carry a
 * stable 8-hex `token`: the ONLY identifier allowed in Telegram `callback_data`
 * (the token→toolCallId mapping lives here and nowhere else).
 *
 * State machine per question (data-model.md):
 *   pending → textArmed → (pending | resolved | abandoned | expired)
 *   pending → resolved | abandoned | expired
 * resolved | abandoned | expired are terminal; later inbounds are stale-refused.
 *
 * Capacity bound: ≤8 live questionnaires (FR-010 design bound). Overflow still
 * delivers; the oldest-expiry record is reclaimed (evicted) to make room.
 * Expiry timers are `unref`'d and cleared on any verdict (research D7).
 */

import { randomBytes } from "node:crypto";
import type { AskUserPromptQuestion } from "@juicesharp/rpiv-ask-user-question/events";
import type { TelegramDeliveryHandle } from "@carlitose86/pi-telegram-reactive/delivery";
import type { Attribution } from "./attribution-types.ts";

export type QuestionStateName = "pending" | "textArmed" | "resolved" | "abandoned" | "expired";

export type DeliveryState = "pending" | "delivered" | "delivery_failed";

/** The recorded resolution of one question (maps 1:1 to AskUserAnswerEntry). */
export interface AnsweredEntry {
	questionIndex: number;
	optionIndexes?: readonly number[];
	text?: string;
}

export interface QuestionRecord {
	/** 0-based index into the questionnaire's `questions`. */
	questionIndex: number;
	/** Stable opaque 8-hex token — the only callback_data identifier. */
	token: string;
	state: QuestionStateName;
	/** Chosen option indexes (multi-select accumulates; single-select overwrites). */
	selection: number[];
	/** True while "✏️ Type something" capture is armed (research D4). */
	textArmed: boolean;
	/** Telegram message id of this question's rendered message (edits). */
	messageId?: number;
	/** Per-question delivery attempts (max one re-delivery, FR-009). */
	deliveryAttempts?: number;
	/** Opaque delivery handle from sendTelegramView (editTelegramView input). */
	handle?: TelegramDeliveryHandle;
	/** The recorded answer once captured (before/after emit). */
	answer?: AnsweredEntry;
	/** Answering surface tag (data-model Key Entity: Answer `via`). */
	answeredVia?: "telegram_button" | "telegram_text" | "tui" | "expiry";
	/** Epoch ms when the resolution arrived at the bridge (data-model AnswerRecord `answeredAt`). */
	answeredAt?: number;
}

export interface QuestionnaireRecord {
	/** Primary key — upstream prompt event's toolCallId; never chat-derived. */
	toolCallId: string;
	/** Read-only projection of the upstream prompt payload (never mutated, I3). */
	questions: readonly AskUserPromptQuestion[];
	receivedAt: number;
	attribution: Attribution;
	deliveryState: DeliveryState;
	/** Delivery attempts so far (max one re-delivery, then give up — FR-009). */
	deliveryAttempts: number;
	questionsState: QuestionRecord[];
	/** Epoch ms when the wait bound elapses (D7); undefined until armed. */
	expiresAt?: number;
	/** True once an `answer-result { ok: true }` was observed (blocked discriminator). */
	sawVerdictOk: boolean;
	/** True once the all-or-nothing answer emit fired (I2: never twice). */
	answerEmitted: boolean;
}

export const CAPACITY_LIVE_QUESTIONNAIRES = 8;

const TOKEN_HEX_LENGTH = 8;
const TOKEN_PATTERN = /^[0-9a-f]{8}$/;

/** Stable 8-hex token; collision-checked against live tokens (T010/T011). */
export function generateToken(existing: ReadonlySet<string>, random: () => Buffer = () => randomBytes(4)): string {
	for (let attempt = 0; attempt < 32; attempt += 1) {
		const token = random().subarray(0, TOKEN_HEX_LENGTH / 2).toString("hex");
		if (TOKEN_PATTERN.test(token) && !existing.has(token)) return token;
	}
	// Deterministic fallback (astronomically unlikely path) — still 8-hex, still unique.
	let n = 0;
	while (existing.has(`${n.toString(16).padStart(7, "0")}f`)) n += 1;
	return `${n.toString(16).padStart(7, "0")}f`;
}

export interface RegistryDeps {
	/** Injection seam for tests (fake timers / fixed clock). */
	now?: () => number;
	capacity?: number;
	random?: () => Buffer;
	/** Eviction hook (logging). */
	onEvict?: (record: QuestionnaireRecord, reason: "capacity") => void;
}

export class PendingQuestionRegistry {
	private readonly deps: Required<Pick<RegistryDeps, "now" | "capacity">> & RegistryDeps;
	private readonly byToolCallId = new Map<string, QuestionnaireRecord>();
	private readonly tokenIndex = new Map<string, string>(); // token -> toolCallId
	private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(deps: RegistryDeps = {}) {
		this.deps = {
			now: deps.now ?? (() => Date.now()),
			capacity: deps.capacity ?? CAPACITY_LIVE_QUESTIONNAIRES,
			random: deps.random,
			onEvict: deps.onEvict,
		};
	}

	/** Bridge clock (epoch ms) — injectable for tests; stamps answer arrival times. */
	now(): number {
		return this.deps.now();
	}

	/** Live questionnaires (insertion order). */
	list(): readonly QuestionnaireRecord[] {
		return [...this.byToolCallId.values()];
	}

	get(toolCallId: string): QuestionnaireRecord | undefined {
		return this.byToolCallId.get(toolCallId);
	}

	/** Resolve a callback token to its live record + question (never chat-derived). */
	lookupToken(token: string): { record: QuestionnaireRecord; question: QuestionRecord } | undefined {
		const toolCallId = this.tokenIndex.get(token);
		if (toolCallId === undefined) return undefined;
		const record = this.byToolCallId.get(toolCallId);
		if (record === undefined) return undefined;
		const question = record.questionsState.find((q) => q.token === token);
		if (question === undefined) return undefined;
		return { record, question };
	}

	/** All question records currently armed for text capture (D4 ambiguity check). */
	armedTextQuestions(): Array<{ record: QuestionnaireRecord; question: QuestionRecord }> {
		const out: Array<{ record: QuestionnaireRecord; question: QuestionRecord }> = [];
		for (const record of this.byToolCallId.values()) {
			for (const question of record.questionsState) {
				if (question.textArmed && question.state === "textArmed") out.push({ record, question });
			}
		}
		return out;
	}

	/**
	 * Create the entry keyed by `toolCallId`. Idempotent: a repeated prompt for
	 * the same `toolCallId` (blocked{active:true} corroboration, T017) returns
	 * the existing record and registers nothing new.
	 */
	create(
		toolCallId: string,
		questions: readonly AskUserPromptQuestion[],
		attribution: Attribution,
	): QuestionnaireRecord {
		const existing = this.byToolCallId.get(toolCallId);
		if (existing !== undefined) return existing;

		// Capacity bound: overflow still delivers; oldest-expiry reclaims.
		while (this.byToolCallId.size >= this.deps.capacity) {
			const victim = this.oldestExpiryRecord();
			if (victim === undefined) break;
			this.evict(victim, "capacity");
		}

		const liveTokens = new Set(this.tokenIndex.keys());
		const record: QuestionnaireRecord = {
			toolCallId,
			questions,
			receivedAt: this.deps.now(),
			attribution,
			deliveryState: "pending",
			deliveryAttempts: 0,
			sawVerdictOk: false,
			answerEmitted: false,
			questionsState: questions.map((_, questionIndex) => {
				const token = generateToken(liveTokens, this.deps.random);
				liveTokens.add(token);
				return {
					questionIndex,
					token,
					state: "pending" as QuestionStateName,
					selection: [],
					textArmed: false,
				};
			}),
		};
		this.byToolCallId.set(toolCallId, record);
		for (const question of record.questionsState) this.tokenIndex.set(question.token, toolCallId);
		return record;
	}

	/**
	 * Reclaim a record (capacity overflow or expiry sweep). Clears its timer
	 * and token mappings — later inbounds for its tokens are stale/malformed
	 * and refused, never routed.
	 */
	evict(record: QuestionnaireRecord, reason: "capacity" | "expired"): void {
		this.clearExpiry(record.toolCallId);
		this.byToolCallId.delete(record.toolCallId);
		for (const question of record.questionsState) this.tokenIndex.delete(question.token);
		if (reason === "capacity") {
			this.deps.onEvict?.(record, reason);
		}
	}

	/** Arm the bounded-wait timer (FR-010/D7). Timers are `unref`'d. */
	armExpiry(record: QuestionnaireRecord, waitSeconds: number, onExpire: (record: QuestionnaireRecord) => void): void {
		this.clearExpiry(record.toolCallId);
		const ms = waitSeconds * 1000;
		record.expiresAt = this.deps.now() + ms;
		const timer = setTimeout(() => {
			this.expiryTimers.delete(record.toolCallId);
			onExpire(record);
		}, ms);
		timer.unref?.();
		this.expiryTimers.set(record.toolCallId, timer);
	}

	/** Clear the wait timer on any verdict (D7) or eviction. */
	clearExpiry(toolCallId: string): void {
		const timer = this.expiryTimers.get(toolCallId);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.expiryTimers.delete(toolCallId);
		}
		const record = this.byToolCallId.get(toolCallId);
		if (record !== undefined) record.expiresAt = undefined;
	}

	private oldestExpiryRecord(): QuestionnaireRecord | undefined {
		let oldest: QuestionnaireRecord | undefined;
		for (const record of this.byToolCallId.values()) {
			if (oldest === undefined) {
				oldest = record;
				continue;
			}
			const a = record.expiresAt ?? Number.MAX_SAFE_INTEGER;
			const b = oldest.expiresAt ?? Number.MAX_SAFE_INTEGER;
			// Oldest expiry first; ties break on earliest receivedAt.
			if (a < b || (a === b && record.receivedAt < oldest.receivedAt)) oldest = record;
		}
		return oldest;
	}
}