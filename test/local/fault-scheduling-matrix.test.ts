import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { KernelClient } from "@ipab/kernel-client";
import {
  dir,
  file,
  inspectEndpointRecovery,
  planScan,
  readPath,
  settleEndpoint,
  type EndpointOutcome,
  type Side,
  type WriteEndpointEffect,
} from "../../src/core/index.js";
import {
  commitEndpointStop,
  commitEndpointWrite,
  encodeTreeNodeToDag,
  loadWholeState,
  LocalSyncCoordinator,
  publishWholeState,
  readEndpointSnapshot,
  writeUserWorkTree,
} from "../../src/local/index.js";
import { readChannel, rotateChannel } from "../../src/local/channel.js";
import {
  WorkbenchCluster,
  type WorkbenchHandle,
} from "../helpers/workbench-fixture.js";

describe("M2 Group B — Concurrent Fault Scheduling Matrix (M2-FS-B01 to M2-FS-B10)", () => {
  const cluster = new WorkbenchCluster("fault-matrix");
  let wbA: WorkbenchHandle;
  let wbB: WorkbenchHandle;
  let wbC: WorkbenchHandle;

  before(async () => {
    wbA = await cluster.startWorkbench("peer-A");
    wbB = await cluster.startWorkbench("peer-B");
    wbC = await cluster.startWorkbench("coord-C");
  });

  after(async () => {
    await cluster.dispose();
  });

  function makeCoordinator(
    prefix: string,
    faultHooks?: ConstructorParameters<typeof LocalSyncCoordinator>[0]["faultHooks"],
  ): {
    coord: LocalSyncCoordinator;
    statePath: string;
    workPath: string;
    receiptPath: string;
  } {
    const statePath = `/s-${prefix}`;
    const workPath = `/work-${prefix}`;
    const receiptPath = `/receipt-${prefix}`;
    const coord = new LocalSyncCoordinator({
      coordinatorClient: wbC.client,
      statePath,
      L: { id: "peer-A", client: wbA.client, workPath, receiptPath },
      R: { id: "peer-B", client: wbB.client, workPath, receiptPath },
      faultHooks,
    });
    return { coord, statePath, workPath, receiptPath };
  }

  function peerHandle(side: Side): { wb: WorkbenchHandle; id: string } {
    return side === "L" ? { wb: wbA, id: "peer-A" } : { wb: wbB, id: "peer-B" };
  }

  async function currentChannelCid(statePath: string) {
    const ch = await readChannel(wbC.client, `${statePath}.sync-channel`);
    return ch?.cid ?? null;
  }

  function buildWriteEffectFromState(
    state: NonNullable<Awaited<ReturnType<LocalSyncCoordinator["status"]>>["state"]>,
    side: Side,
  ): WriteEndpointEffect {
    const round = state.pending?.round;
    assert.ok(round, "Expected active Pending.round");
    const intent = round.intents[side];
    return {
      kind: "write_endpoint",
      side,
      generation: round.generation,
      endpoint: intent.endpoint,
      path: intent.path,
      expectedContent: intent.expectedInput,
      expectedReceipt: intent.oldReceipt,
      newContent: intent.output,
      newReceipt: {
        kind: "ok",
        endpoint: intent.endpoint,
        generation: round.generation,
      },
    };
  }

  it("M2-FS-B01: same-generation receipt CAS race consumes old receipt at most once and installs K once (both sides)", async () => {
    for (const racingSide of ["L", "R"] as const) {
      const prefix = `b01-${racingSide.toLowerCase()}`;
      const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
        onAfterPublishPlan() {
          throw new Error("PAUSE_AFTER_PUBLISH");
        },
      });

      await coord.initialize(dir({ frozen: file("v0"), sib: file("s0") }));
      // Conflict on frozen so K != O, plus clean edit on sib
      await writeUserWorkTree(
        wbA.client,
        dir({ frozen: file("L-f"), sib: file("s1") }),
        workPath,
      );
      await writeUserWorkTree(
        wbB.client,
        dir({ frozen: file("R-f"), sib: file("s0") }),
        workPath,
      );

      await assert.rejects(coord.scan(), /PAUSE_AFTER_PUBLISH/);

      const published = await coord.status();
      assert.ok(published.state);
      assert.deepEqual(published.pendingUnsettled, ["L", "R"]);

      const effect = buildWriteEffectFromState(published.state, racingSide);
      const { wb, id } = peerHandle(racingSide);
      const channelCid = await currentChannelCid(statePath);
      const paths = { workPath, receiptPath, channelCid };

      // Interleave/race two identical copies of the same-generation write against the real Kernel
      const [res1, res2] = await Promise.all([
        commitEndpointWrite(wb.client, effect, paths),
        commitEndpointWrite(wb.client, effect, paths),
      ]);
      const appliedCount = [res1, res2].filter((r) => r.applied).length;
      const rejectedCount = [res1, res2].filter((r) => !r.applied).length;
      assert.equal(appliedCount, 1, "Exactly one copy must consume the old receipt");
      assert.equal(rejectedCount, 1, "Competing duplicate copy must fail CAS");

      // Simulate dropped response + newer user edit on racingSide
      const newerContent = dir({
        frozen: file(racingSide === "L" ? "L-f" : "R-f"),
        sib: file("s1"),
        newer: file("post-ok-user-edit"),
      });
      await writeUserWorkTree(wb.client, newerContent, workPath);

      // Replaying stale duplicate MUST fail and MUST NOT overwrite newer user edit
      const replayBeforeSettle = await commitEndpointWrite(wb.client, effect, paths);
      assert.equal(replayBeforeSettle.applied, false);
      const snapMid = await readEndpointSnapshot(wb.client, racingSide, id, paths);
      assert.deepEqual(snapMid.snapshot.content, newerContent);
      assert.deepEqual(snapMid.snapshot.receipt, {
        kind: "ok",
        endpoint: id,
        generation: 1,
      });

      // Restart coordinator C and recover from durable /state
      await wbC.restart();
      const fresh = makeCoordinator(prefix).coord;
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending, undefined);
      assert.deepEqual(rec.state?.receipts[racingSide], {
        kind: "ok",
        endpoint: id,
        generation: 1,
      });
      // Installed original K (frozen stays "v0", sib is "s1", NO "newer")
      assert.deepEqual(
        rec.state?.B[racingSide],
        dir({ frozen: file("v0"), sib: file("s1") }),
      );

      // Replaying duplicate after full settlement changes neither endpoint nor /state
      const stateCidBeforeReplay = rec.stateCid;
      const replayAfterSettle = await commitEndpointWrite(wb.client, effect, paths);
      assert.equal(replayAfterSettle.applied, false);
      const snapAfter = await readEndpointSnapshot(wb.client, racingSide, id, paths);
      assert.deepEqual(snapAfter.snapshot.content, newerContent);
      const statusAfter = await fresh.status();
      assert.equal(statusAfter.stateCid, stateCidBeforeReplay);
    }
  });

  it("M2-FS-B02: winning guarded stop(n) blocks delayed original write and preserves user edit (L/R mirror)", async () => {
    for (const stopSide of ["L", "R"] as const) {
      const okSide: Side = stopSide === "L" ? "R" : "L";
      const prefix = `b02-${stopSide.toLowerCase()}`;
      const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
        onAfterPublishPlan() {
          throw new Error("PAUSE_AFTER_PUBLISH");
        },
      });

      await coord.initialize(dir({ x: file("v0"), sib: file("s0") }));
      await writeUserWorkTree(
        peerHandle(okSide).wb.client,
        dir({ x: file("from-ok-side"), sib: file("s0") }),
        workPath,
      );

      await assert.rejects(coord.scan(), /PAUSE_AFTER_PUBLISH/);
      const published = await coord.status();
      assert.ok(published.state);
      const channelCid = await currentChannelCid(statePath);
      const paths = { workPath, receiptPath, channelCid };

      const delayedWriteStopSide = buildWriteEffectFromState(published.state, stopSide);
      const writeOkSide = buildWriteEffectFromState(published.state, okSide);

      // Other side legitimately succeeds first
      const okCommit = await commitEndpointWrite(
        peerHandle(okSide).wb.client,
        writeOkSide,
        paths,
      );
      assert.equal(okCommit.applied, true);

      // User concurrently edits stopSide -> mismatches E
      const userEdit = dir({ x: file("v0"), sib: file("user-live-edit") });
      await writeUserWorkTree(peerHandle(stopSide).wb.client, userEdit, workPath);

      // Same-snapshot read authorizes guarded stop(1)
      const snapMismatch = await readEndpointSnapshot(
        peerHandle(stopSide).wb.client,
        stopSide,
        peerHandle(stopSide).id,
        paths,
      );
      const inspected = inspectEndpointRecovery(published.state, snapMismatch.snapshot);
      assert.equal(inspected.ok, true);
      assert.equal(inspected.action, "authorize_stop");

      // Stop consumes old receipt first without altering /work
      const stopCommit = await commitEndpointStop(
        peerHandle(stopSide).wb.client,
        inspected.effect,
        paths,
      );
      assert.equal(stopCommit.applied, true);

      const snapAfterStop = await readEndpointSnapshot(
        peerHandle(stopSide).wb.client,
        stopSide,
        peerHandle(stopSide).id,
        paths,
      );
      assert.deepEqual(snapAfterStop.snapshot.content, userEdit);
      assert.deepEqual(snapAfterStop.snapshot.receipt, {
        kind: "stop",
        endpoint: peerHandle(stopSide).id,
        generation: 1,
      });

      // Delayed original write and a duplicate copy MUST fail even after stop
      const [late1, late2] = await Promise.all([
        commitEndpointWrite(peerHandle(stopSide).wb.client, delayedWriteStopSide, paths),
        commitEndpointWrite(peerHandle(stopSide).wb.client, delayedWriteStopSide, paths),
      ]);
      assert.equal(late1.applied, false);
      assert.equal(late2.applied, false);

      // Drop stop response & restart coordinator C
      await wbC.restart();
      const fresh = makeCoordinator(prefix).coord;
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending, undefined);
      assert.deepEqual(rec.state?.receipts[stopSide], {
        kind: "stop",
        endpoint: peerHandle(stopSide).id,
        generation: 1,
      });
      assert.deepEqual(rec.state?.receipts[okSide], {
        kind: "ok",
        endpoint: peerHandle(okSide).id,
        generation: 1,
      });
      // stopSide retains scan-absorbed B (does NOT install K); okSide keeps K (no rollback)
      assert.deepEqual(
        rec.state?.B[stopSide],
        dir({ x: file("v0"), sib: file("s0") }),
      );
      assert.deepEqual(
        rec.state?.B[okSide],
        dir({ x: file("from-ok-side"), sib: file("s0") }),
      );

      // User edit on stopSide remains untouched
      const snapFinal = await readEndpointSnapshot(
        peerHandle(stopSide).wb.client,
        stopSide,
        peerHandle(stopSide).id,
        paths,
      );
      assert.deepEqual(snapFinal.snapshot.content, userEdit);

      // ABA control (Issue 5): after stop(n) has won, restore /work back to exact full E
      // and release the delayed original write + duplicate copy; consumed old receipt ALONE
      // must block both writes without overwriting E or stop(n)!
      const originalE = published.state.pending!.round!.intents[stopSide].expectedInput;
      await writeUserWorkTree(peerHandle(stopSide).wb.client, originalE, workPath);
      const [abaLate1, abaLate2] = await Promise.all([
        commitEndpointWrite(peerHandle(stopSide).wb.client, delayedWriteStopSide, paths),
        commitEndpointWrite(peerHandle(stopSide).wb.client, delayedWriteStopSide, paths),
      ]);
      assert.equal(abaLate1.applied, false);
      assert.equal(abaLate2.applied, false);
      const snapAfterAba = await readEndpointSnapshot(
        peerHandle(stopSide).wb.client,
        stopSide,
        peerHandle(stopSide).id,
        paths,
      );
      assert.deepEqual(snapAfterAba.snapshot.content, originalE);
      assert.deepEqual(snapAfterAba.snapshot.receipt, {
        kind: "stop",
        endpoint: peerHandle(stopSide).id,
        generation: 1,
      });
    }
  });

  it("M2-FS-B03: queued stop loses after ABA when original write wins; recovery settles ok(n) and installs original K (L/R mirror)", async () => {
    for (const abaSide of ["L", "R"] as const) {
      const prefix = `b03-${abaSide.toLowerCase()}`;
      const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
        onAfterPublishPlan() {
          throw new Error("PAUSE_AFTER_PUBLISH");
        },
      });

      await coord.initialize(dir({ frozen: file("v0"), sib: file("s0") }));
      await writeUserWorkTree(
        wbA.client,
        dir({ frozen: file("L-f"), sib: file("s1") }),
        workPath,
      );
      await writeUserWorkTree(
        wbB.client,
        dir({ frozen: file("R-f"), sib: file("s0") }),
        workPath,
      );

      await assert.rejects(coord.scan(), /PAUSE_AFTER_PUBLISH/);
      const published = await coord.status();
      assert.ok(published.state);
      const channelCid = await currentChannelCid(statePath);
      const paths = { workPath, receiptPath, channelCid };

      const { wb, id } = peerHandle(abaSide);
      const originalWrite = buildWriteEffectFromState(published.state, abaSide);
      const originalE = published.state.pending!.round!.intents[abaSide].expectedInput;

      // Mismatching edit authorizes queued stop(1)
      await writeUserWorkTree(wb.client, dir({ frozen: file("TEMP"), sib: file("X") }), workPath);
      const snapMismatch = await readEndpointSnapshot(wb.client, abaSide, id, paths);
      const inspected = inspectEndpointRecovery(published.state, snapMismatch.snapshot);
      assert.equal(inspected.ok, true);
      assert.equal(inspected.action, "authorize_stop");
      const queuedStop = inspected.effect;

      // ABA: endpoint returns to exact full E before original write arrives
      await writeUserWorkTree(wb.client, originalE, workPath);

      // Original write arrives FIRST and legitimately succeeds
      const writeRes = await commitEndpointWrite(wb.client, originalWrite, paths);
      assert.equal(writeRes.applied, true);

      // Queued stop arrives SECOND and MUST fail (old receipt already consumed)
      const stopRes = await commitEndpointStop(wb.client, queuedStop, paths);
      assert.equal(stopRes.applied, false);

      // Subsequent user edit after ok(1), plus lost response & coordinator restart
      const postAbaEdit = dir({
        frozen: file(abaSide === "L" ? "L-f" : "R-f"),
        sib: file("s1"),
        postAba: file("later-edit"),
      });
      await writeUserWorkTree(wb.client, postAbaEdit, workPath);

      await wbC.restart();
      const fresh = makeCoordinator(prefix).coord;
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending, undefined);
      // Must settle ok(1), never misrecorded as stop(1)
      assert.deepEqual(rec.state?.receipts[abaSide], {
        kind: "ok",
        endpoint: id,
        generation: 1,
      });
      // Installed fixed original K only (frozen stays "v0", sib is "s1", no postAba)
      assert.deepEqual(
        rec.state?.B[abaSide],
        dir({ frozen: file("v0"), sib: file("s1") }),
      );

      // Repeated recovery is idempotent
      const rec2 = await fresh.recover();
      assert.equal(rec2.ok, true);
      assert.equal(rec2.stateCid, rec.stateCid);

      // Next scan absorbs postAba cleanly
      const nextScan = await fresh.scan();
      assert.equal(nextScan.ok, true);
      assert.deepEqual(nextScan.conflicts, ["frozen"]);
      const otherSide: Side = abaSide === "L" ? "R" : "L";
      const snapOther = await readEndpointSnapshot(
        peerHandle(otherSide).wb.client,
        otherSide,
        peerHandle(otherSide).id,
        paths,
      );
      assert.deepEqual(readPath(snapOther.snapshot.content, "postAba"), {
        readable: true,
        value: file("later-edit"),
      });
    }
  });

  it("M2-FS-B04: unchanged S CID still recovers unsettled Pending.round (both old-receipt and ok(n) parameters)", async () => {
    // Parameter 1: old receipt retained (request dropped), E == O == previous S
    {
      const prefix = "b04-old-receipt";
      let dropL = true;
      const { coord, workPath, receiptPath } = makeCoordinator(prefix, {
        sideOrder: ["R", "L"],
        onBeforeEndpointWrite(side) {
          if (side === "L" && dropL) {
            dropL = false;
            return "drop_request";
          }
          return "proceed";
        },
      });

      const init = await coord.initialize(dir({ a: file("v0") }));
      const prevSCid = encodeTreeNodeToDag(init.state.S)?.rootCid;
      assert.ok(prevSCid);

      const r1 = await coord.scan();
      assert.equal(r1.ok, true);
      assert.ok(r1.state);
      // Target S CID is literally identical to previous S CID!
      assert.equal(encodeTreeNodeToDag(r1.state.S)?.rootCid, prevSCid);
      assert.deepEqual(r1.state.pending?.round?.unsettled, ["L"]);

      // Restart coordinator C
      await wbC.restart();
      const fresh = makeCoordinator(prefix).coord;
      const stBefore = await fresh.status();
      assert.deepEqual(stBefore.pendingUnsettled, ["L"]);

      // New planning / verdict MUST be blocked while Pending.round is unsettled
      const blockedPlan = planScan(stBefore.state!, {
        L: dir({ a: file("v0") }),
        R: dir({ a: file("v0") }),
      });
      assert.equal(blockedPlan.ok, false);
      assert.equal(blockedPlan.code, "ROUND_ACTIVE");

      // Recovery MUST retry guarded write on L and advance L's receipt to ok(1) even though content is unchanged
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.generation, 1);
      assert.equal(rec.state?.pending, undefined);
      const snapL = await readEndpointSnapshot(wbA.client, "L", "peer-A", {
        workPath,
        receiptPath,
      });
      assert.deepEqual(snapL.snapshot.receipt, {
        kind: "ok",
        endpoint: "peer-A",
        generation: 1,
      });

      // Only after original round settles is a new business round admitted
      const next = await fresh.scan();
      assert.equal(next.ok, true);
      assert.equal(next.state?.generation, 2);
    }

    // Parameter 2: ok(n) already on endpoint (response/settlement lost), S CID unchanged
    {
      const prefix = "b04-ok-lost";
      const { coord } = makeCoordinator(prefix, {
        sideOrder: ["L", "R"],
        onAfterEndpointCommit(side) {
          if (side === "L") {
            throw new Error("LOST_OK_RESPONSE_SAME_CID");
          }
        },
      });

      const init = await coord.initialize(dir({ a: file("v0") }));
      const prevSCid = encodeTreeNodeToDag(init.state.S)?.rootCid;
      assert.ok(prevSCid);

      await assert.rejects(coord.scan(), /LOST_OK_RESPONSE_SAME_CID/);

      await wbC.restart();
      const fresh = makeCoordinator(prefix).coord;
      const stBefore = await fresh.status();
      assert.ok(stBefore.state);
      assert.equal(encodeTreeNodeToDag(stBefore.state.S)?.rootCid, prevSCid);
      assert.deepEqual(stBefore.pendingUnsettled, ["L", "R"]);

      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.generation, 1);
      assert.equal(rec.state?.pending, undefined);
      assert.deepEqual(rec.state?.receipts.L, {
        kind: "ok",
        endpoint: "peer-A",
        generation: 1,
      });
      assert.deepEqual(rec.state?.receipts.R, {
        kind: "ok",
        endpoint: "peer-B",
        generation: 1,
      });

      const next = await fresh.scan();
      assert.equal(next.ok, true);
      assert.equal(next.state?.generation, 2);
    }
  });

  it("M2-FS-B05: interleaved settlement CAS from same old state never overwrites winner's progress or obligation update (both orders)", async () => {
    for (const winnerSide of ["L", "R"] as const) {
      const loserSide: Side = winnerSide === "L" ? "R" : "L";
      const prefix = `b05-${winnerSide.toLowerCase()}-wins`;
      const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix);

      await coord.initialize(dir({ x: file("v0"), sib: file("s0") }));
      await writeUserWorkTree(wbA.client, dir({ x: file("Lx"), sib: file("s0") }), workPath);
      await writeUserWorkTree(wbB.client, dir({ x: file("Rx"), sib: file("s0") }), workPath);
      const conflictScan = await coord.scan();
      assert.deepEqual(conflictScan.conflicts, ["x"]);

      // Verdict creates an active resolution obligation on x; pause after publishing plan
      const { ticketId } = await coord.createReviewTicket([
        { path: "x", value: file("RESOLVED-B05"), replaces: [] },
      ]);
      const pausedCoord = makeCoordinator(prefix, {
        onAfterPublishPlan() {
          throw new Error("PAUSE_VERDICT_ROUND");
        },
      }).coord;
      await assert.rejects(
        pausedCoord.submitVerdict(ticketId, [
          { path: "x", value: file("RESOLVED-B05"), replaces: [] },
        ]),
        /PAUSE_VERDICT_ROUND/,
      );

      const loadedOld = await loadWholeState(wbC.client, { statePath });
      assert.equal(loadedOld.status, "ok");
      const oldStateCid = loadedOld.snapshot.stateCid;
      const oldState = loadedOld.snapshot.state;
      assert.deepEqual(oldState.pending?.round?.unsettled, ["L", "R"]);
      assert.deepEqual(oldState.pending?.resolutions, ["x"]);

      const channelCid = await currentChannelCid(statePath);
      const paths = { workPath, receiptPath, channelCid };

      // Both sides reach trusted terminal receipts (winner commits ok, loser commits ok)
      for (const side of ["L", "R"] as const) {
        const w = buildWriteEffectFromState(oldState, side);
        const res = await commitEndpointWrite(peerHandle(side).wb.client, w, paths);
        assert.equal(res.applied, true);
      }

      const [snapWinner, snapLoser] = await Promise.all([
        readEndpointSnapshot(
          peerHandle(winnerSide).wb.client,
          winnerSide,
          peerHandle(winnerSide).id,
          paths,
        ),
        readEndpointSnapshot(
          peerHandle(loserSide).wb.client,
          loserSide,
          peerHandle(loserSide).id,
          paths,
        ),
      ]);
      const inspWinner = inspectEndpointRecovery(oldState, snapWinner.snapshot);
      const inspLoser = inspectEndpointRecovery(oldState, snapLoser.snapshot);
      assert.equal(inspWinner.ok, true);
      assert.equal(inspLoser.ok, true);
      assert.equal(inspWinner.action, "settle_ok");
      assert.equal(inspLoser.action, "settle_ok");

      const settledWinner = settleEndpoint(oldState, inspWinner.outcome);
      const settledLoser = settleEndpoint(oldState, inspLoser.outcome);
      assert.equal(settledWinner.ok, true);
      assert.equal(settledLoser.ok, true);

      // Winner publishes first; competing stale CAS based on oldStateCid arrives second
      const pubWinner = await publishWholeState(wbC.client, oldStateCid, settledWinner.state, {
        statePath,
        channelCid,
      });
      assert.equal(pubWinner.ok, true);

      const pubStale = await publishWholeState(wbC.client, oldStateCid, settledLoser.state, {
        statePath,
        channelCid,
      });
      assert.equal(pubStale.ok, false);
      assert.equal(pubStale.conflictKind, "path");

      // Simulate winner response lost & restart C between the two settlements
      await wbC.restart();
      const midLoaded = await loadWholeState(wbC.client, { statePath });
      assert.equal(midLoaded.status, "ok");
      // Winner's settlement & obligation clearance are atomically visible in same version
      assert.deepEqual(midLoaded.snapshot.state.pending?.round?.unsettled, [loserSide]);
      assert.deepEqual(midLoaded.snapshot.state.pending?.resolutions, []);
      assert.deepEqual(
        midLoaded.snapshot.state.B[winnerSide],
        dir({ x: file("RESOLVED-B05"), sib: file("s0") }),
      );

      // Fresh coordinator settles ONLY the remaining unsettled side
      const fresh = makeCoordinator(prefix).coord;
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending, undefined);
      assert.deepEqual(rec.state?.B.L, dir({ x: file("RESOLVED-B05"), sib: file("s0") }));
      assert.deepEqual(rec.state?.B.R, dir({ x: file("RESOLVED-B05"), sib: file("s0") }));

      // Replaying stale CAS copy after full settlement is still rejected and leaves /state unchanged
      const finalCid = rec.stateCid;
      const replayStale = await publishWholeState(wbC.client, oldStateCid, settledLoser.state, {
        statePath,
        channelCid,
      });
      assert.equal(replayStale.ok, false);
      assert.equal((await fresh.status()).stateCid, finalCid);
    }
  });

  it("M2-FS-B06: three consecutive lost-response rounds with restarts & alternating L/R recover strictly by original receipt and K", async () => {
    const prefix = "b06-multi-round";
    const { coord: initCoord, workPath, receiptPath } = makeCoordinator(prefix);
    await initCoord.initialize(dir({ frozen: file("v0"), sib: file("s0") }));

    // Round 1 (gen 1): establish conflict on frozen (keeps K != O across all rounds) + clean sib="s1" on L
    // R settles ok(1), L commits ok(1) then drops response before settlement!
    await writeUserWorkTree(
      wbA.client,
      dir({ frozen: file("L-f"), sib: file("s1") }),
      workPath,
    );
    await writeUserWorkTree(
      wbB.client,
      dir({ frozen: file("R-f"), sib: file("s0") }),
      workPath,
    );
    const coordR1 = makeCoordinator(prefix, {
      sideOrder: ["R", "L"],
      onAfterEndpointCommit(side) {
        if (side === "L") throw new Error("DROP_R1_L_RESPONSE");
      },
    }).coord;
    await assert.rejects(coordR1.scan(), /DROP_R1_L_RESPONSE/);

    const gen1OutcomeL: EndpointOutcome = {
      side: "L",
      generation: 1,
      endpoint: "peer-A",
      path: workPath,
      receipt: { kind: "ok", endpoint: "peer-A", generation: 1 },
    };

    // Offline user edit on L before C restarts
    await writeUserWorkTree(
      wbA.client,
      dir({ frozen: file("L-f"), sib: file("s1"), post1: file("u1") }),
      workPath,
    );
    await wbC.restart();

    const rec1Coord = makeCoordinator(prefix).coord;
    assert.deepEqual((await rec1Coord.status()).pendingUnsettled, ["L"]);
    const rec1 = await rec1Coord.recover();
    assert.equal(rec1.ok, true);
    assert.equal(rec1.state?.generation, 1);
    assert.equal(rec1.state?.pending, undefined);
    // Gen 1 installed original K_L (frozen="v0", sib="s1", NO post1)
    assert.deepEqual(rec1.state?.B.L, dir({ frozen: file("v0"), sib: file("s1") }));

    // Round 2 (gen 2): alternate role -> R drops response! R also adds clean sibR="s2"
    await writeUserWorkTree(
      wbB.client,
      dir({ frozen: file("R-f"), sib: file("s1"), sibR: file("s2") }),
      workPath,
    );
    const coordR2 = makeCoordinator(prefix, {
      sideOrder: ["L", "R"],
      onAfterEndpointCommit(side) {
        if (side === "R") throw new Error("DROP_R2_R_RESPONSE");
      },
    }).coord;
    await assert.rejects(coordR2.scan(), /DROP_R2_R_RESPONSE/);

    const gen2OutcomeR: EndpointOutcome = {
      side: "R",
      generation: 2,
      endpoint: "peer-B",
      path: workPath,
      receipt: { kind: "ok", endpoint: "peer-B", generation: 2 },
    };

    // Offline user edit on R before C restarts
    await writeUserWorkTree(
      wbB.client,
      dir({
        frozen: file("R-f"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        post2: file("u2"),
      }),
      workPath,
    );
    await wbC.restart();

    const rec2Coord = makeCoordinator(prefix).coord;
    const stBeforeRec2 = await rec2Coord.status();
    assert.deepEqual(stBeforeRec2.pendingUnsettled, ["R"]);
    // Delayed gen-1 response CANNOT settle gen-2 state
    const staleGen1InGen2 = settleEndpoint(stBeforeRec2.state!, gen1OutcomeL);
    assert.equal(staleGen1InGen2.ok, false);
    assert.equal(staleGen1InGen2.code, "STALE_OUTCOME");

    const rec2 = await rec2Coord.recover();
    assert.equal(rec2.ok, true);
    assert.equal(rec2.state?.generation, 2);
    assert.equal(rec2.state?.pending, undefined);
    // Gen 2 installed original K_R (absorbed post1 & sibR, NO post2, frozen="v0")
    assert.deepEqual(
      rec2.state?.B.R,
      dir({ frozen: file("v0"), sib: file("s1"), post1: file("u1"), sibR: file("s2") }),
    );

    // Round 3 (gen 3): alternate back -> L drops response! L adds clean sibL3="s3"
    await writeUserWorkTree(
      wbA.client,
      dir({
        frozen: file("L-f"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        sibL3: file("s3"),
      }),
      workPath,
    );
    const coordR3 = makeCoordinator(prefix, {
      sideOrder: ["R", "L"],
      onAfterEndpointCommit(side) {
        if (side === "L") throw new Error("DROP_R3_L_RESPONSE");
      },
    }).coord;
    await assert.rejects(coordR3.scan(), /DROP_R3_L_RESPONSE/);

    // Offline user edit on L before C restarts
    await writeUserWorkTree(
      wbA.client,
      dir({
        frozen: file("L-f"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        post2: file("u2"),
        sibL3: file("s3"),
        post3: file("u3"),
      }),
      workPath,
    );
    await wbC.restart();

    const rec3Coord = makeCoordinator(prefix).coord;
    const stBeforeRec3 = await rec3Coord.status();
    assert.deepEqual(stBeforeRec3.pendingUnsettled, ["L"]);
    // Delayed gen-1 and gen-2 responses CANNOT settle gen-3 state
    const stale1 = settleEndpoint(stBeforeRec3.state!, gen1OutcomeL);
    assert.equal(stale1.ok, false);
    assert.equal(stale1.code, "STALE_OUTCOME");
    const stale2 = settleEndpoint(stBeforeRec3.state!, gen2OutcomeR);
    assert.equal(stale2.ok, false);
    assert.equal(stale2.code, "STALE_OUTCOME");

    const rec3 = await rec3Coord.recover();
    assert.equal(rec3.ok, true);
    assert.equal(rec3.state?.generation, 3);
    assert.equal(rec3.state?.pending, undefined);
    // Gen 3 installed original K_L (NO post3, frozen="v0")
    assert.deepEqual(
      rec3.state?.B.L,
      dir({
        frozen: file("v0"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        post2: file("u2"),
        sibL3: file("s3"),
      }),
    );

    // Final convergence scan (gen 4): absorbs post3 cleanly while frozen stays stably waiting
    const finalScan = await rec3Coord.scan();
    assert.equal(finalScan.ok, true);
    assert.equal(finalScan.state?.generation, 4);
    assert.deepEqual(finalScan.conflicts, ["frozen"]);
    const [snapL, snapR] = await Promise.all([
      readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath, receiptPath }),
      readEndpointSnapshot(wbB.client, "R", "peer-B", { workPath, receiptPath }),
    ]);
    assert.deepEqual(
      snapL.snapshot.content,
      dir({
        frozen: file("L-f"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        post2: file("u2"),
        sibL3: file("s3"),
        post3: file("u3"),
      }),
    );
    assert.deepEqual(
      snapR.snapshot.content,
      dir({
        frozen: file("R-f"),
        sib: file("s1"),
        post1: file("u1"),
        sibR: file("s2"),
        post2: file("u2"),
        sibL3: file("s3"),
        post3: file("u3"),
      }),
    );
  });

  it("M2-FS-B07: parent absence/type-change/lift freeze and sibling success do not clear child obligations across restart", async () => {
    const prefix = "b07-nested-lift";
    const { coord, workPath, receiptPath } = makeCoordinator(prefix);
    await coord.initialize(
      dir({
        p: dir({ x: file("v0"), y: file("v0") }),
        sib: file("s0"),
      }),
    );

    // Create independent child conflicts at p/x and p/y
    await writeUserWorkTree(
      wbA.client,
      dir({ p: dir({ x: file("Lx"), y: file("Ly") }), sib: file("s0") }),
      workPath,
    );
    await writeUserWorkTree(
      wbB.client,
      dir({ p: dir({ x: file("Rx"), y: file("Ry") }), sib: file("s0") }),
      workPath,
    );
    const r1 = await coord.scan();
    assert.deepEqual(r1.conflicts, ["p/x", "p/y"]);

    // Verdict decides p/x="RX", p/y="RY", but BOTH sides concurrently edit sib -> both stop!
    const { ticketId } = await coord.createReviewTicket([
      { path: "p/x", value: file("RX"), replaces: [] },
      { path: "p/y", value: file("RY"), replaces: [] },
    ]);
    let driftedL = false;
    let driftedR = false;
    const stopBothCoord = makeCoordinator(prefix, {
      async onBeforeEndpointWrite(side): Promise<"proceed" | "drop_request"> {
        if (side === "L" && !driftedL) {
          driftedL = true;
          await writeUserWorkTree(
            wbA.client,
            dir({ p: dir({ x: file("Lx"), y: file("Ly") }), sib: file("sL-drift") }),
            workPath,
          );
        }
        if (side === "R" && !driftedR) {
          driftedR = true;
          await writeUserWorkTree(
            wbB.client,
            dir({ p: dir({ x: file("Rx"), y: file("Ry") }), sib: file("sR-drift") }),
            workPath,
          );
        }
        return "proceed";
      },
    }).coord;
    const r2 = await stopBothCoord.submitVerdict(ticketId, [
      { path: "p/x", value: file("RX"), replaces: [] },
      { path: "p/y", value: file("RY"), replaces: [] },
    ]);
    assert.equal(r2.ok, true);
    assert.equal(r2.verdictAccepted, true);
    assert.equal(r2.state?.pending?.round, null);
    assert.deepEqual(r2.state?.pending?.resolutions, ["p/x", "p/y"]);

    // Next round: L deletes p (absent) + clean sibling edit; R turns p into a file!
    await writeUserWorkTree(
      wbA.client,
      dir({ sib: file("clean-sib-after-lift") }),
      workPath,
    );
    await writeUserWorkTree(
      wbB.client,
      dir({ p: file("p-is-now-file"), sib: file("sR-drift") }),
      workPath,
    );
    // Make sib clean (match R's sib to v0/sL or only L edits sib)
    await writeUserWorkTree(
      wbB.client,
      dir({ p: file("p-is-now-file"), sib: file("s0") }),
      workPath,
    );

    const r3 = await coord.scan();
    assert.equal(r3.ok, true);
    // Parent p lifts to F while child obligations p/x, p/y remain intact (cross-overlapping antichains!)
    assert.deepEqual(r3.conflicts, ["p"]);
    assert.equal(r3.state?.pending?.round, null);
    assert.deepEqual(r3.state?.pending?.resolutions, ["p/x", "p/y"]);
    assert.deepEqual(readPath(r3.state!.S, "p/x"), { readable: true, value: file("RX") });
    assert.deepEqual(readPath(r3.state!.S, "p/y"), { readable: true, value: file("RY") });

    // Clean sibling propagated to both endpoints without clearing child obligations
    const [snapL, snapR] = await Promise.all([
      readEndpointSnapshot(wbA.client, "L", "peer-A", { workPath, receiptPath }),
      readEndpointSnapshot(wbB.client, "R", "peer-B", { workPath, receiptPath }),
    ]);
    assert.deepEqual(readPath(snapL.snapshot.content, "sib"), {
      readable: true,
      value: file("clean-sib-after-lift"),
    });
    assert.deepEqual(readPath(snapR.snapshot.content, "sib"), {
      readable: true,
      value: file("clean-sib-after-lift"),
    });

    // Restart C and verify recovery read preserves exact same owed targets
    await wbC.restart();
    const fresh = makeCoordinator(prefix).coord;
    const rec = await fresh.recover();
    assert.equal(rec.ok, true);
    assert.deepEqual(rec.state?.F, ["p"]);
    assert.deepEqual(rec.state?.pending?.resolutions, ["p/x", "p/y"]);
    assert.deepEqual(readPath(rec.state!.S, "p/x"), { readable: true, value: file("RX") });
    assert.deepEqual(readPath(rec.state!.S, "p/y"), { readable: true, value: file("RY") });
  });

  it("M2-FS-B08: partial-scope confirmation clears only covered obligation, keeps round until other side settles, and admits clean round when resolutions-only (L-online and R-online mirrors)", async () => {
    for (const onlineSide of ["L", "R"] as const) {
      const offlineSide: Side = onlineSide === "L" ? "R" : "L";
      const onlineWb = peerHandle(onlineSide).wb;
      const offlineWb = peerHandle(offlineSide).wb;
      const prefix = `b08-partial-${onlineSide.toLowerCase()}-online`;
      const { coord, workPath, receiptPath } = makeCoordinator(prefix);
      await coord.initialize(
        dir({
          p: dir({ x: file("v0"), y: file("v0") }),
          sib: file("s0"),
        }),
      );

      // Establish unobserved obligations at p/x="RX" and p/y="RY" via double stop
      await writeUserWorkTree(
        wbA.client,
        dir({ p: dir({ x: file("Lx"), y: file("Ly") }), sib: file("s0") }),
        workPath,
      );
      await writeUserWorkTree(
        wbB.client,
        dir({ p: dir({ x: file("Rx"), y: file("Ry") }), sib: file("s0") }),
        workPath,
      );
      await coord.scan();
      const { ticketId } = await coord.createReviewTicket([
        { path: "p/x", value: file("RX"), replaces: [] },
        { path: "p/y", value: file("RY"), replaces: [] },
      ]);
      let dL = false;
      let dR = false;
      const stopCoord = makeCoordinator(prefix, {
        async onBeforeEndpointWrite(side): Promise<"proceed" | "drop_request"> {
          if (side === "L" && !dL) {
            dL = true;
            await writeUserWorkTree(
              wbA.client,
              dir({ p: dir({ x: file("Lx"), y: file("Ly") }), sib: file("dL") }),
              workPath,
            );
          }
          if (side === "R" && !dR) {
            dR = true;
            await writeUserWorkTree(
              wbB.client,
              dir({ p: dir({ x: file("Rx"), y: file("Ry") }), sib: file("dR") }),
              workPath,
            );
          }
          return "proceed";
        },
      }).coord;
      const afterStop = await stopCoord.submitVerdict(ticketId, [
        { path: "p/x", value: file("RX"), replaces: [] },
        { path: "p/y", value: file("RY"), replaces: [] },
      ]);
      assert.deepEqual(afterStop.state?.pending?.resolutions, ["p/x", "p/y"]);

      // Keep p/x at scan-absorbed B ("Lx"/"Rx" so O[onlineSide] covers S.p.x="RX") while p/y conflicts ("Ly2"/"Ry2" -> frozen!)
      await writeUserWorkTree(
        wbA.client,
        dir({ p: dir({ x: file("Lx"), y: file("Ly2") }), sib: file("s0") }),
        workPath,
      );
      await writeUserWorkTree(
        wbB.client,
        dir({ p: dir({ x: file("Rx"), y: file("Ry2") }), sib: file("s0") }),
        workPath,
      );

      // onlineSide commits ok(gen) then drops settlement response before C settles!
      const crashOnOnline = makeCoordinator(prefix, {
        sideOrder: [onlineSide, offlineSide],
        onAfterEndpointCommit(side) {
          if (side === onlineSide) throw new Error(`DROP_B08_${onlineSide}_SETTLE`);
        },
      }).coord;
      await assert.rejects(crashOnOnline.scan(), new RegExp(`DROP_B08_${onlineSide}_SETTLE`));

      // Take offlineSide temporarily offline and restart coordinator C
      await offlineWb.stop();
      await wbC.restart();

      // Use default sideOrder ["L", "R"] to verify symmetric settlement even when L is offline!
      const duringOutage = makeCoordinator(prefix).coord;
      try {
        // Recover settles verified onlineSide first, then throws for unreachable offlineSide
        await assert.rejects(duringOutage.recover());

        const midStatus = await duringOutage.status();
        // onlineSide settled -> p/x cleared (covered by O), p/y RETAINED (not covered), round still active for offlineSide!
        assert.deepEqual(midStatus.pendingUnsettled, [offlineSide]);
        assert.deepEqual(midStatus.pendingResolutions, ["p/y"]);
        assert.deepEqual(readPath(midStatus.state!.S, "p/y"), {
          readable: true,
          value: file("RY"),
        });

        // New scan while offlineSide is unsettled/down cannot start a new round
        const genBefore = midStatus.state!.generation;
        await assert.rejects(duringOutage.scan());
        assert.equal((await duringOutage.status()).state?.generation, genBefore);
      } finally {
        await offlineWb.restart();
      }

      // offlineSide back online -> recover completes offlineSide, leaving resolutions-only ["p/y"]
      const afterOnline = makeCoordinator(prefix).coord;
      const rec = await afterOnline.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending?.round, null);
      assert.deepEqual(rec.state?.pending?.resolutions, ["p/y"]);

      // Reload after C restart still retains ["p/y"]
      await wbC.restart();
      const reloaded = makeCoordinator(prefix).coord;
      const stReloaded = await reloaded.status();
      assert.deepEqual(stReloaded.pendingUnsettled, []);
      assert.deepEqual(stReloaded.pendingResolutions, ["p/y"]);

      // Resolutions-only state ADMITS a new clean sibling round without clearing p/y first!
      const onlineY = onlineSide === "L" ? "Ly2" : "Ry2";
      await writeUserWorkTree(
        onlineWb.client,
        dir({ p: dir({ x: file("RX"), y: file(onlineY) }), sib: file(`clean-while-y-owed-${onlineSide}`) }),
        workPath,
      );
      const cleanRound = await reloaded.scan();
      assert.equal(cleanRound.ok, true);
      assert.deepEqual(cleanRound.state?.pending?.resolutions, ["p/y"]);
      const snapOffline = await readEndpointSnapshot(
        offlineWb.client,
        offlineSide,
        peerHandle(offlineSide).id,
        { workPath, receiptPath },
      );
      assert.deepEqual(readPath(snapOffline.snapshot.content, "sib"), {
        readable: true,
        value: file(`clean-while-y-owed-${onlineSide}`),
      });
    }
  });

  it("M2-FS-B09: whole-parent replacement atomically persists new parent target, obligation and round, survives double stop, and clears only on lawful observation", async () => {
    const prefix = "b09-parent-replace";
    const { coord, workPath } = makeCoordinator(prefix);
    await coord.initialize(
      dir({
        p: dir({ x: file("v0"), y: file("v0") }),
        sib: file("s0"),
      }),
    );

    // 1. Establish unfulfilled child obligation p/x="RX"
    await writeUserWorkTree(
      wbA.client,
      dir({ p: dir({ x: file("Lx"), y: file("v0") }), sib: file("s0") }),
      workPath,
    );
    await writeUserWorkTree(
      wbB.client,
      dir({ p: dir({ x: file("Rx"), y: file("v0") }), sib: file("s0") }),
      workPath,
    );
    await coord.scan();
    const { ticketId: childTicket } = await coord.createReviewTicket([
      { path: "p/x", value: file("RX"), replaces: [] },
    ]);
    let cL = false;
    let cR = false;
    const stopChild = makeCoordinator(prefix, {
      async onBeforeEndpointWrite(side): Promise<"proceed" | "drop_request"> {
        if (side === "L" && !cL) {
          cL = true;
          await writeUserWorkTree(
            wbA.client,
            dir({ p: dir({ x: file("Lx"), y: file("v0") }), sib: file("cL") }),
            workPath,
          );
        }
        if (side === "R" && !cR) {
          cR = true;
          await writeUserWorkTree(
            wbB.client,
            dir({ p: dir({ x: file("Rx"), y: file("v0") }), sib: file("cR") }),
            workPath,
          );
        }
        return "proceed";
      },
    }).coord;
    const rChild = await stopChild.submitVerdict(childTicket, [
      { path: "p/x", value: file("RX"), replaces: [] },
    ]);
    assert.deepEqual(rChild.state?.pending?.resolutions, ["p/x"]);

    // 2. Lift conflict to parent p
    await writeUserWorkTree(wbA.client, dir({ sib: file("s0") }), workPath);
    await writeUserWorkTree(wbB.client, dir({ p: file("p-file"), sib: file("s0") }), workPath);
    const liftScan = await coord.scan();
    assert.deepEqual(liftScan.conflicts, ["p"]);
    assert.deepEqual(liftScan.state?.pending?.resolutions, ["p/x"]);

    const newParentTarget = dir({ x: file("P-NEW-X"), y: file("P-NEW-Y") });

    // 3. Negative control: parent verdict WITHOUT explicit replaces:["p/x"] MUST be rejected (no implicit replacement)
    const { ticketId: badTicket } = await coord.createReviewTicket([
      { path: "p", value: newParentTarget, replaces: [] },
    ]);
    const badRes = await coord.submitVerdict(badTicket, [
      { path: "p", value: newParentTarget, replaces: [] },
    ]);
    assert.equal(badRes.verdictAccepted, false);
    assert.equal(badRes.ok, false);

    // 4. Valid whole-parent replacement with explicit replaces:["p/x"]; crash right after publishing plan!
    const { ticketId: parentTicket } = await coord.createReviewTicket([
      { path: "p", value: newParentTarget, replaces: ["p/x"] },
    ]);
    const crashAfterPublish = makeCoordinator(prefix, {
      onAfterPublishPlan() {
        throw new Error("CRASH_AFTER_PARENT_REPLACE_PUBLISH");
      },
    }).coord;
    await assert.rejects(
      crashAfterPublish.submitVerdict(parentTicket, [
        { path: "p", value: newParentTarget, replaces: ["p/x"] },
      ]),
      /CRASH_AFTER_PARENT_REPLACE_PUBLISH/,
    );

    // Restart C: verify atomic new version (old p/x removed, new p target + p obligation + active round together!)
    await wbC.restart();
    const afterCrash = makeCoordinator(prefix).coord;
    const stAtomic = await afterCrash.status();
    assert.deepEqual(stAtomic.pendingUnsettled, ["L", "R"]);
    assert.deepEqual(stAtomic.pendingResolutions, ["p"]);
    assert.deepEqual(readPath(stAtomic.state!.S, "p"), {
      readable: true,
      value: newParentTarget,
    });

    // 5. Double stop on this round MUST NOT clear parent obligation "p"
    await writeUserWorkTree(wbA.client, dir({ sib: file("stop-L") }), workPath);
    await writeUserWorkTree(
      wbB.client,
      dir({ p: file("p-file"), sib: file("stop-R") }),
      workPath,
    );
    const recDoubleStop = await afterCrash.recover();
    assert.equal(recDoubleStop.ok, true);
    assert.equal(recDoubleStop.state?.pending?.round, null);
    assert.deepEqual(recDoubleStop.state?.pending?.resolutions, ["p"]);

    await wbC.restart();
    const afterRestart2 = makeCoordinator(prefix).coord;
    assert.deepEqual((await afterRestart2.status()).pendingResolutions, ["p"]);

    // 6. Witness of lawful clearance: complete parent target observed on next planning scan!
    await writeUserWorkTree(
      wbA.client,
      dir({ p: newParentTarget, sib: file("final-sib") }),
      workPath,
    );
    await writeUserWorkTree(
      wbB.client,
      dir({ p: newParentTarget, sib: file("final-sib") }),
      workPath,
    );
    const cleared = await afterRestart2.scan();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.state?.pending, undefined);
    assert.deepEqual(cleared.conflicts, []);
  });

  it("M2-FS-B10: service outage, aborted reads and restarts keep unknown side pending without fabricating ok/stop, and freeze on corrupted evidence", async () => {
    // Sub-case 1: L settles ok(1), R request dropped & peer R offline -> stays pending, L not rolled back, then recovers when R returns
    {
      const prefix = "b10-outage";
      let dropR = true;
      const { coord, workPath, receiptPath } = makeCoordinator(prefix, {
        sideOrder: ["L", "R"],
        onBeforeEndpointWrite(side) {
          if (side === "R" && dropR) {
            dropR = false;
            return "drop_request";
          }
          return "proceed";
        },
      });

      await coord.initialize(dir({ a: file("v0"), b: file("v0") }));
      await writeUserWorkTree(wbA.client, dir({ a: file("A1"), b: file("v0") }), workPath);
      await writeUserWorkTree(wbB.client, dir({ a: file("v0"), b: file("B1") }), workPath);

      const r1 = await coord.scan();
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.state?.pending?.round?.unsettled, ["R"]);
      assert.deepEqual(r1.state?.receipts.L, {
        kind: "ok",
        endpoint: "peer-A",
        generation: 1,
      });

      // Stop peer R to simulate service outage, and restart coordinator C
      await wbB.stop();
      await wbC.restart();

      const fresh = makeCoordinator(prefix).coord;
      try {
        // Outage: recover and scan fail, NEVER fabricating ok(1) or stop(1)
        await assert.rejects(fresh.recover());
        await assert.rejects(fresh.scan());

        // Pre-aborted / timed-out signal also never fabricates a terminal state
        const aborted = new AbortController();
        aborted.abort(new Error("SIMULATED_TIMEOUT"));
        await assert.rejects(fresh.recover(aborted.signal));

        const stOutage = await fresh.status();
        assert.deepEqual(stOutage.pendingUnsettled, ["R"]);
        assert.equal(stOutage.state?.generation, 1);
        // Known side L's progress is preserved (never rolled back)
        assert.deepEqual(stOutage.state?.receipts.L, {
          kind: "ok",
          endpoint: "peer-A",
          generation: 1,
        });
        assert.deepEqual(stOutage.state?.B.L, dir({ a: file("A1"), b: file("B1") }));
      } finally {
        await wbB.restart();
      }

      // Service restored: recover verifies R's actual state and settles original intent
      const rec = await fresh.recover();
      assert.equal(rec.ok, true);
      assert.equal(rec.state?.pending, undefined);
      assert.deepEqual(rec.state?.receipts.R, {
        kind: "ok",
        endpoint: "peer-B",
        generation: 1,
      });
      const snapR = await readEndpointSnapshot(wbB.client, "R", "peer-B", {
        workPath,
        receiptPath,
      });
      assert.deepEqual(snapR.snapshot.content, dir({ a: file("A1"), b: file("B1") }));
    }

    // Sub-case 2: Confirmed corrupted receipt evidence freezes state for owner instead of guessing
    {
      const prefix = "b10-corrupt";
      let dropR = true;
      const { coord, workPath, receiptPath } = makeCoordinator(prefix, {
        sideOrder: ["L", "R"],
        onBeforeEndpointWrite(side) {
          if (side === "R" && dropR) {
            dropR = false;
            return "drop_request";
          }
          return "proceed";
        },
      });
      await coord.initialize(dir({ a: file("v0") }));
      await writeUserWorkTree(wbA.client, dir({ a: file("A1") }), workPath);
      await coord.scan();

      // Remove protected /receipt on R to simulate confirmed evidence corruption
      await wbB.client.content.commit({
        expectedHead: null,
        changes: [{ kind: "remove", path: receiptPath, expect: { kind: "any" } }],
      });

      const rec = await coord.recover();
      assert.equal(rec.ok, false);
      assert.equal(rec.errorCode, "STATE_FROZEN");
      assert.equal(rec.state?.frozenReason, "UNTRUSTED_RECEIPT");
      // Known side L's settled progress was still never rolled back
      assert.deepEqual(rec.state?.receipts.L, {
        kind: "ok",
        endpoint: "peer-A",
        generation: 1,
      });
    }

    // Sub-case 3 (Issue 6): Online paused readback -> confirm in-flight -> timeout abort -> release delayed result
    {
      const prefix = "b10-paused-readback";
      let dropR = true;
      const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
        sideOrder: ["L", "R"],
        onBeforeEndpointWrite(side) {
          if (side === "R" && dropR) {
            dropR = false;
            return "drop_request";
          }
          return "proceed";
        },
      });
      await coord.initialize(dir({ a: file("v0"), b: file("v0") }));
      await writeUserWorkTree(wbA.client, dir({ a: file("A1"), b: file("v0") }), workPath);
      await writeUserWorkTree(wbB.client, dir({ a: file("v0"), b: file("B1") }), workPath);
      const r1 = await coord.scan();
      assert.deepEqual(r1.state?.pending?.round?.unsettled, ["R"]);

      // Build a proxy around online wbB.client that deterministically pauses R's snapshot readback
      let notifyInFlight!: () => void;
      const inFlightStarted = new Promise<void>((r) => { notifyInFlight = r; });
      let releaseDelayedRead!: () => void;
      const delayedGate = new Promise<void>((r) => { releaseDelayedRead = r; });
      let delayedUnderlying: Promise<unknown> | null = null;
      let pauseOnce = true;

      const delayedClientR = new Proxy(wbB.client, {
        get(target, prop, receiver) {
          if (prop === "content") {
            return new Proxy(target.content, {
              get(cTarget, cProp, cReceiver) {
                if (cProp === "inspect") {
                  return async (...args: Parameters<KernelClient["content"]["inspect"]>) => {
                    const reqOpts = args[1];
                    if (pauseOnce) {
                      pauseOnce = false;
                      // Start real readback without the client abort signal so the delayed response completes after timeout
                      delayedUnderlying = cTarget.inspect(args[0]);
                      notifyInFlight();
                      const sig = reqOpts?.signal;
                      await new Promise<void>((resolve, reject) => {
                        if (sig?.aborted) {
                          reject(sig.reason ?? new Error("Aborted"));
                          return;
                        }
                        const onAbort = () => reject(sig?.reason ?? new Error("Aborted"));
                        sig?.addEventListener("abort", onAbort, { once: true });
                        void delayedGate.then(() => {
                          sig?.removeEventListener("abort", onAbort);
                          resolve();
                        });
                      });
                      return delayedUnderlying as ReturnType<KernelClient["content"]["inspect"]>;
                    }
                    return cTarget.inspect(...args);
                  };
                }
                return Reflect.get(cTarget, cProp, cReceiver);
              },
            });
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const pausedCoord = new LocalSyncCoordinator({
        coordinatorClient: wbC.client,
        statePath,
        L: { id: "peer-A", client: wbA.client, workPath, receiptPath },
        R: { id: "peer-B", client: delayedClientR, workPath, receiptPath },
      });

      const timeoutCtrl = new AbortController();
      const recoverPromise = pausedCoord.recover(timeoutCtrl.signal);
      // Confirm readback request is actively in-flight on online peer R, then trigger timeout!
      await inFlightStarted;
      timeoutCtrl.abort(new Error("ONLINE_READBACK_TIMEOUT"));
      await assert.rejects(recoverPromise, /ONLINE_READBACK_TIMEOUT/);

      // Release delayed underlying response after timeout and wait for it to finish
      releaseDelayedRead();
      assert.ok(delayedUnderlying);
      await delayedUnderlying;

      // Verify: R still pending (no fabricated ok/stop), no new round admitted, L progress intact
      const stAfterTimeout = await coord.status();
      assert.deepEqual(stAfterTimeout.pendingUnsettled, ["R"]);
      assert.equal(stAfterTimeout.state?.generation, 1);
      assert.deepEqual(stAfterTimeout.state?.receipts.L, {
        kind: "ok",
        endpoint: "peer-A",
        generation: 1,
      });
      assert.deepEqual(stAfterTimeout.state?.B.L, dir({ a: file("A1"), b: file("B1") }));
      const blocked = planScan(stAfterTimeout.state!, {
        L: dir({ a: file("A1"), b: file("B1") }),
        R: dir({ a: file("v0"), b: file("B1") }),
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, "ROUND_ACTIVE");

      // Subsequent normal recovery settles R cleanly
      const recFinal = await coord.recover();
      assert.equal(recFinal.ok, true);
      assert.equal(recFinal.state?.pending, undefined);
      assert.deepEqual(recFinal.state?.receipts.R, {
        kind: "ok",
        endpoint: "peer-B",
        generation: 1,
      });
    }
  });

  it("Astra Issue 1 regression: peer that failed initial probe is never read/settled unverified, and misbound peer on retry is rejected without freeze", async () => {
    const prefix = "astra-issue1-unverified-peer";
    const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
      onAfterPublishPlan() {
        throw new Error("PAUSE_AFTER_PUBLISH");
      },
    });
    await coord.initialize(dir({ a: file("v0") }));
    await writeUserWorkTree(wbA.client, dir({ a: file("A1") }), workPath);
    await assert.rejects(coord.scan(), /PAUSE_AFTER_PUBLISH/);

    // Commit ok(1) on L so L is ready to settle during partial-offline recovery
    const stInit = await coord.status();
    const channelCid = await currentChannelCid(statePath);
    const writeL = buildWriteEffectFromState(stInit.state!, "L");
    assert.equal(
      (await commitEndpointWrite(wbA.client, writeL, { workPath, receiptPath, channelCid })).applied,
      true,
    );

    // Proxy for R: first kernel.inspect fails (simulating unreachable), then routes to WRONG workbench wbA!
    let failFirstProbe = true;
    let misboundSnapshotReads = 0;
    const flakyMisboundClientR = new Proxy(wbB.client, {
      get(target, prop, receiver) {
        if (prop === "endpoint") return target.endpoint;
        if (prop === "kernel") {
          return new Proxy(target.kernel, {
            get(kTarget, kProp, kReceiver) {
              if (kProp === "inspect") {
                return async (...args: Parameters<KernelClient["kernel"]["inspect"]>) => {
                  if (failFirstProbe) {
                    failFirstProbe = false;
                    throw new Error("SIMULATED_INITIAL_PROBE_FAILURE");
                  }
                  // Subsequent probe returns WRONG physical workbench (wbA's deviceId!)
                  return wbA.client.kernel.inspect(...args);
                };
              }
              return Reflect.get(kTarget, kProp, kReceiver);
            },
          });
        }
        if (prop === "content") {
          return new Proxy(target.content, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === "inspect") {
                return async (...args: Parameters<KernelClient["content"]["inspect"]>) => {
                  misboundSnapshotReads += 1;
                  return wbA.client.content.inspect(...args);
                };
              }
              return Reflect.get(cTarget, cProp, cReceiver);
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const partialCoord = new LocalSyncCoordinator({
      coordinatorClient: wbC.client,
      statePath,
      L: { id: "peer-A", client: wbA.client, workPath, receiptPath },
      R: { id: "peer-B", client: flakyMisboundClientR, workPath, receiptPath },
    });

    // Pass 1: R fails initial probe -> L settles cleanly, R is NEVER read unverified, throws probe error
    await assert.rejects(partialCoord.recover(), /SIMULATED_INITIAL_PROBE_FAILURE/);
    assert.equal(misboundSnapshotReads, 0, "Unverified peer must never be read during recovery");
    const stMid = await coord.status();
    assert.equal(stMid.frozenReason, null);
    assert.deepEqual(stMid.pendingUnsettled, ["R"]);
    assert.deepEqual(stMid.state?.receipts.L, { kind: "ok", endpoint: "peer-A", generation: 1 });

    // Pass 2: Misbound workbench is now readable on R -> rejected by topology check, NO freeze, NO settlement!
    await assert.rejects(partialCoord.recover(), /topology mismatch|distinct workbench identities/);
    assert.equal(misboundSnapshotReads, 0);
    const stAfter = await coord.status();
    assert.equal(stAfter.frozenReason, null);
    assert.deepEqual(stAfter.pendingUnsettled, ["R"]);
  });

  it("Astra Issue 3 regression: corrupted persisted topology JSON (null deviceId / malformed) rejects partial-offline recovery", async () => {
    const prefix = "astra-issue3-corrupt-topology";
    const { coord, statePath, workPath, receiptPath } = makeCoordinator(prefix, {
      onAfterPublishPlan() {
        throw new Error("PAUSE_AFTER_PUBLISH");
      },
    });
    await coord.initialize(dir({ a: file("v0") }));
    await writeUserWorkTree(wbA.client, dir({ a: file("A1") }), workPath);
    await assert.rejects(coord.scan(), /PAUSE_AFTER_PUBLISH/);

    const stBefore = await coord.status();
    const channelPath = `${statePath}.sync-channel`;
    const chBefore = await readChannel(wbC.client, channelPath);
    assert.ok(chBefore);

    // Corrupt persisted topology record on C by setting offline rightId (index 5) to null while keeping valid leftId (index 3)
    const parsed = JSON.parse(chBefore.value.topology) as unknown[];
    const corruptTopology = JSON.stringify([
      parsed[0], parsed[1], parsed[2], parsed[3], parsed[4], null, parsed[6],
    ]);
    await rotateChannel(wbC.client, channelPath, chBefore.cid, {
      token: chBefore.value.token,
      isolated: false,
      topology: corruptTopology,
    });

    await wbB.stop();
    try {
      const fresh = makeCoordinator(prefix).coord;
      await assert.rejects(fresh.recover(), /topology mismatch/);
      // State must remain untouched and unsettled
      const stAfter = await fresh.status();
      assert.equal(stAfter.stateCid, stBefore.stateCid);
      assert.deepEqual(stAfter.pendingUnsettled, ["L", "R"]);
    } finally {
      await wbB.restart();
    }
  });
});
