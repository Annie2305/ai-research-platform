import type { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentModel, type AgentModel } from "@arp/agent-runtime";
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "@arp/agent-runtime/testing";
import type { AgentRunJob } from "../src/agent/redis.ts";
import { executeRun, type RunnerDeps } from "../src/agent-worker/runner.ts";
import { PLATFORM_BASE_PROMPT } from "../src/agent-worker/worker.ts";
import { ensureDevelopmentConfig } from "../src/catalog/dev-catalog.ts";
import { Chat } from "../src/chat/chat.ts";
import { loadMessages } from "../src/chat/transcript-store.ts";
import { Files } from "../src/files/files.ts";
import { fileTool } from "../src/files/tools.ts";
import { uuidv7 } from "../src/ids.ts";
import { DEFAULT_STORAGE_POLICY } from "../src/storage/config.ts";
import { Storage } from "../src/storage/storage.ts";
import { call, startServer, testObjectStore, unique, type TestServer } from "./helpers.ts";

/**
 * Ticket 18 (AR-10, AC-10 file parts, PR-3.4): an agent run's reads and writes, chat attachments and copies are
 * traceable through the lineage API, the trace survives rename/move/delete/packing of inputs, and the run links to
 * its configuration snapshot. Runs execute through the real runner with a scripted model and the real file tools.
 */

let s: TestServer;
/** Runs are created through the chat code path but never queued; only this file executes them. */
const noQueue = { add: async () => undefined } as unknown as Queue<AgentRunJob>;
let chat: Chat;
beforeAll(async () => { s = await startServer(); chat = new Chat(s.pool, noQueue); });
afterAll(async () => { await s?.close(); });

async function workbench() {
  const as = unique("lineage");
  const wb = await call(s.base, "POST", "/api/v1/workbenches", { as, body: { name: unique("lineage") } });
  const me = await call(s.base, "GET", "/api/v1/me", { as });
  await ensureDevelopmentConfig(s.pool, wb.json.id, me.json.id);
  return { as, id: wb.json.id as string, userId: me.json.id as string };
}
async function upload(w: { as: string; id: string }, path: string, text: string) {
  const form = new FormData();
  form.set("path", path);
  form.set("file", new Blob([text]), "x");
  const res = await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form });
  expect(res.status).toBe(201);
  return await res.json() as { file_id: string; id: string; version: number };
}
const lineage = (as: string, path: string) => call(s.base, "GET", `/api/v1/lineage/${path}`, { as });
const edgeSet = (g: { edges: { source: string; relation: string; target: string }[] }) => g.edges.map(e => `${e.source} ${e.relation} ${e.target}`).sort();

/** A scripted model: read the pinned input, then write a result derived from it, then answer. */
function readThenWrite(input: { file_id: string; version: number }, outPath: string): AgentModel {
  return agentModel(scriptedModel(), createScriptedStreamFn(({ context }: ScriptedRequest): ScriptedResponse => {
    const results = context.messages.filter(m => m.role === "toolResult").length;
    if (results === 0) return { content: [{ type: "toolCall", id: `call_${uuidv7()}`, name: "read_file", arguments: { file_id: input.file_id, version: input.version } }] };
    if (results === 1) return { content: [{ type: "toolCall", id: `call_${uuidv7()}`, name: "write_file", arguments: { path: outPath, content: "sample,mean\nS,0.33\n" } }] };
    return { content: [{ type: "text", text: "Wrote the summary." }] };
  }));
}
function deps(model: AgentModel): RunnerDeps {
  return {
    pool: s.pool, redis: s.redis, attribution: "none", eventsRetentionSeconds: 60, leaseSeconds: 30,
    resolve: async (run) => {
      const context = { files: new Files(s.pool), userId: run.user_id, workbenchId: run.workbench_id, runId: run.id };
      return { model, tools: [fileTool("read_file", context), fileTool("write_file", context)], systemPrompt: PLATFORM_BASE_PROMPT, secrets: [] };
    },
  };
}

describe("agent-run file lineage (AC-10 file parts)", () => {
  it("links an agent-written version to its run, its snapshot, its attachment and every version it read, and survives rename, move, delete and packing", async () => {
    const w = await workbench();
    const input = await upload(w, "/data/viscosity.csv", "sample,viscosity\nS-001,0.42\n");
    await upload(w, "/data/viscosity.csv", "sample,viscosity\nS-001,0.40\n"); // v2: the run reads v1 explicitly
    const attachment = await upload(w, "/notes/method.md", "# Method (synthetic)\n");
    const session = await chat.createSession(w.userId, w.id, undefined);

    const run = await chat.sendMessage(w.userId, session.id!, "Summarise the viscosity data", "lineage-test", [attachment.id]);
    const outcome = await executeRun(deps(readThenWrite(input, "/results/summary.csv")), run.id!);
    expect(outcome).toMatchObject({ status: "succeeded" });
    const out = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/search?q=summary`, { as: w.as })).json[0];
    const outVersion = (await call(s.base, "GET", `/api/v1/files/${out.id}/versions`, { as: w.as })).json[0];
    expect(outVersion.provenance).toMatchObject({ kind: "agent_run", ref: run.id });

    const snapshot = run.agent_config_version_id!;
    const k = { out: `file_version:${outVersion.id}`, run: `agent_run:${run.id}`, input: `file_version:${input.id}`, attachment: `file_version:${attachment.id}`, snapshot: `agent_config_version:${snapshot}` };
    const fileGraph = (await lineage(w.as, `files/${outVersion.id}`)).json;
    expect(fileGraph.root).toBe(k.out);
    expect(edgeSet(fileGraph)).toEqual([
      `${k.out} derived_from ${k.attachment}`,
      `${k.out} derived_from ${k.input}`,
      `${k.out} generated_by ${k.run}`,
      `${k.run} configured_by ${k.snapshot}`,
      `${k.run} used ${k.attachment}`,
      `${k.run} used ${k.input}`,
    ].sort());
    const node = (key: string, g = fileGraph) => g.nodes.find((n: { key: string }) => n.key === key);
    expect(node(k.input)).toMatchObject({ node: "visible", entity_type: "file_version", id: input.id, attributes: { path: "/data/viscosity.csv", version: 1, deleted: false } });
    expect(node(k.snapshot)).toMatchObject({ node: "visible", entity_type: "agent_config_version", attributes: { version: expect.any(Number), snapshot_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(JSON.stringify(fileGraph)).not.toMatch(/object_key|workbenches\/|staged|packed/); // never physical storage

    // The run's own view: its snapshot, inputs, tool executions and output.
    const runGraph = (await lineage(w.as, `agent-runs/${run.id}?depth=1`)).json;
    const runEdges = edgeSet(runGraph);
    expect(runEdges).toEqual(expect.arrayContaining([`${k.run} configured_by ${k.snapshot}`, `${k.out} generated_by ${k.run}`, `${k.run} used ${k.input}`]));
    const executions = runGraph.nodes.filter((n: { entity_type: string }) => n.entity_type === "tool_execution");
    expect(executions.map((n: { attributes: { tool_id: string } }) => n.attributes.tool_id).sort()).toEqual(["read_file", "write_file"]);
    expect(runEdges.filter((e: string) => e.endsWith(`executed_in ${k.run}`))).toHaveLength(2);

    // Rename and move the inputs, delete one, and pack everything: the trace is unchanged and reads still verify.
    await call(s.base, "PATCH", `/api/v1/files/${input.file_id}`, { as: w.as, body: { name: "viscosity-renamed.csv" } });
    const archive = await call(s.base, "POST", "/api/v1/folders", { as: w.as, body: { workbench_id: w.id, name: "archive" } });
    await call(s.base, "PATCH", `/api/v1/files/${attachment.file_id}`, { as: w.as, body: { folder_id: archive.json.id } });
    await call(s.base, "DELETE", `/api/v1/files/${input.file_id}`, { as: w.as });
    const packer = new Storage(s.pool, testObjectStore(), { ...DEFAULT_STORAGE_POLICY, minObjectBytes: 16, marginBytes: 0 });
    expect(await packer.runPackJobNow(w.id)).toMatchObject({ status: "packed" });
    const after = (await lineage(w.as, `files/${outVersion.id}`)).json;
    expect(edgeSet(after)).toEqual(edgeSet(fileGraph));
    expect(node(k.input, after)).toMatchObject({ attributes: { name: "viscosity-renamed.csv", deleted: true, version: 1 } });
    expect(node(k.attachment, after)).toMatchObject({ attributes: { path: "/archive/method.md" } });
    const pinned = await fetch(`${s.base}/api/v1/files/${input.file_id}/versions/${input.id}/content`, { headers: { "x-dev-user": w.as } });
    expect(await pinned.text()).toBe("sample,viscosity\nS-001,0.42\n");
    // The agent can still read the deleted input by its pinned version.
    const readTool = fileTool("read_file", { files: new Files(s.pool), userId: w.userId, workbenchId: w.id });
    const reread = JSON.parse((await readTool.execute({ file_id: input.file_id, version: 1 }, { toolCallId: "t" } as never)).text);
    expect(reread).toMatchObject({ version_id: input.id, content: "sample,viscosity\nS-001,0.42\n" });

    // Chat sessions are private: a colleague sees the file's trace but the run is a redacted reference, not expanded.
    const colleague = unique("colleague");
    const cme = await call(s.base, "GET", "/api/v1/me", { as: colleague });
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'editor',$2)", [w.id, cme.json.id]);
    const theirView = (await lineage(colleague, `files/${outVersion.id}`)).json;
    const hiddenRun = theirView.nodes.find((n: { entity_type: string }) => n.entity_type === "agent_run");
    expect(hiddenRun).toEqual({ node: "redacted", entity_type: "agent_run", key: expect.stringMatching(/^rdx_/) });
    expect(JSON.stringify(theirView)).not.toContain(run.id);
    expect(JSON.stringify(theirView)).not.toContain(session.id);
    expect(theirView.nodes.some((n: { entity_type: string }) => n.entity_type === "agent_config_version")).toBe(false); // not expanded
    expect((await lineage(colleague, `agent-runs/${run.id}`)).status).toBe(404);
  });

  it("traces a run whose input is a standalone object and whose output is staged, by the same exact-version edges", async () => {
    const w = await workbench();
    const form = new FormData();
    form.set("path", "/data/large.csv");
    form.set("file", new Blob(["sample,value\n" + "S,1\n".repeat(80_000)]), "large.csv"); // ≥ the standalone threshold
    const input = await (await fetch(`${s.base}/api/v1/workbenches/${w.id}/files`, { method: "POST", headers: { "x-dev-user": w.as }, body: form })).json() as { file_id: string; id: string; version: number };
    const state = async (id: string) => (await s.pool.query("SELECT storage_state FROM file_versions WHERE id=$1", [id])).rows[0].storage_state;
    expect(await state(input.id)).toBe("standalone");
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "Summarise the large file", "lineage-standalone");
    expect(await executeRun(deps(readThenWrite(input, "/results/large-summary.csv")), run.id!)).toMatchObject({ status: "succeeded" });
    const out = (await call(s.base, "GET", `/api/v1/workbenches/${w.id}/search?q=large-summary`, { as: w.as })).json[0];
    const outVersion = (await call(s.base, "GET", `/api/v1/files/${out.id}/versions`, { as: w.as })).json[0];
    expect(await state(outVersion.id)).toBe("staged");
    const g = (await lineage(w.as, `files/${outVersion.id}`)).json;
    expect(edgeSet(g)).toEqual(expect.arrayContaining([
      `file_version:${outVersion.id} generated_by agent_run:${run.id}`,
      `file_version:${outVersion.id} derived_from file_version:${input.id}`,
      `agent_run:${run.id} used file_version:${input.id}`,
      `agent_run:${run.id} configured_by agent_config_version:${run.agent_config_version_id}`,
    ]));
    const runGraph = (await lineage(w.as, `agent-runs/${run.id}?depth=1`)).json;
    expect(runGraph.nodes.filter((n: { entity_type: string }) => n.entity_type === "tool_execution")).toHaveLength(2);
  });

  it("bounds a very large run graph but always keeps its configuration snapshot", async () => {
    const w = await workbench();
    const session = await chat.createSession(w.userId, w.id, undefined);
    const run = await chat.sendMessage(w.userId, session.id!, "many inputs", "lineage-cap");
    // Arrange 600 recorded inputs (synthetic version IDs) on the run.
    await s.pool.query(
      `INSERT INTO lineage_edges(id, source_type, source_id, relation, target_type, target_id, workbench_id)
       SELECT gen_random_uuid(), 'agent_run', $1, 'used', 'file_version', gen_random_uuid(), $2 FROM generate_series(1, 600)`, [run.id, w.id]);
    const g = (await lineage(w.as, `agent-runs/${run.id}`)).json;
    expect(g.truncated).toBe(true);
    expect(g.nodes.length).toBeLessThanOrEqual(500);
    expect(edgeSet(g)).toContain(`agent_run:${run.id} configured_by agent_config_version:${run.agent_config_version_id}`);
  });

  it("stores attachments as workbench files referenced by version in the transcript, and refuses versions from elsewhere", async () => {
    const w = await workbench(), other = await workbench();
    const attachment = await upload(w, "/inbox/sample.csv", "a,b\n1,2\n");
    const foreign = await upload(other, "/secret.csv", "x\n");
    const session = await chat.createSession(w.userId, w.id, undefined);
    // A member of both still can't attach another workbench's file to this chat.
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [other.id, w.userId]);
    const deleted = await upload(w, "/inbox/gone.csv", "g\n");
    await call(s.base, "DELETE", `/api/v1/files/${deleted.file_id}`, { as: w.as });
    for (const refs of [[{ version_id: foreign.id }], [{ version_id: uuidv7() }], [{ version_id: attachment.id, extra: 1 }], [{ version_id: deleted.id }]]) {
      const refused = await call(s.base, "POST", `/api/v1/sessions/${session.id}/messages`, { as: w.as, body: { text: "look", file_refs: refs } });
      expect(refused.status).toBe(422);
    }
    const run = await chat.sendMessage(w.userId, session.id!, "Please look at the attached file", "attach-test", [attachment.id, attachment.id]);
    const transcript = (await call(s.base, "GET", `/api/v1/sessions/${session.id}/transcript`, { as: w.as })).json;
    const user = transcript.items.find((e: { entry_kind: string; run_id: string }) => e.entry_kind === "user" && e.run_id === run.id);
    expect(user.message.attachments).toEqual([{ version_id: attachment.id, file_id: attachment.file_id, version: 1, name: "sample.csv", path: "/inbox/sample.csv", media_type: "text/csv", size: 8, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(user.message.content[1].text).toContain(`file_id ${attachment.file_id}, version 1 (version_id ${attachment.id}`);
    // The model sees the reference as text, without the UI-only structured field.
    const forModel = (await loadMessages(s.pool, session.id!)).find(m => m.role === "user" && JSON.stringify(m).includes(attachment.id))!;
    expect(forModel).not.toHaveProperty("attachments");
    // A newer version of the attached file doesn't change what the message referenced.
    await upload(w, "/inbox/sample.csv", "a,b\n9,9\n");
    const runGraph = (await lineage(w.as, `agent-runs/${run.id}`)).json;
    expect(edgeSet(runGraph)).toContain(`agent_run:${run.id} used file_version:${attachment.id}`);
  });
});

describe("lineage of copies and restores, with redaction (ADR-020)", () => {
  it("records copied_from and restored_from, and shows inaccessible sources as redacted references that are never expanded", async () => {
    const a = await workbench(), b = await workbench();
    const src = await upload(a, "/model.csv", "k,v\n1,1\n");
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [a.id, b.userId]);
    const copy = (await call(s.base, "POST", `/api/v1/files/${src.file_id}/copy`, { as: b.as, body: { destination_workbench_id: b.id, path: "/copied.csv" } })).json;
    const v2 = await upload(b, "/copied.csv", "k,v\n2,2\n");
    const restored = (await call(s.base, "POST", `/api/v1/files/${copy.file_id}/versions/${copy.id}/restore`, { as: b.as })).json;

    const ownerView = (await lineage(b.as, `files/${restored.id}`)).json;
    expect(edgeSet(ownerView)).toEqual([`file_version:${copy.id} copied_from file_version:${src.id}`, `file_version:${restored.id} restored_from file_version:${copy.id}`].sort());
    expect(v2.version).toBe(2);

    // A member of B only: the source in A is a redacted reference with no ID, name, path, checksum or timestamp.
    const outsider = unique("b-only");
    const me = await call(s.base, "GET", "/api/v1/me", { as: outsider });
    await s.pool.query("INSERT INTO workbench_members(workbench_id,user_id,role,added_by) VALUES($1,$2,'viewer',$2)", [b.id, me.json.id]);
    const redactedView = (await lineage(outsider, `files/${restored.id}`)).json;
    const hidden = redactedView.nodes.find((n: { node: string }) => n.node === "redacted");
    expect(hidden).toEqual({ node: "redacted", entity_type: "file_version", key: expect.stringMatching(/^rdx_[a-z2-7]{26}$/) });
    expect(JSON.stringify(redactedView)).not.toContain(src.id);
    expect(JSON.stringify(redactedView)).not.toContain("model.csv");
    expect(edgeSet(redactedView)).toContain(`file_version:${copy.id} copied_from ${hidden.key}`);
    // Stable per viewer workbench.
    expect((await lineage(outsider, `files/${copy.id}`)).json.nodes.find((n: { node: string }) => n.node === "redacted").key).toBe(hidden.key);
    // Roots the caller can't read are 404.
    expect((await lineage(outsider, `files/${src.id}`)).status).toBe(404);
    expect((await lineage(outsider, `agent-runs/${uuidv7()}`)).status).toBe(404);
  });

  it("keeps lineage edges insert-only", async () => {
    const w = await workbench();
    const src = await upload(w, "/x.csv", "x\n");
    await call(s.base, "POST", `/api/v1/files/${src.file_id}/copy`, { as: w.as, body: { destination_workbench_id: w.id, path: "/y.csv" } });
    const edge = (await s.pool.query("SELECT id FROM lineage_edges WHERE target_id=$1", [src.id])).rows[0];
    await expect(s.pool.query("UPDATE lineage_edges SET relation='used' WHERE id=$1", [edge.id])).rejects.toThrow(/insert-only/);
    await expect(s.pool.query("DELETE FROM lineage_edges WHERE id=$1", [edge.id])).rejects.toThrow(/insert-only/);
  });
});
