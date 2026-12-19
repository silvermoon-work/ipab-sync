# M2 review — local Sync Bundle

**Verification:** macOS arm64, Node 26.15.1, npm 10.9.7, ABI 1.0.
`npm install` (configured registry), `npm run typecheck`, `npm run build`,
`npm run build:bundle` and `npm test` passed: **104/104**, zero skipped,
empty `.test-tmp`, zero remaining `ipab-kernel` processes. No M1 or formal changes.

`@ipab/kernel@0.3.0` is dev-only; the fixture explicitly resolves its platform
binary. `@ipab/app-sdk/kernel` supplies C's client; `npm ls @ipab/kernel-client`
shows one 0.3.0 via override, shared with L/R. **Temporary**
`vendor/ipab-app-sdk-0.1.0.tgz` (draft `b8882d6`, SHA-256
`a7634106ca7fc980d5d2f3f787d74ba15d5fbfc86058efba2a6118d8485b231e`)
awaits joint `ipab` Step 4 review. Revisit the override when switching to the
released SDK. These versions supersede the plans' original Kernel 0.1.0 pins.

`dist/bundle/sync-app.car` (9 blocks, self-contained `entry.mjs`):
`bafybeifzr35oxnb4gwtvmsie3tgjd7nlfmbugx7wsbnmvixsq5dwpcb7jy`.
Manifest `bafybeif3ftin2ukiepue6l4oxeio7xoa6gk5p5ztkjel27g7beaqrncc4q`;
schema-less JSON TID `bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am`.

## Evidence and remaining gates

Suite titles indicate scope, not exhaustive acceptance. Unexercised cases below
remain open; a green run is **not** full test-plan sign-off.

| Plan | Observed | Not established |
| --- | --- | --- |
| L01–07, U01–08 | Kernel import/readback, tiny File roots, 173–175 chunks, HAMT growth/shrink, header-only and broken CARs, five-field manifest and TID | All malformed graphs, exact threshold/depth/overflow and higher grouping boundaries; arbitrary binary work trees (M1 uses text) |
| T01–06, S01–10 | Three isolated same-host state dirs, nested sibling L/R, independent C; swapped peers rejected. Offline roster/decision on C, unauthorized/revoked start rejected, readiness and notify/SSE, stop → code 0 within 5 s, App restart | Full codec/overload/failure matrix, every alias and mirrored schedule, cross-session writer exclusion |
| C01–10, G01–08 | Competing state CAS has one winner; unrelated HEAD edit defeats strict HEAD but not path CAS. Concurrent reads and ten HEAD changes plus restart preserve exact published state CID and linked intent/ticket evidence. Missing/substituted K rejected | **No forced expiry/sweep** in public fixture; GC survival/reclamation after 15-minute grace and hour staging, extended probe renewal and all lost-CAS schedules remain unverified |
| R01–15 | L `ok(1)` / R `stop(1)` preserves R edit and converges next scan. Lost L success → both pending → restart installs original K once, later edit propagates. ABA retry, stale choice and removed receipt covered | All crash points, mirrored races, multi-round nested obligations and service faults |
| B01–06 | Hold a write and queue another scan. Reject early restore/reopen, drain, rotate protected sibling `.sync-channel` bindings C first then L/R **before restore**. Stale matching write, stop and state CAS fail; restart sees isolation. Verify fresh receipts, trees and C CID, then reopen C last | Owner must independently trust the settled checkpoint, stop external writers/jobs and ensure one coordinator. No external attestation or arbitrary rollback detection; not every crash point exercised |

Protect `/state.sync-channel` and `/receipt.sync-channel` alongside `/state`
and `/receipt`. Only `/work` is editable. After interrupted restore, re-isolate
and repeat owner recovery; do not remove markers. Unresolved checkpoints cannot
be restored from logical baselines alone. Topics 2–5 (Scoped Gateway, public
internet, OS auto-start and credentials) remain out of scope.

## QA Acceptance

Independent QA rerun on 2026-12-20: `npm run typecheck`, `npm run build`,
`npm run build:bundle` and `npm test` all passed. Node's test runner reported
**104 tests in 15 suites: 104 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**.
The Bundle root CID reproduced the value above. Package and lockfile checks
confirmed dev-only `@ipab/kernel@0.3.0` and aligned, deduplicated
`@ipab/kernel-client@0.3.0`. `src/core/` and `formal/sync/` are unchanged from
HEAD; all static core-purity checks passed. After tests, `.test-tmp` was empty
and the process table contained **zero `ipab-kernel` processes**.

**Accepted for M2 integration delivery, not exhaustive test-plan closure.**
The temporary SDK tarball/override still awaits upstream joint review and
publication. Forced GC expiry/reclamation, the unexercised failure/race and
codec matrices, and owner-controlled rollback prerequisites remain open
exactly as documented above; this sign-off does not waive those caveats.
