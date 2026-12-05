import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpSandboxClient } from "../src/python/sandbox-client.ts";
import { ensureImages, SKIP_REASON, startManager, suiteTitle, TEST_LIMITS, type Manager } from "../../sandbox-manager/test/harness.ts";
import type { TestServer } from "./helpers.ts";
import { ac15, ownServer } from "./python-helpers.ts";

/**
 * Ticket 27, AC-15 against the real Sandbox Manager and CPU sandbox (ticket 26's harness: the manager as Compose
 * configures it, with limits reduced for a 2 CPU / 4 GiB VM). Scenario 3 (no network, AC-13) is the sandbox's own;
 * here the generated code really runs pandas and matplotlib on the CSV and writes summary.csv, plot.png and report.md.
 * Needs a container engine: without one the suite skips with the reason, unless SANDBOX_TESTS_REQUIRED=1 (then it fails).
 */

let s: TestServer;
let manager: Manager | undefined;
let closeServer: () => Promise<void> = async () => {};

describe.skipIf(!!SKIP_REASON)(suiteTitle("run_python against the real Sandbox Manager (AC-15)"), () => {
  beforeAll(async () => {
    ({ s, close: closeServer } = await ownServer("pysandbox")); // its own database (handoff › API test isolation)
    manager = await startManager(ensureImages(), TEST_LIMITS);
  }, 1_800_000);
  afterAll(async () => {
    manager?.stop();
    await closeServer();
  });

  it("analyses an authorised CSV with generated Python: outputs, log, events, lineage and code record", async () => {
    const client = new HttpSandboxClient({ baseUrl: manager!.url, token: manager!.token });
    const { result } = await ac15(s, client, { expectPythonVersion: /^3\.13\./ });
    expect(result.stdout_tail).toContain("analysed 4 rows");
    expect(result.environment.image_digest).toMatch(/^sha256:/);
  }, 240_000);
});
