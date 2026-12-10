/**
 * Containment wrapper (T007, FR-009 / Constitution I) — every listener and
 * handler in the bridge goes through `contain`/`recordFailure`; nothing is
 * rethrown into the event bus or telegram-reactive's dispatch chain, and the
 * host agent / workflow / questionnaire outcomes are never altered.
 *
 * Every failure produces exactly one log line with diagnosing context and
 * exactly one best-effort surfacing attempt through a surviving channel
 * (research D8). Never retried in a loop. `cause` carries only the error's
 * own message/class — never user message content.
 */

export interface ContainContext {
	/** Questionnaire identity when known (never chat-derived state). */
	toolCallId?: string;
	/** Telegram update/chat context when known. */
	chatId?: number;
	updateId?: number;
	/** Free-form diagnosing tag (e.g. "prompt", "verdict", "delivery"). */
	phase?: string;
}

export interface FaultDeps {
	/** Structured log sink (always invoked). */
	log: (line: string) => void;
	/**
	 * One best-effort delivery attempt through whatever channel survives
	 * (e.g. sendTelegramView instance scope). Returns whether it was delivered.
	 */
	trySurface: (noticeText: string) => Promise<boolean>;
}

/** Extract a cause string that never carries user message content. */
export function causeOf(err: unknown): string {
	if (err instanceof Error) return `${err.name}: ${err.message}`;
	return String(err);
}

function formatContext(context: ContainContext): string {
	const parts = [
		context.toolCallId !== undefined ? `toolCall=${context.toolCallId}` : undefined,
		context.updateId !== undefined ? `update=${context.updateId}` : undefined,
		context.chatId !== undefined ? `chat=${context.chatId}` : undefined,
		context.phase !== undefined ? `phase=${context.phase}` : undefined,
	]
		.filter((part) => part !== undefined)
		.join(" ");
	return parts.length > 0 ? parts : "no-context";
}

export class FaultContainment {
	private readonly deps: FaultDeps;
	/** Every recorded failure (inspection/tests). */
	readonly failures: Array<{ ts: number; context: ContainContext; cause: string; surfaced: boolean }> = [];

	constructor(deps: FaultDeps) {
		this.deps = deps;
	}

	static causeOf(err: unknown): string {
		return causeOf(err);
	}

	/**
	 * Record a non-throw failure (e.g. a structured `{ok:false}` result):
	 * log + exactly one surfacing attempt. Never throws.
	 */
	async recordFailure(context: ContainContext, cause: string, noticeText: string): Promise<void> {
		let surfaced = false;
		try {
			surfaced = await this.deps.trySurface(noticeText);
		} catch {
			surfaced = false; // the surfacing attempt itself failed — log-only, no retry loop
		}
		this.failures.push({ ts: Date.now(), context, cause, surfaced });
		this.deps.log(`rpiv-ask-user-question-telegram-bridge: failure (${formatContext(context)}) cause=${cause} surfaced=${surfaced}`);
	}

	/**
	 * Run `fn` under containment. On throw: log with diagnosing context, one
	 * best-effort surfacing attempt, return `undefined`. Nothing is rethrown —
	 * agent/workflow/questionnaire outcome is never altered (Constitution I).
	 */
	async contain<T>(context: ContainContext, fn: () => T | Promise<T>): Promise<T | undefined> {
		try {
			return await fn();
		} catch (err) {
			const cause = causeOf(err);
			const noticeText = `⚠ rpiv-ask-user-question-telegram-bridge error (${formatContext(context)}): ${cause}`;
			await this.recordFailure(context, cause, noticeText);
			return undefined;
		}
	}
}