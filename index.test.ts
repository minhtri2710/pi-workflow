import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { closeDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { NAMESPACE } from "./agent.ts";
import { APPROVAL_CHOICES, approvalOf, docOf, runWorkflowPrompt, workflowsDir } from "./index.ts";
import { AGENT_DIR, finish, NUM, wait, until, session, SLEEPING } from "./test-session.ts";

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
  for (const [key, value] of [["types", '"user"'], ["tools", "{}"]]) {
    const refused = await run({ script: `return await trajectory({ ${key}: ${value} });` });
    assert.match(refused.details.error ?? "", new RegExp(`trajectory: ${key} must be an array of strings`));
  }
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
