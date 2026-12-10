/**
 * T022 [US3] — Concurrent-run isolation integration test
 * (tests/integration/isolation.test.ts), quickstart scenario V2 — SC-002
 * mandatory gate.
 *
 * Three concurrent workflows with overlapping stages: every delivered message
 * carries its own workflow/run/stage attribution, no content crosses run
 * boundaries, per-thread ordering is preserved, and the message-set is
 * complete per run (SC-001: producer-side lifecycle-event count == delivered
 * attributed message count — no silent drops under a healthy connection).
 */

import { describe, it, expect } from "vitest";
import type { LifecycleContext, Output } from "@juicesharp/rpiv-workflow/registration";
import type { TelegramDeliveryScope } from "@carlitose86/pi-telegram-reactive/delivery";
import { BindingRegistry } from "../../src/registry.ts";
import { FaultContainment } from "../../src/faults.ts";
import { OutboundPipeline, renderOutput } from "../../src/outbound.ts";
import { runId8 } from "../../src/labels.ts";
import type { BridgeConfig } from "../../src/config.ts";

const CFG: BridgeConfig = {
	enabled: true,
	spawn: { enabled: false, maxConcurrent: 3 },
	logLevel: "info",
};

const CHAT = 42;
const THREAD = 7;

interface Captured {
	text: string;
	scope: TelegramDeliveryScope;
	order: number;
}

function ctxFor(runId: string, workflow: string): LifecycleContext {
	return {
		cwd: "/tmp/cwd",
		runId,
		workflow,
		totalStages: 3,
		trigger: { kind: "programmatic" },
		state: {} as never,
	};
}

const OUTPUT: Output = {
	kind: "artifacts",
	artifacts: [],
	data: { note: "stage payload" },
	meta: { stage: "s", stageNumber: 1, ts: "t", runId: "r" },
};

function harness() {
	const registry = new BindingRegistry();
	const captured: Captured[] = [];
	const faults = new FaultContainment({ log: () => {}, trySurface: async () => true });
	const pipeline = new OutboundPipeline({
		registry,
		faults,
		config: CFG,
		send: async (_view, options) => {
			captured.push({ text: _view.text, scope: options.scope, order: captured.length });
			return {
				ok: true as const,
				value: { target: { chatId: CHAT, threadId: THREAD }, messageIds: [captured.length], generation: "g" },
			};
		},
	});
	// One shared instance thread — the multiplexing surface (amended Principle V).
	pipeline.observeActivityTarget({ chatId: CHAT, threadId: THREAD });
	return { registry, pipeline, captured, faults };
}

describe("T022 — three concurrent workflows, one chat (SC-002/SC-001/FR-004)", () => {
	it("attributes every message, leaks nothing across runs, preserves order, drops nothing", async () => {
		const { registry, pipeline, captured, faults } = harness();
		const listeners = pipeline.listeners();

		const runs = [
			{ runId: "alpha-run-0001", workflow: "alpha" },
			{ runId: "bravo-run-0002", workflow: "bravo" },
			{ runId: "charlie-run-0003", workflow: "charlie" },
		] as const;

		// Fire events INTERLEAVED — overlapping stages with identical names.
		for (const run of runs) await listeners.onWorkflowStart!(ctxFor(run.runId, run.workflow));
		for (const run of runs) {
			await listeners.onStageStart!({ kind: "script", name: "shared-stage", stageNumber: 1 }, ctxFor(run.runId, run.workflow));
		}
		await listeners.onStageEnd!({ kind: "script", name: "shared-stage", stageNumber: 1 }, OUTPUT, ctxFor("alpha-run-0001", "alpha"));
		await listeners.onStageEnd!({ kind: "script", name: "shared-stage", stageNumber: 1 }, OUTPUT, ctxFor("bravo-run-0002", "bravo"));
		await listeners.onStageEnd!({ kind: "script", name: "shared-stage", stageNumber: 1 }, OUTPUT, ctxFor("charlie-run-0003", "charlie"));
		await listeners.onUnitStart!(
			{ kind: "script", name: "shared-stage", stageNumber: 1 },
			{ role: "produce", index: 0, unitId: "u1", label: "phase 1/2", skill: "s" },
			ctxFor("bravo-run-0002", "bravo"),
		);
		await listeners.onUnitEnd!(
			{ kind: "script", name: "shared-stage", stageNumber: 1 },
			{ role: "produce", index: 0, unitId: "u1", label: "phase 1/2", skill: "s" },
			OUTPUT,
			ctxFor("bravo-run-0002", "bravo"),
		);
		for (const run of runs) {
			await listeners.onWorkflowEnd!(
				{ success: true, stagesCompleted: 2, termination: { status: "completed" } },
				ctxFor(run.runId, run.workflow),
			);
		}

		// Producer-side lifecycle events fired per run:
		// start(1) + stageStart(1) + [stageEnd | stageEnd+unitStart+unitEnd] + end(1)
		const produced = new Map<string, number>([
			["alpha-run-0001", 4],
			["bravo-run-0002", 6],
			["charlie-run-0003", 4],
		]);

		// SC-001 completeness: delivered count == produced count, no silent drops.
		expect(faults.records).toHaveLength(0);
		for (const [runId, count] of produced) {
			expect(pipeline.deliveredMessageCount(runId), `run ${runId} completeness`).toBe(count);
		}
		expect(captured).toHaveLength(14);

		// FR-004/Constitution II: zero cross-run leakage — every message names
		// exactly one run and its own workflow; no other run's identity appears.
		const otherWorkflows: Record<string, string[]> = {
			alpha: ["bravo", "charlie"],
			bravo: ["alpha", "charlie"],
			charlie: ["alpha", "bravo"],
		};
		for (const msg of captured) {
			const owner = runs.find((r) => msg.text.includes(`run ${runId8(r.runId)}`));
			expect(owner, `message has an attributable run header: ${msg.text.slice(0, 60)}`).toBeDefined();
			// Stage-scoped messages carry the stage identity.
			if (msg.text.includes("stage 1:shared-stage")) {
				expect(msg.text).toContain(`run ${runId8(owner!.runId)}`);
			}
			// The owner's workflow label is present; foreign workflow labels are not.
			expect(msg.text).toContain(owner!.workflow);
			for (const foreign of otherWorkflows[owner!.workflow]!) {
				// "bravo"/"charlie"/"alpha" must not appear inside another run's message.
				const header = msg.text.split("\n")[0]!;
				expect(header, `cross-leak: ${foreign} in ${owner!.workflow} message`).not.toContain(`| ${foreign} |`);
				expect(header).not.toContain(`${foreign} (`);
			}
		}

		// Per-thread ordering preserved end to end: messages arrive in fire
		// order on the shared target thread.
		const alphaMessages = captured.filter((m) => m.text.includes(`run ${runId8("alpha-run-0001")}`));
		expect(alphaMessages.map((m) => m.order)).toEqual([...alphaMessages.map((m) => m.order)].sort((a, b) => a - b));
		// First alpha message is its start; last is its terminal notice.
		expect(alphaMessages[0]!.text).toContain("workflow started");
		expect(alphaMessages[alphaMessages.length - 1]!.text).toContain("✅ run completed");
		// All delivered on the shared resolved target (multiplexed thread).
		for (const msg of captured) {
			expect(msg.scope).toEqual({ kind: "target", target: { chatId: CHAT, threadId: THREAD } });
		}

		// Terminal state recorded per run (FR-012).
		for (const run of runs) {
			expect(registry.get(run.runId)?.state).toBe("completed");
		}
	});

	it("Output envelope rendering keeps artifact references as text (Gap G4)", () => {
		const text = renderOutput({
			kind: "custom",
			artifacts: [
				{ handle: { kind: "fs", path: "/tmp/out.md" }, role: "primary" },
				{ handle: { kind: "url", href: "https://example.com" } },
			],
			data: { ok: true },
			meta: { stage: "s", stageNumber: 1, ts: "t", runId: "r" },
		});
		expect(text).toContain("output: custom");
		expect(text).toContain("fs /tmp/out.md");
		expect(text).toContain("url https://example.com");
		// The bridge never truncates — data serialized whole.
		expect(text).toContain('"ok":true');
	});
});