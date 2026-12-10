/**
 * Attribution header formatting (T008, FR-011/FR-012) —
 * contracts/telegram-surface.md "Message format".
 *
 * Stage-scoped: `[rpiv | <workflow> | run <runId8> | stage <stageNumber>:<name>]`
 * Run-scoped:  `[rpiv | <workflow> | run <runId8>]`
 *
 * `runId8` = first 8 chars of runId — display only; never a routing,
 * persistence, or matching key (Constitution II).
 */

export interface StageIdentity {
	name: string;
	stageNumber: number;
	skill?: string;
}

export interface AttributionTriple {
	workflow: string;
	runId: string;
	runName?: string;
}

/** First 8 chars of runId — human-facing display only. */
export function runId8(runId: string): string {
	return runId.slice(0, 8);
}

/** The workflow label, augmented by runName when set (FR-011). */
export function workflowLabel({ workflow, runName }: AttributionTriple): string {
	return runName ? `${workflow} (${runName})` : workflow;
}

/**
 * Build the authored attribution header. Pass `stage` for stage-scoped
 * headers; omit it for run-scoped headers.
 */
export function attributionHeader(
	attribution: AttributionTriple,
	stage?: StageIdentity,
): string {
	const label = workflowLabel(attribution);
	const base = `[rpiv | ${label} | run ${runId8(attribution.runId)}`;
	if (stage === undefined) return `${base}]`;
	return `${base} | stage ${stage.stageNumber}:${stage.name}]`;
}

/** Terminal notices (FR-012). */
export type TerminalNoticeKind = "completed" | "cancelled" | "failed" | "ended";

export function terminalNotice(kind: TerminalNoticeKind, cause?: string): string {
	switch (kind) {
		case "completed":
			return "✅ run completed";
		case "cancelled":
			return "⛔ run cancelled";
		case "failed":
			return `❌ run failed: ${cause ?? "unknown cause"}`;
		case "ended":
			return "⏹ run ended (bridge restarted)";
	}
}

/**
 * Compose a full outbound body: attribution header + rendered event body.
 * The bridge never truncates — chunking is the delivery layer's job.
 */
export function composeMessage(
	attribution: AttributionTriple,
	stage: StageIdentity | undefined,
	body: string,
): string {
	const header = attributionHeader(attribution, stage);
	return body.length > 0 ? `${header}\n${body}` : header;
}