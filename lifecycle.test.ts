import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { MAX_ENTRY_BYTES, NAMESPACE, openWorkflowRuntime, Workflows } from "./agent.ts";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { closeDurableRuntime, getDurableRuntime, isOpen } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { databasePath } from "@minhtri2710/pi-durable-shared/session-store";
import { APPROVAL_CHOICES, paneSource, widgetLines, workflowsDir } from "./index.ts";
import { finish, NUM, wait, until, session, SLEEPING } from "./test-session.ts";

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
