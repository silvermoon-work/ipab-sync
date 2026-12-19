import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  createInitialState,
  dir,
  file,
  planScan,
  serializeState,
  type PairConfig,
  type VerdictTicket,
} from "../../src/core/index.js";
import {
  commitEndpointWrite,
  DEFAULT_STATE_PATH,
  loadWholeState,
  publishWholeState,
  readEndpointSnapshot,
  uploadJsonFile,
  uploadTreeNode,
  writeEndpointInitialState,
} from "../../src/local/index.js";
import {
  WorkbenchCluster,
  type WorkbenchHandle,
} from "../helpers/workbench-fixture.js";

const PAIR: PairConfig = {
  L: { id: "peer-L", path: "/work" },
  R: { id: "peer-R", path: "/work" },
  planVersion: "m2-plan-v1",
};

describe("M2 Local — Whole-State CAS & DAG Closure Keep-Alive (C01–C10, G01–G08)", () => {
  const cluster = new WorkbenchCluster("state-cas");
  let wbC: WorkbenchHandle;
  let wbA: WorkbenchHandle;

  before(async () => {
    [wbC, wbA] = await Promise.all([
      cluster.startWorkbench("coord-C"),
      cluster.startWorkbench("peer-A"),
    ]);
  });

  after(async () => {
    await cluster.dispose();
  });

  it("C01 & C02: initializes /state with absent guard, rejects competing CAS, and forbids /state CID as expectedHead", async () => {
    const s0 = createInitialState({
      pair: PAIR,
      initialTree: dir({ a: file("v0") }),
    });

    const pub0 = await publishWholeState(wbC.client, null, s0, {
      statePath: "/state-c01",
    });
    assert.equal(pub0.ok, true);

    // Duplicate initialization must fail path CAS
    const dupInit = await publishWholeState(wbC.client, null, s0, {
      statePath: "/state-c01",
    });
    assert.equal(dupInit.ok, false);
    assert.equal(dupInit.conflictKind, "path");

    // Passing /state CID as expectedHead is explicitly rejected
    await assert.rejects(
      publishWholeState(wbC.client, pub0.stateCid, s0, {
        statePath: "/state-c01",
        expectedHead: pub0.stateCid,
      }),
      /expectedHead/,
    );

    // Competing updates from the same previous /state CID: exactly one wins
    const plan1 = planScan(s0, {
      L: dir({ a: file("v1-L") }),
      R: dir({ a: file("v0") }),
    });
    assert.equal(plan1.ok, true);

    const plan2 = planScan(s0, {
      L: dir({ a: file("v0") }),
      R: dir({ a: file("v1-R") }),
    });
    assert.equal(plan2.ok, true);

    const [r1, r2] = await Promise.all([
      publishWholeState(wbC.client, pub0.stateCid, plan1.state, {
        statePath: "/state-c01",
      }),
      publishWholeState(wbC.client, pub0.stateCid, plan2.state, {
        statePath: "/state-c01",
      }),
    ]);
    assert.equal(Number(r1.ok) + Number(r2.ok), 1, "Exactly one competing CAS must win");
  });

  it("C03: whole-HEAD expectedHead conflicts on sibling edit, while expectedHead:null preserves sibling", async () => {
    const s0 = createInitialState({
      pair: PAIR,
      initialTree: dir({ doc: file("hello") }),
    });
    const pub0 = await publishWholeState(wbC.client, null, s0, {
      statePath: "/state-c03",
    });
    assert.equal(pub0.ok, true);
    const oldHead = pub0.headCid;

    // Unrelated sibling write outside /state changes HEAD
    const sibCid = await uploadTreeNode(wbC.client, file("sibling-data"));
    assert.ok(sibCid);
    await wbC.client.content.commit({
      expectedHead: null,
      changes: [{ kind: "bind", path: "/unrelated-sibling", cid: sibCid, expect: { kind: "absent" } }],
    });

    const plan = planScan(s0, {
      L: dir({ doc: file("hello-2") }),
      R: dir({ doc: file("hello") }),
    });
    assert.equal(plan.ok, true);

    // Whole-HEAD CAS with stale oldHead fails with head conflict
    const headCas = await publishWholeState(wbC.client, pub0.stateCid, plan.state, {
      statePath: "/state-c03",
      expectedHead: oldHead,
    });
    assert.equal(headCas.ok, false);
    assert.equal(headCas.conflictKind, "head");

    // Path-level CAS with expectedHead:null succeeds AND preserves /unrelated-sibling
    const pathCas = await publishWholeState(wbC.client, pub0.stateCid, plan.state, {
      statePath: "/state-c03",
      expectedHead: null,
    });
    assert.equal(pathCas.ok, true);

    const sibCheck = await wbC.client.content.inspect({
      target: { root: pathCas.headCid, path: "/unrelated-sibling" },
    });
    assert.equal(sibCheck.cid, sibCid);
  });

  it("G01–G03 & C06: DAG closures (B/S/E/O/K + retained review ticket) survive unrelated HEAD churn & daemon restart", async () => {
    const s0 = createInitialState({
      pair: PAIR,
      initialTree: dir({ x: file("base") }),
    });
    const planned = planScan(s0, {
      L: dir({ x: file("L-val"), clean: file("from-L") }),
      R: dir({ x: file("R-val") }),
    });
    assert.equal(planned.ok, true);

    const ticket: VerdictTicket = {
      boundStateVersion: planned.state.version,
      boundGeneration: planned.state.generation,
      pair: PAIR,
      boundB: planned.state.B,
      boundS: planned.state.S,
      boundF: planned.state.F,
      boundResolutions: [],
      reviewedSnapshots: {
        L: dir({ x: file("L-val"), clean: file("from-L") }),
        R: dir({ x: file("R-val") }),
      },
      reviewedChoices: [{ path: "x", value: file("chosen"), replaces: [] }],
      choices: [{ path: "x", value: file("chosen"), replaces: [] }],
    };

    const pub = await publishWholeState(wbC.client, null, planned.state, {
      statePath: DEFAULT_STATE_PATH,
      retainedTickets: new Map([["t-keepalive", ticket]]),
    });
    assert.equal(pub.ok, true);

    // Read the linked state concurrently with unrelated HEAD switches.
    const duringChurn = loadWholeState(wbC.client);
    for (let i = 0; i < 10; i += 1) {
      const fCid = await uploadTreeNode(wbC.client, file(`churn-${i}`));
      assert.ok(fCid);
      await wbC.client.content.commit({
        expectedHead: null,
        changes: [{ kind: "bind", path: `/churn-${i}`, cid: fCid, expect: { kind: "any" } }],
      });
    }

    const concurrent = await duringChurn;
    assert.equal(concurrent.status, "ok");
    assert.equal(concurrent.snapshot.stateCid, pub.stateCid);

    // Full coordinator daemon restart
    await wbC.restart();

    // Reload whole state & verify every DAG closure + retained ticket is intact
    const reloaded = await loadWholeState(wbC.client, { statePath: DEFAULT_STATE_PATH });
    assert.equal(reloaded.status, "ok");
    assert.equal(reloaded.snapshot.stateCid, pub.stateCid);
    assert.equal(reloaded.snapshot.state.generation, 1);
    assert.deepEqual(reloaded.snapshot.state.F, ["x"]);
    assert.equal(reloaded.snapshot.retainedTickets.has("t-keepalive"), true);
    assert.deepEqual(
      reloaded.snapshot.retainedTickets.get("t-keepalive")?.reviewedChoices,
      ticket.reviewedChoices,
    );
    const replacement = await uploadTreeNode(wbC.client, file("wrong baseline"));
    assert.ok(replacement);
    await wbC.client.content.commit({
      expectedHead: null,
      changes: [{ kind: "bind", path: "/state/closures/round/K_R", cid: replacement, expect: { kind: "any" } }],
    });
    const substituted = await loadWholeState(wbC.client);
    assert.equal(substituted.status, "corrupt");
    assert.equal(substituted.code, "CLOSURE_MISSING");
  });

  it("C07 & G08 (Negative controls): rejects text-only /state without linked closures or missing K closure", async () => {
    const s0 = createInitialState({
      pair: PAIR,
      initialTree: dir({ k: file("v") }),
    });
    const planned = planScan(s0, {
      L: dir({ k: file("v2") }),
      R: dir({ k: file("v") }),
    });
    assert.equal(planned.ok, true);

    // Upload ONLY state.json and meta.json WITHOUT /closures/round/K_R!
    const stateJsonCid = await uploadTreeNode(wbC.client, file(serializeState(planned.state)));
    const metaCid = await uploadJsonFile(wbC.client, {
      formatVersion: "sync-state-v1",
      stateVersion: planned.state.version,
      generation: planned.state.generation,
      retainedClosureIds: planned.state.requiredClosures.map((c) => c.id),
      retainedTicketIds: [],
    });
    assert.ok(stateJsonCid);
    await wbC.client.content.commit({
      expectedHead: null,
      changes: [
        { kind: "bind", path: "/state-broken/state.json", cid: stateJsonCid, expect: { kind: "absent" } },
        { kind: "bind", path: "/state-broken/meta.json", cid: metaCid, expect: { kind: "absent" } },
      ],
    });

    const loaded = await loadWholeState(wbC.client, { statePath: "/state-broken" });
    assert.equal(loaded.status, "corrupt");
    assert.equal(loaded.code, "CLOSURE_MISSING");
  });

  it("C08 & C09: encodes absent /work via expect:absent & remove, and still advances /receipt on absent->absent no-op", async () => {
    const initReceipt = { kind: "init" as const, endpoint: "peer-A", token: "t0" };
    await writeEndpointInitialState(wbA.client, { kind: "absent" }, initReceipt);

    const snap0 = await readEndpointSnapshot(wbA.client, "L", "peer-A");
    assert.deepEqual(snap0.snapshot.content, { kind: "absent" });
    assert.deepEqual(snap0.snapshot.receipt, initReceipt);

    // Absent -> Absent no-op still advances receipt to ok(1)
    const noopCommit = await commitEndpointWrite(wbA.client, {
      kind: "write_endpoint",
      side: "L",
      generation: 1,
      endpoint: "peer-A",
      path: "/work",
      expectedContent: { kind: "absent" },
      expectedReceipt: initReceipt,
      newContent: { kind: "absent" },
      newReceipt: { kind: "ok", endpoint: "peer-A", generation: 1 },
    });
    assert.equal(noopCommit.applied, true);

    const snap1 = await readEndpointSnapshot(wbA.client, "L", "peer-A");
    assert.deepEqual(snap1.snapshot.content, { kind: "absent" });
    assert.deepEqual(snap1.snapshot.receipt, { kind: "ok", endpoint: "peer-A", generation: 1 });

    // Absent -> File -> Absent (remove)
    const toFile = await commitEndpointWrite(wbA.client, {
      kind: "write_endpoint",
      side: "L",
      generation: 2,
      endpoint: "peer-A",
      path: "/work",
      expectedContent: { kind: "absent" },
      expectedReceipt: { kind: "ok", endpoint: "peer-A", generation: 1 },
      newContent: file("created"),
      newReceipt: { kind: "ok", endpoint: "peer-A", generation: 2 },
    });
    assert.equal(toFile.applied, true);

    const toAbsent = await commitEndpointWrite(wbA.client, {
      kind: "write_endpoint",
      side: "L",
      generation: 3,
      endpoint: "peer-A",
      path: "/work",
      expectedContent: file("created"),
      expectedReceipt: { kind: "ok", endpoint: "peer-A", generation: 2 },
      newContent: { kind: "absent" },
      newReceipt: { kind: "ok", endpoint: "peer-A", generation: 3 },
    });
    assert.equal(toAbsent.applied, true);

    const snap3 = await readEndpointSnapshot(wbA.client, "L", "peer-A");
    assert.deepEqual(snap3.snapshot.content, { kind: "absent" });
    assert.deepEqual(snap3.snapshot.receipt, { kind: "ok", endpoint: "peer-A", generation: 3 });
  });
});
