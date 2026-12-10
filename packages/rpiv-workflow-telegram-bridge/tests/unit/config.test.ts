/**
 * T037 — Unit tests for the bridge config load/validate surface
 * (tests/unit/config.test.ts), matching the plan's enumerated unit-test
 * layout (plan.md Project Structure: tests/unit covers "labels, registry,
 * config, inbound allow-list matching").
 *
 * Covers contracts/bridge-config.md: two-location precedence (repo-local
 * then agent-global), fail-safe parse (unparseable/invalid ⇒ disabled +
 * exactly one diagnostic, never fatal — I4), no-secrets rejection (I1),
 * disabled == absent (I2), unknown-key warnings (forward-compatible), and
 * the spawn bound validation (hard cap 10, default 3).
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	loadBridgeConfig,
	validateBridgeConfig,
	repoLocalConfigPath,
	agentGlobalConfigPath,
	resolveAgentDir,
	SPAWN_MAX_CONCURRENT_CAP,
	SPAWN_MAX_CONCURRENT_DEFAULT,
} from "../../src/config.ts";

function tmpDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "bridge-config-"));
}

function writeConfig(file: string, content: string): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, content);
}

describe("loadBridgeConfig — two-location precedence (contracts/bridge-config.md)", () => {
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		cwd = tmpDir();
		agentDir = tmpDir();
	});

	it("repo-local config wins over agent-global", () => {
		writeConfig(repoLocalConfigPath(cwd), JSON.stringify({ enabled: true, chatId: "111" }));
		writeConfig(agentGlobalConfigPath(agentDir), JSON.stringify({ enabled: true, chatId: "222" }));
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.source).toBe("repo-local");
		expect(result.config?.chatId).toBe("111");
	});

	it("agent-global is used when no repo-local file exists", () => {
		writeConfig(agentGlobalConfigPath(agentDir), JSON.stringify({ enabled: true, chatId: "222" }));
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.source).toBe("agent-global");
		expect(result.config?.chatId).toBe("222");
	});

	it("missing config anywhere ⇒ disabled + exactly one diagnostic (I2)", () => {
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("no config file found");
		expect(result.warnings).toHaveLength(0);
	});
});

describe("loadBridgeConfig — fail-safe parse (I4)", () => {
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		cwd = tmpDir();
		agentDir = tmpDir();
	});

	it("unparseable JSON ⇒ disabled + one logged diagnostic, never fatal", () => {
		writeConfig(repoLocalConfigPath(cwd), "{ not json !!");
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("not valid JSON");
		expect(result.source).toBe("repo-local");
	});

	it("schema violation ⇒ disabled + diagnostic naming the violation", () => {
		writeConfig(repoLocalConfigPath(cwd), JSON.stringify({ enabled: "yes" }));
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain('"enabled" is required and must be a boolean');
	});

	it("enabled:false ⇒ disabled, diagnostic marks it inert (disabled == absent, I2)", () => {
		writeConfig(repoLocalConfigPath(cwd), JSON.stringify({ enabled: false }));
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("inert");
	});
});

describe("loadBridgeConfig — no secrets (I1)", () => {
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		cwd = tmpDir();
		agentDir = tmpDir();
	});

	it("top-level secret-like field rejects the whole config", () => {
		writeConfig(repoLocalConfigPath(cwd), JSON.stringify({ enabled: true, botToken: "abc123" }));
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("secret-like field");
		expect(result.diagnostic).toContain("I1");
	});

	it("nested secret-like field (deep in spawn) also rejects", () => {
		writeConfig(
			repoLocalConfigPath(cwd),
			JSON.stringify({ enabled: true, spawn: { enabled: true, apiKey: "sk-..." } }),
		);
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("secret-like field");
	});
});

describe("loadBridgeConfig — forward-compatible unknown keys", () => {
	it("unknown top-level and spawn keys ⇒ warnings, config still loads", () => {
		const cwd = tmpDir();
		const agentDir = tmpDir();
		writeConfig(
			repoLocalConfigPath(cwd),
			JSON.stringify({ enabled: true, futureField: 1, spawn: { enabled: true, futureSpawnKey: true } }),
		);
		const result = loadBridgeConfig({ cwd, agentDir });
		expect(result.config).not.toBeNull();
		expect(result.warnings).toContainEqual(expect.stringContaining('unknown config key "futureField"'));
		expect(result.warnings).toContainEqual(expect.stringContaining('unknown spawn key "spawn.futureSpawnKey"'));
	});
});

describe("validateBridgeConfig — spawn bound narrowing (cap 10, default 3)", () => {
	it("maxConcurrent above the hard cap ⇒ schema violation", () => {
		const warnings: string[] = [];
		const { config, error } = validateBridgeConfig(
			{ enabled: true, spawn: { enabled: true, maxConcurrent: SPAWN_MAX_CONCURRENT_CAP + 1 } },
			warnings,
		);
		expect(config).toBeUndefined();
		expect(error).toContain(`1..${SPAWN_MAX_CONCURRENT_CAP}`);
	});

	it("non-integer / below-1 maxConcurrent ⇒ schema violation", () => {
		for (const bad of [0, -1, 2.5]) {
			const { config, error } = validateBridgeConfig(
				{ enabled: true, spawn: { maxConcurrent: bad } },
				[],
			);
			expect(config).toBeUndefined();
			expect(error).toContain("maxConcurrent");
		}
	});

	it("omitted spawn ⇒ disabled by default with default bound 3", () => {
		const { config } = validateBridgeConfig({ enabled: true }, []);
		expect(config?.spawn).toEqual({ enabled: false, maxConcurrent: SPAWN_MAX_CONCURRENT_DEFAULT });
	});

	it("in-range maxConcurrent is kept verbatim", () => {
		const { config } = validateBridgeConfig({ enabled: true, spawn: { enabled: true, maxConcurrent: 7 } }, []);
		expect(config?.spawn).toEqual({ enabled: true, maxConcurrent: 7 });
	});
});

describe("resolveAgentDir", () => {
	it("PI_AGENT_DIR overrides; otherwise HOME/.pi/agent", () => {
		expect(resolveAgentDir({ PI_AGENT_DIR: "/custom/agent", HOME: "/home/u" } as NodeJS.ProcessEnv)).toBe("/custom/agent");
		expect(resolveAgentDir({ HOME: "/home/u" } as NodeJS.ProcessEnv)).toBe(path.join("/home/u", ".pi", "agent"));
	});
});