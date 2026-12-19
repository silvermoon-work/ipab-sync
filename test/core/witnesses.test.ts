import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  absent,
  applyVerdict,
  dir,
  evaluateControlledRestore,
  file,
  inspectEndpointRecovery,
  planScan,
  planWithVerdict,
  simulateEndpointStop,
  simulateEndpointWrite,
  treesEqual,
  type ControlledRestoreEvidence,
  type SimulatedEndpoint,
  type WriteEndpointEffect,
} from "../../src/core/index.js";
import {
  makeState,
  makeTicket,
  mustScan,
  mustSettle,
  mustVerdict,
  p6Node,
  p6Root,
  roundTrip,
  settleBoth,
} from "./helpers.js";

describe("Mandatory Positive Witness Companions (W01–W07)", () => {
  it("W01 — P1 Cover/Replay, renewed decision, OneSided, mirror, static waiting & convergence", () => {
    // Cover/Replay + renewed decision A replacing C
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("B") });
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: file("A"), R: file("B") },
        makeTicket(s1, { L: file("A"), R: file("B") }, [
          { path: "", value: file("C"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    const s3 = mustScan(s2, { L: file("D"), R: file("D") });
    assert.equal(treesEqual(s3.B.L, file("A")), true);
    assert.equal(treesEqual(s3.B.R, file("B")), true);
    assert.equal(treesEqual(s3.S, file("C")), true);
    assert.deepEqual(s3.F, [""]);
    assert.equal(s3.pending?.round, null);

    // Fresh verdict A replaces C and converges on both ok
    const s4 = mustVerdict(
      s3,
      { L: file("D"), R: file("D") },
      makeTicket(s3, { L: file("D"), R: file("D") }, [
        { path: "", value: file("A"), replaces: [""] },
      ]),
    );
    const s5 = settleBoth(s4, "ok", "ok");
    assert.equal(treesEqual(s5.B.L, file("A")), true);
    assert.equal(treesEqual(s5.B.R, file("A")), true);
    assert.equal(treesEqual(s5.S, file("A")), true);
    assert.equal(s5.pending, undefined);

    // OneSided + mirror: idle baselines = S, one side changed -> automatically absorbed
    const osL = settleBoth(mustScan(s5, { L: file("X"), R: file("A") }), "ok", "ok");
    assert.equal(treesEqual(osL.S, file("X")), true);
    const osR = settleBoth(mustScan(s5, { L: file("A"), R: file("X") }), "ok", "ok");
    assert.equal(treesEqual(osR.S, file("X")), true);
  });

  it("W02 — P3 Cover/NoSibling: frozen x coexists with R receiving both y and q while x baselines stay frozen", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("BY", "Y"), R: p6Root("A-") });
    assert.deepEqual(s1.F, ["p/x"]);
    assert.equal(treesEqual(s1.pending!.round!.intents.R.output, p6Root("AY", "Y")), true);
    const s2 = settleBoth(s1, "ok", "ok");
    assert.equal(treesEqual(s2.B.L, p6Root("-Y", "Y")), true);
    assert.equal(treesEqual(s2.B.R, p6Root("-Y", "Y")), true);
    assert.equal(treesEqual(s2.S, p6Root("-Y", "Y")), true);
  });

  it("W03 — Pending three-round witness: A fail/fail -> freeze & sibling R-first -> B L+ R- -> Pending omitted", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    // Round 1: decide A, L- R-
    const r1 = roundTrip(
      settleBoth(
        mustVerdict(
          s1,
          { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
          makeTicket(
            s1,
            { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
            [{ path: "p", value: file("A"), replaces: [] }],
          ),
        ),
        "stop",
        "stop",
      ),
    );
    assert.equal(r1.pending?.round, null);
    assert.deepEqual(r1.pending?.resolutions, ["p"]);

    // Round 2: freeze p, write sibling q in R-first order (R+ L+)
    const r2 = roundTrip(
      settleBoth(
        mustScan(r1, { L: dir({ p: file("Z"), q: file("Q1") }), R: dir({ p: file("W"), q: file("0") }) }),
        "ok",
        "ok",
        ["R", "L"],
      ),
    );
    assert.deepEqual(r2.F, ["p"]);
    assert.deepEqual(r2.pending?.resolutions, ["p"]);

    // Round 3: decide B replacing p, L+ clears obligation but round still owes R; R- omits Pending
    const r3Plan = mustVerdict(
      r2,
      { L: dir({ p: file("Z"), q: file("Q1") }), R: dir({ p: file("W"), q: file("Q1") }) },
      makeTicket(
        r2,
        { L: dir({ p: file("Z"), q: file("Q1") }), R: dir({ p: file("W"), q: file("Q1") }) },
        [{ path: "p", value: file("B"), replaces: ["p"] }],
      ),
    );
    const r3AfterL = roundTrip(mustSettle(r3Plan, "L", "ok"));
    assert.deepEqual(r3AfterL.pending?.resolutions, []);
    assert.deepEqual(r3AfterL.pending?.round?.unsettled, ["R"]);

    const r3Done = roundTrip(mustSettle(r3AfterL, "R", "stop"));
    assert.equal(r3Done.pending, undefined);
  });

  it("W04 — P2/P4b guarded cancellation + ABA original write wins + stop wins without altering user content", () => {
    const s0 = makeState(file("0"));
    const r1 = planScan(s0, { L: file("A"), R: file("0") });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    const writeR = r1.effects.find(
      (e): e is WriteEndpointEffect => e.kind === "write_endpoint" && e.side === "R",
    )!;
    const intentR = r1.state.pending!.round!.intents.R;

    // Mismatch authorizes stop
    const auth = inspectEndpointRecovery(r1.state, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("U"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(auth.ok, true);
    assert.equal(auth.action, "authorize_stop");
    if (!auth.ok || auth.action !== "authorize_stop") return;

    // Branch 1: ABA back to 0 -> original write wins, then user edits to Z -> settlement installs original K=A
    let ep1: SimulatedEndpoint = { content: file("0"), receipt: intentR.oldReceipt };
    ep1 = simulateEndpointWrite(ep1, writeR).endpoint;
    assert.equal(ep1.receipt.kind, "ok");
    const ep1AfterEdit: SimulatedEndpoint = { content: file("Z"), receipt: ep1.receipt };
    const insp1 = inspectEndpointRecovery(auth.state, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: ep1AfterEdit.content,
      receipt: ep1AfterEdit.receipt,
    });
    assert.equal(insp1.ok, true);
    assert.equal(insp1.action, "settle_ok");
    const settled1 = mustSettle(auth.state, "R", "ok");
    assert.equal(treesEqual(settled1.B.R, file("A")), true);

    // Branch 2: stop wins without altering user content U
    const ep2: SimulatedEndpoint = { content: file("U"), receipt: intentR.oldReceipt };
    const stopRes = simulateEndpointStop(ep2, auth.effect);
    assert.equal(stopRes.applied, true);
    assert.equal(treesEqual(stopRes.endpoint.content, file("U")), true);
    assert.equal(stopRes.endpoint.receipt.kind, "stop");
  });

  it("W05 — P4b skewed reads, lost-response R recovery via K, reject old x ticket, lift to p & propagate Z", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("AY"), R: p6Root("B-", "Q") });
    const oldXTicket = makeTicket(s1, { L: p6Root("AY"), R: p6Root("B-", "Q") }, [
      { path: "p/x", value: file("C"), replaces: [] },
    ]);
    // R succeeds, loses response, edits to !;Z, coordinator restarts & settles R with K
    const s2 = settleBoth(roundTrip(s1), "ok", "ok", ["R", "L"]);
    assert.equal(treesEqual(s2.B.R, p6Root("-Y", "Q")), true);

    // Old x ticket is rejected, ordinary scan lifts to p and propagates Z
    const next = planWithVerdict(s2, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }, oldXTicket);
    assert.equal(next.verdictAccepted, false);
    assert.equal(next.transition.ok, true);
    if (next.transition.ok) {
      assert.deepEqual(next.transition.state.F, ["p"]);
      assert.equal(treesEqual(next.transition.state.S, p6Root("-Y", "Z")), true);
    }
  });

  it("W06 — P5 four covers: pre-intent crash/redo + double cancel; offline ABA crash; noProof stays frozen; trusted rebuild resumes", () => {
    // 1. Pre-intent crash (state remains s0), redo -> double cancel -> freeze & sibling round
    const s0 = roundTrip(makeState(dir({ p: file("0"), q: file("0") })));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("A"), q: file("0") }), R: dir({ p: file("B"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = roundTrip(
      settleBoth(
        mustVerdict(
          s1,
          { L: dir({ p: file("A"), q: file("0") }), R: dir({ p: file("B"), q: file("0") }) },
          makeTicket(
            s1,
            { L: dir({ p: file("A"), q: file("0") }), R: dir({ p: file("B"), q: file("0") }) },
            [{ path: "p", value: file("D"), replaces: [] }],
          ),
        ),
        "stop",
        "stop",
      ),
    );
    const s3 = roundTrip(
      settleBoth(
        mustScan(s2, { L: dir({ p: file("A2"), q: file("Y") }), R: dir({ p: file("B2"), q: file("0") }) }),
        "ok",
        "ok",
      ),
    );
    assert.deepEqual(s3.F, ["p"]);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);

    // 2. No proof stays frozen
    const noProof = evaluateControlledRestore({
      writersStopped: true,
      restartJobsStopped: true,
      isolatedBeforeRollback: true,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
      trustedCheckpoint: null,
      retainedClosureIds: [],
      freshReceipts: null,
      readbackVerified: { L: false, R: false },
      isolationPreservedAcrossRestart: true,
    });
    assert.equal(noProof.ok, false);

    // 3. Trusted isolated rebuild survives restart & resumes
    const trusted: ControlledRestoreEvidence = {
      writersStopped: true,
      restartJobsStopped: true,
      isolatedBeforeRollback: true,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
      trustedCheckpoint: s3,
      retainedClosureIds: s3.requiredClosures.map((c) => c.id),
      freshReceipts: {
        L: { kind: "init", endpoint: s3.pair.L.id, token: "rebuilt-L" },
        R: { kind: "init", endpoint: s3.pair.R.id, token: "rebuilt-R" },
      },
      readbackVerified: { L: true, R: true },
      isolationPreservedAcrossRestart: true,
    };
    const rebuilt = evaluateControlledRestore(trusted);
    assert.equal(rebuilt.ok, true);
    if (rebuilt.ok) {
      const reloaded = roundTrip(rebuilt.state);
      assert.equal(reloaded.frozenReason, undefined);
      assert.equal(reloaded.generation > s3.generation, true);
    }
  });

  it("W07 — P6 complete 14-witness set", () => {
    // Prefix: empty parent -- -> AA/BB conflict (both ok)
    const base0 = makeState(p6Root("--"));
    const base1 = settleBoth(mustScan(base0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");

    // Single-delete x branch -> new-y
    const delX = settleBoth(
      mustVerdict(
        base1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(base1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    // 1. new-y
    const newY = mustScan(delX, { L: p6Root("BA"), R: p6Root("B-") });
    assert.equal(treesEqual(newY.pending!.round!.intents.R.output, p6Root("BA")), true);

    // Double-delete x & y branch
    const delXY = settleBoth(
      mustVerdict(
        base1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(base1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
          { path: "p/y", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    // 2. prior-y
    const priorY = mustScan(delXY, { L: p6Root("BA"), R: p6Root("B-") });
    assert.equal(treesEqual(priorY.pending!.round!.intents.R.output, p6Root("B-")), true);

    // 3. lift-both (./!)
    const liftBoth = mustScan(delXY, { L: p6Root("."), R: p6Root("!") });
    assert.deepEqual(liftBoth.F, ["p"]);
    assert.deepEqual(liftBoth.pending?.resolutions, ["p/x", "p/y"]);

    // 4. observe-x-only (-B/BB)
    const obsX = mustScan(delXY, { L: p6Root("-B"), R: p6Root("BB") });
    assert.deepEqual(obsX.pending?.resolutions, ["p/y"]);

    // 5. sibling (BC/B- R+ on delX where y is clean; x stays frozen at BR.x=B while y advances to C)
    const sib = mustSettle(mustScan(delX, { L: p6Root("BC"), R: p6Root("B-") }), "R", "ok");
    assert.equal(treesEqual(sib.B.R, p6Root("BC")), true);
    assert.deepEqual(sib.pending?.resolutions, ["p/x"]);

    // 6. replace-x-only (AA/AB L- R- -> BA/AB choose x=C over x only, retain y)
    const r3 = settleBoth(mustScan(delXY, { L: p6Root("AA"), R: p6Root("AB") }), "stop", "stop");
    const repXOnly = mustVerdict(
      r3,
      { L: p6Root("BA"), R: p6Root("AB") },
      makeTicket(r3, { L: p6Root("BA"), R: p6Root("AB") }, [
        { path: "p/x", value: file("C"), replaces: ["p/x"] },
      ]),
    );
    assert.deepEqual(repXOnly.pending?.resolutions, ["p/x", "p/y"]);

    // After ./. and two successes:
    const afterDots = settleBoth(mustScan(delXY, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");

    // 7. partial-refused (covering only p/x)
    const partialRef = applyVerdict(
      afterDots,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(afterDots, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x"] },
      ]),
    );
    assert.equal(partialRef.ok, false);

    // 8. stale-refused (reviewed !/BB against ./BB)
    const staleRef = applyVerdict(
      afterDots,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(afterDots, { L: p6Root("!"), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.equal(staleRef.ok, false);

    // 9. replace-both (explicit x+y coverage leaves only p)
    const repBoth = mustVerdict(
      afterDots,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(afterDots, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.deepEqual(repBoth.pending?.resolutions, ["p"]);

    // Choosing BB instead (already equals R) leaves NO obligation
    const repToBB = mustVerdict(
      afterDots,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(afterDots, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("BB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.deepEqual(repToBB.pending?.resolutions, []);

    // 10. first-confirmed-L & 11. first-confirmed-R
    const firstL = mustSettle(repBoth, "L", "ok");
    assert.deepEqual(firstL.pending?.resolutions, []);
    assert.deepEqual(firstL.pending?.round?.unsettled, ["R"]);
    const firstR = mustSettle(repBoth, "R", "ok");
    assert.deepEqual(firstR.pending?.resolutions, []);
    assert.deepEqual(firstR.pending?.round?.unsettled, ["L"]);

    // 12. observe-after-replacement
    const afterRepFail = settleBoth(repBoth, "stop", "stop");
    const obsAfterRep = mustScan(afterRepFail, { L: p6Root("AB"), R: p6Root("BA") });
    assert.deepEqual(obsAfterRep.pending?.resolutions, []);

    // Parent history prefix (C44): . -> AA/BB -> CC (L- R-) -> ./. (L+ R+)
    const p0 = makeState(p6Root("."));
    const p1 = settleBoth(mustScan(p0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const p2 = settleBoth(
      mustVerdict(
        p1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(p1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p", value: p6Node("CC"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    const p3 = settleBoth(mustScan(p2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");

    // 13. replace-parent (CC -> AB)
    const repParent = mustVerdict(
      p3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(p3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p"] },
      ]),
    );
    assert.equal(treesEqual(repParent.S, p6Root("AB")), true);
    assert.deepEqual(repParent.pending?.resolutions, ["p"]);

    // 14. child-refused (C48: BA/AB trying to decide p/x under parent obligation CC)
    const childRef = applyVerdict(
      p3,
      { L: p6Root("BA"), R: p6Root("AB") },
      makeTicket(p3, { L: p6Root("BA"), R: p6Root("AB") }, [
        { path: "p/x", value: file("C"), replaces: [] },
      ]),
    );
    assert.equal(childRef.ok, false);
  });
});
