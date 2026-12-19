import {
  KernelApiError,
  type Cid,
  type Condition,
  type KernelClient,
} from "@ipab/kernel-client";
import {
  deserializeState,
  serializeState,
  validateClosures,
  type SyncState,
  type TreeNode,
  type VerdictTicket,
} from "../core/index.js";
import { channelGuard } from "./channel.js";
import {
  encodeJsonFile,
  encodeTreeNodeToDag,
  isNotFoundError,
  readJsonFileFromRoot,
  readTreeNodeFromRoot,
  uploadDagIncremental,
} from "./tree-codec.js";
import {
  encodeUnixFsDirectory,
  encodeUnixFsFile,
  type DirEntryInput,
  type EncodedTreeDag,
} from "./unixfs.js";

export const DEFAULT_STATE_PATH = "/state";
export const STATE_FORMAT_VERSION = "sync-state-v1";

export interface RetainedReviewRecord {
  readonly ticketId: string;
  readonly ticket: VerdictTicket;
}

export interface StatePublicationMeta {
  readonly formatVersion: string;
  readonly stateVersion: number;
  readonly generation: number;
  readonly retainedClosureIds: readonly string[];
  readonly retainedTicketIds: readonly string[];
}

export interface PublishedStateSnapshot {
  readonly rootCid: Cid;
  readonly stateCid: Cid;
  readonly state: SyncState;
  readonly meta: StatePublicationMeta;
  readonly retainedTickets: ReadonlyMap<string, VerdictTicket>;
}

export type LoadStateResult =
  | { readonly status: "absent"; readonly rootCid: Cid }
  | { readonly status: "ok"; readonly snapshot: PublishedStateSnapshot }
  | {
      readonly status: "corrupt";
      readonly rootCid: Cid;
      readonly stateCid: Cid | null;
      readonly code: "INCOMPLETE_EVIDENCE" | "CLOSURE_MISSING";
      readonly reason: string;
    };

export interface PublishStateOptions {
  readonly channelCid?: Cid | null;
  readonly statePath?: string;
  readonly retainedTickets?: ReadonlyMap<string, VerdictTicket>;
  /**
   * Optional workbench HEAD CID guard (`expectedHead`).
   * Default `null` uses path-level CAS on `statePath` so unrelated sibling edits are preserved (C03).
   * NEVER pass a `/state` CID here!
   */
  readonly expectedHead?: Cid | null;
  readonly signal?: AbortSignal;
}

export type PublishStateResult =
  | {
      readonly ok: true;
      readonly headCid: Cid;
      readonly previousHead: Cid;
      readonly stateCid: Cid;
    }
  | {
      readonly ok: false;
      readonly conflictKind: "head" | "path";
      readonly reason: string;
    };

function addLinkedTree(
  name: string,
  node: TreeNode,
  entries: DirEntryInput[],
  allBlocks: Map<Cid, Uint8Array>,
): void {
  const dag = encodeTreeNodeToDag(node);
  if (dag) {
    for (const [k, v] of dag.blocks) allBlocks.set(k, v);
    entries.push({ name, cid: dag.rootCid, tsize: dag.tsize });
  } else {
    const marker = encodeUnixFsFile(Buffer.from("absent\n", "utf8"));
    for (const [k, v] of marker.blocks) allBlocks.set(k, v);
    entries.push({ name: `${name}.absent`, cid: marker.rootCid, tsize: marker.tsize });
  }
}

/**
 * Build the complete `/state` UnixFS directory DAG with REAL DAG links for every required closure:
 * - `state.json` (canonical M1 serialized state)
 * - `meta.json` (format version, closure IDs, ticket IDs)
 * - `closures/B_L`, `closures/B_R`, `closures/S` (real linked UnixFS DAGs)
 * - `closures/round/{old_receipt_L.json, old_receipt_R.json, E_L, O_L, K_L, E_R, O_R, K_R}` when active
 * - `closures/tickets/<id>/{ticket.json, snapshot_L, snapshot_R}` for retained review tickets
 */
export function buildWholeStateDag(
  state: SyncState,
  retainedTickets: ReadonlyMap<string, VerdictTicket> = new Map(),
): EncodedTreeDag {
  const allBlocks = new Map<Cid, Uint8Array>();

  const stateJsonBytes = Buffer.from(serializeState(state), "utf8");
  const stateFile = encodeUnixFsFile(stateJsonBytes);
  for (const [k, v] of stateFile.blocks) allBlocks.set(k, v);

  const closureEntries: DirEntryInput[] = [];
  addLinkedTree("B_L", state.B.L, closureEntries, allBlocks);
  addLinkedTree("B_R", state.B.R, closureEntries, allBlocks);
  addLinkedTree("S", state.S, closureEntries, allBlocks);

  const round = state.pending?.round;
  if (round) {
    const roundEntries: DirEntryInput[] = [];
    const oldL = encodeJsonFile(round.intents.L.oldReceipt);
    for (const [k, v] of oldL.blocks) allBlocks.set(k, v);
    roundEntries.push({ name: "old_receipt_L.json", cid: oldL.cid, tsize: oldL.tsize });

    const oldR = encodeJsonFile(round.intents.R.oldReceipt);
    for (const [k, v] of oldR.blocks) allBlocks.set(k, v);
    roundEntries.push({ name: "old_receipt_R.json", cid: oldR.cid, tsize: oldR.tsize });

    addLinkedTree("E_L", round.intents.L.expectedInput, roundEntries, allBlocks);
    addLinkedTree("O_L", round.intents.L.output, roundEntries, allBlocks);
    addLinkedTree("K_L", round.intents.L.successBaseline, roundEntries, allBlocks);
    addLinkedTree("E_R", round.intents.R.expectedInput, roundEntries, allBlocks);
    addLinkedTree("O_R", round.intents.R.output, roundEntries, allBlocks);
    addLinkedTree("K_R", round.intents.R.successBaseline, roundEntries, allBlocks);

    const roundDir = encodeUnixFsDirectory(roundEntries);
    for (const [k, v] of roundDir.blocks) allBlocks.set(k, v);
    closureEntries.push({ name: "round", cid: roundDir.rootCid, tsize: roundDir.tsize });
  }

  const ticketIds = [...retainedTickets.keys()].sort();
  if (ticketIds.length > 0) {
    const ticketsEntries: DirEntryInput[] = [];
    for (const ticketId of ticketIds) {
      const ticket = retainedTickets.get(ticketId)!;
      const tEntries: DirEntryInput[] = [];
      const tFile = encodeJsonFile(ticket);
      for (const [k, v] of tFile.blocks) allBlocks.set(k, v);
      tEntries.push({ name: "ticket.json", cid: tFile.cid, tsize: tFile.tsize });
      addLinkedTree("snapshot_L", ticket.reviewedSnapshots.L, tEntries, allBlocks);
      addLinkedTree("snapshot_R", ticket.reviewedSnapshots.R, tEntries, allBlocks);
      addLinkedTree("B_L", ticket.boundB.L, tEntries, allBlocks);
      addLinkedTree("B_R", ticket.boundB.R, tEntries, allBlocks);
      addLinkedTree("S", ticket.boundS, tEntries, allBlocks);
      ticket.reviewedChoices.forEach((choice, i) =>
        addLinkedTree(`choice_${i}`, choice.value, tEntries, allBlocks),
      );
      const tDir = encodeUnixFsDirectory(tEntries);
      for (const [k, v] of tDir.blocks) allBlocks.set(k, v);
      ticketsEntries.push({ name: ticketId, cid: tDir.rootCid, tsize: tDir.tsize });
    }
    const ticketsDir = encodeUnixFsDirectory(ticketsEntries);
    for (const [k, v] of ticketsDir.blocks) allBlocks.set(k, v);
    closureEntries.push({ name: "tickets", cid: ticketsDir.rootCid, tsize: ticketsDir.tsize });
  }

  const closuresDir = encodeUnixFsDirectory(closureEntries);
  for (const [k, v] of closuresDir.blocks) allBlocks.set(k, v);

  const meta: StatePublicationMeta = {
    formatVersion: STATE_FORMAT_VERSION,
    stateVersion: state.version,
    generation: state.generation,
    retainedClosureIds: state.requiredClosures.map((c) => c.id),
    retainedTicketIds: ticketIds,
  };
  const metaFile = encodeJsonFile(meta);
  for (const [k, v] of metaFile.blocks) allBlocks.set(k, v);

  const rootDir = encodeUnixFsDirectory([
    { name: "closures", cid: closuresDir.rootCid, tsize: closuresDir.tsize },
    { name: "meta.json", cid: metaFile.cid, tsize: metaFile.tsize },
    { name: "state.json", cid: stateFile.rootCid, tsize: stateFile.tsize },
  ]);
  for (const [k, v] of rootDir.blocks) allBlocks.set(k, v);

  return {
    rootCid: rootDir.rootCid,
    tsize: rootDir.tsize,
    blocks: allBlocks,
  };
}

/**
 * Atomically publish the whole coordinator `/state` directory via ABI §4.4 CAS.
 * - Pass `previousStateCid = null` for initial publication (`expect: { kind: "absent" }`).
 * - Pass `previousStateCid = <cid>` for state transitions (`expect: { kind: "equal", cid }`).
 */
export async function publishWholeState(
  client: KernelClient,
  previousStateCid: Cid | null,
  nextState: SyncState,
  options: PublishStateOptions = {},
): Promise<PublishStateResult> {
  const statePath = options.statePath ?? DEFAULT_STATE_PATH;
  const expectedHead = options.expectedHead ?? null;
  if (expectedHead !== null && previousStateCid !== null && expectedHead === previousStateCid) {
    throw new Error(
      "Invariant violation: /state CID must never be passed as workbench expectedHead",
    );
  }

  const dag = buildWholeStateDag(nextState, options.retainedTickets ?? new Map());
  const stateCid = await uploadDagIncremental(client, dag, options.signal);

  const expect: Condition =
    previousStateCid === null
      ? { kind: "absent" }
      : { kind: "equal", cid: previousStateCid };

  try {
    const commit = await client.content.commit(
      {
        expectedHead,
        changes: [
          {
            kind: "bind",
            path: statePath,
            cid: stateCid,
            expect,
          },
          channelGuard(`${statePath}.sync-channel`, options.channelCid ?? null),
        ],
      },
      { signal: options.signal },
    );
    return {
      ok: true,
      headCid: commit.headCid,
      previousHead: commit.previousHead,
      stateCid,
    };
  } catch (err) {
    if (err instanceof KernelApiError) {
      if (err.code === "content.headConflict") {
        return { ok: false, conflictKind: "head", reason: err.message };
      }
      if (err.code === "content.pathConflict") {
        return { ok: false, conflictKind: "path", reason: err.message };
      }
    }
    throw err;
  }
}

async function verifyLinkedTreePresent(
  client: KernelClient,
  stateCid: Cid,
  closureRelPath: string,
  expectedNode: TreeNode,
  signal?: AbortSignal,
): Promise<boolean> {
  if (expectedNode.kind === "absent") {
    const marker = await readTreeNodeFromRoot(
      client,
      stateCid,
      `${closureRelPath}.absent`,
      signal,
    );
    return marker.cid !== null;
  }
  const read = await readTreeNodeFromRoot(client, stateCid, closureRelPath, signal);
  return read.cid !== null;
}

/**
 * Load and strictly verify the coordinator `/state` from ONE fixed immutable root CID.
 * Verifies:
 * 1. `state.json` deserializes cleanly under M1 `deserializeState`
 * 2. `meta.json` matches formatVersion & closure IDs under M1 `validateClosures`
 * 3. Every required physical DAG closure is actually linked & readable under `/state/closures/`
 */
export async function loadWholeState(
  client: KernelClient,
  options: {
    readonly statePath?: string;
    readonly rootCid?: Cid;
    readonly signal?: AbortSignal;
  } = {},
): Promise<LoadStateResult> {
  const statePath = options.statePath ?? DEFAULT_STATE_PATH;
  const rootCid =
    options.rootCid ?? (await client.kernel.inspect({ signal: options.signal })).headCid;

  let stateInspection;
  try {
    stateInspection = await client.content.inspect(
      { target: { root: rootCid, path: statePath } },
      { signal: options.signal },
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return { status: "absent", rootCid };
    }
    throw err;
  }

  if (stateInspection.node.kind !== "directory") {
    return {
      status: "corrupt",
      rootCid,
      stateCid: stateInspection.cid,
      code: "INCOMPLETE_EVIDENCE",
      reason: `Expected directory at ${statePath}, found ${stateInspection.node.kind}`,
    };
  }
  const stateCid = stateInspection.cid;

  // Read state.json and meta.json from the exact immutable stateCid
  let stateText: string;
  try {
    const stateFile = await readTreeNodeFromRoot(client, stateCid, "/state.json", options.signal);
    if (stateFile.node.kind !== "file") {
      return {
        status: "corrupt",
        rootCid,
        stateCid,
        code: "INCOMPLETE_EVIDENCE",
        reason: "Missing /state/state.json file",
      };
    }
    stateText = stateFile.node.value;
  } catch (err) {
    return {
      status: "corrupt",
      rootCid,
      stateCid,
      code: "INCOMPLETE_EVIDENCE",
      reason: `Failed to read /state/state.json: ${String(err)}`,
    };
  }

  const deserialized = deserializeState(stateText);
  if (!deserialized.ok) {
    return {
      status: "corrupt",
      rootCid,
      stateCid,
      code: "INCOMPLETE_EVIDENCE",
      reason: deserialized.reason,
    };
  }
  const state = deserialized.state;

  const metaRes = await readJsonFileFromRoot<StatePublicationMeta>(
    client,
    stateCid,
    "/meta.json",
    options.signal,
  );
  if (!metaRes || metaRes.value.formatVersion !== STATE_FORMAT_VERSION) {
    return {
      status: "corrupt",
      rootCid,
      stateCid,
      code: "INCOMPLETE_EVIDENCE",
      reason: "Missing or incompatible /state/meta.json formatVersion",
    };
  }

  const closureCheck = validateClosures(state, new Set(metaRes.value.retainedClosureIds));
  if (!closureCheck.ok) {
    return {
      status: "corrupt",
      rootCid,
      stateCid,
      code: "CLOSURE_MISSING",
      reason: `Missing required closure IDs: ${closureCheck.missing.join(", ")}`,
    };
  }

  // Verify actual physical DAG links exist for B.L, B.R, S, and active round intents
  const requiredLinkedChecks: Array<Promise<boolean>> = [
    verifyLinkedTreePresent(client, stateCid, "/closures/B_L", state.B.L, options.signal),
    verifyLinkedTreePresent(client, stateCid, "/closures/B_R", state.B.R, options.signal),
    verifyLinkedTreePresent(client, stateCid, "/closures/S", state.S, options.signal),
  ];

  const round = state.pending?.round;
  if (round) {
    requiredLinkedChecks.push(
      readJsonFileFromRoot(client, stateCid, "/closures/round/old_receipt_L.json", options.signal).then(
        (r) => r !== null,
      ),
      readJsonFileFromRoot(client, stateCid, "/closures/round/old_receipt_R.json", options.signal).then(
        (r) => r !== null,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/E_L",
        round.intents.L.expectedInput,
        options.signal,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/O_L",
        round.intents.L.output,
        options.signal,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/K_L",
        round.intents.L.successBaseline,
        options.signal,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/E_R",
        round.intents.R.expectedInput,
        options.signal,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/O_R",
        round.intents.R.output,
        options.signal,
      ),
      verifyLinkedTreePresent(
        client,
        stateCid,
        "/closures/round/K_R",
        round.intents.R.successBaseline,
        options.signal,
      ),
    );
  }

  const checkResults = await Promise.all(requiredLinkedChecks);
  if (checkResults.some((ok) => !ok)) {
    return {
      status: "corrupt",
      rootCid,
      stateCid,
      code: "CLOSURE_MISSING",
      reason: "One or more required DAG closures are missing from /state/closures",
    };
  }

  // Load retained review tickets if any
  const retainedTickets = new Map<string, VerdictTicket>();
  for (const ticketId of metaRes.value.retainedTicketIds) {
    const tRes = await readJsonFileFromRoot<VerdictTicket>(
      client,
      stateCid,
      `/closures/tickets/${ticketId}/ticket.json`,
      options.signal,
    );
    if (!tRes) {
      return {
        status: "corrupt",
        rootCid,
        stateCid,
        code: "CLOSURE_MISSING",
        reason: `Retained review ticket ${ticketId} missing from /state/closures/tickets`,
      };
    }
    const snapLOk = await verifyLinkedTreePresent(
      client,
      stateCid,
      `/closures/tickets/${ticketId}/snapshot_L`,
      tRes.value.reviewedSnapshots.L,
      options.signal,
    );
    const snapROk = await verifyLinkedTreePresent(
      client,
      stateCid,
      `/closures/tickets/${ticketId}/snapshot_R`,
      tRes.value.reviewedSnapshots.R,
      options.signal,
    );
    if (!snapLOk || !snapROk) {
      return {
        status: "corrupt",
        rootCid,
        stateCid,
        code: "CLOSURE_MISSING",
        reason: `Retained review ticket ${ticketId} snapshot closures missing`,
      };
    }
    retainedTickets.set(ticketId, tRes.value);
  }

  // Existence alone cannot distinguish a substituted closure from the
  // precise B/S/E/O/K, receipt and ticket material bound by this image.
  if (buildWholeStateDag(state, retainedTickets).rootCid !== stateCid) {
    return {
      status: "corrupt", rootCid, stateCid, code: "CLOSURE_MISSING",
      reason: "Published directory does not match the canonical whole-state DAG",
    };
  }

  return {
    status: "ok",
    snapshot: {
      rootCid,
      stateCid,
      state,
      meta: metaRes.value,
      retainedTickets,
    },
  };
}
