# Contributing

Thanks for your interest! This project is in **extremely early development** (v0.1.0, pre-release) — see the banner in the [README](./README.md). APIs and formats may change; bug reports and feedback are very welcome.

## Project layout

- [`packages/rpiv-workflow-telegram-bridge/`](./packages/rpiv-workflow-telegram-bridge) — observes and controls rpiv-workflow runs from Telegram
- [`packages/rpiv-ask-user-question-telegram-bridge/`](./packages/rpiv-ask-user-question-telegram-bridge) — answers structured `ask_user_question` prompts from Telegram

Both are peer workspace packages in an npm-workspaces monorepo; neither depends on the other.

## Spec-driven development

This project uses a [Spec Kit](https://github.github.io/spec-kit)-style workflow:

- **Constitution**: [`.specify/memory/constitution.md`](./.specify/memory/constitution.md) — the project's overarching principles and quality gates. Read it before changing behavior; every specification, plan, and implementation slice is expected to cite the principles it satisfies.
- **Feature specs**: `specs/<nnn-slug>/` — `spec.md` (requirements), `plan.md`, `research.md`, `data-model.md`, `tasks.md`, `quickstart.md`, and `contracts/`.
- **Bug artifacts**: `.specify/bugs/<slug>/` — assessments and verdicts for bug-fix runs.

## Spec persistence: flow-back

This project uses the **flow-back spec** persistence model ([Spec Kit docs](https://github.github.io/spec-kit/how-to/persisting-specs.html#flow-back-spec)): `spec.md`, `plan.md`, `tasks.md`, and the implementation are allowed to inform each other.

In practice:

- **Reflect discoveries back.** When a bug fix, upstream change, or design correction alters behavior, update the affected spec artifacts as part of (or immediately after) the change — don't leave the docs describing pre-fix behavior.
- **The implementation is evidence, not intent.** When spec and code disagree, decide whether the code was wrong (fix the code) or the spec was stale (reconcile the spec), and record the decision.
- **Annotate corrections.** Superseded claims get an inline marker (e.g. "**(corrected post-…)**") rather than being silently rewritten, so history stays readable.
- **Audit after material changes.** Behavior-shaping changes should be followed by a spec-vs-code alignment pass; drift audits have been run this way (verdict journals in `.rpiv/artifacts/`).

Flow-back's known risk is **silent divergence** — lower-level artifacts changing without the decision flowing back into `spec.md`. The conventions above exist to prevent it; if you spot drift, please file it.

## Development setup

Requires Node ≥ 22.

```sh
npm install
npm test                 # vitest across both workspace packages
npm run typecheck        # tsc --noEmit per package
```

Run a single package's suite from its directory (`cd packages/<name> && npm test`).

### Quality gates (mandatory)

The constitution's gates are enforced by tests — keep them green and keep them meaningful:

- **Fault isolation** — injected Telegram failures must leave the workflow running and the bridge alive (`fault-injection.test.ts` in each package).
- **Context isolation** — concurrent runs must never exchange messages across run boundaries.
- **Upstream immutability** — zero modifications to upstream packages; no `patch-package`/overrides; every cross-package import must appear in the `upstream-imports.md` allow-list (enforced by `import-surface.test.ts`). A new mechanism that would violate the reuse-before-reinvention principle requires a constitution-level justification or amendment.

## Commit conventions

- Conventional Commits: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:` — scope by feature or package where useful (e.g. `fix(spec-002): …`).
- Describe *why*, not just what; bug-fix commits may name the bug slug.
- Keep run/audit-trail artifacts (`.rpiv/`, `.specify/`) committed as-is — they are the project's audit history.

## Reporting bugs

Open an issue with: what you ran, the Pi/Telegram setup, the observed behavior, and relevant log lines (bridge logs are prefixed `rpiv-workflow-telegram-bridge:` or `rpiv-ask-user-question-telegram-bridge:`). Never include bot tokens — neither bridge stores credentials.
