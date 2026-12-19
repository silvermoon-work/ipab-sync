import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  dir,
  file,
  type ControlledRestoreEvidence,
  type Receipt,
} from "../../src/core/index.js";
import {
  commitEndpointStop,
  commitEndpointWrite,
  LocalSyncCoordinator,
  publishWholeState,
  readEndpointSnapshot,
  uploadTreeNode,
  writeUserWorkTree,
} from "../../src/local/index.js";
import {
  WorkbenchCluster,
  type WorkbenchHandle,
} from "../helpers/workbench-fixture.js";

describe("M2 Local — Dual-Endpoint Receipts, Fault Injection & Rollback Isolation (R01–R15, B01–B06)", () => {
  const cluster = new WorkbenchCluster("recovery");
  let wbA: WorkbenchHandle;
  let wbB: WorkbenchHandle;
  let wbC: WorkbenchHandle;

  before(async () => {
    [wbA, wbB, wbC] = await Promise.all([
      cluster.startWorkbench("peer-A"),
      cluster.startWorkbench("peer-B"),
      cluster.startWorkbench("coord-C"),
    ]);
  });

  after(async () => {
    await cluster.dispose();
  });

  function makeCoordinator(
    statePath: string,
    workPath: string,
    receiptPath: string,
    faultHooks?: ConstructorParameters<typeof LocalSyncCoordinator>[0]["faultHooks"],
  ): LocalSyncCoordinator {
    return new LocalSyncCoordinator({
      coordinatorClient: wbC.client,
      statePath,
      L: { id: "peer-A", client: wbA.client, workPath, receiptPath },
      R: { id: "peer-B", client: wbB.client, workPath, receiptPath },
      faultHooks,
    });
  }

  it("T03: reinitialization and swapped physical peers cannot replace user edits", async () => {
    const statePath = "/s-t03", workPath = "/work-t03", receiptPath = "/receipt-t03";
    const coord = makeCoordinator(statePath, workPath, receiptPath);
    await coord.initialize(file("initial"));
    await writeUserWorkTree(wbA.client, file("edited"), workPath);
    await assert.rejects(coord.initialize(file("replacement")), /already exists/);
    const swapped = new LocalSyncCoordinator({
      coordinatorClient: wbC.client, statePath,
      L: { id: "peer-A", client: wbB.client, workPath, receiptPath },
      R: { id: "peer-B", client: wbA.client, workPath, receiptPath },
    });
    await assert.rejects(swapped.recover(), /topology mismatch/);
    const after = await readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath, receiptPath });
    assert.deepEqual(after.snapshot.content, file("edited"));
  });

  it("R01 & R07: bidirectional clean sync in reverse settlement order while preserving unrelated outside siblings", async () => {
    const coord = makeCoordinator("/s-r01", "/work-r01", "/receipt-r01", {
      sideOrder: ["R", "L"],
    });
    await coord.initialize(dir({ shared: file("v0") }));

    // Outside sibling on peer A must survive untouched
    const sibCid = await uploadTreeNode(wbA.client, file("outside-sibling"));
    assert.ok(sibCid);
    await wbA.client.content.commit({
      expectedHead: null,
      changes: [{ kind: "bind", path: "/outside-r01", cid: sibCid, expect: { kind: "absent" } }],
    });

    await writeUserWorkTree(wbA.client, dir({ shared: file("v0"), fromA: file("A1") }), "/work-r01");
    await writeUserWorkTree(wbB.client, dir({ shared: file("v0"), fromB: file("B1") }), "/work-r01");

    const res = await coord.scan();
    assert.equal(res.ok, true);
    assert.equal(res.conflicts.length, 0);
    assert.equal(res.state?.pending, undefined);

    const expected = dir({ shared: file("v0"), fromA: file("A1"), fromB: file("B1") });
    const [snapA, snapB] = await Promise.all([
      readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath: "/work-r01", receiptPath: "/receipt-r01" }),
      readEndpointSnapshot(wbB.client, "R", "peer-B", { workPath: "/work-r01", receiptPath: "/receipt-r01" }),
    ]);
    assert.deepEqual(snapA.snapshot.content, expected);
    assert.deepEqual(snapB.snapshot.content, expected);
    assert.deepEqual(snapA.snapshot.receipt, { kind: "ok", endpoint: "peer-A", generation: 1 });
    assert.deepEqual(snapB.snapshot.receipt, { kind: "ok", endpoint: "peer-B", generation: 1 });

    // Outside sibling preserved
    const sibInspect = await wbA.client.content.inspect({
      target: { root: null, path: "/outside-r01" },
    });
    assert.equal(sibInspect.cid, sibCid);
  });

  it("R02: partial commit (A commits ok, B conflicts after concurrent edit -> stop) preserves both and converges on next scan", async () => {
    let editedB = false;
    const coord = makeCoordinator("/s-r02", "/work-r02", "/receipt-r02", {
      sideOrder: ["L", "R"],
      async onBeforeEndpointWrite(side): Promise<"proceed" | "drop_request"> {
        if (side === "R" && !editedB) {
          editedB = true;
          // Concurrent user edit on B right before B's guarded write arrives!
          await writeUserWorkTree(
            wbB.client,
            dir({ a: file("v0"), bConcurrent: file("B-live-edit") }),
            "/work-r02",
          );
        }
        return "proceed";
      },
    });
    await coord.initialize(dir({ a: file("v0") }));
    await writeUserWorkTree(wbA.client, dir({ a: file("A-edit") }), "/work-r02");

    // Round 1: A commits ok(1), B conflicts -> guarded stop(1) preserving B's concurrent edit!
    const r1 = await coord.scan();
    assert.equal(r1.ok, true);
    assert.equal(r1.state?.pending, undefined);
    assert.deepEqual(r1.state?.receipts.L, { kind: "ok", endpoint: "peer-A", generation: 1 });
    assert.deepEqual(r1.state?.receipts.R, { kind: "stop", endpoint: "peer-B", generation: 1 });

    const snapB1 = await readEndpointSnapshot(wbB.client, "R", "peer-B", {
      workPath: "/work-r02",
      receiptPath: "/receipt-r02",
    });
    assert.deepEqual(
      snapB1.snapshot.content,
      dir({ a: file("v0"), bConcurrent: file("B-live-edit") }),
    );

    // Round 2: Recompute and converge both endpoints with zero data loss!
    const r2 = await coord.scan();
    assert.equal(r2.ok, true);
    const expected = dir({ a: file("A-edit"), bConcurrent: file("B-live-edit") });
    const [snapA2, snapB2] = await Promise.all([
      readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath: "/work-r02", receiptPath: "/receipt-r02" }),
      readEndpointSnapshot(wbB.client, "R", "peer-B", { workPath: "/work-r02", receiptPath: "/receipt-r02" }),
    ]);
    assert.deepEqual(snapA2.snapshot.content, expected);
    assert.deepEqual(snapB2.snapshot.content, expected);
  });

  it("R03 & R09: dropped response after remote commit + later edit + coordinator restart reconciles idempotently and installs original K", async () => {
    const coordCrash = makeCoordinator("/s-r03", "/work-r03", "/receipt-r03", {
      sideOrder: ["L", "R"],
      onAfterEndpointCommit(side) {
        if (side === "L") {
          throw new Error("SIMULATED_DROPPED_RESPONSE_AND_COORDINATOR_CRASH");
        }
      },
    });
    await coordCrash.initialize(dir({ x: file("v0"), y: file("v0") }));
    // Create a conflict on x AND a clean edit on y from L
    await writeUserWorkTree(wbA.client, dir({ x: file("L-conflict"), y: file("L-clean") }), "/work-r03");
    await writeUserWorkTree(wbB.client, dir({ x: file("R-conflict"), y: file("v0") }), "/work-r03");

    await assert.rejects(coordCrash.scan(), /SIMULATED_DROPPED_RESPONSE/);

    // Verify L already committed ok(1) physically, while coordinator /state still has Pending.round!
    const midStatus = await coordCrash.status();
    assert.deepEqual(midStatus.pendingUnsettled, ["L", "R"]);

    // Now user edits L offline BEFORE coordinator restarts!
    await writeUserWorkTree(
      wbA.client,
      dir({ x: file("L-conflict"), y: file("L-clean"), later: file("offline-edit") }),
      "/work-r03",
    );

    // Restart coordinator workbench & create fresh coordinator instance (no in-memory state!)
    await wbC.restart();
    const coordRecovered = makeCoordinator("/s-r03", "/work-r03", "/receipt-r03");

    const rec = await coordRecovered.recover();
    assert.equal(rec.ok, true);
    assert.equal(rec.state?.pending, undefined);
    assert.deepEqual(rec.state?.receipts.L, { kind: "ok", endpoint: "peer-A", generation: 1 });
    assert.deepEqual(rec.state?.receipts.R, { kind: "ok", endpoint: "peer-B", generation: 1 });
    // Crucial: B.L installed original K (x stays frozen at "v0", y is "L-clean", NOT "later"!)
    assert.deepEqual(rec.state?.B.L, dir({ x: file("v0"), y: file("L-clean") }));

    // Next scan absorbs L's later offline edit cleanly to R while x remains frozen!
    const nextScan = await coordRecovered.scan();
    assert.equal(nextScan.ok, true);
    assert.deepEqual(nextScan.conflicts, ["x"]);
    const snapB = await readEndpointSnapshot(wbB.client, "R", "peer-B", {
      workPath: "/work-r03",
      receiptPath: "/receipt-r03",
    });
    assert.deepEqual(
      snapB.snapshot.content,
      dir({ x: file("R-conflict"), y: file("L-clean"), later: file("offline-edit") }),
    );
  });

  it("R04 & R06: dropped request retries identical guarded write; ABA E->X->E legitimately succeeds with receipt", async () => {
    let dropOnce = true;
    const coord = makeCoordinator("/s-r04", "/work-r04", "/receipt-r04", {
      onBeforeEndpointWrite(side) {
        if (side === "L" && dropOnce) {
          dropOnce = false;
          return "drop_request";
        }
        return "proceed";
      },
    });
    await coord.initialize(dir({ a: file("v0") }));
    await writeUserWorkTree(wbB.client, dir({ a: file("v1") }), "/work-r04");

    // Round 1 drops request to L -> L remains pending, R settles
    const r1 = await coord.scan();
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.state?.pending?.round?.unsettled, ["L"]);

    // ABA on L: v0 -> temp -> v0 while receipt is still init
    await writeUserWorkTree(wbA.client, dir({ a: file("temp") }), "/work-r04");
    await writeUserWorkTree(wbA.client, dir({ a: file("v0") }), "/work-r04");

    // Recovery sees old receipt + matching E -> retries identical guarded write -> ok(1)!
    const rec = await coord.recover();
    assert.equal(rec.ok, true);
    assert.equal(rec.state?.pending, undefined);
    assert.deepEqual(rec.state?.receipts.L, { kind: "ok", endpoint: "peer-A", generation: 1 });
  });

  it("R11 & R15: retained review ticket accepts valid verdict, rejects tampered choices, and converges", async () => {
    const coord = makeCoordinator("/s-r11", "/work-r11", "/receipt-r11");
    await coord.initialize(dir({ item: file("v0") }));
    await writeUserWorkTree(wbA.client, dir({ item: file("A") }), "/work-r11");
    await writeUserWorkTree(wbB.client, dir({ item: file("B") }), "/work-r11");

    const s1 = await coord.scan();
    assert.equal(s1.ok, true);
    assert.deepEqual(s1.conflicts, ["item"]);

    const reviewed = [{ path: "item", value: file("RESOLVED"), replaces: [] }];
    const { ticketId } = await coord.createReviewTicket(reviewed);

    // R15: Tampering with submitted choices relative to independently retained reviewedChoices MUST reject!
    const tampered = await coord.submitVerdict(ticketId, [
      { path: "item", value: file("TAMPERED"), replaces: [] },
    ]);
    assert.equal(tampered.verdictAccepted, false);

    // Submitting exact reviewed choices succeeds and converges both endpoints!
    const accepted = await coord.submitVerdict(ticketId, reviewed);
    assert.equal(accepted.verdictAccepted, true);
    assert.equal(accepted.ok, true);
    assert.deepEqual(accepted.conflicts, []);

    const [snapA, snapB] = await Promise.all([
      readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath: "/work-r11", receiptPath: "/receipt-r11" }),
      readEndpointSnapshot(wbB.client, "R", "peer-B", { workPath: "/work-r11", receiptPath: "/receipt-r11" }),
    ]);
    assert.deepEqual(snapA.snapshot.content, dir({ item: file("RESOLVED") }));
    assert.deepEqual(snapB.snapshot.content, dir({ item: file("RESOLVED") }));
  });

  it("R14: tampered/removed protected /receipt freezes state instead of guessing", async () => {
    let dropL = true;
    const coord = makeCoordinator("/s-r14", "/work-r14", "/receipt-r14", {
      onBeforeEndpointWrite(side) {
        if (side === "L" && dropL) {
          dropL = false;
          return "drop_request";
        }
        return "proceed";
      },
    });
    await coord.initialize(dir({ f: file("v0") }));
    await writeUserWorkTree(wbB.client, dir({ f: file("v1") }), "/work-r14");
    await coord.scan();

    // Tamper by deleting protected /receipt on L
    await wbA.client.content.commit({
      expectedHead: null,
      changes: [{ kind: "remove", path: "/receipt-r14", expect: { kind: "any" } }],
    });

    const rec = await coord.recover();
    assert.equal(rec.ok, false);
    assert.equal(rec.errorCode, "STATE_FROZEN");
    assert.equal(rec.state?.frozenReason, "UNTRUSTED_RECEIPT");
  });

  it("B01–B05: enforces mandatory isolate-in-flight-requests-before-rollback and fences stale write/stop/state-CAS", async () => {
    let unblock!: () => void;
    let queued!: () => void;
    const held = new Promise<void>(resolve => { unblock = resolve; });
    const pending = new Promise<void>(resolve => { queued = resolve; });
    const coord = makeCoordinator("/s-b01", "/work-b01", "/receipt-b01", {
      async onBeforeEndpointWrite(side, effect) {
        if (side === "L" && effect.generation === 2) {
          queued();
          await held;
        }
        return "proceed" as const;
      },
    });
    const init = await coord.initialize(dir({ doc: file("checkpoint-v0") }));
    const trustedCheckpoint = init.state;

    // Advance state to generation 1
    await writeUserWorkTree(wbA.client, dir({ doc: file("v1") }), "/work-b01");
    const r1 = await coord.scan();
    assert.equal(r1.ok, true);
    assert.equal(r1.state?.generation, 1);

    // Capture a stale pre-rollback channel epoch & stale receipt
    const staleEpoch = coord.channelEpoch;
    const staleReceipt = r1.state!.receipts.L;
    const { cid: channelCid } = await wbC.client.content.inspect({
      target: { root: (await wbC.client.kernel.inspect()).headCid, path: "/s-b01.sync-channel" },
    });

    const freshReceipts: { readonly L: Receipt; readonly R: Receipt } = {
      L: { kind: "init", endpoint: "peer-A", token: "rollback-fresh-1" },
      R: { kind: "init", endpoint: "peer-B", token: "rollback-fresh-1" },
    };

    const validEvidence: ControlledRestoreEvidence = {
      writersStopped: true,
      restartJobsStopped: true,
      isolatedBeforeRollback: true,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
      trustedCheckpoint,
      retainedClosureIds: trustedCheckpoint.requiredClosures.map((c) => c.id),
      freshReceipts,
      readbackVerified: { L: true, R: true },
      isolationPreservedAcrossRestart: true,
    };

    // B02 NEGATIVE CONTROL: attempting restore BEFORE isolateForRollback() MUST fail!
    const preIsolate = await coord.controlledRestore(validEvidence);
    assert.equal(preIsolate.ok, false);
    assert.equal(preIsolate.code, "RECOVERY_UNTRUSTED");

    // Step 1: Isolate channels and drain queues BEFORE rollback!
    const scan = coord.scan();
    await pending;
    const queuedScan = coord.scan();
    const draining = coord.isolateForRollback();
    assert.equal((await coord.controlledRestore(validEvidence)).ok, false);
    await assert.rejects(coord.reopenAfterRestore(), /verified/);
    unblock();
    await Promise.all([assert.rejects(scan, /fenced/), assert.rejects(queuedScan, /isolated/)]);
    const iso = await draining;
    assert.equal(coord.isIsolated, true);
    assert.equal(coord.isChannelEpochActive(staleEpoch), false);
    assert.deepEqual(iso.queuesDrainedBeforeRollback, {
      writes: true,
      cancels: true,
      statePubs: true,
    });

    // Operations rejected while isolated
    await assert.rejects(coord.scan(), /isolated/i);
    const restarted = makeCoordinator("/s-b01", "/work-b01", "/receipt-b01");
    assert.equal((await restarted.status()).isolated, true);
    await assert.rejects(restarted.recover(), /isolated/);
    const beforeRestore = await coord.status();
    // Even matching state and receipt guards cannot let a pre-fence request through.
    const staleCas = await publishWholeState(wbC.client, beforeRestore.stateCid, trustedCheckpoint, { statePath: "/s-b01", channelCid });
    assert.equal(staleCas.ok, false);
    const delayedStop = await commitEndpointStop(wbA.client, {
      kind: "stop_endpoint", side: "L", generation: 2, endpoint: "peer-A",
      path: "/work-b01", expectedReceipt: staleReceipt,
      newReceipt: { kind: "stop", endpoint: "peer-A", generation: 2 },
    }, { workPath: "/work-b01", receiptPath: "/receipt-b01", channelCid });
    assert.equal(delayedStop.applied, false);
    const delayedWrite = await commitEndpointWrite(wbA.client, {
      kind: "write_endpoint", side: "L", generation: 2, endpoint: "peer-A",
      path: "/work-b01", expectedReceipt: staleReceipt, expectedContent: dir({ doc: file("v1") }),
      newContent: file("stale"), newReceipt: { kind: "ok", endpoint: "peer-A", generation: 2 },
    }, { workPath: "/work-b01", receiptPath: "/receipt-b01", channelCid });
    assert.equal(delayedWrite.applied, false);

    // B02 NEGATIVE CONTROL: incomplete queue drain evidence MUST be rejected even while isolated!
    const queuedEvidence: ControlledRestoreEvidence = {
      ...validEvidence,
      queuesDrainedBeforeRollback: { writes: false, cancels: true, statePubs: true },
    };
    const badDrain = await coord.controlledRestore(queuedEvidence);
    assert.equal(badDrain.ok, false);
    await assert.rejects(coord.reopenAfterRestore(), /verified/);

    // Step 2: Execute verified controlled restore while isolated!
    const restored = await coord.controlledRestore(validEvidence);
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.state.B.L, dir({ doc: file("checkpoint-v0") }));
    assert.deepEqual(restored.state.receipts, freshReceipts);

    // B03: Delayed stale write AND delayed stale guarded stop from pre-rollback epoch cannot apply!
    assert.equal(coord.isChannelEpochActive(staleEpoch), false);
    const staleWrite = await commitEndpointWrite(
      wbA.client,
      {
        kind: "write_endpoint",
        side: "L",
        generation: 2,
        endpoint: "peer-A",
        path: "/work-b01",
        expectedContent: dir({ doc: file("checkpoint-v0") }),
        expectedReceipt: staleReceipt, // stale receipt no longer matches fresh receipt!
        newContent: dir({ doc: file("stale-write-corrupt") }),
        newReceipt: { kind: "ok", endpoint: "peer-A", generation: 2 },
      },
      { workPath: "/work-b01", receiptPath: "/receipt-b01" },
    );
    assert.equal(staleWrite.applied, false);

    const staleStop = await commitEndpointStop(
      wbA.client,
      {
        kind: "stop_endpoint",
        side: "L",
        generation: 2,
        endpoint: "peer-A",
        path: "/work-b01",
        expectedReceipt: staleReceipt,
        newReceipt: { kind: "stop", endpoint: "peer-A", generation: 2 },
      },
      { workPath: "/work-b01", receiptPath: "/receipt-b01" },
    );
    assert.equal(staleStop.applied, false);

    // Step 3: Reopen fresh channels and verify normal sync resumes cleanly!
    await coord.reopenAfterRestore();
    const lateCas = await publishWholeState(wbC.client, restored.stateCid, trustedCheckpoint, { statePath: "/s-b01", channelCid });
    assert.equal(lateCas.ok, false);
    await writeUserWorkTree(wbB.client, dir({ doc: file("post-rollback-edit") }), "/work-b01");
    const postScan = await coord.scan();
    assert.equal(postScan.ok, true);
    const snapA = await readEndpointSnapshot(wbA.client, "L", "peer-A", {
      workPath: "/work-b01",
      receiptPath: "/receipt-b01",
    });
    assert.deepEqual(snapA.snapshot.content, dir({ doc: file("post-rollback-edit") }));
  });
});
