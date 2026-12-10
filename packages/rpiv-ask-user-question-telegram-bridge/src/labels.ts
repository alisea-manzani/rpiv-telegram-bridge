/**
 * Display strings only (T006) — no logic, no state. Every user-visible line
 * the bridge renders or sends goes through here so the wording stays in one
 * place (labels customization plugs in via config.labels; see T005).
 */

import type { AskUserTelegramLabels } from "./config.ts";

/** `[rpiv | <workflow> | run <runId8>]` — research D6 run attribution line. */
export function attributionRunHeader(workflow: string, runId8: string): string {
	return `[rpiv | ${workflow} | run ${runId8}]`;
}

/** Session-scope attribution when no single live run can be identified. */
export function attributionSessionHeader(): string {
	return "[rpiv | session · no run attribution]";
}

/** `Question 2/3` counter line (1-based for humans). */
export function questionCounter(questionIndex: number, total: number): string {
	return `Question ${questionIndex + 1}/${total}`;
}

/** Full attribution line for a question message header. */
export function questionHeader(
	labels: AskUserTelegramLabels,
	attributionLine: string,
	counter: string,
	header: string,
): string {
	return `${labels.questionGlyph} ${attributionLine}\n${counter} · "${header}"`;
}

/** Notice appended when text capture was armed (research D4). */
export function textArmedNotice(labels: AskUserTelegramLabels): string {
	return `✏️ ${labels.typeSomethingLabel.replace(/^[^A-Za-z0-9]*\s*/, "")}: send your answer as the next message.`;
}

/** Refusal when several questions are armed at once (spec "Ambiguous target"). */
export function ambiguousTextRefusal(candidates: readonly string[]): string {
	const list = candidates.map((c) => `- ${c}`).join("\n");
	return `⚠ several questions are waiting for a typed answer — tap "✏️ Type something" on the specific question you mean:\n${list}`;
}

/** Stale-tap refusal (FR-008 server-side; telegram-presentation policy rule 2). */
export function alreadyAnsweredNotice(): string {
	return "ℹ this question was already answered — nothing recorded.";
}

export function expiredNotice(): string {
	return "ℹ this question expired — nothing recorded.";
}

/** Resolution note applied via editTelegramView with replyMarkup: null. */
export function resolvedNotice(): string {
	return "✅ answered";
}

/** Abandoned (TUI dismissal / drift) note. */
export function abandonedNotice(): string {
	return "🚪 question ended without an answer here";
}

/** TUI-answered note (blocked{active:false} with prior ok:true verdict). */
export function resolvedTuiNotice(): string {
	return "✅ answered in the terminal";
}

/** Expiry marker on the rendered message (quickstart S6). */
export function expiredMessageNotice(): string {
	return "⏱ expired";
}

/** Canonical decline note emitted with the expiry cancel payload (D7). */
export const EXPIRY_GLOBAL_NOTE = "expired: no answer within configured wait bound";

/** "question ended" edit for a not_found verdict (drift; no silent retry). */
export function questionEndedNotice(): string {
	return "ℹ question ended";
}

/** Clarification note for malformed `raq:` callbacks (consume + clarify). */
export function malformedCallbackNotice(): string {
	return "⚠ that button is no longer valid — the question was closed or replaced.";
}

/** Best-effort fault notice (Constitution I surfacing). */
export function faultNotice(cause: string): string {
	return `⚠ rpiv-ask-user-question-telegram-bridge error: ${cause}`;
}

/** Truncate an option label to the upstream button limit (≤60 chars). */
export function truncateButtonLabel(label: string, max = 60): string {
	if (label.length <= max) return label;
	return `${label.slice(0, max - 1)}…`;
}