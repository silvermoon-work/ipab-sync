# M2 Test Plan — Real Sync App Bundle & Local Multi-Workbench Integration

## 1. Scope & Layering Invariants

### Acceptance boundary and authoritative inputs

M2 tests the **installed, persistent Sync App** against real local Kernel workbenches: packaging, process/session integration, immutable content transfer, durable whole-state publication, independent endpoint application, recovery and controlled rollback. This is a plan of **what to test**, not an adapter implementation prescription.

Authoritative references:

- [Engineering plan](../architecture/engineering-plan.md): M2 architecture, persistence, receipts, rollback discipline and milestone gates.
- [M1 test plan](m1-sync-core.md): pure-core oracles and named counterexample/positive-witness mappings.
- [App SDK Kernel contract](https://github.com/silvermoon-work/ipab-sdk/blob/b8882d6d1bd647ba850febcb9c774537fe81f72f/docs/drafts/app-sdk-abi-1.0.md): `feat/app-sdk-abi-1.0-draft` at `b8882d6`; build and pack this subpath for the fixture, not an assumed registry export. Record the resolved revision and dependency graph.
- [Kernel ABI 1.0](https://github.com/silvermoon-work/ipab-kernel/blob/522f601e51f29f6b397c061c88251fe6dc58ca0b/spec/kernel-abi-1.0.md): §4.1 canonical UnixFS/CAR profile, §§4.4–4.5 publication and GC, §5 sessions; §7 supplies offline execution authorization.

Keep M1 green and reuse its merge/verdict oracles. M2 must not introduce a second merge policy. A mocked client, directly spawned child, source-tree execution, skipped fixture or pure-state replay is useful supporting evidence but **cannot satisfy a real-Kernel acceptance gate**.

### Layering and packaging matrix

| ID | What to test | Acceptance invariant |
|---|---|---|
| L01 | Direct and transitive production dependency/import graph | `src/app` → `src/local` → `src/core`; SDK `runKernelApp` owns C's context and pipes. Use `@ipab/kernel-client@0.1.0` for C via `ctx.client` and for explicitly configured A/B clients (the SDK subpath does not re-export a client constructor). No legacy SDK protocol, injected host globals/extensions, alternate wire implementation or daemon modification. |
| L02 | Production versus test dependencies | `@ipab/kernel@0.1.0` is strictly a dev/CI fixture, never an App runtime dependency or bundled daemon. Node ≥22 is an installed App runtime, not an online install requirement. |
| L03 | Installed artifact alone | A self-contained `.mjs` Bundle runs after source-tree modules and development `node_modules` are unavailable, with online installation disabled. No absolute developer paths, cross-repository runtime links or writable-parent dependency resolution. |
| L04 | Bundle structure and five-field manifest | `.bundle.yaml` contains exactly `title`, `description`, `entry`, `type`, `preview`; the `.mjs` entry, pure type definition and preview resolve to valid in-package files. Reject extra host-extension fields, duplicate keys, malformed YAML, unsafe paths and absent/wrong-kind referenced files. |
| L05 | Scope protection and ownership | Only endpoint `/work` participates in user synchronization; sibling `/receipt` and coordinator `/state` are protected from ordinary user edits. One coordinator owns the pair, with at most one unsettled operation per side. These are deployment assumptions, not a same-user Kernel sandbox or a multi-coordinator protocol. |
| L06 | Startup and business admission | Recovery of published state begins before fresh scans or decisions. Endpoint identities and paths are explicit and preserved; unavailable or mismatched workbenches never silently fall back to the default instance. |
| L07 | Excluded topics 2–5 | Scoped Gateway, public internet operation, OS auto-start and credentials are explicitly out of scope. Offline public Trust Roster/Decision fixtures needed for `session.start` are included solely as local execution authorization; no credential-management product or secret distribution is tested. |

### ABI §4.1 UnixFS/CAR compliance matrix

Check independently expected CIDs, Kernel import, logical readback and complete exported closure. Successful local encoding alone is not an interoperability result.

| ID | What to test | Required result |
|---|---|---|
| U01 | Empty, one-byte, short, exactly 262144-byte and multi-chunk files | 262144-byte raw leaves; at least one UnixFS `File` layer, including tiny files; empty File has no links. Explicitly reject **ISS-001 single-leaf reduction**: a tiny file's root must not be its raw leaf CID. |
| U02 | 173/174/175 chunks and a higher grouping boundary | 174-way bottom-up File grouping, including a one-child tail wrapped at the same level. Correct explicit filesize, per-link blocksizes, empty link names and recursive `Tsize`; no alternate library-default layout. |
| U03 | Flat directory encoded size below, exactly at and above 256 KiB; growth and shrink | UTF-8 byte-sorted links; HAMT only when flat encoding is **greater than 256 KiB**, and flattening on shrink by the same rule. Explicitly reject ISS-001's oversized/default shard threshold even if the library accepts its own output. |
| U04 | Unicode names and colliding HAMT buckets | Legal unique NFC path segments; prescribed fanout 256, murmur3-x64-64, next-byte traversal, uppercase hexadecimal bucket prefixes, bitmap and logical listing. Buckets never become user path segments. |
| U05 | Canonical block/size encoding and invalid graphs | Standard DAG-PB, shortest varints and specified fields only; reject bad hashes, unsupported layouts, invalid sizes/link kinds, duplicate directory names, cycles, excessive physical depth and oversized blocks. No silent CID normalization. |
| U06 | Full, incremental, reordered, duplicate-block and header-only CARs | Standard single-root CARv1. Imports succeed only when the union with existing local blocks contains the complete valid root closure. Missing descendants, multiple roots, malformed/truncated records and digest mismatches never yield success receipts or published HEADs. |
| U07 | Real Sync Bundle and whole-state trees | Manifest, type, preview, entry and all state-linked content survive canonical import/export/readback with unchanged root CIDs. Transfer preserves immutable identity, not merely equivalent logical bytes. |
| U08 | Shared repeated chunks, size overflow, depth and block boundaries | Count repeated edges in recursive `Tsize` even if CAR stores one block; use unpacked `blocksizes`, ascending UnixFS fields, no mode/mtime. Reject U64 overflow, blocks over 2 MiB and physical depth over 1024. Distinguish the five-field Sync packaging policy from ABI-optional `description`/`preview` and permitted `version: 0`. |

## 2. UnixFS Whole-State CAS & DAG Keep-Alive Matrix

### Published state and snapshot oracle

The coordinator's `/state` is one immutable UnixFS directory carrying `BL/BR/S/F`, the generation high-water mark, `Pending.round`, `Pending.resolutions` and complete recovery material. A round fixes endpoint identities/paths, old receipts, both `E/O/K` triples, construction/plan version and unsettled sides. Resolution targets project from **the same published version of `S`**.

CAS the previous `/state` binding as a whole, not individual metadata fields. ABI `expectedHead` compares the workbench HEAD CID, **not** the `/state` CID; a path condition compares the previous `/state` CID. Independently test both semantics. Protect retained trees by actual DAG links, not JSON/YAML CID strings, historical HEAD grace or staging time.

| ID | What to test / injected schedule | Required invariant and observations |
|---|---|---|
| C01 | Initialize, publish, read and reload whole state | Initialization uses an absent-state condition; subsequent publication compares the exact previous state binding. Read one fixed root and obtain either complete old or complete new state, never mixed `B/S/F`, round, scopes or generation. |
| C02 | Two publications based on the same previous `/state`; replay an old plan after settlement | Only the eligible CAS wins; stale publication cannot erase a settlement, regress generation or resurrect pending work. A state CID is never passed as a workbench `expectedHead`. |
| C03 | Workbench HEAD changes outside `/state` between preparation and publication | Whole-HEAD `expectedHead:H` conflicts after an actual HEAD change; `expectedHead:null` plus the state equality condition can preserve an unrelated sibling edit. No prepared whole-HEAD image may restore old siblings. |
| C04 | Crash before upload completes, after upload, before state publication, after publication but before send, and after send | Unpublished preparation never authorizes endpoint writes. Restart uses published state only; after publication recovery retains identical intents. Crash around publication reveals complete old/new state and closure. |
| C05 | Crash at settlement publication; duplicate and stale settlement attempts | Baseline installation or retention, obligation changes and clearing one pending bit occur in one state CAS. No clear-before-`K`, hybrid settlement or double apply. The other side's immutable intent remains intact. |
| C06 | Round omitted, resolutions-only state, active round plus resolutions | Omit `Pending` only when both components are empty; generation does not reset. Residual scopes survive reload and permit new rounds once both sides settle. Freeze scopes and obligations remain separately canonical and may overlap. |
| C07 | Required recovery evidence is missing, corrupt, wrong-version or bound to different endpoints | Freeze rather than guess/reconstruct from current endpoints. Never replace original `K` with `O` or a recovery read. Optional derived-tree omission needs verified byte-identical reconstruction from retained immutable inputs and a pinned version. |
| C08 | Endpoint snapshot read while its HEAD changes between `/work` and `/receipt` access | Capture once and read both from the same immutable endpoint root. Never combine a current receipt with an older content tree or vice versa. Repeat for paginated tree reads. |
| C09 | `/work` absent → file/directory, deletion, already absent, empty directory, non-directory ancestor | Encode absence as `expect:absent` for absent `E` and `remove` for absent `O`; otherwise use `equal` and `bind` with the exact CIDs. Even an absent→absent no-op changes the receipt. Never convert a read error to absence. A failing second condition changes neither binding; duplicate/overlapping changes are rejected. |
| C10 | Lost coordinator CAS reply at plan and settlement; conflicting candidate on restart | Re-read `/state`, compare complete candidate and predecessor identities. Never dispatch on an unconfirmed plan or apply `K` twice. A different winner invalidates stale queued effects. Assert one `content.headChanged` per actual root switch on an uninterrupted stream, none on no-op or conflict; events alone never authorize work. |

### Keep-alive coverage

For each row below, assert complete block availability and exact byte/CID readback throughout required lifetime and after restart. Exercise GC concurrently with publication, import, read/export, endpoint commit and HEAD churn. Use real fixture GC/expiry controls or recorded elapsed expiry; a no-op “GC requested” marker is insufficient.

| ID | Protected objects / lifetime | Required result |
|---|---|---|
| G01 | `BL/BR/S`, frozen input content and unobserved decision targets linked from current `/state` | Survive staging expiry, old-HEAD grace expiry, repeated unrelated HEAD changes and concurrent sweep. Targets absent from both live endpoint trees remain recoverable. |
| G02 | Both active sides' old receipt objects and original `E/O/K` closures | Survive coordinator/endpoint restart and unknown outcomes until settlement no longer needs them. Include a later round where `K` does not alias any otherwise retained tree, so accidental retention cannot mask omission. |
| G03 | Retained review tickets and their bound full-root inputs/replacement evidence | Survive for as long as acceptance/rejection or recovery needs them. Scope names and CID strings alone do not retain the reviewed DAG. |
| G04 | State CAS candidate, endpoint `O` and receipt candidates during commit | Complete closures stay protected through validation and publication under concurrent GC; crash yields only complete old/new roots. Losing CAS does not prematurely release temporary protection. |
| G05 | Long-running read/export and installed running Bundle | Active-operation roots and process/program closure remain readable after removal from HEAD and expiry of temporary references, until operation/process-tree lifetime ends. |
| G06 | Probe hits, skipped dependencies and long incremental transfer | `complete` protects the closure; `partial` does not prove closure. Expiring skipped dependencies require renewed protection; disconnect means re-probe, not byte-stream resumption. Upload receipt protection is at least one hour after completion; old HEAD grace is 15 minutes, not permanent retention. |
| G07 | Released settled intents, obsolete tickets and fully discharged scopes | Retain everything still referenced by another live need; demonstrably unreachable objects become collectible after all active/temporary protection expires. No ever-growing hidden permanent pins. |
| G08 | Negative controls: text-only links, omitted old receipts/inputs, omitted distinct `K`, absent descendant | Force expiry and GC so incomplete evidence is detectable. Import/publication fails where closure is incomplete; recovery freezes rather than fabricating success. A control accidentally preserved by another root must be rerun without that root. |

## 3. Multi-Workbench Topology Matrix

### Common fixture and observations

Use three real workbenches: peer A/L, peer B/R and independent coordinator C, each with its own isolated `state-dir`, endpoint, lock, device ID, HEAD, trust store and session records. The coordinator App lives in C; its injected `IPAB_KERNEL_ENDPOINT` identifies **C**, while A/B are explicit business configuration. For each run record the exact installed Bundle CID, versions, identities, initial roots and authorization evidence without private keys or sensitive endpoints in App messages.

| ID | Topology / schedule | Required result |
|---|---|---|
| T01 | A, B and C on one host under one OS user, separate `state-dir` values | Three distinct workbenches with no tree/session/trust leakage. C's state CAS cannot edit A/B except through their explicit clients; peer commits cannot replace C's state. |
| T02 | Same-host co-located deployment: sibling/deep state directories and different client working directories | Canonical endpoint selection is stable, independent of caller cwd; no default-instance fallback or path-length routing assumption. Co-location does not turn peer transactions into one global commit. |
| T03 | Canonical aliases of one state directory; duplicated/misbound peer configuration | A second daemon writer for the same canonical workbench is rejected. A pair accidentally referencing the same workbench/path is rejected, not reported as a valid two-peer synchronization. Coordinator/peer identity mismatches are rejected. |
| T04 | Exchange A/B, both read orders and both settlement orders | Equal endpoint roles; mirrored outputs/baselines/receipts exchange correctly. No privileged source, leader peer or global atomic commit. |
| T05 | Independent user edits, same-content edits, concurrent conflicting edits, parent changes and clean sibling edits | Real `/work` contents and logical projections match M1 oracles; freeze conflicting scopes while advancing clean siblings. Legitimate conflicts wait for decisions, not forced overwrite. |
| T06 | Peer unavailable/restarted, coordinator workbench restarted, or App session alone restarted | No cross-instance fallback or loss of durable pending state. Daemon session tables/events are not persistent evidence; recover from `/state` and peer snapshots, then admit new work. |

### Real session and offline authorization gate

| ID | What to test through public interfaces | Required result |
|---|---|---|
| S01 | Import exact Bundle into C; install an offline cold-root-signed Trust Roster and hot-key-signed Decision for its CID and C's device/current epoch/barrier | Import alone does not authorize execution or copy trust from A/B. `trust.evaluate` confirms C's authorization before actual `session.start({appCid, argv})`. Trust does not keep Bundle content alive. |
| S02 | Missing roster, C absent from roster, wrong CID/device/epoch, invalid signature, revoked or unavailable trust | Start fails closed without a running unauthorized App. Changing Bundle bytes requires authorization of the new CID. Revocation blocks later starts, not a promised automatic kill of existing sessions. |
| S03 | Actual `session.start`, explicit nonsecret argv, readiness request | Running snapshot alone is insufficient. App's SDK client successfully pings/inspects C using the sole Kernel-injected endpoint; compare observed device/ABI and unchanged argv with host snapshots. No guessed session ID, state-directory fallback or host extension. |
| S04 | Missing/blank injected endpoint in supporting runner tests | Reject before business dispatch; cannot count a manually launched runner as S03's installed-session pass. |
| S05 | Real NDJSON `request`/`notify`, opaque binary payloads and App messages | Responses correlate to their own IDs and do not enter SSE. Hold request A while B completes; a notification releases A once, with no notify response. Messages appear as `session.message`; notify acknowledgement proves pipe write, not completed processing. |
| S06 | Chunked/split UTF-8 frames, multiple records, payload/line limits, malformed/duplicate fields, bad IDs, wrong direction, invalid base64url and truncated EOF | Respect 65536 decoded bytes and 131072-byte lines including LF. Reject malformed/oversized records without partial successful output; stderr alone carries diagnostics. Keep detailed codec unit evidence in the SDK, plus packaged boundary regressions. |
| S07 | Caller timeout, late response, broken pipe, output backpressure and overload | Timeouts do not cancel a side effect or establish failure; late/unknown replies cannot settle newer Sync work. Serialized writes remain intact, queues bounded and stop responsive. Reconcile durable state before retrying non-idempotent business requests or an unknown start. |
| S08 | Graceful `session.stop`, EOF, repeated stop, active request and queued output | One cleanup, shared cancellation and no new business work/late replies after stopping. Observe actual `exited` with code 0 within Kernel's five-second grace, not only stop acknowledgement; no forced kill or residual managed children in the normal gate. |
| S09 | Hanging cleanup/channel failure and event gap/restart | Bounded fail-closed termination, not false graceful success. Rebuild observations with `session.inspect`/state snapshots after SSE gaps; transient events/logs are not durable receipts. Close subscriptions and tear down all fixture processes even on failure. |
| S10 | Draft runner contract and concurrent business requests | One top-level `await runKernelApp(app)`; verify frozen `ctx.argv`, `ctx.emit` and shared `ctx.signal` forwarded to cancellable client operations. Large objects use CIDs. Race two scans and a verdict while stopping; concurrent handlers cannot start overlapping rounds. A second `session.start` creates a distinct process, not an ownership lock; prevent a second writer before dispatch, including after a lost start response. |

## 4. Dual-Endpoint Receipts & Fault-Injection / Recovery Matrix

### Per-endpoint oracle

Each endpoint atomically compares **full `/work` input `E` and the old `/receipt` together**, then binds physical `O` and terminal `ok(n)` in one root change with `expectedHead:null`. Even unchanged `E=O` needs the fresh receipt. Arbitrary sibling edits are preserved. Coordinator settlement is a **separate** whole-state CAS: success installs the original `K`; terminal stop retains that side's post-scan baseline. Neither is a global A/B transaction.

Unknown outcome is not failure. Read content and receipt in one snapshot:

- Old receipt + exact `E`: retry only the identical guarded write.
- Old receipt + full `/work` mismatch: eligible for receipt-only CAS from old to `stop(n)`; the original write may still win.
- Read back a valid terminal receipt before settlement. `ok(n)` installs original `K` even after later edits; `stop(n)` fences that old write without changing user content.
- Unexpected, missing, corrupt, foreign or untrusted receipt/evidence: freeze. Content equality alone proves neither provenance nor delivery.

### Fault and recovery coverage

Assert A/B physical roots, receipt values, `BL/BR/S/F`, both Pending components, generation and next-action eligibility **after every fault and publication**, not just at eventual convergence.

| ID | Injected trace / rejection case | Required outcome |
|---|---|---|
| R01 | Both sides succeed; A-first/B-first; one/both outputs unchanged | One guarded commit and terminal receipt per side. Both settlements install their own original `K`; repeated reconciliation is a no-op, not duplicate apply or a new generation. |
| R02 | A commits; B fails/conflicts after a user edit; mirror | Preserve A's committed work and B's new edit. No compensating rollback of A. Settle terminal outcomes, recompute, and converge without data loss/duplicate apply once edits stop and valid decisions/service resume. |
| R03 | A commits but response drops; later A edits; coordinator crashes before settlement | Restart reads `ok(n)` with current content, settles original intent exactly once and installs original `K`, not later content or `O`. Later edits enter a subsequent scan. Repeat B and both-response-loss variants. |
| R04 | Request dropped before arrival; old receipt and matching `E` | Remain pending/retry the identical guarded write. No timeout-derived stop, failure or content-only success. |
| R05 | Old receipt plus changed full `/work`; original write delayed; guarded stop races it | Either valid original `ok(n)` or `stop(n)` wins; read terminal receipt before settlement. A stop-winning run preserves edited content and rejects the late old write. Exercise both winners and both sides. |
| R06 | User changes `E→X→E` before delayed original commit (ABA) | Original guarded write may legitimately succeed; content CAS does not establish writer identity. Receipt identifies terminal round; no blind cancellation from elapsed time or an unrelated HEAD change. |
| R07 | Only a sibling outside `/work` changes; only a frozen descendant changes inside `/work` | Sibling HEAD churn does not authorize cancellation; full-work mismatch can. Preserve outside siblings, and do not replace full-directory guards with leaf comparisons. |
| R08 | New scan/verdict while one side remains pending; duplicate/stale reply or wrong generation/identity | Reject admission until both terminal sides settle. Late messages cannot overwrite fixed intents or settle a newer round. After round completion, residual resolutions alone do not block clean work. |
| R09 | Coordinator App crash before/after each send, after terminal receipt read, before/after each settlement; daemon restart variants | Durable `Pending.round` and `resolutions` recover from complete published state. No endpoint send precedes intent publication; no lost scope, reused generation or partially installed baseline. |
| R10 | Unobserved parent/child decision survives double failure, restart, parent deletion/type change and sibling-only success | Retain same-version target and indivisible scope; recovery reads/sibling writes/missing ancestors do not discharge it. Only eligible planning observation, original output containing full target or valid explicit replacement releases it. |
| R11 | Stale/incomplete verdict, changed full roots after review, child verdict within outstanding parent, omitted replacement scopes | Reject/re-scan without blind semantic reuse. Valid parent replacement publishes target, exact replaced obligations and complete new round together. Re-check is not a distributed lock; subsequent endpoint drift still causes its own CAS failure. |
| R12 | One-sided success with frozen path; receipt recovers after later parent type change | Preserve `O/K` distinction and original freeze mask. Verify M1 C21/C22/W05's physical trace: original `K` on recovery, ancestor conflict and clean sibling propagation only on the later scan. |
| R13 | Truncated transfer, missing DAG descendants, storage full/failure, busy service or read failure | Never publish incomplete content or guessed terminal outcome. Re-probe/restore necessary blocks and reconcile state before retry; persistent outage may safely leave work pending/frozen without a false convergence claim. |
| R14 | Protected receipt/state tampered with, retained evidence corrupt, generation exhausted | No ordinary restart shortcut, empty-state fallback, generation wrap or guessed receipt reconstruction. Freeze for owner recovery when evidence cannot be trusted. |
| R15 | Alter a proposed value, scope or coverage after review; independent reviewed record missing | Bind `reviewedChoices` to a retained immutable review, never rebuild it from submitted `choices`. Reject mismatches and re-scan. Include review invalidation across restart; an already adopted choice recovers from published intents, not another approval. |

### Rollback isolation — mandatory ordering, not ordinary restart

**Isolate or invalidate every stale in-flight request BEFORE any rollback takes effect.** Generations, socket closure alone and current content do not detect arbitrary rollback. Include writes, guarded stops and coordinator state CAS requests, not just incoming business messages.

| ID | Controlled-recovery trace / negative control | Required result |
|---|---|---|
| B01 | Trusted settled checkpoint; stop writers/restart jobs; isolate old channels on A/B/C; drain or discard accepted, in-flight and replayable requests; only then restore | Independent evidence establishes all old requests can no longer act before restoration. Verify checkpoint closures/state, establish fresh receipts and read back while isolated; open fresh channels to exactly one coordinator last. |
| B02 | Restore endpoint or coordinator state before isolation (`Open`); close ingress but leave accepted queue (`Queued`) | Must not certify recovery or resume. A demonstrably late request can act on restored expected values; negative control identifies why post-restore fencing is too late. |
| B03 | Delayed original write, delayed guarded stop and delayed old `/state` CAS around rollback | None can apply after trusted isolated restore. Test all three stale operation classes, both peers and coordinator-only rollback; new receipts alone do not fence an already accepted old state publication. |
| B04 | No independent checkpoint, incomplete closure, ambiguous receipt history or unverifiable isolation | Remain frozen for owner action across restart. Current contents, a backup, uniqueness of generations or newly asserted “trusted” flags are not sufficient evidence. |
| B05 | Owner crashes after isolation, during restore, after fresh receipt setup or before reopening | Restart remains isolated/frozen until the full evidence-backed procedure is completed and read back. No automatic channel reopening or old retry-job resurrection. |
| B06 | Ordinary crash versus arbitrary/undetectable external rollback | Ordinary published-state recovery remains automatic when evidence is intact. Document that same-user/whole-machine rollback is not generally detected or prevented; acceptance covers controlled, independently trusted recovery only. |

### Regression traceability and scheduling

Physically realize the M1 references relevant to adapters: C13–C18/W04 (receipts, ABA, late copies and service limits), C19–C26/W05 (asynchronous review, original `K` and partial application), C27–C40/W06 (publication, GC and isolation), and C41–C61/W07 where restart/real commits affect scopes or evidence. Preserve the stronger-guarantee counterexamples: C26 permits partial commit; C18 permits safe indefinite pending when service never completes.

For every applicable asymmetric trace, exchange peers and run both settlement orders. Cover success/success, success/stop, stop/success and stop/stop; distinguish unknown from terminal failure. Use explicit fault locations and independent expected-tree/receipt oracles. Finite waits bound a test, not product obligation lifetime. Safety must not pass merely by blocking all work: include clean bidirectional edits, actual sibling delivery, both guarded-race winners and resumed-service convergence.

## 5. Exit Criteria for M2 Acceptance

1. **M1 preserved:** strict isolated core compilation, dependency boundaries and native compiled-ESM `node:test` regressions remain green. Adapter/app behavior agrees with M1, without a second merge policy.
2. **Artifact interoperability:** L/U coverage passes for the exact self-contained Bundle CID; ABI-compliant Kernel import and closure/readback include tiny File roots, 174-way grouping and the 256 KiB HAMT transition. No ISS-001 workaround or runtime source-tree dependency.
3. **Real three-workbench gate:** T/S coverage demonstrates independent A/B/C instances, offline authorized real `session.start`, correct C endpoint/readiness, request/notify/message correlation and observed graceful exit. Missing tools/exports or skipped fixtures are blockers, not passes.
4. **Atomic durable state and closure retention:** C/G coverage demonstrates whole-state CAS, persist-before-send, atomic settlement, same-snapshot receipts, actual GC/expiry survival and safe release. Faults never expose incomplete published state or rely on CID text/staging to retain obligations.
5. **Dual-endpoint recovery:** repeatable physical traces include independent edits, partial commit, dropped post-commit response, ABA, both stop/write race winners, App/daemon restart and stale reply rejection. Assert physical content, receipts, original logical baselines and outstanding scopes at each checkpoint; no data loss or duplicate application.
6. **Controlled rollback proven in order:** B coverage records isolation of stale writes/stops/state CAS and accepted queues **before restoration**, independently trusted checkpoint verification, fresh receipts/readback and fresh-channel reopening. Negative controls cannot be mislabeled as successful recovery.
7. **Honest progress:** after edits stop and service/read/GC scheduling permits completion, demonstrate convergence with valid decisions, or stable waiting for a genuine unresolved conflict. Continuous editing, absent service and untrusted evidence carry no unconditional liveness promise; obligations never expire by age.
8. **Auditable handoff:** the implementing team records fixture setup, exact artifact/package/ABI/Node versions, authorization scope, commands, explicit fault schedules, expected/observed state-CID and receipt checkpoints, GC/expiry evidence, cleanup and known limits in the existing handoff area. Map every plan ID to passing evidence or an explicit blocking gap; no unexecuted item counts as accepted.

This document defines acceptance tests; it does not claim that these tests have already run or that bounded formal evidence proves the App implementation.

## Architect Review Sign-Off

**APPROVED FOR TDD** — Reviewed against the engineering plan, SDK draft `b8882d6`, frozen ABI §§4.1, 4.4–4.5 and 5, and ISS-001. Approval covers the test design for independent same-host A/B/C workbenches, real installed sessions, durable recovery and isolation **before** rollback. It does not certify a published SDK export, fixture availability or M2 execution.
