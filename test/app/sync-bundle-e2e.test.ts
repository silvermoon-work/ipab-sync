import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Process } from "@ipab/kernel-client";
import { dir, file, type ControlledRestoreEvidence } from "../../src/core/index.js";
import {
  computePureTypeTid,
  downloadFileBytes,
  readEndpointSnapshot,
  writeUserWorkTree,
} from "../../src/local/index.js";
import {
  decodePayloadJson,
  encodePayloadJson,
  REPO_ROOT,
  WorkbenchCluster,
  type WorkbenchHandle,
} from "../helpers/workbench-fixture.js";

interface BundleMeta {
  readonly rootCid: string;
  readonly manifestCid: string;
  readonly tid: string;
  readonly manifest: {
    readonly title: string;
    readonly description: string;
    readonly entry: string;
    readonly type: string;
    readonly preview: string;
  };
}

describe("M2 App — Self-Contained Sync Bundle & 3-Workbench Real-Kernel E2E (L01–L07, T01–T06, S01–S10)", () => {
  const cluster = new WorkbenchCluster("e2e");
  let wbA: WorkbenchHandle;
  let wbB: WorkbenchHandle;
  let wbC: WorkbenchHandle;
  let bundleMeta: BundleMeta;
  let bundleCar: Buffer;

  before(async () => {
    const bundleDir = join(REPO_ROOT, "dist", "bundle");
    bundleMeta = JSON.parse(
      await readFile(join(bundleDir, "bundle-meta.json"), "utf8"),
    ) as BundleMeta;
    bundleCar = await readFile(join(bundleDir, "sync-app.car"));

    // T01 & T02: Three independent workbenches on one host (including deep co-located subpath)
    [wbA, wbB, wbC] = await Promise.all([
      cluster.startWorkbench("peer-A", { customSubpath: "nested/colocated/peer-A" }),
      cluster.startWorkbench("peer-B", { customSubpath: "nested/colocated/peer-B" }),
      cluster.startWorkbench("coord-C", { customSubpath: "coordinator/coord-C" }),
    ]);
  });

  after(async () => {
    await cluster.dispose();
  });

  it("L01–L04: packaged entry.mjs is 100% self-contained with zero non-node imports and zero @ipab/kernel references", async () => {
    const entrySource = await readFile(
      join(REPO_ROOT, "dist", "bundle", "entry.mjs"),
      "utf8",
    );
    // Find all ESM import specifiers in the bundled .mjs
    const importMatches = [...entrySource.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(
      (m) => m[1]!,
    );
    for (const spec of importMatches) {
      assert.ok(
        spec.startsWith("node:"),
        `Self-contained entry.mjs must only import Node built-ins, found: "${spec}"`,
      );
    }
    assert.equal(
      entrySource.includes("@ipab/kernel\""),
      false,
      "@ipab/kernel must never be bundled into the App",
    );
    assert.equal(
      entrySource.includes(REPO_ROOT),
      false,
      "Bundled entry.mjs must not contain absolute developer paths",
    );
  });

  it("S01–S10 & T01–T06: imports Bundle CAR, enforces Trust gate, runs full 3-workbench sync & rollback over NDJSON, restarts, and stops cleanly with exit 0", async () => {
    // 1. Upload Bundle CAR into Coordinator C and bind at /sync-app
    const uploadReceipt = await wbC.client.uploadCar(bundleCar);
    assert.equal(uploadReceipt.cid, bundleMeta.rootCid);

    const headBefore = await wbC.client.kernel.inspect();
    const committed = await wbC.client.content.commit({
      expectedHead: headBefore.headCid,
      changes: [
        {
          kind: "bind",
          path: "/sync-app",
          cid: uploadReceipt.cid,
          expect: { kind: "absent" },
        },
      ],
    });

    const inspected = await wbC.client.content.inspect({
      target: { root: committed.headCid, path: "/sync-app" },
    });
    assert.equal(inspected.cid, bundleMeta.rootCid);
    assert.equal(inspected.node.kind, "bundle");
    assert.equal(inspected.node.manifestCid, bundleMeta.manifestCid);
    assert.equal(inspected.node.tid, bundleMeta.tid);
    assert.equal(bundleMeta.tid, computePureTypeTid("text/javascript"));
    assert.deepEqual(inspected.node.manifest, bundleMeta.manifest);
    const typeYaml = (
      await downloadFileBytes(wbC.client, committed.headCid, "/sync-app/type.yaml")
    ).toString("utf8");
    assert.equal(typeYaml.trim(), "contentType: text/javascript");
    const previewJson = JSON.parse(
      (
        await downloadFileBytes(
          wbC.client,
          committed.headCid,
          "/sync-app/preview.json",
        )
      ).toString("utf8"),
    ) as Record<string, unknown>;
    const allowedPreviewKeys = new Set([
      "version",
      "title",
      "description",
      "layout",
      "thumbnail",
      "snapshots",
    ]);
    for (const key of Object.keys(previewJson)) {
      assert.ok(allowedPreviewKeys.has(key), `Unexpected preview.json key "${key}"`);
    }
    assert.equal(typeof previewJson["title"], "string");
    assert.equal(typeof previewJson["description"], "string");
    const appCid = inspected.cid;

    const appArgv = [
      "--peer-l-id",
      "peer-A",
      "--peer-l-endpoint",
      wbA.endpoint,
      "--peer-r-id",
      "peer-B",
      "--peer-r-endpoint",
      wbB.endpoint,
      "--state-path",
      "/state",
    ];

    // 2. S02: Unauthorized start MUST fail closed before Trust Roster + Decision!
    await assert.rejects(
      wbC.client.session.start({ appCid, argv: appArgv }),
    );

    // 3. S01: Install offline cold-root Roster & hot-key Approval Decision on C only
    await wbC.installRoster();
    await wbC.approveApp(appCid);
    const verdictC = await wbC.client.trust.evaluate({
      appCid,
      deviceId: wbC.deviceId,
    });
    assert.equal(verdictC.trusted, true);

    // Verify trust did NOT leak to peer A or peer B
    const verdictA = await wbA.client.trust.evaluate({
      appCid,
      deviceId: wbA.deviceId,
    });
    assert.equal(verdictA.trusted, false);

    // 4. S03: Start real installed Sync App session inside Coordinator C
    const started = await wbC.client.session.start({ appCid, argv: appArgv });
    const { sessionId } = started.process;
    assert.deepEqual(started.process.argv, appArgv);

    const sseAbort = new AbortController();
    const messageEvents: Array<Record<string, unknown>> = [];
    const stateEvents: Process[] = [];
    const waiters: Array<() => void> = [];
    const wakeAll = (): void => {
      for (const w of waiters.splice(0)) w();
    };

    const sseLoop = (async () => {
      try {
        for await (const ev of wbC.client.subscribeEvents({
          topics: ["session.*"],
          sessions: [sessionId],
          lastEventId: started.cursor,
          signal: sseAbort.signal,
        })) {
          if (ev.event === "session.message") {
            messageEvents.push(decodePayloadJson<Record<string, unknown>>(ev.data.payload));
            wakeAll();
          } else if (ev.event === "session.stateChanged") {
            stateEvents.push(ev.data);
            wakeAll();
          }
        }
      } catch {
        // Expected on sseAbort.abort()
      }
    })();

    const waitForCondition = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 5_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for ${label}`);
        }
        await Promise.race([
          new Promise<void>((r) => waiters.push(r)),
          new Promise<void>((r) => setTimeout(r, Math.min(remaining, 100))),
        ]);
      }
    };

    try {
      // 5. S03 & S05: Readiness request verifies IPAB_KERNEL_ENDPOINT connects to C
      const readyRes = decodePayloadJson<{
        ok: boolean;
        deviceId: string;
        abiVersion: string;
        argv: string[];
        errorCode?: string;
        reason?: string;
      }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "ready" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(
        readyRes.ok,
        true,
        `ready request failed (errorCode=${readyRes.errorCode ?? "none"}, reason=${readyRes.reason ?? "none"})`,
      );
      assert.equal(readyRes.deviceId, wbC.deviceId);
      assert.match(readyRes.abiVersion, /^1\./);
      assert.deepEqual(readyRes.argv, appArgv);

      await waitForCondition(
        () => messageEvents.some((m) => m["kind"] === "ready-report"),
        "ready-report SSE message",
      );

      // 6. S05: Real NDJSON notify -> session.message correlation (no notify reply)
      await wbC.client.session.notify({
        sessionId,
        payload: encodePayloadJson({ cmd: "ping_notify", tag: "m2-ping-1" }),
      });
      await waitForCondition(
        () =>
          messageEvents.some(
            (m) => m["kind"] === "notify-ack" && m["tag"] === "m2-ping-1",
          ),
        "notify-ack SSE message",
      );

      // 7. T05: Initialize pair, perform independent edits on A and B, scan & converge!
      const initRes = decodePayloadJson<{ ok: boolean; stateCid: string }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({
            cmd: "initialize",
            initialTree: dir({ shared: file("v0") }),
          }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(initRes.ok, true);

      await writeUserWorkTree(wbA.client, dir({ shared: file("v0"), aDoc: file("from-A") }));
      await writeUserWorkTree(wbB.client, dir({ shared: file("v0"), bDoc: file("from-B") }));

      const scanRes = decodePayloadJson<{ ok: boolean; conflicts: string[] }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "scan" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(scanRes.ok, true);
      assert.deepEqual(scanRes.conflicts, []);

      const expectedMerged = dir({
        shared: file("v0"),
        aDoc: file("from-A"),
        bDoc: file("from-B"),
      });
      const [snapA1, snapB1] = await Promise.all([
        readEndpointSnapshot(wbA.client, "L", "peer-A"),
        readEndpointSnapshot(wbB.client, "R", "peer-B"),
      ]);
      assert.deepEqual(snapA1.snapshot.content, expectedMerged);
      assert.deepEqual(snapB1.snapshot.content, expectedMerged);

      // 8. Conflict + retained review ticket + verdict submission over NDJSON
      await writeUserWorkTree(
        wbA.client,
        dir({ shared: file("A-conflict"), aDoc: file("from-A"), bDoc: file("from-B") }),
      );
      await writeUserWorkTree(
        wbB.client,
        dir({ shared: file("B-conflict"), aDoc: file("from-A"), bDoc: file("from-B") }),
      );

      const conflictScan = decodePayloadJson<{ ok: boolean; conflicts: string[] }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "scan" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(conflictScan.ok, true);
      assert.deepEqual(conflictScan.conflicts, ["shared"]);

      const ticketRes = decodePayloadJson<{ ok: boolean; ticketId: string }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({
            cmd: "create_review_ticket",
            reviewedChoices: [{ path: "shared", value: file("RESOLVED-M2"), replaces: [] }],
          }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(ticketRes.ok, true);

      const verdictRes = decodePayloadJson<{
        ok: boolean;
        verdictAccepted: boolean;
        conflicts: string[];
      }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({
            cmd: "submit_verdict",
            ticketId: ticketRes.ticketId,
            choices: [{ path: "shared", value: file("RESOLVED-M2"), replaces: [] }],
          }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(verdictRes.ok, true);
      assert.equal(verdictRes.verdictAccepted, true);
      assert.deepEqual(verdictRes.conflicts, []);

      // 9. Notify-triggered scan propagates new edit from A -> B
      await writeUserWorkTree(
        wbA.client,
        dir({
          shared: file("RESOLVED-M2"),
          aDoc: file("from-A"),
          bDoc: file("from-B"),
          viaNotify: file("yes"),
        }),
      );
      const beforeEvents = messageEvents.length;
      await wbC.client.session.notify({
        sessionId,
        payload: encodePayloadJson({ cmd: "trigger_scan" }),
      });
      await waitForCondition(
        () =>
          messageEvents
            .slice(beforeEvents)
            .some((m) => m["kind"] === "sync-event" && m["action"] === "notify_scan"),
        "notify_scan sync-event",
      );
      const snapBNotify = await readEndpointSnapshot(wbB.client, "R", "peer-B");
      assert.deepEqual(
        snapBNotify.snapshot.content,
        dir({
          shared: file("RESOLVED-M2"),
          aDoc: file("from-A"),
          bDoc: file("from-B"),
          viaNotify: file("yes"),
        }),
      );

      // 10. Controlled rollback over real session RPC (isolate -> restore -> reopen)
      const statusBeforeRollback = decodePayloadJson<{
        ok: boolean;
        status: { state: NonNullable<ControlledRestoreEvidence["trustedCheckpoint"]> };
      }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "status" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      const checkpoint = statusBeforeRollback.status.state;

      const isoRes = decodePayloadJson<{ ok: boolean }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "rollback_isolate" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(isoRes.ok, true);

      const restoreRes = decodePayloadJson<{ ok: boolean }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({
            cmd: "rollback_restore",
            evidence: {
              writersStopped: true,
              restartJobsStopped: true,
              isolatedBeforeRollback: true,
              channelsIsolated: { L: true, R: true, coordinator: true },
              queuesDrainedBeforeRollback: { writes: true, cancels: true, statePubs: true },
              trustedCheckpoint: checkpoint,
              retainedClosureIds: checkpoint.requiredClosures.map((c) => c.id),
              freshReceipts: {
                L: { kind: "init", endpoint: "peer-A", token: "e2e-fresh-1" },
                R: { kind: "init", endpoint: "peer-B", token: "e2e-fresh-1" },
              },
              readbackVerified: { L: true, R: true },
              isolationPreservedAcrossRestart: true,
            },
          }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(restoreRes.ok, true);

      const reopenRes = decodePayloadJson<{ ok: boolean }>(
        await wbC.client.session.request({
          sessionId,
          payload: encodePayloadJson({ cmd: "rollback_reopen" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(reopenRes.ok, true);

      // 11. S08: Graceful session.stop -> observed exited with code 0 within 5s & stderr cleanup marker!
      const stopStart = Date.now();
      await wbC.client.session.stop({ sessionId });
      await waitForCondition(
        () => stateEvents.some((p) => p.state.kind === "exited"),
        "session exited state",
        5_000,
      );
      const elapsedMs = Date.now() - stopStart;
      assert.ok(elapsedMs < 5_000, `Graceful stop took ${elapsedMs}ms (>= 5000ms)`);

      const finalSnapshot = await wbC.client.session.inspect({ sessionId });
      assert.equal(finalSnapshot.process.state.kind, "exited");
      assert.deepEqual(finalSnapshot.process.state.exit, { kind: "code", code: 0 });

      const logs = await wbC.client.session.readLogs({
        sessionId,
        offset: null,
        limit: 4096,
      });
      const stderrText = Buffer.from(logs.data, "base64url").toString("utf8");
      assert.ok(
        stderrText.includes("[ipab-sync] graceful stop complete"),
        `Expected graceful stop marker in stderr, got: ${JSON.stringify(stderrText)}`,
      );
    } finally {
      sseAbort.abort();
      await sseLoop;
    }

    // 12. T06: Start a fresh App session after stop -> recovers durable /state cleanly!
    const restarted = await wbC.client.session.start({ appCid, argv: appArgv });
    try {
      const statusAfterRestart = decodePayloadJson<{
        ok: boolean;
        status: { initialized: boolean; frozenReason: string | null };
      }>(
        await wbC.client.session.request({
          sessionId: restarted.process.sessionId,
          payload: encodePayloadJson({ cmd: "status" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(statusAfterRestart.ok, true);
      assert.equal(statusAfterRestart.status.initialized, true);
      assert.equal(statusAfterRestart.status.frozenReason, null);
    } finally {
      await wbC.client.session.stop({ sessionId: restarted.process.sessionId });
    }

    // 12b. WI69 regression: Real session with L1 reserved --ipab-* launch markers accepts ready & scan
    const l1MarkerArgv = [
      ...appArgv,
      "--ipab-run-id=11111111-1111-4111-8111-111111111111",
      "--ipab-activity-id=22222222-2222-4222-8222-222222222222",
      "--ipab-service-id=svc-round2",
    ];
    const withMarkers = await wbC.client.session.start({ appCid, argv: l1MarkerArgv });
    try {
      const markerReady = decodePayloadJson<{
        ok: boolean;
        argv: string[];
        errorCode?: string;
        reason?: string;
      }>(
        await wbC.client.session.request({
          sessionId: withMarkers.process.sessionId,
          payload: encodePayloadJson({ cmd: "ready" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(
        markerReady.ok,
        true,
        `ready with L1 markers failed (errorCode=${markerReady.errorCode ?? "none"}, reason=${markerReady.reason ?? "none"})`,
      );
      assert.deepEqual(markerReady.argv, l1MarkerArgv);

      const markerScan = decodePayloadJson<{ ok: boolean; conflicts: string[] }>(
        await wbC.client.session.request({
          sessionId: withMarkers.process.sessionId,
          payload: encodePayloadJson({ cmd: "scan" }),
          timeoutMilliseconds: 10_000,
        }),
      );
      assert.equal(markerScan.ok, true);
      assert.deepEqual(markerScan.conflicts, []);
    } finally {
      await wbC.client.session.stop({ sessionId: withMarkers.process.sessionId });
    }

    // 13. S02: Revoking appCid blocks subsequent session.start
    await wbC.revokeApp(appCid);
    await assert.rejects(
      wbC.client.session.start({ appCid, argv: appArgv }),
    );
  });
});
