import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { closeDurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { NAMESPACE, openWorkflowRuntime, runAgent, schemaErrors, Workflows, type Run } from "./agent.ts";

// Workers connect every server of the agent dir's mcp.json: the tests get an empty one, not the user's.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "agent-dir-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));

const SCHEMA = { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"], additionalProperties: false };
const finish = (result: any) => fauxAssistantMessage([fauxToolCall("finish", { result })], { stopReason: "toolUse" });

async function session() {
  const faux = fauxProvider(), model = faux.getModel(), sessionId = `memory-${crypto.randomUUID()}`;
  const registry = { getAll: () => [model], find: () => model, getProvider: () => undefined, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), stream: faux.provider.stream, streamSimple: faux.provider.streamSimple };
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "" }, modelRegistry: registry, model: { provider: model.provider, id: model.id }, thinkingLevel: "off" } as any;
  const runtime = await openWorkflowRuntime(ctx);
  const run: Run = { id: "r1", description: "d", cwd: process.cwd(), status: "running", start: { script: "", args: {}, startedAt: 0, seed: 1, model: { provider: model.provider, id: model.id }, thinking: "off", branchLength: 0 }, journal: [], phases: [], logs: [], agents: [] };
  await runtime.harness.commit(async (tx) => { (await tx.doc(Workflows)).runs.push(run); }, BACKGROUND_CONTEXT);
  let calls = 0;
  const agents = async () => (await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT))!.runs[0]!.agents;
  return { faux, ctx, runtime, agents, go: (spec: any, signal = new AbortController().signal, call = ++calls) => runAgent(ctx, runtime, "r1", call, { schema: SCHEMA, ...spec }, signal), close: () => closeDurableRuntime(ctx, NAMESPACE) };
}

test("schemaErrors checks a plain JSON Schema and refuses one that is no object", () => {
  assert.deepEqual(schemaErrors(SCHEMA, { n: 2 }), []);
  assert.match(schemaErrors(SCHEMA, { n: 0 }).join("\n"), /\/n: .*>= 1/);
  assert.match(schemaErrors(SCHEMA, { n: 1, x: 1 }).join("\n"), /additional properties/);
  assert.match(schemaErrors(SCHEMA, {}).join("\n"), /required properties n/);
  assert.throws(() => schemaErrors("string", 1), /schema must be a JSON Schema object/);
});

test("an agent resolves with what it passed to finish, and a mismatch goes back to the model to retry", async () => {
  const { faux, go, agents, close } = await session();
  const seen: string[] = [];
  faux.setResponses([finish({ n: 0 }), (context: any) => { seen.push(JSON.stringify(context.messages)); return finish({ n: 3 }); }] as any);
  const done = await go({ prompt: "count" });
  assert.deepEqual(done.output, { n: 3 });
  assert.match(seen[0]!, /does not match the schema/);
  const [agent] = await agents();
  assert.equal(agent!.status, "done");
  assert.deepEqual(agent!.output, { n: 3 });
  await close();
});

test("an agent that ends without finish gets one reminder turn, then fails", async () => {
  const { faux, go, agents, close } = await session();
  const prompts: string[] = [];
  faux.setResponses([fauxAssistantMessage("done, no finish"), (context: any) => { prompts.push(JSON.stringify(context.messages.at(-1))); return finish({ n: 1 }); }] as any);
  assert.deepEqual((await go({ prompt: "p" })).output, { n: 1 });
  assert.match(prompts[0]!, /without calling finish/);
  faux.setResponses([fauxAssistantMessage("no"), fauxAssistantMessage("still no")]);
  await assert.rejects(go({ prompt: "q" }), /ended without calling finish/);
  const failed = (await agents()).at(-1)!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /ended without calling finish/);
  await close();
});

test("a follow-up turn keeps the conversation and needs its own finish", async () => {
  const { faux, go, agents, close } = await session();
  faux.setResponses([finish({ n: 1 }), (context: any) => { assert.match(JSON.stringify(context.messages), /first prompt/); return finish({ n: 2 }); }] as any);
  const first = await go({ prompt: "first prompt" });
  const second = await go({ prompt: "second prompt", handle: first.handle });
  assert.equal(second.handle, first.handle);
  assert.deepEqual(second.output, { n: 2 });
  assert.equal((await agents()).length, 1, "no second conversation");
  await close();
});

test("a bad model, tool or schema starts no conversation", async () => {
  const { go, agents, ctx, close } = await session();
  await assert.rejects(go({ prompt: "p", tools: ["nope"] }), /Tools must be selected from/);
  await assert.rejects(go({ prompt: "p", schema: "x" }), /schema must be a JSON Schema object/);
  ctx.modelRegistry.hasConfiguredAuth = () => false;
  await assert.rejects(go({ prompt: "p", model: "a/b" }), /Model is unknown or unauthenticated: a\/b/);
  assert.equal((await agents()).length, 0);
  await close();
});

test("aborting the signal aborts the agent's conversation and marks it failed", async () => {
  const { faux, go, agents, close } = await session();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })], { stopReason: "toolUse" })]);
  const controller = new AbortController();
  const pending = go({ prompt: "p" }, controller.signal);
  const settled = assert.rejects(pending, /abort/i);
  while (!(await agents()).length) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 300));
  controller.abort();
  await settled;
  assert.equal((await agents())[0]!.status, "failed");
  await close();
});

test("a call id that already has its agent reattaches instead of creating a conversation", async () => {
  const { faux, go, agents, close } = await session();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.5" })], { stopReason: "toolUse" }), finish({ n: 4 })]);
  const first = go({ prompt: "p" }, undefined, 7);
  while (!(await agents())[0]?.submissionId) await new Promise((resolve) => setTimeout(resolve, 5));
  // What a replayed script does: it issues the same call again while the agent is still running.
  const again = go({ prompt: "p" }, undefined, 7);
  assert.deepEqual((await Promise.all([first, again])).map((done) => done.output), [{ n: 4 }, { n: 4 }]);
  assert.deepEqual(await go({ prompt: "p" }, undefined, 7).then((done) => done.output), { n: 4 }, "a finished call returns its output");
  const stored = await agents();
  assert.equal(stored.length, 1, "one conversation");
  assert.equal(stored[0]!.call, 7);
  await close();
});
