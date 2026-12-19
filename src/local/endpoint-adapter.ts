import {
  KernelApiError,
  type Change,
  type Cid,
  type Condition,
  type KernelClient,
} from "@ipab/kernel-client";
import {
  isValidReceipt,
  normalizeTree,
  type EndpointId,
  type EndpointSnapshot,
  type Receipt,
  type Side,
  type StopEndpointEffect,
  type TreeNode,
  type WriteEndpointEffect,
} from "../core/index.js";
import {
  encodeJsonFile,
  encodeTreeNodeToDag,
  readJsonFileFromRoot,
  readTreeNodeFromRoot,
  uploadJsonFile,
  uploadTreeNode,
} from "./tree-codec.js";
import { channelGuard } from "./channel.js";

export const DEFAULT_WORK_PATH = "/work";
export const DEFAULT_RECEIPT_PATH = "/receipt";

export interface EndpointPaths {
  readonly workPath: string;
  readonly receiptPath: string;
  readonly channelCid?: Cid | null;
}

function guard(paths: EndpointPaths): Change {
  return channelGuard(`${paths.receiptPath}.sync-channel`, paths.channelCid ?? null);
}

export interface EndpointReadResult {
  readonly rootCid: Cid;
  readonly workCid: Cid | null;
  readonly receiptCid: Cid | null;
  readonly snapshot: EndpointSnapshot;
}

export type EndpointCommitResult =
  | { readonly applied: true; readonly headCid: Cid; readonly previousHead: Cid }
  | { readonly applied: false; readonly reason: string; readonly code: string };

/**
 * Capture ONE immutable endpoint HEAD CID and read BOTH `/work` and `/receipt`
 * from that exact same snapshot (C08: never mix content and receipt across HEADs).
 */
export async function readEndpointSnapshot(
  client: KernelClient,
  side: Side,
  endpointId: EndpointId,
  paths: EndpointPaths = { workPath: DEFAULT_WORK_PATH, receiptPath: DEFAULT_RECEIPT_PATH },
  signal?: AbortSignal,
): Promise<EndpointReadResult> {
  const { headCid } = await client.kernel.inspect({ signal });
  const [workRes, receiptRes] = await Promise.all([
    readTreeNodeFromRoot(client, headCid, paths.workPath, signal),
    readJsonFileFromRoot<unknown>(client, headCid, paths.receiptPath, signal),
  ]);

  let receipt: Receipt | null = null;
  if (receiptRes !== null && isValidReceipt(receiptRes.value)) {
    receipt = receiptRes.value;
  }

  return {
    rootCid: headCid,
    workCid: workRes.cid,
    receiptCid: receiptRes?.cid ?? null,
    snapshot: {
      side,
      endpoint: endpointId,
      path: paths.workPath,
      content: normalizeTree(workRes.node),
      receipt,
    },
  };
}

/**
 * Atomically commit physical output `O` and terminal receipt `ok(n)` in ONE root change
 * with `expectedHead: null` (preserving arbitrary unrelated sibling edits outside `/work`).
 * Compares FULL `/work` against `expectedContent` and `/receipt` against `expectedReceipt`.
 */
export async function commitEndpointWrite(
  client: KernelClient,
  effect: WriteEndpointEffect,
  paths: EndpointPaths = { workPath: DEFAULT_WORK_PATH, receiptPath: DEFAULT_RECEIPT_PATH },
  signal?: AbortSignal,
): Promise<EndpointCommitResult> {
  const expectedWorkDag = encodeTreeNodeToDag(effect.expectedContent);
  const expectedWorkCid = expectedWorkDag?.rootCid ?? null;
  const expectedReceiptCid = encodeJsonFile(effect.expectedReceipt).cid;

  const [newWorkCid, newReceiptCid] = await Promise.all([
    uploadTreeNode(client, effect.newContent, signal),
    uploadJsonFile(client, effect.newReceipt, signal),
  ]);

  const workExpect: Condition =
    expectedWorkCid === null
      ? { kind: "absent" }
      : { kind: "equal", cid: expectedWorkCid };

  const workChange: Change =
    newWorkCid === null
      ? { kind: "remove", path: paths.workPath, expect: workExpect }
      : { kind: "bind", path: paths.workPath, cid: newWorkCid, expect: workExpect };

  const receiptChange: Change = {
    kind: "bind",
    path: paths.receiptPath,
    cid: newReceiptCid,
    expect: { kind: "equal", cid: expectedReceiptCid },
  };

  try {
    const commit = await client.content.commit(
      {
        expectedHead: null,
        changes: [workChange, receiptChange, guard(paths)],
      },
      { signal },
    );
    return {
      applied: true,
      headCid: commit.headCid,
      previousHead: commit.previousHead,
    };
  } catch (err) {
    if (
      err instanceof KernelApiError &&
      (err.code === "content.pathConflict" || err.code === "content.headConflict")
    ) {
      return {
        applied: false,
        code: err.code,
        reason: err.message,
      };
    }
    throw err;
  }
}

/**
 * Receipt-only guarded stop CAS (`expectedHead: null`): compares old `/receipt` and binds `stop(n)`
 * WITHOUT touching `/work`, preserving any concurrent user edit.
 */
export async function commitEndpointStop(
  client: KernelClient,
  effect: StopEndpointEffect,
  paths: EndpointPaths = { workPath: DEFAULT_WORK_PATH, receiptPath: DEFAULT_RECEIPT_PATH },
  signal?: AbortSignal,
): Promise<EndpointCommitResult> {
  const expectedReceiptCid = encodeJsonFile(effect.expectedReceipt).cid;
  const newReceiptCid = await uploadJsonFile(client, effect.newReceipt, signal);

  try {
    const commit = await client.content.commit(
      {
        expectedHead: null,
        changes: [
          {
            kind: "bind",
            path: paths.receiptPath,
            cid: newReceiptCid,
            expect: { kind: "equal", cid: expectedReceiptCid },
          },
          guard(paths),
        ],
      },
      { signal },
    );
    return {
      applied: true,
      headCid: commit.headCid,
      previousHead: commit.previousHead,
    };
  } catch (err) {
    if (
      err instanceof KernelApiError &&
      (err.code === "content.pathConflict" || err.code === "content.headConflict")
    ) {
      return {
        applied: false,
        code: err.code,
        reason: err.message,
      };
    }
    throw err;
  }
}

/**
 * Initialize or reset `/work` and `/receipt` on an endpoint workbench (used during initial pair setup
 * or isolated controlled rollback).
 */
export async function writeEndpointInitialState(
  client: KernelClient,
  content: TreeNode,
  receipt: Receipt,
  paths: EndpointPaths = { workPath: DEFAULT_WORK_PATH, receiptPath: DEFAULT_RECEIPT_PATH },
  signal?: AbortSignal,
  mode: "initialize" | "restore" = "initialize",
): Promise<{ readonly headCid: Cid }> {
  const [workCid, receiptCid] = await Promise.all([
    uploadTreeNode(client, content, signal),
    uploadJsonFile(client, receipt, signal),
  ]);

  const expect: Condition = mode === "restore" ? { kind: "any" } : { kind: "absent" };
  const workChange: Change =
    workCid === null
      ? { kind: "remove", path: paths.workPath, expect }
      : { kind: "bind", path: paths.workPath, cid: workCid, expect };

  const receiptChange: Change = {
    kind: "bind",
    path: paths.receiptPath,
    cid: receiptCid,
    expect,
  };

  const commit = await client.content.commit(
    {
      expectedHead: null,
      changes: [workChange, receiptChange, guard(paths)],
    },
    { signal },
  );
  return { headCid: commit.headCid };
}

/**
 * Simulate an ordinary user editing ONLY `/work` (never touching protected `/receipt`).
 */
export async function writeUserWorkTree(
  client: KernelClient,
  content: TreeNode,
  workPath: string = DEFAULT_WORK_PATH,
  signal?: AbortSignal,
): Promise<{ readonly headCid: Cid }> {
  const workCid = await uploadTreeNode(client, content, signal);
  const workChange: Change =
    workCid === null
      ? { kind: "remove", path: workPath, expect: { kind: "any" } }
      : { kind: "bind", path: workPath, cid: workCid, expect: { kind: "any" } };

  const commit = await client.content.commit(
    {
      expectedHead: null,
      changes: [workChange],
    },
    { signal },
  );
  return { headCid: commit.headCid };
}
