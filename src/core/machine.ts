import { computeTreePlan } from "./merge.js";
import {
  canonicalizeAntichain,
  contentDigest,
  isAncestor,
  isAntichain,
  isValidNode,
  isValidPath,
  mix,
  normalizeTree,
  readPath,
  treesEqual,
  writePath,
} from "./tree.js";
import type {
  ClosureRef,
  EndpointIntent,
  InitialStateConfig,
  NodePath,
  PairConfig,
  Pending,
  PendingRound,
  PlanWithVerdictResult,
  Receipt,
  RootSnapshots,
  SyncState,
  TransitionEffect,
  TransitionResult,
  VerdictChoice,
  VerdictTicket,
} from "./types.js";

const DEFAULT_MAX_GENERATION = Number.MAX_SAFE_INTEGER;

export function isValidPair(value: unknown): value is PairConfig {
  const pair = value as PairConfig | undefined;
  return typeof pair?.planVersion === "string" && pair.planVersion.length > 0 &&
    [pair.L, pair.R].every((endpoint) =>
      typeof endpoint?.id === "string" && endpoint.id.length > 0 &&
      typeof endpoint.path === "string" && endpoint.path.length > 0);
}

export function isValidReceipt(value: unknown): value is Receipt {
  const receipt = value as Receipt | undefined;
  if (typeof receipt?.endpoint !== "string" || !receipt.endpoint) return false;
  if (receipt.kind === "init") return typeof receipt.token === "string" && receipt.token !== "";
  return (receipt.kind === "ok" || receipt.kind === "stop") &&
    Number.isSafeInteger(receipt.generation) && receipt.generation > 0;
}

export function receiptsEqual(a: Receipt, b: Receipt): boolean {
  if (a.kind !== b.kind || a.endpoint !== b.endpoint) return false;
  if (a.kind === "init" && b.kind === "init") return a.token === b.token;
  if (a.kind === "ok" && b.kind === "ok") return a.generation === b.generation;
  if (a.kind === "stop" && b.kind === "stop") return a.generation === b.generation;
  return false;
}

export function pairConfigsEqual(a: PairConfig, b: PairConfig): boolean {
  return (
    a.L.id === b.L.id &&
    a.L.path === b.L.path &&
    a.R.id === b.R.id &&
    a.R.path === b.R.path &&
    a.planVersion === b.planVersion
  );
}

export function computeRequiredClosures(state: SyncState): readonly ClosureRef[] {
  const refs: ClosureRef[] = [
    { role: "baseline_L", id: contentDigest({ role: "B.L", node: state.B.L }) },
    { role: "baseline_R", id: contentDigest({ role: "B.R", node: state.B.R }) },
    { role: "target_S", id: contentDigest({ role: "S", node: state.S }) },
  ];
  const round = state.pending?.round;
  if (round) {
    refs.push(
      { role: "old_receipt_L", id: contentDigest({ role: "oldR.L", r: round.intents.L.oldReceipt }) },
      { role: "old_receipt_R", id: contentDigest({ role: "oldR.R", r: round.intents.R.oldReceipt }) },
      { role: "intent_E_L", id: contentDigest({ role: "E.L", g: round.generation, n: round.intents.L.expectedInput }) },
      { role: "intent_O_L", id: contentDigest({ role: "O.L", g: round.generation, n: round.intents.L.output }) },
      { role: "intent_K_L", id: contentDigest({ role: "K.L", g: round.generation, n: round.intents.L.successBaseline }) },
      { role: "intent_E_R", id: contentDigest({ role: "E.R", g: round.generation, n: round.intents.R.expectedInput }) },
      { role: "intent_O_R", id: contentDigest({ role: "O.R", g: round.generation, n: round.intents.R.output }) },
      { role: "intent_K_R", id: contentDigest({ role: "K.R", g: round.generation, n: round.intents.R.successBaseline }) },
    );
  }
  return refs;
}

export function createInitialState(config: InitialStateConfig): SyncState {
  const maxGeneration = config.maxGeneration ?? DEFAULT_MAX_GENERATION;
  if (!isValidPair(config.pair) || !isValidNode(config.initialTree) ||
      !Number.isSafeInteger(maxGeneration) || maxGeneration < 0) {
    throw new Error("Invalid initial pair, tree or generation limit");
  }
  const tree = normalizeTree(config.initialTree);
  const receipts = config.initialReceipts ?? {
    L: { kind: "init", endpoint: config.pair.L.id, token: "init-0" },
    R: { kind: "init", endpoint: config.pair.R.id, token: "init-0" },
  };
  for (const side of ["L", "R"] as const) {
    const receipt = receipts[side];
    if (!isValidReceipt(receipt) || receipt.kind !== "init" || receipt.endpoint !== config.pair[side].id) {
      throw new Error("Initialization requires matching fresh endpoint receipts");
    }
  }
  const draft: SyncState = {
    version: 0,
    pair: config.pair,
    generation: 0,
    maxGeneration,
    B: { L: tree, R: tree },
    S: tree,
    F: [],
    receipts,
    requiredClosures: [],
  };
  return {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };
}

export function canAdmitRound(state: SyncState): boolean {
  if (state.frozenReason !== undefined) return false;
  return !(state.pending?.round != null);
}

function buildPending(
  round: PendingRound | null,
  resolutions: readonly NodePath[],
): Pending | undefined {
  const canonicalRes = canonicalizeAntichain(resolutions);
  if (round === null && canonicalRes.length === 0) {
    return undefined;
  }
  return { round, resolutions: canonicalRes };
}

function observeResolutions(
  state: SyncState,
  EL: RootSnapshots["L"],
  ER: RootSnapshots["R"],
): Set<NodePath> {
  const oldResolutions = state.pending?.resolutions ?? [];
  const held = new Set<NodePath>();
  for (const scope of oldResolutions) {
    const targetRead = readPath(state.S, scope);
    if (!targetRead.readable) {
      held.add(scope);
      continue;
    }
    const lRead = readPath(EL, scope);
    const rRead = readPath(ER, scope);
    const observedOnL = lRead.readable && treesEqual(lRead.value, targetRead.value);
    const observedOnR = rRead.readable && treesEqual(rRead.value, targetRead.value);
    if (!observedOnL && !observedOnR) {
      held.add(scope);
    }
  }
  return held;
}

function buildWriteEffect(
  generation: number,
  intent: EndpointIntent,
): TransitionEffect {
  return {
    kind: "write_endpoint",
    side: intent.side,
    generation,
    endpoint: intent.endpoint,
    path: intent.path,
    expectedContent: intent.expectedInput,
    expectedReceipt: intent.oldReceipt,
    newContent: intent.output,
    newReceipt: {
      kind: "ok",
      endpoint: intent.endpoint,
      generation,
    },
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

function validChoice(choice: VerdictChoice): boolean {
  return isValidPath(choice?.path) && isValidNode(choice.value) &&
    Array.isArray(choice.replaces) && choice.replaces.every(isValidPath);
}

export function planScan(
  state: SyncState,
  snapshots: RootSnapshots,
): TransitionResult<SyncState> {
  if (state.frozenReason !== undefined) {
    return {
      ok: false,
      code: "STATE_FROZEN",
      reason: `State is frozen: ${state.frozenReason}`,
      state,
    };
  }
  if (!canAdmitRound(state)) {
    return {
      ok: false,
      code: "ROUND_ACTIVE",
      reason: "Cannot start a new scan while a round has unsettled endpoints",
      state,
    };
  }
  if (!isValidNode(snapshots.L) || !isValidNode(snapshots.R)) {
    return {
      ok: false,
      code: "INVALID_TREE",
      reason: "Snapshots must be valid canonical TreeNodes",
      state,
    };
  }

  const EL = normalizeTree(snapshots.L);
  const ER = normalizeTree(snapshots.R);
  const held = observeResolutions(state, EL, ER);
  const computation = computeTreePlan(
    state.B.L,
    state.B.R,
    state.S,
    EL,
    ER,
    held,
  );
  const newF = canonicalizeAntichain(computation.conflicts);

  if (newF.length === 1 && newF[0] === "") {
    const nextPending = buildPending(null, Array.from(held));
    const draft: SyncState = {
      version: state.version + 1,
      pair: state.pair,
      generation: state.generation,
      maxGeneration: state.maxGeneration,
      B: state.B,
      S: state.S,
      F: newF,
      receipts: state.receipts,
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
      effects: [
        {
          kind: "request_verdict",
          stateVersion: nextState.version,
          generation: nextState.generation,
          conflicts: newF,
          snapshots: { L: EL, R: ER },
        },
      ],
      events: ["scan_frozen_root"],
    };
  }

  if (state.generation >= state.maxGeneration) {
    return {
      ok: false,
      code: "GENERATION_EXHAUSTED",
      reason: "Monotonic generation space is exhausted; refusing to wrap or reuse generations",
      state,
    };
  }

  const nextGen = state.generation + 1;
  const newS = mix(newF, state.S, computation.merged);
  const newBL = mix(newF, state.B.L, EL);
  const newBR = mix(newF, state.B.R, ER);
  const OL = mix(newF, EL, newS);
  const OR = mix(newF, ER, newS);
  const KL = mix(newF, newBL, newS);
  const KR = mix(newF, newBR, newS);

  const intentL: EndpointIntent = {
    side: "L",
    endpoint: state.pair.L.id,
    path: state.pair.L.path,
    oldReceipt: state.receipts.L,
    expectedInput: EL,
    output: OL,
    successBaseline: KL,
    stopAuthorized: false,
  };
  const intentR: EndpointIntent = {
    side: "R",
    endpoint: state.pair.R.id,
    path: state.pair.R.path,
    oldReceipt: state.receipts.R,
    expectedInput: ER,
    output: OR,
    successBaseline: KR,
    stopAuthorized: false,
  };
  const round: PendingRound = {
    generation: nextGen,
    pair: state.pair,
    mask: newF,
    intents: { L: intentL, R: intentR },
    unsettled: ["L", "R"],
  };
  const nextPending = buildPending(round, Array.from(held));

  const draft: SyncState = {
    version: state.version + 1,
    pair: state.pair,
    generation: nextGen,
    maxGeneration: state.maxGeneration,
    B: { L: newBL, R: newBR },
    S: newS,
    F: newF,
    receipts: state.receipts,
    ...(nextPending !== undefined ? { pending: nextPending } : {}),
    requiredClosures: [],
  };
  const nextState: SyncState = {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };

  const effects: TransitionEffect[] = [
    buildWriteEffect(nextGen, intentL),
    buildWriteEffect(nextGen, intentR),
  ];
  if (newF.length > 0) {
    effects.push({
      kind: "request_verdict",
      stateVersion: nextState.version,
      generation: nextGen,
      conflicts: newF,
      snapshots: { L: EL, R: ER },
    });
  }

  return {
    ok: true,
    state: nextState,
    effects,
    events: newF.length > 0 ? ["scan_planned_with_conflicts"] : ["scan_planned_clean"],
  };
}

export function applyVerdict(
  state: SyncState,
  snapshots: RootSnapshots,
  ticket: VerdictTicket,
): TransitionResult<SyncState> {
  if (state.frozenReason !== undefined) {
    return {
      ok: false,
      code: "STATE_FROZEN",
      reason: `State is frozen: ${state.frozenReason}`,
      state,
    };
  }
  if (!canAdmitRound(state)) {
    return {
      ok: false,
      code: "ROUND_ACTIVE",
      reason: "Cannot absorb verdict while a round has unsettled endpoints",
      state,
    };
  }
  if (!isValidNode(snapshots.L) || !isValidNode(snapshots.R)) {
    return {
      ok: false,
      code: "INVALID_TREE",
      reason: "Snapshots must be valid canonical TreeNodes",
      state,
    };
  }

  const EL = normalizeTree(snapshots.L);
  const ER = normalizeTree(snapshots.R);
  const oldResolutions = state.pending?.resolutions ?? [];

  if (
    !isValidPair(ticket?.pair) ||
    !isValidNode(ticket.boundB?.L) || !isValidNode(ticket.boundB?.R) ||
    !isValidNode(ticket.boundS) ||
    !isValidNode(ticket.reviewedSnapshots?.L) || !isValidNode(ticket.reviewedSnapshots?.R) ||
    !Array.isArray(ticket.boundF) || !isAntichain(ticket.boundF) ||
    !Array.isArray(ticket.boundResolutions) || !isAntichain(ticket.boundResolutions) ||
    !Array.isArray(ticket.choices) || !ticket.choices.every(validChoice) ||
    !Array.isArray(ticket.reviewedChoices) || !ticket.reviewedChoices.every(validChoice)
  ) {
    return { ok: false, code: "INVALID_VERDICT", reason: "Incomplete or malformed review evidence", state };
  }

  if (
    ticket.boundStateVersion !== state.version ||
    ticket.boundGeneration !== state.generation ||
    !pairConfigsEqual(ticket.pair, state.pair) ||
    !treesEqual(ticket.boundB.L, state.B.L) ||
    !treesEqual(ticket.boundB.R, state.B.R) ||
    !treesEqual(ticket.boundS, state.S) ||
    !arraysEqual(canonicalizeAntichain(ticket.boundF), state.F) ||
    !arraysEqual(canonicalizeAntichain(ticket.boundResolutions), oldResolutions) ||
    !treesEqual(ticket.reviewedSnapshots.L, EL) ||
    !treesEqual(ticket.reviewedSnapshots.R, ER) ||
    ticket.choices.length !== ticket.reviewedChoices.length ||
    ticket.choices.some((choice, i) => {
      const reviewed = ticket.reviewedChoices[i]!;
      return choice.path !== reviewed.path || !treesEqual(choice.value, reviewed.value) ||
        !arraysEqual(choice.replaces, reviewed.replaces);
    })
  ) {
    return {
      ok: false,
      code: "STALE_VERDICT",
      reason: "Verdict ticket does not match current state context or reviewed endpoint snapshots",
      state,
    };
  }

  if (ticket.choices.length === 0) {
    return {
      ok: false,
      code: "INVALID_VERDICT",
      reason: "Verdict ticket must specify at least one choice",
      state,
    };
  }
  const choicePaths = ticket.choices.map((choice) => choice.path);
  if (new Set(choicePaths).size !== choicePaths.length || !isAntichain(choicePaths)) {
    return {
      ok: false,
      code: "INVALID_VERDICT",
      reason: "Verdict choice paths must be distinct and form a prefix antichain",
      state,
    };
  }

  const held = observeResolutions(state, EL, ER);
  const computation = computeTreePlan(
    state.B.L,
    state.B.R,
    state.S,
    EL,
    ER,
    held,
  );
  const currentConflicts = canonicalizeAntichain(computation.conflicts);

  for (const choice of ticket.choices) {
    if (!state.F.includes(choice.path) || !currentConflicts.includes(choice.path)) {
      return {
        ok: false,
        code: "UNAUTHORIZED_SCOPE",
        reason: `Choice path "${choice.path}" is not an exact member of both old F and current conflict frontier`,
        state,
      };
    }
  }

  for (const choice of ticket.choices) {
    const expectedReplaces = oldResolutions
      .filter((u) => isAncestor(choice.path, u))
      .sort();
    const provided = [...choice.replaces].sort();
    if (
      new Set(choice.replaces).size !== choice.replaces.length ||
      !arraysEqual(provided, expectedReplaces)
    ) {
      return {
        ok: false,
        code: "INVALID_COVERAGE",
        reason: `Choice at "${choice.path}" must explicitly replace exact covered scopes [${expectedReplaces.join(", ")}]`,
        state,
      };
    }
  }

  if (state.generation >= state.maxGeneration) {
    return {
      ok: false,
      code: "GENERATION_EXHAUSTED",
      reason: "Monotonic generation space is exhausted",
      state,
    };
  }

  let merged = computation.merged;
  const remainingConflictSet = new Set(currentConflicts);
  for (const choice of ticket.choices) {
    remainingConflictSet.delete(choice.path);
    merged = writePath(merged, choice.path, normalizeTree(choice.value));
  }
  const newF = canonicalizeAntichain(Array.from(remainingConflictSet));

  const nextGen = state.generation + 1;
  const newS = mix(newF, state.S, merged);
  const newBL = mix(newF, state.B.L, EL);
  const newBR = mix(newF, state.B.R, ER);
  const OL = mix(newF, EL, newS);
  const OR = mix(newF, ER, newS);
  const KL = mix(newF, newBL, newS);
  const KR = mix(newF, newBR, newS);

  for (const choice of ticket.choices) {
    for (const replaced of choice.replaces) {
      held.delete(replaced);
    }
    held.delete(choice.path);
    const chosenVal = normalizeTree(choice.value);
    const lRead = readPath(EL, choice.path);
    const rRead = readPath(ER, choice.path);
    const seenOnL = lRead.readable && treesEqual(lRead.value, chosenVal);
    const seenOnR = rRead.readable && treesEqual(rRead.value, chosenVal);
    if (!seenOnL && !seenOnR) {
      held.add(choice.path);
    }
  }

  const intentL: EndpointIntent = {
    side: "L",
    endpoint: state.pair.L.id,
    path: state.pair.L.path,
    oldReceipt: state.receipts.L,
    expectedInput: EL,
    output: OL,
    successBaseline: KL,
    stopAuthorized: false,
  };
  const intentR: EndpointIntent = {
    side: "R",
    endpoint: state.pair.R.id,
    path: state.pair.R.path,
    oldReceipt: state.receipts.R,
    expectedInput: ER,
    output: OR,
    successBaseline: KR,
    stopAuthorized: false,
  };
  const round: PendingRound = {
    generation: nextGen,
    pair: state.pair,
    mask: newF,
    intents: { L: intentL, R: intentR },
    unsettled: ["L", "R"],
  };
  const nextPending = buildPending(round, Array.from(held));

  const draft: SyncState = {
    version: state.version + 1,
    pair: state.pair,
    generation: nextGen,
    maxGeneration: state.maxGeneration,
    B: { L: newBL, R: newBR },
    S: newS,
    F: newF,
    receipts: state.receipts,
    ...(nextPending !== undefined ? { pending: nextPending } : {}),
    requiredClosures: [],
  };
  const nextState: SyncState = {
    ...draft,
    requiredClosures: computeRequiredClosures(draft),
  };

  const effects: TransitionEffect[] = [
    buildWriteEffect(nextGen, intentL),
    buildWriteEffect(nextGen, intentR),
  ];
  if (newF.length > 0) {
    effects.push({
      kind: "request_verdict",
      stateVersion: nextState.version,
      generation: nextGen,
      conflicts: newF,
      snapshots: { L: EL, R: ER },
    });
  }

  return {
    ok: true,
    state: nextState,
    effects,
    events: ["verdict_adopted"],
  };
}

export function planWithVerdict(
  state: SyncState,
  snapshots: RootSnapshots,
  ticket: VerdictTicket | null,
): PlanWithVerdictResult {
  if (ticket === null) {
    return {
      verdictAccepted: false,
      transition: planScan(state, snapshots),
    };
  }
  const verdictRes = applyVerdict(state, snapshots, ticket);
  if (verdictRes.ok) {
    return {
      verdictAccepted: true,
      transition: verdictRes,
    };
  }
  if (
    verdictRes.code === "STATE_FROZEN" ||
    verdictRes.code === "ROUND_ACTIVE" ||
    verdictRes.code === "INVALID_TREE" ||
    verdictRes.code === "GENERATION_EXHAUSTED"
  ) {
    return {
      verdictAccepted: false,
      rejectionCode: verdictRes.code,
      rejectionReason: verdictRes.reason,
      transition: verdictRes,
    };
  }
  return {
    verdictAccepted: false,
    rejectionCode: verdictRes.code,
    rejectionReason: verdictRes.reason,
    transition: planScan(state, snapshots),
  };
}
