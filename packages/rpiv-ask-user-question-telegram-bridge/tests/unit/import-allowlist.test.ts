/**
 * T029 — static import allow-list enforcement test (Constitution III gate,
 * contracts/upstream-imports.md).
 *
 * Scans every cross-package specifier in `packages/rpiv-ask-user-question-telegram-bridge/src/**`
 * and asserts each appears in the allow-list: questionnaire root import,
 * `lib/*`, deep `dist/` paths, and pi-telegram reserved callback prefixes are
 * all forbidden. Same gate pattern as feature 001.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC_DIR = path.join(PKG_ROOT, "src");

/** contracts/upstream-imports.md — exhaustive allow-list. */
const ALLOWED_SPECIFIERS = new Set<string>([
	// @juicesharp/rpiv-ask-user-question (^2.16.0) — the documented public
	// event contract ONLY (no root import: never load a second questionnaire copy).
	"@juicesharp/rpiv-ask-user-question/events",
	// @carlitose86/pi-telegram-reactive — /delivery + /updates membranes only.
	"@carlitose86/pi-telegram-reactive/delivery",
	"@carlitose86/pi-telegram-reactive/updates",
	// @juicesharp/rpiv-workflow — OPTIONAL, attribution-only, dynamic-import guard.
	"@juicesharp/rpiv-workflow/startup",
	"@juicesharp/rpiv-workflow/registration",
	// Host peer
	"@earendil-works/pi-coding-agent",
]);

/** Forbidden specifier patterns (checked against extracted specifiers). */
const FORBIDDEN_SPECIFIER_PATTERNS: RegExp[] = [
	// Questionnaire root import is forbidden (extension composition root).
	/^@juicesharp\/rpiv-ask-user-question$/,
	// pi-telegram lib/* and deep dist/ paths are forbidden.
	/@carlitose86\/pi-telegram-reactive\/lib\//,
	/@carlitose86\/pi-telegram-reactive\/dist\//,
	/@juicesharp\/rpiv-ask-user-question\/(dist|lib)\//,
	// rpiv-workflow internal/runner are forbidden.
	/@juicesharp\/rpiv-workflow\/(internal|runner)/,
];

/** Bypass patterns that must not appear anywhere in src sources. */
const FORBIDDEN_SOURCE_PATTERNS: RegExp[] = [
	/globalThis\.__piTelegramUpdateHandlerRegistry__/,
	// pi-telegram reserved callback prefixes must never be consumed by the bridge.
	/["'](compact|new|question|tgbtn|menu|model|thinking|status|queue|settings|section):[^"']*["']\s*(===|==|startsWith)/,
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

describe("T029 — upstream import allow-list (Constitution III)", () => {
	const files = listSourceFiles(SRC_DIR);
	const crossPackage = new Map<string, string[]>();

	for (const file of files) {
		const source = readFileSync(file, "utf8");
		for (const spec of extractSpecifiers(source)) {
			if (spec.startsWith(".") || spec.startsWith("node:")) continue;
			const list = crossPackage.get(spec) ?? [];
			list.push(path.relative(PKG_ROOT, file));
			crossPackage.set(spec, list);
		}
	}

	it("scans src/** and finds cross-package imports at all", () => {
		expect(files.length).toBeGreaterThan(0);
		expect(crossPackage.size).toBeGreaterThan(0);
	});

	it("every cross-package specifier is in the contracts/upstream-imports.md allow-list", () => {
		for (const [spec, fileNames] of crossPackage) {
			expect(ALLOWED_SPECIFIERS.has(spec), `forbidden specifier ${spec} in ${fileNames.join(", ")}`).toBe(true);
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

	it("rpiv-workflow is loaded ONLY behind a dynamic-import guard (FR-004)", () => {
		// The optional peer must never be a STATIC import — absence has to be
		// a runtime degradation, not a load failure.
		for (const file of files) {
			const source = readFileSync(file, "utf8");
			const staticRpivWorkflow = /(?:^|\n)\s*import\s+(?:type\s+)?[\s\S]*?from\s+["']@juicesharp\/rpiv-workflow\//.test(source);
			expect(staticRpivWorkflow, `${path.basename(file)} statically imports rpiv-workflow`).toBe(false);
		}
		// ...and the guard exists exactly where attribution lives.
		const attribution = readFileSync(path.join(SRC_DIR, "attribution.ts"), "utf8");
		expect(attribution).toMatch(/import\(\s*["']@juicesharp\/rpiv-workflow\/startup["']\s*\)/);
	});

	it("package.json carries no patch/override machinery and caret ranges (dependency review)", () => {
		const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
		expect(pkg.scripts?.postinstall).toBeUndefined();
		expect(pkg.scripts?.prepare).toBeUndefined();
		expect(pkg.overrides).toBeUndefined();
		expect(pkg.resolutions).toBeUndefined();
		const deps = { ...(pkg.dependencies ?? {}), ...(pkg.peerDependencies ?? {}) };
		expect(deps["patch-package"]).toBeUndefined();
		for (const name of Object.keys(deps)) {
			expect(name, `dep ${name} must not be a vendored/file copy`).not.toMatch(/^(file:|link:)/);
		}
		expect(pkg.dependencies["@juicesharp/rpiv-ask-user-question"]).toMatch(/^\^/);
		expect(pkg.dependencies["@carlitose86/pi-telegram-reactive"]).toMatch(/^\^/);
		expect(pkg.peerDependencies["@juicesharp/rpiv-workflow"]).toMatch(/^\^/);
		// rpiv-workflow is an OPTIONAL peer.
		expect(pkg.peerDependenciesMeta?.["@juicesharp/rpiv-workflow"]?.optional).toBe(true);
	});
});