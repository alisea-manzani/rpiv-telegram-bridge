/**
 * Shared fake-IO harness for integration tests: fake `pi.events` bus, fake
 * telegram delivery membrane, and an in-memory update-handler registry
 * (contracts/question-event-contract.md; T013).
 */

import { vi } from "vitest";
import type { TelegramDeliveryView, TelegramDeliveryHandle, TelegramDeliveryResult } from "@carlitose86/pi-telegram-reactive/delivery";

export interface SentView {
	view: TelegramDeliveryView;
	options: { scope: { kind: string } };
}

export interface EditedView {
	handle: TelegramDeliveryHandle;
	view: TelegramDeliveryView;
}

export class FakeBus {
	readonly emissions: Array<{ channel: string; payload: unknown }> = [];
	private readonly handlers = new Map<string, Array<(payload: unknown) => void | Promise<void>>>();

	on(channel: string, handler: (payload: unknown) => void | Promise<void>): () => void {
		const list = this.handlers.get(channel) ?? [];
		list.push(handler);
		this.handlers.set(channel, list);
		return () => {
			const idx = list.indexOf(handler);
			if (idx >= 0) list.splice(idx, 1);
		};
	}

	async emit(channel: string, payload: unknown): Promise<void> {
		this.emissions.push({ channel, payload });
		const list = this.handlers.get(channel) ?? [];
		for (const handler of [...list]) {
			await handler(payload);
		}
		// The session wiring voids its async handler promises (pi.events has a
		// void handler signature) — drain so assertions observe settled state.
		// Microtask drain covers the promise-only chains; the macrotask ticks
		// additionally cover real dynamic imports — but ONLY under real timers
		// (fake-timer suites fake setImmediate too, which would hang the drain;
		// those suites inject a synchronous attribution tracker instead).
		for (let i = 0; i < 100; i += 1) {
			await Promise.resolve();
		}
		if (!vi.isFakeTimers()) {
			for (let i = 0; i < 8; i += 1) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		}
	}

	handlerCount(channel: string): number {
		return (this.handlers.get(channel) ?? []).length;
	}
}

export interface FakeTelegram {
	sent: SentView[];
	edited: EditedView[];
	/** Fail the next N send attempts (fault injection). */
	failSends: number;
	/** Fail the next N edit attempts (fault injection). */
	failEdits: number;
	/** Throw on every send (disconnected-client style fault injection). */
	throwSends: boolean;
	/** Throw on every edit (fault injection). */
	throwEdits: boolean;
	sendView: (view: TelegramDeliveryView, options: { scope: { kind: string } }) => Promise<TelegramDeliveryResult<TelegramDeliveryHandle>>;
	editView: (handle: TelegramDeliveryHandle, view: TelegramDeliveryView) => Promise<TelegramDeliveryResult<TelegramDeliveryHandle>>;
	makeHandle(messageId: number): TelegramDeliveryHandle;
}

export function createFakeTelegram(): FakeTelegram {
	const fake: FakeTelegram = {
		sent: [],
		edited: [],
		failSends: 0,
		failEdits: 0,
		throwSends: false,
		throwEdits: false,
		async sendView(view, options) {
			if (fake.throwSends) throw new Error("ECONNRESET: telegram API exploded");
			if (fake.failSends > 0) {
				fake.failSends -= 1;
				return { ok: false, reason: "target-unavailable", message: "fake: target unavailable" };
			}
			const messageId = fake.sent.length + 100;
			fake.sent.push({ view, options });
			return { ok: true, value: fake.makeHandle(messageId) };
		},
		async editView(handle, view) {
			if (fake.throwEdits) throw new Error("message-to-delete not found");
			if (fake.failEdits > 0) {
				fake.failEdits -= 1;
				return { ok: false, reason: "message-unavailable", message: "fake: message unavailable" };
			}
			fake.edited.push({ handle, view });
			return { ok: true, value: handle };
		},
		makeHandle(messageId: number): TelegramDeliveryHandle {
			return {
				target: { chatId: -1 },
				messageIds: [messageId],
				generation: "fake",
			} as unknown as TelegramDeliveryHandle;
		},
	};
	return fake;
}

export type UpdateHandler = (update: unknown) => unknown;

export interface FakeUpdateRegistry {
	handlers: UpdateHandler[];
	register: (handler: UpdateHandler) => () => void;
	dispatch: (update: unknown) => Promise<unknown>;
}

export function createFakeUpdateRegistry(): FakeUpdateRegistry {
	const registry: FakeUpdateRegistry = {
		handlers: [],
		register(handler) {
			registry.handlers.push(handler);
			return () => {
				const idx = registry.handlers.indexOf(handler);
				if (idx >= 0) registry.handlers.splice(idx, 1);
			};
		},
		async dispatch(update) {
			let verdict: unknown = "pass";
			for (const handler of [...registry.handlers]) {
				const result = await handler(update);
				if (result === "consume") {
					verdict = "consume";
					break;
				}
			}
			return verdict;
		},
	};
	return registry;
}

let updateIdCounter = 1000;

/** Callback-query update with a unique update_id. */
export function callbackUpdate(data: string, updateId?: number): Record<string, unknown> {
	return { update_id: updateId ?? (updateIdCounter += 1), callback_query: { id: `cb-${updateIdCounter}`, data } };
}

/** Plain-text message update with a unique update_id. */
export function textUpdate(text: string, updateId?: number): Record<string, unknown> {
	return { update_id: updateId ?? (updateIdCounter += 1), message: { chat: { id: -1, type: "private" }, text } };
}

export function promptPayload(overrides: {
	toolCallId?: string;
	questionCount?: number;
	multiSelect?: boolean;
	optionCount?: number;
} = {}): Record<string, unknown> {
	const questionCount = overrides.questionCount ?? 1;
	const optionCount = overrides.optionCount ?? 3;
	const questions = Array.from({ length: questionCount }, (_, qi) => ({
		question: `Question ${qi + 1} text?`,
		header: `Q${qi + 1}`,
		multiSelect: overrides.multiSelect === true,
		options: Array.from({ length: optionCount }, (_, oi) => ({
			label: `Option ${String.fromCharCode(65 + oi)}`,
			description: `desc ${oi}`,
			hasPreview: false,
		})),
	}));
	const payload: Record<string, unknown> = { questions };
	if (overrides.toolCallId !== undefined) payload.toolCallId = overrides.toolCallId;
	return payload;
}

/** Temporary agent dir with an enabled config (waitSeconds default). */
export async function makeEnabledAgentDir(waitSeconds = 1800): Promise<string> {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = mkdtempSync(path.join(os.tmpdir(), "rau-int-"));
	writeFileSync(
		path.join(dir, "rpiv-ask-user-telegram.json"),
		JSON.stringify({ enabled: true, waitSeconds }),
	);
	return dir;
}