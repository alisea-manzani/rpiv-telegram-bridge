/**
 * T009 — Upstream import-surface test (SC-007 gate, Constitution III).
 *
 * Scans all cross-package import specifiers in `src/**` and asserts each
 * appears in the allow-list of contracts/upstream-imports.md, and that no
 * forbidden specifier appears. Also asserts package.json carries no
 * patch/override machinery.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC_DIR = path.join(REPO_ROOT, "src");

/** contracts/upstream-imports.md — exhaustive allow-list. */
const ALLOWED_SPECIFIERS = new Set<string>([
	// @juicesharp/rpiv-workflow (v2.16.0)
	"@juicesharp/rpiv-workflow",
	"@juicesharp/rpiv-workflow/startup",
	"@juicesharp/rpiv-workflow/registration",
	// @carlitose86/pi-telegram-reactive (v0.1.9) — 5 /api membranes
	"@carlitose86/pi-telegram-reactive/delivery",
	"@carlitose86/pi-telegram-reactive/updates",
	"@carlitose86/pi-telegram-reactive/activity",
	"@carlitose86/pi-telegram-reactive/outbound",
	"@carlitose86/pi-telegram-reactive/status",
	// Host peer
	"@earendil-works/pi-coding-agent",
]);

/** Explicitly forbidden specifier patterns from the contract (checked against extracted specifiers). */
const FORBIDDEN_SPECIFIER_PATTERNS: RegExp[] = [
	/@juicesharp\/rpiv-workflow\/internal/,
	/@juicesharp\/rpiv-workflow\/runner/,
	/@carlitose86\/pi-telegram-reactive\/lib\//,
	/@carlitose86\/pi-telegram-reactive\/dist\//,
];

/** Bypass patterns that must not appear anywhere in src sources. */
const FORBIDDEN_SOURCE_PATTERNS: RegExp[] = [
	/globalThis\.__piTelegramUpdateHandlerRegistry__/,
	/from\s+["']@carlitose86\/pi-telegram-reactive["']/,
	/from\s+["']@juicesharp\/rpiv-workflow\/internal["']/,
];

function listSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
		else if (entry.endsWith(".ts")) out.push(full);
	}
	return out;
}

function extractSpecifiers(source: string): string[] {
	const specifiers: string[] = [];
	const patterns = [
		/(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
		/import\s*\(\s*["']([^"']+)["']\s*\)/g,
		/(?:^|\n)\s*import\s+["']([^"']+)["']/g,
	];
	for (const re of patterns) {
		re.lastIndex = 0;
		for (const match of source.matchAll(re)) {
			if (match[1] !== undefined) specifiers.push(match[1]);
		}
	}
	return specifiers;
}

describe("upstream import surface (SC-007 / Constitution III)", () => {
	const files = listSourceFiles(SRC_DIR);
	const crossPackage = new Map<string, string[]>(); // specifier -> files

	for (const file of files) {
		const source = readFileSync(file, "utf8");
		for (const spec of extractSpecifiers(source)) {
			if (spec.startsWith(".") || spec.startsWith("node:")) continue;
			const list = crossPackage.get(spec) ?? [];
			list.push(path.relative(REPO_ROOT, file));
			crossPackage.set(spec, list);
		}
	}

	it("scans src/** and finds cross-package imports at all", () => {
		expect(files.length).toBeGreaterThan(0);
		expect(crossPackage.size).toBeGreaterThan(0);
	});

	it("every cross-package specifier is in the contracts/upstream-imports.md allow-list", () => {
		for (const [spec, files2] of crossPackage) {
			expect(ALLOWED_SPECIFIERS.has(spec), `forbidden specifier ${spec} in ${files2.join(", ")}`).toBe(true);
		}
	});

	it("no forbidden specifier or bypass pattern appears in src/**", () => {
		for (const spec of crossPackage.keys()) {
			for (const pattern of FORBIDDEN_SPECIFIER_PATTERNS) {
				expect(spec, `forbidden specifier ${spec} matches ${pattern}`).not.toMatch(pattern);
			}
		}
		for (const file of files) {
			const source = readFileSync(file, "utf8");
			for (const pattern of FORBIDDEN_SOURCE_PATTERNS) {
				expect(source, `${path.basename(file)} matches ${pattern}`).not.toMatch(pattern);
			}
		}
	});

	it("package.json has no patch/override machinery (dependency review gate)", () => {
		const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
		expect(pkg.scripts?.postinstall).toBeUndefined();
		expect(pkg.scripts?.prepare).toBeUndefined();
		expect(pkg.overrides).toBeUndefined();
		expect(pkg.resolutions).toBeUndefined();
		const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
		expect(deps["patch-package"]).toBeUndefined();
		for (const name of Object.keys(deps)) {
			expect(name, `dep ${name} must not be a vendored/file copy`).not.toMatch(/^(file:|link:)/);
		}
		// Both upstreams on caret ranges (version posture).
		expect(pkg.dependencies["@juicesharp/rpiv-workflow"]).toMatch(/^\^/);
		expect(pkg.dependencies["@carlitose86/pi-telegram-reactive"]).toMatch(/^\^/);
	});
});