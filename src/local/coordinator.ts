import { randomUUID } from "node:crypto";
import type { Cid, KernelClient } from "@ipab/kernel-client";
import {
  createInitialState,
  evaluateControlledRestore,
  inspectEndpointRecovery,
  isValidPair,
  pairConfigsEqual,
  receiptsEqual,
  treesEqual,
  planScan,
  planWithVerdict,
  settleEndpoint,
  type ControlledRestoreEvidence,
  type EndpointOutcome,
  type NodePath,
  type PairConfig,
  type Receipt,
  type RootSnapshots,
  type Side,
  type StopEndpointEffect,
  type SyncState,
  type TreeNode,
  type VerdictChoice,
  type VerdictTicket,
  type WriteEndpointEffect,
} from "../core/index.js";
import {
  commitEndpointStop,
  commitEndpointWrite,
  DEFAULT_RECEIPT_PATH,
  DEFAULT_WORK_PATH,
  readEndpointSnapshot,
  writeEndpointInitialState,
  type EndpointPaths,
} from "./endpoint-adapter.js";
import {
  DEFAULT_STATE_PATH,
  loadWholeState,
  publishWholeState,
  type PublishedStateSnapshot,
} from "./state-store.js";
import { readChannel, rotateChannel } from "./channel.js";

export interface CoordinatorEndpointTarget {
  readonly id: string;
  readonly client: KernelClient;
  readonly workPath?: string;
  readonly receiptPath?: string;
}

export interface LocalSyncCoordinatorConfig {
  readonly coordinatorClient: KernelClient;
  readonly statePath?: string;
  readonly L: CoordinatorEndpointTarget;
  readonly R: CoordinatorEndpointTarget;
  readonly planVersion?: string;
  readonly faultHooks?: CoordinatorFaultHooks;
}

/**
 * Optional deterministic fault-injection hooks for M2 physical fault testing.
 * Never alters merge semantics — only injects crashes, dropped responses, or delays at I/O boundaries.
 */
export interface CoordinatorFaultHooks {
  /** Called right after `/state` publishes a new round, before any endpoint writes are dispatched. */
  onAfterPublishPlan?: (state: SyncState, stateCid: Cid) => Promise<void> | void;
  /** Called before dispatching a write to `side`; return `"drop_request"` to drop before arrival. */
  onBeforeEndpointWrite?: (
    side: Side,
    effect: WriteEndpointEffect,
  ) => Promise<"proceed" | "drop_request"> | "proceed" | "drop_request";
  /** Called after remote endpoint commit succeeds; throw to simulate dropped response / crash! */
  onAfterEndpointCommit?: (side: Side, effect: WriteEndpointEffect) => Promise<void> | void;
  /** Called before settling `side` in coordinator `/state`; throw to simulate crash before settlement. */
  onBeforeSettle?: (side: Side, outcome: EndpointOutcome) => Promise<void> | void;
  /** Order in which L and R are dispatched/settled. Default `["L", "R"]`. */
  sideOrder?: readonly [Side, Side];
}

export interface CoordinatorStatus {
  readonly initialized: boolean;
  readonly isolated: boolean;
  readonly channelEpoch: number;
  readonly stateCid: Cid | null;
  readonly state: SyncState | null;
  readonly conflicts: readonly NodePath[];
  readonly pendingUnsettled: readonly Side[];
  readonly pendingResolutions: readonly NodePath[];
  readonly frozenReason: string | null;
}

export interface ScanOperationResult {
  readonly ok: boolean;
  readonly stateCid: Cid | null;
  readonly state: SyncState | null;
  readonly conflicts: readonly NodePath[];
  readonly ticketId?: string;
  readonly errorCode?: string;
  readonly errorReason?: string;
}

export interface RollbackIsolationHandle {
  readonly isolatedEpoch: number;
  readonly channelsIsolated: { readonly L: boolean; readonly R: boolean; readonly coordinator: boolean };
  readonly queuesDrainedBeforeRollback: { readonly writes: boolean; readonly cancels: boolean; readonly statePubs: boolean };
}

export class LocalSyncCoordinator {
  readonly #coordinatorClient: KernelClient;
  readonly #statePath: string;
  readonly #endpoints: {
    readonly L: { readonly id: string; readonly client: KernelClient; readonly paths: EndpointPaths };
    readonly R: { readonly id: string; readonly client: KernelClient; readonly paths: EndpointPaths };
  };
  readonly #pair: PairConfig;
  readonly #faultHooks: CoordinatorFaultHooks;

  // Single-flight serialization queue so concurrent requests cannot start overlapping rounds (S10)
  #queue: Promise<unknown> = Promise.resolve();

  // Rollback isolation state
  #isolated = false;
  #phase: "open" | "draining" | "closed" | "restoring" | "verified" | "opening" | "failed" = "open";
  #channelCid: Cid | null | undefined;
  #topology: string | undefined;
  #channelEpoch = 1;
  #inFlightWrites = 0;
  #inFlightCancels = 0;
  #inFlightStatePubs = 0;
  #inFlightAbort = new AbortController();

  constructor(config: LocalSyncCoordinatorConfig) {
    const workL = config.L.workPath ?? DEFAULT_WORK_PATH;
    const workR = config.R.workPath ?? DEFAULT_WORK_PATH;
    const receiptL = config.L.receiptPath ?? DEFAULT_RECEIPT_PATH;
    const receiptR = config.R.receiptPath ?? DEFAULT_RECEIPT_PATH;

    // T03: reject duplicated/misbound peer configuration
    if (new Set([config.L.client.endpoint, config.R.client.endpoint, config.coordinatorClient.endpoint]).size !== 3) {
      throw new Error(
        `Misbound pair: L and R reference the same workbench endpoint and work path (${workL})`,
      );
    }
    if (config.L.id === config.R.id) {
      throw new Error(`Misbound pair: L and R must have distinct endpoint IDs (${config.L.id})`);
    }
    const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    if (overlaps(workL, receiptL) || overlaps(workR, receiptR) ||
        overlaps(workL, `${receiptL}.sync-channel`) || overlaps(workR, `${receiptR}.sync-channel`)) {
      throw new Error("Protected receipt path must be distinct from synchronized /work path");
    }

    this.#coordinatorClient = config.coordinatorClient;
    this.#statePath = config.statePath ?? DEFAULT_STATE_PATH;
    this.#endpoints = {
      L: { id: config.L.id, client: config.L.client, paths: { workPath: workL, receiptPath: receiptL } },
      R: { id: config.R.id, client: config.R.client, paths: { workPath: workR, receiptPath: receiptR } },
    };
    this.#pair = {
      L: { id: config.L.id, path: workL },
      R: { id: config.R.id, path: workR },
      planVersion: config.planVersion ?? "m2-plan-v1",
    };
    this.#faultHooks = config.faultHooks ?? {};
  }

  get pair(): PairConfig {
    return this.#pair;
  }

  get channelEpoch(): number {
    return this.#channelEpoch;
  }

  get isIsolated(): boolean {
    return this.#isolated;
  }

  #serialize<T>(
    fn: (topologyCheck: {
      readonly verifiedSides: ReadonlySet<Side>;
      readonly unreachableErrors: ReadonlyMap<Side, unknown>;
    }) => Promise<T>,
    options?: { readonly allowUnreachablePeers?: boolean },
  ): Promise<T> {
    if (this.#isolated) return Promise.reject(new Error("Coordinator isolated for rollback"));
    const run = this.#queue.then(async () => {
      this.#assertNotIsolated();
      const check = await this.#checkTopology(options);
      const cid = check.channel?.cid ?? null;
      if (check.channel?.value.isolated || (this.#channelCid !== undefined && this.#channelCid !== cid)) {
        this.#isolated = true;
        throw new Error("Coordinator isolated or superseded by rollback");
      }
      this.#channelCid = cid;
      return fn({
        verifiedSides: check.verifiedSides,
        unreachableErrors: check.unreachableErrors,
      });
    });
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #paths(side: Side): EndpointPaths {
    return { ...this.#endpoints[side].paths, channelCid: this.#channelCid ?? null };
  }

  #parsePersistedTopology(
    raw: string,
    coordinatorDeviceId: string,
  ): { readonly leftId: string; readonly rightId: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Sync workbench topology mismatch");
    }
    if (!Array.isArray(parsed) || parsed.length !== 7) {
      throw new Error("Sync workbench topology mismatch");
    }
    const [coordId, statePath, pair, leftId, leftReceiptPath, rightId, rightReceiptPath] = parsed;
    if (
      typeof coordId !== "string" || coordId.length === 0 ||
      typeof statePath !== "string" ||
      !isValidPair(pair) ||
      typeof leftId !== "string" || leftId.length === 0 ||
      typeof leftReceiptPath !== "string" ||
      typeof rightId !== "string" || rightId.length === 0 ||
      typeof rightReceiptPath !== "string" ||
      coordId !== coordinatorDeviceId ||
      statePath !== this.#statePath ||
      !pairConfigsEqual(pair, this.#pair) ||
      leftReceiptPath !== this.#endpoints.L.paths.receiptPath ||
      rightReceiptPath !== this.#endpoints.R.paths.receiptPath ||
      new Set([coordId, leftId, rightId]).size !== 3
    ) {
      throw new Error("Sync workbench topology mismatch");
    }
    const canonical = JSON.stringify([
      coordId, this.#statePath, this.#pair,
      leftId, this.#endpoints.L.paths.receiptPath,
      rightId, this.#endpoints.R.paths.receiptPath,
    ]);
    if (canonical !== raw) {
      throw new Error("Sync workbench topology mismatch");
    }
    return { leftId, rightId };
  }

  async #checkTopology(options?: { readonly allowUnreachablePeers?: boolean }) {
    const [channel, coordinator] = await Promise.all([
      readChannel(this.#coordinatorClient, `${this.#statePath}.sync-channel`),
      this.#coordinatorClient.kernel.inspect(),
    ]);

    if (!options?.allowUnreachablePeers) {
      const [left, right] = await Promise.all([
        this.#endpoints.L.client.kernel.inspect(),
        this.#endpoints.R.client.kernel.inspect(),
      ]);
      if (new Set([left.deviceId, right.deviceId, coordinator.deviceId]).size !== 3) {
        throw new Error("Expected three distinct workbench identities");
      }
      const topology = JSON.stringify([
        coordinator.deviceId, this.#statePath, this.#pair,
        left.deviceId, this.#endpoints.L.paths.receiptPath,
        right.deviceId, this.#endpoints.R.paths.receiptPath,
      ]);
      if ((channel && channel.value.topology !== topology) || (this.#topology && this.#topology !== topology)) {
        throw new Error("Sync workbench topology mismatch");
      }
      this.#topology = topology;
      return {
        channel,
        verifiedSides: new Set<Side>(["L", "R"]),
        unreachableErrors: new Map<Side, unknown>(),
      };
    }

    const [leftRes, rightRes] = await Promise.allSettled([
      this.#endpoints.L.client.kernel.inspect(),
      this.#endpoints.R.client.kernel.inspect(),
    ]);
    if (leftRes.status === "fulfilled" && rightRes.status === "fulfilled") {
      const left = leftRes.value;
      const right = rightRes.value;
      if (new Set([left.deviceId, right.deviceId, coordinator.deviceId]).size !== 3) {
        throw new Error("Expected three distinct workbench identities");
      }
      const topology = JSON.stringify([
        coordinator.deviceId, this.#statePath, this.#pair,
        left.deviceId, this.#endpoints.L.paths.receiptPath,
        right.deviceId, this.#endpoints.R.paths.receiptPath,
      ]);
      if ((channel && channel.value.topology !== topology) || (this.#topology && this.#topology !== topology)) {
        throw new Error("Sync workbench topology mismatch");
      }
      this.#topology = topology;
      return {
        channel,
        verifiedSides: new Set<Side>(["L", "R"]),
        unreachableErrors: new Map<Side, unknown>(),
      };
    }

    // One or both peers are temporarily unreachable during recovery: strictly validate
    // the persisted topology record and only mark peers whose physical deviceId matched.
    if (!channel) {
      throw leftRes.status === "rejected" ? leftRes.reason : (rightRes as PromiseRejectedResult).reason;
    }
    const { leftId, rightId } = this.#parsePersistedTopology(
      channel.value.topology,
      coordinator.deviceId,
    );
    const verifiedSides = new Set<Side>();
    const unreachableErrors = new Map<Side, unknown>();
    if (leftRes.status === "fulfilled") {
      if (leftRes.value.deviceId !== leftId) {
        throw new Error("Sync workbench topology mismatch");
      }
      verifiedSides.add("L");
    } else {
      unreachableErrors.set("L", leftRes.reason);
    }
    if (rightRes.status === "fulfilled") {
      if (rightRes.value.deviceId !== rightId) {
        throw new Error("Sync workbench topology mismatch");
      }
      verifiedSides.add("R");
    } else {
      unreachableErrors.set("R", rightRes.reason);
    }
    if (this.#topology && this.#topology !== channel.value.topology) {
      throw new Error("Sync workbench topology mismatch");
    }
    this.#topology = channel.value.topology;
    return { channel, verifiedSides, unreachableErrors };
  }

  async #rotateChannels(isolated: boolean): Promise<void> {
    const next = { token: randomUUID(), isolated, topology: this.#topology! };
    const targets = [
      { client: this.#coordinatorClient, path: `${this.#statePath}.sync-channel` },
      ...(["L", "R"] as const).map(side => ({
        client: this.#endpoints[side].client, path: `${this.#endpoints[side].paths.receiptPath}.sync-channel`,
      })),
    ];
    // Close C first and open C last: interrupted restores stay closed across restart.
    if (!isolated) targets.reverse();
    for (const { client, path } of targets) {
      const previous = isolated ? (await readChannel(client, path))?.cid ?? null : this.#channelCid!;
      const cid = await rotateChannel(client, path, previous, next);
      if (client === this.#coordinatorClient) this.#channelCid = cid;
    }
  }

  #assertNotIsolated(): void {
    if (this.#isolated) {
      throw new Error("Coordinator channels are isolated for rollback; reopen after verified restore");
    }
  }

  #composeSignal(external?: AbortSignal): AbortSignal {
    if (!external) return this.#inFlightAbort.signal;
    return AbortSignal.any([external, this.#inFlightAbort.signal]);
  }

  async status(signal?: AbortSignal): Promise<CoordinatorStatus> {
    const channel = await readChannel(this.#coordinatorClient, `${this.#statePath}.sync-channel`, signal);
    const isolated = this.#isolated || channel?.value.isolated === true;
    const loaded = await loadWholeState(this.#coordinatorClient, {
      statePath: this.#statePath,
      signal,
    });
    if (loaded.status === "absent") {
      return {
        initialized: false,
        isolated,
        channelEpoch: this.#channelEpoch,
        stateCid: null,
        state: null,
        conflicts: [],
        pendingUnsettled: [],
        pendingResolutions: [],
        frozenReason: null,
      };
    }
    if (loaded.status === "corrupt") {
      return {
        initialized: true,
        isolated,
        channelEpoch: this.#channelEpoch,
        stateCid: loaded.stateCid,
        state: null,
        conflicts: [],
        pendingUnsettled: [],
        pendingResolutions: [],
        frozenReason: `${loaded.code}: ${loaded.reason}`,
      };
    }
    const { state, stateCid } = loaded.snapshot;
    return {
      initialized: true,
      isolated,
      channelEpoch: this.#channelEpoch,
      stateCid,
      state,
      conflicts: state.F,
      pendingUnsettled: state.pending?.round?.unsettled ?? [],
      pendingResolutions: state.pending?.resolutions ?? [],
      frozenReason: state.frozenReason ?? null,
    };
  }

  /**
   * Initialize L, R, and coordinator `/state` from an agreed common initial tree.
   */
  async initialize(
    initialTree: TreeNode,
    options: { readonly initToken?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly state: SyncState; readonly stateCid: Cid }> {
    return this.#serialize(async () => {
      this.#assertNotIsolated();
      const sig = this.#composeSignal(options.signal);
      const existing = await loadWholeState(this.#coordinatorClient, { statePath: this.#statePath, signal: sig });
      if (existing.status !== "absent") throw new Error("Coordinator state already exists");
      const token = options.initToken ?? `init-${randomUUID().slice(0, 8)}`;
      const initialReceipts: { readonly L: Receipt; readonly R: Receipt } = {
        L: { kind: "init", endpoint: this.#pair.L.id, token },
        R: { kind: "init", endpoint: this.#pair.R.id, token },
      };

      const state = createInitialState({
        pair: this.#pair,
        initialTree,
        initialReceipts,
      });

      if (this.#channelCid !== null) throw new Error("Existing Sync channel requires owner recovery");
      await this.#rotateChannels(false);
      this.#assertNotIsolated();
      for (const side of ["L", "R"] as const) {
        await writeEndpointInitialState(this.#endpoints[side].client, initialTree, initialReceipts[side], this.#paths(side), sig);
      }

      const pub = await this.#publishState(null, state, new Map(), sig);
      if (!pub.ok) {
        throw new Error(`Failed to initialize coordinator state: ${pub.reason}`);
      }
      return { state, stateCid: pub.stateCid };
    });
  }

  /**
   * Startup / mid-round recovery from published `/state` ONLY (L06, C04, R01–R09).
   * Must complete before admitting fresh scans or verdicts.
   */
  async recover(signal?: AbortSignal): Promise<ScanOperationResult> {
    return this.#serialize(async (topologyCheck) => {
      this.#assertNotIsolated();
      const sig = this.#composeSignal(signal);
      return this.#recoverUnlocked(sig, topologyCheck);
    }, { allowUnreachablePeers: true });
  }

  /**
   * Run one sync round:
   * 1. Recover any durable unsettled round first (L06)
   * 2. Read L & R snapshots
   * 3. Plan via pure M1 `planScan`
   * 4. Persist `/state` BEFORE sending any endpoint writes
   * 5. Execute guarded endpoint commits & settle each terminal side independently
   */
  async scan(signal?: AbortSignal): Promise<ScanOperationResult> {
    return this.#serialize(async () => {
      this.#assertNotIsolated();
      const sig = this.#composeSignal(signal);

      // Step 1: Always recover published state before fresh work
      const recovered = await this.#recoverUnlocked(sig);
      if (!recovered.ok || !recovered.state || !recovered.stateCid) {
        return recovered;
      }
      if (recovered.state.frozenReason !== undefined) {
        return {
          ok: false,
          stateCid: recovered.stateCid,
          state: recovered.state,
          conflicts: recovered.state.F,
          errorCode: "STATE_FROZEN",
          errorReason: recovered.state.frozenReason,
        };
      }
      if (recovered.state.pending?.round) {
        return {
          ok: false,
          stateCid: recovered.stateCid,
          state: recovered.state,
          conflicts: recovered.state.F,
          errorCode: "ROUND_ACTIVE",
          errorReason: "Active round still unsettled after recovery attempt",
        };
      }

      // Step 2: Read L & R snapshots (one fixed root per endpoint)
      const [snapL, snapR] = await Promise.all([
        readEndpointSnapshot(
          this.#endpoints.L.client,
          "L",
          this.#endpoints.L.id,
          this.#endpoints.L.paths,
          sig,
        ),
        readEndpointSnapshot(
          this.#endpoints.R.client,
          "R",
          this.#endpoints.R.id,
          this.#endpoints.R.paths,
          sig,
        ),
      ]);
      const snapshots: RootSnapshots = {
        L: snapL.snapshot.content,
        R: snapR.snapshot.content,
      };

      // Step 3: Pure M1 planScan
      const planned = planScan(recovered.state, snapshots);
      if (!planned.ok) {
        return {
          ok: false,
          stateCid: recovered.stateCid,
          state: recovered.state,
          conflicts: recovered.state.F,
          errorCode: planned.code,
          errorReason: planned.reason,
        };
      }

      // Step 4: Persist `/state` BEFORE sending any endpoint writes!
      const pub = await this.#publishState(
        recovered.stateCid,
        planned.state,
        new Map(),
        sig,
      );
      if (!pub.ok) {
        return {
          ok: false,
          stateCid: recovered.stateCid,
          state: recovered.state,
          conflicts: recovered.state.F,
          errorCode: "STALE_STATE_VERSION",
          errorReason: pub.reason,
        };
      }

      await this.#faultHooks.onAfterPublishPlan?.(planned.state, pub.stateCid);

      // Step 5: Execute guarded writes & settle each side independently
      return this.#executeAndSettleActiveRound(planned.state, pub.stateCid, sig);
    });
  }

  /**
   * Create and persist a retained review ticket bound to current state & full reviewed roots (G03, R15).
   * `reviewedChoices` are bound immutably inside `/state/closures/tickets/<id>/`.
   */
  async createReviewTicket(
    reviewedChoices: readonly VerdictChoice[],
    signal?: AbortSignal,
  ): Promise<{ readonly ticketId: string; readonly ticket: VerdictTicket; readonly stateCid: Cid }> {
    return this.#serialize(async () => {
      this.#assertNotIsolated();
      const sig = this.#composeSignal(signal);
      const recovered = await this.#recoverUnlocked(sig);
      if (!recovered.ok || recovered.state?.pending?.round || recovered.state?.frozenReason) {
        throw new Error("Cannot review unsettled or untrusted state");
      }

      const loaded = await loadWholeState(this.#coordinatorClient, {
        statePath: this.#statePath,
        signal: sig,
      });
      if (loaded.status !== "ok") {
        throw new Error("Cannot create review ticket without valid published state");
      }
      const { state, stateCid, retainedTickets } = loaded.snapshot;

      const [snapL, snapR] = await Promise.all([
        readEndpointSnapshot(
          this.#endpoints.L.client,
          "L",
          this.#endpoints.L.id,
          this.#endpoints.L.paths,
          sig,
        ),
        readEndpointSnapshot(
          this.#endpoints.R.client,
          "R",
          this.#endpoints.R.id,
          this.#endpoints.R.paths,
          sig,
        ),
      ]);

      const ticketId = `ticket-${randomUUID().slice(0, 8)}`;
      const ticket: VerdictTicket = {
        boundStateVersion: state.version,
        boundGeneration: state.generation,
        pair: state.pair,
        boundB: state.B,
        boundS: state.S,
        boundF: state.F,
        boundResolutions: state.pending?.resolutions ?? [],
        reviewedSnapshots: {
          L: snapL.snapshot.content,
          R: snapR.snapshot.content,
        },
        reviewedChoices,
        choices: reviewedChoices,
      };

      const nextTickets = new Map(retainedTickets);
      nextTickets.set(ticketId, ticket);
      const pub = await this.#publishState(stateCid, state, nextTickets, sig);
      if (!pub.ok) {
        throw new Error(`Failed to retain review ticket in /state: ${pub.reason}`);
      }
      return { ticketId, ticket, stateCid: pub.stateCid };
    });
  }

  /**
   * Submit a verdict using a previously retained review ticket (R11, R15).
   * Re-reads BOTH endpoints, validates against the independently retained `reviewedChoices`,
   * publishes the new round atomically, and dispatches endpoint commits.
   */
  async submitVerdict(
    ticketId: string,
    submittedChoices: readonly VerdictChoice[],
    signal?: AbortSignal,
  ): Promise<ScanOperationResult & { readonly verdictAccepted: boolean }> {
    return this.#serialize(async () => {
      this.#assertNotIsolated();
      const sig = this.#composeSignal(signal);

      // Recover first
      const recovered = await this.#recoverUnlocked(sig);
      if (!recovered.ok || !recovered.state || !recovered.stateCid) {
        return { ...recovered, verdictAccepted: false };
      }
      const loaded = await loadWholeState(this.#coordinatorClient, {
        statePath: this.#statePath,
        signal: sig,
      });
      if (loaded.status !== "ok") {
        return {
          ok: false,
          verdictAccepted: false,
          stateCid: null,
          state: null,
          conflicts: [],
          errorCode: "INCOMPLETE_EVIDENCE",
          errorReason: "Published state unavailable",
        };
      }

      const retained = loaded.snapshot.retainedTickets.get(ticketId);
      if (!retained) {
        return {
          ok: false,
          verdictAccepted: false,
          stateCid: loaded.snapshot.stateCid,
          state: loaded.snapshot.state,
          conflicts: loaded.snapshot.state.F,
          errorCode: "STALE_VERDICT",
          errorReason: `Retained review ticket "${ticketId}" not found in /state`,
        };
      }

      // Bind submitted choices against independently retained reviewedChoices (R15)
      const ticketToValidate: VerdictTicket = {
        ...retained,
        choices: submittedChoices,
      };

      const [snapL, snapR] = await Promise.all([
        readEndpointSnapshot(
          this.#endpoints.L.client,
          "L",
          this.#endpoints.L.id,
          this.#endpoints.L.paths,
          sig,
        ),
        readEndpointSnapshot(
          this.#endpoints.R.client,
          "R",
          this.#endpoints.R.id,
          this.#endpoints.R.paths,
          sig,
        ),
      ]);
      const currentSnapshots: RootSnapshots = {
        L: snapL.snapshot.content,
        R: snapR.snapshot.content,
      };

      const verdictResult = planWithVerdict(
        loaded.snapshot.state,
        currentSnapshots,
        ticketToValidate,
      );
      if (!verdictResult.verdictAccepted || !verdictResult.transition.ok) {
        return {
          ok: false,
          verdictAccepted: false,
          stateCid: loaded.snapshot.stateCid,
          state: loaded.snapshot.state,
          conflicts: loaded.snapshot.state.F,
          errorCode: verdictResult.rejectionCode ?? "INVALID_VERDICT",
          errorReason: verdictResult.rejectionReason ?? "Verdict rejected",
        };
      }

      const nextState = verdictResult.transition.state;
      // Release obsolete ticket once adopted into published round
      const nextTickets = new Map(loaded.snapshot.retainedTickets);
      nextTickets.delete(ticketId);

      const pub = await this.#publishState(
        loaded.snapshot.stateCid,
        nextState,
        nextTickets,
        sig,
      );
      if (!pub.ok) {
        return {
          ok: false,
          verdictAccepted: false,
          stateCid: loaded.snapshot.stateCid,
          state: loaded.snapshot.state,
          conflicts: loaded.snapshot.state.F,
          errorCode: "STALE_STATE_VERSION",
          errorReason: pub.reason,
        };
      }

      await this.#faultHooks.onAfterPublishPlan?.(nextState, pub.stateCid);
      const settled = await this.#executeAndSettleActiveRound(nextState, pub.stateCid, sig);
      return { ...settled, verdictAccepted: true };
    });
  }

  /**
   * Step 1 of Controlled Rollback (B01–B05):
   * Stop admitting work, bump channel epoch, abort & drain ALL in-flight writes, stops, and state CAS
   * BEFORE any rollback takes effect!
   */
  async isolateForRollback(): Promise<RollbackIsolationHandle> {
    if (this.#phase !== "open" && this.#phase !== "failed") throw new Error("Rollback already in progress");
    this.#phase = "draining";
    this.#isolated = true;
    this.#channelEpoch += 1;
    this.#inFlightAbort.abort(new Error("Coordinator channels isolated for rollback"));

    // Wait for any serialized in-flight operations to drain completely
    await this.#queue;
    try {
      await this.#checkTopology();
      await this.#rotateChannels(true);
      this.#phase = "closed";
    } catch (error) {
      this.#phase = "failed";
      throw error;
    }

    return {
      isolatedEpoch: this.#channelEpoch,
      channelsIsolated: { L: true, R: true, coordinator: true },
      queuesDrainedBeforeRollback: {
        writes: this.#inFlightWrites === 0,
        cancels: this.#inFlightCancels === 0,
        statePubs: this.#inFlightStatePubs === 0,
      },
    };
  }

  /**
   * Guarded stale-request execution helper (for B02/B03 testing):
   * Rejects any stale write/stop/state-CAS whose captured `epoch` no longer matches current `#channelEpoch`.
   */
  isChannelEpochActive(capturedEpoch: number): boolean {
    return !this.#isolated && capturedEpoch === this.#channelEpoch;
  }

  /**
   * Step 2 of Controlled Rollback (B01–B05):
   * Strictly validates `ControlledRestoreEvidence` via M1 `validateControlledRestore()` BEFORE modifying
   * any workbench. Restores L, R, and C `/state` ONLY while isolated, installs fresh receipts, and verifies readback.
   */
  async controlledRestore(
    evidence: ControlledRestoreEvidence,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly state: SyncState; readonly stateCid: Cid } | { readonly ok: false; readonly code: string; readonly reason: string }> {
    // Enforce isolation BEFORE rollback!
    if (this.#phase !== "closed") {
      return {
        ok: false,
        code: "RECOVERY_UNTRUSTED",
        reason: "Cannot execute controlled rollback while channels are open; isolate before rollback first",
      };
    }

    this.#phase = "restoring";
    try {
      const result = await this.#restore(evidence, signal);
      this.#phase = result.ok ? "verified" : "closed";
      return result;
    } catch (error) {
      this.#phase = "failed";
      throw error;
    }
  }

  async #restore(evidence: ControlledRestoreEvidence, signal?: AbortSignal) {
    const loaded = await loadWholeState(this.#coordinatorClient, {
      statePath: this.#statePath,
      signal,
    });
    const prevStateCid = loaded.status === "ok" ? loaded.snapshot.stateCid : loaded.status === "corrupt" ? loaded.stateCid : null;

    const validated = evaluateControlledRestore(evidence);
    if (!validated.ok) {
      return {
        ok: false as const,
        code: validated.code,
        reason: validated.reason,
      };
    }

    const restoredState = validated.state;
    if (!pairConfigsEqual(restoredState.pair, this.#pair)) {
      return { ok: false as const, code: "RECOVERY_UNTRUSTED", reason: "Checkpoint pair mismatch" };
    }
    if (restoredState.F.length || restoredState.pending?.resolutions.length) {
      return { ok: false as const, code: "RECOVERY_UNTRUSTED",
        reason: "Logical baselines cannot restore unresolved physical user trees" };
    }
    // Restore endpoints L and R with fresh receipts while isolated
    for (const side of ["L", "R"] as const) {
      await writeEndpointInitialState(this.#endpoints[side].client, restoredState.B[side],
        restoredState.receipts[side], this.#paths(side), signal, "restore");
    }

    // Verify readback on L and R before publishing restored state
    const [readL, readR] = await Promise.all([
      readEndpointSnapshot(
        this.#endpoints.L.client,
        "L",
        this.#endpoints.L.id,
        this.#endpoints.L.paths,
        signal,
      ),
      readEndpointSnapshot(
        this.#endpoints.R.client,
        "R",
        this.#endpoints.R.id,
        this.#endpoints.R.paths,
        signal,
      ),
    ]);
    if (!readL.snapshot.receipt || !readR.snapshot.receipt ||
        !receiptsEqual(readL.snapshot.receipt, restoredState.receipts.L) ||
        !receiptsEqual(readR.snapshot.receipt, restoredState.receipts.R) ||
        !treesEqual(readL.snapshot.content, restoredState.B.L) ||
        !treesEqual(readR.snapshot.content, restoredState.B.R)) {
      return {
        ok: false as const,
        code: "RECOVERY_UNTRUSTED",
        reason: "Fresh receipt readback failed during isolated restore",
      };
    }

    const pub = await publishWholeState(
      this.#coordinatorClient,
      prevStateCid,
      restoredState,
      { statePath: this.#statePath, retainedTickets: new Map(), channelCid: this.#channelCid, signal },
    );
    if (!pub.ok) {
      return {
        ok: false as const,
        code: "STALE_STATE_VERSION",
        reason: `Failed to publish restored state: ${pub.reason}`,
      };
    }

    const verified = await loadWholeState(this.#coordinatorClient, { statePath: this.#statePath, signal });
    if (verified.status !== "ok" || verified.snapshot.stateCid !== pub.stateCid) {
      throw new Error("Restored coordinator state failed readback");
    }
    return {
      ok: true as const,
      state: restoredState,
      stateCid: pub.stateCid,
    };
  }

  /**
   * Step 3 of Controlled Rollback: reopen fresh channels ONLY after verified isolated restore.
   */
  async reopenAfterRestore(): Promise<void> {
    if (this.#phase !== "verified") throw new Error("Cannot reopen without a verified isolated restore");
    this.#phase = "opening";
    try {
      await this.#rotateChannels(false);
    } catch (error) {
      this.#phase = "failed";
      throw error;
    }
    this.#inFlightAbort = new AbortController();
    this.#channelEpoch += 1;
    this.#isolated = false;
    this.#phase = "open";
  }

  async #publishState(
    prevStateCid: Cid | null,
    nextState: SyncState,
    retainedTickets: ReadonlyMap<string, VerdictTicket>,
    signal?: AbortSignal,
  ) {
    const capturedEpoch = this.#channelEpoch;
    this.#inFlightStatePubs += 1;
    try {
      if (!this.isChannelEpochActive(capturedEpoch)) {
        return {
          ok: false as const,
          conflictKind: "path" as const,
          reason: "Stale state publication fenced by channel isolation",
        };
      }
      return await publishWholeState(
        this.#coordinatorClient,
        prevStateCid,
        nextState,
        { statePath: this.#statePath, retainedTickets, channelCid: this.#channelCid, signal },
      );
    } finally {
      this.#inFlightStatePubs -= 1;
    }
  }

  async #recoverUnlocked(
    signal?: AbortSignal,
    topologyCheck?: {
      readonly verifiedSides: ReadonlySet<Side>;
      readonly unreachableErrors: ReadonlyMap<Side, unknown>;
    },
  ): Promise<ScanOperationResult> {
    const loaded = await loadWholeState(this.#coordinatorClient, {
      statePath: this.#statePath,
      signal,
    });
    if (loaded.status === "absent") {
      return {
        ok: false,
        stateCid: null,
        state: null,
        conflicts: [],
        errorCode: "INCOMPLETE_EVIDENCE",
        errorReason: "Coordinator /state is not initialized",
      };
    }
    if (loaded.status === "corrupt") {
      return {
        ok: false,
        stateCid: loaded.stateCid,
        state: null,
        conflicts: [],
        errorCode: loaded.code,
        errorReason: loaded.reason,
      };
    }

    let state = loaded.snapshot.state;
    if (!pairConfigsEqual(state.pair, this.#pair) || state.frozenReason !== undefined) {
      return { ok: false, stateCid: loaded.snapshot.stateCid, state, conflicts: state.F,
        errorCode: "STATE_FROZEN", errorReason: state.frozenReason ?? "Published pair or plan version mismatch" };
    }
    let stateCid = loaded.snapshot.stateCid;
    const retainedTickets = loaded.snapshot.retainedTickets;

    if (!state.pending?.round) {
      return {
        ok: true,
        stateCid,
        state,
        conflicts: state.F,
      };
    }

    // Reconcile all verified reachable unsettled sides first (symmetric for L-down or R-down);
    // never read or settle a side whose physical deviceId was not verified in this recovery pass.
    const order = this.#faultHooks.sideOrder ?? (["L", "R"] as const);
    const verifiedSides = topologyCheck?.verifiedSides ?? new Set<Side>(["L", "R"]);
    const unreachableErrors = topologyCheck?.unreachableErrors ?? new Map<Side, unknown>();
    const unsettledUnreachable: Side[] = [];

    for (const side of order) {
      if (!state.pending?.round?.unsettled.includes(side)) {
        continue;
      }
      if (!verifiedSides.has(side)) {
        unsettledUnreachable.push(side);
        continue;
      }
      const res = await this.#reconcileSide(side, state, stateCid, retainedTickets, signal);
      state = res.state;
      stateCid = res.stateCid;
      if (state.frozenReason !== undefined) {
        return {
          ok: false,
          stateCid,
          state,
          conflicts: state.F,
          errorCode: "STATE_FROZEN",
          errorReason: state.frozenReason,
        };
      }
    }

    if (unsettledUnreachable.length > 0) {
      const failedSide = unsettledUnreachable[0]!;
      throw unreachableErrors.get(failedSide) ?? new Error(`Endpoint ${failedSide} is unreachable`);
    }

    return {
      ok: true,
      stateCid,
      state,
      conflicts: state.F,
    };
  }

  async #executeAndSettleActiveRound(
    initialState: SyncState,
    initialStateCid: Cid,
    signal?: AbortSignal,
  ): Promise<ScanOperationResult> {
    let state = initialState;
    let stateCid = initialStateCid;
    const loaded = await loadWholeState(this.#coordinatorClient, {
      statePath: this.#statePath,
      signal,
    });
    if (loaded.status !== "ok" || loaded.snapshot.stateCid !== stateCid) {
      throw new Error("Published plan changed before dispatch");
    }
    const retainedTickets = loaded.snapshot.retainedTickets;

    const round = state.pending?.round;
    if (!round) {
      return { ok: true, stateCid, state, conflicts: state.F };
    }

    const order = this.#faultHooks.sideOrder ?? (["L", "R"] as const);
    const capturedEpoch = this.#channelEpoch;

    // Dispatch guarded writes to both sides independently
    for (const side of order) {
      if (!state.pending?.round?.unsettled.includes(side)) continue;
      const intent = state.pending.round.intents[side];
      const effect: WriteEndpointEffect = {
        kind: "write_endpoint",
        side,
        generation: state.pending.round.generation,
        endpoint: intent.endpoint,
        path: intent.path,
        expectedContent: intent.expectedInput,
        expectedReceipt: intent.oldReceipt,
        newContent: intent.output,
        newReceipt: {
          kind: "ok",
          endpoint: intent.endpoint,
          generation: state.pending.round.generation,
        },
      };

      const action = (await this.#faultHooks.onBeforeEndpointWrite?.(side, effect)) ?? "proceed";
      if (action === "drop_request") {
        // Request dropped before arrival — leave pending for recovery!
        continue;
      }

      if (!this.isChannelEpochActive(capturedEpoch)) {
        throw new Error("Endpoint write fenced by channel isolation");
      }

      this.#inFlightWrites += 1;
      let commitRes;
      try {
        commitRes = await commitEndpointWrite(
          this.#endpoints[side].client,
          effect,
          this.#paths(side),
          signal,
        );
      } finally {
        this.#inFlightWrites -= 1;
      }

      if (commitRes.applied) {
        await this.#faultHooks.onAfterEndpointCommit?.(side, effect);
      }

      // Always reconcile from endpoint snapshot (reads terminal ok(n) or authorizes stop(n) if drifted)
      const reconciled = await this.#reconcileSide(side, state, stateCid, retainedTickets, signal);
      state = reconciled.state;
      stateCid = reconciled.stateCid;
      if (state.frozenReason !== undefined) {
        return {
          ok: false,
          stateCid,
          state,
          conflicts: state.F,
          errorCode: "STATE_FROZEN",
          errorReason: state.frozenReason,
        };
      }
    }

    return {
      ok: true,
      stateCid,
      state,
      conflicts: state.F,
    };
  }

  async #reconcileSide(
    side: Side,
    currentState: SyncState,
    currentStateCid: Cid,
    retainedTickets: ReadonlyMap<string, VerdictTicket>,
    signal?: AbortSignal,
  ): Promise<{ readonly state: SyncState; readonly stateCid: Cid }> {
    let state = currentState;
    let stateCid = currentStateCid;
    const capturedEpoch = this.#channelEpoch;

    // Bounded reconciliation loop (max 4 iterations handles retry_write -> conflict -> authorize_stop -> readback -> settle)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!state.pending?.round?.unsettled.includes(side)) {
        return { state, stateCid };
      }

      const snap = await readEndpointSnapshot(
        this.#endpoints[side].client,
        side,
        this.#endpoints[side].id,
        this.#endpoints[side].paths,
        signal,
      );

      const inspected = inspectEndpointRecovery(state, snap.snapshot);
      if (!inspected.ok) {
        if (inspected.action === "freeze") {
          const pub = await this.#publishState(stateCid, inspected.state, retainedTickets, signal);
          if (pub.ok) {
            return { state: inspected.state, stateCid: pub.stateCid };
          }
          return { state: inspected.state, stateCid };
        }
        return { state, stateCid };
      }

      if (inspected.action === "retry_write") {
        if (!this.isChannelEpochActive(capturedEpoch)) {
          throw new Error("Retry write fenced by channel isolation");
        }
        const hookDecision =
          (await this.#faultHooks.onBeforeEndpointWrite?.(side, inspected.effect)) ?? "proceed";
        if (hookDecision === "drop_request") {
          return { state, stateCid };
        }
        if (!this.isChannelEpochActive(capturedEpoch)) throw new Error("Retry fenced by isolation");
        this.#inFlightWrites += 1;
        let commitRes;
        try {
          commitRes = await commitEndpointWrite(
            this.#endpoints[side].client,
            inspected.effect,
            this.#paths(side),
            signal,
          );
        } finally {
          this.#inFlightWrites -= 1;
        }
        if (commitRes.applied) {
          await this.#faultHooks.onAfterEndpointCommit?.(side, inspected.effect);
        }
        // Loop around to read back terminal receipt!
        continue;
      }

      if (inspected.action === "authorize_stop") {
        // Persist stopAuthorized intent if needed, then execute guarded receipt-only stop CAS
        const stopEffect: StopEndpointEffect = inspected.effect;
        if (!this.isChannelEpochActive(capturedEpoch)) {
          throw new Error("Guarded stop fenced by channel isolation");
        }
        this.#inFlightCancels += 1;
        try {
          await commitEndpointStop(
            this.#endpoints[side].client,
            stopEffect,
            this.#paths(side),
            signal,
          );
        } finally {
          this.#inFlightCancels -= 1;
        }
        // Loop around to read back terminal receipt (either stop(n) or racing ok(n) won!)
        state = inspected.state;
        continue;
      }

      // Terminal receipt observed: settle_ok or settle_stop -> single atomic coordinator `/state` CAS
      const outcome = inspected.outcome;
      await this.#faultHooks.onBeforeSettle?.(side, outcome);

      const settled = settleEndpoint(state, outcome);
      if (!settled.ok) {
        return { state, stateCid };
      }

      const pub = await this.#publishState(stateCid, settled.state, retainedTickets, signal);
      if (!pub.ok) {
        throw new Error(`Coordinator settlement CAS conflict on side ${side}: ${pub.reason}`);
      }
      return { state: settled.state, stateCid: pub.stateCid };
    }

    return { state, stateCid };
  }
}

export type { PublishedStateSnapshot };
