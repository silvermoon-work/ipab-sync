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
