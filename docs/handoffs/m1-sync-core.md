# M1 — pure Sync core review

**Accepted by independent QA.** Reviewed `src/core/` and `test/core/`
against the [engineering plan](../architecture/engineering-plan.md),
[M1 matrix](../test-plans/m1-sync-core.md) and [models](../../formal/sync/README.md).
The seven core modules form a closed ES-only graph. No Node, SDK, Kernel,
filesystem, network, clock, timer, randomness or effect execution was found.

## Findings and contract

- Three public regressions failed before repair: inherited directory names
  could disappear or conflict; edited/incomplete verdicts could pass or throw;
  mixed-generation or partially settled images could reload. Fixed these,
  checked receipt freshness and restore evidence, and tightened graph checks.
- Retain `VerdictTicket.reviewedChoices` independently of submitted `choices`.
  Re-read both complete roots and recompute conflicts; a parent replacement
  requires exact coverage. The core compares evidence, not reviewer identity.
- Equal peers commit independently. Freeze preserves `B/S`; compare `E`,
  write `O`, install `K` only on success. Terminal stop retains absorbed `B`.
  A planning observation is not delivery. `Pending.round` blocks admission;
  resolutions alone do not. Missing ancestors are not observed deletions.

## Reproduction and results

From repository root, Node 26.15.1, npm 10.9.7, TypeScript 5.9.3:
`npm run typecheck`, `npm run build`, `npm test` passed (**84/84**, no skips).
`merge-and-freeze` and `purity` cover S/T/F, including mirrored deep conflicts,
both settlement orders and all four outcomes. `pending-and-verdict` covers
P/V/R; `counterexamples-base-tree-pending` maps C01–C26,
`counterexamples-persistence-nested` C27–C61, and `witnesses` W01–W07.
Some related controls share one trace.

All reference runners reproduced expected positive and negative checks:

- Oracle Java 8u511, checksum-verified TLC 2.19 (v1.7.4): run
  `sh formal/sync/check.sh "$JAR"` and the `tree/check.sh` and
  `recovery/check.sh` variants under `formal/sync/`. P1 65,880 states,
  unattended 11,880; tree 626,240; guarded recovery 327,030, live 12,102.
- Python 3.13.1: `python3 -B formal/sync/tree/pending.py` (869 states);
  `for m in integration persistence nested; do python3 -B formal/sync/$m/check.py; done`
  (236/812; 11,306/18; 2,419 and 14 witnesses).
- [Proof replay](../../formal/sync/proof/README.md), Z3 4.13.4:
  `python3 -B check.py` and `python3 -B check.py --smt2 | z3 -in`
  in `formal/sync/proof/` each yielded 33 UNSAT, 23 SAT, no unknowns.

Bounded searches and hand-translated single-path conditions do not prove
the TypeScript implementation or liveness under continued edits. Closure IDs
are symbolic, not UnixFS CIDs or authentication. M2 must verify real DAG
retention, publication before dispatch, endpoint CAS, protected receipts and
independent isolation **before** rollback. No arbitrary rollback detection.

## QA Acceptance

**ACCEPTED — M1 Pure Sync Core and M2 Test Plan**, 2026-12-20.
Independent QA ran `npm run typecheck`, `npm run build` and `npm test`
successfully: **84 tests passed across 11 suites; 0 failures, skips or cancellations**.
Verified the seven-module `src/core/` graph has zero Node, I/O, Kernel or timer
imports; static purity checks pass. `formal/sync/` is unchanged from its original
archive commit `91de833`, with no untracked additions. The M2 plan contains
Architect Review Sign-Off **APPROVED FOR TDD**; acceptance covers its test design,
not M2 implementation or execution.
