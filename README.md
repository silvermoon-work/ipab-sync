# IPAB Sync

IPAB Sync coordinates two independently editable content trees. One coordinator
merges changes, freezes conflicting subtrees for review and propagates unrelated
changes. Each endpoint commits independently: a successful write on the right
does not imply delivery on the left.

This repository currently contains the [formal baseline](formal/sync/README.md)
and the [engineering plan](docs/architecture/engineering-plan.md), not a
released App. The implementation target is TypeScript ESM, strict `tsc` and
Node.js ≥ 22 with native `node:test`.

## Repository contract

| Path | Responsibility |
| --- | --- |
| `formal/sync/` | Executable models, proof checks, witnesses and negative controls |
| `src/core/` | M1: deterministic merge, conflict, verdict and recovery transitions; no I/O or Kernel |
| `src/local/` | M2: local workbench adapters, durable state, receipts and recovery |
| `src/app/` | M2: persistent Sync App session and Bundle entry point |
| `test/` | Black-box regressions, adapter tests and same-host fault scenarios |
| `docs/architecture/` | Engineering decisions and milestone gates |
| `docs/test-plans/` | QA specifications and trace coverage |
| `docs/handoffs/` | Reproduction instructions, results and remaining limits |

Paths describe ownership; implementation directories appear as work lands.
Start with the [single-path machine](formal/sync/Sync.tla) and
[tree examples](formal/sync/tree/README.md). The model READMEs document
replays, including failures that **must** occur in deliberately broken variants.
For a standalone combined scenario, run `python3 -B formal/sync/integration/check.py`
from the repository root with Python 3.13.

M1 and M2 cover sync semantics and same-host operation only. Scoped Gateway,
public internet deployment, OS auto-start and credentials are separate topics.

## M1 & M2 verification commands

```bash
npm run typecheck       # Isolated pure core check + full strict TypeScript check
npm run build:bundle    # Compile TS + build self-contained dist/bundle/entry.mjs & sync-app.car
npm test                # Run all M1 pure-core tests + M2 local & real-kernel E2E tests
```

> **Note on `@ipab/app-sdk`:** `@ipab/sync` depends directly on the published
> `@ipab/app-sdk@0.2.0-rc.0` root entrypoint (`@ipab/app-sdk`, Kernel ABI 1.0.0)
> together with `@ipab/kernel-client@0.3.0`, and bundles them into the
> self-contained `dist/bundle/entry.mjs` App Bundle artifact. `@ipab/kernel`
> (`0.3.0`) is strictly a `devDependency` test fixture for real 3-workbench E2E
> verification and is never bundled or imported by the Sync App. While
> `package.json` retains `engines.node >=22.0.0`, `@ipab/app-sdk@0.2.0-rc.0`
> requires Node.js `>=22.20.0`, so local build and E2E verification must run on
> Node.js `>=22.20.0`.
> See the [M2 handoff](docs/handoffs/m2-sync-bundle.md) for historical M2 fixture and rollback limits.
