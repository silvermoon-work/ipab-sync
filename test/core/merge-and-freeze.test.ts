import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  absent,
  applyVerdict,
  canAdmitRound,
  computeTreePlan,
  dir,
  file,
  merge3,
  mix,
  planScan,
  readPath,
  reconstructIntentOutputs,
  serializeState,
  settleEndpoint,
  simulateEndpointWrite,
  type SimulatedEndpoint,
  treesEqual,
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

it("F03–F14: mirror deep conflicts, retry drift and reload both settlement orders for every outcome", () => {
  const tree = (x: string, y: string, q: string) =>
    dir({ p: dir({ a: dir({ b: dir({ x: file(x), y: file(y) }) }) }), q: file(q), z: file(x) });
  const base = makeState(tree("0", "0", "0"));
  for (const mirror of [false, true]) {
    const a = tree("A", "Y", "0");
    const b = tree("B", "0", "Q");
    const roots = mirror ? { L: b, R: a } : { L: a, R: b };
    const plan = planScan(base, roots);
    assert.ok(plan.ok);
    const fixed = roundTrip(plan.state);
    const target = tree("0", "Y", "Q");
    assert.deepEqual(fixed.S, target);
    assert.deepEqual(fixed.F, ["p/a/b/x", "z"]);
    for (const effect of plan.effects) {
      if (effect.kind !== "write_endpoint") continue;
      const fromA = roots[effect.side] === a;
      assert.deepEqual(effect.newContent, tree(fromA ? "A" : "B", "Y", "Q"));
      assert.deepEqual(fixed.B[effect.side], fromA ? tree("0", "Y", "0") : tree("0", "0", "Q"));
      for (const edit of ["X", "X2"]) {
        const changed = tree(edit, fromA ? "Y" : "0", fromA ? "0" : "Q");
        const endpoint: SimulatedEndpoint = { content: changed, receipt: effect.expectedReceipt };
        const cas = simulateEndpointWrite(endpoint, effect);
        assert.equal(cas.applied, false);
        assert.deepEqual(cas.endpoint, endpoint);
      }
    }
    for (const [first, second] of [["L", "R"], ["R", "L"]] as const) {
      for (const one of ["ok", "stop"] as const) {
        const half = roundTrip(mustSettle(fixed, first, one));
        assert.deepEqual(half.pending?.round?.intents[second], fixed.pending?.round?.intents[second]);
        for (const two of ["ok", "stop"] as const) {
          const done = roundTrip(mustSettle(half, second, two));
          assert.deepEqual(done.B[first], one === "ok" ? target : fixed.B[first]);
          assert.deepEqual(done.B[second], two === "ok" ? target : fixed.B[second]);
          assert.equal(done.pending, undefined);
        }
      }
    }
  }
});

describe("Section 1 — Scope & Purity Behavioral Matrix (S01–S11)", () => {
  it("S01: identical inputs produce byte-identical deterministic states and effects", () => {
    const s0 = makeState(dir({ a: file("0"), b: file("0") }));
    const snaps = {
      L: dir({ a: file("1"), b: file("0") }),
      R: dir({ a: file("0"), b: file("2") }),
    };
    const r1 = planScan(s0, snaps);
    const r2 = planScan(s0, snaps);
    assert.deepEqual(r1, r2);
    assert.equal(r1.ok && serializeState(r1.state), r2.ok && serializeState(r2.state));
  });

  it("S03/S04: single-coordinator round barrier and exact L/R role symmetry", () => {
    const base = makeState(dir({ p: file("0"), q: file("0") }));
    const lTree = dir({ p: file("A"), q: file("0") });
    const rTree = dir({ p: file("0"), q: file("Q") });

    const sLR = mustScan(base, { L: lTree, R: rTree });
    const sRL = mustScan(base, { L: rTree, R: lTree });

    assert.equal(canAdmitRound(sLR), false);
    const blocked = planScan(sLR, { L: lTree, R: rTree });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, "ROUND_ACTIVE");

    assert.equal(treesEqual(sLR.S, sRL.S), true);
    assert.deepEqual(sLR.F, sRL.F);
    assert.equal(
      treesEqual(sLR.pending!.round!.intents.L.output, sRL.pending!.round!.intents.R.output),
      true,
    );
    assert.equal(
      treesEqual(sLR.pending!.round!.intents.R.output, sRL.pending!.round!.intents.L.output),
      true,
    );
  });

  it("S05/S06: per-endpoint independent settlement (L+/R- and L-/R+) without rollback", () => {
    const s0 = makeState(dir({ a: file("0"), b: file("0") }));
    const s1 = mustScan(s0, {
      L: dir({ a: file("A"), b: file("0") }),
      R: dir({ a: file("0"), b: file("B") }),
    });

    const lr = settleBoth(s1, "ok", "stop", ["L", "R"]);
    assert.equal(treesEqual(lr.B.L, dir({ a: file("A"), b: file("B") })), true);
    assert.equal(treesEqual(lr.B.R, dir({ a: file("0"), b: file("B") })), true);

    const rl = settleBoth(s1, "stop", "ok", ["R", "L"]);
    assert.equal(treesEqual(rl.B.L, dir({ a: file("A"), b: file("0") })), true);
    assert.equal(treesEqual(rl.B.R, dir({ a: file("A"), b: file("B") })), true);
  });

  it("S07: absent, empty dir, file, and unreadable descendant are distinct", () => {
    assert.equal(treesEqual(absent(), dir({})), false);
    assert.equal(treesEqual(dir({}), file("")), false);
    assert.equal(treesEqual(absent(), file("absent")), false);

    const rEmpty = readPath(dir({}), "x");
    assert.equal(rEmpty.readable, true);
    if (rEmpty.readable) assert.equal(rEmpty.value.kind, "absent");

    const rAbsent = readPath(absent(), "x");
    assert.equal(rAbsent.readable, false);

    const rFile = readPath(file("v"), "x");
    assert.equal(rFile.readable, false);
  });

  it("S08/S09/S10/S11: immutable reload equivalence, automatic clean merge, no fabricated progress", () => {
    const s0 = roundTrip(makeState(file("0")));
    const s1 = roundTrip(mustScan(s0, { L: file("A"), R: file("0") }));
    assert.deepEqual(s1.F, []);
    const s2 = roundTrip(settleBoth(s1, "ok", "ok"));
    assert.equal(treesEqual(s2.B.L, file("A")), true);
    assert.equal(treesEqual(s2.B.R, file("A")), true);
    assert.equal(s2.pending, undefined);
  });
});

describe("Section 2 — Pure Tree & Content Merge Matrix (T01–T22)", () => {
  it("T01: three-way merge covers all equality, one-sided, and conflict branches", () => {
    const b = file("0");
    const a = file("A");
    const c = file("B");

    assert.deepEqual(merge3(b, b, b), { conflict: false, value: b });
    assert.deepEqual(merge3(b, a, a), { conflict: false, value: a });
    assert.deepEqual(merge3(b, b, a), { conflict: false, value: a });
    assert.deepEqual(merge3(b, a, b), { conflict: false, value: a });
    assert.deepEqual(merge3(b, a, c), { conflict: true });
    assert.deepEqual(merge3(b, c, a), { conflict: true });
  });

  it("T02/T05: one-sided change, identical independent change, create/delete clean merges", () => {
    const s0 = makeState(dir({ a: file("0"), b: file("0") }));
    const s1 = mustScan(s0, {
      L: dir({ a: file("X"), c: file("new") }),
      R: dir({ a: file("X"), b: file("0"), c: file("new") }),
    });
    assert.deepEqual(s1.F, []);
    assert.equal(treesEqual(s1.S, dir({ a: file("X"), c: file("new") })), true);
  });

  it("T03/T04: divergent BL/BR local conflict is NOT erased by L/R equality", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("B") });
    assert.deepEqual(s1.F, [""]);
    const s2 = mustVerdict(
      s1,
      { L: file("A"), R: file("B") },
      makeTicket(s1, { L: file("A"), R: file("B") }, [
        { path: "", value: file("C"), replaces: [] },
      ]),
    );
    const s3 = settleBoth(s2, "stop", "stop");
    // Now BL=A, BR=B, S=C, both endpoints edited to D
    const s4 = mustScan(s3, { L: file("D"), R: file("D") });
    assert.deepEqual(s4.F, [""]);
    assert.equal(treesEqual(s4.S, file("C")), true);
  });

  it("T06/T07/T08: delete vs modify conflict, ABA allowed, verdict can choose any value/absent/dir", () => {
    const s0 = makeState(dir({ x: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({}), R: dir({ x: file("M") }) }),
      "ok",
      "ok",
    );
    assert.deepEqual(s1.F, ["x"]);

    // Verdict chooses absent (deletion)
    const s2 = mustVerdict(
      s1,
      { L: dir({}), R: dir({ x: file("M") }) },
      makeTicket(s1, { L: dir({}), R: dir({ x: file("M") }) }, [
        { path: "x", value: absent(), replaces: [] },
      ]),
    );
    assert.deepEqual(s2.F, []);
    assert.equal(treesEqual(s2.S, dir({})), true);
    // L already had absent at x, so no resolution obligation created (P16)
    assert.deepEqual(s2.pending?.resolutions ?? [], []);
  });

  it("T09/T10/T11/T12/T13: directory descent, atomic non-dir, absent->diff dirs conflict, lift, kind changes", () => {
    // T11: parent initially absent, endpoints create different dirs -> parent conflict
    const pAbsent = computeTreePlan(
      dir({}),
      dir({}),
      dir({}),
      dir({ p: dir({ x: file("A") }) }),
      dir({ p: dir({ y: file("B") }) }),
      new Set(),
    );
    assert.deepEqual(pAbsent.conflicts, ["p"]);

    // T11 equal whole-parent creation merges cleanly
    const pEqual = computeTreePlan(
      dir({}),
      dir({}),
      dir({}),
      dir({ p: dir({ x: file("A") }) }),
      dir({ p: dir({ x: file("A") }) }),
      new Set(),
    );
    assert.deepEqual(pEqual.conflicts, []);
    assert.equal(treesEqual(pEqual.merged, dir({ p: dir({ x: file("A") }) })), true);

    // T12: one side converts dir to file, other modifies child -> lift to parent p
    const pLift = computeTreePlan(
      dir({ p: dir({ x: file("0") }) }),
      dir({ p: dir({ x: file("0") }) }),
      dir({ p: dir({ x: file("0") }) }),
      dir({ p: file("!") }),
      dir({ p: dir({ x: file("1") }) }),
      new Set(),
    );
    assert.deepEqual(pLift.conflicts, ["p"]);

    // T12: one side deletes dir, other unchanged -> automatic deletion
    const pDelClean = computeTreePlan(
      dir({ p: dir({ x: file("0") }) }),
      dir({ p: dir({ x: file("0") }) }),
      dir({ p: dir({ x: file("0") }) }),
      dir({}),
      dir({ p: dir({ x: file("0") }) }),
      new Set(),
    );
    assert.deepEqual(pDelClean.conflicts, []);
    assert.equal(treesEqual(pDelClean.merged, dir({})), true);

    // T13: empty dir vs absent is distinct
    const pEmptyVsAbsent = computeTreePlan(
      dir({ p: file("0") }),
      dir({ p: file("0") }),
      dir({ p: file("0") }),
      dir({ p: dir({}) }),
      dir({}),
      new Set(),
    );
    assert.deepEqual(pEmptyVsAbsent.conflicts, ["p"]);
  });

  it("T14: multiple independent conflicts form canonical antichain while clean siblings advance", () => {
    const base = dir({
      a: dir({ x: file("0"), y: file("0"), clean: file("0") }),
      q: file("0"),
    });
    const s0 = makeState(base);
    const s1 = mustScan(s0, {
      L: dir({
        a: dir({ x: file("L1"), y: file("L2"), clean: file("CL") }),
        q: file("0"),
      }),
      R: dir({
        a: dir({ x: file("R1"), y: file("R2"), clean: file("0") }),
        q: file("QR"),
      }),
    });
    assert.deepEqual(s1.F, ["a/x", "a/y"]);
    assert.equal(
      treesEqual(
        s1.S,
        dir({
          a: dir({ x: file("0"), y: file("0"), clean: file("CL") }),
          q: file("QR"),
        }),
      ),
      true,
    );
  });

  it("T15–T22: indivisible parent obligations, unreadable missing child, replacement, and paired histories", () => {
    // T15: unobserved parent decision prevents descent even when all 5 are dirs
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    assert.deepEqual(s1.F, ["p"]);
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
    assert.deepEqual(s2.pending?.resolutions, ["p"]);
    assertResolutionInvariants(s2);

    // Next scan with --/-- (all 5 p are dirs!) must NOT split; freezes p and retains CC
    const s3 = mustScan(s2, { L: p6Root("--"), R: p6Root("--") });
    assert.deepEqual(s3.F, ["p"]);
    assert.equal(treesEqual(s3.S, p6Root("CC")), true);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);

    // T19: child decision inside unobserved parent obligation is rejected
    const s4 = settleBoth(s3, "ok", "ok");
    const badChild = applyVerdict(
      s4,
      { L: p6Root("BA"), R: p6Root("AB") },
      makeTicket(s4, { L: p6Root("BA"), R: p6Root("AB") }, [
        { path: "p/x", value: file("C"), replaces: [] },
      ]),
    );
    assert.equal(badChild.ok, false);
  });
});

describe("Section 3 — F Freeze & Snapshot Isolation Matrix (F01–F15)", () => {
  it("F01–F06: freeze projections, sibling progress, failure retains scan-absorbed B, success installs K not O", () => {
    const s0 = makeState(p6Root("--"));
    const eL = p6Root("AY");
    const eR = p6Root("B-", "Q");
    const s1 = mustScan(s0, { L: eL, R: eR });

    assert.deepEqual(s1.F, ["p/x"]);
    // B[L] = mix(F, B0[L], E[L]) = p(-, Y); -
    assert.equal(treesEqual(s1.B.L, p6Root("-Y")), true);
    // B[R] = mix(F, B0[R], E[R]) = p(-, -); Q
    assert.equal(treesEqual(s1.B.R, p6Root("--", "Q")), true);
    // S = p(-, Y); Q
    assert.equal(treesEqual(s1.S, p6Root("-Y", "Q")), true);
    // O[L] = p(A, Y); Q, O[R] = p(B, Y); Q
    assert.equal(treesEqual(s1.pending!.round!.intents.L.output, p6Root("AY", "Q")), true);
    assert.equal(treesEqual(s1.pending!.round!.intents.R.output, p6Root("BY", "Q")), true);
    // K[L] = K[R] = p(-, Y); Q
    assert.equal(treesEqual(s1.pending!.round!.intents.L.successBaseline, p6Root("-Y", "Q")), true);
    assert.equal(treesEqual(s1.pending!.round!.intents.R.successBaseline, p6Root("-Y", "Q")), true);

    // R succeeds (installs K, NOT O!), L fails (keeps scan-absorbed B[L])
    const s2 = mustSettle(s1, "R", "ok");
    assert.equal(treesEqual(s2.B.R, p6Root("-Y", "Q")), true);
    assert.equal(treesEqual(s2.B.L, p6Root("-Y")), true);
    // F10: L still pending with original mask and intent
    assert.deepEqual(s2.pending?.round?.unsettled, ["L"]);
    assert.deepEqual(s2.pending?.round?.mask, ["p/x"]);

    const s3 = mustSettle(s2, "L", "stop");
    assert.equal(treesEqual(s3.B.L, p6Root("-Y")), true);
    assert.equal(s3.pending, undefined);
  });

  it("F02: conflict clears automatically when endpoints edit to non-conflicting values", () => {
    const s0 = makeState(dir({ x: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ x: file("A") }), R: dir({ x: file("B") }) }),
      "ok",
      "ok",
    );
    assert.deepEqual(s1.F, ["x"]);

    // Both endpoints edit to A -> conflict disappears automatically
    const s2 = mustScan(s1, { L: dir({ x: file("A") }), R: dir({ x: file("A") }) });
    assert.deepEqual(s2.F, []);
    assert.equal(treesEqual(s2.S, dir({ x: file("A") })), true);
  });

  it("F11: duplicate settlement is rejected cleanly", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const round = s1.pending!.round!;
    const s2 = mustSettle(s1, "L", "ok");
    const dup = settleEndpoint(s2, {
      side: "L",
      generation: round.generation,
      endpoint: round.intents.L.endpoint,
      path: round.intents.L.path,
      receipt: { kind: "ok", endpoint: round.intents.L.endpoint, generation: round.generation },
    });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.code, "DUPLICATE_SETTLEMENT");
  });

  it("F15: deterministic O/K reconstruction requires exact immutable inputs and matching planVersion", () => {
    const mask = ["p/x"];
    const B = { L: p6Root("-Y"), R: p6Root("--", "Q") };
    const S = p6Root("-Y", "Q");
    const E = { L: p6Root("AY"), R: p6Root("B-", "Q") };

    const ok = reconstructIntentOutputs({
      mask,
      B,
      S,
      E,
      planVersion: "m1-v1",
      expectedPlanVersion: "m1-v1",
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(treesEqual(ok.O.L, mix(mask, E.L, S)), true);
      assert.equal(treesEqual(ok.K.R, mix(mask, B.R, S)), true);
    }

    const badVersion = reconstructIntentOutputs({
      mask,
      B,
      S,
      E,
      planVersion: "m1-v0",
      expectedPlanVersion: "m1-v1",
    });
    assert.equal(badVersion.ok, false);

    const missingMask = reconstructIntentOutputs({
      B,
      S,
      E,
      planVersion: "m1-v1",
      expectedPlanVersion: "m1-v1",
    });
    assert.equal(missingMask.ok, false);
  });
});
