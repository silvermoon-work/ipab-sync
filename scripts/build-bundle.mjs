import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  buildSyncBundleCar,
  computePureTypeTid,
} from "../dist/src/local/unixfs.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const outDir = resolve(repoRoot, "dist", "bundle");
const entryOutPath = resolve(outDir, "entry.mjs");
const carOutPath = resolve(outDir, "sync-app.car");
const metaOutPath = resolve(outDir, "bundle-meta.json");

await mkdir(outDir, { recursive: true });

// Bundle src/app/entry.ts + @ipab/app-sdk/kernel + @ipab/kernel-client + local/core
// into ONE self-contained ESM .mjs file with zero external npm runtime dependencies.
await build({
  entryPoints: [resolve(repoRoot, "src", "app", "entry.ts")],
  outfile: entryOutPath,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: false,
  minify: false,
  banner: {
    js: "// @ipab/sync self-contained ABI §5 App Bundle (bundled with @ipab/app-sdk/kernel draft)",
  },
});

const entryBytes = await readFile(entryOutPath);
const typeYamlBytes = Buffer.from("contentType: application/json\n", "utf8");
const previewJsonBytes = Buffer.from(
  JSON.stringify(
    {
      title: "IPAB Sync App",
      summary: "Two-tree local multi-workbench synchronization coordinator",
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

const manifest = {
  title: "IPAB Sync App",
  description: "Persistent two-tree local multi-workbench sync coordinator (ABI §5)",
  entry: "entry.mjs",
  type: "type.yaml",
  preview: "preview.json",
};

const built = buildSyncBundleCar(
  manifest,
  new Map([
    ["entry.mjs", entryBytes],
    ["type.yaml", typeYamlBytes],
    ["preview.json", previewJsonBytes],
  ]),
);

await writeFile(carOutPath, built.carBytes);

const tid = computePureTypeTid("application/json");
const meta = {
  rootCid: built.rootCid,
  manifestCid: built.manifestCid,
  tid,
  manifest,
  entryBytesLength: entryBytes.byteLength,
  carBytesLength: built.carBytes.byteLength,
  blockCount: built.blocks.size,
};
await writeFile(metaOutPath, JSON.stringify(meta, null, 2) + "\n", "utf8");

console.log(
  `Built self-contained Sync App Bundle CAR:\n` +
    `  rootCid:     ${meta.rootCid}\n` +
    `  manifestCid: ${meta.manifestCid}\n` +
    `  tid:         ${meta.tid}\n` +
    `  entry.mjs:   ${meta.entryBytesLength} bytes\n` +
    `  sync-app.car:${meta.carBytesLength} bytes (${meta.blockCount} blocks)`,
);
