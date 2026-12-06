# pi-workflow

`run_workflow`: the model writes a JavaScript script, and the script orchestrates durable worker agents. Each agent runs as a `pi-durable` conversation in a session-scoped SQLite database and must end by calling a `finish` tool whose result is validated against a JSON Schema the script gave it. The script itself runs in a QuickJS sandbox (`@earendil-works/pi-codemode`).

## Install

```sh
cd ~/Work/pi-extension/pi-workflow && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-workflow
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. For a local checkout of the shared package run `npm install --no-save --install-links ../pi-durable-shared` (not `npm link`). The package registers `run_workflow` and `/workflow [status|cancel [id]]`. Tests run with `npm test`.

## run_workflow

`{ description, script, args?, async? }`: `description` is one line (1 to 300 characters), `script` the body of an async function (1 to 100000 characters; use `await`, `return` a JSON value), `args` an object the script reads as the frozen global `ARGS`. Synchronous, the call streams progress and returns the report: the run's agents, the returned value, the script's output and its logs. With `async: true` it returns the run id at once and Pi sends one follow-up message with the report when the run ends, also after a `/reload`.

Script globals:

- `agent(prompt, { schema, tools?, model?, thinking?, instructions?, cwd? })`: `schema` is a JSON Schema (required). Awaiting it runs one turn and resolves with the validated result. Calling it with a new prompt runs another turn in the same conversation, which needs its own `finish`. `tools` defaults to `read, grep, find, bash`, and may name MCP tools (`mcp__<server>__*` for a whole server); `model` is `provider/id`, checked before anything starts; `thinking` defaults to the session's.
- `parallel(items, fn)`: `fn(item, index)` for every item at once; results in item order. One rejection rejects the whole call.
- `pipeline(items, fn)`: the same, one item after another.
- `phase(name)`: marks a stage; agents started after it are listed under it.
- `log(...values)`: records a line (at most 200 lines kept, 2000 characters each).
- `call_tool(name, args)`: runs one of the main session's own tools through the same hooks and approvals as a model call, resolving with its structured content or text. An error result throws `Tool <name> failed: ...`; `run_workflow` itself is refused.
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

## finish and the schema

Every agent is told its schema and given a `finish` tool taking `{ result }`. A result that does not match comes back to the agent as errors (path and reason, at most ten) so it can fix it and call `finish` again; text outside `finish` is discarded. An agent that ends a turn without a valid `finish` gets one reminder turn; if that fails too, the agent fails. When the script ends for any reason (it returned, threw, was cancelled), every agent still running is aborted, so a failure in one branch of `parallel` stops its siblings.

## Restart

The script runs in this process and is not replayed. A run found `running` when the runtime reopens (after a restart) is marked `failed` with `interrupted by restart`, and its agents' conversations are aborted. Their transcripts stay in the session database. This is a recorded shortcut in `index.ts`: it goes away when the script runs as a durable replay, as `pi-durable/codemode`'s `start()` does.

## Watching and cancelling

While runs execute, the status bar shows `workflow N running · /workflow`, and a widget above the prompt lists each running run with its phases and agents (`✓` done, `●` running, `✗` failed), at most seven lines and `⋮ N more` for the rest. Both follow changes as they commit, with no polling. `/workflow status` prints the latest runs; `/workflow cancel [id]` cancels one run (or every running run), aborting its script and agents.

## pi-guards

With [pi-guards](https://github.com/minhtri2710/pi-guards) installed, the agents' risky `bash` calls and flagged `edit` or `write` calls park until answered (host name `workflow`, task ids `workflow:<n>`), using `/guards-approve` or `/guards-deny`. The reminder turn is marked as host text, not the user's intent. Without it the agents run unguarded, as teamwork's do. `call_tool` goes through the main session's own hooks.

## Limits

Agent results, script output and logs are untrusted data in every report. At most 50 runs are kept; ended runs older than that are dropped (an async run only once reported). One script has no time limit besides cancelling it. Requires a selected Pi model and the `pi-durable` Node SQLite backend; in-memory sessions do not survive process exit. Agents take project rules (AGENTS.md) and code mode as pi-teamwork's workers do. The shared runtime comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared).
