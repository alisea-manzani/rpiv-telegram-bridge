/**
 * Bridge diagnostics (T025, FR-006/FR-008 diagnostics duty) — research D8.
 *
 * `recordTelegramRuntimeEvent()` from `/outbound` for bridge lifecycle
 * events visible via `/telegram-status`, plus the optional config-gated
 * status row `rpiv-bridge: N run(s) active` via
 * `registerTelegramStatusLineProvider` from `/status`.
 */

import { recordTelegramRuntimeEvent as defaultRecordTelegramRuntimeEvent } from "@carlitose86/pi-telegram-reactive/outbound";
import {
	registerTelegramStatusLineProvider as defaultRegisterStatusLineProvider,
} from "@carlitose86/pi-telegram-reactive/status";
import type { BindingRegistry } from "./registry.ts";

export type RecordRuntimeEventFn = typeof defaultRecordTelegramRuntimeEvent;
export type RegisterStatusLineFn = typeof defaultRegisterStatusLineProvider;

export const STATUS_LINE_ID = "rpiv-bridge";

export interface RuntimeEventsDeps {
	registry: BindingRegistry;
	record?: RecordRuntimeEventFn;
	registerStatusLine?: RegisterStatusLineFn;
}

export class BridgeRuntimeEvents {
	private readonly deps: RuntimeEventsDeps;
	private disposers: Array<() => void> = [];

	constructor(deps: RuntimeEventsDeps) {
		this.deps = deps;
	}

	/** Record one bridge lifecycle diagnostic (swallowed if unavailable). */
	record(category: string, error?: unknown, details?: Record<string, unknown>): void {
		try {
			const record = this.deps.record ?? defaultRecordTelegramRuntimeEvent;
			record(category, error ?? new BridgeDiagnostic(category), details);
		} catch {
			// Diagnostics must never break the bridge (Constitution I).
		}
	}

	/**
	 * Register the optional `/status` row (config-gated: only called when the
	 * bridge is enabled — the caller decides). Returns a disposer.
	 */
	registerStatusLine(): () => void {
		const register = this.deps.registerStatusLine ?? defaultRegisterStatusLineProvider;
		const dispose = register(
			() => ({
				label: STATUS_LINE_ID,
				value: `${this.deps.registry.runningCount()} run(s) active`,
			}),
			{ id: STATUS_LINE_ID },
		);
		this.disposers.push(dispose);
		return dispose;
	}

	dispose(): void {
		for (const dispose of this.disposers.splice(0)) {
			try {
				dispose();
			} catch {
				/* best-effort */
			}
		}
	}
}

class BridgeDiagnostic extends Error {
	constructor(category: string) {
		super(`rpiv-telegram-bridge: ${category}`);
		this.name = "BridgeDiagnostic";
	}
}