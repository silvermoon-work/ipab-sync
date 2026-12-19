import { computeRequiredClosures, isValidReceipt, receiptsEqual } from "./machine.js";
import {
  canonicalizeAntichain,
  isValidNode,
  normalizeTree,
  readPath,
  treesEqual,
} from "./tree.js";
import type {
  EndpointOutcome,
  EndpointSnapshot,
  Pending,
  PendingRound,
  RecoveryInspectionResult,
  SimulatedCasResult,
  SimulatedEndpoint,
  StopEndpointEffect,
  SyncState,
  TransitionResult,
  WriteEndpointEffect,
} from "./types.js";

export function inspectEndpointRecovery(
  state: SyncState,
  snapshot: EndpointSnapshot,
): RecoveryInspectionResult {
  if (state.frozenReason !== undefined) {
    return {
      ok: false,
      action: "reject",
      code: "STATE_FROZEN",
      reason: `State is frozen: ${state.frozenReason}`,
      state,
    };
  }
  const round = state.pending?.round;
  if (!round) {
    return {
      ok: false,
      action: "reject",
      code: "NO_ACTIVE_ROUND",
      reason: "No active round to recover",
      state,
    };
  }
  if (!round.unsettled.includes(snapshot.side)) {
    return {
      ok: false,
      action: "reject",
      code: "DUPLICATE_SETTLEMENT",
      reason: `Side ${snapshot.side} is already settled in generation ${round.generation}`,
      state,
    };
  }
  const intent = round.intents[snapshot.side];
  if (snapshot.endpoint !== intent.endpoint || snapshot.path !== intent.path) {
    return {
      ok: false,
      action: "reject",
      code: "ENDPOINT_MISMATCH",
      reason: "Snapshot endpoint identity or path does not match active intent",
      state,
    };
  }
  if (!isValidNode(snapshot.content)) {
    return {
      ok: false,
      action: "reject",
      code: "INVALID_TREE",
      reason: "Snapshot content is not a valid canonical TreeNode",
      state,
    };
  }

  if (!isValidReceipt(snapshot.receipt) || snapshot.receipt.endpoint !== intent.endpoint) {
    const frozenState: SyncState = {
      ...state,
      version: state.version + 1,
      frozenReason: "UNTRUSTED_RECEIPT",
    };
    return {
      ok: false,
      action: "freeze",
      code: "UNTRUSTED_RECEIPT",
      reason: "Endpoint receipt is missing, malformed, or belongs to a different endpoint",
      state: frozenState,
      effect: { kind: "freeze", reason: "UNTRUSTED_RECEIPT" },
    };
  }

  const receipt = snapshot.receipt;

  // Case 1: Old receipt still present
  if (receiptsEqual(receipt, intent.oldReceipt)) {
    const content = normalizeTree(snapshot.content);
    if (treesEqual(content, intent.expectedInput)) {
      return {
        ok: true,
        action: "retry_write",
        state,
        effect: {
          kind: "write_endpoint",
          side: intent.side,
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
        },
      };
    }

    // Same-snapshot old receipt + mismatching content authorizes guarded stop
    const updatedIntent = { ...intent, stopAuthorized: true };
    const updatedRound: PendingRound = {
      ...round,
      intents: {
        ...round.intents,
        [snapshot.side]: updatedIntent,
      },
    };
    const updatedState: SyncState = {
      ...state,
      version: state.version + 1,
      pending: {
        round: updatedRound,
        resolutions: state.pending!.resolutions,
      },
    };
    return {
      ok: true,
      action: "authorize_stop",
      state: updatedState,
      effect: {
        kind: "stop_endpoint",
        side: intent.side,
        generation: round.generation,
        endpoint: intent.endpoint,
        path: intent.path,
        expectedReceipt: intent.oldReceipt,
        newReceipt: {
          kind: "stop",
          endpoint: intent.endpoint,
          generation: round.generation,
        },
      },
    };
  }

  // Case 2: Terminal ok(n) for current generation
  if (receipt.kind === "ok" && receipt.generation === round.generation) {
    return {
      ok: true,
      action: "settle_ok",
      state,
      outcome: {
        side: snapshot.side,
        generation: round.generation,
        endpoint: intent.endpoint,
        path: intent.path,
        receipt,
      },
    };
  }

  // Case 3: Terminal stop(n) for current generation
  if (receipt.kind === "stop" && receipt.generation === round.generation) {
    return {
      ok: true,
      action: "settle_stop",
      state,
      outcome: {
        side: snapshot.side,
        generation: round.generation,
        endpoint: intent.endpoint,
        path: intent.path,
        receipt,
      },
    };
  }

  // Case 4: Unknown / wrong generation / rolled-back receipt -> freeze!
  const frozenState: SyncState = {
    ...state,
    version: state.version + 1,
    frozenReason: "UNTRUSTED_RECEIPT",
  };
  return {
    ok: false,
    action: "freeze",
    code: "UNTRUSTED_RECEIPT",
    reason: `Unexpected receipt kind=${receipt.kind} for generation ${round.generation}`,
    state: frozenState,
    effect: { kind: "freeze", reason: "UNTRUSTED_RECEIPT" },
  };
}

export function settleEndpoint(
  state: SyncState,
  outcome: EndpointOutcome,
): TransitionResult<SyncState> {
  if (state.frozenReason !== undefined) {
    return {
      ok: false,
      code: "STATE_FROZEN",
      reason: `State is frozen: ${state.frozenReason}`,
      state,
    };
  }
  const round = state.pending?.round;
  if (!round) {
    return {
      ok: false,
      code: "NO_ACTIVE_ROUND",
      reason: "No active round to settle",
      state,
    };
  }
  if (outcome.generation !== round.generation) {
    return {
      ok: false,
      code: "STALE_OUTCOME",
      reason: `Outcome generation ${outcome.generation} does not match active generation ${round.generation}`,
      state,
    };
  }
  if (!round.unsettled.includes(outcome.side)) {
    return {
      ok: false,
      code: "DUPLICATE_SETTLEMENT",
      reason: `Side ${outcome.side} has already been settled in generation ${round.generation}`,
      state,
    };
  }
  const intent = round.intents[outcome.side];
  if (outcome.endpoint !== intent.endpoint || outcome.path !== intent.path) {
    return {
      ok: false,
      code: "ENDPOINT_MISMATCH",
      reason: "Outcome endpoint identity or path does not match active intent",
      state,
    };
  }
  if (
    !isValidReceipt(outcome.receipt) ||
    outcome.receipt.endpoint !== intent.endpoint ||
    (outcome.receipt.kind !== "ok" && outcome.receipt.kind !== "stop") ||
    outcome.receipt.generation !== round.generation
  ) {
    return {
      ok: false,
      code: "UNTRUSTED_RECEIPT",
      reason: "Settlement requires a matching terminal ok(n) or stop(n) receipt for the active generation",
      state,
    };
  }

  const nextB = {
    L: state.B.L,
    R: state.B.R,
  };
  let nextResolutions = [...(state.pending?.resolutions ?? [])];

  if (outcome.receipt.kind === "ok") {
    nextB[outcome.side] = intent.successBaseline;
    // Clear only obligations whose complete exact target is contained in fixed output O[side]
    nextResolutions = nextResolutions.filter((scope) => {
      const targetRead = readPath(state.S, scope);
      const outputRead = readPath(intent.output, scope);
      if (targetRead.readable && outputRead.readable) {
        return !treesEqual(outputRead.value, targetRead.value);
      }
      return true;
    });
  }

  const nextReceipts = {
    L: state.receipts.L,
    R: state.receipts.R,
    [outcome.side]: outcome.receipt,
  };

  const remainingUnsettled = round.unsettled.filter((s) => s !== outcome.side);
  const nextRound: PendingRound | null =
    remainingUnsettled.length > 0
      ? { ...round, unsettled: remainingUnsettled }
      : null;

  const canonicalRes = canonicalizeAntichain(nextResolutions);
  const nextPending: Pending | undefined =
    nextRound === null && canonicalRes.length === 0
      ? undefined
      : { round: nextRound, resolutions: canonicalRes };

  const draft: SyncState = {
    version: state.version + 1,
    pair: state.pair,
    generation: state.generation,
    maxGeneration: state.maxGeneration,
    B: nextB,
    S: state.S,
    F: state.F,
    receipts: nextReceipts,
    ...(nextPending !== undefined ? { pending: nextPending } : {}),
    requiredClosures: [],
  };
  const nextState: SyncState = {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };

  return {
    ok: true,
    state: nextState,
    effects: [],
    events: [
      outcome.receipt.kind === "ok"
        ? `settled_${outcome.side}_ok`
        : `settled_${outcome.side}_stop`,
    ],
  };
}

export function simulateEndpointWrite(
  endpoint: SimulatedEndpoint,
  effect: WriteEndpointEffect,
): SimulatedCasResult {
  if (!receiptsEqual(endpoint.receipt, effect.expectedReceipt)) {
    return {
      applied: false,
      endpoint,
      reason: "Receipt mismatch",
    };
  }
  if (!treesEqual(endpoint.content, effect.expectedContent)) {
    return {
      applied: false,
      endpoint,
      reason: "Content mismatch",
    };
  }
  return {
    applied: true,
    endpoint: {
      content: normalizeTree(effect.newContent),
      receipt: effect.newReceipt,
    },
  };
}

export function simulateEndpointStop(
  endpoint: SimulatedEndpoint,
  effect: StopEndpointEffect,
): SimulatedCasResult {
  if (!receiptsEqual(endpoint.receipt, effect.expectedReceipt)) {
    return {
      applied: false,
      endpoint,
      reason: "Receipt mismatch",
    };
  }
  // Guarded stop NEVER alters user content
  return {
    applied: true,
    endpoint: {
      content: endpoint.content,
      receipt: effect.newReceipt,
    },
  };
}
