export type Side = "L" | "R";

export type NodePath = string;

export type EndpointId = string;

export type SyncPath = string;

export interface AbsentNode {
  readonly kind: "absent";
}

export interface FileNode {
  readonly kind: "file";
  readonly value: string;
}

export interface DirNode {
  readonly kind: "dir";
  readonly entries: Readonly<Record<string, TreeNode>>;
}

export type TreeNode = AbsentNode | FileNode | DirNode;

export type ReadPathResult =
  | { readonly readable: true; readonly value: TreeNode }
  | { readonly readable: false };

export type MergeResult =
  | { readonly conflict: false; readonly value: TreeNode }
  | { readonly conflict: true };

export interface InitReceipt {
  readonly kind: "init";
  readonly endpoint: EndpointId;
  readonly token: string;
}

export interface OkReceipt {
  readonly kind: "ok";
  readonly endpoint: EndpointId;
  readonly generation: number;
}

export interface StopReceipt {
  readonly kind: "stop";
  readonly endpoint: EndpointId;
  readonly generation: number;
}

export type Receipt = InitReceipt | OkReceipt | StopReceipt;

export interface EndpointConfig {
  readonly id: EndpointId;
  readonly path: SyncPath;
}

export interface PairConfig {
  readonly L: EndpointConfig;
  readonly R: EndpointConfig;
  readonly planVersion: string;
}

export interface EndpointIntent {
  readonly side: Side;
  readonly endpoint: EndpointId;
  readonly path: SyncPath;
  readonly oldReceipt: Receipt;
  readonly expectedInput: TreeNode;
  readonly output: TreeNode;
  readonly successBaseline: TreeNode;
  readonly stopAuthorized: boolean;
}

export interface PendingRound {
  readonly generation: number;
  readonly pair: PairConfig;
  readonly mask: readonly NodePath[];
  readonly intents: {
    readonly L: EndpointIntent;
    readonly R: EndpointIntent;
  };
  readonly unsettled: readonly Side[];
}

export interface Pending {
  readonly round: PendingRound | null;
  readonly resolutions: readonly NodePath[];
}

export interface ClosureRef {
  readonly role:
    | "baseline_L"
    | "baseline_R"
    | "target_S"
    | "old_receipt_L"
    | "old_receipt_R"
    | "intent_E_L"
    | "intent_O_L"
    | "intent_K_L"
    | "intent_E_R"
    | "intent_O_R"
    | "intent_K_R";
  readonly id: string;
}

export interface SyncState {
  readonly version: number;
  readonly pair: PairConfig;
  readonly generation: number;
  readonly maxGeneration: number;
  readonly B: {
    readonly L: TreeNode;
    readonly R: TreeNode;
  };
  readonly S: TreeNode;
  readonly F: readonly NodePath[];
  readonly receipts: {
    readonly L: Receipt;
    readonly R: Receipt;
  };
  readonly pending?: Pending;
  readonly frozenReason?: string;
  readonly requiredClosures: readonly ClosureRef[];
}

export interface InitialStateConfig {
  readonly pair: PairConfig;
  readonly initialTree: TreeNode;
  readonly initialReceipts?: {
    readonly L: Receipt;
    readonly R: Receipt;
  };
  readonly maxGeneration?: number;
}

export interface RootSnapshots {
  readonly L: TreeNode;
  readonly R: TreeNode;
}

export interface VerdictChoice {
  readonly path: NodePath;
  readonly value: TreeNode;
  readonly replaces: readonly NodePath[];
}

export interface VerdictTicket {
  readonly boundStateVersion: number;
  readonly boundGeneration: number;
  readonly pair: PairConfig;
  readonly boundB: {
    readonly L: TreeNode;
    readonly R: TreeNode;
  };
  readonly boundS: TreeNode;
  readonly boundF: readonly NodePath[];
  readonly boundResolutions: readonly NodePath[];
  readonly reviewedSnapshots: RootSnapshots;
  /** Retained independently at review time, not regenerated from the submission. */
  readonly reviewedChoices: readonly VerdictChoice[];
  readonly choices: readonly VerdictChoice[];
}

export interface EndpointSnapshot {
  readonly side: Side;
  readonly endpoint: EndpointId;
  readonly path: SyncPath;
  readonly content: TreeNode;
  readonly receipt: Receipt | null;
}

export interface EndpointOutcome {
  readonly side: Side;
  readonly generation: number;
  readonly endpoint: EndpointId;
  readonly path: SyncPath;
  readonly receipt: Receipt;
}

export interface WriteEndpointEffect {
  readonly kind: "write_endpoint";
  readonly side: Side;
  readonly generation: number;
  readonly endpoint: EndpointId;
  readonly path: SyncPath;
  readonly expectedContent: TreeNode;
  readonly expectedReceipt: Receipt;
  readonly newContent: TreeNode;
  readonly newReceipt: OkReceipt;
}

export interface StopEndpointEffect {
  readonly kind: "stop_endpoint";
  readonly side: Side;
  readonly generation: number;
  readonly endpoint: EndpointId;
  readonly path: SyncPath;
  readonly expectedReceipt: Receipt;
  readonly newReceipt: StopReceipt;
}

export interface RequestVerdictEffect {
  readonly kind: "request_verdict";
  readonly stateVersion: number;
  readonly generation: number;
  readonly conflicts: readonly NodePath[];
  readonly snapshots: RootSnapshots;
}

export interface FreezeEffect {
  readonly kind: "freeze";
  readonly reason: string;
}

export type TransitionEffect =
  | WriteEndpointEffect
  | StopEndpointEffect
  | RequestVerdictEffect
  | FreezeEffect;

export type CoreErrorCode =
  | "ROUND_ACTIVE"
  | "NO_ACTIVE_ROUND"
  | "STATE_FROZEN"
  | "GENERATION_EXHAUSTED"
  | "INVALID_TREE"
  | "INVALID_PATH"
  | "INVALID_VERDICT"
  | "STALE_VERDICT"
  | "INVALID_COVERAGE"
  | "UNAUTHORIZED_SCOPE"
  | "STALE_OUTCOME"
  | "DUPLICATE_SETTLEMENT"
  | "ENDPOINT_MISMATCH"
  | "UNTRUSTED_RECEIPT"
  | "INCOMPLETE_EVIDENCE"
  | "STALE_STATE_VERSION"
  | "HYBRID_IMAGE"
  | "INVARIANT_VIOLATION"
  | "CLOSURE_MISSING"
  | "RECOVERY_UNTRUSTED";

export interface TransitionSuccess<T = SyncState> {
  readonly ok: true;
  readonly state: T;
  readonly effects: readonly TransitionEffect[];
  readonly events: readonly string[];
}

export interface TransitionFailure {
  readonly ok: false;
  readonly code: CoreErrorCode;
  readonly reason: string;
  readonly state: SyncState;
}

export type TransitionResult<T = SyncState> =
  | TransitionSuccess<T>
  | TransitionFailure;

export interface PlanWithVerdictResult {
  readonly verdictAccepted: boolean;
  readonly rejectionCode?: CoreErrorCode;
  readonly rejectionReason?: string;
  readonly transition: TransitionResult<SyncState>;
}

export type RecoveryInspectionResult =
  | {
      readonly ok: true;
      readonly action: "retry_write";
      readonly state: SyncState;
      readonly effect: WriteEndpointEffect;
    }
  | {
      readonly ok: true;
      readonly action: "authorize_stop";
      readonly state: SyncState;
      readonly effect: StopEndpointEffect;
    }
  | {
      readonly ok: true;
      readonly action: "settle_ok";
      readonly state: SyncState;
      readonly outcome: EndpointOutcome;
    }
  | {
      readonly ok: true;
      readonly action: "settle_stop";
      readonly state: SyncState;
      readonly outcome: EndpointOutcome;
    }
  | {
      readonly ok: false;
      readonly action: "freeze" | "reject";
      readonly code: CoreErrorCode;
      readonly reason: string;
      readonly state: SyncState;
      readonly effect?: FreezeEffect;
    };

export interface SimulatedEndpoint {
  readonly content: TreeNode;
  readonly receipt: Receipt;
}

export interface SimulatedCasResult {
  readonly applied: boolean;
  readonly endpoint: SimulatedEndpoint;
  readonly reason?: string;
}

export interface ReconstructionInputs {
  readonly mask?: readonly NodePath[];
  readonly B?: { readonly L: TreeNode; readonly R: TreeNode };
  readonly S?: TreeNode;
  readonly E?: RootSnapshots;
  readonly planVersion?: string;
  readonly expectedPlanVersion: string;
}

export interface ControlledRestoreEvidence {
  readonly writersStopped: boolean;
  readonly restartJobsStopped: boolean;
  readonly isolatedBeforeRollback: boolean;
  readonly channelsIsolated: {
    readonly L: boolean;
    readonly R: boolean;
    readonly coordinator: boolean;
  };
  readonly queuesDrainedBeforeRollback: {
    readonly writes: boolean;
    readonly cancels: boolean;
    readonly statePubs: boolean;
  };
  readonly trustedCheckpoint: SyncState | null;
  readonly retainedClosureIds: readonly string[];
  readonly freshReceipts: {
    readonly L: Receipt;
    readonly R: Receipt;
  } | null;
  readonly readbackVerified: {
    readonly L: boolean;
    readonly R: boolean;
  };
  readonly isolationPreservedAcrossRestart: boolean;
}
