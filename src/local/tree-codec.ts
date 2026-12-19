import {
  KernelApiError,
  type Cid,
  type KernelClient,
} from "@ipab/kernel-client";
import { normalizeTree, type DirNode, type TreeNode } from "../core/index.js";
import {
  encodeCarV1,
  encodeUnixFsDirectory,
  encodeUnixFsFile,
  type DirEntryInput,
  type EncodedTreeDag,
} from "./unixfs.js";

export interface EncodedNodeResult {
  readonly cid: Cid;
  readonly tsize: bigint;
  readonly blocks: ReadonlyMap<Cid, Uint8Array>;
}

/**
 * Encode a canonical non-absent M1 `TreeNode` into an ABI §4.1 UnixFS DAG.
 * Returns `null` for `AbsentNode` (absence is never encoded as a placeholder node).
 */
export function encodeTreeNodeToDag(node: TreeNode): EncodedTreeDag | null {
  const canonical = normalizeTree(node);
  if (canonical.kind === "absent") {
    return null;
  }
  const allBlocks = new Map<Cid, Uint8Array>();

  function build(n: TreeNode): { cid: Cid; tsize: bigint } {
    if (n.kind === "file") {
      const encoded = encodeUnixFsFile(Buffer.from(n.value, "utf8"));
      for (const [k, v] of encoded.blocks) allBlocks.set(k, v);
      return { cid: encoded.rootCid, tsize: encoded.tsize };
    }
    if (n.kind === "dir") {
      const entries: DirEntryInput[] = [];
      for (const name of Object.keys(n.entries)) {
        const child = n.entries[name]!;
        if (child.kind === "absent") continue;
        const built = build(child);
        entries.push({ name, cid: built.cid, tsize: built.tsize });
      }
      const dir = encodeUnixFsDirectory(entries);
      for (const [k, v] of dir.blocks) allBlocks.set(k, v);
      return { cid: dir.rootCid, tsize: dir.tsize };
    }
    throw new Error("Unexpected absent node inside non-absent subtree");
  }

  const root = build(canonical);
  return {
    rootCid: root.cid,
    tsize: root.tsize,
    blocks: allBlocks,
  };
}

/**
 * Upload a DAG incrementally using `content.probe` to skip complete subtrees,
 * then streaming only missing blocks in a single-root CARv1 (`POST /v1/content/car`).
 */
export async function uploadDagIncremental(
  client: KernelClient,
  dag: EncodedTreeDag,
  signal?: AbortSignal,
): Promise<Cid> {
  const allCids = [...dag.blocks.keys()];
  const missingBlocks = new Map<Cid, Uint8Array>();

  // Probe in batches of up to 4096 CIDs (ABI §4.3)
  const batchSize = 4096;
  for (let i = 0; i < allCids.length; i += batchSize) {
    const batch = allCids.slice(i, i + batchSize);
    const availability = await client.content.probe({ cids: batch }, { signal });
    for (let j = 0; j < batch.length; j += 1) {
      const cid = batch[j]!;
      const presence = availability.states[j];
      if (presence !== "complete") {
        const bytes = dag.blocks.get(cid);
        if (bytes) {
          missingBlocks.set(cid, bytes);
        }
      }
    }
  }

  const carBytes = encodeCarV1(dag.rootCid, missingBlocks);
  const receipt = await client.uploadCar(carBytes, { signal });
  if (receipt.cid !== dag.rootCid) {
    throw new Error(
      `Kernel CAR upload CID mismatch: expected ${dag.rootCid}, got ${receipt.cid}`,
    );
  }
  return receipt.cid;
}

/**
 * Encode and upload a `TreeNode` to a workbench, returning its root CID (or `null` for `absent`).
 */
export async function uploadTreeNode(
  client: KernelClient,
  node: TreeNode,
  signal?: AbortSignal,
): Promise<Cid | null> {
  const dag = encodeTreeNodeToDag(node);
  if (!dag) return null;
  return uploadDagIncremental(client, dag, signal);
}

/**
 * Encode a canonical JSON value as a UTF-8 UnixFS file (without uploading).
 */
export function encodeJsonFile(value: unknown): EncodedNodeResult {
  const bytes = Buffer.from(canonicalJsonStringify(value), "utf8");
  const encoded = encodeUnixFsFile(bytes);
  return {
    cid: encoded.rootCid,
    tsize: encoded.tsize,
    blocks: encoded.blocks,
  };
}

/**
 * Encode and upload a JSON value as a canonical UnixFS file.
 */
export async function uploadJsonFile(
  client: KernelClient,
  value: unknown,
  signal?: AbortSignal,
): Promise<Cid> {
  const encoded = encodeJsonFile(value);
  return uploadDagIncremental(
    client,
    { rootCid: encoded.cid, tsize: encoded.tsize, blocks: encoded.blocks },
    signal,
  );
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(rec[k])}`).join(",")}}`;
}

export async function downloadFileBytes(
  client: KernelClient,
  rootCid: Cid,
  path: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const res = await client.downloadFile({
    target: { root: rootCid, path },
    signal,
  });
  const chunks: Buffer[] = [];
  for await (const chunk of res.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const out = Buffer.concat(chunks);
  if (out.length !== res.contentLength) {
    throw new Error(
      `Truncated file download for ${rootCid}${path}: expected ${res.contentLength} bytes, got ${out.length}`,
    );
  }
  return out;
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof KernelApiError && err.code === "content.notFound";
}

/**
 * Read a `TreeNode` and its node CID from ONE fixed immutable `rootCid` at `path`.
 * Uses paginated `content.list` anchored to each directory's immutable CID (never re-resolving HEAD).
 * Converts ONLY `content.notFound` to `{ kind: "absent" }`; all other errors propagate!
 */
export async function readTreeNodeFromRoot(
  client: KernelClient,
  rootCid: Cid,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly node: TreeNode; readonly cid: Cid | null }> {
  let inspection;
  try {
    inspection = await client.content.inspect(
      { target: { root: rootCid, path } },
      { signal },
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return { node: { kind: "absent" }, cid: null };
    }
    throw err;
  }

  const node = await readNodeByCid(client, inspection.cid, inspection.node.kind, signal);
  return { node: normalizeTree(node), cid: inspection.cid };
}

async function readNodeByCid(
  client: KernelClient,
  cid: Cid,
  kind: "file" | "block" | "directory" | "bundle",
  signal?: AbortSignal,
): Promise<TreeNode> {
  if (kind === "file" || kind === "block") {
    const bytes = await downloadFileBytes(client, cid, "/", signal);
    return { kind: "file", value: bytes.toString("utf8") };
  }

  // Paginated read anchored to this immutable directory CID (C08)
  const entries = Object.create(null) as Record<string, TreeNode>;
  let after: string | null = null;
  while (true) {
    const page = await client.content.list(
      { target: { root: cid, path: "/" }, after, limit: 256 },
      { signal },
    );
    for (const entry of page.entries) {
      entries[entry.name] = await readNodeByCid(client, entry.cid, entry.kind, signal);
    }
    if (page.next === null) break;
    after = page.next;
  }
  const dir: DirNode = { kind: "dir", entries };
  return dir;
}

/**
 * Read a JSON file from a fixed immutable `rootCid` at `path`.
 * Returns `null` ONLY on `content.notFound`.
 */
export async function readJsonFileFromRoot<T>(
  client: KernelClient,
  rootCid: Cid,
  path: string,
  signal?: AbortSignal,
): Promise<{ readonly value: T; readonly cid: Cid } | null> {
  let inspection;
  try {
    inspection = await client.content.inspect(
      { target: { root: rootCid, path } },
      { signal },
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    throw err;
  }
  if (inspection.node.kind !== "file") {
    throw new Error(`Expected file at ${path}, got ${inspection.node.kind}`);
  }
  const bytes = await downloadFileBytes(client, inspection.cid, "/", signal);
  const value = JSON.parse(bytes.toString("utf8")) as T;
  return { value, cid: inspection.cid };
}
