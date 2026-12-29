import { Type } from "typebox";
import { Value } from "typebox/value";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type CompactionSettings, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configure, defineDoc, defineExtension, defineSignal, defineTool, type ConversationId, type Extension, type SubmissionId, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { searchTools } from "@minhtri2710/pi-durable-shared/search-tools";
import { workerMcp } from "@minhtri2710/pi-durable-shared/mcp-tools";
import { workerCodemode, type WorkerCodemode } from "@minhtri2710/pi-durable-shared/worker-codemode";
import { guards } from "@minhtri2710/pi-durable-shared/guards-host";
import { resolveModel } from "@minhtri2710/pi-durable-shared/model";
import { fallbackModel, isTransientModelError, readLevels, reportModelFallback, reservePick, resolveLevel, TASK_LEVELS, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { preview } from "@minhtri2710/pi-durable-shared/status";
import { projectRulesBlock, workerAgentOptions } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { offeredWorkerTool, selectWorkerTools } from "@minhtri2710/pi-durable-shared/worker-tools";
import { getDurableRuntime, isOpen, syncRuntimeModels, workerCodingTools, type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { createWorktree } from "@minhtri2710/pi-durable-shared/worktree";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
// The published meta-schemas, by $schema: Pi supplies no typebox/schema to extensions.
import META from "./meta-schemas.json" with { type: "json" };

export const NAMESPACE = "pi-workflow";
const MAX_CAUSE = 500;
/** Header and environment names whose values are credentials. */
const SECRET_NAME = /authorization|cookie|key|secret|token|password/i;
/** Credentials this process has read: a renewed key still has to be redacted from what an earlier request left. */
const credentials = processState("pi-workflow.credentials", () => new Set<string>());
/** The models whose credentials were read: a text of any other cannot be redacted. */
const readable = processState("pi-workflow.credential-models", () => new Set<string>());
/** Reads what the session sends to `model` now. False when they were never read. */
export async function readCredentials(registry: ExtensionContext["modelRegistry"], model: { provider: string; modelId: string } | undefined) {
  if (!model) return false;
  const spec = `${model.provider}/${model.modelId}`;
  // A registry that throws is one that cannot tell: the agent keeps its own reason to fail.
  const auth = await (async () => { const found = registry.find(model.provider, model.modelId); return found ? await registry.getApiKeyAndHeaders(found) : undefined; })().catch(() => undefined);
  if (!auth?.ok) return readable.has(spec);
  readable.add(spec);
  const named = Object.entries({ ...auth.headers, ...auth.env }).flatMap(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" ? [value.replace(/^(Bearer|Basic|Token) /i, "")] : []);
  // A shorter value is a placeholder of a local server, and replacing it would garble the message.
  for (const secret of [auth.apiKey, ...named]) if (secret && secret.length >= 8) credentials.add(secret);
  return true;
}
/** `text` without the credentials read so far, the longest first: one value may hold another. A provider may echo them in its error. */
export const redact = (text: string) => [...credentials].sort((a, b) => b.length - a.length).reduce((out, secret) => out.replaceAll(secret, "<redacted>"), text);
/** `read`, given up when `signal` aborts: a registry read cannot be stopped, and may never return. */
function unlessAborted<T>(read: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const give = () => reject(signal.reason);
    signal.addEventListener("abort", give, { once: true });
    void read.then(resolve, reject).finally(() => signal.removeEventListener("abort", give));
    if (signal.aborted) give();
  });
}
/** The limit of one stored result. */
export const MAX_ENTRY_BYTES = 1024 * 1024;
export const DEFAULT_TOOLS = ["read", "grep", "find", "bash"];
/** An agent's tools when it names none: `DEFAULT_TOOLS`, and `skill_search` while a loaded worker extension (pi-config) offers it. */
export function defaultAgentTools(): string[] {
  return offeredWorkerTool("skill_search") ? [...DEFAULT_TOOLS, "skill_search"] : [...DEFAULT_TOOLS];
}

/** `call` is the VM call id of the agent's current turn and `submissionId` that turn's submission: what a resumed
 * run reattaches by. `label` is its role, else its clipped prompt. `worktree` is the git worktree a `workspace:
 * "branch"` agent works in, kept for the caller to merge and remove. */
export type AgentRecord = {
  id: string;
  conversationId: number;
  call: number;
  submissionId?: number; /** The current submission is the one reminder turn after a turn that ended without finish: a replay never adds another. */ reminded?: boolean;
  phase?: string;
  label: string;
  schema: JsonValue;
  status: "running" | "done" | "failed";
  output?: JsonValue;
  error?: string;
  worktree?: { path: string; branch: string }; /** Models the current turn failed on with a transient error and left for the next of their levels. */ attemptedModels?: string[]
};
/** What the VM needs to run the script again: the same script, args, start time and seed, and the VM it ran on. The model and thinking level are the session's at the start, for agents that name none. */
export type RunStart = {
  script: string; /** The named workflow the script was read from at the start; the script is that snapshot, so a replay runs what was approved. */ name?: string;
  args: JsonValue;
  startedAt: number;
  seed: number;
  model?: { provider: string; id: string };
  thinking: ModelThinkingLevel;
  /** The session's leaf at the start: the branch the run belongs to. */
  anchor: string | null;
  fingerprint?: string
};
/** A host call's answer, stored before the VM gets it; the journal in order is the results a replay delivers. */
export type JournalEntry = { id: number; name: string; at: number; outcome: { ok: true; value: JsonValue } | { ok: false; message: string } };
export type Run = {
  id: string;
  description: string;
  cwd: string;
  status: "running" | "done" | "failed" | "cancelled";
  start: RunStart;
  journal: JournalEntry[];
  phases: string[];
  logs: string[];
  agents: AgentRecord[];
  codemode?: WorkerCodemode;
  compaction?: CompactionSettings;
  result?: JsonValue;
  output?: string;
  error?: string;
  async?: boolean;
  notified?: boolean
};
export type WorkflowsState = { runs: Run[] } & Record<string, JsonValue>;
export const Workflows = defineDoc<WorkflowsState>({ kind: "workflow.runs", version: 1, scope: "session", initial: () => ({ runs: [] }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32 });

/** The validation errors of `value` against the JSON Schema `schema`, one line each; empty when it matches. A schema that cannot be checked throws. */
export function schemaErrors(schema: unknown, value: unknown): string[] {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) throw new Error("schema must be a JSON Schema object");
  try { return [...Value.Errors(schema as object, value)].slice(0, 10).map((error) => `${error.instancePath || "(root)"}: ${error.message}`); }
  catch (error) { throw new Error(`schema cannot be checked: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Refuses a schema that is not valid JSON Schema (draft 2020-12, or the draft its $schema names): Value.Errors ignores a keyword it does not know, such as type "int", and would accept any result. */
export function checkSchema(schema: JsonValue) {
  schemaErrors(schema, null);
  const { $schema } = schema as { $schema?: unknown }, drafts = META as Record<string, object>;
  const draft = typeof $schema === "string" ? drafts[$schema] ?? drafts[`${$schema}#`] : undefined;
  // Value.Errors enforces the tuples of older drafts too, whose items is a list: they are checked as today's prefixItems and items.
  const current = JSON.parse(JSON.stringify(schema), (_key, value) => {
    if (!Array.isArray(value?.items) || value.prefixItems !== undefined) return value;
    const { items, additionalItems, ...rest } = value;
    return { ...rest, prefixItems: items, ...(additionalItems === undefined ? {} : { items: additionalItems }) };
  });
  const latest = META["https://json-schema.org/draft/2020-12/schema"];
  const problems = draft && draft !== latest ? schemaErrors(draft, schema) : schemaErrors(latest, current);
  if (problems.length) throw new Error(`schema cannot be checked: ${problems.join("; ")}`);
}

const FinishSchema = Type.Object({ result: Type.Any({ description: "The result; it must match the JSON Schema in your instructions" }) });
/** Ends a workflow agent's turn: the result is validated against the schema stored for the calling agent, and a mismatch is returned to the model to retry. */
const finish = defineTool({
  name: "finish",
  description: "Return your final result to the workflow script. result must match the JSON Schema given in your instructions; on a mismatch the errors come back and you call finish again. Call it once, when done.",
  parameters: FinishSchema,
  async execute(args, api, context) {
    const problem = await api.commit(async (tx) => {
      const agent = (await tx.doc(Workflows)).runs.flatMap((run) => run.status === "running" ? run.agents : []).find((item) => item.conversationId === api.conversationId);
      if (agent?.status !== "running") return "No workflow turn is waiting for a result.";
      // Measured as the script's call stores it, so what is kept here never fails there.
      const bytes = Buffer.byteLength(JSON.stringify({ ok: true, value: { handle: agent.id, output: args.result } }));
      if (bytes > MAX_ENTRY_BYTES) return `result is ${bytes} bytes as stored, over the ${MAX_ENTRY_BYTES} limit of one stored result. Call finish again with a shorter one.`;
      const errors = schemaErrors(JSON.parse(JSON.stringify(agent.schema)), args.result);
      if (errors.length) return `result does not match the schema:\n${errors.join("\n")}`;
      agent.output = args.result;
      agent.status = "done";
    }, context);
    return problem ? { output: [{ type: "text", text: problem }], isError: true } : { output: [{ type: "text", text: "Result accepted." }], control: { terminate: true } };
  },
}) as ToolRegistration;
export const workflowExtension = defineExtension({ name: "pi-workflow", tools: [finish] }) as Extension<ToolRegistration>;


/** Sessions that ended (not a reload): a runtime open that was connecting meanwhile must not bring its claims back. */
export const ended = processState("pi-workflow.ended", () => new Set<string>());
/** Opens the runtime and tells pi-guards its harness, so a worker's flagged command is prompted for; the same
 * harness again changes nothing there. A session that ended, or a runtime closing, while it opened is not told to
 * pi-guards, which shutdown already told it closed. */
export async function openWorkflowRuntime(ctx: ExtensionContext): Promise<DurableRuntime> {
  const [mcp, coding] = await Promise.all([workerMcp(getAgentDir()), workerCodingTools()]);
  const runtime = await getDurableRuntime(ctx, NAMESPACE, [
    coding,
    searchTools(getAgentDir()),
    ...mcp.extensions,
    workerCodemode(),
    workflowExtension,
    // The empty prefix matches all: scripts, the host and compaction write a worker's user messages, never the human, and any may carry another agent's output.
    ...(guards()?.extensions("workflow", { untrustedPrefixes: [""] }) ?? [])
  ] as Extension<ToolRegistration>[]);
  if (!ended.has(ctx.sessionManager.getSessionId()) && isOpen(ctx, NAMESPACE, runtime)) guards()?.opened("workflow", runtime.harness, defineSignal);
  return runtime;
}

export type AgentSpec = {
  prompt: string;
  schema?: JsonValue;
  handle?: string;
  tools?: string[];
  model?: string;
  level?: TaskLevel;
  thinking?: ModelThinkingLevel;
  instructions?: string;
  cwd?: string;
  role?: string;
  workspace?: "inherit" | "branch"
};

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const git = (args: readonly string[], options: { cwd: string; signal?: AbortSignal }) =>
  execFileAsync("git", args, { encoding: "utf8", timeout: GIT_TIMEOUT_MS, ...options });
/** The worktree a crash left between its creation and the agent record that names it: found by its branch, so a replay reuses it rather than creating it twice. */
async function existingWorktree(cwd: string, branch: string, signal?: AbortSignal) {
  const here = await realpath(cwd), run = async (...args: string[]) => (await git(args, { cwd: here, signal })).stdout;
  const top = (await run("rev-parse", "--show-toplevel")).trim();
  const path = (await run("worktree", "list", "--porcelain")).split("\n\n").map((block) => block.split("\n")).find((lines) => lines.includes(`branch refs/heads/${branch}`))?.find((line) => line.startsWith("worktree "))?.slice(9);
  return path ? { cwd: join(path, relative(top, here)), path, branch } : undefined;
}
/** A new git worktree and branch for agent `agentId` of run `runId`, in the repository of `cwd`, as teamwork names them: `workflow/<run>-<agent>`. */
async function branchWorkspace(cwd: string, runId: string, agentId: string, signal?: AbortSignal) {
  const name = `${runId}-${agentId}`;
  try { return await createWorktree(cwd, "workflow", name, ' (use workspace: "inherit")'); }
  catch (error) { const found = await existingWorktree(cwd, `workflow/${name}`, signal).catch(() => undefined); if (found) return { ...found, undo: async () => {} }; throw error; }
}
/** One agent created at a time per run, so a new agent's id is known before its conversation exists, and names its worktree. Process-wide, as the runs are. */
const creating = processState("pi-workflow.creating", () => new Map<string, Promise<unknown>>());
function serially<T>(runId: string, work: () => Promise<T>): Promise<T> {
  const next = (creating.get(runId) ?? Promise.resolve()).catch(() => {}).then(work);
  const tail = next.catch(() => {});
  creating.set(runId, tail);
  void tail.then(() => { if (creating.get(runId) === tail) creating.delete(runId); });
  return next;
}
/** Checks a new agent's role and workspace options; a wrong one fails the call before anything starts. */
export function checkAgentOptions(spec: Pick<AgentSpec, "role" | "workspace" | "cwd" | "level">) {
  if (spec.level !== undefined && !(TASK_LEVELS as readonly unknown[]).includes(spec.level)) throw new Error(`agent: level must be one of ${TASK_LEVELS.join(", ")}`);
  if (spec.role !== undefined && (typeof spec.role !== "string" || spec.role.trim().length < 1 || spec.role.length > 80)) throw new Error("agent: role must be a string of 1 to 80 characters");
  if (spec.workspace !== undefined && spec.workspace !== "inherit" && spec.workspace !== "branch") throw new Error('agent: workspace must be "inherit" or "branch"');
  if (spec.workspace !== undefined && spec.cwd !== undefined) throw new Error("agent: give workspace or cwd, not both");
}

/** The session's project: its git checkout and that repository's worktrees, else only `cwd`. A registered worktree path counts only while it is a checkout of this repository. */
async function projectDirs(cwd: string, signal?: AbortSignal) {
  const out = (dir: string, ...args: string[]) => git(args, { cwd: dir, signal }).then((done) => done.stdout, () => "");
  const path = (text: string) => text.replace(/\n$/, "");
  const [top, common, trees] = await Promise.all([
    out(cwd, "rev-parse", "--show-toplevel"),
    out(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    out(cwd, "worktree", "list", "--porcelain", "-z")
  ]);
  const worktrees = await Promise.all(trees.split("\0").filter((field) => field.startsWith("worktree ")).map(async (field) => {
    const dir = await realpath(field.slice(9)).catch(() => undefined);
    // Compared whole: a path may hold any character, so the two lines are not split.
    return dir !== undefined && await out(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir") === `${dir}\n${common}` ? dir : undefined;
  }));
  const own = await Promise.all([cwd, path(top)].filter(Boolean).map((dir) => realpath(dir).catch(() => undefined)));
  return [...own, ...worktrees].filter((dir) => dir !== undefined);
}
const within = (root: string, dir: string) => { const path = relative(root, dir); return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path); };
/** Which folder a path leads to now: its real path, device and inode. Undefined when none. */
const folderAt = async (path: string) => {
  try {
    const real = await realpath(path), { dev, ino } = await stat(real, { bigint: true });
    return { real, id: `${real}\0${dev}:${ino}` };
  } catch { return undefined; }
};
/** The answers about folders outside the project, by run, then one question per folder. Process-wide, as the runs are. */
const outside = processState("pi-workflow.outside", () => new Map<string, Map<string, Promise<boolean>>>());
export const forgetAnswers = (runId: string) => { outside.delete(runId); };
const OUTSIDE_CHOICES = ["No", "Yes, for this workflow run"];
/** The folder of an agent's `cwd`, links resolved. One outside the session's project is asked about, also when the script was allowed for the session; without a UI it runs as asked. */
async function agentDirectory(ctx: ExtensionContext, runId: string, run: Run, cwd: string, label: string, signal: AbortSignal) {
  const folder = await folderAt(resolve(run.cwd, cwd));
  if (!folder) throw new Error(`agent: cwd ${cwd} does not exist`);
  if (!ctx.hasUI || (await projectDirs(run.cwd, signal)).some((root) => within(root, folder.real))) return folder;
  signal.throwIfAborted();
  const answers = outside.get(runId) ?? new Map<string, Promise<boolean>>();
  outside.set(runId, answers);
  let answer = answers.get(folder.id);
  if (!answer) {
    // "No" is first: a question that opens while the person types must not be answered yes by their Enter.
    answer = ctx.ui.select(
      `Run a workflow agent outside this project?\n\nDirectory: ${JSON.stringify(folder.real)}\nSession's folder: ${JSON.stringify(run.cwd)}\nAgent: ${JSON.stringify(label)} of workflow ${runId}`,
      [...OUTSIDE_CHOICES],
      { signal, blockedKind: "permission" }
    ).then((choice) => choice === OUTSIDE_CHOICES[1]);
    answers.set(folder.id, answer);
  }
  const allowed = await answer;
  signal.throwIfAborted();
  if (!allowed) throw new Error(`agent: the user declined to run an agent in ${folder.real}, which is outside the session's project`);
  return folder;
}

/** Marks the host's own notes to a worker. */
const REMINDER_PREFIX = "[workflow] ";
const FINISH_RULE =
  "Your result goes to a script, not to a person: end every turn, also a later one in this conversation, by" +
    " calling the finish tool once with {result}, and result must match the JSON Schema given for that turn, else the" +
    " one below. If finish returns errors, fix the result and call it again. Text outside finish is discarded.";
const runningRun = async (tx: Tx, runId: string) => {
  const run = (await tx.doc(Workflows)).runs.find((item) => item.id === runId);
  if (run?.status !== "running") throw new Error("The workflow run is not running");
  return run;
};
const agentIn = (run: Run, agentId: string) => {
  const agent = run.agents.find((item) => item.id === agentId);
  if (!agent) throw new Error(`Unknown agent handle ${agentId}`);
  return agent;
};

/**
 * Runs the turn of a worker agent of run `runId` that the VM call `call` asks for, and resolves with what it passed to
 * finish. Without `spec.handle` it creates an ownerless conversation; with one it admits a follow-up in that agent's
 * conversation, which needs its own finish. A turn that ends without finish gets one reminder turn, then fails; a replay that
 * reattaches to the reminder turn does not remind again. Aborting
 * `signal` aborts the conversation. A call that already has its agent record, because the run was replayed after a
 * restart, reattaches to it: a finished turn returns its output, a running one is waited for, not started again.
 */
export async function runAgent(ctx: ExtensionContext, runtime: DurableRuntime, runId: string, call: number, spec: AgentSpec, signal: AbortSignal): Promise<{ handle: string; output: JsonValue }> {
  signal.throwIfAborted();
  // Anything else would be stored as a user message the worker's requests cannot read.
  if (typeof spec.prompt !== "string") throw new Error("agent: prompt must be a string");
  if (spec.schema !== undefined) checkSchema(spec.schema);
  const runOf = async () => (await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT))?.runs.find((item) => item.id === runId);
  const existing = (await runOf())?.agents.find((item) => item.call === call);
  if (existing?.status === "done") return { handle: existing.id, output: existing.output as JsonValue };
  if (existing?.status === "failed") throw new Error(existing.error ?? `Agent ${existing.id} failed`);
  let agentId = existing?.id ?? spec.handle;
  // Gives back the level's load slot of an agent whose first turn is never admitted.
  let release: (() => void) | undefined;
  if (agentId === undefined) {
    if (spec.schema === undefined) throw new Error("A new agent needs a schema for its result");
    checkAgentOptions(spec);
    const started = await runOf();
    if (started?.status !== "running") throw new Error("The workflow run is not running");
    const session = started.start.model;
    if (!session) throw new Error("Select a Pi model before starting a workflow agent");
    const label = spec.role?.trim() ?? preview(spec.prompt), schema = spec.schema;
    const folder = spec.cwd === undefined ? undefined : await agentDirectory(ctx, runId, started, spec.cwd, label, signal);
    // Validate tools before resolveLevel so an invalid tool list never reserves a pick load slot.
    // A named model over the level's least busy available one over the session's at the run's start; the agent's conversation keeps it, so a replay reattaches without resolving again.
    const picked = await selectWorkerTools(spec.tools ?? defaultAgentTools(), getAgentDir());
    signal.throwIfAborted();
    const level = spec.model ? undefined : resolveLevel(ctx.modelRegistry, spec.level, undefined, { reserve: false });
    release = level && reservePick(level.spec);
    try {
      const model = resolveModel(ctx.modelRegistry, spec.model ?? level?.spec ?? `${session.provider}/${session.id}`);
      const thinkingLevel = spec.thinking ?? level?.thinking;
      agentId = await serially(runId, async () => {
        const run = await runOf();
        if (run?.status !== "running") throw new Error("The workflow run is not running");
        const id = `a${run.agents.length + 1}`;
        const tree = spec.workspace === "branch" ? await branchWorkspace(run.cwd, runId, id, signal) : undefined;
        try {
          const cwd = tree?.cwd ?? folder?.real ?? run.cwd;
          // Static prefix first (project rules, shared finish rule) so parallel() agents share a cacheable prompt prefix.
          const instructions = [projectRulesBlock(cwd, getAgentDir()), FINISH_RULE, spec.instructions, `Result JSON Schema:\n${JSON.stringify(spec.schema)}`].filter(Boolean).join("\n\n");
          const agent = await workerAgentOptions(runtime, {
            model,
            thinkingLevel: thinkingLevel ?? run.start.thinking,
            cwd,
            agentDir: getAgentDir(),
            compaction: run.compaction,
            codemode: run.codemode,
            tools: picked,
            extraTools: [finish],
            instructions
          });
          // Checked last: the folder that was shown, or found inside the project, is the one the agent is made for.
          if (folder && (await folderAt(folder.real))?.id !== folder.id) throw new Error(`agent: cwd ${folder.real} changed after it was checked, so the agent did not run`);
          await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent, init: async (tx, conversationId) => {
            signal.throwIfAborted();
            const live = await runningRun(tx, runId);
            live.agents.push({ id, conversationId, call, ...(live.phases.length ? { phase: live.phases.at(-1) } : {}), label, schema, status: "running", ...(tree ? { worktree: { path: tree.path, branch: tree.branch } } : {}) });
          } }, BACKGROUND_CONTEXT);
        } catch (error) { await tree?.undo(); throw error; }
        return id;
      });
    } catch (error) { release?.(); throw error; }
  }
  const settleFailed = (error: unknown) => runtime.harness.commit(async (tx) => {
    const run = (await tx.doc(Workflows)).runs.find((item) => item.id === runId), agent = run?.agents.find((item) => item.id === agentId);
    if (agent?.call === call && agent.status === "running") { agent.status = "failed"; agent.error = error instanceof Error ? error.message : String(error); }
  }, BACKGROUND_CONTEXT).catch(() => {});
  try {
    const snapshot = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
    const known = snapshot?.runs.find((item) => item.id === runId)?.agents.find((item) => item.id === agentId);
    if (!known) throw new Error(`Unknown agent handle ${agentId}`);
    const conversation = await runtime.harness.conversation(known.conversationId as ConversationId, BACKGROUND_CONTEXT);
    if (!conversation) throw new Error("Durable agent records are missing");
    /**
     * After a turn failed on its model with a transient error: in one commit, the agent's conversation moves to the next
     * model of the levels that list its model (`fallbackModel`), skipping those the turn tried, and a continue reruns the
     * turn there (the failed answer is not in the model context), as the agent's current submission, so a replay
     * reattaches to it. The models tried when none is left, or undefined when the model is in no level. The session that
     * runs the workflow hears of either once the commit holds.
     */
    const switchModel = async (failure: string, shown: string): Promise<{ submissionId: SubmissionId } | { attempted: string[] } | undefined> => {
      syncRuntimeModels(runtime, ctx.modelRegistry);
      const ref = (await conversation.agent(BACKGROUND_CONTEXT)).model;
      if (!ref) return undefined;
      const switched: { from: string; to: string; submissionId: SubmissionId } | { from: string; attempted: string[] } | undefined = await conversation.commit(async (tx) => {
        const agent = agentIn(await runningRun(tx, runId), agentId!);
        if (agent.status !== "running") return undefined;
        const spec = `${ref.provider}/${ref.modelId}`, levels = readLevels();
        if (!TASK_LEVELS.some((level) => levels[level]?.some((entry) => entry.model === spec))) return undefined;
        const attempted = [...new Set([...(agent.attemptedModels ?? []), spec])];
        const next = fallbackModel(levels, ctx.modelRegistry, ref, attempted, failure);
        agent.attemptedModels = attempted;
        if (!next) return { from: spec, attempted };
        const admitted = await conversation.admit(tx, { type: "continue" });
        await configure(tx, conversation.id, { model: { provider: next.provider, modelId: next.modelId }, ...(next.thinking ? { thinkingLevel: next.thinking } : {}) });
        agent.submissionId = admitted;
        return { from: spec, to: next.spec, submissionId: admitted };
      }, BACKGROUND_CONTEXT);
      if (switched)
        reportModelFallback({
          sessionId: runtime.sessionId,
          worker: `workflow ${runId} agent ${agentId} (${known.label})`,
          from: switched.from,
          reason: shown,
          ...("to" in switched ? { to: switched.to } : { tried: switched.attempted })
        });
      return switched;
    };
    const readOwn = () => unlessAborted((async () => readCredentials(ctx.modelRegistry, (await conversation.agent(BACKGROUND_CONTEXT)).model))(), signal);
    // Waits for a submission to settle, then reads what the agent stored: its output when it called finish, else nothing.
    // A turn that failed on its model for a while goes on, on the next model of its levels, until none is left.
    // `unread`: the credentials were not read before this request was admitted: it is reattached, or moved to another model.
    const settle = async (submissionId: SubmissionId, unread = false): Promise<{ output: JsonValue } | undefined> => {
      const submission = await runtime.harness.submission(submissionId, BACKGROUND_CONTEXT);
      if (!submission) throw new Error("Durable agent records are missing");
      const abort = () => void conversation.abort(BACKGROUND_CONTEXT).catch(() => {});
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      let settled;
      try {
        // Read while the request runs too, not only after a failure: the key may be renewed in between. A reattached request is already out.
        if (unread) await readOwn();
        settled = await submission.wait(BACKGROUND_CONTEXT);
      } finally { signal.removeEventListener("abort", abort); }
      signal.throwIfAborted();
      const current = (await runOf())?.agents.find((item) => item.id === agentId);
      if (current?.call !== call) throw new Error(`Agent ${agentId} has moved on to another turn`);
      if (current.status === "done") return { output: current.output as JsonValue };
      // No reminder for a turn the model failed: it would only fail again.
      if (settled.status !== "unanswered" || settled.reason !== "model_error") return undefined;
      const raw = `${settled.reason}${settled.detail !== undefined ? `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}` : ""}`;
      const full = await readOwn() ? redact(raw)
        : `${settled.reason}: the provider's error is left out, as its credentials could not be read to redact it; check the sign-in or API key of provider ${(await conversation.agent(BACKGROUND_CONTEXT)).model?.provider}`;
      // The switch reads a reset time from the whole text and keeps only that; what is shown is redacted and one short line.
      const switched = isTransientModelError(settled.reason, settled.detail) ? await switchModel(raw, full) : undefined;
      const cause = preview(full, MAX_CAUSE);
      if (switched && "submissionId" in switched) return await settle(switched.submissionId, true);
      if (switched)
        throw new Error(
          `Agent ${agentId} failed on its model: ${cause}; models tried: ${switched.attempted.join(", ")}, and no other model of their levels is left`);
      throw new Error(`Agent ${agentId} ended without calling finish: ${cause}`);
    };
    // One turn: stores that the agent waits for a result, for which call and submission, and admits the input in the same commit.
    const turn = async (text: string, followUp: boolean, reminder = false) => {
      await readOwn();
      const submissionId = await conversation.commit(async (tx) => {
        signal.throwIfAborted();
        const agent = agentIn(await runningRun(tx, runId), agentId!);
        if (followUp && agent.status === "running") throw new Error(`Agent ${agentId} is still running a turn`);
        if (followUp && spec.schema !== undefined) agent.schema = spec.schema;
        agent.status = "running";
        agent.call = call;
        if (reminder) agent.reminded = true; else { delete agent.reminded; delete agent.attemptedModels; }
        delete agent.output;
        delete agent.error;
        const admitted = await conversation.admit(tx, { type: "input", content: text });
        agent.submissionId = admitted;
        return admitted;
      }, BACKGROUND_CONTEXT);
      // Admitted: the conversation's own requests take the slot over.
      release = undefined;
      return await settle(submissionId);
    };
    const first = await (existing?.submissionId !== undefined
      ? settle(existing.submissionId as SubmissionId, true)
      : turn(
          spec.handle !== undefined && spec.schema !== undefined
            ? `${spec.prompt}\n\n${REMINDER_PREFIX}Result JSON Schema for this turn:\n${JSON.stringify(spec.schema)}`
            : spec.prompt,
          spec.handle !== undefined));
    const finished = first ?? (existing?.reminded ? undefined : await turn(`${REMINDER_PREFIX}You ended your turn without calling finish. Call finish now with a result that matches the schema.`, false, true));
    if (!finished) throw new Error(`Agent ${agentId} ended without calling finish`);
    return { handle: agentId!, output: finished.output };
  } catch (error) {
    release?.();
    await settleFailed(signal.aborted ? new Error("Aborted") : error);
    throw error;
  }
}
