import type { Change, Cid, KernelClient } from "@ipab/kernel-client";
import { readJsonFileFromRoot, uploadJsonFile } from "./tree-codec.js";

export interface Channel {
  readonly token: string;
  readonly isolated: boolean;
  readonly topology: string;
}

export async function readChannel(client: KernelClient, path: string, signal?: AbortSignal) {
  const { headCid } = await client.kernel.inspect({ signal });
  const record = await readJsonFileFromRoot<Channel>(client, headCid, path, signal);
  if (record && (!record.value.token || !record.value.topology || typeof record.value.isolated !== "boolean")) {
    throw new Error("Invalid Sync channel record");
  }
  return record;
}

// An unchanged binding is an atomic precondition, even for a queued commit
// delivered after rollback. The initial, never-rotated channel is absent.
export function channelGuard(path: string, cid: Cid | null): Change {
  return cid === null
    ? { kind: "remove", path, expect: { kind: "absent" } }
    : { kind: "bind", path, cid, expect: { kind: "equal", cid } };
}

export async function rotateChannel(
  client: KernelClient, path: string, previous: Cid | null, next: Channel,
): Promise<Cid> {
  const cid = await uploadJsonFile(client, next);
  await client.content.commit({
    expectedHead: null,
    changes: [{ kind: "bind", path, cid, expect: channelGuard(path, previous).expect }],
  });
  return cid;
}
