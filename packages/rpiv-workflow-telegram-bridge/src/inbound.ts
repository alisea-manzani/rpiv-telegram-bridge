/**
 * Inbound interception (T019/T020, US2 — FR-003) —
 * contracts/telegram-surface.md "Inbound".
 *
 * `registerTelegramUpdateHandler()` from `.../updates`: inspect
 * `update.message?.message_thread_id` against live bindings' resolved
 * `target.threadId`; only exact matches are `"consume"`d — everything else
 * returns `"pass"` unconditionally (main-conversation traffic untouched).
 *
 * Handlers return promptly; processing is handed to an async queue bounded by
 * the execution fence (`signal`, `generation`, `assertCurrent()`); a stale
 * generation aborts silently with no delivery. Dedup key: `updateId`.
 *
 * Command grammar (plain text, v1): `/cancel [runId8]`, `/status`,
 * `/start <name>`, free text (resume-continue on terminal, status note on
 * running). FR-003 disambiguation under instance-thread multiplexing.
 */

import {
	registerTelegramUpdateHandler as defaultRegisterTelegramUpdateHandler,
} from "@carlitose86/pi-telegram-reactive/updates";
import type {
	TelegramUpdateExecutionFence,
	TelegramUpdateHandler,
	TelegramUpdateHandlerVerdict,
} from "@carlitose86/pi-telegram-reactive/updates";
import type { BindingRegistry, WorkflowRunBinding } from "./registry.ts";
import type { FaultContainment, FailureContext } from "./faults.ts";
import type { RunControl } from "./control.ts";
import { runId8 } from "./labels.ts";
import { TERMINAL_STATES } from "./registry.ts";

export type RegisterUpdateHandlerFn = typeof defaultRegisterTelegramUpdateHandler;

/** Minimal inbound update shape the bridge reads (updates arrive as `unknown`). */
export interface RawInboundMessage {
	chat?: { id?: number };
	message_thread_id?: number;
	text?: string;
}

export interface RawInboundUpdate {
	message?: RawInboundMessage;
}

export type InboundIntent =
	| "cancel"
	| "cancel-identified"
	| "resume-continue"
	| "status"
	| "start"
	| "ignored";

export interface ParsedCommand {
	intent: InboundIntent;
	/** Token after `/cancel` (a runId8) or after `/start` (a workflow name). */
	token?: string;
	/** Free text carried by a `resume-continue` intent. */
	text?: string;
}

/** Parse the v1 command grammar (plain text only). */
export function parseCommand(text: string): ParsedCommand {
	const trimmed = text.trim();
	if (trimmed === "/cancel") return { intent: "cancel" };
	if (trimmed.startsWith("/cancel ")) {
		return { intent: "cancel-identified", token: trimmed.slice("/cancel ".length).trim() };
	}
	if (trimmed === "/status") return { intent: "status" };
	if (trimmed.startsWith("/start ")) {
		return { intent: "start", token: trimmed.slice("/start ".length).trim() };
	}
	if (trimmed.length === 0) return { intent: "ignored" };
	return { intent: "resume-continue", text: trimmed };
}

/** Bindings whose resolved `target.threadId` exactly matches (routing rule 1). */
export function bindingsForThread(
	registry: BindingRegistry,
	threadId: number | undefined,
	chatId: number | undefined,
): WorkflowRunBinding[] {
	if (threadId === undefined) return [];
	const out: WorkflowRunBinding[] = [];
	for (const binding of registry.list()) {
		const target = binding.target;
		if (target === undefined || target.threadId !== threadId) continue;
		if (chatId !== undefined && target.chatId !== chatId) continue;
		out.push(binding);
	}
	return out;
}

/**
 * FR-003 disambiguation: bridge-spawned RUNNING bindings on the thread.
 * Unqualified `/cancel` needs exactly one; `/cancel <runId8>` resolves to
 * exactly the identified one.
 */
export function cancellableCandidates(bindings: WorkflowRunBinding[]): WorkflowRunBinding[] {
	return bindings.filter((b) => b.origin === "bridge-spawned" && b.state === "running");
}

export interface InboundDeps {
	registry: BindingRegistry;
	faults: FaultContainment;
	control: RunControl;
	register?: RegisterUpdateHandlerFn;
	log?: (line: string) => void;
}

export class InboundInterception {
	private readonly deps: InboundDeps;
	private readonly log: (line: string) => void;
	private readonly seenUpdateIds = new Set<number>();
	private disposeFn: (() => void) | undefined;
	/** Serialized async processing queue (bounded by the execution fence). */
	private queue: Promise<void> = Promise.resolve();

	/** Resolve once all queued inbound processing has settled (tests/drain). */
	whenIdle(): Promise<void> {
		return this.queue;
	}
	/** Test/inspection hook: messages queued for processing. */
	readonly processed: Array<{ updateId: number; intent: InboundIntent; runId?: string }> = [];

	constructor(deps: InboundDeps) {
		this.deps = deps;
		this.log = deps.log ?? (() => {});
	}

	register(): () => void {
		const register = this.deps.register ?? defaultRegisterTelegramUpdateHandler;
		this.disposeFn = register((update, execution) => {
			// FR-006: the top-level wrapper carries whatever diagnostic context
			// the raw update exposes (threadId) — never an empty context.
			const raw = update as RawInboundUpdate | undefined;
			const threadId = raw?.message?.message_thread_id;
			const context: FailureContext = threadId !== undefined ? { threadId } : {};
			return this.deps.faults.contain(context, () => this.handle(update, execution));
		});
		return () => this.dispose();
	}

	dispose(): void {
		this.disposeFn?.();
		this.disposeFn = undefined;
	}

	private isDuplicate(updateId: number): boolean {
		if (this.seenUpdateIds.has(updateId)) return true;
		this.seenUpdateIds.add(updateId);
		// Bound the dedup set (memory-only).
		if (this.seenUpdateIds.size > 500) {
			const oldest = this.seenUpdateIds.values().next();
			if (!oldest.done) this.seenUpdateIds.delete(oldest.value);
		}
		return false;
	}

	handle(
		update: unknown,
		execution?: TelegramUpdateExecutionFence,
	): Promise<TelegramUpdateHandlerVerdict> {
		const raw = update as RawInboundUpdate | undefined;
		const message = raw?.message;
		if (message === undefined) return Promise.resolve("pass");
		const threadId = message.message_thread_id;
		const chatId = message.chat?.id;
		const text = message.text;
		// T036: the dedup key is fence-provided; when the execution fence is
		// absent there is no stable identity to dedup on, so dedup is BYPASSED
		// rather than sharing a `-1` bucket that would mark the first matched
		// update seen and every later fence-less update as duplicates.
		const updateId = execution?.updateId;

		if (threadId === undefined || text === undefined) return Promise.resolve("pass");
		const matches = bindingsForThread(this.deps.registry, threadId, chatId);
		if (matches.length === 0) return Promise.resolve("pass"); // unknown thread ⇒ pass

		if (updateId !== undefined && this.isDuplicate(updateId)) return Promise.resolve("pass");

		const parsed = parseCommand(text);
		// Auditability: every "consume" logged with runId + intent (rule 6).
		for (const binding of matches) {
			this.log(`rpiv-telegram-bridge: consume update ${updateId ?? "-"} runId=${binding.runId} intent=${parsed.intent}`);
		}
		this.processed.push({
			updateId: updateId ?? -1,
			intent: parsed.intent,
			runId: matches[0]?.runId,
		});
		// Hand off to the async queue; stale generation aborts silently.
		this.queue = this.queue.then(() =>
			this.deps.faults.contain(
				{ runId: matches[0]?.runId, workflow: matches[0]?.workflow, threadId },
				async () => {
					if (execution !== undefined && !execution.isCurrent()) return; // stale ⇒ no delivery
					await this.process(parsed, matches, threadId, chatId);
				},
			),
		);
		return Promise.resolve("consume");
	}

	private async process(
		parsed: ParsedCommand,
		matches: WorkflowRunBinding[],
		threadId: number,
		chatId: number | undefined,
	): Promise<void> {
		const control = this.deps.control;
		const target = { chatId: chatId ?? matches[0]!.target?.chatId ?? 0, threadId };

		switch (parsed.intent) {
			case "cancel": {
				const candidates = cancellableCandidates(matches);
				if (candidates.length === 0) {
					await control.reply(matches[0]!.workflow, matches[0]!.runId, target, "this run was not started by the bridge; cancellation is unavailable");
					return;
				}
				if (candidates.length > 1) {
					// FR-003: ambiguous unqualified /cancel ⇒ clarify, cancel nothing.
					const list = candidates
						.map((c) => `- ${runId8(c.runId)} | ${c.workflow}${c.runName !== undefined ? ` (${c.runName})` : ""}`)
						.join("\n");
					await control.reply(
						matches[0]!.workflow,
						matches[0]!.runId,
						target,
						`⚠ multiple bridge-spawned runs are live on this thread — be specific:\n${list}\nuse /cancel <runId8>`,
					);
					return;
				}
				control.cancelRun(candidates[0]!.runId);
				await control.reply(candidates[0]!.workflow, candidates[0]!.runId, target, `⛔ cancellation requested for run ${runId8(candidates[0]!.runId)}`);
				return;
			}
			case "cancel-identified": {
				const candidates = cancellableCandidates(matches);
				const token = parsed.token ?? "";
				const identified = candidates.find((c) => runId8(c.runId) === token);
				if (identified === undefined) {
					await control.reply(matches[0]!.workflow, matches[0]!.runId, target, `⚠ no bridge-spawned running run on this thread matches "/cancel ${token}" — nothing cancelled`);
					return;
				}
				control.cancelRun(identified.runId);
				await control.reply(identified.workflow, identified.runId, target, `⛔ cancellation requested for run ${runId8(identified.runId)}`);
				return;
			}
			case "status": {
				for (const binding of matches) {
					await control.reply(binding.workflow, binding.runId, target, control.statusReply(binding));
				}
				return;
			}
			case "start": {
				const name = parsed.token ?? "";
				if (name.length === 0) {
					await control.reply(matches[0]!.workflow, matches[0]!.runId, target, "⚠ usage: /start <workflow-name>");
					return;
				}
				const outcome = await control.handleStart(name, String(chatId ?? ""));
				await control.reply(matches[0]!.workflow, matches[0]!.runId, target, outcome.reply);
				return;
			}
			case "resume-continue": {
				const text = parsed.text ?? "";
				for (const binding of matches) {
					if (TERMINAL_STATES.includes(binding.state)) {
						const outcome = await control.handleResumeContinuation(binding, text);
						await control.reply(binding.workflow, binding.runId, target, outcome.reply);
					} else {
						// Running binding: status note — no live injection (Gap G2).
						await control.reply(
							binding.workflow,
							binding.runId,
							target,
							"ℹ run is live; live injection into a running workflow is unavailable (documented upstream gap) — use /cancel if the run was bridge-spawned",
						);
					}
				}
				return;
			}
			case "ignored":
				return;
		}
	}
}

export type { TelegramUpdateHandler };