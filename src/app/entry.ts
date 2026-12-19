/**
 * Persistent IPAB Sync App Bundle Entrypoint (Kernel ABI 1.0 §5).
 *
 * NOTE on `@ipab/app-sdk/kernel`:
 * Currently resolves from the packed `feat/app-sdk-abi-1.0-draft` tarball
 * (`vendor/ipab-app-sdk-0.1.0.tgz`) and is bundled into the self-contained
 * `.mjs` App Bundle artifact. Once `ipab` main repo completes Step 4 joint
 * review and publishes `@ipab/app-sdk`, switch the dependency in `package.json`
 * to the published npm version.
 */
import { runKernelApp } from "@ipab/app-sdk/kernel";
import { createSyncKernelApp } from "./sync-app.js";

await runKernelApp(createSyncKernelApp());
