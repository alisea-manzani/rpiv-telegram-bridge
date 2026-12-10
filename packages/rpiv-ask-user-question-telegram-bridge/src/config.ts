/**
 * Bridge config load/validate (T005, FR-010/FR-012) — contracts/config.md.
 *
 * Location: `<agent-dir>/rpiv-ask-user-telegram.json` (agent dir resolved the
 * same way as feature-001: `PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 *
 * Validation rules (contracts/config.md):
 *  - V1 — unparseable JSON or unknown-shape file ⇒ disabled + exactly one
 *         diagnostic naming the file and the parse problem (fail inert, never
 *         crash — Constitution I).
 *  - V2 — `waitSeconds` outside 60–86400 ⇒ clamped to the nearest bound with a
 *         warning (a misconfigured bound must not disable the feature nor block
 *         the agent forever).
 *  - V3 — config is re-read on `session_start` only (no hot reload in v1).
 *  - V4 — disabled ⇒ the caller registers NO event listeners and NO update
 *         handler (SC-005).
 *
 * No secrets, ever (FR-012): a secret-like field is a defect and rejects the
 * config (disabled). Telegram credentials/chat are NOT stored here — they are
 * resolved by telegram-reactive's existing profile config (FR-005).
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

export interface AskUserTelegramLabels {
	/** Prefix for the attribution header; default "❓". */
	questionGlyph: string;
	/** Free-text button label; default "✏️ Type something". */
	typeSomethingLabel: string;
}

export interface AskUserTelegramConfig {
	/** Master switch. false/absent ⇒ zero listeners, zero messages (SC-005). */
	enabled: boolean;
	/** FR-010 wait bound in seconds. Valid range 60–86400 (clamped, V2). */
	waitSeconds: number;
	/** Optional display tweaks; all non-secret (FR-012). */
	labels: AskUserTelegramLabels;
}

export interface ConfigLoadResult {
	/** `null` ⇒ bridge disabled (inert, V4). */
	config: AskUserTelegramConfig | null;
	/** The one logged diagnostic when disabled due to missing/unparseable/invalid config. */
	diagnostic?: string;
	/** Non-fatal warnings (V2 clamps, unknown keys, label fallbacks). */
	warnings: string[];
}

export const WAIT_SECONDS_DEFAULT = 1800;
export const WAIT_SECONDS_MIN = 60;
export const WAIT_SECONDS_MAX = 86400;
export const QUESTION_GLYPH_DEFAULT = "❓";
export const TYPE_SOMETHING_LABEL_DEFAULT = "✏️ Type something";

/** FR-012 — reject any field resembling a token/key/secret/chat credential (recursive). */
const SECRET_KEY_PATTERN =
	/(token|secret|password|passwd|credential|apikey|api[-_]?key|access[-_]?key|private[-_]?key|bearer|authorization|botId|chatId|chat_id)/i;

const KNOWN_TOP_LEVEL_KEYS = new Set(["enabled", "waitSeconds", "labels"]);
const KNOWN_LABEL_KEYS = new Set(["questionGlyph", "typeSomethingLabel"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findSecretKey(value: unknown, trail = ""): string | undefined {
	if (!isPlainObject(value)) return undefined;
	for (const [key, child] of Object.entries(value)) {
		const here = trail ? `${trail}.${key}` : key;
		if (SECRET_KEY_PATTERN.test(key)) return here;
		const nested = findSecretKey(child, here);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

/**
 * Validate a parsed raw config object. Returns the normalized config, an
 * error string (unknown shape ⇒ disabled per V1), or warnings collected in
 * place. `enabled` defaults to `false` when absent (disabled ⇒ inert).
 */
export function validateAskUserTelegramConfig(
	raw: unknown,
	warnings: string[],
): { config?: AskUserTelegramConfig; error?: string } {
	if (!isPlainObject(raw)) {
		return { error: "config root must be a JSON object" };
	}
	const secretKey = findSecretKey(raw);
	if (secretKey !== undefined) {
		return { error: `secret-like field "${secretKey}" is not allowed (FR-012 — no secrets)` };
	}
	for (const key of Object.keys(raw)) {
		if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
			warnings.push(`unknown config key "${key}" ignored (forward-compatible)`);
		}
	}
	if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
		return { error: '"enabled" must be a boolean when present' };
	}
	const enabled = raw.enabled === true;

	// V2 — waitSeconds: default 1800, valid 60–86400, clamp + warn out of range.
	let waitSeconds = WAIT_SECONDS_DEFAULT;
	if (raw.waitSeconds !== undefined) {
		if (typeof raw.waitSeconds !== "number" || !Number.isFinite(raw.waitSeconds)) {
			warnings.push(`"waitSeconds" is not a finite number — default ${WAIT_SECONDS_DEFAULT} used`);
		} else {
			if (raw.waitSeconds < WAIT_SECONDS_MIN) {
				warnings.push(`"waitSeconds" ${raw.waitSeconds} below minimum — clamped to ${WAIT_SECONDS_MIN}`);
				waitSeconds = WAIT_SECONDS_MIN;
			} else if (raw.waitSeconds > WAIT_SECONDS_MAX) {
				warnings.push(`"waitSeconds" ${raw.waitSeconds} above maximum — clamped to ${WAIT_SECONDS_MAX}`);
				waitSeconds = WAIT_SECONDS_MAX;
			} else {
				waitSeconds = raw.waitSeconds;
			}
		}
	}

	// Optional non-secret label tweaks; wrong-typed values fall back with a warning.
	const labels: AskUserTelegramLabels = {
		questionGlyph: QUESTION_GLYPH_DEFAULT,
		typeSomethingLabel: TYPE_SOMETHING_LABEL_DEFAULT,
	};
	if (raw.labels !== undefined) {
		if (!isPlainObject(raw.labels)) {
			warnings.push('"labels" must be an object when present — defaults used');
		} else {
			for (const key of Object.keys(raw.labels)) {
				if (!KNOWN_LABEL_KEYS.has(key)) {
					warnings.push(`unknown label key "labels.${key}" ignored (forward-compatible)`);
				}
			}
			if (raw.labels.questionGlyph !== undefined) {
				if (typeof raw.labels.questionGlyph === "string" && raw.labels.questionGlyph.length > 0) {
					labels.questionGlyph = raw.labels.questionGlyph;
				} else {
					warnings.push('"labels.questionGlyph" must be a non-empty string — default used');
				}
			}
			if (raw.labels.typeSomethingLabel !== undefined) {
				if (typeof raw.labels.typeSomethingLabel === "string" && raw.labels.typeSomethingLabel.length > 0) {
					labels.typeSomethingLabel = raw.labels.typeSomethingLabel;
				} else {
					warnings.push('"labels.typeSomethingLabel" must be a non-empty string — default used');
				}
			}
		}
	}

	return { config: { enabled, waitSeconds, labels } };
}

export function configPath(agentDir: string): string {
	return path.join(agentDir, "rpiv-ask-user-telegram.json");
}

/** Resolve the agent directory (env override, else `~/.pi/agent`). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "~", ".pi", "agent");
}

/**
 * Load the bridge config (V3: called on `session_start` only). Never throws
 * (V1): missing file, unparseable JSON, or unknown shape ⇒ `config: null`
 * plus exactly one diagnostic.
 */
export function loadAskUserTelegramConfig(agentDir: string): ConfigLoadResult {
	const file = configPath(agentDir);
	if (!existsSync(file)) {
		return {
			config: null,
			diagnostic: "rpiv-ask-user-question-telegram-bridge: no config file found — bridge disabled (inert, V4)",
			warnings: [],
		};
	}
	const warnings: string[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		const cause = err instanceof Error ? err.message : String(err);
		return {
			config: null,
			diagnostic: `rpiv-ask-user-question-telegram-bridge: config ${file} is not valid JSON (${cause}) — bridge disabled (V1)`,
			warnings,
		};
	}
	const { config, error } = validateAskUserTelegramConfig(raw, warnings);
	if (error !== undefined || config === undefined) {
		return {
			config: null,
			diagnostic: `rpiv-ask-user-question-telegram-bridge: config ${file} invalid (${error ?? "unknown"}) — bridge disabled (V1)`,
			warnings,
		};
	}
	if (!config.enabled) {
		return {
			config: null,
			diagnostic: "rpiv-ask-user-question-telegram-bridge: enabled=false — bridge disabled (inert, V4)",
			warnings,
		};
	}
	return { config, warnings };
}