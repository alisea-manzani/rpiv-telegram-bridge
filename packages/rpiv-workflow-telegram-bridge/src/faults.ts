/**
 * Containment wrapper (T007, FR-005/FR-006) — data-model.md `FailureRecord`
 * and contracts/telegram-surface.md "Failure surfacing".
 *
 * The wrapper is the ONLY code path allowed to swallow bridge errors, and it
 * rethrows nothing into upstream code. Every failure produces exactly one
 * FailureRecord and attempts exactly one best-effort Telegram notice through
 * a different scope (target→instance fallback). Never retried in a loop.
 *
 * `cause` never includes user message content — only the error's own
 * message/class.
 */

export type FailureSink = "log" | "telegram" | "both" | "dropped";

export interface FailureRecord {
	ts: string;
	runId?: string;
	workflow?: string;
	stage?: string;
	threadId?: number;
	/** Error message/class — never user message content. */
	cause: string;
	/** Whether a best-effort Telegram notice was delivered. */
	surfaced: boolean;
	sink: FailureSink;
}

export interface FailureContext {
	runId?: string;
	workflow?: string;
	stage?: string;
	threadId?: number;
}

export interface FaultDeps {
	/** Structured log line sink (always invoked). */
	log: (record: FailureRecord) => void;
	/**
	 * One best-effort Telegram notice attempt. Implementations try the
	 * fallback scope (target→instance) ONCE. Returns whether a notice was
	 * delivered.
	 */
	trySurface: (record: FailureRecord, noticeText: string) => Promise<boolean>;
	now?: () => Date;
}

/** Extract a cause string that never carries user message content. */
export function causeOf(err: unknown): string {
	if (err instanceof Error) return `${err.name}: ${err.message}`;
	return String(err);
}

export class FaultContainment {
	private readonly deps: FaultDeps;
	readonly records: FailureRecord[] = [];

	constructor(deps: FaultDeps) {
		this.deps = deps;
	}

	/** Extract a cause string that never carries user message content. */
	static causeOf(err: unknown): string {
		return causeOf(err);
	}

	private buildRecord(context: FailureContext, cause: string): FailureRecord {
		const ts = (this.deps.now ?? (() => new Date()))().toISOString();
		const record: FailureRecord = {
			ts,
			cause,
			surfaced: false,
			sink: "dropped",
		};
		if (context.runId !== undefined) record.runId = context.runId;
		if (context.workflow !== undefined) record.workflow = context.workflow;
		if (context.stage !== undefined) record.stage = context.stage;
		if (context.threadId !== undefined) record.threadId = context.threadId;
		return record;
	}

	/**
	 * Record a non-throw failure (e.g. structured `{ok:false}` delivery
	 * result): create the FailureRecord, attempt exactly one fallback-scope
	 * notice, log it. Never throws; never retries in a loop.
	 */
	async recordFailure(
		context: FailureContext,
		cause: string,
		noticeText: string,
	): Promise<FailureRecord> {
		const record = this.buildRecord(context, cause);
		let surfaced = false;
		try {
			surfaced = await this.deps.trySurface(record, noticeText);
		} catch {
			surfaced = false;
		}
		record.surfaced = surfaced;
		record.sink = surfaced ? "both" : "dropped";
		this.records.push(record);
		this.deps.log(record);
		return record;
	}

	/**
	 * Run `fn` under containment. On throw: create a FailureRecord, attempt
	 * exactly one fallback-scope notice, log it, and return `undefined`.
	 * Nothing is rethrown — workflow outcome is never altered (Constitution I).
	 */
	async contain<T>(context: FailureContext, fn: () => T | Promise<T>): Promise<T | undefined> {
		try {
			return await fn();
		} catch (err) {
			const record = this.buildRecord(context, causeOf(err));
			let surfaced = false;
			try {
				surfaced = await this.deps.trySurface(record, formatFailureNotice(record));
			} catch {
				// The surfacing attempt itself failed — log-only, no retry loop.
				surfaced = false;
			}
			record.surfaced = surfaced;
			record.sink = surfaced ? "both" : "dropped";
			this.records.push(record);
			this.deps.log(record);
			return undefined;
		}
	}
}

export function formatFailureNotice(record: FailureRecord): string {
	const where = [
		record.runId !== undefined ? `run ${record.runId.slice(0, 8)}` : undefined,
		record.workflow !== undefined ? `workflow ${record.workflow}` : undefined,
		record.stage !== undefined ? `stage ${record.stage}` : undefined,
	]
		.filter((part) => part !== undefined)
		.join(" | ");
	const head = where.length > 0 ? `⚠ bridge error (${where})` : "⚠ bridge error";
	return `${head}: ${record.cause}`;
}