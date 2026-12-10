/**
 * Extension entry (T014) — the RPIV Workflow Telegram Bridge.
 *
 * `pi.on("session_start")`: load config; when disabled/absent register zero
 * listeners, zero update handlers, write zero files (contracts/bridge-config.md
 * I2 — workflow behavior indistinguishable from the no-extension baseline).
 * When enabled: reconcile the registry (restart reconciliation) and register
 * the lifecycle bundle + inbound handler + activity target resolution +
 * diagnostics. `pi.on("session_shutdown")`: flush registry persistence and
 * dispose everything.
 *
 * Imports are limited to the allow-list of contracts/upstream-imports.md
 * (Constitution III).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowHostContext } from "@juicesharp/rpiv-workflow/registration";
import { registerLifecycle } from "@juicesharp/rpiv-workflow/startup";
import { registerTelegramActivityHandler } from "@carlitose86/pi-telegram-reactive/activity";
import { sendTelegramView } from "@carlitose86/pi-telegram-reactive/delivery";
import { loadBridgeConfig, resolveAgentDir } from "./config.ts";
import type { BridgeConfig } from "./config.ts";
import { BindingRegistry, bindingsFileFor } from "./registry.ts";
import { FaultContainment } from "./faults.ts";
import { OutboundPipeline } from "./outbound.ts";
import { InboundInterception } from "./inbound.ts";
import { RunControl } from "./control.ts";
import { BridgeRuntimeEvents } from "./runtime-events.ts";
import { terminalNotice } from "./labels.ts";

const BRIDGE_ACTIVITY_HANDLER_ID = "rpiv-telegram-bridge-targets";

interface SessionWiring {
	dispose: () => void;
	/** Exposed for restart-reconciliation inspection (tests/diagnostics). */
	registry: BindingRegistry;
	/** Resolve once all queued inbound processing has settled (tests/drain). */
	whenIdle: () => Promise<void>;
}

/**
 * One best-effort Telegram notice through a different scope (target→instance
 * fallback). Returns whether a notice was delivered.
 */
async function trySurfaceNotice(text: string): Promise<boolean> {
	const result = await sendTelegramView({ text, parseMode: "plain" }, { scope: { kind: "instance" } });
	return result.ok;
}

function buildHostContext(cwd: string): WorkflowHostContext {
	return {
		cwd,
		hasUI: true,
		ui: {
			notify: (message: string, _level?: "info" | "warning" | "error") => {
				console.error(`[rpiv-telegram-bridge] ${message}`);
			},
		},
		sessionManager: {
			getBranch: () => [],
			getSessionId: () => "rpiv-telegram-bridge",
			getSessionFile: () => undefined,
		},
		waitForIdle: async () => {},
		maxConcurrency: 1,
		spawnChild: async () => {
			// Bridge-initiated skill stages need a real execution host
			// (rpiv-pi owns SdkWorkflowHost); the observer-grade default fails
			// closed with a clear cause instead of guessing.
			throw new Error("bridge-spawn requires an execution-host integration (rpiv-pi) — see README");
		},
		// SAFETY: this is an observer-grade structural host — the fields the
		// bridge's spawn/resume paths actually invoke are exact; `spawnChild`
		// fails closed with a clear cause rather than guessing, so the cast
		// cannot silently mis-execute a workflow stage.
	} as unknown as WorkflowHostContext;
}

export function createBridgeSession(cwd: string, agentDir: string, host: WorkflowHostContext, log: (line: string) => void): SessionWiring | undefined {
	// Config gate (I2): disabled/absent ⇒ nothing is registered, nothing written.
	const { config, diagnostic, warnings } = loadBridgeConfig({ cwd, agentDir });
	for (const warning of warnings) log(`rpiv-telegram-bridge: ${warning}`);
	if (config === null) {
		if (diagnostic !== undefined) log(diagnostic);
		return undefined;
	}

	const registry = new BindingRegistry();
	const bindingsFile = bindingsFileFor(agentDir);
	const faults = new FaultContainment({
		log: (record) =>
			log(
				`failure run=${record.runId ?? "-"} workflow=${record.workflow ?? "-"} stage=${record.stage ?? "-"} thread=${record.threadId ?? "-"} cause=${record.cause}`,
			),
		trySurface: async (_record, noticeText) => trySurfaceNotice(noticeText),
	});

	// T031: RunControl is constructed BEFORE the pipeline so the outbound
	// lifecycle stream can claim the owned AbortSignal of telegram-external
	// spawns (FR-013/FR-003): an external-triggered run is upgraded to
	// `bridge-spawned` with its owned signal while live, making mid-run
	// `/cancel` cancellable.
	const control = new RunControl({ registry, config, host, log });
	const pipeline = new OutboundPipeline({
		registry,
		faults,
		config,
		claimSpawn: (runId) => control.claimSpawnSignal(runId),
		log,
	});
	const inbound = new InboundInterception({ registry, faults, control, log });
	const runtimeEvents = new BridgeRuntimeEvents({ registry });

	const disposers: Array<() => void> = [];

	// Defense in depth: if any registration below throws mid-sequence (e.g. a
	// duplicate activity-handler id when the extension is loaded into more than
	// one session of the same process), everything already registered is
	// disposed — no lifecycle-listener bundle may leak into the global registry.
	const disposeAll = (): void => {
		for (const dispose of disposers.splice(0).reverse()) {
			try {
				dispose();
			} catch {
				/* best-effort teardown */
			}
		}
	};

	// Restart reconciliation (T006): retire terminal bindings, mark
	// non-terminals ended-unknown with one restart notice, drop stale targets.
	const outcome = registry.reconcile(bindingsFile, (record) => {
		void pipeline
			.sendNotice(record.runId, record.workflow, terminalNotice("ended"))
			.catch(() => {});
	});
	if (outcome.reconciled) {
		log(
			`rpiv-telegram-bridge: reconciled ${outcome.retired.length} retired, ${outcome.endedUnknown.length} ended-unknown binding(s)`,
		);
	}
	if (outcome.droppedStaleFile) {
		log("rpiv-telegram-bridge: dropped stale bindings file (beyond reconciliation window)");
	}

	// Lifecycle observation bundle (research D1).
	try {
		disposers.push(
			registerLifecycle(pipeline.listeners()),
		);

		// Live target resolution from /activity (research D4). FR-005/Constitution I:
		// the handler body runs inside containment — a throwing target resolution
		// never escapes into the upstream activity stream.
		disposers.push(
			registerTelegramActivityHandler({
				id: BRIDGE_ACTIVITY_HANDLER_ID,
				handle: (event) => {
					void faults.contain(
						{ threadId: event.target?.threadId },
						async () => {
							pipeline.observeActivityTarget(event.target);
						},
					);
				},
			}),
		);

		// Inbound interception (FR-003).
		disposers.push(inbound.register());

		// Diagnostics (research D8): runtime events + optional status row.
		runtimeEvents.record("bridge-started", undefined, { config: describeConfig(config) });
		disposers.push(runtimeEvents.registerStatusLine());
	} catch (err) {
		// Mid-way registration failure: undo everything already wired so the
		// child session (or any second wiring attempt) leaves zero residue.
		disposeAll();
		throw err;
	}

	runtimeEvents.record("bridge-ready");

	return {
		registry,
		whenIdle: () => inbound.whenIdle(),
		dispose: () => {
			// Flush registry persistence BEFORE disposing (T014).
			try {
				registry.persist(bindingsFile);
			} catch (err) {
				log(`rpiv-telegram-bridge: failed to persist bindings (${err instanceof Error ? err.message : String(err)})`);
			}
			disposeAll();
			runtimeEvents.dispose();
		},
	};
}

function describeConfig(config: BridgeConfig): Record<string, unknown> {
	return {
		targetProfile: config.targetProfile ?? null,
		chatId: config.chatId ?? null,
		spawnEnabled: config.spawn.enabled,
		spawnMaxConcurrent: config.spawn.maxConcurrent,
		logLevel: config.logLevel,
	};
}

export default function rpivTelegramBridge(pi: ExtensionAPI): void {
	const log = (line: string): void => {
		console.error(line);
	};
	let wiring: SessionWiring | undefined;

	pi.on("session_start", async () => {
		// FR-005/Constitution I: the top-level wiring callback is contained — a
		// failure to load config or build the session leaves the host agent and
		// all workflows unaffected (bridge inactive, one logged diagnostic).
		try {
			if (wiring !== undefined) {
				// Re-entered session_start in the same process (session reload,
				// or a second wiring attempt): dispose the previous wiring BEFORE
				// re-wiring so no lifecycle bundle from the prior attempt lingers.
				log("rpiv-telegram-bridge: session_start re-entry — disposing previous wiring");
				wiring.dispose();
				wiring = undefined;
			}
			const cwd = process.cwd();
			const agentDir = resolveAgentDir();
			const host = buildHostContext(cwd);
			wiring = createBridgeSession(cwd, agentDir, host, log);
		} catch (err) {
			log(
				`rpiv-telegram-bridge: session_start wiring failed (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}) — bridge inactive`,
			);
		}
	});

	pi.on("session_shutdown", async () => {
		wiring?.dispose();
		wiring = undefined;
	});
}