/**
 * Outbound pipeline (T012/T013, US1 — FR-001/FR-011/FR-012 outbound half).
 *
 * Registers a lifecycle listener bundle via `registerLifecycle()` from
 * `@juicesharp/rpiv-workflow/startup` (research D1); renders every lifecycle
 * event as a `BridgedMessage` (data-model.md) with authored attribution
 * header (FR-011) and delivers it via `sendTelegramView()` from
 * `@carlitose86/pi-telegram-reactive/delivery` (research D3).
 *
 * - Scope: `{kind:"target", target}` when the binding target is resolved
 *   (learned from `/activity` targets or config `chatId`), else
 *   `{kind:"instance"}`.
 * - Text views only; artifacts as references (Gap G4); the bridge never
 *   truncates — chunking is the delivery layer's job.
 * - viewHandle lifecycle: edit-on-retry / delete-on-supersede, generation-
 *   bound; on staleness re-send fresh and log.
 * - Terminal notices on run end (FR-012); in-flight messages after a
 *   terminal notice are dropped with the drop logged.
 * - Delivery failure: FailureRecord + exactly one fallback-scope notice
 *   (target→instance); on terminal delivery failure against a resolved
 *   target, retire the stale target and degrade to instance scope.
 * - Target-scope authorization failure (`target-unauthorized` /
 *   `target-unavailable`): retire the offending explicit target and retry
 *   the same rendered message ONCE in instance scope — one bounded retry,
 *   never a loop, and never for `commit-unknown`/`transport-*` (a partially
 *   committed send must not double-post).
 * - Every listener body runs inside src/faults.ts containment.
 */

import type {
	LifecycleContext,
	LifecycleListeners,
	Output,
	StageRef,
	UnitEvent,
} from "@juicesharp/rpiv-workflow/registration";
import type { RunWorkflowResult } from "@juicesharp/rpiv-workflow";
import type {
	TelegramDeliveryHandle,
	TelegramDeliveryResult,
	TelegramDeliveryScope,
	TelegramDeliveryView,
} from "@carlitose86/pi-telegram-reactive/delivery";
import {
	sendTelegramView as defaultSendTelegramView,
	editTelegramView as defaultEditTelegramView,
	deleteTelegramView as defaultDeleteTelegramView,
} from "@carlitose86/pi-telegram-reactive/delivery";
import { composeMessage, terminalNotice, runId8 } from "./labels.ts";
import type { StageIdentity } from "./labels.ts";
import type { BindingRegistry, BindingTarget } from "./registry.ts";
import { stateFromRunResult } from "./registry.ts";
import type { FaultContainment, FailureContext } from "./faults.ts";

export type SendTelegramViewFn = typeof defaultSendTelegramView;
export type EditTelegramViewFn = typeof defaultEditTelegramView;
export type DeleteTelegramViewFn = typeof defaultDeleteTelegramView;

/** Memory-only rendered message (data-model.md `BridgedMessage`). */
export interface BridgedMessage {
	runId: string;
	workflow: string;
	runName?: string;
	stage?: StageIdentity;
	unit?: { role: string; index: number; unitId?: string; label: string };
	event: string;
	body: string;
	target?: BindingTarget;
	viewHandle?: TelegramDeliveryHandle;
}

export interface OutboundDeps {
	registry: BindingRegistry;
	faults: FaultContainment;
	config: { chatId?: string };
	/**
	 * Claims the owned AbortSignal for telegram-external spawns (FR-013):
	 * upgrades the binding to `bridge-spawned` when the lifecycle stream
	 * announces a run the bridge itself triggered.
	 */
	claimSpawn?: (runId: string) => { signal: AbortSignal; workflow: string; chatId: string } | undefined;
	send?: SendTelegramViewFn;
	edit?: EditTelegramViewFn;
	del?: DeleteTelegramViewFn;
	log?: (line: string) => void;
	now?: () => Date;
}

const TERMINAL_NOTICES = new Set(["completed", "cancelled", "failed", "ended"]);

/**
 * Failure reasons that authorize the bounded instance-scope retry after a
 * target-scope send. Deliberately excludes `commit-unknown` and
 * `transport-*` (the send may have partially committed — a retry could
 * double-post) and `runtime-unavailable` (instance scope fails identically).
 */
const DEGRADABLE_FAILURE_REASONS: ReadonlySet<string> = new Set(["target-unauthorized", "target-unavailable"]);

function stageIdentityOf(stage: StageRef): StageIdentity {
	const identity: StageIdentity = { name: stage.name, stageNumber: stage.stageNumber };
	if (stage.kind === "skill") identity.skill = stage.skill;
	return identity;
}

function unitIdentityOf(unit: UnitEvent): NonNullable<BridgedMessage["unit"]> {
	const u: NonNullable<BridgedMessage["unit"]> = { role: unit.role, index: unit.index, label: unit.label };
	if (unit.unitId !== undefined) u.unitId = unit.unitId;
	return u;
}

/** Render an `Output` envelope (research D2); artifacts as text references (Gap G4). */
export function renderOutput(output: Output): string {
	const lines: string[] = [`output: ${output.kind}`];
	if (output.data !== undefined && output.data !== null) {
		lines.push(`data: ${JSON.stringify(output.data)}`);
	}
	for (const artifact of output.artifacts ?? []) {
		const h = artifact.handle;
		const role = artifact.role !== undefined ? ` (${artifact.role})` : "";
		switch (h.kind) {
			case "fs":
				lines.push(`artifact${role}: fs ${h.path}`);
				break;
			case "url":
				lines.push(`artifact${role}: url ${h.href}`);
				break;
			case "opaque":
				lines.push(`artifact${role}: opaque ${h.id}`);
				break;
			case "inline":
				lines.push(`artifact${role}: inline ${h.mime ?? "application/octet-stream"} (${h.bytes.byteLength} bytes)`);
				break;
		}
	}
	return lines.join("\n");
}

export class OutboundPipeline {
	private readonly registry: BindingRegistry;
	private readonly faults: FaultContainment;
	private readonly deps: OutboundDeps;
	private readonly send: SendTelegramViewFn;
	private readonly edit: EditTelegramViewFn;
	private readonly del: DeleteTelegramViewFn;
	private readonly log: (line: string) => void;
	/** Live instance target learned from `/activity` events (research D4). */
	private instanceTarget: BindingTarget | undefined;
	/** viewHandle store keyed by message slot (runId|event|stage|unit). */
	private readonly handles = new Map<string, TelegramDeliveryHandle>();
	/** Count of delivered attributed messages per run (SC-001 completeness). */
	private readonly deliveredCount = new Map<string, number>();
	/** Runs for which the "no target resolved — instance scope" diagnostic fired. */
	private readonly noTargetDiagnosed = new Set<string>();
	/** chatId of a config target that failed target authorization — never routed into again. */
	private retiredConfigChatId: number | undefined;

	constructor(deps: OutboundDeps) {
		this.registry = deps.registry;
		this.faults = deps.faults;
		this.deps = deps;
		this.send = deps.send ?? defaultSendTelegramView;
		this.edit = deps.edit ?? defaultEditTelegramView;
		this.del = deps.del ?? defaultDeleteTelegramView;
		this.log = deps.log ?? (() => {});
	}

	/** Update the instance target from an `/activity` envelope target (D4). */
	observeActivityTarget(target: { chatId: number; threadId?: number } | undefined): void {
		if (target !== undefined) this.instanceTarget = { chatId: target.chatId, threadId: target.threadId };
	}

	getInstanceTarget(): BindingTarget | undefined {
		return this.instanceTarget;
	}

	deliveredMessageCount(runId: string): number {
		return this.deliveredCount.get(runId) ?? 0;
	}

	private resolveTarget(runId: string): BindingTarget | undefined {
		const binding = this.registry.get(runId);
		return binding?.target ?? this.instanceTarget ?? this.configTarget();
	}

	private configTarget(): BindingTarget | undefined {
		const chatId = this.deps.config.chatId;
		if (chatId === undefined) return undefined;
		const numeric = Number(chatId);
		if (!Number.isFinite(numeric)) return undefined;
		if (numeric === this.retiredConfigChatId) return undefined;
		return { chatId: numeric };
	}

	private static sameTarget(a: BindingTarget | undefined, b: BindingTarget | undefined): boolean {
		return a !== undefined && b !== undefined && a.chatId === b.chatId && a.threadId === b.threadId;
	}

	/**
	 * Retire the explicit target that just failed authorization — bounded to
	 * the source actually attempted (binding target, learned instance target,
	 * or config chatId). Subsequent messages fall through to the remaining
	 * resolution chain instead of re-attempting the same bad target.
	 */
	private retireOffendingTarget(runId: string, target: BindingTarget): void {
		if (OutboundPipeline.sameTarget(this.registry.get(runId)?.target, target)) {
			this.registry.setTarget(runId, undefined);
		}
		if (OutboundPipeline.sameTarget(this.instanceTarget, target)) {
			this.instanceTarget = undefined;
		}
		if (OutboundPipeline.sameTarget(this.configTarget(), target)) {
			this.retiredConfigChatId = target.chatId;
		}
	}

	private scopeFor(target: BindingTarget | undefined): TelegramDeliveryScope {
		return target !== undefined ? { kind: "target", target } : { kind: "instance" };
	}

	private handleKey(msg: Pick<BridgedMessage, "runId" | "event" | "stage" | "unit">): string {
		return [
			msg.runId,
			msg.event,
			msg.stage !== undefined ? `${msg.stage.stageNumber}:${msg.stage.name}` : "",
			msg.unit !== undefined ? `${msg.unit.role}:${msg.unit.index}` : "",
		].join("|");
	}

	/**
	 * Deliver one rendered message. Handles viewHandle lifecycle:
	 * edit-on-retry when a prior handle for the same slot exists and its
	 * generation is current; delete-on-supersede for stale prior handles;
	 * re-send fresh + log on staleness.
	 */
	async deliver(msg: BridgedMessage): Promise<TelegramDeliveryResult<TelegramDeliveryHandle> | undefined> {
		// No-liveness-after-terminal: drop in-flight messages after a terminal
		// notice, with the drop logged (data-model.md invariant).
		if (this.registry.terminalNoticeSent.has(msg.runId)) {
			this.log(`rpiv-telegram-bridge: dropped in-flight message for terminal run ${msg.runId} (${msg.event})`);
			return undefined;
		}
		const binding = this.registry.get(msg.runId);
		const target = msg.target ?? binding?.target ?? this.instanceTarget ?? this.configTarget();
		// One-time resolution diagnostic: a run whose first delivery resolves no
		// target at all says why delivery rides instance scope (no silent start).
		if (target === undefined && !this.noTargetDiagnosed.has(msg.runId)) {
			this.noTargetDiagnosed.add(msg.runId);
			this.log(
				`rpiv-telegram-bridge: no Telegram target resolved for run ${msg.runId} (no binding target, no /activity instance target, no config chatId) — delivering in instance scope`,
			);
		}
		const text = composeMessage(
			{ workflow: msg.workflow, runId: msg.runId, runName: msg.runName },
			msg.stage,
			msg.body,
		);
		const view: TelegramDeliveryView = { text, parseMode: "plain" };
		const key = this.handleKey(msg);
		const prior = this.handles.get(key);

		if (prior !== undefined && msg.event !== "terminal") {
			// Edit-on-retry path: try editing the existing handle first.
			const edited = await this.edit(prior, view);
			if (edited.ok) {
				this.handles.set(key, edited.value);
				return edited;
			}
			// Stale or otherwise unfixed handle — re-send fresh and log.
			this.log(`rpiv-telegram-bridge: view handle stale for ${key} (${edited.reason}) — re-sending fresh`);
			this.handles.delete(key);
			const staleDelete = await this.del(prior);
			if (!staleDelete.ok && staleDelete.reason !== "stale-handle") {
				this.log(`rpiv-telegram-bridge: delete-on-supersede failed for ${key} (${staleDelete.reason})`);
			}
		} else if (prior !== undefined && msg.event === "terminal") {
			// Delete-on-supersede: terminal notice supersedes prior slot content.
			const removed = await this.del(prior);
			if (!removed.ok && removed.reason !== "stale-handle") {
				this.log(`rpiv-telegram-bridge: delete-on-supersede failed for ${key} (${removed.reason})`);
			}
			this.handles.delete(key);
		}

		let result: TelegramDeliveryResult<TelegramDeliveryHandle>;
		try {
			result = await this.send(view, { scope: this.scopeFor(target) });
		} catch (err) {
			// A throwing send is contained here too — the pipeline is safe on
			// every call path, not only through the guarded listeners().
			await this.faults.recordFailure(
				{ runId: msg.runId, workflow: msg.workflow, threadId: target?.threadId },
				err instanceof Error ? `${err.name}: ${err.message}` : String(err),
				`⚠ bridge delivery error for run ${runId8(msg.runId)}`,
			);
			if (target !== undefined && this.registry.isTerminal(msg.runId)) {
				this.registry.setTarget(msg.runId, undefined);
				this.log(
					`rpiv-telegram-bridge: retiring stale target for terminal run ${msg.runId} — lost channel logged, degrading to instance scope`,
				);
			}
			return undefined;
		}
		if (result.ok) {
			this.handles.set(key, result.value);
			this.deliveredCount.set(msg.runId, (this.deliveredCount.get(msg.runId) ?? 0) + 1);
			return result;
		}
		// Target-scope authorization failure: degrade instead of dying — retire
		// the offending explicit target and retry the SAME rendered message once
		// in instance scope. A single bad target no longer silences the whole
		// run's stream (FR-006 containment unchanged).
		if (target !== undefined && DEGRADABLE_FAILURE_REASONS.has(result.reason)) {
			this.retireOffendingTarget(msg.runId, target);
			this.log(
				`rpiv-telegram-bridge: retiring stale target for run ${msg.runId} (${result.reason}) — lost channel logged, degrading to instance scope`,
			);
			const retry = await this.send(view, { scope: { kind: "instance" } });
			if (retry.ok) {
				this.handles.set(key, retry.value);
				this.deliveredCount.set(msg.runId, (this.deliveredCount.get(msg.runId) ?? 0) + 1);
				// Exactly one FailureRecord even though the retry delivered.
				await this.faults.recordFailure(
					{ runId: msg.runId, workflow: msg.workflow, threadId: target.threadId },
					`delivery failed (${result.reason}: ${result.message}) — target retired, message degraded to instance scope`,
					`⚠ bridge delivery error for run ${runId8(msg.runId)}: ${result.reason}`,
				);
				return retry;
			}
		}
		// Delivery failure (FR-006): FailureRecord + one fallback-scope notice.
		await this.handleDeliveryFailure(msg, target, result);
		return result;
	}

	private async handleDeliveryFailure(
		msg: BridgedMessage,
		target: BindingTarget | undefined,
		result: { ok: false; reason: string; message: string },
	): Promise<void> {
		const cause = `delivery failed (${result.reason}: ${result.message})`;
		// FailureRecord + exactly one best-effort notice through a different
		// scope (the target→instance fallback lives in the surfacing dep).
		await this.faults.recordFailure(
			{ runId: msg.runId, workflow: msg.workflow, threadId: target?.threadId },
			cause,
			`⚠ bridge delivery error for run ${runId8(msg.runId)}: ${cause}`,
		);
		// Terminal delivery failure against a resolved target: retire the
		// stale target so it is never routed into again; later deliveries
		// degrade to instance scope where available.
		if (target !== undefined && this.registry.isTerminal(msg.runId)) {
			this.registry.setTarget(msg.runId, undefined);
			this.log(
				`rpiv-telegram-bridge: retiring stale target for terminal run ${msg.runId} — lost channel logged, degrading to instance scope`,
			);
		}
	}

	/** Build the lifecycle listener bundle (research D1). */
	listeners(): LifecycleListeners {
		const self = this;
		// FR-006: every contained failure carries run/workflow/stage/thread
		// diagnostics — extracted from the lifecycle event context (always the
		// argument carrying runId+workflow) instead of an empty context.
		const contextFromArgs = (args: unknown[]): FailureContext => {
			const context: FailureContext = {};
			for (let i = args.length - 1; i >= 0; i--) {
				const a = args[i];
				if (typeof a === "object" && a !== null && "runId" in a && "workflow" in a) {
					const ctx = a as { runId: string; workflow: string };
					context.runId = ctx.runId;
					context.workflow = ctx.workflow;
					const threadId = self.registry.get(ctx.runId)?.target?.threadId;
					if (threadId !== undefined) context.threadId = threadId;
					break;
				}
			}
			return context;
		};
		const guarded =
			<TArgs extends unknown[]>(fn: (...args: TArgs) => void | Promise<void>) =>
			(...args: TArgs): Promise<void> =>
				self.faults.contain(contextFromArgs(args), () => fn(...args));

		const sendEvent = async (
			event: string,
			ctx: LifecycleContext,
			stage: StageIdentity | undefined,
			unit: BridgedMessage["unit"],
			body: string,
		): Promise<void> => {
			const binding = self.registry.get(ctx.runId);
			await self.deliver({
				runId: ctx.runId,
				workflow: ctx.workflow,
				runName: binding?.runName,
				stage,
				unit,
				event,
				body,
				target: binding?.target,
			});
		};

		return {
			onWorkflowStart: guarded(async (ctx: LifecycleContext) => {
			const externalSpawn =
				ctx.trigger.kind === "external" && ctx.trigger.source === "telegram";
			const claimed = externalSpawn ? this.deps.claimSpawn?.(ctx.runId) : undefined;
			const binding = this.registry.addRunning({
				runId: ctx.runId,
				workflow: ctx.workflow,
				cwd: ctx.cwd,
				state: "running",
				origin: claimed !== undefined ? "bridge-spawned" : "observed",
				spawnSignal: claimed?.signal,
				target: this.resolveTarget(ctx.runId),
				pendingContinuations: [],
			});
				if (binding === undefined) {
					self.log(`rpiv-telegram-bridge: design bound reached — not binding run ${ctx.runId}`);
					return;
				}
				await sendEvent("workflow-start", ctx, undefined, undefined, `▶ workflow started (${ctx.totalStages} stage(s))`);
			}),
			onStageStart: guarded(async (stage: StageRef, ctx: LifecycleContext) => {
				await sendEvent("stage-start", ctx, stageIdentityOf(stage), undefined, `… stage ${stage.stageNumber}:${stage.name} started`);
			}),
			onStageEnd: guarded(async (stage: StageRef, output: Output, ctx: LifecycleContext) => {
				await sendEvent("stage-end", ctx, stageIdentityOf(stage), undefined, renderOutput(output));
			}),
			onStageRetry: guarded(async (stage: StageRef, attempt: number, ctx: LifecycleContext) => {
				await sendEvent("stage-retry", ctx, stageIdentityOf(stage), undefined, `↻ stage ${stage.stageNumber}:${stage.name} retry attempt ${attempt}`);
			}),
			onStageError: guarded(async (stage: StageRef, error: string, ctx: LifecycleContext) => {
				await sendEvent("stage-error", ctx, stageIdentityOf(stage), undefined, `✗ stage ${stage.stageNumber}:${stage.name} error: ${error}`);
			}),
			onRoute: guarded(async (from: StageRef, to: string, ctx: LifecycleContext) => {
				await sendEvent("route", ctx, stageIdentityOf(from), undefined, `→ route ${from.name} → ${to}`);
			}),
			onLoopStart: guarded(async (stage: StageRef, info: { kind: string }, ctx: LifecycleContext) => {
				await sendEvent("loop-start", ctx, stageIdentityOf(stage), undefined, `⟳ loop ${info.kind} started in ${stage.name}`);
			}),
			onUnitStart: guarded(async (stage: StageRef, unit: UnitEvent, ctx: LifecycleContext) => {
				await sendEvent("unit-start", ctx, stageIdentityOf(stage), unitIdentityOf(unit), `… unit ${unit.label} (${unit.role}) started`);
			}),
			onUnitEnd: guarded(async (stage: StageRef, unit: UnitEvent, output: Output, ctx: LifecycleContext) => {
				await sendEvent("unit-end", ctx, stageIdentityOf(stage), unitIdentityOf(unit), renderOutput(output));
			}),
			onUnitHalt: guarded(async (stage: StageRef, unit: UnitEvent, reason: string, ctx: LifecycleContext) => {
				await sendEvent("unit-halt", ctx, stageIdentityOf(stage), unitIdentityOf(unit), `‖ unit ${unit.label} halted: ${reason}`);
			}),
			onLoopCap: guarded(async (stage: StageRef, info: { kind: string; count: number; max: number }, ctx: LifecycleContext) => {
				await sendEvent("loop-cap", ctx, stageIdentityOf(stage), undefined, `⚑ loop cap tripped in ${stage.name} (${info.count}/${info.max})`);
			}),
			onWorkflowEnd: guarded(async (result: RunWorkflowResult, ctx: LifecycleContext) => {
				await self.onWorkflowEnd(result, ctx);
			}),
		};
	}

	/** Terminal state transition + notice (FR-012, T013). */
	async onWorkflowEnd(result: RunWorkflowResult, ctx: LifecycleContext): Promise<void> {
		const state = stateFromRunResult(result);
		const binding = this.registry.get(ctx.runId);
		this.registry.setState(ctx.runId, state === "running" ? "failed" : state);
		const noticeKind =
			state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "failed";
		const cause = result.termination && "error" in result.termination ? result.termination.error : result.error;
		const body = terminalNotice(
			TERMINAL_NOTICES.has(noticeKind) ? (noticeKind as "completed" | "cancelled" | "failed") : "failed",
			cause,
		);
		const delivered = await this.deliver({
			runId: ctx.runId,
			workflow: ctx.workflow,
			runName: binding?.runName,
			event: "terminal",
			body,
			target: binding?.target,
		});
		// Only a SUCCESSFUL terminal notice arms the no-liveness-after-terminal
		// drop rule; a failed terminal delivery retires the target (in
		// handleDeliveryFailure) and later messages degrade to instance scope.
		if (delivered?.ok === true) this.registry.markTerminalNoticeSent(ctx.runId);
		else this.log(`rpiv-telegram-bridge: terminal notice for run ${ctx.runId} was not delivered`);
	}

	/** Send one attributed notice outside the lifecycle stream (e.g. restart notice). */
	async sendNotice(
		runId: string,
		workflow: string,
		body: string,
		stage?: StageIdentity,
	): Promise<void> {
		const binding = this.registry.get(runId);
		await this.deliver({
			runId,
			workflow,
			runName: binding?.runName,
			event: "notice",
			body,
			stage,
			target: binding?.target,
		});
	}
}

export { TERMINAL_NOTICES, runId8 };