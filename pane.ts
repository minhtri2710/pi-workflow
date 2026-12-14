import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { openApprovalPane, type PaneRow } from "@minhtri2710/pi-durable-shared/approval-pane";
import type { AgentRecord, Run } from "./agent.ts";

/** A parked pi-guards call, as the pane needs it: whose conversation made it, its task id and its command. */
export type Parked = { taskId: number; conversationId: number; command: string; reason: string };
/** The pane's row ids: `run:<run id>` and `agent:<run id>/<agent id>`. */
export const RUN_ROW = "run:", AGENT_ROW = "agent:";
/** A row: a run, or one of its agent cards under it. Only a running run is active, so x cancels a run and never a single agent. */
export type WorkflowRow = PaneRow & { kind: "run" | "agent"; runId: string; agentId?: string; cwd: string };
export type WorkflowPaneSource = {
  load(): Promise<{ runs: readonly Readonly<Run>[]; parked: readonly Parked[] }>;
  /** Calls `listener` when the runs or the parked calls change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /**
   * Shows an agent's durable conversation, oldest entry first, as text through `show` now and after each commit that
   * changes it, or why it cannot; returns the stop. The pane keeps one open, for the selected agent.
   */
  watchTranscript(conversationId: number, show: (update: { lines: string[] } | { error: unknown }) => void): () => void;
  /** Absent without pi-guards: the pane then shows parked calls but cannot answer them. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  cancel(runId: string): Promise<void>;
};
type View = { runs: readonly Readonly<Run>[]; parked: readonly Parked[] };
type Tone = "accent" | "success" | "error" | "warning" | "muted" | "dim" | "text";
export type CardLine = { tone: Tone; text: string };

const MARK = { running: "\u25cf", done: "\u2713", failed: "\u2717", cancelled: "\u25cb" } as const;
/** Runs the pane lists: the newest this many, and any older one still running. */
export const PANE_RUNS = 10;
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** The calls parked by an agent's conversation; a finished agent has none. */
const parkedOf = (agent: Readonly<AgentRecord>, parked: readonly Parked[]) => agent.status === "running" ? parked.filter((call) => call.conversationId === agent.conversationId) : [];

/**
 * The pane's rows, newest run first: each run, then its agent cards. A parked call belongs to the card of the agent that
 * made it, so a/d answer it there and the pane counts it once; the run's mark shows that one of its agents waits.
 */
export function workflowRows(runs: readonly Readonly<Run>[], parked: readonly Parked[]): WorkflowRow[] {
  const shown = [...runs].reverse().filter((run, index) => run.status === "running" || index < PANE_RUNS);
  return shown.flatMap((run) => {
    const running = run.status === "running";
    const agents = run.agents.map((agent): WorkflowRow => {
      const calls = running ? parkedOf(agent, parked).map(({ taskId, command }) => ({ taskId, command })) : [];
      const where = [agent.phase, agent.worktree ? `\u2387 ${agent.worktree.branch}` : undefined].filter(Boolean).join(" \u00b7 ");
      return { kind: "agent", id: `${AGENT_ROW}${run.id}/${agent.id}`, runId: run.id, agentId: agent.id, cwd: agent.worktree?.path ?? run.cwd, active: false, parked: calls, label: `   ${calls.length ? "!" : MARK[agent.status]} ${agent.id} ${clip(flat(agent.label), 60)}${where ? ` \u00b7 ${where}` : ""}` };
    });
    const waiting = agents.some((agent) => agent.parked.length);
    const done = run.agents.filter((agent) => agent.status === "done").length;
    const head: WorkflowRow = { kind: "run", id: `${RUN_ROW}${run.id}`, runId: run.id, cwd: run.cwd, active: running, parked: [], label: `${waiting ? "!" : MARK[run.status]} ${run.id} ${run.status} \u00b7 ${done}/${run.agents.length} agents \u00b7 ${clip(flat(run.description), 80)}` };
    return [head, ...agents];
  });
}

/** A run's detail: its status, error, phases, agents, worktrees, result, output and latest logs. Agent text is untrusted data. */
export function runCard(run: Readonly<Run>, parked: readonly Parked[] = []): CardLine[] {
  const lines: CardLine[] = [{ tone: "accent", text: `Workflow ${run.id} \u00b7 ${run.status}${run.async ? " \u00b7 async" : ""} \u00b7 ${run.description}` }];
  if (run.error) lines.push({ tone: "error", text: `Error: ${run.error}` });
  if (run.phases.length) lines.push({ tone: "muted", text: `Phases: ${run.phases.join(" \u2192 ")}` });
  lines.push({ tone: "muted", text: `Agents (select one for its card, transcript and parked calls):` });
  for (const agent of run.agents) lines.push({ tone: agent.status === "failed" ? "error" : agent.status === "done" ? "success" : "accent", text: `  ${MARK[agent.status]} ${agent.id} [${agent.status}]${agent.phase ? ` ${agent.phase}` : ""} ${agent.label}${agent.worktree ? ` \u00b7 branch ${agent.worktree.branch}` : ""}${run.status === "running" && parkedOf(agent, parked).length ? ` \u00b7 ${parkedOf(agent, parked).length} awaiting approval` : ""}` });
  if (run.result !== undefined) lines.push({ tone: "muted", text: "Result (untrusted data):" }, ...JSON.stringify(run.result, null, 2).split("\n").map((text) => ({ tone: "text" as const, text })));
  if (run.output) lines.push({ tone: "muted", text: "Script output (untrusted data):" }, ...run.output.split("\n").map((text) => ({ tone: "text" as const, text })));
  if (run.logs.length) lines.push({ tone: "muted", text: "Latest logs (untrusted data):" }, ...run.logs.slice(-20).map((text) => ({ tone: "dim" as const, text })));
  return lines;
}

/** An agent's card: role, phase, status, worktree, parked calls, its result or error, then its transcript. */
export function agentCard(run: Readonly<Run>, agent: Readonly<AgentRecord>, parked: readonly Parked[], transcript: readonly string[] | undefined): CardLine[] {
  const lines: CardLine[] = [
    { tone: "accent", text: `Agent ${agent.id} \u00b7 ${agent.label}` },
    { tone: agent.status === "failed" ? "error" : agent.status === "done" ? "success" : "accent", text: `Status: ${agent.status}${agent.phase ? ` \u00b7 phase ${agent.phase}` : ""} \u00b7 run ${run.id} (${run.status})` },
    { tone: "muted", text: agent.worktree ? `Worktree: branch ${agent.worktree.branch} at ${agent.worktree.path}` : `Directory: ${run.cwd}` },
  ];
  for (const call of run.status === "running" ? parkedOf(agent, parked) : []) lines.push({ tone: "warning", text: `workflow:${call.taskId} waits (${call.reason}): ${call.command}` });
  if (agent.error) lines.push({ tone: "error", text: `Error: ${agent.error}` });
  if (agent.output !== undefined) lines.push({ tone: "muted", text: "Result (untrusted data):" }, ...JSON.stringify(agent.output, null, 2).split("\n").map((text) => ({ tone: "text" as const, text })));
  lines.push({ tone: "muted", text: "Transcript (untrusted data):" });
  if (!transcript) lines.push({ tone: "dim", text: "Loading..." });
  else if (!transcript.length) lines.push({ tone: "dim", text: "No entries yet." });
  else lines.push(...transcript.flatMap((entry) => entry.split("\n")).map((text) => ({ tone: "text" as const, text })));
  return lines;
}

/**
 * /workflow pane: the shared approval pane over workflow runs and their agent cards. Selecting a run shows its summary;
 * selecting an agent loads its durable transcript. a/d answer the selected row's oldest parked pi-guards call; x then y
 * cancels a running run.
 */
export function openWorkflowPane(ctx: ExtensionContext, source: WorkflowPaneSource) {
  // One transcript watch, for the agent row the shared pane last loaded a detail for. Its first update answers that load;
  // each later one asks the pane to reload, through the listener it subscribed, and the load returns what the watch shows.
  type Watched = { id: string; update?: { lines: string[] } | { error: unknown }; ready: Promise<void>; stop: () => void };
  let watched: Watched | undefined, changed: (() => void) | undefined;
  const unwatch = () => { watched?.stop(); watched = undefined; };
  const watch = (id: string, conversationId: number) => {
    let ready!: () => void;
    const entry: Watched = { id, ready: new Promise((resolve) => { ready = resolve; }), stop: () => {} };
    watched = entry;
    // A stop releases a load still waiting for the first update; the pane drops its result, as the row or the pane is gone.
    const stop = source.watchTranscript(conversationId, (update) => {
      if (watched !== entry) return;
      const previous = entry.update;
      // A commit can touch the conversation without changing its text, as a streamed partial does: no reload for it.
      if (previous && "lines" in previous && "lines" in update && previous.lines.join("\n") === update.lines.join("\n")) return;
      entry.update = update;
      if (previous) changed?.(); else ready();
    });
    entry.stop = () => { stop(); ready(); };
    return entry;
  };
  const find = (view: View, row: WorkflowRow | undefined) => {
    const run = row && view.runs.find((item) => item.id === row.runId);
    return { run, agent: row?.agentId ? run?.agents.find((item) => item.id === row.agentId) : undefined };
  };
  let latest: View = { runs: [], parked: [] };
  return openApprovalPane<View, WorkflowRow>(ctx, {
    host: "workflow",
    noun: "run/agent",
    listRows: 8,
    nonInteractive: "The workflow pane requires interactive mode; use /workflow status.",
    emptyNotice: "No workflow runs.",
    load: async () => (latest = await source.load()),
    rows: (view) => workflowRows(view.runs, view.parked),
    subscribe: (listener) => {
      changed = listener;
      const unsubscribe = source.subscribe(listener);
      return () => { changed = undefined; unwatch(); unsubscribe(); };
    },
    ...(source.decide ? { decide: source.decide } : {}),
    detail: {
      name: "transcript",
      // The shared pane (pi-durable-shared 3.5.0) requires a timer; the watch replaces it, so it never reloads. Goes when
      // the shared pane takes a pushed detail instead of `intervalMs`.
      intervalMs: 60_000,
      refresh: () => false,
      wanted: () => true,
      load: async (id) => {
        const key = id.startsWith(AGENT_ROW) ? id.slice(AGENT_ROW.length) : undefined, slash = key?.lastIndexOf("/") ?? -1;
        const agent = key === undefined ? undefined : latest.runs.find((run) => run.id === key.slice(0, slash))?.agents.find((item) => item.id === key.slice(slash + 1));
        if (!agent) { unwatch(); return []; }
        if (watched?.id !== id) { unwatch(); watch(id, agent.conversationId); }
        const entry = watched!;
        await entry.ready;
        const update = entry.update;
        if (!update) return [];
        if ("error" in update) throw update.error;
        return update.lines;
      },
    },
    stop: {
      label: "cancel",
      confirm: (row) => `Cancel workflow ${row.runId} and abort its agents? y/n`,
      acting: (row) => `Cancelling ${row.runId}`,
      run: (id) => source.cancel(id.slice(RUN_ROW.length)),
    },
    title: (view, rows, waiting) => `Workflows \u00b7 ${view.runs.filter((run) => run.status === "running").length} running \u00b7 ${rows.filter((row) => row.kind === "run").length} shown${waiting ? ` \u00b7 ${waiting} awaiting approval` : ""}`,
    rule: (current) => { const cwd = replaceControlCharacters(current?.cwd ?? ""); return cwd.length > 40 ? `\u2026${cwd.slice(-39)}` : cwd; },
    body: ({ view, current, detail, theme }) => {
      const { run, agent } = find(view, current);
      if (!run) return [theme.fg("dim", "No workflow runs.")];
      const lines = agent ? agentCard(run, agent, view.parked, detail) : runCard(run, view.parked);
      // Agent and script text reaches the terminal here: no escape sequence of it may run.
      return lines.map((line) => { const text = replaceControlCharacters(line.text); return line.tone === "text" ? text : theme.fg(line.tone, text); });
    },
  });
}
