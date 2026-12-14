import assert from "node:assert/strict";
import test from "node:test";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { agentCard, openWorkflowPane, runCard, workflowRows, type Parked, type WorkflowPaneSource } from "./pane.ts";
import type { Run } from "./agent.ts";

const DOWN = "\u001b[B", ESC = "\u001b";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const agent = (id: string, status: "running" | "done" | "failed", extra: object = {}) => ({ id, conversationId: Number(id.slice(1)), call: 1, label: `role ${id}`, schema: {}, status, ...extra });
const run = (id: string, status: Run["status"], agents: object[], extra: object = {}): Run => ({ id, description: `run ${id}`, cwd: "/repo", status, start: {} as never, journal: [], phases: ["scan"], logs: [], agents: agents as never, ...extra });
const parked: Parked[] = [{ taskId: 9, conversationId: 2, command: "git push --force", reason: "force push" }, { taskId: 4, conversationId: 1, command: "rm -rf build", reason: "delete" }];

test("rows list the newest run first with its agent cards; a card carries its agent's parked calls, only while the run runs", () => {
  const runs = [run("old", "done", [agent("a1", "done")]), run("live", "running", [agent("a1", "running", { phase: "scan" }), agent("a2", "running", { worktree: { path: "/wt/a2", branch: "workflow/live-a2" } }), agent("a3", "done")])];
  const rows = workflowRows(runs, parked);
  assert.deepEqual(rows.map((row) => row.id), ["run:live", "agent:live/a1", "agent:live/a2", "agent:live/a3", "run:old", "agent:old/a1"]);
  assert.match(rows[0]!.label, /^! live running · 1\/3 agents · run live$/);
  assert.deepEqual(rows.map((row) => row.parked.map((call) => call.taskId)), [[], [4], [9], [], [], []], "each call on its agent's card only, so the pane counts it once");
  assert.equal(rows[0]!.active, true);
  assert.match(rows[1]!.label, /^ {3}! a1 role a1 · scan$/);
  assert.match(rows[2]!.label, /! a2 role a2 · ⎇ workflow\/live-a2$/);
  assert.equal(rows[2]!.cwd, "/wt/a2");
  assert.ok(rows.slice(1).every((row) => !row.active), "x cancels runs, not agents");
  assert.match(rows[4]!.label, /^✓ old done/);
  // A finished run's agents park nothing, whatever the guards still list.
  assert.deepEqual(workflowRows([run("x", "cancelled", [agent("a1", "running")])], parked).map((row) => [row.label.trim()[0], row.parked.length]), [["○", 0], ["●", 0]]);
  // Only the newest ten runs, and any older one still running.
  const many = [run("r0", "running", []), ...Array.from({ length: 12 }, (_, i) => run(`d${i}`, "done", []))];
  const shown = workflowRows(many, []).map((row) => row.id);
  assert.equal(shown.length, 11);
  assert.ok(shown.includes("run:r0"));
});

test("a run card shows status, error, phases, agents with branches, result, output and logs; an agent card its role, worktree, parked calls, result and transcript", () => {
  const value = run("r", "failed", [agent("a1", "done", { output: { n: 1 } }), agent("a2", "failed", { error: "Aborted", worktree: { path: "/wt", branch: "workflow/r-a2" } })], { error: "boom", result: { ok: true }, output: "printed", logs: ["l1"] });
  const text = runCard(value).map((line) => line.text).join("\n");
  assert.match(text, /Workflow r · failed · run r\nError: boom\nPhases: scan/);
  assert.match(text, /✓ a1 \[done\] role a1/);
  assert.match(text, /✗ a2 \[failed\] role a2 · branch workflow\/r-a2/);
  assert.match(text, /Result \(untrusted data\):\n\{\n {2}"ok": true\n\}/);
  assert.match(text, /Script output \(untrusted data\):\nprinted/);
  assert.match(text, /Latest logs \(untrusted data\):\nl1/);
  const live = run("r", "running", [agent("a1", "running", { phase: "scan" })]);
  assert.match(runCard(live, parked).map((line) => line.text).join("\n"), /● a1 \[running\] scan role a1 · 1 awaiting approval/);
  const card = agentCard(live, live.agents[0]!, parked, ["#1 hello", "#2 -> bash {}"]).map((line) => line.text).join("\n");
  assert.match(card, /Agent a1 · role a1\nStatus: running · phase scan · run r \(running\)\nDirectory: \/repo/);
  assert.match(card, /workflow:4 waits \(delete\): rm -rf build/);
  assert.doesNotMatch(card, /workflow:9/, "another agent's call");
  assert.match(card, /Transcript \(untrusted data\):\n#1 hello\n#2 -> bash \{\}/);
  const done = agentCard(value, value.agents[1]!, parked, undefined).map((line) => line.text).join("\n");
  assert.match(done, /Worktree: branch workflow\/r-a2 at \/wt\nError: Aborted/);
  assert.match(done, /Loading\.\.\./);
});

test("the pane shows runs and agent cards, loads the selected agent's transcript, answers its parked call, and cancels the run", async () => {
  let view = { runs: [run("live", "running", [agent("a1", "running"), agent("a2", "running")])] as readonly Run[], parked: parked as readonly Parked[] };
  const calls = { decided: [] as unknown[], cancelled: [] as string[], transcripts: [] as number[], unsubscribed: false };
  const source: WorkflowPaneSource = {
    load: async () => view,
    subscribe: () => () => { calls.unsubscribed = true; },
    watchTranscript: (id, show) => { calls.transcripts.push(id); queueMicrotask(() => show({ lines: [`#1 conversation ${id} \u001b[31mred`] })); return () => {}; },
    decide: async (taskId, allow) => { calls.decided.push([taskId, allow]); return "delivered"; },
    cancel: async (id) => { calls.cancelled.push(id); },
  };
  const notices: string[] = [];
  const ui = {
    notify: (text: string) => notices.push(text),
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
      await tick();
      const screen = () => pane.render(100).join("\n");
      for (const line of pane.render(100)) assert.ok(visibleWidth(line) <= 100);
      assert.match(screen(), /Workflows · 1 running · 1 shown · 2 awaiting approval/);
      assert.match(screen(), /Workflow live · running · run live/);
      assert.doesNotMatch(screen(), /a\/d allow\/deny/, "a run row answers no call");
      pane.handleInput(DOWN);
      await tick(); await tick();
      assert.deepEqual(calls.transcripts, [1]);
      assert.match(screen(), /Agent a1 · role a1[\s\S]*#1 conversation 1 {2}\[31mred/);
      assert.doesNotMatch(screen(), /\u001b\[31m/, "no escape sequence of the transcript reaches the terminal");
      assert.match(screen(), /workflow:4 waits: rm -rf build[\s\S]*a\/d allow\/deny/);
      pane.handleInput("d");
      await tick(); await tick();
      assert.deepEqual(calls.decided, [[4, false]]);
      // x on an agent card does nothing: only a run is cancelled.
      pane.handleInput("x");
      assert.doesNotMatch(screen(), /Cancel workflow/);
      pane.handleInput("\u001b[A");
      pane.handleInput("x");
      assert.match(screen(), /Cancel workflow live and abort its agents\? y\/n/);
      pane.handleInput("y");
      await tick(); await tick();
      assert.deepEqual(calls.cancelled, ["live"]);
      pane.handleInput(ESC);
      } finally { pane.dispose(); }
    },
  };
  await openWorkflowPane({ mode: "tui", ui } as never, source);
  assert.equal(calls.unsubscribed, true);
  view = { runs: [], parked: [] };
  await openWorkflowPane({ mode: "tui", ui } as never, source);
  assert.deepEqual(notices, ["No workflow runs."]);
  await openWorkflowPane({ mode: "print", ui } as never, source);
  assert.match(notices.at(-1)!, /requires interactive mode/);
});

test("an agent's card follows its transcript by watch: each change shows, a failure shows, and the watch stops when the row or the pane changes; a run id may hold a slash", async () => {
  let view = { runs: [run("team/live", "running", [agent("a1", "running"), agent("a2", "done")])] as readonly Run[], parked: [] as readonly Parked[] };
  // The open transcript watches, by conversation: what each shows through, and its stop takes it out.
  const watches = new Map<number, (update: { lines: string[] } | { error: unknown }) => void>(), opened: number[] = [];
  let changed: (() => void) | undefined;
  const source: WorkflowPaneSource = {
    load: async () => view,
    subscribe: (listener) => { changed = listener; return () => {}; },
    watchTranscript: (id, show) => { opened.push(id); watches.set(id, show); queueMicrotask(() => show({ lines: [`#1 entry of ${id}`] })); return () => { if (watches.get(id) === show) watches.delete(id); }; },
    cancel: async () => {},
  };
  const ui = {
    notify() {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      const screen = () => pane.render(100).join("\n");
      try {
        await tick();
        assert.deepEqual([...watches.keys()], [], "a run row watches nothing");
        pane.handleInput(DOWN);
        await tick(); await tick();
        assert.deepEqual([...watches.keys()], [1]);
        assert.match(screen(), /#1 entry of 1/);
        watches.get(1)!({ lines: ["#1 entry of 1", "#2 fresh line"] });
        await tick(); await tick();
        assert.match(screen(), /#2 fresh line/);
        // A run change reloads the view: the watch stays open and its text stays.
        view = { ...view };
        changed!();
        await tick(); await tick();
        assert.deepEqual(opened, [1], "a reload does not open the watch again");
        assert.match(screen(), /#2 fresh line/);
        watches.get(1)!({ error: new Error("storage gone") });
        await tick(); await tick();
        assert.match(screen(), /Could not load the transcript: storage gone/);
        pane.handleInput(DOWN);
        await tick(); await tick();
        assert.deepEqual([...watches.keys()], [2], "moving to another agent stops the first watch");
        assert.match(screen(), /#1 entry of 2/);
        pane.handleInput("\u001b[A"); pane.handleInput("\u001b[A");
        await tick(); await tick();
        assert.deepEqual([...watches.keys()], [], "a run row stops the watch");
        pane.handleInput(DOWN);
        await tick(); await tick();
        assert.deepEqual([...watches.keys()], [1]);
        pane.handleInput(ESC);
      } finally { pane.dispose(); }
    },
  };
  await openWorkflowPane({ mode: "tui", ui } as never, source);
  assert.deepEqual([...watches.keys()], [], "closing the pane stops the watch");
  assert.deepEqual(opened, [1, 2, 1, 1], "passing a1 on the way up to the run row opened its watch, which the run row stopped");
});

