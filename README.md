# pi-workflow

pi-workflow lets Pi split a large task over many agents and combine their answers into one result.

![The runs screen: a run with three agents, one of them done, and below it that agent's result and what it did](docs/images/runs.png)

Pi writes a short script, called a *workflow*. The script starts the agents, says which can work at the same time, and puts their results together. You do not have to write any code.

## What you can do with it

- **Do the same job many times.** Check every page, file or package, with one agent for each.
- **Work in stages.** Let some agents find problems, others check them, and one sum up.
- **Get answers in a fixed form.** Each agent must return the fields the script asks for, so nothing has to be guessed from free text.
- **Decide what runs.** You see the whole script and say yes or no before it starts.
- **Watch and stop it.** See what each agent is doing, read its work, or cancel the run.
- **Keep a good script.** Save it under a name and use it again in any project.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-workflow
```

Then turn on Pi's code mode, which Pi uses to reach the workflow tools. It is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## Your first workflow

Open Pi in a project and type:

```text
/run-workflow Try every example in the help pages and list the ones that no longer work
```

Pi writes the script and asks you first:

![The question before a run: the script, and the choices Yes for this time, Yes for this session, and No](docs/images/approval.png)

Choose **No** to have Pi change it. After a yes, a list above the editor shows the agents at work, and Pi gets the combined result at the end.

## Commands and keys

| Type or press | What it does |
| --- | --- |
| `/run-workflow <task>` | Ask Pi to write and run a workflow |
| `/workflow` | Open the runs screen |
| `/workflow status` | Print the latest runs |
| `/workflow cancel` | Stop every running workflow |
| `↑` `↓` | On the runs screen: select a run or an agent |
| `x`, then `y` | On the runs screen: cancel the selected run |

## Good to know

- **Many agents use many tokens.** Each has its own conversation, and there is no limit on how many a script starts or how long it runs. Look at the script before you say yes.
- **Agents act with your permissions.** They can run commands in your project. Install [pi-guards](https://github.com/minhtri2710/pi-guards) to be asked before risky ones.
- **Agents share your folder** unless the script gives them their own copy and branch. You merge and remove those branches afterwards.
- **One failed agent does not stop the rest.** Its result is empty and the reason is in the report.
- **Closing Pi cancels running workflows.** After a crash, they continue when you open the session again.
- **No question without a screen.** With `pi -p`, scripts run at once.

How to write, save and reuse scripts is in the [reference](docs/reference.md).
