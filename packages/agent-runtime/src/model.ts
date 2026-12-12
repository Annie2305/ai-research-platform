/**
 * The model a run talks to: a pi-ai `Model` plus the `StreamFn` bound to its provider (pi-integration §4).
 *
 * Ticket 10 has only the development model below: the scripted provider (pi-integration §8) with a fixed script that
 * calls the run's mock tool. **Ticket 13 plugs in here:** resolve the catalogue entry referenced by the run's
 * configuration snapshot into a `Model` and a `streamSimple` bound to that one provider (never `setDefaultStreamFn`),
 * and validate it in `validateConfigSnapshot`.
 */
import { randomUUID } from "node:crypto";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
// The scripted provider lives in the package's test support; the development model is its only non-test user.
import { createScriptedStreamFn, scriptedModel, type ScriptedRequest, type ScriptedResponse } from "./testing/scripted-stream.ts";

/** Opaque to other packages: they pass it from a factory here to `runAgentTurn`. */
export interface AgentModel {
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  /** For the session's context-usage display (PR-3.7). */
  readonly contextWindow: number;
  /** Catalogue-style identifier, recorded with runs until snapshots exist (ticket 13). */
  readonly id: string;
}

/** Shared development-model limits used by API admission and the worker until ticket 13 adds snapshots. */
const developmentModelLimits = scriptedModel({ id: "scripted-dev", name: "Scripted development model", reasoning: false, input: ["text"] });
export const DEVELOPMENT_MODEL_LIMITS = Object.freeze({ contextWindow: developmentModelLimits.contextWindow, maxOutputTokens: developmentModelLimits.maxTokens });

export interface DevelopmentModelOptions {
  /** Name of the tool the script calls once per user message. */
  toolName: string;
  /**
   * When the run has a file-reading tool (`read_file`), a user message with attachments (the attachment note added by
   * chat admission, ticket 18) makes the script read the first attachment with it instead, by file_id and version, and
   * answer from what the read returned (ticket 43).
   */
  readToolName?: string;
  /**
   * With `readToolName`, a Python tool (`run_python`, ticket 27): after reading an attached CSV the script analyses it
   * with fixed code (`DEVELOPMENT_ANALYSIS_CODE`: summary.csv, plot.png, report.md), then answers from the result.
   */
  pythonToolName?: string;
  /**
   * With `readToolName`, a script tool (ticket 36) whose only required argument is one file parameter: after reading an
   * attachment the script calls it with that file's version ID (taking precedence over `pythonToolName`), then answers
   * from the result. Only the arguments come from the script; the code is the tool definition's.
   */
  scriptTool?: { name: string; fileParameter: string };
  /** Milliseconds before each streamed event, so a browser sees tokens arrive. Default 25. */
  delayMs?: number;
  /** Characters per text delta. Default 6. */
  chunkSize?: number;
}

const textOf = (message: Message | undefined): string => {
  if (!message || !("content" in message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  return content.map((c) => ("text" in c ? c.text : "")).join("");
};

/** Rough token estimate for scripted usage figures: UTF-8 bytes ÷ 3 (pi-integration §6.4). */
const estimate = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") / 3);

const ATTACHMENT_NOTE = "Attached files (pinned versions; read them with read_file using file_id and version):\n";
const ATTACHMENT_LINE = /^- (.+) — file_id (\S+), version (\d+) \(/m;
/**
 * The first attachment of a user message, from the note chat admission adds for the model (ticket 18): a text block of
 * its own after the user's text, written from `message.attachments` (which is stripped before the model sees the
 * transcript). The user's own text (the first block) is never read, so typing a lookalike note can't direct a read.
 */
export function firstAttachment(message: Message | undefined): { path: string; file_id: string; version: number } | null {
  if (message?.role !== "user" || typeof message.content === "string") return null;
  const note = message.content.slice(1).find((c) => c.type === "text" && c.text.startsWith(ATTACHMENT_NOTE));
  const m = note && "text" in note ? ATTACHMENT_LINE.exec(note.text.slice(ATTACHMENT_NOTE.length)) : null;
  return m ? { path: m[1]!, file_id: m[2]!, version: Number(m[3]) } : null;
}

/**
 * The development model's fixed analysis of an attached CSV mounted at /input/data.csv (AC-15). Text cells are copied
 * into report.md verbatim (under Notes), so a CSV carrying markup checks that the viewer sanitises it.
 */
export const DEVELOPMENT_ANALYSIS_CODE = `import pandas as pd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

df = pd.read_csv("/input/data.csv")
numeric = df.select_dtypes("number")
summary = numeric.describe().T
summary.to_csv("/output/summary.csv", index_label="column")
ax = numeric.plot(kind="line", figsize=(6, 4), title="data.csv")
ax.figure.savefig("/output/plot.png", dpi=80)
plt.close("all")
with open("/output/report.md", "w", encoding="utf-8") as f:
    f.write("# Analysis of data.csv\\n\\n")
    f.write(f"{len(df)} rows, {len(df.columns)} columns.\\n\\n")
    for name, row in summary.iterrows():
        f.write(f"- **{name}**: mean {row['mean']:.3f}, min {row['min']:.3f}, max {row['max']:.3f}\\n")
    notes = df.select_dtypes(exclude="number")
    if len(notes.columns):
        f.write("\\n## Notes\\n\\n")
        for value in notes.stack().astype(str).unique():
            f.write(f"- {value}\\n")
print("analysed", len(df), "rows")
`;

/** What a read returned, for the reply: the file's text, or the error the tool reported. */
function readOutcome(result: Message): { ok: boolean; text: string } {
  const raw = textOf(result);
  const isError = "isError" in result && !!result.isError;
  try {
    const parsed = JSON.parse(raw) as { content?: unknown; message?: unknown; code?: unknown };
    if (isError) return { ok: false, text: `${String(parsed.code ?? "error")}: ${String(parsed.message ?? raw)}` };
    return { ok: true, text: typeof parsed.content === "string" ? parsed.content : raw };
  } catch {
    return { ok: !isError, text: raw };
  }
}

/**
 * The development model (local and CI only). For each user message it says one sentence, calls `toolName` with the
 * message as `query` (or reads its first attachment with `readToolName`), then answers using the tool result and the
 * conversation so far, so a resumed session visibly continues from its history.
 */
export function createDevelopmentModel(options: DevelopmentModelOptions): AgentModel {
  const model = scriptedModel({ id: "scripted-dev", name: "Scripted development model", reasoning: false, input: ["text"] });
  const respond = ({ context }: ScriptedRequest): ScriptedResponse => {
    const messages = context.messages;
    const last = messages[messages.length - 1];
    const users = messages.filter((m) => m.role === "user");
    const input = estimate(messages);
    if (last?.role === "toolResult" && ((options.pythonToolName && last.toolName === options.pythonToolName) || (options.scriptTool && last.toolName === options.scriptTool.name))) {
      let text: string;
      try {
        const r = JSON.parse(textOf(last)) as { status?: string; outputs?: { path: string }[]; code?: string; message?: string };
        text = r.status ? `The analysis ${r.status}. Outputs: ${(r.outputs ?? []).map((o) => o.path).join(", ") || "none"}.` : `The analysis couldn't run (${r.code ?? "error"}: ${r.message ?? ""}).`;
      } catch {
        text = `The analysis returned: ${textOf(last).slice(0, 200)}`;
      }
      return { content: [{ type: "text", text }], usage: { input, output: estimate(text) } };
    }
    if (last?.role === "toolResult" && options.readToolName && last.toolName === options.readToolName) {
      const read = readOutcome(last);
      if (read.ok && options.scriptTool && !("isError" in last && last.isError)) {
        let file: { version_id?: string } = {};
        try { file = JSON.parse(textOf(last)) as typeof file; } catch { /* not a read result */ }
        if (file.version_id) {
          const intro = `I read the file. Let me run ${options.scriptTool.name} on it.`;
          return {
            content: [
              { type: "text", text: intro },
              { type: "toolCall", id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`, name: options.scriptTool.name, arguments: { [options.scriptTool.fileParameter]: file.version_id } },
            ],
            usage: { input, output: estimate(intro) },
          };
        }
      }
      if (read.ok && options.pythonToolName && !("isError" in last && last.isError)) {
        let csv: { version_id?: string; media_type?: string } = {};
        try { csv = JSON.parse(textOf(last)) as typeof csv; } catch { /* not a read result */ }
        if (csv.media_type === "text/csv" && csv.version_id) {
          const intro = "I read the CSV. Let me analyse it with Python.";
          return {
            content: [
              { type: "text", text: intro },
              { type: "toolCall", id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`, name: options.pythonToolName, arguments: { code: DEVELOPMENT_ANALYSIS_CODE, inputs: [{ version_id: csv.version_id, as: "data.csv" }] } },
            ],
            usage: { input, output: estimate(intro) },
          };
        }
      }
      const text = read.ok
        ? `I read the attached file. It begins: "${read.text.slice(0, 160)}"`
        : `I couldn't read the attached file (${read.text.slice(0, 200)}), so I haven't used its content. Attach a file you can access and ask again.`;
      return { content: [{ type: "text", text }], usage: { input, output: estimate(text) } };
    }
    if (last?.role === "toolResult") {
      const question = textOf(users[users.length - 1]);
      const first = textOf(users[0]);
      const history =
        users.length > 1
          ? `This is message ${users.length} in this chat; your first message was "${first.slice(0, 80)}".`
          : "This is the first message in this chat.";
      const text = `The mock tool answered: ${textOf(last)} You asked: "${question.slice(0, 120)}". ${history}`;
      return { content: [{ type: "text", text }], usage: { input, output: estimate(text) } };
    }
    const attachment = options.readToolName ? firstAttachment(last) : null;
    if (attachment) {
      const intro = `Let me read ${attachment.path} (version ${attachment.version}).`;
      return {
        content: [
          { type: "text", text: intro },
          { type: "toolCall", id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`, name: options.readToolName!, arguments: { file_id: attachment.file_id, version: attachment.version } },
        ],
        usage: { input, output: estimate(intro) },
      };
    }
    const query = textOf(last).trim().replace(/\s+/g, " ").slice(0, 200) || "(empty)";
    const intro = "Let me look that up with the mock tool.";
    return {
      content: [
        { type: "text", text: intro },
        { type: "toolCall", id: `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`, name: options.toolName, arguments: { query } },
      ],
      usage: { input, output: estimate(intro) + estimate(query) },
    };
  };
  const streamFn = createScriptedStreamFn(respond, {
    delayMs: options.delayMs ?? 25,
    chunkSize: options.chunkSize ?? 6,
  });
  return { model, streamFn, contextWindow: model.contextWindow, id: `${model.provider}/${model.id}` };
}

/** Wraps any pi-ai model and stream function (tests: a custom scripted provider). */
export function agentModel(model: Model<Api>, streamFn: StreamFn): AgentModel {
  return { model, streamFn, contextWindow: model.contextWindow, id: `${model.provider}/${model.id}` };
}
