/**
 * Filters `tsc --noEmit` output: the upstream packages ship raw TypeScript
 * sources (no .d.ts), so their own source strictness leaks into our program.
 * This filter fails only on errors in OUR code (src/, tests/, vitest.config.ts).
 */
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
	const lines = input
		.split("\n")
		.filter(
			(l) =>
				l.length > 0 &&
				// Upstream .ts-source diagnostics live under node_modules/ — from
				// the repo root the paths are `node_modules/…`, from a workspace
				// package they are `../../node_modules/…`; filter both.
				!l.includes("node_modules/") &&
				!/^\s/.test(l),
		);
	if (lines.length > 0) {
		console.log(lines.join("\n"));
		process.exit(1);
	} else {
		console.log("typecheck: no errors in src/ or tests/ (upstream .ts-source diagnostics filtered)");
	}
});