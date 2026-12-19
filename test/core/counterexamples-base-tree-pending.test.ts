import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  absent,
  applyVerdict,
  canAdmitRound,
  deserializeState,
  dir,
  file,
  inspectEndpointRecovery,
  planScan,
  planWithVerdict,
  serializeState,
  settleEndpoint,
  simulateEndpointStop,
  simulateEndpointWrite,
  treesEqual,
  type SimulatedEndpoint,
  type WriteEndpointEffect,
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

describe("Formal Counterexample Regressions — Base, Tree, Pending, Recovery, Integration (C01–C26)", () => {
  // --- Base model & proof controls (C01–C03) ---

  it("C01 — P1 Negative / BadClear: A/B conflict, decide C, both edit D & miss, repeated scans preserve C", () => {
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
    assert.deepEqual(s3.pending?.resolutions, [""]);

    // First scan on D/D: must freeze and preserve S=C
    const s4 = mustScan(s3, { L: file("D"), R: file("D") });
    assert.deepEqual(s4.F, [""]);
    assert.equal(treesEqual(s4.S, file("C")), true);
    assert.equal(s4.pending?.round, null);
    assert.deepEqual(s4.pending?.resolutions, [""]);

    // Second scan on D/D: must STILL preserve S=C (no BadClear shortcut!)
    const s5 = mustScan(s4, { L: file("D"), R: file("D") });
    assert.deepEqual(s5.F, [""]);
    assert.equal(treesEqual(s5.S, file("C")), true);
    assert.deepEqual(s5.pending?.resolutions, [""]);
    assertResolutionInvariants(s5);
  });

  it("C02 — P1 Shortest: decide old value 0, both edit C & miss, repeated scans preserve 0 (both orders)", () => {
    for (const order of [["L", "R"], ["R", "L"]] as const) {
      const s0 = makeState(file("0"));
      const s1 = mustScan(s0, { L: file("A"), R: file("B") });
      const s2 = mustVerdict(
        s1,
        { L: file("A"), R: file("B") },
        makeTicket(s1, { L: file("A"), R: file("B") }, [
          { path: "", value: file("0"), replaces: [] },
        ]),
      );
      const s3 = settleBoth(s2, "stop", "stop", order);
      const s4 = mustScan(s3, { L: file("C"), R: file("C") });
      const s5 = mustScan(s4, { L: file("C"), R: file("C") });
      assert.deepEqual(s5.F, [""]);
      assert.equal(treesEqual(s5.S, file("0")), true);
      assert.deepEqual(s5.pending?.resolutions, [""]);
      assertResolutionInvariants(s5);
    }
  });

  it("C03 — P4a Proof Control: deserializeState rejects state violating strengthened PendingBases invariant", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("B") });
    const s2 = mustVerdict(
      s1,
      { L: file("A"), R: file("B") },
      makeTicket(s1, { L: file("A"), R: file("B") }, [
        { path: "", value: file("C"), replaces: [] },
      ]),
    );
    const s3 = settleBoth(s2, "stop", "stop");
    // Corrupt BL to equal unobserved target C while resolution "" is still present
    const raw = JSON.parse(serializeState(s3)) as Record<string, unknown>;
    (raw["B"] as { L: unknown }).L = file("C");
    const bad = deserializeState(JSON.stringify(raw));
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, "INVARIANT_VIOLATION");
  });

  // --- Tree model (C04–C06) ---

  it("C04 — P3 Ack: R receives q=Y while x=B/A frozen; BR.x remains missing (installs K, not O)", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("B-", "Y"), R: p6Root("A-") });
    assert.deepEqual(s1.F, ["p/x"]);
    const s2 = mustSettle(s1, "R", "ok");
    // BR must be K[R] = p(-,-);Y, NOT O[R] = p(A,-);Y
    assert.equal(treesEqual(s2.B.R, p6Root("--", "Y")), true);
  });

  it("C05 — P3 Equal: decide delete x, both fail, both become D(B,-) -> keep deletion target & child conflict", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("B-"), R: p6Root("A-") }), "ok", "ok");
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("B-"), R: p6Root("A-") },
        makeTicket(s1, { L: p6Root("B-"), R: p6Root("A-") }, [
          { path: "p/x", value: absent(), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    assert.deepEqual(s2.pending?.resolutions, ["p/x"]);

    // Both endpoints now D(B,-) without observing deletion
    const s3 = mustScan(s2, { L: p6Root("B-"), R: p6Root("B-") });
    assert.deepEqual(s3.F, ["p/x"]);
    assert.equal(treesEqual(s3.S, p6Root("--")), true);
    assert.deepEqual(s3.pending?.resolutions, ["p/x"]);
  });

  it("C06 — P3 Split: absent p -> D(-,-)/D(-,Y) -> decide D(B,-) -> both fail -> D(-,Y)/D(-,-) keeps whole-parent lock", () => {
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("--"), R: p6Root("-Y") }), "ok", "ok");
    assert.deepEqual(s1.F, ["p"]);
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("--"), R: p6Root("-Y") },
        makeTicket(s1, { L: p6Root("--"), R: p6Root("-Y") }, [
          { path: "p", value: p6Node("B-"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    assert.deepEqual(s2.pending?.resolutions, ["p"]);

    // Next scan with swapped D(-,Y) / D(-,-): MUST NOT split and synthesize D(B,Y)!
    const s3 = mustScan(s2, { L: p6Root("-Y"), R: p6Root("--") });
    assert.deepEqual(s3.F, ["p"]);
    assert.equal(treesEqual(s3.S, p6Root("B-")), true);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
  });

  // --- Pending representation — all 6 negative variants (C07–C12) ---

  it("C07 — Pending round-only: decide A, both fail, reload -> round null but resolution retained", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = mustVerdict(
      s1,
      { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
      makeTicket(
        s1,
        { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
        [{ path: "p", value: file("A"), replaces: [] }],
      ),
    );
    const s3 = roundTrip(settleBoth(s2, "stop", "stop"));
    assert.equal(s3.pending?.round, null);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
  });

  it("C08 — Pending block-all: resolutions-only state admits new clean/frozen-sibling round", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = settleBoth(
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
    );
    assert.equal(canAdmitRound(s2), true);
    const s3 = mustScan(s2, {
      L: dir({ p: file("Z"), q: file("Q1") }),
      R: dir({ p: file("W"), q: file("0") }),
    });
    assert.equal(treesEqual(s3.S, dir({ p: file("A"), q: file("Q1") })), true);
  });

  it("C09 — Pending any-ok: residual obligation at p survives sibling-only success on q", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = settleBoth(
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
    );
    const s3 = mustScan(s2, {
      L: dir({ p: file("Z"), q: file("Q1") }),
      R: dir({ p: file("W"), q: file("0") }),
    });
    const s4 = settleBoth(s3, "ok", "ok");
    assert.deepEqual(s4.pending?.resolutions, ["p"]);
    assert.equal(treesEqual(s4.S, dir({ p: file("A"), q: file("Q1") })), true);
  });

  it("C10 — Pending first-ok: first endpoint confirms decision while other endpoint remains pending", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = mustVerdict(
      s1,
      { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
      makeTicket(
        s1,
        { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) },
        [{ path: "p", value: file("A"), replaces: [] }],
      ),
    );
    const s3 = mustSettle(s2, "L", "ok");
    assert.deepEqual(s3.pending?.resolutions, []);
    assert.ok(s3.pending?.round, "Round must remain active while R is unsettled");
    assert.deepEqual(s3.pending?.round?.unsettled, ["R"]);
    assert.equal(canAdmitRound(s3), false);
  });

  it("C11 — Pending disjoint: failed decision followed by freeze at same path keeps BOTH F and resolutions", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = settleBoth(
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
    );
    const s3 = mustScan(s2, {
      L: dir({ p: file("Z"), q: file("0") }),
      R: dir({ p: file("W"), q: file("0") }),
    });
    assert.deepEqual(s3.F, ["p"]);
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
  });

  it("C12 — Pending stale: unobserved A replaced by fresh valid verdict B updates S and obligation together", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const s1 = settleBoth(
      mustScan(s0, { L: dir({ p: file("X"), q: file("0") }), R: dir({ p: file("Y"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s2 = settleBoth(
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
    );
    const s3 = settleBoth(
      mustScan(s2, { L: dir({ p: file("Z"), q: file("0") }), R: dir({ p: file("W"), q: file("0") }) }),
      "ok",
      "ok",
    );
    const s4 = mustVerdict(
      s3,
      { L: dir({ p: file("Z"), q: file("0") }), R: dir({ p: file("W"), q: file("0") }) },
      makeTicket(
        s3,
        { L: dir({ p: file("Z"), q: file("0") }), R: dir({ p: file("W"), q: file("0") }) },
        [{ path: "p", value: file("B"), replaces: ["p"] }],
      ),
    );
    assert.equal(treesEqual(s4.S, dir({ p: file("B"), q: file("0") })), true);
    assert.deepEqual(s4.pending?.resolutions, ["p"]);
  });

  // --- Recovery model — all 6 negative configs (C13–C18) ---

  it("C13 — P2 Guess: user edits endpoint to target A while receipt remains old -> NOT success", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const intentR = s1.pending!.round!.intents.R;
    const insp = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("A"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(insp.ok, true);
    assert.notEqual(insp.action, "settle_ok");
    if (insp.ok) assert.equal(insp.action, "authorize_stop");
    assert.equal(treesEqual(s1.B.R, file("0")), true);
  });

  it("C14 — P2 Forget: cannot settle failure from old receipt alone; guarded stop must consume old receipt first", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const intentR = s1.pending!.round!.intents.R;

    // Attempting to settle with old receipt is rejected
    const badSettle = settleEndpoint(s1, {
      side: "R",
      generation: s1.generation,
      endpoint: intentR.endpoint,
      path: intentR.path,
      receipt: intentR.oldReceipt,
    });
    assert.equal(badSettle.ok, false);
    if (!badSettle.ok) assert.equal(badSettle.code, "UNTRUSTED_RECEIPT");

    // Guarded stop consumes old receipt so late write after ABA back to 0 is fenced out
    const insp = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("M"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(insp.ok, true);
    assert.equal(insp.action, "authorize_stop");
    if (insp.ok && insp.action === "authorize_stop") {
      let epR: SimulatedEndpoint = { content: file("M"), receipt: intentR.oldReceipt };
      const stopRes = simulateEndpointStop(epR, insp.effect);
      assert.equal(stopRes.applied, true);
      epR = { content: file("0"), receipt: stopRes.endpoint.receipt }; // ABA back to 0
      const lateWrite: WriteEndpointEffect = {
        kind: "write_endpoint",
        side: "R",
        generation: s1.generation,
        endpoint: intentR.endpoint,
        path: intentR.path,
        expectedContent: intentR.expectedInput,
        expectedReceipt: intentR.oldReceipt,
        newContent: intentR.output,
        newReceipt: { kind: "ok", endpoint: intentR.endpoint, generation: s1.generation },
      };
      const writeRes = simulateEndpointWrite(epR, lateWrite);
      assert.equal(writeRes.applied, false);
    }
  });

  it("C15 — P2 Blind: matching content with old receipt permits ONLY retry_write, never cancellation", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const intentR = s1.pending!.round!.intents.R;
    const insp = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("0"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(insp.ok, true);
    if (insp.ok) assert.equal(insp.action, "retry_write");
  });

  it("C16 — P2 Reuse: generation never wraps/reuses; stale write copy from earlier gen is rejected", () => {
    const s0 = makeState(file("0"), { maxGeneration: 2 });
    const r1 = planScan(s0, { L: file("A"), R: file("0") });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;
    const writeGen1 = r1.effects.find(
      (e): e is WriteEndpointEffect => e.kind === "write_endpoint" && e.side === "R",
    )!;
    let epR: SimulatedEndpoint = { content: file("0"), receipt: s0.receipts.R };
    epR = simulateEndpointWrite(epR, writeGen1).endpoint;
    const s2 = settleBoth(r1.state, "ok", "ok");

    const r2 = planScan(s2, { L: file("0"), R: file("A") });
    assert.equal(r2.ok, true);
    if (!r2.ok) return;
    const writeGen2 = r2.effects.find(
      (e): e is WriteEndpointEffect => e.kind === "write_endpoint" && e.side === "R",
    )!;
    epR = simulateEndpointWrite(epR, writeGen2).endpoint;
    const s4 = settleBoth(r2.state, "ok", "ok");

    // Replaying gen1 write against gen2 receipt fails!
    assert.equal(simulateEndpointWrite(epR, writeGen1).applied, false);

    // Gen 3 exceeds maxGeneration=2 -> stops safely rather than wrapping to gen 1!
    const r3 = planScan(s4, { L: file("B"), R: file("0") });
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.code, "GENERATION_EXHAUSTED");
  });

  it("C17 — P2 Rollback: rolled-back endpoint receipt is NOT ordinary restart; old receipt does not match new round", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const s2 = settleBoth(s1, "ok", "ok");
    const s3 = mustScan(s2, { L: file("B"), R: file("A") });
    // Endpoint R rolled back to initial init receipt (s0.receipts.R) while round 2 expects ok(1)
    const insp = inspectEndpointRecovery(s3, {
      side: "R",
      endpoint: s3.pair.R.id,
      path: s3.pair.R.path,
      content: file("0"),
      receipt: s0.receipts.R,
    });
    assert.equal(insp.ok, false);
    assert.equal(insp.action, "freeze");
    assert.ok(insp.state.frozenReason);
  });

  it("C18 — P2 Unreliable: repeated reads without write/stop service keep pending cleanly without fabricated timeout", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const intentR = s1.pending!.round!.intents.R;
    for (let i = 0; i < 5; i++) {
      const insp = inspectEndpointRecovery(s1, {
        side: "R",
        endpoint: intentR.endpoint,
        path: intentR.path,
        content: file("0"),
        receipt: intentR.oldReceipt,
      });
      assert.equal(insp.ok, true);
      if (insp.ok) assert.equal(insp.action, "retry_write");
      assert.deepEqual(s1.pending?.round?.unsettled, ["L", "R"]);
    }
  });

  // --- Integrated async review/recovery — all 8 modes (C19–C26) ---

  it("C19 — P4b Early: new scan rejected while either endpoint is unsettled", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("AY"), R: p6Root("B-", "Q") });
    const s2 = mustSettle(s1, "R", "ok");
    const early = planScan(s2, { L: p6Root("AY"), R: p6Root("BY", "Q") });
    assert.equal(early.ok, false);
    if (!early.ok) assert.equal(early.code, "ROUND_ACTIVE");
  });

  it("C20 — P4b Blind: stop NOT authorized when endpoint still matches E", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("AY"), R: p6Root("B-", "Q") });
    const intentL = s1.pending!.round!.intents.L;
    const insp = inspectEndpointRecovery(s1, {
      side: "L",
      endpoint: intentL.endpoint,
      path: intentL.path,
      content: p6Root("AY"),
      receipt: intentL.oldReceipt,
    });
    assert.equal(insp.ok, true);
    if (insp.ok) assert.equal(insp.action, "retry_write");
  });

  it("C21 & C22 — P4b Output / Current: lost-response R success + offline edit to file;Z installs original K, then next scan lifts to p & propagates Z", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = mustScan(s0, { L: p6Root("AY"), R: p6Root("B-", "Q") });
    // Expected scan state
    assert.equal(treesEqual(s1.B.L, p6Root("-Y")), true);
    assert.equal(treesEqual(s1.B.R, p6Root("--", "Q")), true);
    assert.equal(treesEqual(s1.pending!.round!.intents.L.output, p6Root("AY", "Q")), true);
    assert.equal(treesEqual(s1.pending!.round!.intents.R.output, p6Root("BY", "Q")), true);
    assert.equal(treesEqual(s1.pending!.round!.intents.R.successBaseline, p6Root("-Y", "Q")), true);

    // R wrote ok(1), response lost, coordinator restarts, R edited offline to file;Z
    const reloaded = roundTrip(s1);
    const inspR = inspectEndpointRecovery(reloaded, {
      side: "R",
      endpoint: reloaded.pair.R.id,
      path: reloaded.pair.R.path,
      content: p6Root("!", "Z"),
      receipt: { kind: "ok", endpoint: reloaded.pair.R.id, generation: reloaded.generation },
    });
    assert.equal(inspR.ok, true);
    assert.equal(inspR.action, "settle_ok");

    // Settle R -> installs original K (p(-,Y);Q), NOT O (p(B,Y);Q) and NOT current (file;Z)!
    const s2 = mustSettle(reloaded, "R", "ok");
    assert.equal(treesEqual(s2.B.R, p6Root("-Y", "Q")), true);
    const s3 = mustSettle(s2, "L", "ok");

    // Next scan: R has file;Z, L has p(A,Y);Q -> lifts conflict to p, propagates Z!
    const s4 = mustScan(s3, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") });
    assert.deepEqual(s4.F, ["p"]);
    assert.equal(treesEqual(s4.S, p6Root("-Y", "Z")), true);
  });

  it("C23 — P4b ScopeOnly: drifted endpoint root rejects ticket even though conflict remains at p", () => {
    const s0 = makeState(p6Root("--", "Q"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }), "ok", "ok");
    assert.deepEqual(s1.F, ["p"]);
    const ticket = makeTicket(s1, { L: p6Root("AY", "Z"), R: p6Root("!", "Z") }, [
      { path: "p", value: p6Node("D-"), replaces: [] },
    ]);

    // L drifts before re-check, still conflicting at p
    const res = planWithVerdict(s1, { L: p6Root("BY", "Z"), R: p6Root("!", "Z") }, ticket);
    assert.equal(res.verdictAccepted, false);
    assert.equal(res.rejectionCode, "STALE_VERDICT");
    assert.equal(res.transition.ok, true);
    if (res.transition.ok) {
      assert.deepEqual(res.transition.state.F, ["p"]);
      assert.equal(treesEqual(res.transition.state.S, p6Root("--", "Z")), true);
    }
  });

  it("C24 — P4b Unlock: cancellation does NOT unlock unobserved parent obligation", () => {
    const s0 = makeState(p6Root("--", "Q"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }), "ok", "ok");
    const s2 = mustVerdict(
      s1,
      { L: p6Root("AY", "Q"), R: p6Root("!", "Z") },
      makeTicket(s1, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }, [
        { path: "p", value: p6Node("D-"), replaces: [] },
      ]),
    );
    const s3 = mustSettle(s2, "L", "stop");
    assert.deepEqual(s3.pending?.resolutions, ["p"]);
    const s4 = mustSettle(s3, "R", "stop");
    assert.deepEqual(s4.pending?.resolutions, ["p"]);
  });

  it("C25 — P4b NoCAS: L edits after re-check -> own-endpoint content CAS prevents overwriting drift", () => {
    const s0 = makeState(p6Root("--", "Q"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }), "ok", "ok");
    const res = applyVerdict(
      s1,
      { L: p6Root("AY", "Q"), R: p6Root("!", "Z") },
      makeTicket(s1, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }, [
        { path: "p", value: p6Node("D-"), replaces: [] },
      ]),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const writeL = res.effects.find(
      (e): e is WriteEndpointEffect => e.kind === "write_endpoint" && e.side === "L",
    )!;
    // L edited after re-check
    const epL: SimulatedEndpoint = { content: p6Root("BY", "Q"), receipt: s1.receipts.L };
    const cas = simulateEndpointWrite(epL, writeL);
    assert.equal(cas.applied, false);
    assert.equal(treesEqual(cas.endpoint.content, p6Root("BY", "Q")), true);
  });

  it("C26 — P4b Global (accepted boundary): R applies while L edits after re-check & cancels; no rollback of R", () => {
    const s0 = makeState(p6Root("--", "Q"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AY", "Q"), R: p6Root("!", "Z") }), "ok", "ok");
    const res = applyVerdict(
      s1,
      { L: p6Root("AY", "Z"), R: p6Root("!", "Z") },
      makeTicket(s1, { L: p6Root("AY", "Z"), R: p6Root("!", "Z") }, [
        { path: "p", value: p6Node("D-"), replaces: [] },
      ]),
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const writeR = res.effects.find(
      (e): e is WriteEndpointEffect => e.kind === "write_endpoint" && e.side === "R",
    )!;
    const epR: SimulatedEndpoint = { content: p6Root("!", "Z"), receipt: s1.receipts.R };
    assert.equal(simulateEndpointWrite(epR, writeR).applied, true);

    // R settles ok, L settles stop -> partial application is valid and R is NOT rolled back
    const s2 = settleBoth(res.state, "stop", "ok", ["R", "L"]);
    assert.equal(treesEqual(s2.B.R, p6Root("D-", "Z")), true);
    assert.equal(treesEqual(s2.B.L, p6Root("AY", "Z")), true);
    assert.equal(s2.pending, undefined);
  });
});
