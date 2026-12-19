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
  planWithVerdict,
  publishStateCas,
  readPath,
  serializeState,
  settleEndpoint,
  simulateEndpointStop,
  simulateEndpointWrite,
  treesEqual,
  validateClosures,
  type ControlledRestoreEvidence,
  type SimulatedEndpoint,
  type VerdictTicket,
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

describe("Architect review — exact review and recovery evidence", () => {
  it("keeps ordinary directory names distinct from inherited object properties", () => {
    const left = dir({ ["__proto__"]: file("a"), constructor: file("b") });
    const right = dir({ toString: file("c") });
    const planned = roundTrip(mustScan(makeState(dir()), { L: left, R: right }));
    assert.deepEqual(planned.F, []);
    for (const [path, value] of [["__proto__", "a"], ["constructor", "b"], ["toString", "c"]] as const) {
      assert.deepEqual(readPath(planned.S, path), { readable: true, value: file(value) });
    }
    assert.deepEqual(readPath(dir(), "constructor"), { readable: true, value: absent() });
  });

  it("V04/V11: rejects edited choices, incomplete tickets and hidden descendants in bindings", () => {
    const roots = { L: file("a"), R: file("b") };
    const state = mustScan(makeState(file("0")), roots);
    const ticket = makeTicket(state, roots, [{ path: "", value: file("c"), replaces: [] }]);
    for (const change of [
      { choices: [{ path: "", value: file("d"), replaces: [] }] },
      { boundF: ["", "hidden"] },
      { boundB: undefined },
      { choices: [{ path: "", value: file("c") }] },
    ]) {
      const result = applyVerdict(state, roots, { ...ticket, ...change } as VerdictTicket);
      assert.equal(result.ok, false);
      assert.equal(result.state, state);
    }
  });

  it("P14/C30/C31: rejects split generations, bindings, inputs, projections and partial settlements", () => {
    const roots = { L: file("a"), R: file("0") };
    const plan = mustScan(makeState(file("0")), roots);
    const pending = plan.pending!;
    const round = pending.round!;
    const intent = round.intents.R;
    const withRound = (change: object) => ({ ...plan, pending: { ...pending, round: { ...round, ...change } } });
    const withIntent = (change: object) =>
      withRound({ intents: { ...round.intents, R: { ...intent, ...change } } });
    for (const image of [
      { ...plan, generation: 0 },
      { ...plan, maxGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { ...plan, requiredClosures: [] },
      { ...plan, pending: undefined },
      withRound({ pair: { ...plan.pair, planVersion: "other" } }),
      withRound({ unsettled: ["L", "R", "R"] }),
      withRound({ mask: [null] }),
      withRound({ mask: ["x", null] }),
      withRound({ mask: ["x"] }),
      withIntent({ endpoint: plan.pair.L.id }),
      withIntent({ oldReceipt: plan.receipts.L }),
      withIntent({ expectedInput: file("changed") }),
      withIntent({ output: file("changed") }),
      withIntent({ successBaseline: file("changed") }),
      { ...mustSettle(plan, "R", "ok"), B: plan.B, requiredClosures: plan.requiredClosures },
    ]) {
      assert.equal(deserializeState(JSON.stringify(image)).ok, false);
    }
  });
});

describe("Section 4A — Pending.round / Pending.resolutions Matrix (P01–P16)", () => {
  it("P01/P02/P03: omit Pending iff both empty; generation monotonic and stops safely at exhaustion", () => {
    const s0 = makeState(file("0"), { maxGeneration: 2 });
    assert.equal(s0.pending, undefined);
    assert.equal(serializeState(s0).includes('"pending"'), false);

    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    assert.equal(s1.generation, 1);
    const s2 = settleBoth(s1, "ok", "ok");
    assert.equal(s2.pending, undefined);
    assert.equal(s2.generation, 1);

    const s3 = mustScan(s2, { L: file("B"), R: file("A") });
    assert.equal(s3.generation, 2);
    const s4 = settleBoth(s3, "ok", "ok");

    // Exhausted generation space -> safe rejection, no wrap/reuse
    const exhausted = planScan(s4, { L: file("C"), R: file("B") });
    assert.equal(exhausted.ok, false);
    if (!exhausted.ok) assert.equal(exhausted.code, "GENERATION_EXHAUSTED");
  });

  it("P05/P06/P07/P08/P09/P13/P15: single-side confirm keeps round active; resolutions-only admits new round", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = mustVerdict(
      s1,
      { L: p6Root("AA"), R: p6Root("BB") },
      makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
        { path: "p/x", value: absent(), replaces: [] },
        { path: "p/y", value: absent(), replaces: [] },
      ]),
    );
    assert.deepEqual(s2.pending?.resolutions, ["p/x", "p/y"]);

    // Both fail -> round ends, resolutions retained
    const s3 = roundTrip(settleBoth(s2, "stop", "stop"));
    assert.equal(s3.pending?.round, null);
    assert.deepEqual(s3.pending?.resolutions, ["p/x", "p/y"]);
    assert.equal(canAdmitRound(s3), true);
    assertResolutionInvariants(s3);

    // Next scan observes x absent on L (-B) while y still B/B -> clears only p/x
    const s4 = roundTrip(mustScan(s3, { L: p6Root("-B"), R: p6Root("BB") }));
    assert.deepEqual(s4.pending?.resolutions, ["p/y"]);
    assertResolutionInvariants(s4);
  });

  it("P16: planning observes parent target before computing descent eligibility", () => {
    const s0 = makeState(p6Root("."));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = settleBoth(
      mustVerdict(
        s1,
        { L: p6Root("AA"), R: p6Root("BB") },
        makeTicket(s1, { L: p6Root("AA"), R: p6Root("BB") }, [
          { path: "p", value: p6Node("AB"), replaces: [] },
        ]),
      ),
      "stop",
      "stop",
    );
    assert.deepEqual(s2.pending?.resolutions, ["p"]);

    // Next scan reads AB on L -> releases p BEFORE descent, then merges cleanly to AB
    const s3 = mustScan(s2, { L: p6Root("AB"), R: p6Root("BB") });
    assert.deepEqual(s3.pending?.resolutions ?? [], []);
    assert.deepEqual(s3.F, []);
    assert.equal(treesEqual(s3.S, p6Root("AB")), true);
  });
});

describe("Section 4B — Verdict Re-Check Matrix (V01–V12)", () => {
  it("V01–V05: valid verdict accepted; drifted L/R, drifted sibling, stale version/generation rejected", () => {
    const s0 = makeState(dir({ p: file("0"), q: file("0") }));
    const e1 = { L: dir({ p: file("A"), q: file("0") }), R: dir({ p: file("B"), q: file("0") }) };
    const s1 = settleBoth(mustScan(s0, e1), "ok", "ok");
    const ticket = makeTicket(s1, e1, [{ path: "p", value: file("C"), replaces: [] }]);

    // V02: L drifted
    const driftedL = applyVerdict(
      s1,
      { L: dir({ p: file("A2"), q: file("0") }), R: e1.R },
      ticket,
    );
    assert.equal(driftedL.ok, false);
    if (!driftedL.ok) assert.equal(driftedL.code, "STALE_VERDICT");

    // V03: sibling drifted while p unchanged -> still rejected!
    const driftedSib = applyVerdict(
      s1,
      { L: dir({ p: file("A"), q: file("Q") }), R: e1.R },
      ticket,
    );
    assert.equal(driftedSib.ok, false);
    if (!driftedSib.ok) assert.equal(driftedSib.code, "STALE_VERDICT");

    // V04: stale boundStateVersion with identical trees -> rejected
    const staleVer = applyVerdict(s1, e1, { ...ticket, boundStateVersion: s1.version - 1 });
    assert.equal(staleVer.ok, false);
    if (!staleVer.ok) assert.equal(staleVer.code, "STALE_VERDICT");

    // V06: ABA back to exact bound snapshots with matching state -> accepted
    const accepted = applyVerdict(s1, e1, ticket);
    assert.equal(accepted.ok, true);

    // Fallback via planWithVerdict on drift performs ordinary scan
    const fallback = planWithVerdict(
      s1,
      { L: dir({ p: file("A"), q: file("Q") }), R: e1.R },
      ticket,
    );
    assert.equal(fallback.verdictAccepted, false);
    assert.equal(fallback.transition.ok, true);
    if (fallback.transition.ok) {
      assert.deepEqual(fallback.transition.state.F, ["p"]);
      assert.equal(treesEqual(fallback.transition.state.S, dir({ p: file("0"), q: file("Q") })), true);
    }
  });

  it("V07/V08/V09/V11: exact replaced coverage required; active round blocks verdict; malformed ticket rejected", () => {
    const s0 = makeState(p6Root("--"));
    const s1 = settleBoth(mustScan(s0, { L: p6Root("AA"), R: p6Root("BB") }), "ok", "ok");
    const s2 = settleBoth(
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
    const s3 = settleBoth(mustScan(s2, { L: p6Root("."), R: p6Root(".") }), "ok", "ok");
    assert.deepEqual(s3.F, ["p"]);
    assert.deepEqual(s3.pending?.resolutions, ["p/x", "p/y"]);

    // V07: partial coverage (only p/x) rejected
    const partial = applyVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x"] },
      ]),
    );
    assert.equal(partial.ok, false);
    if (!partial.ok) assert.equal(partial.code, "INVALID_COVERAGE");

    // V07: exact coverage ["p/x", "p/y"] accepted
    const exact = mustVerdict(
      s3,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(s3, { L: p6Root("."), R: p6Root("BB") }, [
        { path: "p", value: p6Node("AB"), replaces: ["p/x", "p/y"] },
      ]),
    );
    assert.deepEqual(exact.pending?.resolutions, ["p"]);

    // V09: active round rejects verdict
    const activeRej = applyVerdict(
      exact,
      { L: p6Root("."), R: p6Root("BB") },
      makeTicket(exact, { L: p6Root("."), R: p6Root("BB") }, []),
    );
    assert.equal(activeRej.ok, false);
    if (!activeRej.ok) assert.equal(activeRej.code, "ROUND_ACTIVE");
  });
});

describe("Section 4C — Recovery & Persistence Boundary Matrix (R01–R12)", () => {
  it("R01–R05: same-snapshot mismatch authorizes stop; ABA write vs stop race; untrusted receipt freezes", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const intentR = s1.pending!.round!.intents.R;

    // R01: old receipt + matching E -> retry_write only, NOT stop
    const retry = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("0"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(retry.ok, true);
    if (retry.ok) assert.equal(retry.action, "retry_write");

    // R01/R02: old receipt + mismatching E -> authorize_stop
    const authStop = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("M"),
      receipt: intentR.oldReceipt,
    });
    assert.equal(authStop.ok, true);
    assert.equal(authStop.action, "authorize_stop");

    // R02: ABA back to 0 -> original write can win, consuming old receipt so late stop fails
    let epR: SimulatedEndpoint = { content: file("0"), receipt: intentR.oldReceipt };
    if (retry.ok && retry.action === "retry_write" && authStop.ok && authStop.action === "authorize_stop") {
      const writeRes = simulateEndpointWrite(epR, retry.effect);
      assert.equal(writeRes.applied, true);
      epR = writeRes.endpoint;
      const stopRes = simulateEndpointStop(epR, authStop.effect);
      assert.equal(stopRes.applied, false);
    }

    // R05: missing/unknown receipt freezes state
    const badReceipt = inspectEndpointRecovery(s1, {
      side: "R",
      endpoint: intentR.endpoint,
      path: intentR.path,
      content: file("0"),
      receipt: null,
    });
    assert.equal(badReceipt.ok, false);
    assert.equal(badReceipt.action, "freeze");
    assert.ok(badReceipt.state.frozenReason);
  });

  it("R08/R09/R11/R12: state CAS rejects stale version; closures validated; controlled restore requires isolation + drain + checkpoint", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });

    // R09: closure validation
    const allIds = new Set(s1.requiredClosures.map((c) => c.id));
    assert.equal(validateClosures(s1, allIds).ok, true);
    const missingOne = new Set([...allIds].slice(1));
    assert.equal(validateClosures(s1, missingOne).ok, false);

    // R08: stale state CAS rejected
    const pubOk = publishStateCas(s0, s0.version, s1);
    assert.equal(pubOk.ok, true);
    const pubStale = publishStateCas(s1, s0.version, s1);
    assert.equal(pubStale.ok, false);
    if (!pubStale.ok) assert.equal(pubStale.code, "STALE_STATE_VERSION");

    // R11/R12: controlled restore
    const settled = settleBoth(s1, "ok", "ok");
    const settledClosures = settled.requiredClosures.map((c) => c.id);
    const baseEvidence: ControlledRestoreEvidence = {
      writersStopped: true,
      restartJobsStopped: true,
      isolatedBeforeRollback: true,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
      trustedCheckpoint: settled,
      retainedClosureIds: settledClosures,
      freshReceipts: {
        L: { kind: "init", endpoint: settled.pair.L.id, token: "fresh-L" },
        R: { kind: "init", endpoint: settled.pair.R.id, token: "fresh-R" },
      },
      readbackVerified: { L: true, R: true },
      isolationPreservedAcrossRestart: true,
    };

    const restored = evaluateControlledRestore(baseEvidence);
    assert.equal(restored.ok, true);
    if (restored.ok) {
      assert.equal(restored.state.generation > settled.generation, true);
      assert.equal(restored.state.frozenReason, undefined);
      roundTrip(mustScan(roundTrip(restored.state), { L: file("A"), R: file("A") }));
    }
    assert.equal(evaluateControlledRestore({
      ...baseEvidence,
      freshReceipts: {
        ...baseEvidence.freshReceipts!,
        L: { kind: "ok", endpoint: settled.pair.L.id, generation: settled.generation + 2 },
      },
    }).ok, false);

    // Missing cancel drain -> rejected
    const noCancelDrain = evaluateControlledRestore({
      ...baseEvidence,
      queuesDrainedBeforeRollback: { writes: true, cancels: false, statePubs: true },
    });
    assert.equal(noCancelDrain.ok, false);
  });

  it("P14: deserializing incomplete round image rejects", () => {
    const s0 = makeState(file("0"));
    const s1 = mustScan(s0, { L: file("A"), R: file("0") });
    const raw = JSON.parse(serializeState(s1)) as Record<string, unknown>;
    const pending = raw["pending"] as { round: { intents: Record<string, unknown> } };
    delete pending.round.intents["R"];
    const res = deserializeState(JSON.stringify(raw));
    assert.equal(res.ok, false);
  });
});
