/**
 * Persistent IPAB Sync App Bundle Entrypoint (Kernel ABI 1.0.0 §5).
 *
 * Uses the root entrypoint of `@ipab/app-sdk` and is bundled into a
 * self-contained `.mjs` App Bundle artifact.
 */
import { runKernelApp } from "@ipab/app-sdk";
import { createSyncKernelApp } from "./sync-app.js";

await runKernelApp(createSyncKernelApp());
