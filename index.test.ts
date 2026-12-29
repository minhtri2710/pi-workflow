import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { MAX_ENTRY_BYTES } from "./agent.ts";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { closeDurableRuntime, getDurableRuntime, isOpen } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { databasePath } from "@minhtri2710/pi-durable-shared/session-store";
import { NAMESPACE, openWorkflowRuntime, Workflows } from "./agent.ts";
import workflow, { APPROVAL_CHOICES, approvalOf, docOf, paneSource, runWorkflowPrompt, widgetLines, workflowsDir } from "./index.ts";

// Workers connect every server of the agent dir's mcp.json: the tests get an empty one, not the user's.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "agent-dir-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const finish = (result: any) => fauxAssistantMessage([fauxToolCall("finish", { result })], { stopReason: "toolUse" });
const NUM = "{ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => unknown | Promise<unknown>) { const end = Date.now() + 8000; while (!(await check())) { if (Date.now() > end) throw new Error("timed out"); await wait(10); } }

const SESSIONS = mkdtempSync(join(tmpdir(), "sessions-"));
process.once("exit", () => rmSync(SESSIONS, { recursive: true, force: true }));

/** `persistent`: the session has a directory, so its runtime is a SQLite file that survives a close, as after a restart. */
async function session(branch: any[] = [], persistent = false) {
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

test("a parallel branch that fails becomes null, keeps its sibling's result, and is logged", async () => {
  const { faux, run, state, stop } = await session();
  faux.setResponses([(context: any) => JSON.stringify(context.messages).includes("bad") ? fauxAssistantMessage("text only") : finish({ n: 1 }), fauxAssistantMessage("text only again"), fauxAssistantMessage("still text only")] as any);
  const result = await run({ script: `return await parallel(["good", "bad"], (p) => agent(p, { schema: ${NUM} }));` });
  assert.equal(result.details.status, "done");
  assert.match(result.content[0].text.replace(/\s+/g, ""), /\[\{"n":1\},null\]/);
  const stored = (await state()).runs[0]!;
  assert.deepEqual(stored.logs, ["parallel item 1 failed: Agent a2 ended without calling finish"]);
  assert.deepEqual(stored.agents.map((agent) => agent.status).sort(), ["done", "failed"]);
  await stop();
});

test("parallel and pipeline do not swallow programmer or config errors as null, while logging structured error details", async () => {
  const { run, state, stop } = await session();
  const typeErr = await run({ script: `return await parallel(["a", "b"], (item) => item.missing.prop);` });
  assert.equal(typeErr.details.status, "failed");
  assert.match(typeErr.content[0].text, /TypeError/);
  assert.ok((await state()).runs[0]!.logs.some((line) => /parallel item \d+ failed: TypeError:/.test(line)));

  const cfgErr = await run({ script: `return await parallel(["a"], (p) => agent(p, { schema: "bad" }));` });
  assert.equal(cfgErr.details.status, "failed");
  assert.match(cfgErr.content[0].text, /schema must be a JSON Schema object/);

  const pipeErr = await run({ script: `return await pipeline(["a"], () => { throw new TypeError("bad pipe"); });` });
  assert.equal(pipeErr.details.status, "failed");
  assert.match(pipeErr.content[0].text, /bad pipe/);
  assert.ok((await state()).runs[2]!.logs.some((line) => /pipeline item 0 stage 0 failed: TypeError: bad pipe/.test(line)));

  const objErr = await run({ script: `return await parallel(["a"], () => { throw { code: "E_ITEM", message: "item boom" }; });` });
  assert.equal(objErr.details.status, "done");
  assert.match(objErr.content[0].text.replace(/\s+/g, ""), /\[null\]/);
  assert.ok((await state()).runs[3]!.logs.includes("parallel item 0 failed: item boom"));

  const modelErr = await run({ script: `return await parallel(["a"], () => { throw new Error("Model is unknown or unauthenticated: p/missing"); });` });
  assert.equal(modelErr.details.status, "failed");
  assert.match(modelErr.content[0].text, /Model is unknown or unauthenticated: p\/missing/);

  const serverErr = await run({ script: `return await parallel(["a"], (p) => agent(p, { schema: ${NUM}, tools: ["mcp__absent__*"] }));` });
  assert.equal(serverErr.details.status, "failed");
  assert.match(serverErr.content[0].text, /MCP server "absent" has no connected tools/);

  const levelsErr = await run({ script: `return await parallel(["a"], () => { throw new Error("levels in /tmp/pi-utils.json must be an object"); });` });
  assert.equal(levelsErr.details.status, "failed");
  assert.match(levelsErr.content[0].text, /levels in \/tmp\/pi-utils\.json must be an object/);

  const subLevelErr = await run({ script: `return await pipeline(["a"], () => { throw new Error("levels.hard in /tmp/pi-utils.json must be an array"); });` });
  assert.equal(subLevelErr.details.status, "failed");
  assert.match(subLevelErr.content[0].text, /levels\.hard in \/tmp\/pi-utils\.json must be an array/);
  await stop();
});

test("a prompt that is no string fails the run, also in parallel, and starts no agent", async () => {
  const { run, state, stop } = await session();
  const result = await run({ script: `return await parallel([1], (p) => agent(p, { schema: ${NUM}, role: "r" }));` });
  assert.equal(result.details.status, "failed");
  assert.match(result.details.error, /agent: prompt must be a string/);
  assert.deepEqual((await state()).runs[0]!.agents, []);
  await stop();
});

test("a run whose agents all failed names the cause, though the script handled it", async () => {
  const { faux, run, state, stop } = await session();
  const refused = fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid api key" });
  faux.setResponses([refused, refused] as any);
  const result = await run({ script: `return await parallel(["a", "b"], (p) => agent(p, { schema: ${NUM} }));` });
  assert.match(result.content[0].text, /done: every agent's last turn failed: .*401 invalid api key/);
  assert.match((await state()).runs[0]!.error!, /401 invalid api key/);
  assert.match(result.details.error, /401 invalid api key/);
  faux.setResponses([refused, finish({ n: 1 })] as any);
  const partly = await run({ script: `return await parallel(["a", "b"], (p) => agent(p, { schema: ${NUM} }));` });
  assert.equal(partly.details.error, undefined, "one agent succeeded");
  await stop();
});

test("a long provider error is cut to one line where it is made, so the other agents' results show", async () => {
  const { faux, run, state, stop } = await session();
  const page = "401 invalid api key\n<html>\n" + "Workflow x done\n".repeat(4000);
  const answer = (context: any) => JSON.stringify(context.messages).includes("bad") ? fauxAssistantMessage("", { stopReason: "error", errorMessage: page }) : finish({ n: 77 });
  faux.setResponses([answer, answer] as any);
  const result = await run({ script: `return await parallel(["good", "bad"], (p) => agent(p, { schema: ${NUM} }));` });
  const text = result.content[0].text;
  assert.match(text.replace(/\s+/g, ""), /\[\{"n":77\},null\]/);
  assert.doesNotMatch(text, /Output truncated|^(<html>|Workflow x done)/m);
  const stored = (await state()).runs[0]!;
  const failed = stored.agents.find((agent) => agent.status === "failed")!;
  assert.match(failed.error!, /model_error: 401 invalid api key <html>/);
  for (const line of [failed.error!, ...stored.logs]) assert.ok(line.length < 700 && !line.includes("\n"), line.slice(0, 200));
  await stop();
});

test("a run whose only agent failed on a follow-up does not claim it never succeeded", async () => {
  const { faux, run, stop } = await session();
  faux.setResponses([finish({ n: 1 }), fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid api key" })] as any);
  const result = await run({ script: `const a = agent("p", { schema: ${NUM} }); const first = await a; try { await a("more"); } catch {} return first;` });
  assert.match(result.details.error, /^every agent's last turn failed: .*401 invalid api key/);
  await stop();
});

test("a key the provider echoes in its error is neither shown nor stored", async () => {
  const { faux, ctx, run, state, stop, readTool } = await session();
  const key = "live-0123456789abcdef", bearer = "tok-abcdefghijklmnop";
  ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: key, headers: { Authorization: `Bearer ${bearer}`, "x-title": "workflow tests" } });
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: `401 Incorrect API key provided: ${key} (sent ${bearer}) by workflow tests; ${key}` })]);
  const result = await run({ script: `return await parallel(["a"], (p) => agent(p, { schema: ${NUM} }));` });
  const stored = JSON.stringify((await state()).runs);
  for (const text of [result.content[0].text, stored, await readTool({ view: "run", id: result.details.runId })]) {
    assert.doesNotMatch(text, /0123456789|abcdefghij/);
    assert.match(text, /401 Incorrect API key provided: <redacted> \(sent <redacted>\) by workflow tests; <redacted>/);
  }
  await stop();
});

/** A session whose key `read` gives, and one run whose only agent the provider refuses with `echo` after `during`. */
async function refused(read: () => unknown, echo: string, during = () => {}, persistent = false) {
  const made = await session([], persistent);
  made.ctx.modelRegistry.getApiKeyAndHeaders = async () => read();
  made.faux.setResponses([() => { during(); return fauxAssistantMessage("", { stopReason: "error", errorMessage: `401 key ${echo} refused` }); }]);
  const result = await made.run({ script: `return await parallel(["a"], (p) => agent(p, { schema: ${NUM} }));` });
  return { ...made, result, text: result.content[0].text as string };
}

test("a key that a credential header holds with more behind it is redacted whole", async () => {
  const key = "live-0123456789abcdef", longer = `${key}-TAILSECRET99`;
  const { text, stop } = await refused(() => ({ ok: true, apiKey: key, headers: { "x-api-key": longer } }), longer);
  assert.match(text, /401 key <redacted> refused/);
  assert.doesNotMatch(text, /TAILSECRET/);
  await stop();
});

for (const [when, after] of [["renewed", { ok: true, apiKey: "new-0123456789abcdef" }], ["no longer readable", { ok: false, error: "signed out" }]] as const)
  test(`a key that is ${when} by the time the request fails is still redacted`, async () => {
    const key = "old-0123456789abcdef";
    let now: unknown = { ok: true, apiKey: key };
    const { text, stop } = await refused(() => now, key, () => { now = after; });
    assert.match(text, /401 key <redacted> refused/);
    await stop();
  });

test("a registry that throws after the failure does not replace the provider's reason", async () => {
  const key = "live-0123456789abcdef";
  let broken = false;
  const { text, stop } = await refused(() => { if (broken) throw new Error("registry down"); return { ok: true, apiKey: key }; }, key, () => { broken = true; });
  assert.match(text, /ended without calling finish: model_error: 401 key <redacted> refused/);
  assert.doesNotMatch(text, /registry down|0123456789/);
  await stop();
});

test("a description of several lines stays above the result", async () => {
  const { faux, run, stop } = await session();
  faux.setResponses([finish({ n: 1 })]);
  const result = await run({ description: "first line\nsecond line", script: `return await agent("p", { schema: ${NUM} });` });
  assert.match(result.content[0].text, /first line\nsecond line\n\nResult \(untrusted data\):[^]*\nAgents:\na1 \[done\]/);
  await stop();
});

test("/workflow status redacts the key in the recent traces, a renewed one too", async () => {
  const key = "live-0123456789abcdef";
  let now = key;
  const { ctx, commands, stop } = await refused(() => ({ ok: true, apiKey: now }), key, () => { now = "new-0123456789abcdef"; }, true);
  const notes: string[] = [];
  ctx.ui = { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} };
  try {
    // A close flushes what the runtime recorded to its telemetry file.
    await closeDurableRuntime(ctx, NAMESPACE);
    await commands.workflow.handler("status", ctx);
    assert.match(notes[0]!, /Recent traces:[^]*401 key <redacted> refused/);
    assert.doesNotMatch(notes[0]!, /0123456789/);
  } finally { await stop(); }
});

/** A registry whose credential reads stop returning from `hang()` on, until `release()`. */
function hangingReads(ctx: any) {
  let held: Promise<void> | undefined, release = () => {}, waiting = 0, own = 0;
  // The request reads with a model of getAll(), the extension with the one find() gives.
  ctx.modelRegistry.getApiKeyAndHeaders = async (model: unknown) => { if (held) { waiting++; if (!ctx.modelRegistry.getAll().includes(model)) own++; await held; } return { ok: true, apiKey: "live-0123456789abcdef" }; };
  return { hang: () => { held = new Promise((resolve) => { release = resolve; }); }, waiting: () => waiting, ownWaiting: () => own, release: () => release() };
}
const within = (promise: Promise<unknown>) => Promise.race([promise.then(() => "ended", () => "ended"), wait(3000).then(() => "held")]);

for (const at of ["before the request", "after the failure"])
  for (const how of ["an abort", "a cancel", "a shutdown"])
    test(`${how} ends a run whose credential read ${at} does not return`, async () => {
      const made = await session(), reads = hangingReads(made.ctx), controller = new AbortController();
      made.faux.setResponses([() => { reads.hang(); return fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 key live-0123456789abcdef refused" }); }]);
      if (at === "before the request") reads.hang();
      const running = made.run({ script: `return await agent("p", { schema: ${NUM} });` }, controller.signal);
      try {
        await until(() => reads.waiting());
        const stopped = how === "a shutdown" ? made.stop() : undefined;
        if (how === "an abort") controller.abort();
        if (how === "a cancel") await made.commands.workflow.handler("cancel", { ...made.ctx, ui: { notify() {} } });
        assert.equal(await within(Promise.all([running.catch(() => {}), stopped])), "ended");
        if (!stopped) assert.doesNotMatch(JSON.stringify((await made.state()).runs), /0123456789/);
      } finally {
        reads.release();
        await running.catch(() => {});
        await made.stop();
      }
    });

test("a cancel ends a reattached agent whose credential read does not return, and aborts its conversation", async () => {
  const { faux, ctx, commands, run, read, restart, stop } = await session([], true);
  const reads = hangingReads(ctx), [model] = ctx.modelRegistry.getAll();
  ctx.modelRegistry.find = () => ({ ...model });
  faux.setResponses([SLEEPING, finish({ n: 7 })] as any);
  await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
  await until(() => faux.state.callCount === 1);
  reads.hang();
  const restarted = restart();
  try {
    await until(() => reads.ownWaiting());
    await commands.workflow.handler("cancel", { ...ctx, ui: { notify() {} } });
    await until(async () => (await read()).runs[0]!.status === "cancelled");
    reads.release();
    await wait(2000);
    assert.equal(faux.getPendingResponseCount(), 1, "the agent's conversation asked its model nothing more");
  } finally {
    reads.release();
    await restarted;
    await stop();
  }
});

test("an agent of one turn reads the credentials once beside the request's own read", async () => {
  const { faux, ctx, run, stop } = await session();
  let reads = 0;
  ctx.modelRegistry.getApiKeyAndHeaders = async () => { reads++; return { ok: true, apiKey: "k" }; };
  faux.setResponses([finish({ n: 1 })]);
  await run({ script: `return await agent("p", { schema: ${NUM} });` });
  assert.equal(reads, 2);
  await stop();
});

test("/workflow status leaves the traces out when a run's credentials were never read", async () => {
  const made = await session([], true);
  // Its own model ID: what was read of the others stays known to the process.
  made.faux.getModel().id = made.ctx.model.id = "never-read";
  made.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: "signed out" });
  const notes: string[] = [];
  try {
    await made.run({ script: `return await parallel(["a"], (p) => agent(p, { schema: ${NUM} }));` });
    await closeDurableRuntime(made.ctx, NAMESPACE);
    await made.commands.workflow.handler("status", { ...made.ctx, ui: { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} } });
    assert.match(notes[0]!, /Recent traces:\nleft out, as the credentials of faux\/never-read could not be read to redact them$/);
  } finally { await made.stop(); }
});

test("a reattached agent reads the credentials before it waits", async () => {
  const { faux, ctx, run, read, restart, stop } = await session([], true);
  let now: unknown = { ok: true, apiKey: "before-0123456789abcdef" }, restarted = false, readBack = () => {};
  const reattachedRead = new Promise<void>((resolve) => { readBack = resolve; }), [model] = ctx.modelRegistry.getAll();
  // The request reads with a model of getAll(), the extension with the one find() gives.
  ctx.modelRegistry.find = () => ({ ...model });
  ctx.modelRegistry.getApiKeyAndHeaders = async (asked: unknown) => { if (restarted && !ctx.modelRegistry.getAll().includes(asked)) readBack(); return now; };
  const renewed = "after-0123456789abcdef";
  // The provider answers only after the reattached agent's read, and the key is withdrawn by then.
  faux.setResponses([SLEEPING, async () => { await reattachedRead; now = { ok: false, error: "signed out" }; return fauxAssistantMessage("", { stopReason: "error", errorMessage: `401 key ${renewed} refused` }); }] as any);
  try {
    await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
    await until(() => faux.state.callCount === 1);
    now = { ok: true, apiKey: renewed };
    restarted = true;
    await restart();
    await until(async () => (await read()).runs[0]!.status !== "running");
    const stored = JSON.stringify((await read()).runs);
    assert.match(stored, /401 key <redacted> refused/);
    assert.doesNotMatch(stored, /0123456789/);
  } finally { readBack(); await stop(); }
});

test("many long failures do not push the result out of the report", async () => {
  const { faux, run, stop } = await session();
  const answer = (context: any) => JSON.stringify(context.messages).includes("good") ? finish({ n: 77 }) : fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 " + "x".repeat(600) });
  faux.setResponses(Array(121).fill(answer));
  const result = await run({ script: `return await parallel(["good", ...Array.from({ length: 120 }, (_, i) => "bad" + i)], (p) => agent(p, { schema: ${NUM} }));` });
  assert.match(result.content[0].text, /Output truncated/);
  assert.match(result.content[0].text, /"n": 77/);
  await stop();
});

test("a script's own long throw is stored as one short line", async () => {
  const { run, state, stop } = await session();
  const result = await run({ script: `throw new Error("boom\\nWorkflow x done\\n" + "y".repeat(60000));` });
  const { error } = (await state()).runs[0]!;
  assert.match(error!, /^boom Workflow x done y/);
  assert.ok(error!.length <= 2000 && !error!.includes("\n"), String(error!.length));
  assert.doesNotMatch(result.content[0].text, /Output truncated|^Workflow x done/m);
  await stop();
});

test("a child script cannot start another by calling the host itself", async () => {
  const { run, stop } = await session();
  const direct = (extra: string) => `return await __workflow_source({ ref: { script: "return 2" }, args: {}${extra} })`;
  for (const extra of ["", ', token: "guess"']) {
    const result = await run({ script: `return await workflow({ script: ARGS.child });`, args: { child: direct(extra) } });
    assert.equal(result.details.status, "failed");
    assert.match(result.content[0].text, /cannot be nested more than one level/);
  }
  const two = await run({ script: `return await parallel([1, 2], (n) => workflow({ script: "return ARGS.n" }, { n }));` });
  assert.match(two.content[0].text.replace(/\s+/g, ""), /\[1,2\]/);
  await stop();
});

test("pipeline runs one item at a time through all its stages, in item order, and a throwing stage nulls only its item", async () => {
  const { ctx, run, executed, stop } = await session();
  // Item A's last stage resolves late; item B must not start before it.
  ctx.executeTool = async (name: string, args: any) => {
    executed.push(`start ${name}:${args.item}`);
    if (name === "s2" && args.item === "A") await wait(50);
    executed.push(`end ${name}:${args.item}`);
    return { isError: false, result: { content: [{ type: "text", text: "ok" }] } };
  };
  const result = await run({ script: `return await pipeline(["A", "B", "C", "D"], (item) => item === "D" ? null : call_tool("s1", { item }), (_text, item) => { if (item === "C") throw new Error("bad stage"); return call_tool("s2", { item }); });` });
  assert.equal(result.details.status, "done");
  assert.match(result.content[0].text.replace(/\s+/g, ""), /\["ok","ok",null,null\]/);
  assert.deepEqual(executed, ["start s1:A", "end s1:A", "start s2:A", "end s2:A", "start s1:B", "end s1:B", "start s2:B", "end s2:B", "start s1:C", "end s1:C"]);
  assert.match(result.content[0].text, /pipeline item 2 stage 1 failed: bad stage/);
  await stop();
});

test("a role labels the agent in the report, and a branch workspace's worktree and branch are listed for the caller to merge", async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "wf-run-repo-")));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "-q"); writeFileSync(join(repo, "a.txt"), "a\n"); git("add", "."); git("commit", "-q", "--no-verify", "-m", "chore: init");
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(`${repo}/.pi/worktrees/workflow`, { recursive: true, force: true }); });
  const { faux, ctx, run, stop } = await session();
  ctx.cwd = repo;
  t.after(stop);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "echo b > b.txt" })], { stopReason: "toolUse" }), finish({ n: 1 })] as any);
  const result = await run({ script: `return await agent("add b.txt", { schema: ${NUM}, role: "writer", workspace: "branch" });` });
  assert.equal(result.details.status, "done");
  const text = result.content[0].text;
  const runId = result.details.runId;
  assert.match(text, /a1 \[done\] writer/);
  assert.ok(text.includes(`Worktrees (kept;`) && text.includes(`a1 writer: branch workflow/${runId}-a1 at ${repo}/.pi/worktrees/workflow/${runId}-a1`), text);
  assert.equal(git("show", `workflow/${runId}-a1:a.txt`), "a\n", "the branch exists");
  assert.ok(execFileSync("git", ["status", "--porcelain"], { cwd: `${repo}/.pi/worktrees/workflow/${runId}-a1`, encoding: "utf8" }).includes("b.txt"), "the agent wrote in its worktree");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }), "", "not in the run's directory");
});

test("workflow runs a child script with its own ARGS, one level deep", async () => {
  const { run, stop } = await session();
  const frozen = await run({ args: { items: [{ x: 1 }] }, script: "return Object.isFrozen(ARGS.items) && Object.isFrozen(ARGS.items[0]);" });
  assert.equal(frozen.structuredContent.result, true);
  const child = JSON.stringify("return [ARGS.x, ARGS.top, await parallel([1], (n) => n + 1)]");
  const result = await run({ args: { top: "t" }, script: `const out = await workflow({ script: ${child} }, { x: 5 }); let nested; try { await workflow({ script: "return await workflow({ script: 'return 1' })" }); } catch (e) { nested = e.message; } return { out, nested, top: ARGS.top };` });
  assert.equal(result.details.status, "done");
  const text = result.content[0].text.replace(/\s+/g, "");
  assert.match(text, /"out":\[5,null,\[2\]\]/);
  assert.match(text, /workflow\(\)cannotbenestedmorethanonelevel/);
  assert.match(text, /"top":"t"/);
  await stop();
});

test("a child scriptPath is read inside the run's directory only, and is shown for approval like a new script", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-child-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "cwd"));
  writeFileSync(join(root, "cwd", "child.js"), "return ARGS.x * 2;");
  writeFileSync(join(root, "cwd", "..child.js"), "return ARGS.x * 3;");
  writeFileSync(join(root, "outside.js"), "return 'escaped';");
  symlinkSync(join(root, "outside.js"), join(root, "cwd", "link.js"));
  const { ctx, run, stop } = await session();
  t.after(stop);
  ctx.cwd = join(root, "cwd");
  const asked: string[] = [];
  let pick: string | undefined = APPROVAL_CHOICES[0];
  ctx.hasUI = true;
  ctx.ui = { select: async (title: string) => { asked.push(title); return pick; }, setStatus() {}, setWidget() {}, notify() {} };
  const child = await run({ script: 'const args = { x: 4 }; const pending = workflow({ scriptPath: "child.js" }, args); args.x = 7; return await pending;' });
  assert.equal(child.structuredContent.result, 8, "the child reads the copy the user approved");
  const attempt = (path: string) => `try { return await workflow({ scriptPath: ${JSON.stringify(path)} }, { x: 4 }); } catch (e) { return e.message; }`;
  assert.match((await run({ script: attempt("child.js") })).content[0].text, /Result \(untrusted data\):\n8/);
  assert.match(asked[1]!, /child script child\.js[\s\S]*ARGS: \{\s*"x": 4\s*\}[\s\S]*return ARGS\.x \* 2;/, "the child's arguments and source are shown before it runs");
  assert.match((await run({ script: attempt("..child.js") })).content[0].text, /Result \(untrusted data\):\n12/, "a file name starting with .. is inside the directory");
  for (const path of ["../outside.js", join(root, "outside.js"), "link.js"]) assert.match((await run({ script: attempt(path) })).content[0].text, /is outside the run's directory/, path);
  // The run is allowed, its child declined: the child's call fails in the script.
  ctx.ui.select = async (title: string) => { asked.push(title); return title.includes("child script") ? "No" : APPROVAL_CHOICES[0]; };
  assert.match((await run({ script: attempt("child.js") })).content[0].text, /declined to run this workflow script/);
  // Child text written in the approved script is not asked again; text built at run time is.
  asked.length = 0;
  assert.match((await run({ script: `return await workflow({ script: "return 3" });` })).content[0].text, /Result \(untrusted data\):\n3/);
  assert.equal(asked.length, 1);
  assert.match((await run({ script: `try { return await workflow({ script: ["return", "4"].join(" ") }); } catch (e) { return e.message; }` })).content[0].text, /declined to run this workflow script/);
  assert.match(asked.at(-1)!, /child script built at run time[\s\S]*return 4/);
});

const SLEEPING = () => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1.5" })], { stopReason: "toolUse" });

/** A fresh global library under the test agent dir, with the given files; removed after the test. */
function library(t: any, files: Record<string, string>) {
  rmSync(workflowsDir(), { recursive: true, force: true });
  mkdirSync(workflowsDir(), { recursive: true });
  for (const [name, source] of Object.entries(files)) writeFileSync(join(workflowsDir(), name), source);
  t.after(() => rmSync(workflowsDir(), { recursive: true, force: true }));
}

test("workflow_read lists the global library with each one's first doc line and shows one's source", async (t) => {
  const { readTool, tools, stop } = await session();
  t.after(stop);
  assert.equal(workflowsDir(), join(AGENT_DIR, "workflows"));
  assert.equal(tools.workflow_read.annotations.readOnlyHint, true);
  assert.deepEqual([tools.workflow_read.exposure, tools.workflow_read.namespace.name], ["deferred", "workflow"]);
  assert.match(await readTool({ view: "list" }), /No named workflows in/, "a missing library is an empty one");
  library(t, { "double.js": "// Doubles ARGS.x.\n// ARGS: { x: number }\nreturn ARGS.x * 2;\n", "plain.js": "return 1;", "Bad Name.js": "return 0;", "notes.txt": "x" });
  assert.equal(await readTool({ view: "list" }), "double · Doubles ARGS.x.\nplain");
  assert.match(await readTool({ view: "show", id: "double" }), /double \(.*workflows\/double\.js\)\n\n\/\/ Doubles ARGS\.x\.[\s\S]*return ARGS\.x \* 2;/);
  await assert.rejects(readTool({ view: "show" }), /view show needs id/);
  await assert.rejects(readTool({ view: "show", id: "nope" }), /no named workflow nope; the library has: double, plain/);
  symlinkSync("missing.js", join(workflowsDir(), "missing-link.js"));
  const listed = await readTool({ view: "list" });
  assert.match(listed, /missing-link · unreadable:/);
  assert.equal(docOf("  // a\n//b\n\n// not doc\ncode"), "a\nb");
  assert.equal(docOf("// a\r\n// b\r\ncode"), "a\nb");
});

test("run_workflow runs a named workflow with its ARGS; the approval shows its source; the run records the name and a snapshot", async (t) => {
  const { ctx, run, readTool, state, stop } = await session();
  t.after(stop);
  library(t, { "double.js": "// Doubles.\nreturn ARGS.x * 2;" });
  const asked: string[] = [];
  ctx.hasUI = true;
  ctx.ui = { select: async (title: string) => { asked.push(title); return APPROVAL_CHOICES[0]; }, setStatus() {}, setWidget() {}, notify() {} };
  const result = await run({ description: "double four", name: "double", args: { x: 4 } });
  assert.equal(result.details.status, "done");
  assert.match(result.content[0].text, /^Workflow \S+ done · double: double four[\s\S]*Result \(untrusted data\):\n8/);
  assert.match(asked[0]!, /named workflow double · double four[\s\S]*return ARGS\.x \* 2;/, "the user sees the file's source before it runs");
  const stored = (await state()).runs[0]!;
  assert.deepEqual([stored.start.name, stored.start.script], ["double", "// Doubles.\nreturn ARGS.x * 2;"]);
  assert.match(await readTool({ view: "runs" }), /done · double: double four/);
  assert.match(await readTool({ view: "run", id: stored.id }), /Result \(untrusted data\):\n8/);
  await assert.rejects(readTool({ view: "run", id: "nope" }), /no workflow run nope in this session/);
  ctx.ui.select = async () => "No";
  await assert.rejects(run({ name: "double", args: { x: 1 } }), /declined/);
  assert.equal((await state()).runs.length, 1, "a declined named run stores nothing");
});

test("a named workflow is refused before approval when the call or the file is wrong, and cannot leave the library", async (t) => {
  const { ctx, run, stop } = await session();
  t.after(stop);
  library(t, { "ok.js": "return 1;", "empty.js": "  \n" });
  const outside = mkdtempSync(join(tmpdir(), "wf-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "evil.js"), "return 'escaped';");
  symlinkSync(join(outside, "evil.js"), join(workflowsDir(), "link.js"));
  writeFileSync(join(workflowsDir(), "big.js"), "//" + "x".repeat(100_001));
  let asked = 0;
  ctx.hasUI = true;
  ctx.ui = { select: async () => { asked++; return APPROVAL_CHOICES[0]; }, setStatus() {}, setWidget() {}, notify() {} };
  await assert.rejects(run({ name: "ok", script: "return 2" }), /exactly one of script or name/);
  await assert.rejects(run({}), /exactly one of script or name/);
  await assert.rejects(run({ name: "../ok" }), /must be lowercase letters, digits and dashes/);
  await assert.rejects(run({ name: "missing" }), /no named workflow missing; the library has: big, empty, link, ok/);
  await assert.rejects(run({ name: "link" }), /resolves outside/);
  await assert.rejects(run({ name: "empty" }), /is empty/);
  await assert.rejects(run({ name: "big" }), /longer than 100000 characters/);
  assert.equal(asked, 0, "nothing was asked for a refused call");
  // A named workflow's child scriptPath is still resolved inside the run's directory, not the library.
  writeFileSync(join(workflowsDir(), "child.js"), "try { return await workflow({ scriptPath: ARGS.path }); } catch (e) { return e.message; }");
  assert.match((await run({ name: "child", args: { path: join(workflowsDir(), "ok.js") } })).content[0].text, /is outside the run's directory/);
});

test("a named run replays the source it started with, though its file changed before the restart", async (t) => {
  const { faux, run, read, restart, stop } = await session([], true);
  t.after(stop);
  library(t, { "pinned.js": "log('v1'); const a = await agent('go', { schema: " + NUM + " }); return { version: 1, n: a.n };" });
  faux.setResponses([SLEEPING, finish({ n: 3 })]);
  await run({ async: true, name: "pinned" });
  await until(async () => (await read()).runs[0]?.agents.length);
  writeFileSync(join(workflowsDir(), "pinned.js"), "log('v2'); return { version: 2 };");
  await restart();
  await until(async () => (await read()).runs[0]?.status === "done");
  assert.deepEqual((await read()).runs[0]!.result, { version: 1, n: 3 });
  assert.deepEqual((await read()).runs[0]!.logs, ["v1"]);
});

test("calling an agent again runs a turn in the same conversation", async () => {
  const { faux, run, state, stop } = await session();
  faux.setResponses([finish({ n: 1 }), (context: any) => { assert.match(JSON.stringify(context.messages), /one/); return finish({ n: 2 }); }] as any);
  const result = await run({ script: `const a = agent("one", { schema: ${NUM} }); const x = await a; const y = await a("two"); return [x.n, y.n];` });
  assert.equal(result.details.status, "done");
  assert.equal((await state()).runs[0]!.agents.length, 1);
  await stop();
});

test("a follow-up with a schema of its own tells the agent that schema, so its first finish can match it", async () => {
  const { faux, run, stop } = await session();
  let asked = "";
  faux.setResponses([finish({ n: 1 }), (context: any) => { asked = JSON.stringify(context.messages.at(-1)); return finish({ verdict: "ok" }); }] as any);
  const result = await run({ script: `const a = agent("one", { schema: ${NUM} }); await a; return await a("two", { schema: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] } });` });
  assert.equal(result.details.status, "done");
  assert.match(asked, /two/);
  assert.match(asked, /schema for this turn[\s\S]*verdict/i);
  assert.equal(faux.state.callCount, 2, "no turn is spent on learning the schema");
  await stop();
});

test("call_tool runs a main-session tool, throws on an error result, and refuses run_workflow", async () => {
  const { run, executed, stop } = await session();
  const result = await run({ script: `const ok = await call_tool("read", { path: "x" }); let a, b; try { await call_tool("boom", {}); } catch (e) { a = e.message; } try { await call_tool("run_workflow", {}); } catch (e) { b = e.message; } return { ok, a, b };` });
  assert.match(result.content[0].text, /ran read/);
  assert.match(result.content[0].text, /Tool boom failed: bad/);
  // A call that was declined never ran, and the script can tell it from one that ran and failed.
  assert.match((await run({ script: `try { await call_tool("denied"); } catch (e) { return e.message; }` })).content[0].text, /Tool denied did not run: the user said no/);
  assert.match(result.content[0].text, /run_workflow cannot be called from a workflow/);
  assert.deepEqual(executed, ["read", "boom", "denied"]);
  await stop();
});

test("trajectory sees the entries from before the run, filtered", async () => {
  const branch: any[] = [{ id: "1", type: "message", message: { role: "user", content: "hello there" } }, { id: "2", type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }] } }];
  const { ctx, run, stop } = await session(branch);
  // The session grows while the script runs, as the model's own turn does: the script still sees the branch as the run started.
  ctx.executeTool = async () => { branch.push({ id: "3", type: "message", message: { role: "user", content: "later" } }); return { isError: false, result: { content: [{ type: "text", text: "ok" }] } }; };
  const lengths = `const before = await trajectory(); await call_tool("grow"); const after = await trajectory(); return [before.length, after.length, (await trajectory({ tools: ["read"] })).length, (await trajectory({ types: ["user"], last: 1 })).length, after[0].text];`;
  const result = await run({ script: lengths });
  assert.match(result.content[0].text.replace(/\s+/g, ""), /\[2,2,1,1,"hellothere"\]/);
  const next = await run({ script: "return (await trajectory()).length;" });
  assert.match(next.content[0].text, /3/, "a later run sees the entry added meanwhile");
  // A last that is no number would skip the bound on how many entries come back.
  const unbounded = await run({ script: `return await trajectory({ last: "all" });` });
  assert.match(unbounded.details.error, /trajectory: last must be a number/);
  await stop();
});

test("a replayed run reads the history it started on, not the branch the session is on after the restart", async () => {
  const branch: any[] = [{ id: "1", type: "message", message: { role: "user", content: "start here" } }];
  const { faux, run, ctx, read, restart, stop } = await session(branch, true);
  faux.setResponses([SLEEPING, finish({ n: 1 })] as any);
  await run({ async: true, script: `await agent("go", { schema: ${NUM} }); return (await trajectory()).map((entry) => entry.text);` });
  await until(async () => (await read()).runs[0]?.agents.length);
  const entries = [...branch];
  ctx.sessionManager.getBranch = (from?: string) => from === "1" ? entries : [{ id: "9", type: "message", message: { role: "user", content: "another branch" } }];
  await restart();
  await until(async () => (await read()).runs[0]?.status === "done");
  assert.deepEqual((await read()).runs[0]!.result, ["start here"]);
  await stop();
});

test("a finished run waits while the session is on another branch, and is sent once back on it", async () => {
  const { faux, run, on, ctx, sent, state, readTool, stop } = await session();
  const tree = SessionManager.inMemory(process.cwd());
  const say = (text: string) => tree.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const root = say("hello"), launch = say("run it");
  Object.assign(ctx.sessionManager, { getLeafId: () => tree.getLeafId(), getEntry: (id: string) => tree.getEntry(id), getBranch: (from?: string) => tree.getBranch(from) });
  const notes: string[] = [], status: (string | undefined)[] = [];
  let idle = true;
  ctx.hasUI = true;
  ctx.isIdle = () => idle;
  ctx.ui = { select: async () => APPROVAL_CHOICES[0], notify: (text: string) => notes.push(text), setStatus: (_key: string, text?: string) => status.push(text), setWidget() {} };
  faux.setResponses([async () => { await wait(100); return finish({ n: 7 }); }] as any);
  await run({ async: true, script: `return await agent("p", { schema: ${NUM} });` });
  tree.branch(root);
  say("something else");
  await until(async () => (await state()).runs[0]?.status === "done" && notes.length);
  await on.agent_settled({}, ctx);
  await on.session_tree({}, ctx);
  await wait(100);
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 1, "one notice");
  assert.match(notes[0]!, /finished on another branch.*\/tree/);
  await until(() => status.at(-1) === "workflow 1 waiting on another branch · /workflow");
  const id = (await state()).runs[0]!.id;
  assert.match(await readTool({ view: "run", id }), /"n": 7/);
  assert.equal((await state()).runs[0]!.notified, undefined, "reading it elsewhere does not hand it over");

  // Back, while Pi still writes a summary and no further event comes.
  idle = false;
  tree.branch(launch);
  await on.session_tree({}, ctx);
  await wait(100);
  assert.equal(sent.length, 0);
  idle = true;
  await until(() => sent.length === 1);
  await until(async () => (await state()).runs[0]!.notified);
  await until(() => status.at(-1) === undefined);
  await on.session_tree({}, ctx);
  await wait(100);
  assert.equal(sent.length, 1);
  await stop();
});

/** Puts the session on a real Pi session tree with two branches, `a` and `b`, from one root; it starts on `a`. */
function onTree(ctx: any) {
  const tree = SessionManager.inMemory(process.cwd());
  const say = (text: string) => tree.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const root = say("hello"), a = say("on a");
  tree.branch(root);
  const b = say("on b");
  tree.branch(a);
  Object.assign(ctx.sessionManager, { getLeafId: () => tree.getLeafId(), getEntry: (id: string) => tree.getEntry(id), getBranch: (from?: string) => tree.getBranch(from) });
  return { tree, a, b };
}
/** The ids of the runs whose reports were sent, in order. */
const reported = (sent: any[]) => sent.map((item) => /Workflow (\S+) done/.exec(item.message.content)![1]);

test("several held runs each arrive once after the return, one turn at a time", async () => {
  const { run, on, ctx, sent, state, stop } = await session();
  const { tree, a, b } = onTree(ctx);
  // As in Pi, a report starts a turn, so the next one waits for that turn to settle.
  sent.push = (item: any) => { const length = Array.prototype.push.call(sent, item); void on.agent_start({}, ctx); return length; };
  await on.agent_start({}, ctx);
  const ids: string[] = [];
  for (let n = 0; n < 3; n++) ids.push((await run({ async: true, script: "return 1" })).details.runId);
  tree.branch(b);
  await until(async () => (await state()).runs.every((item) => item.status === "done"));
  await on.agent_settled({}, ctx);
  assert.equal(sent.length, 0);
  tree.branch(a);
  await on.session_tree({}, ctx);
  await until(() => sent.length === 1);
  for (let turn = 0; turn < 5; turn++) await Promise.all([on.agent_settled({}, ctx), on.session_tree({}, ctx)]);
  await wait(100);
  assert.deepEqual(reported(sent).sort(), ids.sort());
  await stop();
});

test("of two runs due together the current branch's arrives now and the other only after the return", async () => {
  const { run, on, ctx, sent, state, stop } = await session();
  const { tree, a, b } = onTree(ctx);
  await on.agent_start({}, ctx);
  // The held one first: it must not hold back the one behind it.
  const other = (await run({ async: true, script: "return 1" })).details.runId;
  tree.branch(b);
  const current = (await run({ async: true, script: "return 2" })).details.runId;
  await until(async () => (await state()).runs.every((item) => item.status === "done"));
  await on.agent_settled({}, ctx);
  await wait(100);
  assert.deepEqual(reported(sent), [current]);
  tree.branch(a);
  await on.session_tree({}, ctx);
  await until(() => sent.length === 2);
  assert.deepEqual(reported(sent), [current, other]);
  await stop();
});

test("a held result stays held through /reload and through a close and reopen, and arrives once after the return", async (t) => {
  for (const how of ["reload", "reopen"]) await t.test(how, async () => {
    const { load, run, on, ctx, sent, state, stop } = await session([], true);
    const { tree, a, b } = onTree(ctx);
    await on.agent_start({}, ctx);
    const id = (await run({ async: true, script: "return 1" })).details.runId;
    tree.branch(b);
    await until(async () => (await state()).runs[0]?.status === "done");
    await on.agent_settled({}, ctx);
    const again = { ...ctx };
    if (how === "reload") {
      await on.session_shutdown({ reason: "reload" }, ctx);
      load();
      ctx.isIdle = () => { throw new Error("stale ctx"); };
    } else await stop();
    await on.session_start({}, again);
    await until(async () => (await state()).runs.length);
    await wait(100);
    assert.equal(sent.length, 0, "still held");
    assert.equal((await state()).runs[0]!.notified, undefined);
    tree.branch(a);
    await on.session_tree({}, again);
    await until(() => sent.length);
    await until(async () => (await state()).runs[0]!.notified);
    await on.agent_settled({}, again);
    await on.session_shutdown({ reason: "quit" }, again);
    await on.session_start({}, again);
    await wait(100);
    assert.deepEqual(reported(sent), [id]);
    await on.session_shutdown({ reason: "quit" }, again);
  });
});

test("a shutdown leaves no idle retry behind and sends nothing afterwards, also from a delivery under way", async (t) => {
  const retries: unknown[] = [], cleared = new Set<unknown>();
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (...args: any[]) => { const timer = (set as any)(...args); if (String(args[0]).includes("deliverAsync")) retries.push(timer); return timer; });
  t.mock.method(globalThis, "clearTimeout", (timer: any) => { cleared.add(timer); clear(timer); });
  for (const underWay of [false, true]) {
    const { run, ctx, sent, state, stop } = await session();
    onTree(ctx);
    let idle = false;
    ctx.isIdle = () => idle;
    await run({ async: true, script: "return 1" });
    await until(async () => retries.length && (await state()).runs[0]?.status === "done");
    let release = () => {}, holding = false;
    if (underWay) {
      const { harness } = await getDurableRuntime(ctx, NAMESPACE);
      const snapshot = harness.snapshot.bind(harness), gate = new Promise<void>((resolve) => { release = resolve; });
      // The next read is the delivery's: it has the runs, and waits to go on until the session has ended.
      harness.snapshot = (async (...args: Parameters<typeof snapshot>) => { const value = await snapshot(...args); if (!holding) { holding = true; await gate; } return value; }) as typeof snapshot;
      idle = true;
      await until(() => holding);
    }
    await stop();
    const armed = retries.length;
    assert.ok(cleared.has(retries.at(-1)), "the pending retry is cleared");
    idle = true;
    release();
    await wait(400);
    assert.equal(sent.length, 0, underWay ? "the delivery under way" : "the retry");
    assert.equal(retries.length, armed, "no new retry");
    retries.length = 0;
  }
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

test("a run that was running when Pi restarted is replayed, its agent reattached, and reported once", async () => {
  const { faux, run, on, ctx, sent, read, restart, stop } = await session([], true);
  let turns = 0;
  faux.setResponses([() => { turns++; return SLEEPING(); }, () => { turns++; return finish({ n: 5 }); }] as any);
  await run({ async: true, script: `phase("p"); log("before"); const a = await agent("go", { schema: ${NUM} }); log("after"); return a;` });
  await until(async () => (await read()).runs[0]?.agents.length);
  await restart();
  await until(async () => (await read()).runs[0]?.status === "done");
  const stored = (await read()).runs[0]!;
  assert.deepEqual(stored.result, { n: 5 });
  assert.equal(stored.agents.length, 1, "the agent was reattached, not started again");
  assert.deepEqual(stored.journal.map((entry) => entry.name), ["__phase", "__log", "__agent", "__log"]);
  assert.deepEqual(stored.logs, ["before", "after"]);
  assert.equal(turns, 2, "one sleeping turn and one finish: no second conversation");
  await until(() => sent.length === 1);
  await on.agent_settled({}, ctx);
  await wait(100);
  assert.equal(sent.length, 1);
  await stop();
});

test("a resumed run whose journal names another call than the script makes fails as cannot resume, and aborts its agents", async () => {
  const { faux, run, ctx, on, read, stop } = await session([], true);
  faux.setResponses([SLEEPING]);
  await run({ async: true, script: `phase("p"); return await agent("go", { schema: ${NUM} });` });
  await until(async () => (await read()).runs[0]?.agents.length);
  (globalThis as any)[Symbol.for("pi-workflow")].runs.clear();
  await closeDurableRuntime(ctx, NAMESPACE);
  // The stored journal says the script's first call was a log, not a phase. Reopened bare: no resume yet.
  const runtime = await openWorkflowRuntime(ctx);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Workflows)).runs[0]!.journal[0]!.name = "__log"; }, BACKGROUND_CONTEXT);
  await on.session_start({}, ctx);
  await until(async () => (await read()).runs[0]?.status === "failed");
  const stored = (await read()).runs[0]!;
  assert.match(stored.error!, /^cannot resume: call 1 is __phase, the journal has __log/);
  assert.deepEqual(stored.agents.map((agent) => agent.status), ["failed"], "the agent the crash left running is aborted");
  await stop();
});

test("a replay that makes a call the journal does not hold, while journal entries remain, fails without answering it", async () => {
  const { faux, run, ctx, on, read, stop } = await session([], true);
  faux.setResponses([SLEEPING]);
  await run({ async: true, script: `await log("once"); return await agent("go", { schema: ${NUM} });` });
  await until(async () => (await read()).runs[0]?.agents.length);
  (globalThis as any)[Symbol.for("pi-workflow")].runs.clear();
  await closeDurableRuntime(ctx, NAMESPACE);
  // The journal's first entry answers a call 5 the replayed script never makes: its call 1 has no stored answer.
  const runtime = await openWorkflowRuntime(ctx);
  await runtime.harness.commit(async (tx) => { (await tx.doc(Workflows)).runs[0]!.journal[0]!.id = 5; }, BACKGROUND_CONTEXT);
  await on.session_start({}, ctx);
  await until(async () => (await read()).runs[0]?.status === "failed");
  const stored = (await read()).runs[0]!;
  assert.match(stored.error!, /^cannot resume: the script did not make call 5 \(__log\)/);
  assert.deepEqual(stored.logs, ["once"], "the unjournaled call was not answered");
  await stop();
});

test("cancelling waits for a call_tool in flight before the run stores its outcome", async () => {
  const { ctx, run, read, stop } = await session([], true);
  let started = false, finished = false;
  ctx.executeTool = async () => { started = true; await wait(200); finished = true; return { isError: false, result: { content: [{ type: "text", text: "ok" }] } }; };
  const pending = run({ script: `await call_tool("slow"); return 1;` });
  await until(() => started);
  await stop();
  await pending.catch(() => {});
  try {
    assert.equal(finished, true, "shutdown returned only after the tool call settled");
    assert.equal((await read()).runs[0]!.status, "cancelled");
  } finally { await closeDurableRuntime(ctx, NAMESPACE); }
});

test("async: true refuses call_tool with a clear error naming the cause", async () => {
  const { run, state, stop } = await session();
  await run({ async: true, script: `await call_tool("read", { path: "x" }); return 1;` });
  await until(async () => (await state()).runs[0]?.status === "failed");
  const stored = (await state()).runs[0]!;
  assert.match(stored.error!, /call_tool is only available in synchronous runs \(async: false\)/);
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
  ctx.ui = { select: async () => APPROVAL_CHOICES[0], setStatus: (key: string, text?: string) => set.push(["status", text]), setWidget: (key: string, content?: unknown) => set.push(["widget", content === undefined ? undefined : "shown"]) };
  // The agent ends only once the running run is shown: a watch that opens late would never see it.
  faux.setResponses([async () => { await until(() => set.some(([kind, value]) => kind === "status" && value === "workflow 1 running · /workflow")); return finish({ n: 1 }); }] as any);
  await run({ script: `phase("p"); return await agent("slow", { schema: ${NUM} });` });
  await until(() => set.some(([kind, value]) => kind === "status" && value === "workflow 1 running · /workflow"));
  await until(() => set.at(-1)?.[1] === undefined);
  assert.ok(set.some(([kind, value]) => kind === "widget" && value === "shown"));
  await stop();
});

test("the approval dialog maps its choices; a dismissed dialog declines", () => {
  assert.deepEqual([...APPROVAL_CHOICES, undefined, "other"].map(approvalOf), ["once", "session", "declined", "declined", "declined"]);
});

test("allowing for the session does not cover an agent outside the project, and declining it leaves the run going", async () => {
  const { ctx, run, stop } = await session();
  const asked: string[] = [];
  ctx.hasUI = true;
  ctx.ui = { select: async (title: string) => { asked.push(title); return title.startsWith("Run this workflow?") ? APPROVAL_CHOICES[1] : "No"; }, setStatus() {}, setWidget() {}, notify() {} };
  await run({ script: "return 1" });
  const done = await run({ script: `return await parallel(["/"], (cwd) => agent("p", { cwd, schema: ${NUM} }));` });
  assert.equal(done.details.status, "done");
  assert.match(done.content[0].text.replace(/\s+/g, ""), /\[null\]/);
  assert.match(done.content[0].text, /user declined to run an agent in/);
  assert.equal(asked.length, 2);
  assert.match(asked[1]!, /outside this project/);
  assert.equal((globalThis as any)[Symbol.for("pi-workflow.outside")].size, 0, "a run's answers go when it ends");
  await stop();
});

test("with a UI a new run's script is shown and must be allowed: No stores nothing, once asks again, session stops asking", async () => {
  const { ctx, run, read, stop } = await session();
  const asked: string[] = [];
  let pick: string | undefined = "No";
  ctx.hasUI = true;
  ctx.ui = { select: async (title: string, options: string[], opts?: { blockedKind?: string }) => { asked.push(title); assert.deepEqual(options, [...APPROVAL_CHOICES]); assert.equal(opts?.blockedKind, "permission"); return pick; }, setStatus() {}, setWidget() {}, notify() {} };
  await assert.rejects(run({ description: "count", script: "return 1 + 1", args: { target: "/prod" } }), /declined[\s\S]*Ask the user what to change/);
  assert.match(asked[0]!, /count[\s\S]*ARGS: \{\s*"target": "\/prod"\s*\}[\s\S]*return 1 \+ 1/, "the dialog shows the description, the arguments and the whole script");
  assert.equal((await read())?.runs.length ?? 0, 0, "a declined script stores no run");
  pick = undefined;
  await assert.rejects(run({ script: "return 1" }), /declined/);
  pick = APPROVAL_CHOICES[0];
  assert.equal((await run({ script: "return 1" })).details.status, "done");
  pick = APPROVAL_CHOICES[1];
  assert.equal((await run({ script: "return 2" })).details.status, "done");
  pick = "No";
  assert.equal((await run({ script: "return 3" })).details.status, "done", "allowed for the session: not asked again");
  assert.equal(asked.length, 4);
  await stop();
});

test("/run-workflow asks the model to write and run a workflow for the task, and shows usage without one", async () => {
  const { ctx, commands, prompts, stop } = await session();
  const notes: string[] = [];
  ctx.ui = { notify: (text: string) => notes.push(text) };
  await commands["run-workflow"].handler("  ", ctx);
  assert.match(notes[0]!, /Usage: \/run-workflow <task>/);
  assert.equal(prompts.length, 0);
  await commands["run-workflow"].handler("review every file in src", ctx);
  assert.deepEqual(prompts, [{ content: runWorkflowPrompt("review every file in src"), options: undefined }]);
  for (const word of ["run_workflow", "parallel", "pipeline", "phase", "Schema", "role", 'workspace: "branch"']) assert.ok(prompts[0].content.includes(word), word);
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

test("/workflow status lists the session's recent durable traces after its runs, and a telemetry file it cannot read does not fail it", async () => {
  const { faux, ctx, commands, run, stop } = await session([], true);
  const notes: string[] = [];
  ctx.ui = { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} };
  try {
    faux.setResponses([() => finish({ n: 1 })] as any);
    await run({ script: `return await agent("go", { schema: ${NUM} });` });
    // A close flushes what the runtime recorded to its telemetry file.
    await closeDurableRuntime(ctx, NAMESPACE);
    await commands.workflow.handler("status", ctx);
    assert.match(notes.at(-1)!, /^Workflow \w+ done[^\n]*\na1 \[done\] go\n\nRecent traces:\npi\.durable\./);
    await closeDurableRuntime(ctx, NAMESPACE);
    writeFileSync(databasePath(ctx, NAMESPACE).telemetryPath!, "not a database".repeat(100));
    await commands.workflow.handler("status", ctx);
    assert.match(notes.at(-1)!, /^Workflow \w+ done[^\n]*\na1 \[done\] go\n\nRecent traces:\nunavailable: /);
  } finally { await stop(); }
});

test("shutdown waits for a script with no agent turn to store its outcome, so the run is cancelled and not replayed next session", async () => {
  const { ctx, run, read, stop } = await session([], true);
  await run({ async: true, script: `for (;;) await log("tick");` });
  await until(async () => (await read()).runs[0]?.logs.length);
  // A slow store: the outcome lands after the pending agent turns, which this run has none of, would have settled.
  const harness = (await openWorkflowRuntime(ctx)).harness as any, commit = harness.commit.bind(harness);
  harness.commit = async (...args: unknown[]) => { await wait(150); return commit(...args); };
  await stop();
  harness.commit = commit;
  try {
    assert.equal((await read()).runs[0]!.status, "cancelled");
    const shared = (globalThis as any)[Symbol.for("pi-workflow")];
    assert.equal(shared.runs.size, 0, "a finished run leaves shared.runs");
    assert.equal(shared.sandbox, undefined, "and the sandbox is closed with the last run");
  } finally { await closeDurableRuntime(ctx, NAMESPACE); }
});

test("a resume whose edit fails registers nothing and is tried again on the next open", async () => {
  const { faux, ctx, run, on, read, stop } = await session([], true);
  faux.setResponses([SLEEPING, () => finish({ n: 7 })] as any);
  await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
  await until(async () => (await read()).runs[0]?.agents.length);
  const shared = (globalThis as any)[Symbol.for("pi-workflow")];
  shared.runs.clear(); await closeDurableRuntime(ctx, NAMESPACE);
  const runtime = await openWorkflowRuntime(ctx), commit = runtime.harness.commit.bind(runtime.harness);
  let attempts = 0;
  (runtime.harness as any).commit = async () => { attempts++; throw new Error("store busy"); };
  await on.session_start({}, ctx);
  // The handler does not await the resume: its rejection has run through once this poll sees the attempt.
  await until(() => attempts);
  assert.equal(shared.runs.size, 0, "a run whose edit failed is not claimed");
  assert.equal(shared.resumed.has(runtime), false, "the failed resume is not cached");
  (runtime.harness as any).commit = commit;
  await on.session_start({}, ctx);
  await until(async () => (await read()).runs[0]?.status === "done");
  assert.deepEqual((await read()).runs[0]!.result, { n: 7 });
  await stop();
});

test("a result over the stored limit fails its call, not clipped, and a run past the journal limit fails", async () => {
  const { run, state, stop } = await session();
  const big = "x".repeat(MAX_ENTRY_BYTES + 1);
  const one = await run({ script: `try { await call_tool("read", { t: ARGS.big }); return "stored"; } catch (e) { return e.message; }`, args: { big } });
  assert.match(one.content[0].text, /over the 1048576 limit of one stored result/);
  assert.equal(one.details.status, "done");
  const huge = await run({ script: `return ARGS.big + "y";`, args: { big } });
  assert.equal(huge.details.status, "failed");
  assert.match(huge.content[0].text, /over the 1048576 limit of a stored result/);
  const part = "x".repeat(MAX_ENTRY_BYTES - 1000);
  const many = await run({ script: `for (let i = 0; i < 12; i++) await call_tool("read", { t: ARGS.part, i }); return "never";`, args: { part } });
  assert.equal(many.details.status, "failed");
  assert.match(many.content[0].text, /stored results would pass 8388608 bytes/);
  assert.equal((await state()).runs.every((item) => item.journal.every((entry) => JSON.stringify(entry).length <= MAX_ENTRY_BYTES + 1000)), true);
  await stop();
});

test("/workflow opens the pane in the TUI over the session's runs: an agent card reads its durable transcript, a/d reach pi-guards, x cancels; outside the TUI it reports status", async () => {
  const decided: unknown[] = [], watched: string[] = [];
  let parked: any[] = [];
  (globalThis as any)[Symbol.for("pi-guards.host")] = { version: 1, extensions: () => [], opened: () => {}, closed: () => {}, pending: () => parked, subscribe: () => () => {}, watch: (host: string) => { watched.push(host); return () => watched.push(`released ${host}`); }, decide: async (...args: unknown[]) => { decided.push(args); return "delivered"; } };
  const { faux, ctx, commands, run, state, stop } = await session();
  try {
    const notes: string[] = [];
    ctx.ui = { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} };
    ctx.mode = "tui";
    await commands.workflow.handler("", ctx);
    assert.deepEqual(notes, ["No workflow runs."], "no store yet: nothing to show, nothing opened");
    faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], { stopReason: "toolUse" })]);
    const pending = run({ async: true, script: `phase("build"); return await agent("COMPILE-PROMPT", { schema: ${NUM}, role: "builder" });` });
    await until(async () => (await state())?.runs[0]?.agents.length);
    const stored = (await state()).runs[0]!;
    parked = [{ taskId: 41, conversationId: stored.agents[0]!.conversationId, command: "rm -rf dist", reason: "delete" }];
    ctx.ui.custom = async (factory: Function) => {
      const pane = factory({ terminal: { rows: 50 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await wait(20);
        const screen = () => pane.render(120).join("\n");
        assert.match(screen(), new RegExp(`! ${stored.id} running · 0/1 agents · d`));
        pane.handleInput("\u001b[B");
        await until(() => /COMPILE-PROMPT/.test(screen()));
        assert.match(screen(), /Agent a1 · builder[\s\S]*Status: running · phase build[\s\S]*workflow:41 waits \(delete\): rm -rf dist/);
        pane.handleInput("d");
        await until(() => decided.length > 0);
        assert.deepEqual(decided, [["workflow", 41, false]]);
        pane.handleInput("\u001b[A");
        pane.handleInput("x");
        pane.handleInput("y");
        await until(async () => (await state()).runs[0]?.status === "cancelled");
      } finally { pane.dispose(); }
    };
    await commands.workflow.handler("", ctx);
    assert.deepEqual(watched, ["workflow", "released workflow"], "guards prompts stay away while the pane answers");
    await pending;
    await commands.workflow.handler("pane extra", ctx);
    assert.match(notes.at(-1)!, /^Usage: \/workflow \[pane\|status\|cancel \[id\]\]/);
    ctx.mode = "print";
    await commands.workflow.handler("", ctx);
    assert.match(notes.at(-1)!, /^Workflow \w+ cancelled[^\n]* · d\na1 \[failed\] build builder/, "without the TUI, bare /workflow is status");
    await commands.workflow.handler("pane", ctx);
    assert.match(notes.at(-1)!, /requires interactive mode/);
  } finally { await stop(); delete (globalThis as any)[Symbol.for("pi-guards.host")]; }
});

test("the pane's transcript of an agent follows its commits and stops at the stop", async () => {
  const { faux, ctx, run, state, stop } = await session();
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    faux.setResponses([async () => { await held; return fauxAssistantMessage("FIRST-ANSWER"); }, () => finish({ n: 1 }), () => finish({ n: 2 })] as any);
    const pending = run({ script: `const a = await agent("WATCH-PROMPT", { schema: ${NUM} }); const b = await agent("AGAIN", { schema: ${NUM} }); return [a, b];` });
    await until(async () => (await state())?.runs[0]?.agents.length);
    const first = (await state()).runs[0]!.agents[0]!;
    const shown: string[][] = [];
    const stopWatch = paneSource(await getDurableRuntime(ctx, NAMESPACE)).watchTranscript(first.conversationId, (update) => { assert.ok("lines" in update, String((update as any).error)); shown.push(update.lines); });
    await until(() => shown.at(-1)?.some((line) => /WATCH-PROMPT/.test(line)));
    assert.ok(!shown.flat().some((line) => /FIRST-ANSWER/.test(line)));
    release();
    await until(() => shown.at(-1)?.some((line) => /FIRST-ANSWER/.test(line)));
    stopWatch();
    const seen = shown.length;
    await pending;
    assert.equal((await state()).runs[0]!.status, "done");
    assert.equal(shown.length, seen, "a stopped watch shows nothing more");
    const gone: unknown[] = [];
    paneSource(await getDurableRuntime(ctx, NAMESPACE)).watchTranscript(999_999, (update) => gone.push(update));
    await until(() => gone.length);
    assert.deepEqual(gone, [{ lines: [] }]);
  } finally { await stop(); }
});

test("a shutdown closes the runtime before it gives back the worker MCP and codemode claims, and still gives them back when the close fails", async () => {
  const { faux, ctx, run, stop } = await session();
  const holder = `pi-workflow:${ctx.sessionManager.getSessionId()}`;
  const held = () => ["pi-worker-mcp", "pi-worker-codemode"].map((key) => [...((globalThis as any)[Symbol.for(key)]?.holders ?? [])].includes(holder));
  faux.setResponses([() => finish({ n: 1 })] as any);
  await run({ script: `return await agent("go", { schema: ${NUM} });` });
  const runtime = await getDurableRuntime(ctx, NAMESPACE), close = runtime.harness.close.bind(runtime.harness);
  let heldWhileClosing: boolean[] | undefined;
  runtime.harness.close = async (context: any) => { await wait(20); heldWhileClosing = held(); await close(context); throw new Error("close broke"); };
  await assert.rejects(stop(), /close broke/);
  assert.deepEqual(heldWhileClosing, [true, true]);
  assert.deepEqual(held(), [false, false]);
});

test("workflow_read show and report cap output to Pi's output budget", async (t) => {
  const { readTool, run, stop } = await session();
  const dir = workflowsDir();
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "huge.js"), `// huge script\n${Array.from({ length: 2500 }, (_, i) => `// line ${i}`).join("\n")}\nreturn 1;\n`);
  const shown = await readTool({ view: "show", id: "huge" });
  assert.match(shown, /\[Output truncated:/);
  assert.ok(Buffer.byteLength(shown, "utf8") < 55_000);
  // A report with many large log lines + result + output combined exceeding 50KB is also capped.
  const res = await run({ script: `for (let i = 0; i < 20; i++) await log("L".repeat(1900)); text("O".repeat(19000)); return { data: "R".repeat(19000) };` });
  assert.match(res.content[0].text, /\[Output truncated:/);
  assert.ok(Buffer.byteLength(res.content[0].text, "utf8") < 55_000);
  await stop();
});

test("runs surviving /reload rebind ctx and clear stale callTool on session_start", async () => {
  const { faux, ctx, on, run, state } = await session();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let oldCtxUsedAfterReload = false, newCtxUsed = false;
  let reloaded = false;
  const origFind = ctx.modelRegistry.find.bind(ctx.modelRegistry);
  ctx.modelRegistry = { ...ctx.modelRegistry, find: (...args: any[]) => { if (reloaded) oldCtxUsedAfterReload = true; return origFind(...args); } };
  faux.setResponses([async () => { await held; return finish({ n: 1 }); }, () => finish({ n: 2 })] as any);
  const pending = run({ script: `const a = await agent("first", { schema: ${NUM} }); let err; try { await call_tool("read", { path: "x" }); } catch (e) { err = e.message; } const b = await agent("second", { schema: ${NUM} }); return { a, err, b };` });
  await until(async () => (await state())?.runs[0]?.agents.length === 1);
  // Simulate /reload: shutdown with reason reload, then session_start with a fresh ctx.
  await on.session_shutdown({ reason: "reload" }, ctx);
  reloaded = true;
  const freshCtx = { ...ctx, modelRegistry: { ...ctx.modelRegistry, find: (...args: any[]) => { newCtxUsed = true; return origFind(...args); } } };
  await on.session_start({}, freshCtx);
  release();
  const res = await pending;
  assert.equal(res.details.status, "done");
  const stored = (await state()).runs[0]!;
  assert.deepEqual((stored.result as any).a, { n: 1 });
  assert.deepEqual((stored.result as any).b, { n: 2 });
  assert.match((stored.result as any).err, /call_tool is unavailable after \/reload/);
  assert.equal(oldCtxUsedAfterReload, false, "surviving run must not use invalidated pre-reload ctx");
  assert.equal(newCtxUsed, true, "surviving run must use rebound post-reload ctx");
  await on.session_shutdown({ reason: "quit" }, freshCtx);
});

test("call_tool waits for a matching pending namespace before calling executeTool", async () => {
  const { ctx, run, tools, setPendingNamespaces, stop } = await session();
  assert.deepEqual(tools.run_workflow.reachesTools({}), []);
  let ready = false;
  let resolveReady!: () => void;
  setPendingNamespaces([{ namespace: { name: "mcp__docs", description: "docs" }, ready: new Promise<void>((resolve) => { resolveReady = () => { ready = true; resolve(); }; }) }]);
  let sawReady = false;
  ctx.executeTool = async (name: string) => {
    sawReady = ready;
    return { isError: false, result: { content: [{ type: "text", text: `called ${name}` }] } };
  };
  const pending = run({ script: `return await call_tool("mcp__docs__search", { q: "x" });` });
  await wait(50);
  assert.equal(sawReady, false, "executeTool must wait until the pending namespace is ready");
  resolveReady();
  const res = await pending;
  assert.equal(res.details.status, "done");
  assert.equal(sawReady, true);
  assert.match(res.content[0].text, /called mcp__docs__search/);
  await stop();
});

test("a reload lets the next instance adopt a run, and cancels it when none does", async (t) => {
  const { faux, ctx, on, run, state, read, stop } = await session([], true);
  t.after(async () => { t.mock.timers.reset(); await stop(); });
  let aborted = 0;
  faux.setResponses([(_context: any, options: any) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); }, { once: true }))] as any);
  await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
  await until(async () => (await state()).runs[0]?.agents[0]?.submissionId);
  await until(() => faux.state.callCount === 1);
  const runtime = await getDurableRuntime(ctx, NAMESPACE);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await on.session_shutdown({ reason: "reload" }, ctx);
  await on.session_start({}, ctx);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  assert.ok(isOpen(ctx, NAMESPACE, runtime));
  assert.equal(aborted, 0, "an adopted run goes on");
  // Pi invalidates the old ctx once the shutdown handlers are done.
  let stale = false;
  const retiring = { ...ctx, get sessionManager() { if (stale) throw new Error("stale ctx"); return ctx.sessionManager; } };
  await on.session_shutdown({ reason: "reload" }, retiring);
  stale = true;
  t.mock.timers.tick(RELOAD_GRACE_MS);
  t.mock.timers.reset();
  await until(() => !isOpen(ctx, NAMESPACE, runtime));
  assert.equal(aborted, 1);
  const stored = (await read()).runs[0]!;
  assert.equal(stored.status, "cancelled");
  assert.match(stored.error!, /reload/, "the report says what ended the run");
});

test("a run started while an abandoned session closes waits for the close", async (t) => {
  const { faux, ctx, on, run, state, stop } = await session([], true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => { t.mock.timers.reset(); release(); await stop(); });
  // This model does not stop when it is aborted, so the close lasts until `release`.
  faux.setResponses([async () => { await gate; return finish({ n: 1 }); }, finish({ n: 2 })] as any);
  await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
  await until(() => faux.state.callCount === 1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await on.session_shutdown({ reason: "reload" }, ctx);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  t.mock.timers.reset();
  await on.session_start({}, ctx);
  const next = run({ script: `return await agent("next", { schema: ${NUM} });` });
  next.catch(() => {});
  await wait(100);
  release();
  assert.equal((await next).details.status, "done");
  assert.deepEqual((await state()).runs.map((item) => item.status), ["cancelled", "done"]);
});

test("a session left while its new instance waits for the old close is not opened again", async (t) => {
  const { faux, ctx, on, run, stop } = await session([], true);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => { t.mock.timers.reset(); release(); await stop(); });
  faux.setResponses([async () => { await gate; return finish({ n: 1 }); }] as any);
  await run({ async: true, script: `return await agent("go", { schema: ${NUM} });` });
  await until(() => faux.state.callCount === 1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await on.session_shutdown({ reason: "reload" }, ctx);
  t.mock.timers.tick(RELOAD_GRACE_MS);
  t.mock.timers.reset();
  await on.session_start({}, ctx);
  const waiting = run({ script: "return 1;" }), refused = assert.rejects(waiting, /runtime closed/);
  await wait(50);
  const left = on.session_shutdown({ reason: "new" }, ctx);
  release();
  await left;
  await refused;
  const { path } = databasePath(ctx, NAMESPACE);
  assert.equal((globalThis as any)[Symbol.for("pi-durable-extension.runtimes")].has(path), false, "no runtime holds the session's lock");
});
