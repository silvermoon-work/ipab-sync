import type { KernelApp, KernelAppContext } from "@ipab/app-sdk";
import { KernelClient, type Payload } from "@ipab/kernel-client";
import {
  DEFAULT_RECEIPT_PATH,
  DEFAULT_STATE_PATH,
  DEFAULT_WORK_PATH,
  LocalSyncCoordinator,
} from "../local/index.js";
import {
  decodeAppPayload,
  encodeAppPayload,
  type SyncAppNotify,
  type SyncAppRequest,
} from "./protocol.js";

export interface ParsedPeerArgv {
  readonly id: string;
  readonly stateDir?: string;
  readonly endpoint?: string;
  readonly workPath: string;
  readonly receiptPath: string;
}

export interface ParsedSyncAppArgv {
  readonly statePath: string;
  readonly L: ParsedPeerArgv;
  readonly R: ParsedPeerArgv;
}

function readFlagValue(argv: readonly string[], idx: number, flag: string): string {
  const val = argv[idx + 1];
  if (val === undefined) {
    throw new Error(`Missing value for argument ${flag}`);
  }
  return val;
}

const RESERVED_IPAB_LAUNCH_MARKER_PATTERN = /^--ipab-[a-z0-9][a-z0-9._-]*(?:=.*)?$/i;

function isReservedIpabLaunchMarker(arg: string): boolean {
  return RESERVED_IPAB_LAUNCH_MARKER_PATTERN.test(arg);
}

/**
 * Parse explicit non-secret peer workbench arguments passed via `session.start({ appCid, argv })`.
 * Coordinator C's endpoint is NEVER passed here — it comes exclusively from `IPAB_KERNEL_ENDPOINT` via `ctx.client`.
 * Host-injected L1 reserved launch markers (`--ipab-run-id=*`, `--ipab-activity-id=*`,
 * `--ipab-service-id=*`, and other `--ipab-*` provenance flags) are safely ignored, while
 * any other unknown argument fails closed.
 */
export function parseSyncAppArgv(argv: readonly string[]): ParsedSyncAppArgv {
  let statePath = DEFAULT_STATE_PATH;
  let lId = "peer-L";
  let lStateDir: string | undefined;
  let lEndpoint: string | undefined;
  let lWorkPath = DEFAULT_WORK_PATH;
  let lReceiptPath = DEFAULT_RECEIPT_PATH;

  let rId = "peer-R";
  let rStateDir: string | undefined;
  let rEndpoint: string | undefined;
  let rWorkPath = DEFAULT_WORK_PATH;
  let rReceiptPath = DEFAULT_RECEIPT_PATH;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    switch (arg) {
      case "--state-path":
        statePath = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-l-id":
        lId = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-l-state-dir":
        lStateDir = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-l-endpoint":
        lEndpoint = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-l-work-path":
        lWorkPath = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-l-receipt-path":
        lReceiptPath = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-r-id":
        rId = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-r-state-dir":
        rStateDir = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-r-endpoint":
        rEndpoint = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-r-work-path":
        rWorkPath = readFlagValue(argv, i, arg);
        i += 1;
        break;
      case "--peer-r-receipt-path":
        rReceiptPath = readFlagValue(argv, i, arg);
        i += 1;
        break;
      default:
        if (isReservedIpabLaunchMarker(arg)) {
          if (!arg.includes("=")) {
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith("-")) {
              i += 1;
            }
          }
          break;
        }
        throw new Error(`Unknown Sync App argument: ${arg}`);
    }
  }

  if (!lStateDir && !lEndpoint) {
    throw new Error("Missing --peer-l-state-dir or --peer-l-endpoint");
  }
  if (!rStateDir && !rEndpoint) {
    throw new Error("Missing --peer-r-state-dir or --peer-r-endpoint");
  }

  return {
    statePath,
    L: {
      id: lId,
      ...(lStateDir ? { stateDir: lStateDir } : {}),
      ...(lEndpoint ? { endpoint: lEndpoint } : {}),
      workPath: lWorkPath,
      receiptPath: lReceiptPath,
    },
    R: {
      id: rId,
      ...(rStateDir ? { stateDir: rStateDir } : {}),
      ...(rEndpoint ? { endpoint: rEndpoint } : {}),
      workPath: rWorkPath,
      receiptPath: rReceiptPath,
    },
  };
}

function buildPeerClient(peer: ParsedPeerArgv): KernelClient {
  if (peer.endpoint) {
    return new KernelClient({ endpoint: peer.endpoint });
  }
  if (peer.stateDir) {
    return new KernelClient({ stateDir: peer.stateDir });
  }
  throw new Error(`Peer ${peer.id} requires explicit stateDir or endpoint`);
}

/**
 * Construct the persistent Sync `KernelApp` for `@ipab/app-sdk` (`runKernelApp`).
 * - Owns C's connection strictly through `ctx.client` (`IPAB_KERNEL_ENDPOINT`)
 * - Connects to explicit peer workbenches L and R via `@ipab/kernel-client`
 * - Returns business errors as app-defined JSON payloads (never throws fatal wire errors)
 * - Cleans up promptly on `stop` for exit code 0 within Kernel's 5s grace window
 */
export function createSyncKernelApp(): KernelApp {
  let coordinator: LocalSyncCoordinator | null = null;

  function ensureCoordinator(ctx: KernelAppContext): LocalSyncCoordinator {
    if (coordinator) return coordinator;
    const cfg = parseSyncAppArgv(ctx.argv);
    const clientL = buildPeerClient(cfg.L);
    const clientR = buildPeerClient(cfg.R);
    coordinator = new LocalSyncCoordinator({
      coordinatorClient: ctx.client,
      statePath: cfg.statePath,
      L: {
        id: cfg.L.id,
        client: clientL,
        workPath: cfg.L.workPath,
        receiptPath: cfg.L.receiptPath,
      },
      R: {
        id: cfg.R.id,
        client: clientR,
        workPath: cfg.R.workPath,
        receiptPath: cfg.R.receiptPath,
      },
    });
    return coordinator;
  }

  return {
    async request(ctx: KernelAppContext, payload: Payload): Promise<Payload> {
      let req: SyncAppRequest;
      try {
        req = decodeAppPayload<SyncAppRequest>(payload);
      } catch (err) {
        return encodeAppPayload({
          ok: false,
          errorCode: "INVALID_REQUEST",
          reason: `Malformed JSON request payload: ${String(err)}`,
        });
      }

      try {
        switch (req.cmd) {
          case "ready": {
            await ctx.client.kernel.ping({ signal: ctx.signal });
            const info = await ctx.client.kernel.inspect({ signal: ctx.signal });
            const coord = ensureCoordinator(ctx);
            const status = await coord.status(ctx.signal);
            if (status.isolated) throw new Error("Coordinator isolated for rollback");
            if (status.initialized) {
              const recovery = await coord.recover(ctx.signal);
              if (!recovery.ok || recovery.state?.pending?.round) {
                throw new Error(recovery.errorReason ?? "Recovery still pending");
              }
            }
            const report = {
              kind: "ready-report",
              deviceId: info.deviceId,
              abiVersion: info.abiVersion,
              argv: [...ctx.argv],
            };
            await ctx.emit(encodeAppPayload(report));
            return encodeAppPayload({
              ok: true,
              deviceId: info.deviceId,
              abiVersion: info.abiVersion,
              argv: [...ctx.argv],
            });
          }

          case "status": {
            const coord = ensureCoordinator(ctx);
            const st = await coord.status(ctx.signal);
            return encodeAppPayload({ ok: true, status: st });
          }

          case "initialize": {
            const coord = ensureCoordinator(ctx);
            const init = await coord.initialize(req.initialTree, {
              ...(req.initToken ? { initToken: req.initToken } : {}),
              signal: ctx.signal,
            });
            return encodeAppPayload({
              ok: true,
              stateCid: init.stateCid,
              generation: init.state.generation,
            });
          }

          case "recover": {
            const coord = ensureCoordinator(ctx);
            const rec = await coord.recover(ctx.signal);
            return encodeAppPayload(rec);
          }

          case "scan": {
            const coord = ensureCoordinator(ctx);
            const res = await coord.scan(ctx.signal);
            if (!ctx.signal.aborted) {
              await ctx.emit(
                encodeAppPayload({
                  kind: "sync-event",
                  action: "scan",
                  ok: res.ok,
                  stateCid: res.stateCid,
                  conflicts: res.conflicts,
                }),
              );
            }
            return encodeAppPayload(res);
          }

          case "create_review_ticket": {
            const coord = ensureCoordinator(ctx);
            const created = await coord.createReviewTicket(req.reviewedChoices, ctx.signal);
            return encodeAppPayload({
              ok: true,
              ticketId: created.ticketId,
              stateCid: created.stateCid,
            });
          }

          case "submit_verdict": {
            const coord = ensureCoordinator(ctx);
            const res = await coord.submitVerdict(req.ticketId, req.choices, ctx.signal);
            if (!ctx.signal.aborted) {
              await ctx.emit(
                encodeAppPayload({
                  kind: "sync-event",
                  action: "submit_verdict",
                  ok: res.ok,
                  verdictAccepted: res.verdictAccepted,
                  conflicts: res.conflicts,
                }),
              );
            }
            return encodeAppPayload(res);
          }

          case "rollback_isolate": {
            const coord = ensureCoordinator(ctx);
            const iso = await coord.isolateForRollback();
            return encodeAppPayload({ ok: true, isolation: iso });
          }

          case "rollback_restore": {
            const coord = ensureCoordinator(ctx);
            const restored = await coord.controlledRestore(req.evidence, ctx.signal);
            return encodeAppPayload(restored);
          }

          case "rollback_reopen": {
            const coord = ensureCoordinator(ctx);
            await coord.reopenAfterRestore();
            return encodeAppPayload({ ok: true, isolated: false });
          }

          default:
            return encodeAppPayload({
              ok: false,
              errorCode: "UNKNOWN_COMMAND",
              reason: `Unknown command: ${String((req as { cmd?: unknown }).cmd)}`,
            });
        }
      } catch (err) {
        if (ctx.signal.aborted) {
          throw err;
        }
        return encodeAppPayload({
          ok: false,
          errorCode: "COMMAND_FAILED",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },

    async notify(ctx: KernelAppContext, payload: Payload): Promise<void> {
      let msg: SyncAppNotify;
      try {
        msg = decodeAppPayload<SyncAppNotify>(payload);
      } catch {
        return;
      }

      if (msg.cmd === "ping_notify") {
        if (!ctx.signal.aborted) {
          await ctx.emit(
            encodeAppPayload({
              kind: "notify-ack",
              tag: msg.tag ?? null,
            }),
          );
        }
        return;
      }

      if (msg.cmd === "trigger_scan") {
        const coord = ensureCoordinator(ctx);
        const res = await coord.scan(ctx.signal);
        if (!ctx.signal.aborted) {
          await ctx.emit(
            encodeAppPayload({
              kind: "sync-event",
              action: "notify_scan",
              ok: res.ok,
              stateCid: res.stateCid,
              conflicts: res.conflicts,
            }),
          );
        }
      }
    },

    stop(): void {
      process.stderr.write("[ipab-sync] graceful stop complete\n");
    },
  };
}
