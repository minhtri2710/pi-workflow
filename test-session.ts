// What index.test.ts and lifecycle.test.ts drive the extension with.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { closeDurableRuntime, getDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { NAMESPACE, openWorkflowRuntime, Workflows } from "./agent.ts";
import workflow from "./index.ts";

// Workers connect every server of the agent dir's mcp.json: the tests get an empty one, not the user's.
export const AGENT_DIR = mkdtempSync(join(tmpdir(), "agent-dir-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

export const finish = (result: any) => fauxAssistantMessage([fauxToolCall("finish", { result })], { stopReason: "toolUse" });
export const NUM = "{ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }";
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(check: () => unknown | Promise<unknown>) { const end = Date.now() + 8000; while (!(await check())) { if (Date.now() > end) throw new Error("timed out"); await wait(10); } }

const SESSIONS = mkdtempSync(join(tmpdir(), "sessions-"));
process.once("exit", () => rmSync(SESSIONS, { recursive: true, force: true }));

/** `persistent`: the session has a directory, so its runtime is a SQLite file that survives a close, as after a restart. */
export async function session(branch: any[] = [], persistent = false) {
  const commands: Record<string, any> = {}, on: Record<string, Function> = {}, tools: Record<string, any> = {}, sent: any[] = [], executed: string[] = [], prompts: any[] = [];
  let pendingNamespaces: { namespace: { name: string; description: string }; ready: Promise<void> }[] = [];
  // Calling it again is what /reload does: a new instance registers its handlers over the old one's.
  const load = () => workflow({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), getPendingNamespaces: () => pendingNamespaces, sendMessage: (message: any, options: any) => sent.push({ message, options }), sendUserMessage: (content: any, options: any) => prompts.push({ content, options }) } as any);
  load();
  const faux = fauxProvider(), model = faux.getModel(), sessionId = `memory-${crypto.randomUUID()}`;
  const registry = { getAll: () => [model], find: () => model, getProvider: () => undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { cwd: process.cwd(), hasUI: false, isIdle: () => true, model: { provider: model.provider, id: model.id }, thinkingLevel: "off", modelRegistry: registry,
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => persistent ? SESSIONS : "", getLeafId: () => branch.at(-1)?.id ?? null, getEntry: (id: string) => branch.find((entry) => entry.id === id),
      getBranch: (from?: string) => from === undefined ? branch : branch.slice(0, branch.findIndex((entry) => entry.id === from) + 1) },
    executeTool: async (name: string, args: any) => { executed.push(name); return name === "boom" ? { isError: true, durationMs: 1, result: { content: [{ type: "text", text: "bad" }] } } : name === "denied" ? { isError: true, result: { content: [{ type: "text", text: "the user said no" }] } } : { isError: false, result: { content: [{ type: "text", text: `ran ${name} ${JSON.stringify(args)}` }] } }; } } as any;
  const run = (params: object, signal?: AbortSignal) => tools.run_workflow.execute("id", { description: "d", ...params }, signal, undefined, ctx);
  const readTool = async (params: object) => (await tools.workflow_read.execute("id", params, undefined, undefined, ctx)).content[0].text as string;
  const state = async () => (await (await getDurableRuntime(ctx, NAMESPACE)).harness.snapshot(Workflows, BACKGROUND_CONTEXT))!;
  const read = async () => (await (await openWorkflowRuntime(ctx)).harness.snapshot(Workflows, BACKGROUND_CONTEXT))!;
  /** What a crash leaves: no script of this process executes the runs, and the runtime is closed without the shutdown cancel path; then Pi starts the session again. */
  const restart = async () => { (globalThis as any)[Symbol.for("pi-workflow")].runs.clear(); await closeDurableRuntime(ctx, NAMESPACE); await on.session_start({}, ctx); };
  return { load, faux, ctx, on, commands, sent, prompts, executed, run, readTool, tools, state, read, restart, setPendingNamespaces: (items: typeof pendingNamespaces) => { pendingNamespaces = items; }, stop: () => on.session_shutdown({ reason: "quit" }, ctx) };
}

export const SLEEPING = () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1.5" })], { stopReason: "toolUse" });
