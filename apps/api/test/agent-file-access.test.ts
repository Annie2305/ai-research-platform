import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveTool } from "../src/catalog/tool-registry.ts";
import { DEFAULT_STORAGE_POLICY, standaloneThreshold } from "../src/storage/config.ts";
import { Storage } from "../src/storage/storage.ts";
import { call, startServer, testObjectStore, unique, type TestServer } from "./helpers.ts";

/**
 * Phase 3 exit (ticket 19): AC-04 concurrency through `write_file`, and AC-08 — the agent reads an authorised file
 * through a tool without knowing its physical storage format, whether staged, packed or standalone.
 */

let s: TestServer;
beforeAll(async () => { s = await startServer(); });
afterAll(async () => { await s?.close(); });

async function workbench() {
  const as = unique("exit");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("exit") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const tool = await resolveTool(s.pool, { tool_id: name, version: "1.0.0" }, { userId: me.json.id, workbenchId: wb.json.id });
    return tool.execute(args, { toolCallId: unique("call"), signal: undefined });
  };
  return { as, id: wb.json.id as string, invoke };
}
const state = async (versionId: string) => (await s.pool.query("SELECT storage_state FROM file_versions WHERE id=$1", [versionId])).rows[0].storage_state as string;

it("AC-04: concurrent write_file calls to one path produce consecutive versions N+1 and N+2", async () => {
  const w = await workbench();
  const first = JSON.parse((await w.invoke("write_file", { path: "/shared/notes.txt", content: "v1" })).text);
  const results = await Promise.all(["a", "b"].map(c => w.invoke("write_file", { path: "/shared/notes.txt", content: `concurrent ${c}` })));
  expect(results.every(r => !r.isError)).toBe(true);
  const versions = results.map(r => JSON.parse(r.text)).map(r => r.version).sort();
  expect(versions).toEqual([first.version + 1, first.version + 2]);
  expect(new Set(results.map(r => JSON.parse(r.text).file_id))).toEqual(new Set([first.file_id]));
});

it("AC-08: read_file returns the same original bytes and shape for staged, packed and standalone versions", async () => {
  const w = await workbench();
  const big = "x".repeat(standaloneThreshold(DEFAULT_STORAGE_POLICY)) + "\nend";
  const staged = JSON.parse((await w.invoke("write_file", { path: "/data/staged.csv", content: "a,b\n1,2\n" })).text);
  const packed = JSON.parse((await w.invoke("write_file", { path: "/data/packed.csv", content: "c,d\n3,4\n" })).text);
  const standalone = JSON.parse((await w.invoke("write_file", { path: "/data/large.txt", content: big })).text);
  // Pack the two small versions (a tiny minimum makes this workbench's backlog packable).
  const packer = new Storage(s.pool, testObjectStore(), { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 8, marginBytes: 0 });
  expect(await packer.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
  while ((await packer.runPackJobNow(w.id)).status === "packed"); // each small file alone meets the tiny minimum
  // A later small write stays staged.
  const fresh = JSON.parse((await w.invoke("write_file", { path: "/data/fresh.csv", content: "e,f\n5,6\n" })).text);
  expect([await state(staged.version_id), await state(packed.version_id), await state(standalone.version_id), await state(fresh.version_id)])
    .toEqual(["packed", "packed", "standalone", "staged"]);

  const cases: [typeof staged, string][] = [[staged, "a,b\n1,2\n"], [packed, "c,d\n3,4\n"], [fresh, "e,f\n5,6\n"], [standalone, big.slice(0, 65536)]];
  const shapes = new Set<string>();
  for (const [v, expected] of cases) {
    const out = JSON.parse((await w.invoke("read_file", { file_id: v.file_id })).text);
    expect(out.content).toBe(expected);
    expect(out.version_id).toBe(v.version_id);
    shapes.add(Object.keys(out).filter(k => k !== "next_offset").sort().join(","));
    expect(JSON.stringify(out)).not.toMatch(/storage_state|storage_key|object_key|pack_id|staged|standalone|workbenches\//);
  }
  expect(shapes.size).toBe(1); // the same output shape whatever the placement
  // Bounded reads of the standalone file continue from the reported offset.
  const tail = JSON.parse((await w.invoke("read_file", { file_id: standalone.file_id, offset: big.length - 3 })).text);
  expect(tail).toMatchObject({ content: "end", truncated: false });
});
