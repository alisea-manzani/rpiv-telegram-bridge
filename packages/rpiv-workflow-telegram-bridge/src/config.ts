/**
 * Bridge config load/validate (T004, FR-010) — contracts/bridge-config.md.
 *
 * Two-location precedence: repo-local `<cwd>/.rpiv/telegram-bridge.json`,
 * then agent-global `<agent-dir>/rpiv-telegram-bridge.json`.
 *
 * Invariants:
 *  - I1 — no secrets: any secret-like field rejects the config (disabled).
 *  - I2 — disabled == absent: `enabled:false` / missing file ⇒ the caller
 *         registers zero listeners, zero handlers, writes zero files.
 *  - I4 — fail-safe parse: invalid JSON or schema violation ⇒ disabled +
 *         exactly one logged diagnostic; never fatal.
 *  Unknown keys ⇒ logged warning, NOT fatal (forward-compatible).
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

export type BridgeLogLevel = "info" | "warn" | "error";

export interface BridgeSpawnConfig {
	/** Default `false`. Allows inbound commands to start named workflows. */
	enabled: boolean;
	/** Default 3, hard cap 10 (data-model BridgeConfig.spawn.maxConcurrent). */
	maxConcurrent: number;
}

export interface BridgeConfig {
	enabled: boolean;
	targetProfile?: string;
	chatId?: string;
	spawn: BridgeSpawnConfig;
	logLevel: BridgeLogLevel;
}

export interface ConfigLoadResult {
	/** `null` ⇒ bridge disabled (inert). */
	config: BridgeConfig | null;
	/** The one logged diagnostic when disabled due to missing/unparseable/invalid config. */
	diagnostic?: string;
	/** Non-fatal warnings (e.g. unknown keys). */
	warnings: string[];
	/** Which location the config was loaded from (for logging). */
	source?: "repo-local" | "agent-global";
}

/** Hard cap per data-model.md `BridgeConfig.spawn.maxConcurrent`. */
export const SPAWN_MAX_CONCURRENT_CAP = 10;
export const SPAWN_MAX_CONCURRENT_DEFAULT = 3;
export const LOG_LEVELS: readonly BridgeLogLevel[] = ["info", "warn", "error"];

/** I1 — reject any field resembling a token/key/secret (recursive). */
const SECRET_KEY_PATTERN =
	/(token|secret|password|passwd|credential|apikey|api[-_]?key|access[-_]?key|private[-_]?key|bearer|authorization)/i;

const KNOWN_TOP_LEVEL_KEYS = new Set(["enabled", "targetProfile", "chatId", "spawn", "logLevel"]);
const KNOWN_SPAWN_KEYS = new Set(["enabled", "maxConcurrent"]);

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
 * Validate a parsed raw config object. Returns the normalized config or an
 * error string (schema violation ⇒ disabled per I4).
 */
export function validateBridgeConfig(
	raw: unknown,
	warnings: string[],
): { config?: BridgeConfig; error?: string } {
	if (!isPlainObject(raw)) {
		return { error: "config root must be a JSON object" };
	}
	const secretKey = findSecretKey(raw);
	if (secretKey !== undefined) {
		return { error: `secret-like field "${secretKey}" is not allowed (invariant I1 — no secrets)` };
	}
	for (const key of Object.keys(raw)) {
		if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
			warnings.push(`unknown config key "${key}" ignored (forward-compatible)`);
		}
	}
	if (typeof raw.enabled !== "boolean") {
		return { error: '"enabled" is required and must be a boolean' };
	}
	if (raw.targetProfile !== undefined && typeof raw.targetProfile !== "string") {
		return { error: '"targetProfile" must be a string when present' };
	}
	if (raw.chatId !== undefined && typeof raw.chatId !== "string") {
		return { error: '"chatId" must be a string when present' };
	}
	if (raw.logLevel !== undefined && !LOG_LEVELS.includes(raw.logLevel as BridgeLogLevel)) {
		return { error: `"logLevel" must be one of ${LOG_LEVELS.join("|")}` };
	}
	let spawn: BridgeSpawnConfig = {
		enabled: false,
		maxConcurrent: SPAWN_MAX_CONCURRENT_DEFAULT,
	};
	if (raw.spawn !== undefined) {
		if (!isPlainObject(raw.spawn)) return { error: '"spawn" must be an object when present' };
		for (const key of Object.keys(raw.spawn)) {
			if (!KNOWN_SPAWN_KEYS.has(key)) {
				warnings.push(`unknown spawn key "spawn.${key}" ignored (forward-compatible)`);
			}
		}
		if (raw.spawn.enabled !== undefined && typeof raw.spawn.enabled !== "boolean") {
			return { error: '"spawn.enabled" must be a boolean when present' };
		}
		let maxConcurrent = SPAWN_MAX_CONCURRENT_DEFAULT;
		if (raw.spawn.maxConcurrent !== undefined) {
			if (
				typeof raw.spawn.maxConcurrent !== "number" ||
				!Number.isInteger(raw.spawn.maxConcurrent) ||
				raw.spawn.maxConcurrent < 1 ||
				raw.spawn.maxConcurrent > SPAWN_MAX_CONCURRENT_CAP
			) {
				return {
					error: `"spawn.maxConcurrent" must be an integer in 1..${SPAWN_MAX_CONCURRENT_CAP}`,
				};
			}
			maxConcurrent = raw.spawn.maxConcurrent;
		}
		spawn = { enabled: raw.spawn.enabled === true, maxConcurrent };
	}
	const config: BridgeConfig = {
		enabled: raw.enabled,
		spawn,
		logLevel: (raw.logLevel as BridgeLogLevel | undefined) ?? "info",
	};
	if (typeof raw.targetProfile === "string") config.targetProfile = raw.targetProfile;
	if (typeof raw.chatId === "string") config.chatId = raw.chatId;
	return { config };
}

export function repoLocalConfigPath(cwd: string): string {
	return path.join(cwd, ".rpiv", "telegram-bridge.json");
}

export function agentGlobalConfigPath(agentDir: string): string {
	return path.join(agentDir, "rpiv-telegram-bridge.json");
}

/**
 * Load the bridge config with two-location precedence. Never throws (I4):
 * missing file, unparseable JSON, or schema violation ⇒ `config: null` plus
 * exactly one diagnostic.
 */
export function loadBridgeConfig(opts: {
	cwd: string;
	agentDir: string;
}): ConfigLoadResult {
	const { cwd, agentDir } = opts;
	const locations: Array<{ source: ConfigLoadResult["source"]; file: string }> = [
		{ source: "repo-local", file: repoLocalConfigPath(cwd) },
		{ source: "agent-global", file: agentGlobalConfigPath(agentDir) },
	];
	const file = locations.find((loc) => existsSync(loc.file));
	if (!file) {
		return {
			config: null,
			diagnostic: "rpiv-telegram-bridge: no config file found — bridge disabled (inert)",
			warnings: [],
		};
	}
	const warnings: string[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file.file, "utf8"));
	} catch (err) {
		const cause = err instanceof Error ? err.message : String(err);
		return {
			config: null,
			diagnostic: `rpiv-telegram-bridge: config ${file.file} is not valid JSON (${cause}) — bridge disabled`,
			warnings,
			source: file.source,
		};
	}
	const { config, error } = validateBridgeConfig(raw, warnings);
	if (error !== undefined || config === undefined) {
		return {
			config: null,
			diagnostic: `rpiv-telegram-bridge: config ${file.file} invalid (${error ?? "unknown"}) — bridge disabled`,
			warnings,
			source: file.source,
		};
	}
	if (!config.enabled) {
		return {
			config: null,
			diagnostic: "rpiv-telegram-bridge: enabled=false — bridge disabled (inert, invariant I2)",
			warnings,
			source: file.source,
		};
	}
	return { config, warnings, source: file.source };
}

/** Resolve the agent directory (env override, else `~/.pi/agent`). */
export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_AGENT_DIR ?? path.join(env.HOME ?? env.USERPROFILE ?? ".", ".pi", "agent");
}