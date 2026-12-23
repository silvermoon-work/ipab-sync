import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSyncAppArgv } from "../../src/app/index.js";

const BASE_ARGV = [
  "--peer-l-id",
  "round2-L",
  "--peer-l-endpoint",
  "\\\\.\\pipe\\ipab-round2-L",
  "--peer-r-id",
  "round2-R",
  "--peer-r-endpoint",
  "\\\\.\\pipe\\ipab-round2-R",
  "--state-path",
  "/state-round2-sync",
] as const;

describe("parseSyncAppArgv — L1 reserved --ipab-* launch marker compatibility", () => {
  it("ignores --ipab-run-id=*, --ipab-activity-id=*, --ipab-service-id=*, and future --ipab-*=value markers", () => {
    const parsed = parseSyncAppArgv([
      "--ipab-service-id=svc-round2",
      ...BASE_ARGV.slice(0, 4),
      "--ipab-activity-id=22222222-2222-4222-8222-222222222222",
      ...BASE_ARGV.slice(4),
      "--ipab-run-id=11111111-1111-4111-8111-111111111111",
      "--ipab-host-trace=trace-abc",
      "--ipab-empty=",
    ]);

    assert.equal(parsed.statePath, "/state-round2-sync");
    assert.equal(parsed.L.id, "round2-L");
    assert.equal(parsed.L.endpoint, "\\\\.\\pipe\\ipab-round2-L");
    assert.equal(parsed.R.id, "round2-R");
    assert.equal(parsed.R.endpoint, "\\\\.\\pipe\\ipab-round2-R");
  });

  it("ignores two-token --ipab-* <value> markers and standalone boolean --ipab-* markers without swallowing peer flags", () => {
    const parsed = parseSyncAppArgv([
      "--ipab-run-id",
      "run-svc-1",
      "--ipab-service-id",
      "svc-1",
      "--ipab-flag-only",
      ...BASE_ARGV,
      "--ipab-trailing-flag",
    ]);

    assert.equal(parsed.statePath, "/state-round2-sync");
    assert.equal(parsed.L.id, "round2-L");
    assert.equal(parsed.R.id, "round2-R");
  });

  it("still rejects unknown non---ipab-* arguments, malformed --ipab- prefixes, and stray positional tokens", () => {
    for (const badArg of [
      "--unknown-flag",
      "--unknown-flag=123",
      "--ipab",
      "--ipab-",
      "--ipab-=value",
      "stray-positional",
    ]) {
      assert.throws(
        () => parseSyncAppArgv([...BASE_ARGV, badArg]),
        { message: `Unknown Sync App argument: ${badArg}` },
        `Expected fail-closed error for ${badArg}`,
      );
    }
  });
});
