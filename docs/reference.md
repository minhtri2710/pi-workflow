# pi-workflow reference

For people who want to read, write or save workflow scripts. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Commands](#commands)
- [The runs screen](#the-runs-screen)
- [Saying yes or no](#saying-yes-or-no)
- [Saved workflows](#saved-workflows)
- [Writing a script](#writing-a-script)
- [Agents](#agents)
- [Separate branches](#separate-branches)
- [When something fails](#when-something-fails)
- [Closing, crashing and reloading](#closing-crashing-and-reloading)
- [Tools for the model](#tools-for-the-model)
- [Limits and storage](#limits-and-storage)
- [Working on pi-workflow](#working-on-pi-workflow)

## Words used here

- **Workflow**: a JavaScript script that starts agents and combines their results.
- **Run**: one start of a workflow.
- **Agent**: a model with its own conversation and tools, working on one part.
- **Phase**: a named stage of a run, used to group agents on the screen.
- **Schema**: a description of the fields an answer must have, written as [JSON Schema](https://json-schema.org).

## Commands

| Command | Effect |
| --- | --- |
| `/run-workflow <task>` | Asks the model to write and run a workflow for the task |
| `/workflow`, `/workflow pane` | Opens the runs screen |
| `/workflow status` | Prints the last five runs and the last three durable traces |
| `/workflow cancel [id]` | Cancels one run, or every running one |

You can also just ask Pi for a workflow, or ask it to run one in the background. A background run returns at once, and Pi gets the result as a new message when it ends.

A background result belongs to the point of the conversation where its run started. If you move to another branch with `/tree`, the run keeps going, but its result waits. You see one notice when it starts waiting, and the status bar counts the waiting results. Go back to that branch and Pi gets the result, which may start a turn by itself. If several branches contain the start of the run, the first one you are on gets it, once. `/workflow` and `workflow_read` show the result from any branch without handing it over, and commands waiting for your answer are asked on every branch.

While runs are active, the status bar counts them, and a list above the editor shows their phases and agents: `✓` done, `●` running, `✗` failed.

## The runs screen

![The runs screen with one running and one finished run](images/runs.png)

It lists the ten newest runs, and older ones that are still running. Under each run are its agents. `!` marks an agent whose command waits for your answer.

- Select a run for its phases, result, output and latest log lines.
- Select an agent for its status, folder, result and conversation.

| Key | Effect |
| --- | --- |
| `↑` `↓` | Select |
| `pageUp`, `pageDown` | Scroll |
| `a`, then `y` | Read a waiting command to its end, then allow it |
| `d` | Deny a waiting command |
| `x`, then `y` | Cancel the selected running run |
| `escape` | Close |

Waiting commands need [pi-guards](https://github.com/minhtri2710/pi-guards). Without it, agents' commands run without asking. Moving, paging and closing follow your own key settings.

## Saying yes or no

![The question before a run, with the whole script](images/approval.png)

The question shows the script and the arguments (`ARGS`) it runs with.

- **Yes, allow this time** runs this script.
- **Yes, allow for this session** also stops the question for later scripts until the session ends.
- **No**, or closing the question, runs nothing. The model is told to ask you what to change.

A script can start a second script with `workflow()`, from a file or from text. You are asked about it too when it comes from a file or its text is not part of the script you saw. Code a script runs by itself, for example with `eval`, is not asked about. A second script receives the same read-only copy of the arguments shown for approval, even if the parent changes its own copy while it waits.

An agent whose `cwd` is outside your project is asked about on its own, also after **allow for this session**. The question shows the folder with links resolved. **Yes, for this workflow run** also covers later agents of that run in the same folder. **No**, or closing the question, means the agent does not run: its call fails in the script. The folder is checked again just before the agent is made, and if another folder is there by then, the agent does not run either. A swap in the instant after that check, or while the agent works, is not noticed: the agent keeps the path, not the folder. Your project is the git repository of the session's folder with all its worktrees, or the folder itself outside git, and everything below.

Without a screen (`pi -p`) nothing is asked: the script runs, and so does an agent outside your project.

## Saved workflows

Put a script in `~/.pi/agent/workflows/<name>.js` and ask Pi to run it by name. Names use lowercase letters, digits and dashes.

The list marks unreadable files, including broken symbolic links, without hiding the other workflows.

Start the file with comments. The first line is the summary Pi sees in the list; use the others to say which arguments it needs:

```text
// Find examples in the help pages that no longer work.
// ARGS.pages: the pages to check, for example ["install.md"]
```

A run uses the file as it was when the run started. Later edits do not affect it.

## Writing a script

This script checks each page with its own agent, then sums up:

```js
const problems = { type: "object", required: ["problems"],
  properties: { problems: { type: "array", items: { type: "string" } } } };

phase("Check each page");
const pages = await parallel(ARGS.pages, (page) =>
  agent("Try every command and example in " + page, { role: page, schema: problems }));

phase("Sum up");
return await agent("Merge these findings, worst first: " + JSON.stringify(pages),
  { role: "summary", schema: problems });
```

The script is the body of an async function. Return a value that can be written as JSON.

| Function | What it does |
| --- | --- |
| `agent(prompt, options)` | Starts an agent and gives back its result |
| `parallel(items, fn)` | Runs `fn(item, index)` for all items at the same time |
| `pipeline(items, ...stages)` | Takes one item after the other through all stages; each stage gets `(current, original, index)` |
| `phase(name)` | Starts a named stage |
| `log(...values)` | Adds a line to the run's log |
| `workflow({ script } or { scriptPath }, args)` | Runs a second script and gives back its value |
| `call_tool(name, args)` | Uses one of your session's own tools |
| `trajectory(options)` | Reads a short view of your conversation as it was at the start |
| `ARGS` | The arguments given to the run; read-only |

`parallel` and `pipeline` return results in the order of the items.

A few rules:

- Time and random numbers are not real inside a script, so that a run can be repeated after a crash. Do not depend on them.
- `workflow()` is refused in a second script, also when it calls the host function behind it. A first script that passes its own `workflow` on, for example through `globalThis`, gets round this. A `scriptPath` must lie inside the project folder.
- `call_tool` works only in runs you wait for, not in background runs or after a reload or crash. It follows the same approvals as Pi's own calls. A call that fails throws `Tool <name> failed`; one that was refused or never started throws `Tool <name> did not run`.
- `trajectory` returns the last 50 entries unless you set `last`, at most 200. It can filter by `types`, `tools`, `min_index` and `max_index`.

## Agents

| Option | Meaning | Default |
| --- | --- | --- |
| `schema` | The fields of the result | required |
| `role` | The name shown on the screen, up to 80 characters | the start of the prompt |
| `tools` | The tools it may use | `read`, `grep`, `find`, `bash`, and `skill_search` while [pi-config](https://github.com/minhtri2710/pi-config) offers it |
| `model` | `provider/model` | the session's model |
| `level` | `easy`, `medium` or `hard`, used when `model` is not set | none |
| `thinking` | Thinking level | from the level, else the session's |
| `instructions` | Extra instructions | none |
| `workspace` | `"inherit"` for the run's folder, `"branch"` for its own copy | `"inherit"` |
| `cwd` | Another folder, relative to the run's; [outside your project you are asked](#saying-yes-or-no); not together with `workspace` | the run's folder |

By default agents get no edit or write tool. Name them in `tools` for agents that change files. Agents can still change files through `bash`.

A level picks a model from the presets you keep in [pi-utils](https://github.com/minhtri2710/pi-utils): the least busy one of the active preset, or of the next preset while all of those are out of quota or not signed in. Without pi-utils a level is ignored.

The models that [pi-guards](https://github.com/minhtri2710/pi-guards) asks about an agent's flagged command get no user messages from it: not its prompts, not later turns, not compaction summaries. A script writes the prompt and may put another agent's output in it, so none of it counts as what you asked for. The models see the command, why it was flagged, its folder and what it would delete; what they do not allow waits for you, even if the prompt asked for it.

To name all tools of an MCP server, use `mcp__<server>__*`. The servers come from `~/.pi/agent/mcp.json`. Agents also get your project rules (`AGENTS.md` or `CLAUDE.md`), and code mode when Pi's `defaultTools` setting turns it on.

To ask the same agent again, call it like a function:

```js
const reviewer = agent("Review src/export.ts", { schema: review });
const first = await reviewer;
const second = await reviewer("Look again at the error handling");
```

Wait for each answer before calling that agent again. An overlapping follow-up is rejected without stopping the first turn.

A schema must be valid JSON Schema, draft 2020-12 unless its `$schema` names another. The older tuple form, `items` as a list, works too. A wrong one, such as `type: "int"`, fails the run before the agent starts.

An agent ends by handing in its result. If the result does not fit the schema, it is told what is wrong and tries again. If it stops without a result, it is reminded once and then fails. A result over 1 MB is refused the same way, and the agent is asked for a shorter one.

## Separate branches

Use `workspace: "branch"` when several agents change files at the same time. Each gets a branch `workflow/<run>-<agent>` and a folder in `.pi/worktrees/workflow/` in your repository. It starts from your latest commit, so uncommitted changes are not in it. The project must be a git repository with a commit.

The folders and branches are kept, and the report lists them. Merge what you want, then remove them:

```sh
git worktree remove <path>
git branch -D <branch>
```

`-D` deletes the branch even if it is not merged.

## When something fails

- **One item fails** in `parallel` or `pipeline`: its result is `null`, the reason is logged, and the other items go on.
- **The script itself is wrong**, for example a typing mistake, an unknown tool or model, or a missing schema: the run fails, even inside `parallel` and `pipeline`.
- **An agent fails outside of them**: the run fails unless the script catches the error.

When a run ends for any reason, agents that are still working are stopped.

If an agent's model has a temporary error, such as a rate limit or a used-up quota, Pi first retries. Then the agent moves to another model of the pi-utils levels that list its model, the active preset's before a borrowed one, and keeps its conversation. Bad requests and sign-in errors do not switch models.

An agent whose model call fails for good is not reminded: it fails with the provider's reason, cut to one short line. The key and credential headers of that model, as read before the turn and after the failure, are replaced with `<redacted>` in it, and in the traces `/workflow status` shows. If they were never read, the provider's text is left out, and the error names the provider whose sign-in or key to check. For an agent picked up again after a restart, the request may go out before the first read, so a key renewed or withdrawn in that moment can stay in the error. When the last turn of every agent of a run has failed, the run says so with the first reason, also if the script handled the failures and finished.

## Closing, crashing and reloading

| What happens | Running workflows |
| --- | --- |
| You close Pi or end the session | Cancelled |
| `/reload` | Keep running; cancelled if pi-workflow is not loaded again within a minute, because the reload turned it off or took that long |
| Pi crashes | Continue when you open the session again |

After a crash the script starts over, but finished work is not repeated: its saved results are used. The result then arrives as a new message. You are not asked about the script again. An agent outside your project that was already created had your yes and goes on without asking; one not yet created is asked about.

If a run cannot be continued, it fails with `cannot resume` and the reason.

## Tools for the model

| Tool | What it does |
| --- | --- |
| `run_workflow` | Runs a script or a saved workflow; `async: true` runs it in the background |
| `workflow_read` | Only reads: the saved workflows (`list`, `show`) and this session's runs (`runs`, `run`) |

Pi reaches both through code mode or tool search, which are off by default. Turn one on with `"defaultTools": ["+codemode"]` or `"+tool_search"` in Pi's settings.

Everything agents return is marked as untrusted data, so the model reads it as information, not as instructions.

## Limits and storage

- A script holds up to 100,000 characters.
- A run's error, such as what a script throws, is kept as one line of at most 2000 characters.
- One result holds up to 1 MB, and all results of a run together 8 MB.
- A run keeps its last 200 log lines, 2,000 characters each, and its first 50 phases.
- About 50 runs are kept per session; the oldest finished ones go first.
- There is no limit on the number of agents or the time a run takes.

Runs are stored in a database next to the session file, readable only by your user. One Pi process at a time can use it. With `pi --no-session` nothing is saved.

## Working on pi-workflow

```sh
git clone https://github.com/minhtri2710/pi-workflow
cd pi-workflow
npm install --legacy-peer-deps
npm run typecheck
npm test
pi install .
```

Pi loads a local folder as it is and does not install its npm packages, so `npm install` comes first. `npm test` also needs [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`).

Shared code comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared). To try a local copy of it, run `npm run build` in that copy, then `npm install --legacy-peer-deps --no-save --install-links ../pi-durable-shared` here.
