/**
 * T010 [US1] — Unit tests for attribution labeling (tests/unit/labels.test.ts).
 * Covers data-model.md `BridgedMessage` attribution triple + stage/unit refs
 * and FR-011/FR-012 terminal notice strings.
 */

import { describe, it, expect } from "vitest";
import {
	attributionHeader,
	composeMessage,
	runId8,
	terminalNotice,
	workflowLabel,
} from "../../src/labels.ts";

describe("runId8", () => {
	it("is the first 8 chars of runId (display only)", () => {
		expect(runId8("2026-12-08_17-09-41-b5f8")).toBe("2026-12-");
		expect(runId8("abc")).toBe("abc");
	});
});

describe("workflowLabel", () => {
	it("uses the workflow name alone when runName is unset", () => {
		expect(workflowLabel({ workflow: "release-train", runId: "r1" })).toBe("release-train");
	});

	it("augments the workflow label with runName when set", () => {
		expect(
			workflowLabel({ workflow: "release-train", runId: "r1", runName: "december" }),
		).toBe("release-train (december)");
	});
});

describe("attributionHeader", () => {
	it("renders the run-scoped shape", () => {
		expect(
			attributionHeader({ workflow: "release-train", runId: "2026-12-08_17-09-41-b5f8" }),
		).toBe("[rpiv | release-train | run 2026-12-]");
	});

	it("renders the stage-scoped shape with stageNumber:name", () => {
		expect(
			attributionHeader(
				{ workflow: "release-train", runId: "2026-12-08_17-09-41-b5f8" },
				{ name: "build", stageNumber: 2 },
			),
		).toBe("[rpiv | release-train | run 2026-12- | stage 2:build]");
	});

	it("runName augments the workflow label in both shapes", () => {
		expect(
			attributionHeader(
				{ workflow: "wf", runId: "runid12345678", runName: "nightly" },
				{ name: "lint", stageNumber: 1 },
			),
		).toBe("[rpiv | wf (nightly) | run runid123 | stage 1:lint]");
	});
});

describe("composeMessage", () => {
	it("prepends the header to the body", () => {
		const msg = composeMessage(
			{ workflow: "wf", runId: "runid12345678" },
			{ name: "s", stageNumber: 3 },
			"hello",
		);
		expect(msg).toBe("[rpiv | wf | run runid123 | stage 3:s]\nhello");
	});

	it("emits just the header for an empty body", () => {
		expect(composeMessage({ workflow: "wf", runId: "runid12345678" }, undefined, "")).toBe(
			"[rpiv | wf | run runid123]",
		);
	});
});

describe("terminalNotice (FR-012)", () => {
	it("renders the four terminal notice strings", () => {
		expect(terminalNotice("completed")).toBe("✅ run completed");
		expect(terminalNotice("cancelled")).toBe("⛔ run cancelled");
		expect(terminalNotice("failed", "boom")).toBe("❌ run failed: boom");
		expect(terminalNotice("ended")).toBe("⏹ run ended (bridge restarted)");
	});

	it("failed without a cause still renders", () => {
		expect(terminalNotice("failed")).toBe("❌ run failed: unknown cause");
	});
});