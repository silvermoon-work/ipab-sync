# Engineering plan: two editable trees, one coordinator

The unit of commitment is **one endpoint**, not a pair. A coordinator can
read L, read R, validate a plan, then see L edited before R commits. R may
succeed. Preserve L's edit, settle both outcomes, then recompute. A second
read is not a distributed lock. Content equality permits ABA; it does not
identify the writer or prove delivery.

## Dependency and repository boundaries

Use TypeScript ESM, strict `tsc`, Node.js ≥ 22 and native `node:test`. Compile
tests to ESM for `node --test`; do not require a runtime TS loader, test
framework or service for the core.

```text
src/app/    → src/local/ → src/core/
                       ↘ @ipab/app-sdk/kernel → @ipab/kernel-client@0.1.0
```

- **M1 `src/core/`** accepts immutable values and events, returns new state,
  decisions and requested effects. No execution of effects. No Node imports,
  filesystem, network, Kernel, SDK, timers, ambient time, randomness or
  mutable global state, including via transitive imports. Supply snapshots,
  generations and outcomes explicitly. Compile in isolation with only ES
  library types; check the import graph as well as types.
- **M2 `src/local/`** performs reads, content transfer, persistence, CAS and
  retries. Translate results into core events; never implement a second merge
  policy. **`src/app/`** owns the session, configuration, conflict display and
  submission of decisions. It starts recovery before permitting fresh work.
- **`formal/sync/`** is the behavioral reference, never a runtime dependency.
  **`test/`** exercises public interfaces. Keep QA trace mappings in
  **`docs/test-plans/`**, decisions here in **`docs/architecture/`**, and
  reproducible results and limitations in **`docs/handoffs/`**.

## M1 — pure transition contract

### Plan from content, not history

`B[L]` and `B[R]` are logical endpoint baselines, `S` the common target and
`E[i]` the full synchronized root read at endpoint `i`. Start from an agreed
common value. `absent` is a value, not conflict, an empty directory or an
unreadable descendant of a missing or non-directory ancestor.

1. `merge(b,x,y)` returns `x` if `x=y`, `y` if `x=b`, `x` if `y=b`, otherwise
   conflict. Compute `merge(B[i],S,E[i])` for each side. Propagate either
   conflict; otherwise merge both results against `S`.
2. Descend only where all five inputs are directories and no outstanding
   whole-subtree verdict requires atomic treatment. Otherwise compare the
   subtree as a unit. A parent deletion or type change competing with child
   edits can therefore lift conflict to the parent.
3. Recompute conflict prefixes `F` on every scan. Freeze the two baselines
   and target under those prefixes; absorb uncontested siblings automatically.
   Never clear a conflict merely because the two endpoint trees now match.

Let `mix(F,a,b)` take `a` under frozen prefixes and `b` elsewhere. With
pre-scan `B0,S0` and accepted target `T`, compute for each side:

```text
B[i] = mix(F, B0[i], E[i])    S    = mix(F, S0, T)
O[i] = mix(F, E[i], S)        K[i] = mix(F, B[i], S)
```

Compare **E**, write physical **O**, install logical **K** only on confirmed
success. Cancellation retains post-scan `B[i]`. At a frozen path `O` retains
`E` while `K` retains the prior baseline. Never install `O` or a later live read
as the baseline.

### Separate work in flight from unresolved obligations

- `Pending.round` fixes the generation, endpoint identities and paths, old
  receipts, both `E/O/K` triples, plan version and unsettled sides. Only an
  active round blocks a new scan or verdict. Settle each side once, in either
  order; keep the round until both are terminal. Ignore stale replies.
- `Pending.resolutions` records scopes of whole decisions not yet observed.
  Project each target from **the same persisted version of `S`**. This set
  and `F` each contain no ancestor/descendant pair internally, but may overlap
  each other. Omit `Pending` only when both components are empty. Never reuse
  generations or expire obligations by age.
- Release a scope only on explicit planning observation of its full target
  on either side, confirmed original output containing it, or a valid verdict
  explicitly replacing it. A sibling write, failed CAS, recovery read,
  promotion of conflict or missing ancestor is insufficient. Observation
  permits replacement; it is not a delivery receipt. `held` is a model
  observer, not a production decision input.
- Ask a human or Agent only for a current conflict. Bind the ticket to the
  round/version, `B/S/F`, obligations, both complete roots, scope, proposed
  value and exact replaced scopes. Re-read both sides and recompute before
  acceptance. Reject stale or incomplete tickets, including child decisions
  inside an outstanding parent scope. Rescan and request a new verdict only
  if still needed. Accept a parent replacement and its obligations together.

## M2 — persistent same-host Sync App

Use the [Kernel ABI](https://github.com/silvermoon-work/ipab-kernel/blob/main/spec/kernel-abi-1.0.md)
without changing it. Run L and R with isolated `state-dir` values and use a
third, separate coordinator workbench. Synchronize only `/work`; protect each
endpoint's sibling `/receipt` and the coordinator's `/state` from user edits.
One coordinator owns the pair, with at most one unsettled operation per side.

1. **Persist before sending.** Under ABI §§4.4–4.5, CAS the previous `/state`
   CID to one new directory containing `B/S/F`, generation high-water mark,
   both Pending components and all recovery material. Link actual DAG closures
   for baselines, targets, frozen inputs, retained tickets and both intents
   including old receipts and `E/O/K`. CID strings, staging and old HEAD
   grace periods do not retain blocks. Keep inputs until no obligation needs
   them. Omit derived trees only with verified byte-identical reconstruction
   from protected immutable inputs and a pinned construction version.
2. **Commit independently.** With `expectedHead:null`, compare the full
   endpoint `E` and old receipt together, replacing them with `O` and
   `ok(n)` in one root change, even for unchanged content. Endpoint commit
   and coordinator settlement are separate transactions.
3. **Recover unknown results.** Timeouts and crashes are not failures.
   Read content and receipt from one endpoint snapshot. Old receipt plus
   matching `E` permits retry of the identical write. Only old receipt plus
   mismatching `E` permits a receipt-only CAS from old to `stop(n)`. The
   original write can still win. Read back the terminal receipt, then CAS
   coordinator state once to apply `K` or retain `B`, update obligations
   and clear that side's pending bit. Restart from published state, not
   volatile preparations. Freeze on missing, corrupt or untrusted evidence.
4. **Treat rollback separately.** Before restoring anything, stop writers
   and restart jobs, isolate old channels on all three workbenches and drain
   or discard accepted, in-flight and replayable requests. Restore only in
   isolation against an independently trusted settled checkpoint. Verify
   closures and state, establish fresh receipts and read back before opening
   new channels to one coordinator. Without evidence, remain frozen for the
   owner. This does not detect arbitrary rollback.

Package an ABI §5 persistent App, not a daemon modification. Bundle runtime
dependencies into a self-contained `.mjs` entry. Provide `.bundle.yaml`
with `title`, `description`, `entry`, `type`, `preview` and valid in-package
files. `@ipab/kernel@0.1.0` is a dev/CI fixture only, never an App dependency.
For **ISS-001**, build Bundle CARs strictly to ABI §4.1: 262144-byte raw
chunks, 174-way UnixFS File grouping with a File root even for tiny files,
canonical DAG-PB links and sizes, UTF-8 byte-sorted directories and prescribed
HAMT transition. Verify root CID and closure by Kernel import and readback;
run the installed Bundle without source-tree modules or online installation.

## Test-first sequence and exit gates

Start each change with a failing public-interface trace. Implement the
smallest transition, replay its mirrored and restart variants, then refactor.
Map **every formal counterexample** to a named black-box regression with
inputs, expected safe result and model reference. For disproved guarantees,
assert the permitted outcome, not the stronger claim. Use explicit event
schedules in M1; repeat physical failures against real fixtures in M2.

| Reference under `formal/sync/` | Required regression behavior |
| --- | --- |
| [P1](../../formal/sync/README.md), [proof](../../formal/sync/proof/README.md) | After A/B conflict, C verdict, D/D edits and two misses, repeated scans preserve C; include symmetry and unattended waiting. |
| [Tree](../../formal/sync/tree/README.md), [Pending](../../formal/sync/tree/Pending.md), [nested](../../formal/sync/nested/README.md) | Distinguish whole-tree and child deletions; freeze one sibling while advancing another; retain and replace nested scopes across restarts. |
| [Recovery](../../formal/sync/recovery/README.md), [integration](../../formal/sync/integration/README.md) | Exercise ABA, late copies, guarded cancellation, stale tickets and partial commits. After a dropped success and later edits install original K. |
| [Persistence](../../formal/sync/persistence/README.md) | Crash around each publication, expire temporary protection, retain required closures and isolate old requests before rollback. |

**M1 exits** when isolated strict compilation, dependency checks and the
native test suite pass; the trace mapping has no missing counterexamples;
equivalent inputs replay deterministically; and the linked model checks
reproduce both positive witnesses and expected negative controls. Record
commands, tool versions and results. The single-path proof checks hand-written
verification conditions; bounded tree and recovery searches do not prove
the implementation or guarantee progress under continuous edits.

**M2 exits** when M1 remains green, the packaged App passes import and session
smoke tests, and a repeatable three-workbench run demonstrates independent
edits, one-sided commit, dropped response, restart, late request fencing,
GC survival and controlled rollback. Assert endpoint contents, receipts,
logical baselines and outstanding scopes after each fault. After edits stop
and service resumes, demonstrate convergence with valid decisions or stable
waiting for a real conflict. Publish the fixture setup, traces and limits
in the handoff.

**Excluded from both milestones (topics 2–5):** Scoped Gateway, public
internet operation, OS auto-start and credentials.
