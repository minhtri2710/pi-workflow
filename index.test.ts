import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { getDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { NAMESPACE, openWorkflowRuntime, Workflows } from "./agent.ts";
import workflow, { widgetLines } from "./index.ts";

// Workers connect every server of the agent dir's mcp.json: the tests get an empty one, not the user's.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "agent-dir-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const finish = (result: any) => fauxAssistantMessage([fauxToolCall("finish", { result })], { stopReason: "toolUse" });
const NUM = "{ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => unknown | Promise<unknown>) { const end = Date.now() + 8000; while (!(await check())) { if (Date.now() > end) throw new Error("timed out"); await wait(10); } }

async function session(branch: any[] = []) {
  const commands: Record<string, any> = {}, on: Record<string, Function> = {}, tools: Record<string, any> = {}, sent: any[] = [], executed: string[] = [];
  workflow({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, on: (name: string, fn: Function) => { on[name] = fn; }, getSettings: () => ({}), sendMessage: (message: any, options: any) => sent.push({ message, options }) } as any);
  const faux = fauxProvider(), model = faux.getModel(), sessionId = `memory-${crypto.randomUUID()}`;
  const registry = { getAll: () => [model], find: () => model, getProvider: () => undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { cwd: process.cwd(), hasUI: false, model: { provider: model.provider, id: model.id }, thinkingLevel: "off", modelRegistry: registry,
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "", getBranch: () => branch },
    executeTool: async (name: string, args: any) => { executed.push(name); return name === "boom" ? { isError: true, result: { content: [{ type: "text", text: "bad" }] } } : { isError: false, result: { content: [{ type: "text", text: `ran ${name} ${JSON.stringify(args)}` }] } }; } } as any;
  const run = (params: object, signal?: AbortSignal) => tools.run_workflow.execute("id", { description: "d", ...params }, signal, undefined, ctx);
  const state = async () => (await (await getDurableRuntime(ctx, NAMESPACE)).harness.snapshot(Workflows, BACKGROUND_CONTEXT))!;
  return { faux, ctx, on, commands, sent, executed, run, state, stop: () => on.session_shutdown({ reason: "quit" }, ctx) };
}

test("a parallel of two agents returns each schema-valid result in order, and the script's value", async () => {
  const { faux, run, state, stop } = await session();
  const answer = (context: any) => finish({ n: JSON.stringify(context.messages).includes("PROMPT-B") ? 2 : 1 });
  faux.setResponses([answer, answer] as any);
  const result = await run({ script: `phase("fan"); log("a", {b: 1}); const out = await parallel(["PROMPT-A", "PROMPT-B"], (p) => agent(p, { schema: ${NUM} })); return { sum: out.reduce((s, r) => s + r.n, 0), out: out.map((r) => r.n) };` });
  assert.match(result.content[0].text, /done/);
  assert.match(result.content[0].text, /"sum": 3/);
  assert.equal(result.details.status, "done");
  const stored = (await state()).runs[0]!;
  assert.deepEqual(stored.phases, ["fan"]);
  assert.deepEqual(stored.logs, ['a {"b":1}']);
  assert.deepEqual(stored.agents.map((agent) => [agent.status, agent.phase]), [["done", "fan"], ["done", "fan"]]);
  await stop();
});

test("a branch that never calls finish fails the run and aborts the other agent", async () => {
  const { faux, run, state, stop } = await session();
  faux.setResponses([(context: any) => JSON.stringify(context.messages).includes("bad") ? fauxAssistantMessage("text only") : fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], { stopReason: "toolUse" }), fauxAssistantMessage("text only again")] as any);
  const result = await run({ script: `return await parallel(["slow", "bad"], (p) => agent(p, { schema: ${NUM} }));` });
  assert.equal(result.details.status, "failed");
  assert.match(result.details.error, /ended without calling finish/);
  const agents = (await state()).runs[0]!.agents;
  assert.equal(agents.length, 2);
  assert.ok(agents.every((agent) => agent.status === "failed"), JSON.stringify(agents));
  await stop();
});

test("pipeline runs its items one after another, in order", async () => {
  const { faux, run, stop } = await session();
  const seen: string[] = [];
  faux.setResponses(["A", "B", "C"].map((_, i) => (context: any) => { seen.push(["PROMPT-A", "PROMPT-B", "PROMPT-C"].filter((token) => JSON.stringify(context.messages).includes(token)).join()); return finish({ n: i }); }) as any);
  const result = await run({ script: `const out = await pipeline(["PROMPT-A", "PROMPT-B", "PROMPT-C"], (p) => agent(p, { schema: ${NUM} })); return out.map((r) => r.n);` });
  assert.match(result.content[0].text, /\[\s*0,\s*1,\s*2\s*\]/);
  assert.deepEqual(seen, ["PROMPT-A", "PROMPT-B", "PROMPT-C"].map((_, i, all) => all.slice(0, 0).concat(all[i]!).join()), "each agent is a new conversation that sees only its own prompt");
  await stop();
});

test("calling an agent again runs a turn in the same conversation", async () => {
  const { faux, run, state, stop } = await session();
  faux.setResponses([finish({ n: 1 }), (context: any) => { assert.match(JSON.stringify(context.messages), /one/); return finish({ n: 2 }); }] as any);
  const result = await run({ script: `const a = agent("one", { schema: ${NUM} }); const x = await a; const y = await a("two"); return [x.n, y.n];` });
  assert.equal(result.details.status, "done");
  assert.equal((await state()).runs[0]!.agents.length, 1);
  await stop();
});

test("call_tool runs a main-session tool, throws on an error result, and refuses run_workflow", async () => {
  const { run, executed, stop } = await session();
  const result = await run({ script: `const ok = await call_tool("read", { path: "x" }); let a, b; try { await call_tool("boom", {}); } catch (e) { a = e.message; } try { await call_tool("run_workflow", {}); } catch (e) { b = e.message; } return { ok, a, b };` });
  assert.match(result.content[0].text, /ran read/);
  assert.match(result.content[0].text, /Tool boom failed: bad/);
  assert.match(result.content[0].text, /run_workflow cannot be called from a workflow/);
  assert.deepEqual(executed, ["read", "boom"]);
  await stop();
});

test("trajectory sees the entries from before the run, filtered", async () => {
  const branch: any[] = [{ type: "message", message: { role: "user", content: "hello there" } }, { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } }];
  const { ctx, run, stop } = await session(branch);
  // The session grows while the script runs, as the model's own turn does: the script still sees the branch as the run started.
  ctx.executeTool = async () => { branch.push({ type: "message", message: { role: "user", content: "later" } }); return { isError: false, result: { content: [{ type: "text", text: "ok" }] } }; };
  const lengths = `const before = await trajectory(); await call_tool("grow"); const after = await trajectory(); return [before.length, after.length, (await trajectory({ tools: ["read"] })).length, (await trajectory({ types: ["user"], last: 1 })).length, after[0].text];`;
  const result = await run({ script: lengths });
  assert.match(result.content[0].text.replace(/\s+/g, ""), /\[2,2,1,1,"hellothere"\]/);
  const next = await run({ script: "return (await trajectory()).length;" });
  assert.match(next.content[0].text, /3/, "a later run sees the entry added meanwhile");
  await stop();
});

test("an async run delivers exactly one follow-up, and reports that agent output is untrusted", async () => {
  const { faux, run, on, ctx, sent, state, stop } = await session();
  faux.setResponses([finish({ n: 7 })]);
  const started = await run({ async: true, script: `return await agent("p", { schema: ${NUM} });` });
  assert.equal(started.details.async, true);
  await until(() => sent.length === 1);
  await on.agent_settled({}, ctx);
  await wait(100);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].options.deliverAs, "followUp");
  assert.match(sent[0].message.content, /untrusted data/);
  assert.equal((await state()).runs[0]!.notified, true);
  await stop();
});

test("a run still running when the runtime reopens is failed as interrupted, and its agent is failed", async () => {
  const { faux, run, ctx, on, state, stop } = await session();
  // What a restart leaves: a stored run that says running, with no script executing it.
  const runtime = await openWorkflowRuntime(ctx);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Workflows)).runs.push({ id: "old", description: "d", cwd: "/", status: "running", phases: [], logs: [], agents: [{ id: "a1", conversationId: 999, label: "l", schema: {}, status: "running" }] }); }, BACKGROUND_CONTEXT);
  await on.session_start({}, ctx);
  await until(async () => (await state()).runs[0]?.status === "failed");
  const stored = (await state()).runs[0]!;
  assert.equal(stored.error, "interrupted by restart");
  assert.equal(stored.agents[0]!.status, "failed");
  faux.setResponses([finish({ n: 1 })]);
  assert.equal((await run({ script: "return 1;" })).details.status, "done", "a new run is not swept");
  await stop();
});

test("the guards host is told the workflow harness when the runtime opens, and that it closed on shutdown", async () => {
  const calls: any[] = [];
  (globalThis as any)[Symbol.for("pi-guards.host")] = { version: 1, extensions: () => [], opened: (...args: any[]) => calls.push(["opened", ...args]), closed: (...args: any[]) => calls.push(["closed", ...args]) };
  try {
    const { faux, run, stop } = await session();
    faux.setResponses([finish({ n: 1 })]);
    await run({ script: `return await agent("p", { schema: ${NUM} });` });
    assert.equal(calls[0][0], "opened");
    assert.equal(calls[0][1], "workflow");
    assert.ok(calls[0][2]?.commit, "the harness");
    await stop();
    assert.deepEqual(calls.at(-1), ["closed", "workflow"]);
  } finally { delete (globalThis as any)[Symbol.for("pi-guards.host")]; }
});

test("the widget lists phases with their agents, at most seven lines, then how many more", () => {
  const agent = (id: string, status: string, phase?: string) => ({ id, conversationId: 1, label: `task ${id}`, schema: {}, status, ...(phase ? { phase } : {}) });
  const run: any = { id: "r", description: "d", status: "running", phases: ["scan", "fix"], logs: [], agents: [agent("a", "done", "scan"), agent("b", "running", "fix"), agent("c", "failed", "fix")] };
  assert.deepEqual(widgetLines([run, { ...run, id: "old", status: "done" }]), ["● r d", "  scan", "    ✓ task a", "  fix", "    ● task b", "    ✗ task c"]);
  const many = { ...run, agents: Array.from({ length: 9 }, (_, i) => agent(String(i), "running", "fix")) };
  const lines = widgetLines([many]);
  assert.equal(lines.length, 7);
  assert.match(lines.at(-1)!, /^⋮ \d+ more$/);
});

test("the status bar and widget follow the runs doc, and clear when no run is left", async () => {
  const { faux, ctx, run, stop } = await session();
  const set: any[] = [];
  ctx.hasUI = true;
  ctx.ui = { setStatus: (key: string, text?: string) => set.push(["status", text]), setWidget: (key: string, content?: unknown) => set.push(["widget", content === undefined ? undefined : "shown"]) };
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3" })], { stopReason: "toolUse" }), finish({ n: 1 })]);
  await run({ script: `phase("p"); return await agent("slow", { schema: ${NUM} });` });
  await until(() => set.some(([kind, value]) => kind === "status" && value === "workflow 1 running · /workflow"));
  await until(() => set.at(-1)?.[1] === undefined);
  assert.ok(set.some(([kind, value]) => kind === "widget" && value === "shown"));
  await stop();
});

test("/workflow cancel aborts the script and its agents, and /workflow status lists the runs", async () => {
  const { faux, ctx, commands, run, state, stop } = await session();
  const notes: string[] = [];
  ctx.ui = { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} };
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], { stopReason: "toolUse" })]);
  const pending = run({ async: true, script: `return await agent("p", { schema: ${NUM} });` });
  await until(async () => (await state())?.runs[0]?.agents.length);
  await commands.workflow.handler("status", ctx);
  assert.match(notes[0]!, /running/);
  await commands.workflow.handler("cancel", ctx);
  assert.match(notes[1]!, /Cancelling workflow/);
  await pending;
  await until(async () => (await state())?.runs[0]?.status === "cancelled");
  assert.equal((await state()).runs[0]!.agents[0]!.status, "failed");
  await commands.workflow.handler("cancel nope", ctx);
  assert.match(notes[2]!, /No running workflow nope/);
  await stop();
});
