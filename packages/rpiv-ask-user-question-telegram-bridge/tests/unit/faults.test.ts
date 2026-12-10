/**
 * T009 — containment wrapper unit tests (FR-009, Constitution I, research D8).
 * Throwing handler contained, diagnostic logged + surfaced, no rethrow.
 */

import { describe, it, expect } from "vitest";
import { FaultContainment, causeOf } from "../../src/faults.ts";

function makeContainment(overrides: { surfaceOk?: boolean; surfaceThrows?: boolean } = {}) {
	const lines: string[] = [];
	const surfaced: string[] = [];
	const faults = new FaultContainment({
		log: (line) => lines.push(line),
		trySurface: async (noticeText) => {
			if (overrides.surfaceThrows === true) throw new Error("surface channel dead");
			surfaced.push(noticeText);
			return overrides.surfaceOk !== false;
		},
	});
	return { faults, lines, surfaced };
}

describe("T007/T009 — FaultContainment", () => {
	it("contains a throwing handler: no rethrow, value undefined", async () => {
		const { faults } = makeContainment();
		const result = await faults.contain({ phase: "test" }, () => {
			throw new Error("boom");
		});
		expect(result).toBeUndefined();
	});

	it("logs exactly one diagnostic with diagnosing context", async () => {
		const { faults, lines } = makeContainment();
		await faults.contain({ toolCallId: "tc-1", updateId: 42, phase: "inbound" }, () => {
			throw new Error("boom");
		});
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("toolCall=tc-1");
		expect(lines[0]).toContain("update=42");
		expect(lines[0]).toContain("phase=inbound");
		expect(lines[0]).toContain("boom");
	});

	it("surfaces exactly one best-effort notice when the channel survives", async () => {
		const { faults, surfaced } = makeContainment({ surfaceOk: true });
		await faults.contain({}, () => {
			throw new Error("boom");
		});
		expect(surfaced).toHaveLength(1);
		expect(surfaced[0]).toContain("boom");
		expect(faults.failures[0]?.surfaced).toBe(true);
	});

	it("a failing surfacing attempt is itself contained (no retry loop)", async () => {
		const { faults, lines } = makeContainment({ surfaceThrows: true });
		await faults.contain({}, () => {
			throw new Error("boom");
		});
		expect(faults.failures[0]?.surfaced).toBe(false);
		expect(lines).toHaveLength(1); // one log line only
	});

	it("recordFailure logs and surfaces structured (non-throw) failures", async () => {
		const { faults, lines, surfaced } = makeContainment();
		await faults.recordFailure({ toolCallId: "tc-2" }, "delivery refused: target-unavailable", "notice!");
		expect(lines.join("\n")).toContain("delivery refused");
		expect(surfaced).toEqual(["notice!"]);
	});

	it("passes successful values through untouched", async () => {
		const { faults } = makeContainment();
		const result = await faults.contain({}, () => 7);
		expect(result).toBe(7);
	});

	it("causeOf never carries user message content — error's own message only", () => {
		expect(causeOf(new TypeError("bad payload"))).toBe("TypeError: bad payload");
		expect(causeOf("string error")).toBe("string error");
	});
});