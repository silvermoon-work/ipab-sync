import { computeRequiredClosures, isValidPair, isValidReceipt, pairConfigsEqual, receiptsEqual } from "./machine.js";
import {
  canonicalizeAntichain,
  isAntichain,
  isValidNode,
  mix,
  normalizeTree,
  readPath,
  treesEqual,
} from "./tree.js";
import type {
  ControlledRestoreEvidence,
  EndpointIntent,
  Pending,
  PendingRound,
  ReconstructionInputs,
  Side,
  SyncState,
  TransitionResult,
  TreeNode,
} from "./types.js";

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",")}}`;
}

export function serializeState(state: SyncState): string {
  const hasRound = state.pending?.round != null;
  const resolutions = canonicalizeAntichain(state.pending?.resolutions ?? []);
  const pending: Pending | undefined =
    hasRound || resolutions.length > 0
      ? { round: state.pending!.round, resolutions }
      : undefined;

  const doc: Record<string, unknown> = {
    version: state.version,
    pair: state.pair,
    generation: state.generation,
    maxGeneration: state.maxGeneration,
    B: { L: normalizeTree(state.B.L), R: normalizeTree(state.B.R) },
    S: normalizeTree(state.S),
    F: canonicalizeAntichain(state.F),
    receipts: state.receipts,
    requiredClosures: state.requiredClosures,
  };
  if (pending !== undefined) {
    doc["pending"] = pending;
  }
  if (state.frozenReason !== undefined) {
    doc["frozenReason"] = state.frozenReason;
  }
  return canonicalStringify(doc);
}

function validCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidIntentObj(x: unknown, expectedSide: Side): x is EndpointIntent {
  if (typeof x !== "object" || x === null) return false;
  const rec = x as Record<string, unknown>;
  return (
    rec["side"] === expectedSide &&
    typeof rec["endpoint"] === "string" &&
    typeof rec["path"] === "string" &&
    isValidReceipt(rec["oldReceipt"]) &&
    isValidNode(rec["expectedInput"]) &&
    isValidNode(rec["output"]) &&
    isValidNode(rec["successBaseline"]) &&
    typeof rec["stopAuthorized"] === "boolean"
  );
}

function emptyFallbackState(): SyncState {
  return {
    frozenReason: "INCOMPLETE_EVIDENCE",
    version: 0,
    pair: {
      L: { id: "", path: "" },
      R: { id: "", path: "" },
      planVersion: "",
    },
    generation: 0,
    maxGeneration: 0,
    B: { L: { kind: "absent" }, R: { kind: "absent" } },
    S: { kind: "absent" },
    F: [],
    receipts: {
      L: { kind: "init", endpoint: "", token: "" },
      R: { kind: "init", endpoint: "", token: "" },
    },
    requiredClosures: [],
  };
}

export function deserializeState(image: string): TransitionResult<SyncState> {
  const fallback = emptyFallbackState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(image);
  } catch {
    return {
      ok: false,
      code: "INCOMPLETE_EVIDENCE",
      reason: "State image is not valid JSON",
      state: fallback,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "INCOMPLETE_EVIDENCE",
      reason: "State image must be a JSON object",
      state: fallback,
    };
  }
  const obj = parsed as Record<string, unknown>;
  const B = obj["B"] as Record<string, unknown> | undefined;
  const receipts = obj["receipts"] as Record<string, unknown> | undefined;
  const pair = obj["pair"];

  if (
    !validCounter(obj["version"]) ||
    !validCounter(obj["generation"]) ||
    !validCounter(obj["maxGeneration"]) ||
    obj["generation"] > obj["maxGeneration"] ||
    obj["generation"] > obj["version"] ||
    (obj["frozenReason"] !== undefined && typeof obj["frozenReason"] !== "string") ||
    !B ||
    !isValidNode(B["L"]) ||
    !isValidNode(B["R"]) ||
    !isValidNode(obj["S"]) ||
    !Array.isArray(obj["F"]) ||
    !receipts ||
    !isValidReceipt(receipts["L"]) ||
    !isValidReceipt(receipts["R"]) ||
    !isValidPair(pair) ||
    receipts["L"].endpoint !== pair.L.id ||
    receipts["R"].endpoint !== pair.R.id
  ) {
    return {
      ok: false,
      code: "INCOMPLETE_EVIDENCE",
      reason: "State image is missing required core fields",
      state: fallback,
    };
  }

  const F = obj["F"] as string[];
  if (!F.every((p) => typeof p === "string") || !isAntichain(F)) {
    return {
      ok: false,
      code: "INVARIANT_VIOLATION",
      reason: "Conflict frontier F must be a valid prefix antichain",
      state: fallback,
    };
  }

  let pending: Pending | undefined;
  if (obj["pending"] !== undefined) {
    if (typeof obj["pending"] !== "object" || obj["pending"] === null) {
      return {
        ok: false,
        code: "HYBRID_IMAGE",
        reason: "pending must be an object when present",
        state: fallback,
      };
    }
    const pObj = obj["pending"] as Record<string, unknown>;
    const rawRes = pObj["resolutions"];
    if (!Array.isArray(rawRes) || !rawRes.every((r) => typeof r === "string") || !isAntichain(rawRes)) {
      return {
        ok: false,
        code: "INVARIANT_VIOLATION",
        reason: "Pending.resolutions must be a valid prefix antichain",
        state: fallback,
      };
    }
    let round: PendingRound | null = null;
    if (pObj["round"] !== null) {
      if (typeof pObj["round"] !== "object") {
        return { ok: false, code: "INCOMPLETE_EVIDENCE", reason: "Missing round field", state: fallback };
      }
      const rObj = pObj["round"] as Record<string, unknown>;
      const intents = rObj["intents"] as Record<string, unknown> | undefined;
      const unsettled = rObj["unsettled"];
      if (
        rObj["generation"] !== obj["generation"] || obj["generation"] === 0 ||
        !isValidPair(rObj["pair"]) || !pairConfigsEqual(rObj["pair"], pair) ||
        !Array.isArray(rObj["mask"]) || !isAntichain(rObj["mask"]) ||
        canonicalStringify([...rObj["mask"]].sort()) !== canonicalStringify([...F].sort()) ||
        !intents ||
        !isValidIntentObj(intents["L"], "L") ||
        !isValidIntentObj(intents["R"], "R") ||
        !Array.isArray(unsettled) || new Set(unsettled).size !== unsettled.length ||
        !unsettled.every((side) => side === "L" || side === "R")
      ) {
        return {
          ok: false,
          code: "INCOMPLETE_EVIDENCE",
          reason: "Pending.round is missing required intents or metadata",
          state: fallback,
        };
      }
      if (unsettled.length === 0) {
        return {
          ok: false,
          code: "HYBRID_IMAGE",
          reason: "Active Pending.round cannot have empty unsettled sides (SplitPlan/SplitSettle)",
          state: fallback,
        };
      }
      const unsettledSides = unsettled as Side[];
      round = {
        generation: obj["generation"],
        pair: rObj["pair"],
        mask: canonicalizeAntichain(rObj["mask"] as string[]),
        intents: {
          L: intents["L"],
          R: intents["R"],
        },
        unsettled: unsettledSides,
      };
    }

    if (round === null && rawRes.length === 0) {
      return {
        ok: false,
        code: "INVARIANT_VIOLATION",
        reason: "Pending must be omitted when both round and resolutions are empty",
        state: fallback,
      };
    }
    pending = {
      round,
      resolutions: canonicalizeAntichain(rawRes),
    };
  }

  // P15 & C03: Verify PendingBases invariant for all outstanding resolutions
  const normBL = normalizeTree(B["L"]);
  const normBR = normalizeTree(B["R"]);
  const normS = normalizeTree(obj["S"]);
  for (const scope of pending?.resolutions ?? []) {
    const sRead = readPath(normS, scope);
    const blRead = readPath(normBL, scope);
    const brRead = readPath(normBR, scope);
    if (
      !sRead.readable ||
      !blRead.readable ||
      !brRead.readable ||
      treesEqual(blRead.value, sRead.value) ||
      treesEqual(brRead.value, sRead.value)
    ) {
      return {
        ok: false,
        code: "INVARIANT_VIOLATION",
        reason: `Resolution scope "${scope}" violates PendingBases invariant`,
        state: fallback,
      };
    }
  }

  const draft: SyncState = {
    version: obj["version"],
    pair,
    generation: obj["generation"],
    maxGeneration: obj["maxGeneration"],
    B: { L: normBL, R: normBR },
    S: normS,
    F: canonicalizeAntichain(F),
    receipts: {
      L: receipts["L"],
      R: receipts["R"],
    },
    ...(pending !== undefined ? { pending } : {}),
    ...(typeof obj["frozenReason"] === "string"
      ? { frozenReason: obj["frozenReason"] }
      : {}),
    requiredClosures: [],
  };
  const state: SyncState = {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };
  if (!consistentEvidence(state)) {
    return { ok: false, code: "HYBRID_IMAGE", reason: "Inconsistent receipt, intent or baseline", state: fallback };
  }
  if (canonicalStringify(obj["requiredClosures"]) !== canonicalStringify(state.requiredClosures)) {
    return { ok: false, code: "INCOMPLETE_EVIDENCE", reason: "Closure references do not match this image", state: fallback };
  }

  return {
    ok: true,
    state,
    effects: [],
    events: ["state_reloaded"],
  };
}

function consistentEvidence(state: SyncState): boolean {
  const round = state.pending?.round;
  for (const side of ["L", "R"] as const) {
    const current = state.receipts[side];
    if (!round) {
      if (current.kind !== "init" && current.generation !== state.generation) return false;
      continue;
    }
    const intent = round.intents[side];
    const old = intent.oldReceipt;
    if (intent.endpoint !== state.pair[side].id || intent.path !== state.pair[side].path ||
        old.endpoint !== intent.endpoint ||
        (old.kind !== "init" && old.generation !== round.generation - 1)) return false;
    const waiting = round.unsettled.includes(side);
    if (waiting ? !receiptsEqual(current, old) :
        current.kind === "init" || current.generation !== round.generation) return false;

    // Even after one success, the frozen baseline remains available in B.
    const baseline = state.B[side];
    const absorbed = mix(round.mask, baseline, intent.expectedInput);
    const success = mix(round.mask, baseline, state.S);
    if (!treesEqual(intent.output, mix(round.mask, intent.expectedInput, state.S)) ||
        !treesEqual(intent.successBaseline, success) ||
        !treesEqual(baseline, !waiting && current.kind === "ok" ? success : absorbed)) return false;
  }
  return true;
}

export function validateClosures(
  state: SyncState,
  retainedClosureIds: ReadonlySet<string>,
): { readonly ok: boolean; readonly missing: readonly string[] } {
  const required = computeRequiredClosures(state);
  const missing: string[] = [];
  for (const ref of required) {
    if (!retainedClosureIds.has(ref.id)) {
      missing.push(ref.id);
    }
  }
  return { ok: missing.length === 0, missing };
}

export function reconstructIntentOutputs(
  inputs: ReconstructionInputs,
):
  | {
      readonly ok: true;
      readonly O: { readonly L: TreeNode; readonly R: TreeNode };
      readonly K: { readonly L: TreeNode; readonly R: TreeNode };
    }
  | { readonly ok: false; readonly reason: string } {
  if (
    !Array.isArray(inputs.mask) || !isAntichain(inputs.mask) ||
    !isValidNode(inputs.B?.L) || !isValidNode(inputs.B?.R) ||
    !isValidNode(inputs.S) ||
    !isValidNode(inputs.E?.L) || !isValidNode(inputs.E?.R) ||
    !inputs.planVersion
  ) {
    return {
      ok: false,
      reason: "Missing indispensable immutable inputs (mask, B, S, E, or planVersion)",
    };
  }
  if (inputs.planVersion !== inputs.expectedPlanVersion) {
    return {
      ok: false,
      reason: `Plan version mismatch: expected ${inputs.expectedPlanVersion}, got ${inputs.planVersion}`,
    };
  }
  return {
    ok: true,
    O: {
      L: mix(inputs.mask, inputs.E.L, inputs.S),
      R: mix(inputs.mask, inputs.E.R, inputs.S),
    },
    K: {
      L: mix(inputs.mask, inputs.B.L, inputs.S),
      R: mix(inputs.mask, inputs.B.R, inputs.S),
    },
  };
}

export function publishStateCas(
  currentPublished: SyncState,
  expectedVersion: number,
  candidateState: SyncState,
): TransitionResult<SyncState> {
  if (currentPublished.version !== expectedVersion) {
    return {
      ok: false,
      code: "STALE_STATE_VERSION",
      reason: `CAS failed: expected version ${expectedVersion}, but current published version is ${currentPublished.version}`,
      state: currentPublished,
    };
  }
  if (candidateState.version !== currentPublished.version + 1 ||
      candidateState.generation < currentPublished.generation ||
      candidateState.generation > currentPublished.generation + 1 ||
      !pairConfigsEqual(candidateState.pair, currentPublished.pair)) {
    return {
      ok: false,
      code: "STALE_STATE_VERSION",
      reason: "Candidate must be the next publication for the same pair and generation sequence",
      state: currentPublished,
    };
  }
  // Validate candidate image completeness via canonical round-trip
  const check = deserializeState(serializeState(candidateState));
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      reason: check.reason,
      state: currentPublished,
    };
  }
  return {
    ok: true,
    state: check.state,
    effects: [],
    events: ["state_published"],
  };
}

export function evaluateControlledRestore(
  evidence: ControlledRestoreEvidence,
): TransitionResult<SyncState> {
  const fallback = evidence.trustedCheckpoint ?? emptyFallbackState();

  const reject = (reason: string): TransitionResult<SyncState> => ({
    ok: false,
    code: "RECOVERY_UNTRUSTED",
    reason,
    state: {
      ...fallback,
      frozenReason: reason,
    },
  });

  if (!evidence.writersStopped || !evidence.restartJobsStopped) {
    return reject("Writers and restart jobs must be stopped before restore");
  }
  if (!evidence.isolatedBeforeRollback) {
    return reject("All workbenches must be isolated BEFORE rollback");
  }
  if (
    !evidence.channelsIsolated.L ||
    !evidence.channelsIsolated.R ||
    !evidence.channelsIsolated.coordinator
  ) {
    return reject("Old channels on L, R, and coordinator must all be isolated");
  }
  if (
    !evidence.queuesDrainedBeforeRollback.writes ||
    !evidence.queuesDrainedBeforeRollback.cancels ||
    !evidence.queuesDrainedBeforeRollback.statePubs
  ) {
    return reject("Accepted/in-flight writes, cancellations, and state publications must all be drained before rollback");
  }
  if (!evidence.trustedCheckpoint) {
    return reject("An independently trusted settled checkpoint is required");
  }
  const cp = evidence.trustedCheckpoint;
  if (cp.frozenReason !== undefined || !deserializeState(canonicalStringify(cp)).ok) {
    return reject("Trusted checkpoint is frozen or inconsistent");
  }
  if (cp.pending?.round != null) {
    return reject("Trusted checkpoint must be settled (no active in-flight round)");
  }
  const closureCheck = validateClosures(cp, new Set(evidence.retainedClosureIds));
  if (!closureCheck.ok) {
    return reject(`Trusted checkpoint is missing required closures: ${closureCheck.missing.join(", ")}`);
  }
  if (!evidence.freshReceipts) {
    return reject("Fresh endpoint receipts must be established in isolation");
  }
  if (
    !isValidReceipt(evidence.freshReceipts.L) || evidence.freshReceipts.L.kind !== "init" ||
    !isValidReceipt(evidence.freshReceipts.R) || evidence.freshReceipts.R.kind !== "init" ||
    receiptsEqual(evidence.freshReceipts.L, cp.receipts.L) ||
    receiptsEqual(evidence.freshReceipts.R, cp.receipts.R) ||
    evidence.freshReceipts.L.endpoint !== cp.pair.L.id ||
    evidence.freshReceipts.R.endpoint !== cp.pair.R.id
  ) {
    return reject("Fresh receipts must be distinct from old receipts and match endpoint identities");
  }
  if (!evidence.readbackVerified.L || !evidence.readbackVerified.R) {
    return reject("Fresh receipts and state must be read back and verified on both sides");
  }
  if (!evidence.isolationPreservedAcrossRestart) {
    return reject("Isolation must be preserved across restarts during rebuild");
  }
  if (cp.generation >= cp.maxGeneration) {
    return reject("Generation space exhausted on trusted checkpoint");
  }

  const draft: SyncState = {
    version: cp.version + 1,
    pair: cp.pair,
    generation: cp.generation + 1,
    maxGeneration: cp.maxGeneration,
    B: cp.B,
    S: cp.S,
    F: cp.F,
    receipts: evidence.freshReceipts,
    ...(cp.pending !== undefined ? { pending: cp.pending } : {}),
    requiredClosures: [],
  };
  const restoredState: SyncState = {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };

  return {
    ok: true,
    state: restoredState,
    effects: [],
    events: ["controlled_restore_verified"],
  };
}
