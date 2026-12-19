import type { ChildProcess } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveKernelBinaryPath, spawnKernel } from "@ipab/kernel";
import {
  KernelClient,
  type Cid,
  type Id,
  type PublicJwk,
} from "@ipab/kernel-client";

const thisDir = fileURLToPath(new URL(".", import.meta.url));
// Works from both source and compiled dist/test/helpers/
export const REPO_ROOT = thisDir.includes(`${join("dist", "test")}`)
  ? resolve(thisDir, "..", "..", "..")
  : resolve(thisDir, "..", "..");

export interface Ed25519Identity {
  readonly privateKey: KeyObject;
  readonly publicJwk: PublicJwk;
  readonly keyId: string;
}

export function generateEd25519Identity(): Ed25519Identity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawJwk = publicKey.export({ format: "jwk" });
  if (
    rawJwk.kty !== "OKP" ||
    rawJwk.crv !== "Ed25519" ||
    typeof rawJwk.x !== "string"
  ) {
    throw new Error("Unexpected Ed25519 public JWK shape");
  }
  const publicJwk: PublicJwk = {
    kty: "OKP",
    crv: "Ed25519",
    x: rawJwk.x,
  };
  const canonical = JSON.stringify({
    crv: publicJwk.crv,
    kty: publicJwk.kty,
    x: publicJwk.x,
  });
  const keyId = createHash("sha256")
    .update(canonical, "utf8")
    .digest("base64url");
  return { privateKey, publicJwk, keyId };
}

export function signCompactJws(
  identity: Ed25519Identity,
  typ: "ipab-roster-v1+jws" | "ipab-decision-v1+jws",
  payload: unknown,
): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: "EdDSA", kid: identity.keyId, typ }),
    "utf8",
  ).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = sign(
    null,
    Buffer.from(signingInput, "ascii"),
    identity.privateKey,
  ).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

export async function waitForDaemonReady(
  client: KernelClient,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await client.kernel.ping();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  throw new Error(
    `Timed out waiting for ipab-kernel daemon readiness: ${String(lastError)}`,
  );
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolveStop) => {
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(killTimer);
        resolveStop();
      }
    };
    child.once("exit", done);
    child.once("close", done);
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 3_000);
    child.kill("SIGTERM");
  });
}

export interface WorkbenchHandle {
  readonly label: string;
  readonly stateDir: string;
  readonly trustRootPath: string;
  readonly endpoint: string;
  readonly client: KernelClient;
  readonly deviceId: Id;
  readonly coldRoot: Ed25519Identity;
  readonly hotKey: Ed25519Identity;
  readonly stderrLog: string[];
  installRoster(): Promise<void>;
  approveApp(appCid: Cid, deviceScoped?: boolean): Promise<void>;
  revokeApp(appCid: Cid, deviceScoped?: boolean): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
}

export interface StartWorkbenchOptions {
  readonly customSubpath?: string;
  readonly installRoster?: boolean;
}

export class WorkbenchCluster {
  readonly rootDir: string;
  readonly #handles: WorkbenchHandle[] = [];
  #disposed = false;

  constructor(prefix = "m2") {
    const runId = randomUUID().slice(0, 8);
    this.rootDir = join(REPO_ROOT, ".test-tmp", `${prefix}-${runId}`);
  }

  async startWorkbench(
    label: string,
    options: StartWorkbenchOptions = {},
  ): Promise<WorkbenchHandle> {
    if (this.#disposed) {
      throw new Error("WorkbenchCluster already disposed");
    }
    const wbRoot = options.customSubpath
      ? join(this.rootDir, options.customSubpath)
      : join(this.rootDir, label);
    const stateDir = join(wbRoot, "state");
    const trustDir = join(wbRoot, "trust-root");
    const trustRootPath = join(trustDir, "root.jwk");

    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(trustDir, { recursive: true, mode: 0o700 });

    const coldRoot = generateEd25519Identity();
    const hotKey = generateEd25519Identity();
    await writeFile(trustRootPath, JSON.stringify(coldRoot.publicJwk), "utf8");
    await chmod(trustRootPath, 0o400);

    const stderrLog: string[] = [];
    let daemon: ChildProcess | null = null;
    let decisionCounter = 0n;

    const launch = async (initTrust: boolean) => {
      const args = [
        "--state-dir",
        stateDir,
        "--trust-root",
        trustRootPath,
        "--node-bin",
        process.execPath,
      ];
      if (initTrust) {
        args.push("--init-trust");
      }
      daemon = spawnKernel(args, {
        binaryPath: resolveKernelBinaryPath({ env: {} }),
        stdio: ["ignore", "ignore", "pipe"],
      });
      daemon.stderr?.on("data", (chunk: Buffer) => {
        stderrLog.push(chunk.toString("utf8"));
      });
      try {
        await waitForDaemonReady(client, 10_000);
        return await client.kernel.inspect();
      } catch (error) {
        await stopChildProcess(daemon);
        throw error;
      }
    };

    const client = new KernelClient({ stateDir });
    const info = await launch(true);

    const handle: WorkbenchHandle = {
      label,
      stateDir,
      trustRootPath,
      endpoint: client.endpoint,
      client,
      deviceId: info.deviceId,
      coldRoot,
      hotKey,
      stderrLog,
      async installRoster(): Promise<void> {
        const rosterJws = signCompactJws(coldRoot, "ipab-roster-v1+jws", {
          root: coldRoot.keyId,
          generation: "1",
          epoch: "1",
          members: [
            {
              deviceId: info.deviceId,
              key: hotKey.publicJwk,
            },
          ],
        });
        await client.trust.install({ roster: rosterJws });
      },
      async approveApp(appCid: Cid, deviceScoped = false): Promise<void> {
        const verdict = await client.trust.evaluate({
          appCid,
          deviceId: info.deviceId,
        });
        decisionCounter += 1n;
        const decisionJws = signCompactJws(hotKey, "ipab-decision-v1+jws", {
          root: coldRoot.keyId,
          epoch: verdict.epoch,
          appCid,
          deviceId: deviceScoped ? info.deviceId : null,
          action: "approve",
          counter: decisionCounter.toString(),
          barrier: verdict.barrier,
        });
        await client.trust.apply({ decision: decisionJws });
      },
      async revokeApp(appCid: Cid, deviceScoped = false): Promise<void> {
        const verdict = await client.trust.evaluate({
          appCid,
          deviceId: info.deviceId,
        });
        decisionCounter += 1n;
        const decisionJws = signCompactJws(hotKey, "ipab-decision-v1+jws", {
          root: coldRoot.keyId,
          epoch: verdict.epoch,
          appCid,
          deviceId: deviceScoped ? info.deviceId : null,
          action: "revoke",
          counter: decisionCounter.toString(),
        });
        await client.trust.apply({ decision: decisionJws });
      },
      async stop(): Promise<void> {
        await stopChildProcess(daemon);
        daemon = null;
      },
      async restart(): Promise<void> {
        await stopChildProcess(daemon);
        daemon = null;
        await launch(false);
      },
    };

    if (this.#disposed) {
      await handle.stop();
      throw new Error("WorkbenchCluster disposed during startup");
    }
    this.#handles.push(handle);
    if (options.installRoster) {
      await handle.installRoster();
    }
    return handle;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.allSettled(this.#handles.map((h) => h.stop()));
    await rm(this.rootDir, { recursive: true, force: true });
  }
}

export function encodePayloadJson(value: unknown): { data: string } {
  return {
    data: Buffer.from(JSON.stringify(value), "utf8").toString("base64url"),
  };
}

export function decodePayloadJson<T = unknown>(payload: { data: string }): T {
  const raw = Buffer.from(payload.data, "base64url").toString("utf8");
  return JSON.parse(raw) as T;
}
