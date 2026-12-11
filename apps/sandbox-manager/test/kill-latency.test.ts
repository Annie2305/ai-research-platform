/**
 * Kill latency at the deadline (ticket 50, RA-01): for a CPU spin and a sleeping program, the time from the
 * execution's deadline to the engine confirming the sandbox container stopped, on the real manager (harness.ts), with
 * an asserted regression threshold.
 *
 * Primary measurement, one clock (review round 2): the manager's own. When its deadline kill is confirmed
 * (`killUntilStopped` returned true: the engine's state read says stopped) it logs `deadline kill confirmed` with
 * `latency_ms` = its monotonic now − its monotonic deadline; the test reads that line from the manager's log.
 *
 * Secondary, an upper bound on when the container stopped, seen from outside and also on one clock: every instant is
 * this test process's monotonic clock (`performance.now()`). It ends at the stop, not at the manager's confirming read,
 * so it can come out a few ms below the manager's number. No engine or wall-clock timestamp is used, so the Colima VM's wall-clock steps can't touch the result. The deadline
 * itself is timed by the manager's monotonic clock, which under Colima is the VM's: it runs slightly fast against the
 * host's (the reason its wall clock is stepped back about 100 ms every 20–30 s, i.e. ~0.5%), so a 4 s deadline can end
 * up to ~20 ms early on this clock (one run measured −1 ms). CLOCK_RATE_ALLOWANCE_MS covers that in the sanity check. The manager arms its deadline
 * (`launch`) after the POST body has arrived and before it answers, so the deadline lies between
 * `sent + timeout_s` and `answered + timeout_s`. The latency asserted is counted from the earlier instant, so it can
 * only overstate the real one (by the bundle's upload and staging); the later one gives a lower bound. The stop is the
 * engine's own: `docker wait` on the sandbox container, started well before the deadline, returns when the engine
 * reports it stopped, and that return is timed (so the CLI's own latency is counted too: again an overstatement).
 *
 * KILL_LATENCY_RUNS (default 3) runs per program; each run's numbers and a min/median/max summary are printed.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, docker, ensureImages, expectGone, SKIP_REASON, startManager, suiteTitle, TEST_LIMITS, type Manager } from "./harness.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

const RUNS = Math.max(1, Number(process.env.KILL_LATENCY_RUNS ?? 3));
const TIMEOUT_S = 4;
/**
 * An empirical regression threshold, not the code path's worst case: 2 s plus the first kill retry interval (100 ms,
 * `DEFAULT_BACKOFF.firstDelayMs`), against a measured maximum under 100 ms on Colima (docs/audits/
 * 2026-12-08-clock-comparison-audit.md › Kill latency). It fails if the deadline's state read or the first kill stalls
 * towards its own 2 s limit. The worst case the code allows (every engine call stalling to its bound, all retries,
 * then the janitor) is documented in that audit, much longer.
 */
const BOUND_MS = 2_000 + 100;
/** The VM's monotonic clock against the host's over TIMEOUT_S (see above): 4 s × ~0.5% is 20 ms; allowed 50 ms. */
const CLOCK_RATE_ALLOWANCE_MS = 50;

interface Sample {
  /** From the earliest possible deadline (POST sent + timeout) to the engine's stop: the asserted, overstated latency. */
  upperMs: number;
  /** From the latest possible deadline (POST answered + timeout): a lower bound. */
  lowerMs: number;
  exitCode: string;
  /** The manager's own measurement, on its monotonic clock (`deadline kill confirmed`). */
  managerMs: number;
}

/** The engine's stop of a container, timed on this process's monotonic clock. */
function waitStopped(container: string): Promise<{ at: number; exitCode: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("docker", ["wait", container], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      const at = performance.now();
      if (code === 0) resolve({ at, exitCode: out.trim() });
      else reject(new Error(`docker wait ${container} failed (${code}): ${err}`));
    });
  });
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

describe.skipIf(SKIP_REASON !== null)(suiteTitle("Kill latency at the deadline (ticket 50, real manager)"), () => {
  let m: Manager;
  let client: Client;

  beforeAll(async () => {
    m = await startManager(ensureImages(), TEST_LIMITS);
    client = new Client(m);
  });
  afterAll(() => m?.stop());

  /** The manager's `deadline kill confirmed` line for this execution (its log is JSON lines on stdout). */
  async function managerLatency(id: string): Promise<number> {
    for (let i = 0; i < 50; i++) {
      for (const line of docker("logs", m.container).split("\n")) {
        if (!line.includes(id) || !line.includes("deadline kill confirmed")) continue;
        const entry = JSON.parse(line) as { msg: string; execution_id: string; latency_ms: number };
        if (entry.msg === "deadline kill confirmed" && entry.execution_id === id) return entry.latency_ms;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the manager logged no "deadline kill confirmed" for ${id}`);
  }

  async function measure(code: string): Promise<Sample> {
    const sent = performance.now();
    const sub = await client.submit(code, { timeoutS: TIMEOUT_S });
    const answered = performance.now();
    try {
      expect(sub.status, JSON.stringify(sub.body)).toBe(201);
      expect(sub.body.state).toBe("running");
      const sandbox = docker("ps", "-q", "--filter", `label=arp.sandbox.instance=${m.instance}`, "--filter", `label=arp.sandbox.execution=${sub.id}`, "--filter", "label=arp.sandbox.role=sandbox");
      expect(sandbox, "the running sandbox container").toMatch(/^[0-9a-f]+$/);
      const stopped = waitStopped(sandbox);
      // `docker wait` must be attached before the deadline, or it would time a stop it found already made.
      expect(performance.now() + 1_000, "too little time left before the deadline to attach `docker wait`").toBeLessThan(sent + TIMEOUT_S * 1000);
      const stop = await stopped;
      const status = await client.waitDone(sub.id, 60_000);
      expect(status).toMatchObject({ state: "killed", kill_reason: "timeout", failure_code: "timeout" });
      expectGone(m, sub.id, "containers");
      const managerMs = await managerLatency(sub.id);
      return { upperMs: stop.at - (sent + TIMEOUT_S * 1000), lowerMs: stop.at - (answered + TIMEOUT_S * 1000), exitCode: stop.exitCode, managerMs };
    } finally {
      await client.remove(sub.id).catch(() => undefined);
    }
  }

  for (const [label, file] of [["CPU spin", "cpu_spin.py"], ["sleeping program", "sleep.py"]] as const) {
    it(`${label}: the deadline kill is confirmed by the engine within ${BOUND_MS} ms (manager's clock; client upper bound too)`, async () => {
      const samples: Sample[] = [];
      for (let i = 0; i < RUNS; i++) {
        const s = await measure(fixture(file));
        console.info(`kill latency ${label} run ${i + 1}/${RUNS}: manager ${s.managerMs} ms; client upper ${s.upperMs.toFixed(0)} ms (lower bound ${s.lowerMs.toFixed(0)} ms, exit ${s.exitCode})`);
        samples.push(s);
      }
      const summary = (xs: number[]) => `min=${Math.min(...xs).toFixed(0)} median=${median(xs).toFixed(0)} max=${Math.max(...xs).toFixed(0)}`;
      console.info(`kill latency ${label}: runs=${RUNS} manager ${summary(samples.map((s) => s.managerMs))} ms; client upper ${summary(samples.map((s) => s.upperMs))} ms (threshold ${BOUND_MS} ms)`);
      for (const s of samples) {
        // SIGKILL (128 + 9): the deadline's kill stopped it, not the program itself.
        expect(s.exitCode).toBe("137");
        // Not before the earliest possible deadline (a sanity check of the measurement itself), give or take the two
        // monotonic clocks' rates.
        expect(s.upperMs).toBeGreaterThanOrEqual(-CLOCK_RATE_ALLOWANCE_MS);
        // The primary measurement, on the manager's one clock.
        expect(s.managerMs).toBeGreaterThanOrEqual(0);
        expect(s.managerMs).toBeLessThanOrEqual(BOUND_MS);
        // The secondary one, from outside: an upper bound on when the container stopped (not on the manager's confirming
        // read after it, so it can be a few ms below the manager's number).
        expect(s.upperMs).toBeLessThanOrEqual(BOUND_MS);
      }
    }, RUNS * 60_000 + 60_000);
  }
});
