# pi-workflow

`run_workflow`: the model writes a JavaScript script, and the script orchestrates durable worker agents. Each agent runs as a `pi-durable` conversation in a session-scoped SQLite database and must end by calling a `finish` tool whose result is validated against a JSON Schema the script gave it. The script itself runs in a QuickJS sandbox (`@earendil-works/pi-codemode`).

## Install

```sh
cd ~/Work/pi-extension/pi-workflow && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-workflow
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. For a local checkout of the shared package run `npm install --no-save --install-links ../pi-durable-shared` (not `npm link`). The package registers `run_workflow`, `workflow_read`, `/run-workflow <task>` and `/workflow [pane|status|cancel [id]]`. `/run-workflow <task>` sends the model a message asking it to write and run a `run_workflow` script for the task (parallel for independent items, pipeline for items through the same stages, phases, a schema per agent); without a task it shows its usage. Tests run with `npm test`.

## run_workflow

`{ description, script | name, args?, async? }`: `description` is one line (1 to 300 characters), `script` the body of an async function (1 to 100000 characters; use `await`, `return` a JSON value), `name` a named workflow to run in its place (exactly one of the two; see Named workflows), `args` an object the script reads as the frozen global `ARGS`. Synchronous, the call streams progress and returns the report: the run's agents, the returned value, the script's output, its logs, and the worktrees of branch-workspace agents. With `async: true` it returns the run id at once and Pi sends one follow-up message with the report when the run ends, also after a `/reload`.

Script globals:

- `agent(prompt, { schema, tools?, model?, level?, thinking?, instructions?, cwd?, role?, workspace? })`: `schema` is a JSON Schema (required). Awaiting it runs one turn and resolves with the validated result. Calling it with a new prompt runs another turn in the same conversation, which needs its own `finish`. `tools` defaults to `read, grep, find, bash`, plus `skill_search` while a loaded worker extension (pi-config) offers it, and may name MCP tools (`mcp__<server>__*` for a whole server); `model` is `provider/id`, checked before anything starts; `level` (`easy`, `medium`, `hard`) takes the least busy available model of that difficulty level when `model` is not given, falling back to the session's model when unset or none is available; levels come from pi-utils while it is loaded (it alone lists them in the session's `model_levels` prompt section); without it a `level` is ignored, `pi-utils.json` is never read and nothing is added to the prompt. `thinking` defaults to the session's. `role` (1 to 80 characters) names the agent in the widget, progress and report instead of its clipped prompt. `workspace` is `"inherit"` (the default: the run's directory) or `"branch"`: the agent gets a git worktree of its own from `HEAD`, beside the repository as teamwork's are (`<repo>.workflow-worktrees/<run>-<agent>` on branch `workflow/<run>-<agent>`), and works there; its follow-up turns use the same worktree. Worktrees are kept: the report lists each one with its branch, for the caller to merge and remove (`git worktree remove`, `git branch -D`). `workspace` and `cwd` together are an error.
- `parallel(items, fn)`: `fn(item, index)` for every item at once; results in item order. A rejection becomes `null` for that item and a log line `parallel item <i> failed: <message>`; the call itself never rejects. `items` must be an array and `fn` a function, else a `TypeError`.
- `pipeline(items, ...stages)`: one item at a time, each through all the stages in sequence, `stage(current, original, index)`, before the next item starts; results in item order. For items that may run at once, use `parallel`. A `null` current skips the item's remaining stages. A throwing stage makes the item `null` and logs `pipeline item <i> stage <k> failed: <message>`. Items must be an array and every stage a function, else a `TypeError`.
- `workflow(ref, args?)`: runs a child script and resolves with its value. `ref` is `{ script }` or `{ scriptPath }` (exactly one, a non-empty string, at most 100000 characters). A `scriptPath` is resolved against the run's cwd after symlinks, and one that lands outside it throws `workflow: scriptPath <path> is outside the run's directory`. A child from a `scriptPath`, or a `script` text not found in the run's own script (built at run time), is asked for as a new run is (see Approval). The child has its own frozen `ARGS` (`args`, default `{}`) and shares `agent`, `parallel`, `pipeline`, `phase`, `log`, `call_tool` and `trajectory`. One level only: `workflow` inside a child throws `workflow() cannot be nested more than one level`.
- `phase(name)`: marks a stage; agents started after it are listed under it.
- `log(...values)`: records a line (at most 200 lines kept, 2000 characters each).
- `call_tool(name, args)`: runs one of the main session's own tools through the same hooks and approvals as a model call, resolving with its structured content or text. Available in synchronous runs only (`async: false`): unavailable when `async: true`, after `/reload`, or in a resumed run. An error result throws `Tool <name> failed: ...`; `run_workflow` itself is refused.
- `trajectory({ last?, types?, tools?, min_index?, max_index? })`: a compact view of the session's entries as they were when the run started: index, type (a message's role), text cut to 500 characters, tool calls. `last` defaults to 50, at most 200.
- `ARGS`: the frozen `args` object.

```js
phase("review");
const files = ARGS.files;
const reports = await parallel(files, (path) => agent(`Review ${path} for bugs.`, {
  schema: { type: "object", properties: { bugs: { type: "array", items: { type: "string" } } }, required: ["bugs"] },
}));
phase("summary");
const summary = agent("Merge these findings: " + JSON.stringify(reports), { schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
return await summary;
```

## Named workflows

The global library is `<agent dir>/workflows/` (`~/.pi/agent/workflows/`): one `<name>.js` each, a script as `run_workflow` takes, documented by its leading `//` comments (the first line is its summary; say there which `ARGS` it reads). A name is lowercase letters, digits and dashes, at most 64 characters; a symlinked file must resolve inside the library. `run_workflow` with `name` reads the file when the run starts and stores that source as the run's script: the approval shows that snapshot, a replay runs it, and editing the file never changes a started run. The report and progress prefix the description with the name.

`workflow_read { view, id? }` is read-only: `list` gives each named workflow with its summary (a missing library is an empty one), `show` one's documentation and source by name, `runs` this session's latest ten runs, `run` one run's report by id.

## Approval

Before a new run starts, and before anything is stored, interactive Pi shows the run's description and its whole script and asks: `Yes, allow this time`, `Yes, allow for this session` or `No`. `No`, or dismissing the dialog, fails the tool call and tells the model the user declined and to ask what to change; no run is stored. `Yes, allow for this session` stops the question until the session ends; it is kept in memory only, so a new Pi process asks again. Without a UI (`pi -p`) the run starts at once. A run resumed after a restart is not asked again. A child script of `workflow()` that the user has not seen (a `scriptPath` file, or text built at run time) gets the same question with its source; `No` fails that `workflow()` call.

## finish and the schema

Every agent is told its schema and given a `finish` tool taking `{ result }`. A result that does not match comes back to the agent as errors (path and reason, at most ten) so it can fix it and call `finish` again; text outside `finish` is discarded. An agent that ends a turn without a valid `finish` gets one reminder turn; if that fails too, the agent fails. A turn whose run fails on its model with a temporary error, after the harness's own retries (a rate limit, 429, 5xx, 529, overload, connection failure, cooldown, quota or usage limit; not an abort, 400, 401, 403 or auth error), goes on in the same conversation on the next model of the pi-utils levels that list the agent's model, in their order, skipping models without credentials and those the turn already tried, with that entry's thinking level when it has one. The failed answer stays in the transcript but out of the model context. The switch and the continue that reruns the turn are stored in one commit, as the agent's current submission, so a replay reattaches to it. The agent record keeps the models tried in `attemptedModels`, until its next turn. With no model left, the agent fails with the error and the models tried; a model in no level, or no pi-utils, fails as before. When the script ends for any reason (it returned, threw, was cancelled), every agent still running is aborted. A failed agent inside `parallel` or `pipeline` does not end the script: its item is `null` and the failure is logged; an uncaught failure does.

## Restart

The script runs deterministically (`start()` of `@earendil-works/pi-codemode`): `Date` and `Math.random` are virtual and seeded, so a script must not rely on real time or randomness. The run stores its script, args, start time, seed and model, and the result of every host call (agent, phase, log, call_tool, trajectory, workflow) in order, before the script sees it. A branch workspace is stored on its agent's record, and a replay reattaches the agent with it; a worktree made just before a crash, before its agent record was stored, is found by its branch and reused, never made twice. A run found `running` when the runtime reopens after a restart is replayed from that: the script runs again with the stored results answering its calls up to where it was, then continues live, and its agents are reattached by call, not started again. A resumed run is delivered as one follow-up, as an async run is. The stored script is the one replayed, so a script cannot be edited mid-run. `call_tool` throws `call_tool is unavailable in a run resumed after a restart` (a call in flight at the crash is not rerun). A run that cannot be replayed (the script makes other calls than the journal holds, or the VM differs) fails with `cannot resume: <reason>`, its agents' conversations aborted; their transcripts stay in the session database. `/workflow cancel` and ending the session still cancel a run.

## Watching and cancelling

While runs execute, the status bar shows `workflow N running · /workflow`, and a widget above the prompt lists each running run with its phases and agents (`✓` done, `●` running, `✗` failed), at most seven lines and `⋮ N more` for the rest. Both follow changes as they commit, with no polling. `/workflow status` prints the latest runs; `/workflow cancel [id]` cancels one run (or every running run), aborting its script and agents.

In the TUI, `/workflow` (or `/workflow pane`) opens a pane that lists the newest ten runs and any older one still running, each followed by a card per agent (`!` marks one with a parked pi-guards call). A selected run shows its status, error, phases, agents, result, output and latest logs; a selected agent shows its role, phase, status, worktree, parked calls, result or error, and its durable transcript (the newest 80 entries, followed as they are committed). `a` shows the selected agent's oldest parked call in full and allows it with `y` once its end was on screen, `d` denies it, and `x` then `y` cancels the selected running run. Without pi-guards, parked calls are not shown and nothing can be answered. While the pane is open, it answers the workflow's parked calls in place of the pi-guards prompt.

## pi-guards

With [pi-guards](https://github.com/minhtri2710/pi-guards) installed, the agents' risky `bash` calls and flagged `edit` or `write` calls park until answered (host name `workflow`, task ids `workflow:<n>`), until answered in Pi's prompt. The reminder turn is marked as host text, not the user's intent. Without it the agents run unguarded, as teamwork's do. `call_tool` goes through the main session's own hooks.

## Limits

Agent results, script output and logs are untrusted data in every report. At most 50 runs are kept; ended runs older than that are dropped (an async run only once reported). One script has no time limit besides cancelling it. Requires a selected Pi model and the `pi-durable` Node SQLite backend; in-memory sessions do not survive process exit. Agents take project rules (AGENTS.md) and code mode as pi-teamwork's workers do. The shared runtime comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared).
