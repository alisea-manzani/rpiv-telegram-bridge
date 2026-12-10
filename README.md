# rpiv-workflow-telegram-bridge

Pi extensions that bring [rpiv-workflow](https://www.npmjs.com/package/@juicesharp/rpiv-workflow) runs to Telegram: watch every workflow run live, control runs from a chat thread, and answer structured `ask_user_question` prompts from your phone.

> **⚠️ Extremely early development (v0.1.0, pre-release).** These bridges are freshly built and not yet published to npm. APIs, config schemas, and message formats may change without notice between versions; use at your own risk in production Pi setups. Bug reports and feedback are very welcome — the spec docs under [`specs/`](./specs) describe intended behavior, and known upstream limitations are tracked in the gap register below.

Built exclusively on the **documented public APIs** of [`@juicesharp/rpiv-workflow`](https://www.npmjs.com/package/@juicesharp/rpiv-workflow) and [`@carlitose86/pi-telegram-reactive`](https://www.npmjs.com/package/@carlitose86/pi-telegram-reactive) — zero modifications to either upstream, no patching, no overrides. Every cross-package import is limited to a tested allow-list ([upstream-imports.md](./specs/001-rpiv-workflow-telegram-reactive/contracts/upstream-imports.md)).

Built (mostly) with [`rpiv-spec-kit-workflows`](https://github.com/alisea-manzani/rpiv-spec-kit-workflows).

## What's in this repo

| Package | What it does |
|---|---|
| [**`rpiv-workflow-telegram-bridge`**](./packages/rpiv-workflow-telegram-bridge) | Observes every workflow run in the Pi process and streams attributed lifecycle updates to Telegram. From a bound thread: `/status`, `/cancel`, `/start <name>`, and reply-as-continuation on ended runs. |
| **[`rpiv-ask-user-question-telegram-bridge`](./packages/rpiv-ask-user-question-telegram-bridge)** | Renders `ask_user_question` structured questions as one Telegram message per question — inline buttons, multi-select, free-text answers — with single resolution across both surfaces (Telegram + TUI) and a bounded wait that expires cleanly. |

The repo is an npm-workspaces monorepo: the root package is a private aggregator and both bridges are peer workspace packages — neither depends on the other. Install them side-by-side on the same Telegram profile, or use either alone.

Full specs: [001 — workflow bridge](./specs/001-rpiv-workflow-telegram-reactive/spec.md) · [002 — ask-user bridge](./specs/002-rpiv-ask-user-question-telegram-reactive/spec.md) · end-to-end scenarios: [quickstart](./specs/001-rpiv-workflow-telegram-reactive/quickstart.md)

## Quick start

**1. Install** into your Pi agent's extension path (or reference from a project). Not yet on npm — install from this repo until a release ships:

```sh
npm install rpiv-workflow-telegram-bridge      # once published
# or: clone this repo and point Pi's extension path at packages/<package>
```

The extension entries are TypeScript sources declared via `pi.extensions` (Node ≥ 22, jiti-loaded — no build step). Peers: `@earendil-works/pi-coding-agent` (host). Both upstreams are caret-ranged dependencies — install them unmodified.

**2. Configure** the workflow bridge (either location; repo-local wins):

- Repo-local: `<project>/.rpiv/telegram-bridge.json`
- Agent-global: `~/.pi/agent/rpiv-telegram-bridge.json` (override with `PI_AGENT_DIR`)

```jsonc
{
  "enabled": true,                // required; false/missing file ⇒ inert extension
  "targetProfile": "work",        // optional; telegram-reactive profile name — RESERVED (parse-only) in v1
  "chatId": "123456789",          // optional; explicit chat for target-scope delivery
  "spawn": {
    "enabled": false,             // allow /start from Telegram (default false)
    "maxConcurrent": 3            // 1..10 (default 3); gates bridge-spawned runs
  },
  "logLevel": "info"              // "info" | "warn" | "error" (default "info")
}
```

The ask-user bridge has its own config (`rpiv-ask-user-telegram.json`, same two locations) — see its [README](./packages/rpiv-ask-user-question-telegram-bridge/README.md).

Config rules ([bridge-config.md](./specs/001-rpiv-workflow-telegram-reactive/contracts/bridge-config.md)): missing or unparseable file ⇒ bridge disabled with one logged diagnostic; secret-like fields are rejected (the whole config, fail-inert); unknown keys are ignored with a warning. **Neither bridge ever stores secrets** — the bot token lives solely in telegram-reactive's own `telegram.json`.

**3. Run [`pi-telegram-reactive`](https://www.npmjs.com/package/@carlitose86/pi-telegram-reactive) in the same Pi process.** With `enabled: false` or no config, the workflow bridge registers nothing and writes nothing — behavior is indistinguishable from the no-extension baseline (pinned by tests).

## Workflow bridge — commands (bound threads only, plain text)

| Message | Effect |
|---|---|
| `/cancel` | Cancels the single bridge-spawned running run on this thread. With ≥2 candidates, replies with a clarification and cancels nothing. |
| `/cancel <runId8>` | Cancels exactly the identified run; unknown token → error reply, nothing cancelled. |
| `/status` | Replies binding state, workflow, runName, lastError. |
| `/start <name>` | Starts a named workflow with an owned `AbortSignal` — only when `spawn.enabled` and below `spawn.maxConcurrent`; otherwise an in-thread refusal (fail closed). |
| any text | On a terminal binding: captured as a continuation (`resumeWorkflowByRunId` via the run name alias when available, else "captured — run has ended"). On a running binding: a status note — live in-flight injection is unavailable upstream (gap G2). |

Every lifecycle event renders with an attribution header (`[rpiv | <workflow> | run <runId8> | stage <n>:<name>]`); terminal states get a one-line notice (`✅ run completed`, `⛔ run cancelled`, `❌ run failed: …`, `⏹ run ended (bridge restarted)`). Multiple concurrent runs share one chat with full per-message attribution; no content crosses run boundaries.

Runtime state lives in `<agent-dir>/rpiv-telegram-bridge/bindings.json` (non-secret fields only) and supports restart reconciliation: terminal runs retire, non-terminals are marked `ended-unknown` with one restart notice, stale targets are dropped, and a bindings file older than 7 days is deleted wholesale.

## Design notes

**Containment.** Every bridge failure is contained: logged with diagnostic context, surfaced once where a channel exists, and workflow outcomes are never altered. Target-scope delivery failures (`target-unauthorized` / `target-unavailable`) retire the offending target and re-send the message once in instance scope; `commit-unknown` and transport failures are never retried (double-post guard).

**Public APIs only.** The bridge observes lifecycle events and spawns/resumes runs through the documented host APIs; where upstream offers no seam, it degrades in a documented way and files the gap instead of interposing:

| Gap | Owner | Handling |
|---|---|---|
| G1 — No public thread provisioning per logical key | pi-telegram-reactive | Attributed multiplexing onto instance-bound threads |
| G2 — No in-flight injection into workflow contexts | rpiv-workflow | Cancel via owned `AbortSignal`; reply-as-continuation via resume |
| G3 — No raw per-message stream | rpiv-workflow | Stage/unit `Output` envelopes are the message granularity |
| G4 — No public media send for companion JS | pi-telegram-reactive | Artifacts forwarded as text references |
| G5 — No public thread enumeration | pi-telegram-reactive | Targets learned from `/activity` + `/delivery` results only |
| G6 — No process-wide run mutex | rpiv-workflow | Bridge self-gates spawns (concurrency cap + self-mutex) |
| G7 — No child-session opt-out for launcher-scoped extensions | pi-telegram-reactive | See below |

**Child-session isolation (G7).** RPIV workflow stages run as child Pi sessions *inside the launcher's process*. The child resource loader loads every installed extension except those declaring `"pi": { "ambientObserver": true }` in their `package.json`. This bridge declares the marker (pinned by `packages/rpiv-workflow-telegram-bridge/tests/integration/child-session-collision.test.ts`) plus mid-wiring disposal and `session_start` re-entry guards. `pi-telegram-reactive` does **not** — left unpatched, it loads into every child, rebinds the process-wide delivery runtime, and kills the launcher's Telegram delivery (`target-unauthorized` on every later send).

*Operator workaround (until upstream ships the marker):* add `"ambientObserver": true` to the `pi` block of the **installed** reactive package — both `<pkg>/package.json` **and** `<pkg>/dist/package.json` — then fully restart Pi (the flag is memoized per process; `/reload` does not clear it). The patch is lost on package update/reinstall.

**Execution host.** Bridge-initiated `/start` and resume run through the rpiv execution host; in a plain Pi process the observer-grade default host fails closed with a clear cause — pair with an execution-host integration (e.g. rpiv-pi's `SdkWorkflowHost`) for full spawn/continue fidelity.

## Development

```sh
npm test                 # vitest across both workspace packages (npm test --workspaces)
npm run typecheck        # tsc --noEmit per package
```

Quality gates include fault injection, concurrent-run isolation (≥3 runs), the upstream import-surface allow-list scan, spawn gating, the disabled baseline, restart reconciliation, and child-session collision regressions. Spec docs (requirements → plan → contracts → data model → tasks) live under [`specs/`](./specs) and are kept in sync with the shipped code.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) — dev setup, quality gates, and our spec persistence convention (Spec Kit **flow-back**: discoveries flow back into `spec.md`/`plan.md`/`tasks.md`; recorded in the [constitution](./.specify/memory/constitution.md), v2.2.0).

## License

[MIT](./LICENSE)
