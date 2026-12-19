import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  absent,
  applyVerdict,
  canAdmitRound,
  deserializeState,
  dir,
  evaluateControlledRestore,
  file,
  inspectEndpointRecovery,
  planScan,
  publishStateCas,
  reconstructIntentOutputs,
  serializeState,
  settleEndpoint,
  treesEqual,
  validateClosures,
  type ControlledRestoreEvidence,
} from "../../src/core/index.js";
import {
  assertResolutionInvariants,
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

describe("Formal Counterexample Regressions — Persistence, Nested & Research Hazards (C27–C61)", () => {
  // --- Persistence & controlled recovery — all 14 variants (C27–C40) ---

  it("C27 — P5 Text: CID text alone without retained closures fails validateClosures", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = mustScan(s0, {
      L: dir({ p: file("A"), q: file("Y") }),
      R: dir({ p: file("B"), q: file("0") }),
    });
    const res = validateClosures(s1, new Set());
    assert.equal(res.ok, false);
    assert.ok(res.missing.length > 0);
  });

  it("C28 — P5 NoInputs: retaining only B/S without old receipts & E/O/K fails validateClosures", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = mustScan(s0, {
      L: dir({ p: file("A"), q: file("Y") }),
      R: dir({ p: file("B"), q: file("0") }),
    });
    const onlyBS = new Set(
      s1.requiredClosures
        .filter((c) => c.role === "baseline_L" || c.role === "baseline_R" || c.role === "target_S")
        .map((c) => c.id),
    );
    const res = validateClosures(s1, onlyBS);
    assert.equal(res.ok, false);
  });

  it("C29 — P5 NoK: omitting R's K fails validateClosures even in round 2 where K no longer aliases other roots", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("A"), q: file("Y") }), R: dir({ p: file("B"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = mustScan(s1, {
      L: dir({ p: file("A2"), q: file("Y") }),
      R: dir({ p: file("B2"), q: file("Y2") }),
    });
    const krRef = s2.requiredClosures.find((c) => c.role === "intent_K_R")!;
    const withoutKR = new Set(
      s2.requiredClosures.filter((c) => c.id !== krRef.id).map((c) => c.id),
    );
    const res = validateClosures(s2, withoutKR);
    assert.equal(res.ok, false);
    assert.ok(res.missing.includes(krRef.id));
  });

  it("C30 — P5 SplitPlan: hybrid image with active generation/round missing intents is rejected", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const raw = JSON.parse(serializeState(s1)) as Record<string, unknown>;
    (raw["pending"] as { round: { unsettled: string[] } }).round.unsettled = [];
    const res = deserializeState(JSON.stringify(raw));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "HYBRID_IMAGE");
  });

  it("C31 — P5 SplitSettle: clearing unsettled side without matching receipt/baseline consistency is rejected", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const s2 = mustSettle(s1, "L", "ok");
    // Corrupt: L removed from unsettled, but L receipt reverted to old init receipt
    const raw = JSON.parse(serializeState(s2)) as Record<string, unknown>;
    (raw["receipts"] as { L: unknown }).L = s0.receipts.L;
    const res = deserializeState(JSON.stringify(raw));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, "HYBRID_IMAGE");
  });

  it("C32 — P5 Output: success settlement installs K, never physical O under a freeze", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = mustScan(s0, {
      L: dir({ p: file("A"), q: file("Y") }),
      R: dir({ p: file("B"), q: file("0") }),
    });
    const s2 = mustSettle(s1, "R", "ok");
    assert.equal(treesEqual(s2.B.R, dir({ p: file("0"), q: file("Y") })), true);
    assert.equal(treesEqual(s2.B.R, s1.pending!.round!.intents.R.output), false);
  });

  it("C33 — P5 DropScope: p obligation survives double cancel and next-round freeze + sibling write", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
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
    assert.deepEqual(s2.pending?.resolutions, ["p"]);
    const s3 = roundTrip(
      settleBoth(
        mustScan(s2, { L: dir({ p: file("A2"), q: file("Y") }), R: dir({ p: file("B2"), q: file("0") }) }),
        "ok",
        "ok",
      ),
    );
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
    assert.equal(treesEqual(s3.S, dir({ p: file("D"), q: file("Y") })), true);
  });

  it("C34 & C35 — P5 WholeHead / BlindState: stale state publication CAS is rejected and cannot erase newer settlement", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const s2 = mustSettle(s1, "L", "ok");
    // Replaying s1 publication against s2 with expectedVersion=s0.version fails
    const blind = publishStateCas(s2, s0.version, s1);
    assert.equal(blind.ok, false);
    if (!blind.ok) assert.equal(blind.code, "STALE_STATE_VERSION");
    // Even passing s1.version against s2 fails
    const stale = publishStateCas(s2, s1.version, s1);
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.code, "STALE_STATE_VERSION");
  });

  it("C36–C40 — P5 Open, Queued, Cancel, StateOnly, GuessTrust: controlled restore rejects every unsafe shortcut", () => {
    const s0 = makeState(file("0"));
    const settled = settleBoth(mustScan(s0, { L: file("A"), R: file("0") }), "ok", "ok");
    const valid: ControlledRestoreEvidence = {
      writersStopped: true,
      restartJobsStopped: true,
      isolatedBeforeRollback: true,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
      trustedCheckpoint: settled,
      retainedClosureIds: settled.requiredClosures.map((c) => c.id),
      freshReceipts: {
        L: { kind: "init", endpoint: settled.pair.L.id, token: "fresh-L" },
        R: { kind: "init", endpoint: settled.pair.R.id, token: "fresh-R" },
      },
      readbackVerified: { L: true, R: true },
      isolationPreservedAcrossRestart: true,
    };

    // C36 Open: rollback before isolation
    assert.equal(
      evaluateControlledRestore({ ...valid, isolatedBeforeRollback: false }).ok,
      false,
    );
    // C37 Queued: writes queue not drained
    assert.equal(
      evaluateControlledRestore({
        ...valid,
        queuesDrainedBeforeRollback: { writes: false, cancels: true, statePubs: true },
      }).ok,
      false,
    );
    // C38 Cancel: cancels queue not drained
    assert.equal(
      evaluateControlledRestore({
        ...valid,
        queuesDrainedBeforeRollback: { writes: true, cancels: false, statePubs: true },
      }).ok,
      false,
    );
    // C39 StateOnly: coordinator channel not isolated or statePubs not drained
    assert.equal(
      evaluateControlledRestore({
        ...valid,
        channelsIsolated: { L: true, R: true, coordinator: false },
      }).ok,
      false,
    );
    assert.equal(
      evaluateControlledRestore({
        ...valid,
        queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: false },
      }).ok,
      false,
    );
    // C40 GuessTrust: no independent settled checkpoint
    assert.equal(
      evaluateControlledRestore({ ...valid, trustedCheckpoint: null }).ok,
      false,
    );
  });

  // --- Nested obligations — all 14 variants (C41–C54) ---

  function setupDoubleDelete() {
    const s0 = makeState(p6Root("--"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    return settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
          { path: "p/y", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
  }

  it("C41, C42, C43 — P6 lift, missing, disjoint: parent freeze/absence preserves child obligations & cross-collection overlap", () => {
    const s2 = setupDoubleDelete();
    // Both endpoints have absent or file parent: ./! -> lifts F to p, child deletions NOT observed!
    const s3 = mustScan(s2, { L: p6Root("."), R: p6Root("!") });
    assert.deepEqual(s3.F, ["p"]);
    assert.deepEqual(s3.pending?.resolutions, ["p/x", "p/y"]);
    assertResolutionInvariants(s3);
  });

  it("C44 — P6 split: absent p -> AA/BB -> decide CC -> both fail -> --/-- keeps p frozen & CC protected", () => {
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p", value: p6Node("CC"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    const s3 = mustScan(s2, { L: p6Root("--"), R: p6Root("--") });
    assert.deepEqual(s3.F, ["p"]);
    assert.equal(treesEqual(s3.S, p6Root("CC")), true);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
  });

  it("C45, C46, C47, C49, C51 — P6 old-s, implicit, stale, old-scopes, no-round", () => {
    const s2 = setupDoubleDelete();
    const s3 = settleBoth(mustScan(s2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");

    // C46 implicit: parent choice covering only p/x is rejected
    const partial = applyVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x"] },
      ]),
    );
    assert.equal(partial.ok, false);
    if (!partial.ok) assert.equal(partial.code, "INVALID_COVERAGE");

    // C47 stale: ticket recorded !/BB while current pair is ./BB -> rejected
    const stale = applyVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("!"), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.code, "STALE_VERDICT");

    // C45 old-s, C49 old-scopes, C51 no-round: valid replacement installs new S, removes x/y, installs p, AND creates complete active round
    const s4 = mustVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.equal(treesEqual(s4.S, p6Root("AB")), true);
    assert.deepEqual(s4.pending?.resolutions, ["p"]);
    assert.ok(s4.pending?.round);
    assert.deepEqual(s4.pending?.round?.unsettled, ["L", "R"]);
  });

  it("C48 — P6 child: unauthorized child x choice under unobserved parent CC with BA/AB inputs is rejected", () => {
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p", value: p6Node("CC"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    const s3 = settleBoth(mustScan(s2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");
    const bad = applyVerdict(
      s3,
      { L: p6Root("BA"), R: p6Root("AB") },
      makeTicket(s3, { L: p6Root("BA"), R: p6Root("AB") }, [
        { path: "p/x", value: file("C"), replaces: [] },
      ]),
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "UNAUTHORIZED_SCOPE");
  });

  it("C50, C52, C53, C54 — P6 any-ok, first, block, wrong-root", () => {
    const s2 = setupDoubleDelete();
    // C50 any-ok: parent-freeze ./. successes do NOT clear p/x or p/y
    const s3 = settleBoth(mustScan(s2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");
    assert.deepEqual(s3.pending?.resolutions, ["p/x", "p/y"]);
    // C53 block: resolutions-only state admits next round
    assert.equal(canAdmitRound(s3), true);

    // C52 first: L confirms parent AB while R pending (and mirrored R first)
    const s4 = mustVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    const lFirst = mustSettle(s4, "L", "ok");
    assert.deepEqual(lFirst.pending?.resolutions, []);
    assert.deepEqual(lFirst.pending?.round?.unsettled, ["R"]);
    assert.equal(canAdmitRound(lFirst), false);

    const rFirst = mustSettle(s4, "R", "ok");
    assert.deepEqual(rFirst.pending?.resolutions, []);
    assert.deepEqual(rFirst.pending?.round?.unsettled, ["L"]);
    assert.equal(canAdmitRound(rFirst), false);

    // C54 wrong-root: reload recovers target from S (not BL!)
    const reloaded = roundTrip(s4);
    assert.equal(treesEqual(reloaded.S, p6Root("AB")), true);
    assert.equal(treesEqual(reloaded.B.L, p6Root(".")), true);
    assert.deepEqual(reloaded.pending?.resolutions, ["p"]);
  });

  // --- Additional research hazards & corrected-oracle regressions (C55–C61) ---

  it("C55 — paired histories: identical BL/BR/S/F but whole-parent vs child-only obligation diverge cleanly", () => {
    // History A: whole-parent decision to empty dir "--"
    const a0 = makeState(p6Root("."));
    const a1 = settleBoth(mustScan(a0, { L: p6Root("A-"), R: p6Root("B-") }), "ok", "ok");
    assert.deepEqual(a1.F, ["p"]);
    const a2 = settleBoth(
      mustVerdict(
        a1,
        { L: p6Root("A-"), R: p6Root("B-") },
        makeTicket(a1, { L: p6Root("A-"), R: p6Root("B-") }, [
          { path: "p", value: p6Node("--"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );

    // History B: child-only decision to delete x
    const b0 = makeState(p6Root("--"));
    const b1 = settleBoth(mustScan(b0, { L: p6Root("A-"), R: p6Root("B-") }), "ok", "ok");
    assert.deepEqual(b1.F, ["p/x"]);
    const b2 = settleBoth(
      mustVerdict(
        b1,
        { L: p6Root("A-"), R: p6Root("B-") },
        makeTicket(b1, { L: p6Root("A-"), R: p6Root("B-") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );

    // Same BL, BR, S, F!
    assert.equal(treesEqual(a2.B.L, b2.B.L), true);
    assert.equal(treesEqual(a2.B.R, b2.B.R), true);
    assert.equal(treesEqual(a2.S, b2.S), true);
    assert.deepEqual(a2.F, b2.F);

    // Next scan D(A,Y) / D(B,-):
    // History A MUST freeze p and keep empty dir "--"
    const a3 = mustScan(a2, { L: p6Root("AY"), R: p6Root("B-") });
    assert.deepEqual(a3.F, ["p"]);
    assert.equal(treesEqual(a3.S, p6Root("--")), true);

    // History B MUST descend, keep x frozen (or merge y=Y cleanly) -> wait: in B, BL.x=A, BR.x=B, S.x=-, L.x=A, R.x=B -> localL=S.x=-, localR=S.x=-, so x merges to - AND y merges to Y -> D(-,Y) with NO conflict!
    const b3 = mustScan(b2, { L: p6Root("AY"), R: p6Root("B-") });
    assert.deepEqual(b3.F, []);
    assert.equal(treesEqual(b3.S, p6Root("-Y")), true);
  });

  it("C56 — recovery read is NOT a planning observation and cannot clear obligations", () => {
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = mustVerdict(
      s1,
      { L: p6Root("AA"), R: p6Root("BB") },
      makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
        { path: "p", value: p6Node("CC"), replaces: [] },
      ]),
    );
    // Recovery read sees CC on L with old receipt -> mismatch authorizes stop, does NOT clear obligation!
    const insp = inspectEndpointRecovery(s2, {
      side: "L",
      endpoint: s2.pair.L.id,
      path: s2.pair.L.path,
      content: p6Root("CC"),
      receipt: s2.pending!.round!.intents.L.oldReceipt,
    });
    assert.equal(insp.ok, true);
    if (insp.ok) assert.deepEqual(insp.state.pending?.resolutions, ["p"]);
  });

  it("C57 — compression: missing mask or version rejects O/K reconstruction", () => {
    const res = reconstructIntentOutputs({
      B: { L: file("0"), R: file("0") },
      S: file("A"),
      E: { L: file("A"), R: file("0") },
      expectedPlanVersion: "m1-v1",
    });
    assert.equal(res.ok, false);
  });

  it("C58 — P6 corrected sibling oracle (new-y vs prior-y) on identical BA/B- inputs", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");

    // Branch (a): delete ONLY x (y stays frozen at -)
    const a2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    // Wait: in Branch (a), y was NOT decided so y stayed frozen (BL.y=-, BR.y=-, S.y=-).
    // Now BA/B-: L has y=A (new!), R has y=- (unchanged from BR.y=-) -> R receives BA!
    const a3 = mustScan(a2, { L: p6Root("BA"), R: p6Root("B-") });
    assert.equal(treesEqual(a3.pending!.round!.intents.R.output, p6Root("BA")), true);

    // Branch (b): delete BOTH x and y (BL.y=A, BR.y=B, S.y=-)
    const b2 = setupDoubleDelete();
    // Now BA/B-: L has y=A (equals BL.y=A -> unchanged, localL=-), R has y=- (equals S.y=-) -> R receives B-!
    const b3 = mustScan(b2, { L: p6Root("BA"), R: p6Root("B-") });
    assert.equal(treesEqual(b3.pending!.round!.intents.R.output, p6Root("B-")), true);
  });

  it("C59 — P6 sibling & replace-x-only: clean y=C propagates while x frozen; replacing x=C keeps y deletion owed", () => {
    // sibling: only x deleted (y is clean at -), BC/B- -> y=C is new on L, x still frozen/owed -> R receives BC while p/x stays owed
    const d0 = makeState(p6Root("--"));
    const d1 = settleBoth(mustScan(d0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const delXOnly = settleBoth(
      mustVerdict(
        d1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(d1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    const sib = mustScan(delXOnly, { L: p6Root("BC"), R: p6Root("B-") });
    assert.deepEqual(sib.F, ["p/x"]);
    assert.equal(treesEqual(sib.pending!.round!.intents.R.output, p6Root("BC")), true);
    const sibAfterR = mustSettle(sib, "R", "ok");
    assert.deepEqual(sibAfterR.pending?.resolutions, ["p/x"]);

    // replace-x-only: double delete -> AA/AB (two fails) -> BA/AB choosing x=C replacing ["p/x"] keeps p/y!
    const s2 = setupDoubleDelete();
    const r3 = settleBoth(mustScan(s2, { L: p6Root("AA"), R: p6Root("AB") }), "stop", "stop");
    assert.deepEqual(r3.F, ["p/x"]);
    const r4 = mustVerdict(
      r3,
      { L: p6Root("BA"), R: p6Root("AB") },
      makeTicket(r3, { L: p6Root("BA"), R: p6Root("AB") }, [
        { path: "p/x", value: file("C"), replaces: ["p/x"] },
      ]),
    );
    assert.deepEqual(r4.pending?.resolutions, ["p/x", "p/y"]);
  });

  it("C60 — P6 five-round witness: -- -> AA/BB -> delete x -> ./. freeze -> ./BB parent AB replaces x -> AB/BA clears", () => {
    const s0 = makeState(p6Root("--"));
    // Round 1: AA/BB, both succeed
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    assert.deepEqual(s1.F, ["p/x", "p/y"]);
    // Round 2: delete x only, both fail
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    assert.deepEqual(s2.pending?.resolutions, ["p/x"]);
    // Round 3: ./. with parent freeze, both succeed -> p/x NOT cleared!
    const s3 = settleBoth(mustScan(s2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");
    assert.deepEqual(s3.F, ["p"]);
    assert.deepEqual(s3.pending?.resolutions, ["p/x"]);
    // Round 4: ./BB valid parent AB explicitly replaces ["p/x"], both fail -> p owed
    const s4 = settleBoth(
      mustVerdict(
        s3,
        { L: p6Root("."), R: p6Root("BB") },
        makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
          { path: "p", value: p6Node("AB"), replaces: ["p/x"] },
        ]),
      ),
      "stop",
      "stop",
    );
    assert.deepEqual(s4.pending?.resolutions, ["p"]);
    // Round 5: AB/BA planning observation clears p
    const s5 = mustScan(s4, { L: p6Root("AB"), R: p6Root("BA") });
    assert.deepEqual(s5.pending?.resolutions, []);
  });

  it("C61 — review/admission negative edges: malformed receipt, stale-round same-root verdict, wrong endpoint", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    // Wrong endpoint in settleEndpoint
    const wrongEp = settleEndpoint(s1, {
      side: "L",
      generation: s1.generation,
      endpoint: "wrong-endpoint",
      path: "/work",
      receipt: { kind: "ok", endpoint: "wrong-endpoint", generation: s1.generation },
    });
    assert.equal(wrongEp.ok, false);
    if (!wrongEp.ok) assert.equal(wrongEp.code, "ENDPOINT_MISMATCH");

    // Wrong generation receipt in recovery inspection freezes
    const badGen = inspectEndpointRecovery(s1, {
      side: "L",
      endpoint: s1.pair.L.id,
      path: s1.pair.L.path,
      content: file("A"),
      receipt: { kind: "ok", endpoint: s1.pair.L.id, generation: 999 },
    });
    assert.equal(badGen.ok, false);
    assert.equal(badGen.action, "freeze");

    const roots = { L: p6Root("AA"), R: p6Root("BB") };
    const conflicted = settleBoth(mustScan(makeState(p6Root(".")), roots), "ok", "ok");
    const ticket = makeTicket(conflicted, roots, [{ path: "p", value: p6Node("CC"), replaces: [] }]);
    const repeated = roundTrip(settleBoth(mustScan(conflicted, roots), "ok", "ok"));
    assert.equal(applyVerdict(repeated, roots, ticket).ok, false);
    const adopted = mustVerdict(repeated, roots, makeTicket(repeated, roots, ticket.choices));
    const intent = adopted.pending!.round!.intents.L;
    const evidence = { side: "L" as const, endpoint: intent.endpoint, path: intent.path, receipt: intent.oldReceipt };
    const transient = inspectEndpointRecovery(adopted, { ...evidence, content: p6Root("CC") });
    assert.equal(transient.action, "authorize_stop");
    const unchanged = inspectEndpointRecovery(roundTrip(transient.state), { ...evidence, content: roots.L });
    assert.equal(unchanged.action, "retry_write");
    const missed = roundTrip(settleBoth(unchanged.state, "stop", "stop"));
    assert.deepEqual(missed.pending?.resolutions, ["p"]);
    assert.deepEqual(missed.S, p6Root("CC"));
  });
});
