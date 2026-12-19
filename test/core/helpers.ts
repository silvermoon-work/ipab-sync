import assert from "node:assert/strict";
import {
  absent,
  applyVerdict,
  createInitialState,
  deserializeState,
  dir,
  file,
  planScan,
  readPath,
  serializeState,
  settleEndpoint,
  treesEqual,
  type PairConfig,
  type RootSnapshots,
  type Side,
  type SyncState,
  type TreeNode,
  type VerdictChoice,
  type VerdictTicket,
} from "../../src/core/index.js";

export const DEFAULT_PAIR: PairConfig = {
  L: { id: "endpoint-L", path: "/work" },
  R: { id: "endpoint-R", path: "/work" },
  planVersion: "m1-v1",
};

export function makeState(
  initialTree: TreeNode,
  options?: { pair?: PairConfig; maxGeneration?: number },
): SyncState {
  return createInitialState({
    pair: options?.pair ?? DEFAULT_PAIR,
    initialTree,
    maxGeneration: options?.maxGeneration,
  });
}

export function mustScan(state: SyncState, snapshots: RootSnapshots): SyncState {
  const res = planScan(state, snapshots);
  assert.equal(
    res.ok,
    true,
    `Expected planScan to succeed, got ${res.ok ? "" : `${res.code}: ${res.reason}`}`,
  );
  return res.state;
}

export function mustVerdict(
  state: SyncState,
  snapshots: RootSnapshots,
  ticket: VerdictTicket,
): SyncState {
  const res = applyVerdict(state, snapshots, ticket);
  assert.equal(
    res.ok,
    true,
    `Expected applyVerdict to succeed, got ${res.ok ? "" : `${res.code}: ${res.reason}`}`,
  );
  return res.state;
}

export function makeTicket(
  state: SyncState,
  reviewedSnapshots: RootSnapshots,
  choices: readonly VerdictChoice[],
): VerdictTicket {
  return {
    boundStateVersion: state.version,
    boundGeneration: state.generation,
    pair: state.pair,
    boundB: state.B,
    boundS: state.S,
    boundF: [...state.F],
    boundResolutions: [...(state.pending?.resolutions ?? [])],
    reviewedSnapshots,
    reviewedChoices: structuredClone(choices),
    choices,
  };
}

export function mustSettle(
  state: SyncState,
  side: Side,
  outcome: "ok" | "stop",
): SyncState {
  const round = state.pending?.round;
  assert.ok(round, `Expected active round to settle ${side}`);
  const intent = round.intents[side];
  const res = settleEndpoint(state, {
    side,
    generation: round.generation,
    endpoint: intent.endpoint,
    path: intent.path,
    receipt:
      outcome === "ok"
        ? { kind: "ok", endpoint: intent.endpoint, generation: round.generation }
        : { kind: "stop", endpoint: intent.endpoint, generation: round.generation },
  });
  assert.equal(
    res.ok,
    true,
    `Expected settleEndpoint(${side}, ${outcome}) to succeed, got ${res.ok ? "" : `${res.code}: ${res.reason}`}`,
  );
  return res.state;
}

export function settleBoth(
  state: SyncState,
  lOutcome: "ok" | "stop",
  rOutcome: "ok" | "stop",
  order: readonly [Side, Side] = ["L", "R"],
): SyncState {
  let cur = state;
  for (const side of order) {
    cur = mustSettle(cur, side, side === "L" ? lOutcome : rOutcome);
  }
  return cur;
}

export function roundTrip(state: SyncState): SyncState {
  const img = serializeState(state);
  const res = deserializeState(img);
  assert.equal(
    res.ok,
    true,
    `Expected deserializeState to succeed, got ${res.ok ? "" : `${res.code}: ${res.reason}`}`,
  );
  assert.equal(serializeState(res.state), img, "Canonical re-serialization must match");
  return res.state;
}

export function assertResolutionInvariants(state: SyncState): void {
  const scopes = state.pending?.resolutions ?? [];
  for (const scope of scopes) {
    const sRead = readPath(state.S, scope);
    assert.equal(sRead.readable, true, `S must be readable at resolution scope ${scope}`);
    const blRead = readPath(state.B.L, scope);
    const brRead = readPath(state.B.R, scope);
    assert.equal(blRead.readable, true, `B.L must be readable at resolution scope ${scope}`);
    assert.equal(brRead.readable, true, `B.R must be readable at resolution scope ${scope}`);
    if (sRead.readable && blRead.readable && brRead.readable) {
      assert.equal(
        treesEqual(blRead.value, sRead.value),
        false,
        `B.L at ${scope} must differ from unobserved target S`,
      );
      assert.equal(
        treesEqual(brRead.value, sRead.value),
        false,
        `B.R at ${scope} must differ from unobserved target S`,
      );
    }
  }
}

/**
 * P6 shorthand builder for root containing directory/node "p":
 * "."  -> { p: absent } (i.e. empty root dir)
 * "!"  -> { p: file("!") }
 * "XY" -> { p: dir({ x: char(X), y: char(Y) }) } where "-" means absent
 */
export function p6Node(code: string): TreeNode {
  if (code === ".") return absent();
  if (code === "!") return file("!");
  assert.equal(code.length, 2, `Invalid P6 node code: ${code}`);
  const x = code[0]!;
  const y = code[1]!;
  const entries: Record<string, TreeNode> = {};
  if (x !== "-") entries["x"] = file(x);
  if (y !== "-") entries["y"] = file(y);
  return dir(entries);
}

export function p6Root(pCode: string, qVal?: string): TreeNode {
  const entries: Record<string, TreeNode> = {};
  const p = p6Node(pCode);
  if (p.kind !== "absent") entries["p"] = p;
  if (qVal !== undefined && qVal !== "-") entries["q"] = file(qVal);
  return dir(entries);
}
