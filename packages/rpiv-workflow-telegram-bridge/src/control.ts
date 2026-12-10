/**
 * Bridge-owned run control (T021/T024, US2 + FR-013) — research D5/D6.
 *
 * Owns the documented control patterns:
 *  - cancel: abort the owned `AbortSignal` of a `bridge-spawned` running run
 *  - reply-as-continuation: `resumeWorkflowByRunId` via the run name alias
 *    (the documented conversation-continuation pattern; sessionPolicy
 *    "continue" semantics are stage-authored upstream)
 *  - spawn: `runWorkflowByName` with an external trigger + owned
 *    AbortSignal, self-gated (Gap G6) and fail-closed (FR-013)
 *
 * The bridge never injects into a live workflow context (Gap G2) — no such
 * public API exists; runs started outside the bridge are observation-only.
 */

import {
	runWorkflowByName as defaultRunWorkflowByName,
	resumeWorkflowByRunId as defaultResumeWorkflowByRunId,
} from "@juicesharp/rpiv-workflow";
import type { RunWorkflowResult } from "@juicesharp/rpiv-workflow";
import type { WorkflowHostContext } from "@juicesharp/rpiv-workflow/registration";
import type { TelegramDeliveryView } from "@carlitose86/pi-telegram-reactive/delivery";
import { sendTelegramView as defaultSendTelegramView } from "@carlitose86/pi-telegram-reactive/delivery";
import type { BridgeConfig } from "./config.ts";
import type { BindingRegistry, BindingTarget, WorkflowRunBinding } from "./registry.ts";
import { composeMessage } from "./labels.ts";

export type RunWorkflowByNameFn = typeof defaultRunWorkflowByName;
export type ResumeWorkflowByRunIdFn = typeof defaultResumeWorkflowByRunId;
export type SendViewFn = typeof defaultSendTelegramView;

export interface ControlDeps {
	registry: BindingRegistry;
	config: BridgeConfig;
	/** Host context handed to runWorkflowByName/resumeWorkflowByRunId. */
	host: WorkflowHostContext;
	send?: SendViewFn;
	runWorkflowByName?: RunWorkflowByNameFn;
	resumeWorkflowByRunId?: ResumeWorkflowByRunIdFn;
	log?: (line: string) => void;
	now?: () => Date;
}

export interface StartOutcome {
	started: boolean;
	reply: string;
	result?: RunWorkflowResult;
	runId?: string;
}

/** A pending bridge spawn awaiting its lifecycle onWorkflowStart claim. */
interface PendingSpawn {
	controller: AbortController;
	workflow: string;
	chatId: string;
	ts: string;
	/** Set once the lifecycle stream claimed the signal (releases the mutex). */
	claimed: boolean;
}

export class RunControl {
	private readonly deps: ControlDeps;
	private readonly send: SendViewFn;
	private readonly runWorkflowByName: RunWorkflowByNameFn;
	private readonly resumeWorkflowByRunId: ResumeWorkflowByRunIdFn;
	private readonly log: (line: string) => void;
	/** Self-mutex (Gap G6): the bridge serializes its own spawns. */
	private spawnInFlight = false;
	/** Spawns whose lifecycle onWorkflowStart has not yet claimed the signal. */
	private readonly pendingSpawns: PendingSpawn[] = [];
	/** Owned controllers keyed by runId (memory-only cancellation handles). */
	private readonly controllers = new Map<string, AbortController>();

	constructor(deps: ControlDeps) {
		this.deps = deps;
		this.send = deps.send ?? defaultSendTelegramView;
		this.runWorkflowByName = deps.runWorkflowByName ?? defaultRunWorkflowByName;
		this.resumeWorkflowByRunId = deps.resumeWorkflowByRunId ?? defaultResumeWorkflowByRunId;
		this.log = deps.log ?? (() => {});
	}

	/**
	 * Claim the owned AbortSignal for a run the lifecycle stream just
	 * announced. Called from the outbound pipeline when a run's trigger is
	 * `{kind:"external", source:"telegram"}`; upgrades the binding to
	 * `bridge-spawned` (data-model.md routing rule 4, FR-013).
	 */
	claimSpawnSignal(runId: string): { signal: AbortSignal; workflow: string; chatId: string } | undefined {
		const pending = this.pendingSpawns.shift();
		if (pending === undefined) return undefined;
		pending.claimed = true;
		// The spawn is announced: the concurrency bound now governs further
		// spawns, so the self-mutex is released (Gap G6).
		this.spawnInFlight = false;
		// Attach the controller regardless of binding existence — in production
		// the lifecycle announces the run BEFORE the binding is registered, so
		// the upgrade below is often a no-op and the outbound pipeline carries
		// the signal into `addRunning`; the controller attach is what makes
		// mid-run `/cancel` possible (FR-003/FR-013).
		this.controllers.set(runId, pending.controller);
		const binding = this.deps.registry.get(runId);
		if (binding !== undefined) {
			// Upgrade in place, keeping any target the lifecycle stream learned.
			this.deps.registry.upsert({
				...binding,
				origin: "bridge-spawned",
				spawnSignal: pending.controller.signal,
			});
		}
		return { signal: pending.controller.signal, workflow: pending.workflow, chatId: pending.chatId };
	}

	/**
	 * Attach an owned cancellation controller for a run (the control path owns
	 * the AbortController behind the memory-only `spawnSignal`). Used by the
	 * spawn claim paths and by external spawn integrations.
	 */
	attachController(runId: string, controller: AbortController): void {
		this.controllers.set(runId, controller);
	}

	/** Cancel a run via its owned AbortSignal. Only bridge-spawned runs. */
	cancelRun(runId: string): boolean {
		const binding = this.deps.registry.get(runId);
		if (binding === undefined || binding.origin !== "bridge-spawned") return false;
		if (binding.state !== "running") return false;
		if (binding.spawnSignal === undefined) return false;
		const controller = this.controllers.get(runId);
		if (controller === undefined) return false;
		controller.abort();
		this.log(`rpiv-telegram-bridge: cancelled bridge-spawned run ${runId} via owned signal`);
		return true;
	}

	/** In-thread reply for a command (same header convention as outbound). */
	async reply(
		workflow: string,
		runId: string | undefined,
		target: BindingTarget | undefined,
		body: string,
	): Promise<void> {
		const text =
			runId !== undefined
				? composeMessage({ workflow, runId }, undefined, body)
				: body;
		const view: TelegramDeliveryView = { text, parseMode: "plain" };
		await this.send(view, {
			scope: target !== undefined ? { kind: "target", target } : { kind: "instance" },
		});
	}

	/** `/status` reply content: binding state, workflow, runName, lastError. */
	statusReply(binding: WorkflowRunBinding): string {
		const lines = [
			`state: ${binding.state}`,
			`workflow: ${binding.workflow}`,
		];
		if (binding.runName !== undefined) lines.push(`runName: ${binding.runName}`);
		lines.push(`run: ${binding.runId}`);
		if (binding.origin === "bridge-spawned") lines.push("origin: bridge-spawned (cancellable via /cancel)");
		else lines.push("origin: observed (not started by the bridge)");
		if (binding.lastError !== undefined) lines.push(`lastError: ${binding.lastError.cause} (${binding.lastError.ts})`);
		return lines.join("\n");
	}

	/**
	 * `/start <name>` — Telegram-initiated spawning (FR-013). Fail closed:
	 * when `spawn.enabled` is false or bridge-spawned running bindings are at
	 * `spawn.maxConcurrent`, answer in-thread and start NOTHING.
	 */
	async handleStart(name: string, chatId: string): Promise<StartOutcome> {
		const spawn = this.deps.config.spawn;
		if (!spawn.enabled) {
			return {
				started: false,
				reply: `⚠ spawning from Telegram is disabled (spawn.enabled=false) — "/start ${name}" was not started`,
			};
		}
		const active = this.deps.registry.runningCount("bridge-spawned");
		if (active >= spawn.maxConcurrent) {
			return {
				started: false,
				reply: `⚠ at the spawn concurrency bound (${active}/${spawn.maxConcurrent}) — "/start ${name}" was not started`,
			};
		}
		if (this.spawnInFlight) {
			return {
				started: false,
				reply: "⚠ the bridge is already spawning a run — try again once it has started (self-mutex, Gap G6)",
			};
		}
		this.spawnInFlight = true;
		const controller = new AbortController();
		const pending: PendingSpawn = {
			controller,
			workflow: name,
			chatId,
			ts: (this.deps.now ?? (() => new Date()))().toISOString(),
			claimed: false,
		};
		this.pendingSpawns.push(pending);
		// T031 hand-off: the run is dispatched WITHOUT awaiting its completion
		// inside the serialized inbound queue — the answer comes back immediately
		// while the run lives on in the background. The lifecycle stream claims
		// the owned signal via `claimSpawnSignal` (wired in src/index.ts), so a
		// mid-run `/cancel` finds a cancellable `bridge-spawned`+`running`
		// binding (FR-003/FR-013) and other threads' interactions are not delayed
		// (SC-005). A pre-start refusal (no lifecycle announcement, failed
		// envelope) is logged at settle; the in-thread reply already went out as
		// started.
		void this.runWorkflowByName(this.deps.host, name, name, {
			trigger: { kind: "external", source: "telegram", ref: chatId },
			signal: controller.signal,
		})
			.then((result) => this.settleSpawn(pending, result))
			.catch((err) => {
				this.releaseSpawn(pending);
				this.log(
					`rpiv-telegram-bridge: /start "${name}" threw (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)})`,
				);
			});
		return { started: true, reply: `✅ started "${name}"` };
	}

	/** Release the self-mutex + pending slot for an unclaimed spawn (Gap G6). */
	private releaseSpawn(pending: PendingSpawn): void {
		if (!pending.claimed) this.spawnInFlight = false;
		const idx = this.pendingSpawns.indexOf(pending);
		if (idx >= 0) this.pendingSpawns.splice(idx, 1);
	}

	/** Background settle of a dispatched spawn: fallback upgrade + logging. */
	private settleSpawn(pending: PendingSpawn, result: RunWorkflowResult): void {
		if (!pending.claimed) this.releaseSpawn(pending);
		if (result.runId !== undefined) {
			// Fallback for runs whose lifecycle claim did not reach the binding
			// (e.g. the claim arrived before registration): upgrade in place.
			const binding = this.deps.registry.get(result.runId);
			if (binding !== undefined && binding.origin !== "bridge-spawned") {
				this.deps.registry.upsert({
					...binding,
					origin: "bridge-spawned",
					spawnSignal: pending.controller.signal,
				});
			}
			this.controllers.set(result.runId, pending.controller);
		} else if (!result.success) {
			this.log(
				`rpiv-telegram-bridge: /start "${pending.workflow}" was not started: ${result.error ?? "unknown"}`,
			);
		}
	}

	/**
	 * Reply-as-continuation for ended runs (research D5). Resumes via
	 * `resumeWorkflowByRunId` using the run name alias when the binding
	 * carries one; otherwise the reply is captured and the run reported as
	 * ended ("captured — run has ended").
	 */
	async handleResumeContinuation(
		binding: WorkflowRunBinding,
		text: string,
	): Promise<{ resumed: boolean; reply: string }> {
		const ts = (this.deps.now ?? (() => new Date()))().toISOString();
		if (binding.runName === undefined) {
			this.deps.registry.queueContinuation(binding.runId, text, ts);
			return { resumed: false, reply: "captured — run has ended" };
		}
		// Documented continuation pattern: resume by run name alias. T035: the
		// resume carries a FRESH owned AbortSignal — a cancelled bridge-spawned
		// run's `spawnSignal` is already aborted, and passing it through would
		// make the resume fail immediately (data-model.md transition table).
		// The resumed run is dispatched without awaiting completion (same
		// hand-off as `/start`, SC-005); acceptance is confirmed at settle.
		const controller = new AbortController();
		const resumedFrom = binding.runId;
		void this.resumeWorkflowByRunId(this.deps.host, binding.runName, {
			signal: controller.signal,
		})
			.then((result) => {
				if (result.success && result.runId !== undefined) {
					// data-model.md: resume accepted → running (new runId;
					// continuation link kept).
					const next = this.deps.registry.get(result.runId);
					if (next !== undefined) {
						this.deps.registry.upsert({ ...next, continuationOf: resumedFrom });
					}
					this.controllers.set(result.runId, controller);
				} else {
					this.deps.registry.queueContinuation(resumedFrom, text, ts);
					this.log(
						`rpiv-telegram-bridge: resume of "${binding.runName}" was refused: ${result.error ?? "unknown"} — continuation captured`,
					);
				}
			})
			.catch((err) => {
				this.deps.registry.queueContinuation(resumedFrom, text, ts);
				this.log(
					`rpiv-telegram-bridge: resume of "${binding.runName}" threw (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}) — continuation captured`,
				);
			});
		return { resumed: true, reply: `▶ continuation applied — resumed "${binding.runName}"` };
	}
}