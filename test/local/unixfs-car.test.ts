import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  buildSyncBundleCar,
  CHUNK_SIZE,
  CODEC_RAW,
  computeCid,
  computePureTypeTid,
  encodeCarV1,
  encodeFilesToUnixFsDag,
  encodeUnixFsDirectory,
  encodeUnixFsFile,
  HAMT_SPLIT_THRESHOLD_BYTES,
  renderBundleManifestYaml,
  type DirEntryInput,
} from "../../src/local/unixfs.js";
import {
  WorkbenchCluster,
  type WorkbenchHandle,
} from "../helpers/workbench-fixture.js";

describe("M2 Local — ABI §4.1 UnixFS & CARv1 Interoperability (U01–U08)", () => {
  const cluster = new WorkbenchCluster("unixfs");
  let wb: WorkbenchHandle;

  before(async () => {
    wb = await cluster.startWorkbench("wb-unixfs");
  });

  after(async () => {
    await cluster.dispose();
  });

  it("U01: matches ipab-kernel CIDs for empty, 1-byte, short, 256KiB, and multi-chunk files (rejects ISS-001 single-leaf reduction)", async () => {
    const cases: Array<{ name: string; bytes: Uint8Array }> = [
      { name: "empty", bytes: new Uint8Array(0) },
      { name: "one-byte", bytes: Buffer.from("x", "utf8") },
      { name: "short", bytes: Buffer.from("hello ipab-sync m2", "utf8") },
      { name: "exact-256k", bytes: Buffer.alloc(CHUNK_SIZE, 0x41) },
      { name: "two-chunks", bytes: Buffer.alloc(CHUNK_SIZE + 17, 0x42) },
    ];

    for (const tc of cases) {
      const encoded = encodeUnixFsFile(tc.bytes);
      // ISS-001 guard: tiny files MUST NOT reduce to their raw leaf CID
      if (tc.bytes.length > 0 && tc.bytes.length <= CHUNK_SIZE) {
        const rawCid = computeCid(CODEC_RAW, tc.bytes);
        assert.notEqual(
          encoded.rootCid,
          rawCid,
          `${tc.name}: tiny file root must wrap a UnixFS File layer, not raw leaf CID`,
        );
      }

      // Cross-check byte-identical CID against real ipab-kernel uploadFile
      const kernelReceipt = await wb.client.uploadFile(tc.bytes);
      assert.equal(
        encoded.rootCid,
        kernelReceipt.cid,
        `${tc.name}: local ABI §4.1 CID must match ipab-kernel uploadFile CID`,
      );

      // Also verify CARv1 import succeeds with exact same CID
      const car = encodeCarV1(encoded.rootCid, encoded.blocks);
      const carReceipt = await wb.client.uploadCar(car);
      assert.equal(carReceipt.cid, encoded.rootCid);
    }
  });

  it("U02: matches ipab-kernel 174-way File grouping across 173, 174, and 175 chunks (1-child tail wrapped at same level)", async () => {
    // Use repeated identical 256 KiB chunks so memory & upload are fast while exercising exact 173/174/175 fanout
    for (const chunkCount of [173, 174, 175]) {
      const buf = Buffer.alloc(chunkCount * CHUNK_SIZE, 0x5a);
      const encoded = encodeUnixFsFile(buf);
      const car = encodeCarV1(encoded.rootCid, encoded.blocks);
      // Upload CAR (only 1 unique raw block + File nodes!) and verify ipab-kernel validates exact Tsize & layout
      const carReceipt = await wb.client.uploadCar(car);
      assert.equal(
        carReceipt.cid,
        encoded.rootCid,
        `${chunkCount} chunks: CAR import must succeed with identical root CID`,
      );
      const inspected = await wb.client.content.inspect({
        target: { root: carReceipt.cid, path: "/" },
      });
      assert.equal(inspected.node.kind, "file");
      assert.equal(inspected.node.size, String(buf.length));
    }
  });

  it("U03 & U04: transitions cleanly from flat Directory (<= 256 KiB) to HAMTShard (> 256 KiB), handles Unicode, and shrinks back", async () => {
    const leafFile = encodeUnixFsFile(Buffer.from("v", "utf8"));
    const baseEntries: DirEntryInput[] = [];
    // Each entry with a ~60-byte name uses ~105 bytes in DAG-PB; ~2600 entries crosses 256 KiB
    for (let i = 0; i < 2700; i += 1) {
      const suffix = i % 100 === 0 ? `世界-${i}` : `entry-${i}`;
      baseEntries.push({
        name: `sync-hamt-test-long-filename-segment-padding-${String(i).padStart(5, "0")}-${suffix}`,
        cid: leafFile.rootCid,
        tsize: leafFile.tsize,
      });
    }

    const hamtDir = encodeUnixFsDirectory(baseEntries);
    assert.ok(
      hamtDir.flatBlockBytes > HAMT_SPLIT_THRESHOLD_BYTES,
      `Expected flat size > 256 KiB, got ${hamtDir.flatBlockBytes}`,
    );
    assert.equal(hamtDir.layout, "hamt-shard");

    // Combine leaf blocks + HAMT directory blocks and upload to real ipab-kernel
    const combinedBlocks = new Map<string, Uint8Array>(leafFile.blocks);
    for (const [k, v] of hamtDir.blocks) combinedBlocks.set(k, v);
    const car = encodeCarV1(hamtDir.rootCid, combinedBlocks);

    const receipt = await wb.client.uploadCar(car);
    assert.equal(receipt.cid, hamtDir.rootCid);

    const inspected = await wb.client.content.inspect({
      target: { root: receipt.cid, path: "/" },
    });
    assert.equal(inspected.node.kind, "directory");
    assert.equal(inspected.node.entries, String(baseEntries.length));

    // Verify logical listing never exposes HAMT bucket prefixes
    const page = await wb.client.content.list({
      target: { root: receipt.cid, path: "/" },
      after: null,
      limit: 5,
    });
    assert.equal(page.entries.length, 5);
    assert.ok(page.entries[0]!.name.startsWith("sync-hamt-test-"));

    // Shrink below 256 KiB -> reverts to flat Directory
    const flatDir = encodeUnixFsDirectory(baseEntries.slice(0, 100));
    assert.ok(flatDir.flatBlockBytes <= HAMT_SPLIT_THRESHOLD_BYTES);
    assert.equal(flatDir.layout, "directory");
    const flatBlocks = new Map<string, Uint8Array>(leafFile.blocks);
    for (const [k, v] of flatDir.blocks) flatBlocks.set(k, v);
    const flatReceipt = await wb.client.uploadCar(
      encodeCarV1(flatDir.rootCid, flatBlocks),
    );
    assert.equal(flatReceipt.cid, flatDir.rootCid);
  });

  it("U05 & U06: supports header-only incremental CAR when blocks exist and rejects missing descendants / truncated CAR", async () => {
    const dag = encodeFilesToUnixFsDag(
      new Map([
        ["a.txt", Buffer.from("alpha", "utf8")],
        ["sub/b.txt", Buffer.from("beta", "utf8")],
      ]),
    );
    const fullCar = encodeCarV1(dag.rootCid, dag.blocks);
    const r1 = await wb.client.uploadCar(fullCar);
    assert.equal(r1.cid, dag.rootCid);

    // Header-only CAR succeeds because union with local store has complete closure
    const headerOnlyCar = encodeCarV1(dag.rootCid, new Map());
    const r2 = await wb.client.uploadCar(headerOnlyCar);
    assert.equal(r2.cid, dag.rootCid);

    // Truncated CAR is rejected
    await assert.rejects(
      wb.client.uploadCar(fullCar.subarray(0, fullCar.length - 5)),
    );

    // Missing descendant block for a fresh unuploaded DAG is rejected
    const freshDag = encodeFilesToUnixFsDag(
      new Map([["unique-missing-leaf.txt", Buffer.from("never-uploaded-leaf-999", "utf8")]]),
    );
    const rootOnlyBlocks = new Map<string, Uint8Array>([
      [freshDag.rootCid, freshDag.blocks.get(freshDag.rootCid)!],
    ]);
    await assert.rejects(
      wb.client.uploadCar(encodeCarV1(freshDag.rootCid, rootOnlyBlocks)),
    );
  });

  it("U07 & U08: packages exact 5-field Bundle CAR, matches ABI §4.1 TID vector, and rejects extra fields", async () => {
    // ABI §4.1 interoperability vector
    assert.equal(
      computePureTypeTid("application/json"),
      "bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am",
    );

    // Reject extra host-extension fields in manifest
    assert.throws(() =>
      renderBundleManifestYaml({
        title: "Bad",
        description: "Extra",
        entry: "entry.mjs",
        type: "type.yaml",
        preview: "preview.json",
        // @ts-expect-error testing runtime guard against extra host-extension fields
        hostExtension: true,
      }),
    );

    const manifest = { title: "Sync", description: "", entry: "entry.mjs", type: "type.yaml", preview: "preview.json" };
    for (const preview of ["TYPE.yaml", "entry.mjs/child", ".BUNDLE-IGNORE", ".bundle.yaml/child"]) {
      assert.throws(() => renderBundleManifestYaml({ ...manifest, preview }), /collide/);
    }
    assert.throws(() => renderBundleManifestYaml({ ...manifest, description: "x".repeat(65536) }), /64 KiB/);

    const built = buildSyncBundleCar(
      {
        title: "Test Bundle",
        description: "Exact 5-field ABI bundle",
        entry: "entry.mjs",
        type: "type.yaml",
        preview: "preview.json",
      },
      new Map<string, Uint8Array>([
        ["entry.mjs", Buffer.from("export {};\n", "utf8")],
        ["type.yaml", Buffer.from("contentType: application/json\n", "utf8")],
        ["preview.json", Buffer.from('{"title":"Test Bundle"}\n', "utf8")],
      ]),
    );

    const receipt = await wb.client.uploadCar(built.carBytes);
    assert.equal(receipt.cid, built.rootCid);

    const head = await wb.client.kernel.inspect();
    const committed = await wb.client.content.commit({
      expectedHead: head.headCid,
      changes: [
        {
          kind: "bind",
          path: "/test-bundle",
          cid: receipt.cid,
          expect: { kind: "absent" },
        },
      ],
    });

    const inspected = await wb.client.content.inspect({
      target: { root: committed.headCid, path: "/test-bundle" },
    });
    assert.equal(inspected.cid, built.rootCid);
    assert.equal(inspected.node.kind, "bundle");
    assert.equal(inspected.node.manifestCid, built.manifestCid);
    assert.equal(
      inspected.node.tid,
      "bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am",
    );
    assert.deepEqual(inspected.node.manifest, {
      title: "Test Bundle",
      description: "Exact 5-field ABI bundle",
      entry: "entry.mjs",
      type: "type.yaml",
      preview: "preview.json",
    });
  });
});
