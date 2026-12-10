/**
 * Extension entry (T012/T017/T021/T024/T028 wiring) — Ask-User-Question over
 * Telegram.
 *
 * `session_start`: load config (V3 — re-read on session_start only); when
 * disabled/missing/unparseable register ZERO event listeners and ZERO update
 * handlers (contracts/config.md V4, question-event-contract I5, SC-005).
 * When enabled: wire the questionnaire lifecycle (`rpiv:ask-user:prompt` /
 * `blocked` / `answer-result`), inbound interception, and the optional
 * attribution tracker — every listener/handler under fault containment
 * (Constitution I). `session_shutdown`: dispose everything.
 *
 * Imports are limited to the allow-list of contracts/upstream-imports.md
 * (Constitution III): questionnaire `/events`, telegram-reactive
 * `/delivery` + `/updates`, host peer. rpiv-workflow is loaded dynamically
 * and only behind the attribution guard (FR-004).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	ASK_USER_PROMPT_EVENT,
	ASK_USER_BLOCKED_EVENT,
	ASK_USER_ANSWER_RESULT_EVENT,
} from "@juicesharp/rpiv-ask-user-question/events";
import type { AskUserPromptEventPayload } from "@juicesharp/rpiv-ask-user-question/events";
import { sendTelegramView, editTelegramView } from "@carlitose86/pi-telegram-reactive/delivery";
import type { TelegramDeliveryHandle, TelegramDeliveryResult } from "@carlitose86/pi-telegram-reactive/delivery";
import { loadAskUserTelegramConfig, resolveAgentDir } from "./config.ts";
import type { AskUserTelegramConfig } from "./config.ts";
import { FaultContainment } from "./faults.ts";
import { PendingQuestionRegistry } from "./questions.ts";
import type { QuestionnaireRecord } from "./questions.ts";
import { QuestionPresentation } from "./presentation.ts";
import { AnswerService } from "./answer.ts";
import { InboundInterception } from "./inbound.ts";
import type { InboundActions, ParsedCallbackTarget } from "./inbound.ts";
import { createAttributionTracker, NO_RUN_ATTRIBUTION_NOTE } from "./attribution.ts";
import type { AttributionTracker } from "./attribution.ts";

/** Injection seams for tests (fake telegram bus / update handler registry). */
export interface BridgeIo {
	sendView?: typeof sendTelegramView;
	editView?: typeof editTelegramView;
	/** Inter-extension event bus (pi.events). */
	events: {
		on: (channel: string, handler: (payload: unknown) => void | Promise<void>) => (() => void) | void;
		emit: (channel: string, payload: unknown) => void | Promise<void>;
	};
}

export interface AskUserBridgeWiring {
	dispose: () => void;
	config: AskUserTelegramConfig;
	registry: PendingQuestionRegistry;
	attribution: AttributionTracker;
}

export interface CreateSessionOpts extends BridgeIo {
	agentDir?: string;
	log: (line: string) => void;
	registerUpdateHandler?: (handler: (update: unknown) => unknown) => () => void;
	/** Injection seam (tests): attribution tracker factory; defaults to the real dynamic-import-guarded tracker. */
	createAttribution?: () => Promise<AttributionTracker>;
}

/** One best-effort Telegram notice through the configured profile's instance scope. */
async function trySurfaceNotice(sendView: typeof sendTelegramView, text: string): Promise<boolean> {
	const result = await sendView({ text, parseMode: "plain" }, { scope: { kind: "instance" } });
	return result.ok;
}

/**
 * Deliver every question of a questionnaire (T017). Failure policy
 * (FR-009/SC-003): `delivery_failed` state + one logged diagnostic +
 * best-effort notice; ONE re-delivery attempt max per question, then give up
 * silently — the questionnaire stays fully TUI-answerable.
 */
async function deliverQuestionnaire(
	record: QuestionnaireRecord,
	presentation: QuestionPresentation,
	faults: FaultContainment,
	log: (line: string) => void,
): Promise<void> {
	let allDelivered = true;
	for (const question of record.questionsState) {
		let result: TelegramDeliveryResult<TelegramDeliveryHandle> | undefined;
		// Max one re-delivery attempt per question (FR-009: no retry storm).
		for (; (question.deliveryAttempts ?? 0) < 2; ) {
			const attemptsBefore = question.deliveryAttempts ?? 0;
			question.deliveryAttempts = attemptsBefore + 1;
			result = await presentation.deliverQuestion(record, question);
			if (result.ok) break;
			log(
				`rpiv-ask-user-question-telegram-bridge: delivery failed toolCall=${record.toolCallId} q=${question.questionIndex} reason=${result.reason} attempt=${attemptsBefore + 1}`,
			);
		}
		if (result === undefined || !result.ok) {
			allDelivered = false;
			await faults.recordFailure(
				{ toolCallId: record.toolCallId, phase: "delivery" },
				result === undefined ? "no delivery attempt recorded" : `delivery refused: ${result.reason}`,
				`⚠ a question could not be delivered to Telegram — answer it in the terminal instead.`,
			);
			log(`rpiv-ask-user-question-telegram-bridge: giving up delivery toolCall=${record.toolCallId} q=${question.questionIndex} (TUI-answerable)`);
		}
	}
	record.deliveryState = allDelivered ? "delivered" : "delivery_failed";
}

/**
 * Build the session wiring. Returns `undefined` (and registers NOTHING) when
 * the config is missing/disabled/invalid — behavior indistinguishable from
 * the unmodified host (SC-005, V4, I5).
 */
export async function createAskUserBridgeSession(opts: CreateSessionOpts): Promise<AskUserBridgeWiring | undefined> {
	const agentDir = opts.agentDir ?? resolveAgentDir();
	// Config gate (V3/V4): re-read on session_start; disabled ⇒ zero listeners.
	const { config, diagnostic, warnings } = loadAskUserTelegramConfig(agentDir);
	for (const warning of warnings) opts.log(`rpiv-ask-user-question-telegram-bridge: ${warning}`);
	if (config === null) {
		if (diagnostic !== undefined) opts.log(diagnostic);
		return undefined;
	}

	const sendView = opts.sendView ?? sendTelegramView;
	const editView = opts.editView ?? editTelegramView;
	const faults = new FaultContainment({
		log: (line) => opts.log(line),
		trySurface: async (noticeText) => trySurfaceNotice(sendView, noticeText),
	});

	const registry = new PendingQuestionRegistry();
	const presentation = new QuestionPresentation({ labels: config.labels, sendView, editView, log: opts.log });
	const answer = new AnswerService({ registry, emit: (channel, payload) => opts.events.emit(channel, payload), presentation, log: opts.log });

	// Attribution: optional rpiv-workflow behind a dynamic-import guard (D6/FR-004).
	// The tracker promise resolves asynchronously; prompt handlers await it so
	// a prompt racing the import still gets best-effort attribution.
	const attributionPromise = (opts.createAttribution ?? createAttributionTracker)({ log: opts.log });

	const actions: InboundActions = {
		optionTap: async (target: ParsedCallbackTarget, optionIndex: number) => {
			await answer.optionTap(target.toolCallId, target.questionIndex, optionIndex);
		},
		submit: async (target: ParsedCallbackTarget) => {
			await answer.submit(target.toolCallId, target.questionIndex);
		},
		armText: async (target: ParsedCallbackTarget) => {
			answer.armText(target.toolCallId, target.questionIndex);
			const found = registry.get(target.toolCallId)?.questionsState.find((q) => q.questionIndex === target.questionIndex);
			if (found !== undefined) await presentation.applyArmedEdit(registry.get(target.toolCallId)!, found);
		},
		textAnswer: async (target: ParsedCallbackTarget, text: string) => {
			await answer.textAnswer(target.toolCallId, target.questionIndex, text);
		},
		notify: async (text: string) => presentation.notice(text),
	};

	const inbound = new InboundInterception({
		registry,
		faults,
		actions,
		register: opts.registerUpdateHandler,
		log: opts.log,
	});

	const disposers: Array<() => void> = [];

	// Prompt flow (T017): contained; prompts without toolCallId logged+ignored.
	disposers.push(
		subscribe(opts.events, ASK_USER_PROMPT_EVENT, async (payload) => {
			await faults.contain({ phase: "prompt" }, async () => {
				if (typeof payload !== "object" || payload === null) {
					opts.log("rpiv-ask-user-question-telegram-bridge: malformed prompt payload ignored");
					return;
				}
				const prompt = payload as AskUserPromptEventPayload;
				const toolCallId = prompt.toolCallId;
				if (typeof toolCallId !== "string" || toolCallId.length === 0) {
					// An answer could never name it — logged and ignored.
					opts.log("rpiv-ask-user-question-telegram-bridge: prompt without toolCallId ignored");
					return;
				}
				if (!Array.isArray(prompt.questions) || prompt.questions.length === 0) {
					opts.log(`rpiv-ask-user-question-telegram-bridge: prompt without questions ignored toolCall=${toolCallId}`);
					return;
				}
				// Create the record SYNCHRONOUSLY (bug
				// when-press-button-via-telegram-answer): `blocked{active:true}`
				// is emitted right after the prompt event, so the record must
				// exist before the first await — otherwise the blocked handler
				// logs "prompt event missed" noise and a fast Telegram answer
				// arriving in that window would hit an empty registry.
				const record = registry.create(toolCallId, prompt.questions, {
					kind: "session",
					note: NO_RUN_ATTRIBUTION_NOTE,
				});
				if (record.deliveryState !== "pending") return; // idempotent on toolCallId
				// Stamp best-effort run attribution before delivery (display
				// metadata only, never routing — attribution-types.ts). The
				// tracker is normally already resolved: session wiring awaits
				// it before session_start completes, so prompts never arrive
				// while the dynamic import is still pending.
				record.attribution = (await attributionPromise).current();
				registry.armExpiry(record, config.waitSeconds, (expired) => {
					void faults.contain({ toolCallId, phase: "expiry" }, () => answer.handleExpiry(expired));
				});
				await deliverQuestionnaire(record, presentation, faults, opts.log);
			});
		}),
	);

	// Lifecycle corroboration + verdict handling (T017/T024) — contained.
	disposers.push(
		subscribe(opts.events, ASK_USER_BLOCKED_EVENT, async (payload) => {
			await faults.contain({ phase: "blocked" }, () => answer.handleBlocked(payload));
		}),
	);
	disposers.push(
		subscribe(opts.events, ASK_USER_ANSWER_RESULT_EVENT, async (payload) => {
			await faults.contain({ phase: "verdict" }, () => answer.handleAnswerResult(payload));
		}),
	);

	// Inbound interception (T015) — its own containment per update.
	disposers.push(inbound.register());

	const attribution = await attributionPromise;

	return {
		config,
		registry,
		attribution,
		dispose: () => {
			for (const dispose of disposers.splice(0)) {
				try {
					dispose();
				} catch {
					// Disposal is best-effort; never throws into the host.
				}
			}
			attribution.dispose();
			// Clear all wait timers (FR-010 timers are unref'd; belt and braces).
			for (const record of registry.list()) registry.clearExpiry(record.toolCallId);
		},
	};
}

function subscribe(
	events: BridgeIo["events"],
	channel: string,
	handler: (payload: unknown) => Promise<void>,
): () => void {
	const unsubscribe = events.on(channel, (payload) => {
		void handler(payload);
	});
	return unsubscribe ?? (() => {});
}

/** Extension entry: config-gated wiring on session_start, disposal on shutdown. */
export default function askUserTelegramBridgeExtension(pi: ExtensionAPI): void {
	let wiring: AskUserBridgeWiring | undefined;
	const log = (line: string): void => {
		console.error(line);
	};

	pi.on("session_start", async () => {
		wiring = await createAskUserBridgeSession({
			log,
			events: {
				on: (channel, handler) => {
					pi.events.on(channel, handler);
				},
				emit: (channel, payload) => {
					pi.events.emit(channel, payload);
				},
			},
		});
	});

	pi.on("session_shutdown", async () => {
		wiring?.dispose();
		wiring = undefined;
	});
}