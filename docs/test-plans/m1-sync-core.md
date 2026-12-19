# M1 Test Plan — Pure Sync Core

## 1. Scope & Purity Invariants

### Purpose and acceptance boundary

Test **what the pure, deterministic Sync state machine must do**, independently of its eventual adapter or storage implementation. This plan defines behavioral oracles, transitions, rejection cases, and research-derived regression scenarios; it does not prescribe implementation code.

M1 includes tree/content planning, per-endpoint logical settlement, frozen projections, resolution obligations, round admission, and verdict re-checking. Recovery and persistence findings are tested through supplied facts and immutable state images. Actual Kernel transactions, network delivery, disk durability, garbage collection, access control, and owner-operated isolation are later integration responsibilities. Their counterexamples remain explicit M1 contract tests, not claims that M1 implements those facilities.

### Vocabulary and observable contract

| Term | Meaning to test |
|---|---|
| `BL`, `BR` | Separate logical input baselines; neither is necessarily the endpoint's physical tree or the other baseline. |
| `S` | Shared logical target, including unobserved decisions that must remain protected. |
| `E_L`, `E_R` | Immutable endpoint input snapshots fixed for one round; they may have been read at different times. |
| `F` | Current conflict-prefix frontier. Baselines and target within its scopes remain frozen; physical output preserves each endpoint's own input there. |
| `O_L`, `O_R` | Fixed physical outputs, including endpoint-specific frozen content. |
| `K_L`, `K_R` | Fixed logical baselines to install on the corresponding endpoint's confirmed success. |
| `Pending.round` | One outstanding round, with its generation, immutable intent/evidence and remaining endpoint settlements; not merely a displayed round number. |
| `Pending.resolutions` / `U` | Unobserved indivisible decision scopes. Each target is the projection of the **same immutable version of `S`**. Not a delivery ledger or a mutex. |
| Verdict | A semantic choice bound to the reviewed round/state, endpoint snapshots, conflict scope, decision value, and explicit replaced obligations. |
| Observation | An explicit eligible planning read of the complete target at its scope. Incidental equality during an edit, a recovery read, or equal descendants is not such an observation. |

Observe accepted/rejected transitions, planned target/conflict scopes, retained baseline projections, outputs, fixed success transformations, endpoint settlement status, resolution membership, and enabled next actions. Test through the public pure-core contract; formal observer variables such as `held`, `event`, `actual`, and `late` are test oracles, not required product fields.

### Scope and purity matrix

| ID | What to test | Required behavior |
|---|---|---|
| S01 | Repeat identical inputs, state, verdict, and supplied outcome | Identical logical result, rejection reason/category, and planned effects. No hidden clock, randomness, process identity, mutable global state, or scheduling-dependent tie-break. |
| S02 | Core dependency boundary | No direct or transitive Node, SDK, Kernel, local/app adapter, formal-model, filesystem, network, timer, sleep, retry-service or worker dependencies. Supply immutable snapshots, generations and outcomes explicitly; no input mutation or effect execution, including on import. |
| S03 | Single-coordinator ownership | At most one accepted active round for one sync pair; competing/stale state transitions cannot silently overwrite newer state. No multi-coordinator guarantee is implied. |
| S04 | Equal endpoint roles | Exchange L/R identities, baselines, snapshots, outcomes, and operation order: target and conflicts are unchanged, while endpoint-specific outputs and settlements exchange roles. No privileged “source” endpoint. |
| S05 | Per-endpoint application | L-success/R-failure and L-failure/R-success are valid. Each success installs only its own `K`; failure preserves that side's scan-absorbed baseline and new external edits. No rollback of the successful endpoint. |
| S06 | Non-atomic cross-endpoint reads/writes | Supply snapshots that never coexisted and changes after final review. Planning uses fixed snapshots; each endpoint applies conditionally to its own input. Never report a global atomic scan, global freshness, or both-endpoint delivery from one success. |
| S07 | Distinct content states | Ordinary content, absent, empty directory, file, conflict, observer-empty, and unreadable descendant are distinct. Deletion is a valid content choice, not an error or automatic conflict. |
| S08 | Pure state publication/reload | For each accepted logical transition, reload an immutable state image and compare state and enabled actions. A caller-visible image is the complete old or complete new logical version, never a hybrid. This is a contract oracle, not a disk-transaction test. |
| S09 | Immutable retained inputs | Endpoint edits, later plans, changed `F/U`, and newly supplied trees cannot mutate an existing round's `E/O/K` or verdict bindings. Missing indispensable evidence cannot be replaced by guesses. |
| S10 | Automatic versus semantic work | Clean merges, sibling planning, eligible retries/cancellations, settlement, stale-verdict discard and re-scan are automatic. Only a currently unresolved semantic conflict needs a person/Agent choice; residual `U` alone does not require new human action. |
| S11 | Honest progress boundaries | Under supplied fair actions and stopped edits, the single-path core reaches convergence or stable current-conflict waiting; with fair valid decisions it converges. Persistent editing, absent service facts, or offline inputs may stall indefinitely without false success, time-based expiry, or fabricated failure. |

### Evidence reviewed and limits

Use the [engineering plan](../architecture/engineering-plan.md) and [formal reference](../../formal/sync/README.md) as the reproducible baseline. The research ledger (`STATUS.txt`) and handoffs inform the scenarios below; no private session files are required to execute them.

Recorded evidence is not a new validation run:

| Research group | Recorded positive evidence | Limitation relevant to M1 |
|---|---|---|
| P1 base | 65,880 distinct states; unattended 11,880; fair-decision liveness 65,880 | Finite content domain, atomic abstract scan/decision, known individual outcomes. |
| P2 recovery | Guarded 327,030; Live 12,102 | Single path/endpoint, bounded rounds, protected non-rollback receipts; service fairness required. |
| P3 tree | 626,240 | One conflict prefix, fixed shallow tree and representative CAS races. |
| Pending representation | 869 states / 4,020 edges | Two independent paths, three rounds, verified-plan/terminal-outcome inputs. |
| P4a proof | 33 UNSAT / 23 SAT, direct and SMT-LIB replay | Hand translation proves single-path safety over a nonempty arbitrary content domain, not trees, adapters, or liveness. |
| P4b integration | 236 and 812 states | Two selected connected exploration segments, not arbitrary combinations or histories. |
| P5 persistence | 11,306 normal; 18 controlled-recovery states | Two fixed planning families, symbolic DAG and atomic publication assumptions; recovery starts from one independently trusted checkpoint. |
| P6 nested | 2,419 states / 5,911 edges; 14 required witnesses | At most five rounds, fixed `p/x/y` input language; shared merge functions are not independently proved. |

Additional depths, independent conflict counts, and histories below are M1 test obligations, **not formal results already established**.

## 2. Pure Tree & Content Merge Matrix

### Content-level oracle

At every eligible atomic scope, three-way merge first accepts equal candidates, otherwise accepts the changed candidate when the other equals the baseline, otherwise reports conflict. Sync must first merge `S` and each endpoint snapshot against that endpoint's own baseline, then merge those two non-conflicting local results against `S`. A conflict in either local result is not erased by final endpoint equality.

| ID | Inputs or transition to cover | Required behavior |
|---|---|---|
| T01 | All values equal; both candidates equal but different from baseline; either candidate alone equals baseline; three distinct values | Correct equal/one-sided/conflict result for every branch and its L/R mirror. Include singleton content domains and renamed content tokens. |
| T02 | Only L changed; only R changed; both independently changed to identical content | Automatic acceptance; no verdict request. Complete individual settlements lead to equal endpoint content and logical baselines. |
| T03 | Divergent `BL/BR` after partial application or absorbed decisions | Use separate endpoint baselines before shared-target merging. Do not substitute one common baseline or raw endpoint comparison. |
| T04 | Local conflict on one endpoint despite L/R equality; final merge conflict despite two clean local merges | Preserve the conflict in either case. No “endpoints equal, therefore accept” shortcut. |
| T05 | Create/delete/update against unchanged counterpart; both delete; identical independent creation | Clean automatic merge where the applicable three-way rule allows it. Absent participates as content. |
| T06 | Delete versus concurrent modify; distinct independent creation; distinct concurrent modifications | Conflict at the relevant scope, including decision-to-delete and decision-to-existing-content cases. |
| T07 | Editing back to an expected content value (ABA), same-content input, distinct history with equal content | Content comparison permits ABA. History or provenance must not create conflicts absent a separate stale-round/evidence rejection. |
| T08 | A valid decision chooses either endpoint value, previous target/baseline, new content, absent, file, or directory | Apply the valid choice at exactly its authorized scope; do not constrain choices to “new” values. |

### Path and nested-tree matrix

Use trees with sibling paths `p/q`, nested directory `p/x/y`, deeper ancestor chains, and multiple independent conflict scopes. Repeat all asymmetric cases with exchanged endpoints and both settlement orders.

| ID | Scenario | Required behavior |
|---|---|---|
| T09 | `BL`, `BR`, `S`, L and R are all directories at a parent, with no unobserved whole-parent decision | Descend into children; independently merge clean siblings and form the appropriate conflict frontier. Reconstruct directories without losing preserved child content. |
| T10 | Any of those five parent values is absent or a file | Treat the parent as an atomic merge scope; never fabricate readable absent children under a missing/non-directory ancestor. |
| T11 | Parent initially absent; endpoints independently create different directories | Conservative parent conflict, even if a naive union of their children looks mergeable. Equal whole-parent creation may merge normally. |
| T12 | One side deletes a directory or converts it to a file; the other changes a descendant relative to the baseline | Lift the conflict to the ancestor. One-sided deletion/type change against an unchanged counterpart remains automatic when the merge rule permits it. |
| T13 | File→directory, directory→file, file→absent, absent→directory, empty→nonempty directory; equal and divergent conversions | Preserve kind distinctions and select the correct parent-level merge or conflict. Empty directory is not absent. |
| T14 | Both `x` and `y` conflict; only `x` conflicts; nested conflicts plus clean `q` | `F` is a canonical prefix antichain; independent conflicts coexist and unrelated siblings remain plannable. A parent prefix subsumes its descendant freezes, not unrelated paths. |
| T15 | Unobserved whole-parent decision while all five current parents happen to be directories | Keep the parent indivisible until its exact target is eligible for observation, confirmed by fixed output, or explicitly replaced by a valid covering decision. Do not split because `F` cleared or node kinds now match. |
| T16 | Unobserved child deletion followed by ancestor absence or file conversion | Keep the child obligation; absence of the ancestor is not observation of a missing child. Lift frozen scope as needed without replacing the decision. |
| T17 | Read exact parent target versus only equal children or equal endpoint parents | Only the complete target at the obligated scope qualifies. Equality of endpoints to each other is insufficient if neither equals the target. |
| T18 | Valid parent decision explicitly replaces one/all child obligations; valid same-parent replacement | Replace the exact covered obligations and their target atomically. Multiple child obligations collapse into the new parent scope; same-path generations replace, not accumulate. |
| T19 | Valid child decision with an independent sibling obligation; child decision inside an unobserved parent obligation | Preserve the sibling in the first case; reject independent child resolution in the second. No unauthorized blind splitting. |
| T20 | Repeated nested edits, rounds and replacements, including deletion obligations absent from current endpoint trees | Obligations are bounded by live canonical scopes, not appended history; do not enumerate only currently existing nodes. Preserve independent scopes until individually discharged. No fixed byte/depth bound is claimed. |
| T21 | Ancestor conflict with sibling-only physical success; higher-level freeze without new decision | Freeze does not imply semantic replacement. A successful write of a sibling does not confirm an unobserved ancestor or descendant target. |
| T22 | Same current trees and `BL/BR/S/F`, but different whole-parent versus child-deletion histories | Retain the independently necessary scope fact: whole-parent history must remain indivisible, while child-only history may automatically accept an independent sibling edit. Neither infer `U` from roots nor conservatively lock both histories. |

For arbitrary depth and multiple scopes, use independently specified expected trees, not only reference and candidate machines that share the same merge/mix functions.

## 3. `F` Freeze & Snapshot Isolation Matrix

Start with agreed `BL=BR=S`, no conflicts, round or obligations. Check every projection against the **new** unresolved frontier after review. Planning never edits an endpoint. For each side, assert all four results before supplying either outcome:

| Region | Post-scan baseline | New `S` | Physical `O` | Success `K` |
|---|---|---|---|---|
| Under `F` | Old own baseline | Old target | Own `E` | Old own baseline |
| Outside `F` | Own `E` | Merged or authorized value | New `S` | New `S` |

In P1 a conflict scan marks `F` without scheduling writes, even though an explicit observation can release an obligation. Do not generalize `F ⇒ no pending sides` to trees: a tree plan can freeze paths and schedule both sides, even with unchanged outputs. Settlement never changes `S`, `F` or the opposite endpoint's baseline. A whole-root mismatch is not proof of a particular leaf mismatch.

| ID | Scenario | Required behavior |
|---|---|---|
| F01 | Conflict first appears; repeated scan still conflicts | Freeze affected projections without rewriting old logical content. A conflict mark permits future re-computation; it is not a permanent lock. Single-path unchanged conflict re-scan may be a self-loop. |
| F02 | Conflict disappears after endpoint edits while the old `F` remains | Recompute from supplied fresh inputs, clear/rebuild the frontier appropriately, and resume automatic merging. Old `F` alone does not prove current conflict or authorize a verdict. |
| F03 | `x` frozen; L has clean `y=Y`; R has clean `q=Q` | Both directions plan actual changes. R receives `y` and L receives `q`; `BL.x/BR.x/S.x` retain their old values, and each output retains its own conflicting `x`. |
| F04 | Whole parent `p` frozen with clean sibling `q`; nested child freeze with clean descendant sibling | Preserve exactly the frozen scope and advance only the clean region. Correct reconstruction must not replace the whole root with `S` or suppress all siblings. |
| F05 | Planning absorbs endpoint values outside `F`, followed by one-side failure | Keep scan-absorbed baseline outside `F` on failure; it does not revert to the pre-scan baseline. Inside `F`, the original baseline remains frozen. |
| F06 | Successful endpoint output includes unresolved input content | Install that endpoint's fixed `K`, not `O`. Frozen logical baselines must not become the endpoint's unresolved physical content. |
| F07 | Endpoint edited after read/plan, including outside `F` | Retain original `E/O/K`. Conditional application compares the complete synchronized-directory `E`, not the logical baseline or a selected leaf. A mismatch preserves the new endpoint content. |
| F08 | Endpoint changes after its successful write but before success is supplied or settlement occurs | Install original `K`, not current endpoint content. Later edits enter only a later eligible scan. |
| F09 | `F` overlaps `U`, contains its descendant, or lies inside another unresolved scope | Keep freeze and decision-obligation roles distinct. Each collection is individually canonical; there is no cross-collection disjointness rule. |
| F10 | First endpoint settles; other still pending | Retain the original round's mask, inputs, output and success transformation for the remaining side. No new scan/decision may overwrite them. |
| F11 | Same state/snapshots planned again; same state image reloaded; duplicate outcome supplied | Deterministic trees and no extra semantic obligation. Duplicate settlement is rejected or an explicit no-op, never applied twice. A clean scan may still create a new round after the prior round ends; do not require identical round IDs across different rounds. |
| F12 | Round mask omitted, recomputed from current endpoints, or borrowed from a newer plan | Reject incomplete evidence or preserve the fixed mask; never advance formerly frozen baseline projections using a different mask. Across rounds, lost conflict evidence must invalidate dependent verdicts and require a fresh scan, not be silently reconstructed as equivalent. |
| F13 | Whole-target content appears briefly during an edit then changes before any eligible read | Do not clear `U` based on transient equality or failed application. An explicit complete-target planning observation may clear it without proving this round delivered it. |
| F14 | Continued edits confined to a frozen path cause complete-directory comparisons to fail | Clean siblings stay logically plannable, but no claim of eventual physical sibling delivery under perpetual full-directory competition. |
| F15 | Derive `O/K` from immutable inputs versus current trees, altered masks, semantics or construction version | Original deterministic values must remain reproducible. If indispensable inputs/version are unavailable, refuse to substitute current state. Logical equality alone is insufficient for a promised exact content-identifier reconstruction. |

## 4. `Pending.round` / `Pending.resolutions` & Verdict Re-Check Matrix

### Round and obligation transitions

| ID | Transition / edge case | Required behavior |
|---|---|---|
| P01 | Initial state; empty pending encoding; one/both nonempty components | Omit `Pending` exactly when both round and resolutions are empty. Otherwise preserve the nonempty component, including a null round with residual obligations. Paths are canonical, sorted/deduplicated where encoded as a list. |
| P02 | Accept a plan/decision round | Advance generation monotonically and retain both endpoint identities, synchronized paths, old receipts, fixed `E/O/K`, plan version and unsettled sides together with `BL/BR/S/F/U` changes. At most one active round; both sides initially pending. |
| P03 | Round completes and `Pending` disappears; later round starts | Freshness does not reset with container omission or reload. No finite modulo wrap/reuse; if a representable generation space is exhausted, stop safely rather than recycle. |
| P04 | Success/failure for L or R, in either order, including same-content writes | Exactly one side settles using its fixed intent. Success installs original `K`; isolated failure keeps scan-absorbed baseline. Other side's baseline and remaining intent remain intact. Content equality alone is not a terminal outcome. |
| P05 | One success confirms a complete resolution target while other side remains pending | Clear only the actually confirmed obligation, but keep the active round and block new reads/planning/decision absorption until the other side settles. |
| P06 | Both sides fail or cancel | End the round only after both trusted terminal outcomes; retain unobserved resolutions. Neither failure, cancellation nor round completion discharges them. |
| P07 | Resolutions-only state; subsequent clean or conflicting plan | Allow a new round while protecting indivisible scopes. Residual obligations do not block all work; they may overlap the new `F`. |
| P08 | Successful sibling-only output; success covering one of several obligations | Clear only scopes whose complete exact target is contained at that scope in the fixed output. Retain independent/frozen obligations; any success does not clear everything. |
| P09 | Planning explicitly observes target on only one endpoint | Clear that exact scope; do not claim both endpoints delivered it. Child observation requires a readable directory ancestor; unrelated or partial observations leave other scopes intact. |
| P10 | Same-path fresh decision; ancestor replacement; descendant-only replacement | Update `S` and obligation membership together. Parent replacement requires explicit complete coverage of displaced child obligations; a valid independent child replacement leaves its sibling intact. |
| P11 | Conflict lifts without an accepted new verdict; `F` disappears | Neither event replaces or expires old `U`. Preserve the original target projection. There is no timer-based expiry. |
| P12 | Stale round outcome, wrong endpoint/pair/scope, contradictory terminal evidence, duplicate callback | Reject or explicitly no-op without corrupting newer state, advancing a baseline, clearing a new obligation, or ending another round. Never bind a stale outcome to a reused generation. |
| P13 | Restore immutable state after every logical boundary | Same `BL/BR/S/F`, generation, complete `E/O/K`, resolutions and remaining sides; same admission and re-check behavior. Projection of resolutions uses same-version `S`, not `BL`, `BR`, current endpoint content, or a different image. |
| P14 | Missing remaining-side intent, changed expected input, missing original success transformation | Freeze/reject the unsupported transition; do not infer success or free evidence still needed by the other endpoint. Round identity alone is not sufficient recovery material. |
| P15 | Every reachable image, including after partial settlement and reload | For every outstanding scope, independently track its original target. It must remain readable and equal to the same-image `S` projection; **both** baseline projections are readable and different from it. Readable absence counts. These conditions do not establish membership by themselves. |
| P16 | Decision already equals one reviewed endpoint's complete projection; later scan reads an outstanding parent target | In the first case create no new obligation, but still schedule both settlements. In the second release the parent before computing that scan's descent eligibility; do not force another atomic round. |

### Verdict re-check matrix

Require fresh reads of **both** complete roots after review, in either order. A missing read leaves acceptance disabled. Check the ticket against the bound pre-plan context, including exact replaced scopes from the old obligations, and recompute using the new reads. Every chosen scope must be an exact member of both old `F` and the current conflict frontier. One invalid choice invalidates the whole ticket: compare against ordinary planning without it, including legitimate observations. A valid subset of independent conflicts may be decided; unchosen conflicts stay frozen. Request another choice only for remaining current conflicts.

| ID | Verdict scenario | Required behavior |
|---|---|---|
| V01 | Valid freshly reviewed verdict | Adopt only when the current recomputation still conflicts at an authorized old-`F` scope and every relevant binding matches. Clear/rebuild `F`, absorb the reviewed input, establish fixed intents, and update target/obligations as one transition. |
| V02 | L drifted, R drifted, both drifted; drift before/during re-read | Reject/discard the stale choice and use ordinary re-computation. Same conflict path is not sufficient authority to transplant it onto new inputs. |
| V03 | Drift in a sibling or elsewhere in the reviewed synchronized root | Invalidate a whole-root-bound ticket even when its selected leaf is unchanged. Do not narrow the review binding silently to the choice path. |
| V04 | Same endpoint roots but changed generation, baseline, target, frontier, resolution membership, endpoint identity or decision value | Re-check the full bound context; reject mismatched/replayed verdicts, including a prior generation with identical visible trees. |
| V05 | Current conflict vanished, moved to ancestor, split, or lies outside old `F` | A stale mark cannot authorize a choice. Recompute the conflict scope and request a new semantic decision only if a current conflict remains. |
| V06 | Same-generation content ABA restores the exact bound content/context | Content-based re-check may accept the binding when all required facts match. Do not add an unsupported “never edited” history requirement. Old-round tickets remain stale despite identical content. |
| V07 | Parent verdict with omitted or partial replaced-child set; extraneous coverage; unauthorized child choice under unobserved parent | Reject. Coverage is explicit and exact for obligations displaced by that choice, not inferred from a path or accepted from a malformed ticket. |
| V08 | Legal child choice preserving independent `y`; parent choice covers both `x/y`; repeated parent choice changes target | Respect each authorized scope; update replaced memberships and new target together. A previously occupied path does not suppress a new valid target. |
| V09 | Active round when verdict arrives; duplicate accepted verdict; stale reply after reload | No new absorption while either endpoint is pending. Do not duplicate a round or replace its immutable materials. |
| V10 | Endpoint edits after a successful final re-check but before either endpoint write | Own-endpoint content condition prevents overwriting drift there. Other endpoint can still apply successfully. Re-check is not cross-endpoint locking. |
| V11 | Invalid content kind/value, unreadable descendant, incomplete ticket or indispensable evidence missing | Explicit rejection or re-scan as appropriate; no silent absent conversion, implicit parent coverage, or guessed adopted decision. |
| V12 | Cross-reload unadopted versus already adopted verdict | An unadopted ticket may be invalidated and re-requested; an adopted intent must be recovered from its original bound evidence, not guessed by asking for a new decision. |

### Recovery/persistence facts at the pure boundary

Supply these as deterministic observations and state-image choices; do not perform real I/O in M1 tests.

At the effect boundary require a single endpoint condition on **both** complete `E` and old receipt, with indivisible `O` and `ok(n)` outcome even for unchanged content. A previously authorized stop compares only the old receipt and changes only that receipt. Exercise each condition failing independently. Neither a request response nor a queued stop settles the round: require matching terminal readback. After restart, reissuing a stop needs retained authorization or a fresh same-snapshot mismatch. Coordinator publication is a separate conditional transition. P5's shared-head schedule tests noninterference, not a deployment requirement; M2 uses a separate coordinator.

| ID | Supplied facts / fault cut | Required core-contract oracle |
|---|---|---|
| R01 | Old receipt with same expected content; old receipt with mismatching content from the **same endpoint snapshot** | Matching content permits only original-intent retry. Cancellation is eligible only with same-snapshot old-receipt and mismatch evidence; an unrelated HEAD conflict, timeout, failed read or missing response is not that evidence. |
| R02 | Mismatch-read authorizes cancellation, then content ABA; original write and stop compete | Either may win by consuming the same old receipt. Write success linearizes at its application; stop represents the witnessed mismatch, not necessarily mismatch at stop time. Never cancel by altering user content. |
| R03 | Original `ok(n)` or `stop(n)` after lost response, restart and further edits | Settle only the matching intent. `ok` installs original `K`; `stop` preserves scan-absorbed baseline and obligations. Recovery observation is not a fresh planning scan. |
| R04 | Current target without matching success receipt; current nontarget with matching success receipt | First is not proof of success; second is not proof of failure. Preserve outcome/content distinction. |
| R05 | Missing, unknown, damaged, wrong-generation or wrong-endpoint receipt; exhausted/lost freshness | Freeze or reject unsupported settlement/retry. Never treat unknown evidence as initialization/old receipt or automatically rebuild trust. |
| R06 | Duplicate delayed writes/stops or outcome facts after terminal settlement | No second application or state advancement. The accepted terminal generation isolates old intents; the pure boundary must demand that evidence rather than drop a live request by assumption. |
| R07 | Before intent publication, after publication before send, after endpoint success before settlement, before/after each logical settlement | Reload the old or new complete state. Prepublication work authorizes no request; published intent survives lost responses. Endpoint success and coordinator settlement remain separate facts. |
| R08 | Candidate state prepared; local endpoint edits/applies while state publication or settlement is pending | State-only update preserves newest endpoint content and receipt. Stale state-image publication is rejected; it cannot overwrite a newer settlement or republish an old round unconditionally. |
| R09 | Required roots and transitive content closure missing, temporary protection expired, remote target no longer reachable | No unsupported send/reconstruction/settlement from CID text alone. The pure plan exposes or retains required immutable references to baselines, target, frozen/review inputs, old receipts and both `E/O/K` until recovery dependencies end. Exact closure/durability enforcement is an adapter acceptance test. |
| R10 | Ordinary restart versus rollback of endpoint receipt/work or coordinator state | Ordinary restart may recover original intent. Rollback violates the trusted no-rollback/freshness premise; do not claim automatic detection or accurate unknown-outcome recovery. |
| R11 | Owner recovery facts: suspend writers and restart jobs; isolate both endpoints and coordinator, drain/discard all old queues, then restore in isolation against an independently trusted settled checkpoint | Require verification of state, identities, generations and closures, fresh bindings and readback on both sides before new-only access by one coordinator. Restart between rebuilds must preserve isolation. Without evidence stay frozen. Actual isolation is outside M1. |
| R12 | Missing queue-drain evidence, rollback before isolation, old cancellation, coordinator-only rollback, no independent checkpoint | Reject trust/resumption claims. A post-rollback fence cannot undo a replay that already occurred. |

## 5. Formal Model Counterexample Regression Matrix

Every named negative variant is mapped below, including repeated bug classes from different compositions. Each row is a **black-box scenario with an expected observable result**, not an instruction to implement the faulty variant. A normal protocol's stronger-property counterexample is marked as an accepted behavior boundary. Proof-only negative controls and faulty test-oracle discoveries are identified separately.

Notation: `D(x,y)` (P6 shorthand `xy`) is a directory, `-` a readable missing child, `∅` (P6 `.`) a missing parent, `!` a file, `+` confirmed success, and `−` trusted isolated failure. Outcomes are separate per endpoint.

### Base model and proof controls

| ID / source | Regression scenario | Required result |
|---|---|---|
| C01 — P1 `Negative` / `BadClear`, proof replay | Start `0`; edit endpoints to A/B; scan conflict; decide C; edit both to D; both original applications fail; scan conflict and scan again. | Keep `S=C` and freeze; never absorb D merely because endpoints now agree. Target C remains unobserved. Repeated scan is stable; a fresh valid decision may replace C. |
| C02 — P1 `Shortest` | Reach the unconstrained shortest variant: decide old value 0; edit each side to C around its failed application; scan twice. Run mirrored edits/application ordering. | Preserve unobserved 0, not C. Same bug must be caught when the chosen value is an old baseline rather than new content. |
| C03 — P4a `Safe alone is insufficient` | Generate induction-check states satisfying types and target protection but violating the strengthened pending-baseline condition. Separately check all reachable transitions with a nonempty obligation. | Reject such states as valid invariant premises or expose the missing strengthened condition; maintain both logical baselines different from each unobserved target on reachable transitions. **Proof-control, not a claimed reachable product trace.** |

### Tree model

| ID / source | Regression scenario | Required result |
|---|---|---|
| C04 — P3 `Ack` | Empty parent; L adds q=Y; endpoints add x=B/A; x freezes; R receives q only while retaining x=A. | BR.x remains missing; install K rather than output O containing A. W02 separately adds y. |
| C05 — P3 `Equal` | Decide deletion of conflicting x; both writes fail after parent deletion; without observing the decision, both parents become `D(B,-)`. | Keep deletion target and child conflict. Equal parents are not permission to overwrite the still-conflicting local merge. |
| C06 — P3 `Split` | Parent initially absent; create `D(-,-)` / `D(-,Y)`; decide whole `D(B,-)`; both fail; later inputs are `D(-,Y)` / `D(-,-)`. | Freeze p and retain whole-parent obligation; do not split and synthesize `D(B,Y)` before any complete-target observation/confirmation. |

### Pending representation — all six negative variants

| ID / source | Regression scenario | Required result |
|---|---|---|
| C07 — `round-only` | Decide A at a path; both endpoints fail; reload completed round. | Round absent but resolution A retained. |
| C08 — `block-all` | Same resolutions-only state, then attempt a new clean/frozen-sibling plan. | New round admitted; obligations alone are not a global barrier. |
| C09 — `any-ok` | Residual obligation at one path; next round freezes it and successfully writes its sibling. | Residual target remains protected. |
| C10 — `first-ok` | First endpoint confirms decision while other endpoint has not settled. | Resolution may clear, but round still contains the other endpoint. |
| C11 — `disjoint` | Failed decision followed by a round freezing that same path. | Both `F` and resolutions contain it. |
| C12 — `stale` | Decision A remains unobserved; fresh valid decision B at same path. | Same-version S and obligation target become B together; no “already present, ignore new value” behavior. |

### Recovery model — all negative configurations

| ID / source | Regression scenario | Required result |
|---|---|---|
| C13 — P2 `Guess` | Pending 0→A; user independently changes endpoint to A while receipt remains old. | Do not report success or set baseline to A from content alone. |
| C14 — P2 `Forget` | Pending 0→A; read old receipt with changed content; local completion would drop intent; user returns to 0; delayed original request arrives. | No failure completion without terminal isolation evidence. Retain intent until original write or guarded stop wins, preventing an untracked late write. |
| C15 — P2 `Blind`; `BlindSafe` comparison | Old receipt and expected content remain 0 throughout; attempt cancellation. | Cancellation not eligible without mismatch witness. Accurate receipt bookkeeping alone (`BlindSafe`) is insufficient to satisfy the propagation contract. |
| C16 — P2 `Reuse` | Three success rounds with a two-value recycled generation; replay an earlier copy when receipt value repeats. | No generation reuse or stale-copy acceptance, even when a repeated application would be same-content. Exhaustion fails safely. |
| C17 — P2 `Rollback` | Success 0→A settles; endpoint is restored to old content and expected receipt; old request is replayable. | Treat rollback as broken trust, not ordinary restart; require prior external isolation and fresh evidence. No unsupported guarantee that a unique generation alone prevents replay. |
| C18 — P2 `Unreliable` | Online, no edits, valid reads continue, but no write/stop service outcome is ever supplied. | Pending may remain forever; no timeout-derived terminal result or unconditional recovery guarantee. With supplied fair service/read facts, the companion `Live` case eventually settles. |

### Integrated asynchronous review/recovery — all eight modes

| ID / source | Regression scenario | Required result |
|---|---|---|
| C19 — P4b `Early` | New endpoint read/plan while either first-round endpoint is unsettled. | Barrier rejects next-round work until both settle. |
| C20 — P4b `Blind` | Queue stop after a still-matching endpoint observation. | Require old-receipt plus same-snapshot complete-directory mismatch. |
| C21 — P4b `Output` | From `D(-,-);-`, read L=`D(A,Y);-`, R=`D(B,-);Q`. Freeze x. R gains y, retaining its own q; lose response, crash, change R to `file;Z`, restart. | Scan baselines `D(-,Y);-` / `D(-,-);Q`; outputs `D(A,Y);Q` / `D(B,Y);Q`. Both K are `D(-,Y);Q`; install only BR on R settlement. |
| C22 — P4b `Current` | Same lost-response history, with current R=`file;Z`. | Install original K; do not absorb current file/Z during recovery. Later scan lifts conflict to p and automatically propagates clean Z. |
| C23 — P4b `ScopeOnly` | Reviewed parent choice; endpoint root drifts before re-check but conflict remains at p. | Reject stale ticket despite matching path; ordinary scan, not transplanted choice. |
| C24 — P4b `Unlock` | Adopt unobserved parent decision; one/both endpoints cancel. | Parent remains indivisible and target protected. Cancellation does not unlock it. |
| C25 — P4b `NoCAS` | Re-check L, then L edits before its application. | No overwrite of L's drift; fixed own-endpoint content condition must still hold. |
| C26 — P4b `Global` | `readL readR plan editL writeR`, then guarded L stop and both settlements; also `readL editL readR plan writeR`. | **Allowed partial application:** R applies, L preserves new content and fails/cancels. No global freshness, atomic decision delivery or rollback assertion. This is a counterexample to stronger semantics, not a core bug. |

### Persistence and controlled recovery — all fourteen variants

These are pure publication/evidence contract regressions; physical crash/GC/isolation validation remains outside M1.

| ID / source | Regression scenario | Required result |
|---|---|---|
| C27 — P5 `Text` | Publish intent whose metadata names required content but no retained content relationships exist; all temporary protections expire. | Cannot treat CID strings as retained closure/evidence; expose/require proper immutable dependencies. |
| C28 — P5 `NoInputs` | Keep only baseline/target dependencies; omit old receipts and in-flight endpoint inputs/outputs/success roots. | Incomplete recovery dependencies are not an acceptable published intent. |
| C29 — P5 `NoK` | Omit R's K, using a second round where K no longer aliases other retained roots. | Original success transformation must remain independently available/reconstructible; aliasing in the first round cannot conceal the omission. |
| C30 — P5 `SplitPlan` | Visible image contains new scan/target/baselines but old/missing Pending. | Reject hybrid image; no request is authorized before complete intent publication. |
| C31 — P5 `SplitSettle` | Visible image clears pending endpoint before installing its success baseline. | Outcome, K installation, obligation changes and endpoint pending bit belong to one complete logical settlement. |
| C32 — P5 `Output` | Success image installs physical output instead of logical baseline under a freeze. | Retain frozen baseline projections; image must match original K. |
| C33 — P5 `DropScope` | Both first-round decisions cancel; round disappears; next round freezes p and writes q. | p obligation survives round cleanup and sibling success/reload. |
| C34 — P5 `WholeHead` | Prepare state publication; L content/receipt changes; publish old prepared whole-workbench image. | State update does not roll back current endpoint content/receipt. |
| C35 — P5 `BlindState` | Replay old first-plan publication after newer endpoint settlements changed coordinator state. | Reject stale expected-state image; do not erase settlement or resurrect round. |
| C36 — P5 `Open` | Restore old roots before closing/draining old channels. | Cannot certify safety/trust; old write can apply before any new fence. |
| C37 — P5 `Queued` | Close new ingress but retain already accepted/in-flight/replayable queue; then rollback. | Closure alone insufficient; require queue drain/discard before rollback. |
| C38 — P5 `Cancel` | After incomplete isolation/rollback, user content mismatches original E and an old cancellation can consume restored receipt. | Old stops are hazardous too; recovery admission requires isolation of writes **and** cancellations. |
| C39 — P5 `StateOnly` | Roll back coordinator state alone while endpoint content/receipts remain newer; replay old local planning CAS. | Coordinator rollback also breaks trust; protect state publication from resurrected expected-state conditions. |
| C40 — P5 `GuessTrust` | No independent settled checkpoint/evidence; attempt verify/rebuild/resume. | Remain frozen. Current content or old backup alone cannot certify historical outcomes or fresh trust. |

### Nested obligations — all fourteen variants

| ID / source | Regression scenario | Required result |
|---|---|---|
| C41 — P6 `lift` | Unobserved x/y deletions; endpoint parent disappears or changes kind; new conflict frontier lifts to p. | Preserve both child obligations. A higher freeze is not a covering decision. |
| C42 — P6 `missing` | Child deletion target missing; endpoint's entire parent is absent/non-directory. | Child is unreadable, not observed absent; retain obligation. |
| C43 — P6 `disjoint` | Residual child obligations and newly frozen parent, or identical frozen/obligated path. | Preserve cross-collection overlap while each collection remains an antichain. |
| C44 — P6 `split` | Start with absent parent, read AA/BB and settle both successes; choose parent CC on AA/BB, both fail; read `--/--`. | Freeze p and retain CC. Even equal empty directories do not authorize descent to child conflicts. |
| C45 — P6 `old-s` | Valid parent replacement changes unobserved CC→AB or replaces old child decisions. | Install new target S with the new obligation, not old S plus new scopes. |
| C46 — P6 `implicit` | Parent choice replacing x/y arrives with omitted or only-x coverage. | Reject incomplete coverage; no implicit displacement of y. |
| C47 — P6 `stale` | Ticket's recorded endpoint pair differs from current reviewed pair; same parent conflict persists. | Reject old input ticket and preserve old obligations. |
| C48 — P6 `child` | Unobserved parent decision; supply unauthorized child x choice with BA/AB inputs, so blind descent really would find x conflict. | Reject child ticket on scope authority, not accidentally because its child has no conflict. |
| C49 — P6 `old-scopes` | Valid parent choice replaces child obligations or changes same-parent target, but old resolution membership would survive. | Atomically remove covered old memberships and establish only appropriate new obligations. |
| C50 — P6 `any-ok` | Parent/child conflict freeze with successful output not containing complete obligated target. | Do not clear all obligations from one successful endpoint outcome. |
| C51 — P6 `no-round` | Valid replacement updates B/S/F/U but omits new endpoint intents/pending bits. | Complete new round must accompany adoption; no partially adopted decision image. |
| C52 — P6 `first` | L first confirms parent AB while R pending; repeat with R first. | Clear confirmed parent obligation if appropriate, retain other side and reject fifth-round admission until it settles. |
| C53 — P6 `block` | Round ended with only residual scopes. | Admit subsequent planning with scope protection, not total blocking. |
| C54 — P6 `wrong-root` | Reload resolutions using BL's projection where BL differs from S. | Recover original obligated target from same-image S, never baseline/current endpoint. |

### Additional research hazards and corrected-oracle regressions

| ID / source | Regression scenario | Required result |
|---|---|---|
| C55 — `state-minimum.txt`, paired histories | From absent p, settle an unchanged scan vs one creating empty p on L. Both histories then scan `D(A,-)` / `D(B,-)` and settle successfully. Decide empty p vs delete x; both sides miss as parents disappear. Now BL/BR are the same input pair, S empty directory, F empty, both parents absent. Next read `D(A,Y)` / `D(B,-)`. | Whole-parent history freezes p and keeps the empty directory; child-only history **must** merge to `D(-,Y)` without conflict. Neither infer scope from roots nor lock both histories. |
| C56 — state-minimum/recovery evidence | Success only writes a sibling; failed application or recovery read shows related content; late old result arrives after fresh replacement. | No unrelated observation/acknowledgment clears or restores a newer whole-scope obligation. Recovery reads are not planning observations. |
| C57 — state-minimum compression | Discard original E/F/B or construction-version facts, then try to regenerate O/K from current endpoints or a later state. | Reject unsupported reconstruction. O/K may be omitted only when their exact original values are reproducible from fixed retained inputs; do not claim tested equivalence for unverified compression. |
| C58 — P6 corrected sibling oracle, `new-y` / `prior-y` | Identical next inputs BA/B− after (a) deleting only x, versus (b) deleting both x and y; both decisions had failed. | (a) R receives BA because y=A is new; (b) R receives B− because A is already absorbed old input and must not resurrect deleted y. History-specific oracle, not unconditional “R must receive A.” |
| C59 — P6 `sibling` / `replace-x-only` | With x still frozen/deletion owed, inputs BC/B− and R succeeds; separately valid x=C replacement with independent y deletion owed. | First actually propagates clean y=C while x remains protected; second keeps y obligation when x is replaced. |
| C60 — P6 multi-round target observation | Five-round witness: empty parent → AA/BB conflict, both succeed → AA/BB delete x only, both fail → `./.` with parent freeze, both succeed → `./BB` valid parent AB explicitly replaces x, both fail → AB/BA read. | Parent-freeze successes do not clear x; replacement installs parent obligation; double failure keeps AB; final complete AB planning observation clears it without claiming two-endpoint delivery. |
| C61 — review/admission negative edges | Unknown/malformed receipt or missing original evidence; same-root stale-round verdict; unreadable child; target appears only transiently; unrelated HEAD mismatch. | No guessed outcome, absent conversion, stale replay, incidental-observation discharge, or unwitnessed cancellation. Reject/freeze/re-scan at the appropriate boundary. |

### Mandatory positive witness companions

Negative testing must not pass by blocking all transitions or routing all work to a person/Agent.

| ID | Positive witness | Required result |
|---|---|---|
| W01 | P1 `Cover` / `Replay`, renewed decision, `OneSided`, mirror, static waiting/convergence | At C01 re-scan keep `B=A/B`, `S=C`, inputs D/D, conflict and no pending sides; fresh A replaces C. With idle baselines and one input equal to S and both baselines equal to S, automatically absorb the other input. Under weakly fair scans and pushes after edits stop, unattended runs stabilize at equality or idle current conflict; fair valid decisions give equality. |
| W02 | P3 `Cover` / `NoSibling` | Frozen x coexists with actual R receipt of both y and q while all logical x baselines remain frozen. |
| W03 | Pending three-round witness | Decide A, both fail; freeze its scope and write sibling in R-first order; decide B, L confirms but R remains pending; R fails, then Pending is omitted. |
| W04 | P2/P4b guarded cancellation plus ABA and lost-response success | Mismatch authorizes stop; ABA lets original write win; success is settled from original intent despite later edits. Also exercise stop winning without altering user content. |
| W05 | P4b skewed reads and parent lift | Fixed snapshots need not coexist; both clean directions still plan. R lost-response recovery uses K, next scan rejects old x ticket, lifts to p, and propagates Z. |
| W06 | P5 four covers | Pre-intent crash/redo then double cancel and freeze/sibling round; offline ABA original write then crash before settlement; isolated restore with no proof stays frozen across owner restart; trusted isolated rebuild survives owner restart and resumes only new channels. |
| W07 | P6 complete witness set | `prior-y`, `new-y`, `lift-both`, `observe-x-only`, `partial-refused`, `stale-refused`, `replace-both`, `replace-parent`, `replace-x-only`, `child-refused`, `observe-after-replacement`, `sibling`, `first-confirmed-L`, and `first-confirmed-R` each has an explicit reachable test. |

For W07 start from C60's first two rounds, deleting both children for the two-obligation branch. Compare `./!` (freeze p, keep both) with `-B/BB` (release only x). After `./.` and two successes, review `./BB` for AB: covering only x or using `!/BB` as the reviewed pair fails; explicit x+y coverage leaves only p. Choosing BB instead leaves no obligation. For independent replacement, follow double deletion with `AA/AB` and two failures, then `BA/AB` choosing x=C over x only; retain y deletion. For parent histories use C44's prefix through double failure, then `./.` and two successes before replacing CC or attempting C48.

## 6. Exit Criteria for M1 Acceptance

1. **Complete traceability:** Map every S/T/F/P/V/R item and C01–C61/W01–W07 to executable public-interface traces or the named formal checks for proof-only controls. C01–C54 include controls and disproved guarantees, not 54 distinct protocol bugs. Do not defer pure evidence or effect assertions to M2.
2. **Isolated build and execution:** Strict `tsc` compiles the core in isolation with only ES library types; separately check its full import graph against S02. Run the compiled ESM public-interface suite with native `node:test` (`node --test`, Node.js ≥22), without a runtime loader, external framework or services. The harness may use Node; the core may not.
3. **Behavior verified:** Branch-complete content merging, separate-baseline merging, directory/ancestor conflict rules, freezes, independent sibling progress, `O/K/S` distinction, resolution lifecycle, round barrier/freshness, and full-context verdict rejection all meet the stated oracles.
4. **Ordering and fault coverage:** Each asymmetric scenario is mirrored; both settlement orders and all success/failure combinations are covered. Reload before/after every relevant logical publication/settlement produces the appropriate complete old/new image and identical next-action eligibility. Duplicate/stale evidence cannot corrupt a newer round.
5. **Counterexample sensitivity:** Each regression has assertions on the specific corrupted projection, scope, outcome, admission or target, not merely “no crash.” Applicable negative controls must fail for the intended property; accepted-boundary cases such as Global and Unreliable assert permissible partial success/stalling instead.
6. **Positive progression:** Required positive witnesses are reachable. Unobserved obligations do not block clean sibling work or new rounds after both settlements. Unknown evidence remains frozen rather than guessed; the solution must not satisfy safety by rejecting all useful actions.
7. **Beyond shared formal helpers:** Focused independent expected-tree cases and generated sequences cover deeper paths, multiple independent conflicts, value renaming, ABA, repeated replacements and histories. Use independent oracles for merge/freeze semantics; preserve minimized failing traces as regressions. Do not equate bounded test success with an unbounded proof.
8. **State and recovery contract agreed:** Retained facts distinguish long-lived `BL/BR/S/F/U`, active-round immutable recovery inputs, optional reproducible O/K caches, and test-only observers. Same-version target projection, complete remaining-side evidence and freshness lifetime are explicit. Storage-size claims are about live scope/closure references, not a fixed byte bound or proof that arbitrary-tree compression is minimal.
9. **Product/Architect approval:** Explicitly accept equal endpoints and per-endpoint conditional application; observation is not delivery, one success is not both-endpoint delivery, re-check is not distributed isolation, and parent replacement requires explicit authority. Evidence loss/rollback requires owner-operated trust recovery rather than ordinary restart.
10. **Milestone honesty:** Adapter durability, real GC closure retention, receipt protection, atomic endpoint/state CAS, and effective pre-rollback isolation are listed as later integration acceptance checks. Their absence cannot be mislabeled as M1 end-to-end certification. Formal evidence boundaries and continued-edit/service-fairness limits remain documented.

11. **Reproducibility:** Start with failing public traces, then replay mirrors and restart variants. Re-run the [P1](../../formal/sync/README.md), [tree](../../formal/sync/tree/README.md), [Pending](../../formal/sync/tree/Pending.md), [recovery](../../formal/sync/recovery/README.md), [proof](../../formal/sync/proof/README.md), [integration](../../formal/sync/integration/README.md), [persistence](../../formal/sync/persistence/README.md) and [nested](../../formal/sync/nested/README.md) checks per their instructions. Require the specified positive witnesses and negative diagnostics, including proof SAT/UNSAT expectations with no unknowns. Record commands, versions, outcomes and limitations in the milestone handoff.

## Architect Review Sign-Off

**APPROVED FOR TDD** — Chief Architect review of the M1 test design against the engineering plan, formal references and research ledger. Approval covers the pure transition contract, including per-endpoint application, protected scopes, explicit verdict replacement and recovery evidence. It does not certify implementation results, the complete model rerun or M2 infrastructure.
