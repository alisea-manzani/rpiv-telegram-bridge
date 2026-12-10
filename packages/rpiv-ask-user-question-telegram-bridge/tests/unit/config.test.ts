/**
 * T008 — config validation unit tests (contracts/config.md V1–V3, T005).
 * Defaults, V1 unparseable⇒disabled, V2 clamping bounds 60/86400, V3 re-read
 * timing (caller-driven — asserted via repeated load), label defaults, FR-012.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	loadAskUserTelegramConfig,
	validateAskUserTelegramConfig,
	configPath,
	resolveAgentDir,
	WAIT_SECONDS_DEFAULT,
	WAIT_SECONDS_MIN,
	WAIT_SECONDS_MAX,
	QUESTION_GLYPH_DEFAULT,
	TYPE_SOMETHING_LABEL_DEFAULT,
} from "../../src/config.ts";

function tmpAgentDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "rau-config-"));
}

function writeConfig(agentDir: string, content: string): void {
	writeFileSync(configPath(agentDir), content);
}

describe("T005/T008 — config load/validate", () => {
	it("missing file ⇒ disabled (inert) with one diagnostic", () => {
		const dir = tmpAgentDir();
		const result = loadAskUserTelegramConfig(dir);
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("bridge disabled");
		rmSync(dir, { recursive: true, force: true });
	});

	it("enabled absent ⇒ disabled by default (data-model: default false)", () => {
		const dir = tmpAgentDir();
		writeConfig(dir, JSON.stringify({ waitSeconds: 300 }));
		const result = loadAskUserTelegramConfig(dir);
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("enabled=false");
		rmSync(dir, { recursive: true, force: true });
	});

	it("V1 — unparseable JSON ⇒ disabled + one diagnostic naming the file", () => {
		const dir = tmpAgentDir();
		writeConfig(dir, "{ not json !!");
		const result = loadAskUserTelegramConfig(dir);
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain(configPath(dir));
		expect(result.diagnostic).toContain("not valid JSON");
		rmSync(dir, { recursive: true, force: true });
	});

	it("V1 — unknown-shape root ⇒ disabled + diagnostic", () => {
		const dir = tmpAgentDir();
		writeConfig(dir, JSON.stringify(["enabled", true]));
		const result = loadAskUserTelegramConfig(dir);
		expect(result.config).toBeNull();
		expect(result.diagnostic).toContain("invalid");
		rmSync(dir, { recursive: true, force: true });
	});

	it("defaults: waitSeconds 1800, glyph ❓, type-something label", () => {
		const dir = tmpAgentDir();
		writeConfig(dir, JSON.stringify({ enabled: true }));
		const result = loadAskUserTelegramConfig(dir);
		expect(result.config).toEqual({
			enabled: true,
			waitSeconds: WAIT_SECONDS_DEFAULT,
			labels: { questionGlyph: QUESTION_GLYPH_DEFAULT, typeSomethingLabel: TYPE_SOMETHING_LABEL_DEFAULT },
		});
		expect(WAIT_SECONDS_DEFAULT).toBe(1800);
		rmSync(dir, { recursive: true, force: true });
	});

	it("V2 — waitSeconds below 60 clamps to 60 with a warning", () => {
		const warnings: string[] = [];
		const { config } = validateAskUserTelegramConfig({ enabled: true, waitSeconds: 5 }, warnings);
		expect(config?.waitSeconds).toBe(WAIT_SECONDS_MIN);
		expect(warnings.join("\n")).toContain("clamped");
	});

	it("V2 — waitSeconds above 86400 clamps to 86400 with a warning", () => {
		const warnings: string[] = [];
		const { config } = validateAskUserTelegramConfig({ enabled: true, waitSeconds: 100_000 }, warnings);
		expect(config?.waitSeconds).toBe(WAIT_SECONDS_MAX);
		expect(warnings.join("\n")).toContain("clamped");
	});

	it("V2 — in-range waitSeconds passes through unchanged", () => {
		const { config } = validateAskUserTelegramConfig({ enabled: true, waitSeconds: 600 }, []);
		expect(config?.waitSeconds).toBe(600);
	});

	it("FR-012 — secret-like fields reject the config (never stored)", () => {
		const { error } = validateAskUserTelegramConfig({ enabled: true, botToken: "x" }, []);
		expect(error).toContain("FR-012");
		const nested = validateAskUserTelegramConfig({ enabled: true, labels: { apiKey: "x" } }, []);
		expect(nested.error).toContain("FR-012");
	});

	it("labels defaults when absent or wrong-typed", () => {
		const warnings: string[] = [];
		const { config } = validateAskUserTelegramConfig(
			{ enabled: true, labels: { questionGlyph: 42 } },
			warnings,
		);
		expect(config?.labels.questionGlyph).toBe(QUESTION_GLYPH_DEFAULT);
		expect(config?.labels.typeSomethingLabel).toBe(TYPE_SOMETHING_LABEL_DEFAULT);
		expect(warnings.join("\n")).toContain("questionGlyph");
	});

	it("label tweaks pass through when valid", () => {
		const { config } = validateAskUserTelegramConfig(
			{ enabled: true, labels: { questionGlyph: "⁉️", typeSomethingLabel: "✍️ Custom" } },
			[],
		);
		expect(config?.labels).toEqual({ questionGlyph: "⁉️", typeSomethingLabel: "✍️ Custom" });
	});

	it("V3 — re-read on each load call (session_start timing; no caching)", () => {
		const dir = tmpAgentDir();
		writeConfig(dir, JSON.stringify({ enabled: false }));
		expect(loadAskUserTelegramConfig(dir).config).toBeNull();
		writeConfig(dir, JSON.stringify({ enabled: true, waitSeconds: 120 }));
		const second = loadAskUserTelegramConfig(dir);
		expect(second.config?.enabled).toBe(true);
		expect(second.config?.waitSeconds).toBe(120);
		rmSync(dir, { recursive: true, force: true });
	});

	it("resolveAgentDir honors PI_CODING_AGENT_DIR", () => {
		expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "/tmp/agent" })).toBe("/tmp/agent");
	});

	it("unknown keys warn but do not disable (forward-compatible)", () => {
		const warnings: string[] = [];
		const { config, error } = validateAskUserTelegramConfig({ enabled: true, futureFlag: true }, warnings);
		expect(error).toBeUndefined();
		expect(config?.enabled).toBe(true);
		expect(warnings.join("\n")).toContain("futureFlag");
	});
});