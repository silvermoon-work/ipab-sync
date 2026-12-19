import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { preProcessFile } from "typescript";

const CORE_DIR = resolve(process.cwd(), "src/core");

function listTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

const FORBIDDEN_IMPORT_PATTERNS: readonly RegExp[] = [
  /\brequire\s*\(/,
  /\bimport\s*\(/,
];

const FORBIDDEN_RUNTIME_PATTERNS: readonly RegExp[] = [
  /\bsetTimeout\b/,
  /\bsetInterval\b/,
  /\bsetImmediate\b/,
  /\bDate\b/,
  /\bMath\.random\b/,
  /\bperformance\.now\b/,
  /\bprocess\./,
  /\bglobalThis\b/,
];

describe("S02 — M1 Core Static Purity Invariant", () => {
  const files = listTsFiles(CORE_DIR);

  it("has TypeScript source files under src/core/", () => {
    assert.ok(files.length > 0, "Expected at least one .ts file in src/core/");
  });

  it("contains ZERO forbidden imports (Node built-ins, @ipab/*, local/app, dynamic import/require)", () => {
    const violations: string[] = [];
    for (const filePath of files) {
      const src = readFileSync(filePath, "utf8");
      const graph = preProcessFile(src, true, true);
      for (const { fileName } of graph.importedFiles) {
        const target = resolve(dirname(filePath), fileName.replace(/\.js$/, ".ts"));
        if (!fileName.startsWith(".") || !files.includes(target)) {
          violations.push(`${filePath} depends on ${fileName} outside the core`);
        }
      }
      for (const ref of [...graph.referencedFiles, ...graph.typeReferenceDirectives, ...graph.libReferenceDirectives]) {
        violations.push(`${filePath} adds ambient reference ${ref.fileName}`);
      }
      for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
        if (pattern.test(src)) {
          violations.push(`${filePath} matched forbidden import pattern ${pattern}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  it("contains ZERO ambient time, randomness, timers, or process/global access", () => {
    const violations: string[] = [];
    for (const filePath of files) {
      const src = readFileSync(filePath, "utf8");
      for (const pattern of FORBIDDEN_RUNTIME_PATTERNS) {
        if (pattern.test(src)) {
          violations.push(`${filePath} matched forbidden runtime pattern ${pattern}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });
});
