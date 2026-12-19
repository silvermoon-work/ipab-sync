import type { Payload } from "@ipab/kernel-client";
import type {
  ControlledRestoreEvidence,
  TreeNode,
  VerdictChoice,
} from "../core/index.js";

export type SyncAppRequest =
  | { readonly cmd: "ready" }
  | { readonly cmd: "status" }
  | { readonly cmd: "initialize"; readonly initialTree: TreeNode; readonly initToken?: string }
  | { readonly cmd: "recover" }
  | { readonly cmd: "scan" }
  | { readonly cmd: "create_review_ticket"; readonly reviewedChoices: readonly VerdictChoice[] }
  | {
      readonly cmd: "submit_verdict";
      readonly ticketId: string;
      readonly choices: readonly VerdictChoice[];
    }
  | { readonly cmd: "rollback_isolate" }
  | { readonly cmd: "rollback_restore"; readonly evidence: ControlledRestoreEvidence }
  | { readonly cmd: "rollback_reopen" };

export type SyncAppNotify =
  | { readonly cmd: "trigger_scan" }
  | { readonly cmd: "ping_notify"; readonly tag?: string };

export function encodeAppPayload(value: unknown): Payload {
  return {
    data: Buffer.from(JSON.stringify(value), "utf8").toString("base64url"),
  };
}

export function decodeAppPayload<T>(payload: Payload): T {
  const text = Buffer.from(payload.data, "base64url").toString("utf8");
  return JSON.parse(text) as T;
}
