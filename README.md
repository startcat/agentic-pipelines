# agentic-pipelines

An engine for agentic pipelines that run unattended. You declare a pipeline in
YAML as a graph of steps: plain `shell` steps, and `agent` steps that hand the
work to an AI agent (through the Claude Agent SDK) inside a filesystem sandbox
enforced by the engine itself, not by the SDK. `launchd` (macOS) or a
`systemd` user timer (Linux) fires each pipeline on schedule, the engine runs
it, stores every run on disk, and notifies you when it finishes.

![Terminal recording of the pipelines CLI. It validates a data repo with two example pipelines, then runs hello-world, a shell-only pipeline whose two steps succeed. Next it runs hello-agent: a shell step writes a short notes file, and an agent step reads it inside the engine's sandbox and returns a validated JSON summary. pipelines status lists both runs, with $0.02 for the agent run. Finally, pipelines show piped to jq prints the agent step's outputs, the tools it used, and one sandbox denial: the agent first tried to read /notes.txt outside its working folder, the engine blocked it, and the run still finished green.](docs/demo.gif)

This repository is **the engine**. It ships no pipelines of its own: yours
live in a separate **data repo** that you create, and the engine loads it at
run time by locating its `pipelines.yaml`.

This README is the user guide. The exhaustive reference for `pipeline.yaml`,
the commands and what gets persisted is in [`docs/reference.md`](docs/reference.md).

> **Status.** Version 0.1.0. Runs on **macOS** (scheduled with `launchd`) and
> on **Linux with systemd** (scheduled with user timers; see
> [Install on Linux](#install-on-linux)). There is no crontab backend, and
> Windows through WSL2 hasn't been verified.

> **Want something that works today?** [pipelines-starter](https://github.com/startcat/pipelines-starter)
> has seven ready-to-use pipelines (website checks, stale pull requests, a
> weekly briefing, docs drift, a news digest and more), each installable with
> a single command.

## Table of contents

- [How it fits together](#how-it-fits-together)
- [What happens during a run](#what-happens-during-a-run)
- [What an `agent` step does](#what-an-agent-step-does)
- [The dashboard](#the-dashboard)
- [Using it from Claude Code](#using-it-from-claude-code)
- [Installation](#installation)
- [Install on Linux](#install-on-linux)
- [Your first pipeline in ten minutes](#your-first-pipeline-in-ten-minutes)
- [Operating day to day](#operating-day-to-day)
- [Putting a pipeline on a schedule](#putting-a-pipeline-on-a-schedule)
- [Writing pipelines that survive the night](#writing-pipelines-that-survive-the-night)
- [Pipelines Cloud (optional)](#pipelines-cloud-optional)
- [Developing the engine](#developing-the-engine)
- [Further reading](#further-reading)
- [License](#license)

## How it fits together

[![agentic-pipelines architecture](docs/diagramas/arquitectura.svg)](docs/diagramas/arquitectura.html)

*Interactive version: [`docs/diagramas/arquitectura.html`](docs/diagramas/arquitectura.html)
(open locally; it has zoom, search and guided views).*

There are three separate places involved, and it pays to keep them apart in
your head:

| Place | What it holds | Who changes it |
|---|---|---|
| **The engine** (this repo) | Schema, runner, CLI, filesystem guard, linter | Whoever adds a capability to the engine |
| **The data repo** (yours) | One directory per pipeline with its `pipeline.yaml`, the prompts for its `agent` steps, the agents, and the notification channel scripts | Whoever adds or changes a pipeline |
| **Outside both** | The `launchd` plists or `systemd` units, each pipeline's workspaces, the `.runs/` history | The engine, when installing and running |

The third one is what you won't see by reading code, and it's where to look
when something doesn't add up. See [Operating day to day](#operating-day-to-day).

The engine assumes nothing about what a pipeline does: it only knows how to
execute the contract that `pipeline.yaml` describes. Each step declares its
`inputs` and `outputs`, the engine builds the graph, validates every output
against its contract before passing it to the next step, and a set of guards
decides whether the run starts at all.

## What happens during a run

[![Lifecycle of a run](docs/diagramas/ciclo-de-un-run.svg)](docs/diagramas/ciclo-de-un-run.html)

*Interactive version: [`docs/diagramas/ciclo-de-un-run.html`](docs/diagramas/ciclo-de-un-run.html).*

1. **Trigger.** `launchd` or the `systemd` timer at the cron time, or someone running `pipelines run`.
2. **Preflight.** Three checks, in this order:
   - `requires` checks whether **this machine** can run the pipeline
     (binaries, agents, secrets, network). If anything is missing, the run
     fails.
   - The per-pipeline **lock**. If a run is already in progress, the command
     exits with code 3.
   - The `when` guards check whether **today is the day** (`throttle`,
     `changed`, `shell`, `between`). If any of them doesn't pass, the run ends
     as `skipped`, with exit code 0. That's not an error: it's the normal
     outcome on half the nights of a pipeline with a `throttle`.
3. **Steps.** In the order the graph dictates. A `shell` step runs with
   `sh -c` (`bash --posix -c` on Linux) in a narrow, fixed environment; an `agent` step opens a governed
   session (see the next section). A step with `outputs:` must write exactly
   the JSON of its contract to stdout.
4. **Wrap-up.** The steps under `always:` run every time, on success or
   failure. Then the `notify` channel receives the result, if `notify.on`
   includes it or if the pipeline has gone too long without a success
   (`stale_after`).
5. **Result.** A `success` anchors the `throttle` of the next run. A `failed`
   run stores the last lines of the failing step's stderr in that step's
   `error`, and can be resumed with `pipelines resume <name> <run-id>`.

Everything lands in `.runs/<pipeline>/<run-id>/` inside the data repo: a
`run.json` with the full record and one `<step>.log` per step, with secrets
already redacted.

## What an `agent` step does

[![Anatomy of an agent step](docs/diagramas/paso-agent.svg)](docs/diagramas/paso-agent.html)

*Interactive version: [`docs/diagramas/paso-agent.html`](docs/diagramas/paso-agent.html).*

An `agent` step runs with nobody around to approve permissions, so the SDK
runs in `bypassPermissions` mode. **The real control belongs to the engine**,
not the SDK:

- `tools:` is a closed list, deny by default. `Bash` and any form of
  arbitrary code execution are always forbidden. If a step needs to run
  commands, it should be a `shell` step. `WebSearch` and `WebFetch` can be
  granted; `WebFetch` only accepts `http` and `https`, never `file://`.
- A custom `PreToolUse` hook rules on every call: `cwd` is the only
  **write** root; `additional_dirs` widens **read** access only. Every denial
  is recorded in the run.
- `strictMcpConfig: true` and `settingSources: []`: no MCP server and no
  ambient `settings.json` from the machine leaks into the session. Only the
  `mcp_servers` the step declares.
- The agent's `outputs` are validated against the step's contract just like
  a `shell` step's; `max_cost_usd` stops the step if it goes over budget.

Full details in [The security model](docs/reference.md#the-security-model).

## The dashboard

`pipelines web` opens a local, read-only dashboard at
`http://127.0.0.1:7717` with every pipeline in the data repo. It answers
"did last night work?" in three seconds. It follows the system's light or dark
mode and serves its fonts locally, so it works offline.

- **Overview.** Which pipelines are scheduled (in `launchd` or `systemd`),
  which failed their last run, when it was and what it cost, when the next
  run is due and, at the top, how much has been spent this month. A pipeline
  that isn't installed or is disabled shows up in red with the reason, and the
  headline counts it. One that is loaded but hasn't produced a single run also
  gets an alarm of its own, even when there's no error to report: the silent
  failure that `stale_after` can't see, because with no run there's nothing to
  evaluate. One that is running right now carries a step-by-step progress
  bar. If the repo has no pipelines yet, the dashboard says how to start.
- **Costs** (`/costs`). This month's spend, the pace to month end, the last 6
  months, spend day by day, the split by pipeline and the most expensive runs.
  It only counts what `agent` steps measure; a `shell` step costs nothing
  here.
- **Pipeline page.** Its steps (`shell` or `agent`), its guards, its params
  with their descriptions, the next run, this month's spend, the spending cap
  (`max_cost_usd`) of each agent step, and its run history with the cost of
  each run.
- **Run page.** How long each step took, what it cost against its cap, which
  tools the agent used, what it returned (its `outputs`) and, above all, the
  **sandbox denials**: every action the engine refused the agent, with the
  path and the reason. In one of our test runs an agent tried to read a file
  outside its working folder; the engine blocked it, recorded it, and the run
  still finished green.
- **Step log.** Numbered lines, warnings (`warning:`) in amber and errors in
  red, arrows to the previous or next step, and a link to the full plain
  text.

The dashboard updates live while a run is in progress.

## Using it from Claude Code

This repo is also a Claude Code plugin marketplace. Its `agentic-pipelines`
plugin brings three skills, so you can work on a data repo in your own words:

- **`new-pipeline`**: "I want a pipeline that reviews stale PRs every Monday
  and tells me". It asks what it needs to know, one question at a time and
  each with a proposal (when, what it needs, what the agent may do, how much
  it may spend, what it delivers, who it tells), sums it up, writes
  `pipeline.yaml` and its prompts, and runs `pipelines validate` until it is
  green.
- **`edit-pipeline`**: "move the weekly report to 08:00", "raise the
  spending cap". It makes the smallest change, validates it and, when the
  pipeline is installed, proposes reinstalling it so the scheduled job
  matches the YAML. Params change with `pipelines install <name> --set`,
  never by hand.
- **`pipelines-status`**: "how are the pipelines doing?", "why did X fail?",
  "how much have I spent?", "stop X", "start X". It reads
  `pipelines status --json` (the same verdicts, next runs and spend as the
  dashboard) and explains a failed run from its record and logs.

They ask before every `pipelines install`, `uninstall`, `run`, `resume` and
`--force`, never read or write `.env`, and never touch the files the engine
generates. They answer in the language you write in.

Install the plugin from Claude Code: add the marketplace, then install the
plugin from it.

```
/plugin marketplace add startcat/agentic-pipelines
/plugin install agentic-pipelines@startcat
```

From a terminal, `claude plugin install agentic-pipelines --marketplace
startcat/agentic-pipelines` does both in one step.

[pipelines-starter](https://github.com/startcat/pipelines-starter) turns
the plugin on for everyone who clones it: open it in Claude Code, accept the
folder trust prompt, and the marketplace and the plugin are set up with
nothing to install. Without folder trust, or in a cloud session, use the two
commands above.

The skills start on their own when what you ask fits them. To call one by
name: `/agentic-pipelines:new-pipeline`, `/agentic-pipelines:edit-pipeline`
or `/agentic-pipelines:pipelines-status`. They use the `pipelines` command
if it is on your `PATH` (`bun link` in the engine's folder puts it there), or
else `bun run ~/agentic-pipelines/src/cli/index.ts`; `validate`, `status`
and `show` run without asking in either form. They read this engine's [`docs/reference.md`](docs/reference.md) so that
what they write matches the version that validates it.

## Installation

Supported platforms: **macOS (launchd) and Linux (systemd)**. On Linux, see
also [Install on Linux](#install-on-linux).

You need **Bun** (tested with 1.3.9), a compatible **Node** on the `PATH` and
`git`. Pipelines with `agent` steps also need Claude credentials: an
**Anthropic API key** (create one in the
[Claude Console](https://platform.claude.com/)) in the data repo's `.env` as
`ANTHROPIC_API_KEY=...` (that's what a scheduled run sees), or
`CLAUDE_CODE_OAUTH_TOKEN=...` from `claude setup-token` in the same `.env`
(it uses your Claude subscription instead of the API). Full list in [Requirements and environment](docs/reference.md#requirements-and-environment).

```bash
git clone https://github.com/startcat/agentic-pipelines.git
cd agentic-pipelines
bun install
bun run src/cli/index.ts --help
```

There's no build step: the CLI runs directly on Bun. To have it available as
`pipelines` on your `PATH`, link the binary declared in `package.json` with
your package manager, or create an alias:

```bash
alias pipelines="bun run /path/to/agentic-pipelines/src/cli/index.ts"
```

Always install from the checkout you intend to keep: the `launchd` plists
(and the `systemd` units) freeze the absolute path of `index.ts` at the moment
you run `pipelines install`.

## Install on Linux

On Linux the engine schedules pipelines with **`systemd` user timers**
(`systemctl --user`): no root, nothing written under `/etc`. On a clean Debian
or Ubuntu machine, in this order:

```bash
sudo apt install unzip                       # the Bun installer needs it
curl -fsSL https://bun.sh/install | bash     # installs Bun in ~/.bun
# open a new shell (or `source ~/.bashrc`) so that `bun` is on the PATH
git clone https://github.com/startcat/agentic-pipelines.git
cd agentic-pipelines
bun install
bun link                                     # puts `pipelines` on the PATH
sudo timedatectl set-timezone <your timezone> # e.g. Europe/Madrid
sudo loginctl enable-linger $USER
```

- **Time zone.** `triggers.cron` schedules are read in the machine's local
  time, and servers usually come set to UTC: without the `timedatectl` above,
  a pipeline meant for 03:00 would run at 03:00 UTC. `doctor` and `install`
  show the zone they see.
- **Linger.** Without `enable-linger`, systemd doesn't keep your user session
  around once you close SSH, and user timers don't fire. `pipelines doctor`
  shows this check in red when it's missing, **without failing** (it's
  informational), and `install` **refuses to install** without linger unless
  you pass `--force`. `--dry-run` shows it but doesn't stop.
- **Bash.** On Linux, `shell` steps and `shell:` guards run with
  `bash --posix` instead of `sh`: Ubuntu's `/bin/sh` is dash, which doesn't
  support `set -o pipefail`. `bash` must be installed (it is on any standard
  Debian or Ubuntu); `doctor` checks it.
- **Claude credentials.** A server usually has no Claude Code session:
  generate a subscription token with `claude setup-token` on your machine and
  put it in the data repo's `.env` (`CLAUDE_CODE_OAUTH_TOKEN=...`), or use
  `ANTHROPIC_API_KEY`. `doctor` says which one it sees, without showing the
  value. If both are set, the API key wins.
- **Notifications.** Channel scripts (`notify.channel`) belong to the data
  repo, not the engine. A server has no desktop notifications, so use a
  channel that goes out over the network: for example, a script that posts
  to [ntfy](https://ntfy.sh) with the topic in the data repo's `.env`
  (`NTFY_TOPIC=a-long-hard-to-guess-name`). The topic works like a secret:
  don't put it in the YAML or in a repo.
- **Dashboard.** `pipelines web` listens only on `127.0.0.1`. To see it from
  your laptop, open an SSH tunnel and browse to `http://127.0.0.1:7717`:

  ```bash
  ssh -L 7717:127.0.0.1:7717 <server>   # from your laptop
  pipelines web                         # on the server, inside the data repo
  ```

From there, `pipelines install <name>` works just as on macOS (see
[Putting a pipeline on a schedule](#putting-a-pipeline-on-a-schedule)), and
writes two units to `~/.config/systemd/user/` instead of a plist.

## Your first pipeline in ten minutes

A data repo is a directory with a `pipelines.yaml` at its root. Let's create
one with two pipelines: one that's shell only, and one that adds an `agent`
step. Both examples in this section have been checked against the real CLI.

### 1. A minimal data repo

```bash
mkdir -p my-pipelines/pipelines/hello-world my-pipelines/agents
cd my-pipelines
echo 'channels: {}' > pipelines.yaml
printf '.env\n.params.local.json\n.runs/\n' > .gitignore
```

`pipelines.yaml` can be almost empty, but it has to exist: it's the marker the
engine uses to find the repo root by walking up directories. The three
entries in `.gitignore` are files the engine generates or reads, and they
must never be committed.

Once it grows, a data repo looks like this:

```
my-pipelines/
  pipelines.yaml              # channels, and optionally defaults
  .env                        # secrets (gitignored)
  .params.local.json          # local params, written by `install` (gitignored)
  agents/
    <agent-name>.md           # YAML front matter + Markdown prompt
  pipelines/
    <pipeline-name>/
      pipeline.yaml
      steps/
        <step>.md             # prompts for `agent` steps, by convention
  scripts/
    <notify-channel>.sh       # scripts invoked by `channels.<x>.run`
  .runs/                      # generated by the engine (gitignored)
  .gitignore                  # must include .env, .params.local.json, .runs/
```

### 2. A shell-only pipeline

`pipelines/hello-world/pipeline.yaml`:

```yaml
name: hello-world
description: Minimal example pipeline, shell only.
version: 1

params:
  name:
    description: Who to greet.
    default: world

requires:
  bin: [jq]

steps:
  - id: greet
    type: shell
    run: |
      set -euo pipefail
      echo "greeting {{params.name}}" >&2
      jq -n --arg n "{{params.name}}" '{message: ("hello, " + $n)}'
    outputs:
      message: string

  - id: count
    type: shell
    inputs: [greet.message]
    run: |
      set -euo pipefail
      n=$(printf '%s' "{{greet.message}}" | wc -c | tr -d ' ')
      jq -n --arg n "$n" '{chars: ($n | tonumber)}'
    outputs:
      chars: number
```

Notice three things that are conventions in every pipeline:

- **`name` matches the directory name.** If it doesn't, `validate` fails.
- **A step with `outputs:` writes only its contract's JSON to stdout.**
  Everything else goes to stderr with `>&2`. Here `jq -n` builds the JSON.
- **`{{...}}` is the only way to pass values between steps and from
  `params`.** In a `run:` block the engine doesn't do text interpolation: it
  replaces each reference with a safe environment variable, so the value is
  never reinterpreted as shell syntax.

Now, from any subdirectory of the data repo:

```bash
pipelines validate               # schema, graph, references and the lint rules
pipelines doctor hello-world     # can this machine run it?
pipelines run hello-world --set name=Dani
pipelines status hello-world
pipelines show hello-world <run-id>
```

`run` prints one line per step and then the final status with the run id:

```
  ✓ greet                success
  ✓ count                success

success — 2026-10-05T15-57-44-383Z
```

`show` dumps the full `run.json`: you'll see `outputs.message: "hello, Dani"`
on the first step and `outputs.chars: 11` on the second.

### 3. Adding an `agent` step

An agent is a Markdown file with front matter in `agents/`. This is the
minimal one, `agents/summarizer.md`:

```markdown
---
description: Example agent that answers with a minimal JSON object.
---

You are an example agent. Reply with exactly the JSON the step asks for,
with no extra text.
```

The prompt for each `agent` step lives next to the pipeline, by convention
under `steps/`. `pipelines/hello-agent/steps/summarize.md`:

```markdown
Read the file `notes.txt` in your working directory and return a JSON object
with a `summary` field (one sentence) and a `lines` field (the number of
lines in the file).
```

And `pipelines/hello-agent/pipeline.yaml`:

```yaml
name: hello-agent
description: A shell step that prepares data and an agent step that summarizes it.
version: 1

params:
  workdir:
    description: The agent's working directory. It is the only write root.
    required: true

requires:
  agents: [summarizer]
  bin: [jq]

steps:
  - id: prepare
    type: shell
    run: |
      set -euo pipefail
      mkdir -p "{{params.workdir}}"
      printf 'one\ntwo\nthree\n' > "{{params.workdir}}/notes.txt"
      jq -n '{ready: true}'
    outputs:
      ready: boolean

  - id: summarize
    agent: summarizer
    prompt: steps/summarize.md
    cwd: "{{params.workdir}}"
    inputs: [prepare.ready]
    tools: [Read]
    max_cost_usd: 0.5
    outputs:
      summary: string
      lines: number
```

What changes compared to a `shell` step:

- `agent:` and `prompt:` instead of `run:`. `agent` is the implicit type.
- `cwd` is the sandbox's write root. The engine **does not create it**, which
  is why the previous step does.
- `tools: [Read]` is everything the agent is allowed to do. Without `tools:`
  it gets `Read`, `Grep` and `Glob`.
- `max_cost_usd` caps the spend of this particular step.

`agent` steps authenticate with your Anthropic API key, read from the data
repo's `.env` (gitignored):

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' >> .env
```

```bash
pipelines validate hello-agent
pipelines doctor hello-agent          # also checks the agent and your Anthropic API key
pipelines run hello-agent --set workdir=/tmp/hello-agent
```

With this you have the building blocks of any real pipeline. The next leap is
declaring `triggers`, `when` and `notify`, which is what the rest of this
guide is about. The full contract for every field is in the
[`pipeline.yaml` reference](docs/reference.md#pipelineyaml-reference).

## Operating day to day

### Checking how things are going

```bash
pipelines status                     # latest runs of every pipeline
pipelines status nightly-report -n 10
pipelines show nightly-report <run-id>           # the full run.json
pipelines show nightly-report <run-id> collect   # a single step, with its denials if any
pipelines web                        # local read-only dashboard at http://127.0.0.1:7717 (overview, /costs, pipelines, runs and logs)
```

The `RunRecord` includes a `notify` entry whenever the channel was invoked:
the channel, its exit code, the timestamp and the tail of its output. That
way you can confirm the email really went out without opening your inbox.

### Reading a `skipped`

A `skipped` caused by a `throttle` is normal and expected: a `docs-review`
pipeline with a 46 h throttle on a nightly cron skips most nights by design.
What you should look at is `skipReason` in `run.json`, or the reason column in
`status`.

A pipeline can go on skipping silently for weeks because of a broken guard,
and the data repo will look exactly as if it were working. It has happened to
us. That's why every pipeline with `triggers` and `notify` must declare
`notify.stale_after` (the linter enforces it, rule R4): it turns that silence
into an email. Note that `stale_after` covers the silence of a pipeline that
DOES run and then skips or fails; it does NOT cover a `launchd` job that has
stopped firing, because with no run there's nothing to evaluate (the same
goes for a `systemd` timer). For that, today you only have `pipelines web`
(its health panel), `launchctl print` or `systemctl --user list-timers`.

### Reading a `failed`

`pipelines show <name> <run-id>` tells you which step failed and, in its
`error`, the exit code plus the last lines of stderr. Your notification
channel receives the same information in `PIPELINES_NOTIFY_REASON`, so the
failure email can carry it. If the failure was an external hiccup, resume
from the failed step with the original params:

```bash
pipelines resume <name> <run-id>
```

Keep in mind that a `failed` isn't always a fault of the engine or of the
pipeline. A `repo-audit` pipeline, for example, might have its final
`verdict` step exit with 1 on purpose when it finds problems: the red run
**is** the alert.

### Where everything lives

| What | Where | Notes |
|---|---|---|
| Run history | `.runs/` in the data repo | Gitignored. One subdirectory per pipeline and per run. |
| Locks | `.runs/.locks/<pipeline>.lock` | If a run died holding the lock, `run` exits with 3 until it's cleared. |
| Installed params | `.params.local.json` in the data repo | Gitignored. Written by `install --set`. |
| Secrets | `.env` in the data repo | Gitignored. Only names go in the YAML, never values. |
| Workspaces | By convention, `~/Library/Application Support/pipelines/workspaces/<pipeline>/` (passed in through a param) | Each pipeline's own clones. **Pipelines shouldn't work in the operator's checkouts**: to see what they produce, `git fetch` in your checkout. |
| Scheduled jobs | macOS: `~/Library/LaunchAgents/cat.start.pipelines.<name>.plist`. Linux: `~/.config/systemd/user/cat.start.pipelines.<name>.{service,timer}` | Derived from `triggers.cron`. No param values inside. |
| Job logs | macOS: the path set in the plist (`StandardOutPath` / `StandardErrorPath`), by default `~/Library/Logs/pipelines-<name>.log`. Linux: `~/.local/state/pipelines/logs/pipelines-<name>.log` | What happened **before** the engine got as far as writing to `.runs/`. |

### Checking state under `launchd`

```bash
launchctl print gui/$(id -u) | grep cat.start.pipelines   # loaded jobs and their last exit code
launchctl print-disabled gui/$(id -u)                     # which ones are disabled
```

To check how a pipeline behaves under cron, fire the real plist instead of
imitating its environment with `env -i`: `launchd` provides `USER`,
`LOGNAME`, `SHELL` and `TMPDIR`, and a hand-made imitation doesn't. A loaded
job can be triggered right now with:

```bash
launchctl kickstart -k gui/$(id -u)/cat.start.pipelines.<name>
```

This runs the real pipeline, guards included: if the `throttle` hasn't
expired, you'll see a `skipped`, which is information too. (From the CLI,
`pipelines run <name> --force` skips the `when` guards, but not the preflight
checks.)

### Checking state under `systemd`

```bash
systemctl --user list-timers 'cat.start.pipelines.*'              # next firings
systemctl --user status cat.start.pipelines.<name>.timer
journalctl --user -u cat.start.pipelines.<name>.service           # service start-up
tail -f ~/.local/state/pipelines/logs/pipelines-<name>.log        # the job's output
systemctl --user start cat.start.pipelines.<name>.service         # fire it now
```

If `systemctl --user` says it can't connect to the bus, open a real session
(SSH as that user, not `su` or `sudo -u`) or set
`XDG_RUNTIME_DIR=/run/user/$(id -u)`.

## Putting a pipeline on a schedule

The engine **has no scheduler**. `pipelines install` translates
`triggers.cron` into a `launchd` plist (macOS) or a `.service` + `.timer`
pair for `systemd` (Linux) and loads it. The YAML is the single
source of truth for the cadence: the plist doesn't duplicate it, it derives
from it.

Here is a scheduled pipeline that reports on a repository every night, only
when there's something new, and notifies through a channel called `email`:

```yaml
name: nightly-report
description: Summarizes the day's commits in a repository and emails the result.
version: 1

params:
  repo:
    description: Path to the repository to report on.
    required: true

requires:
  bin: [git, jq]

triggers:
  - cron: "0 3 * * *"

when:
  - throttle: 20h
  - changed:
      path: "{{params.repo}}"
      since: last_success

notify:
  on: [failed]
  stale_after: 72h
  channel: email

steps:
  - id: collect
    type: shell
    run: |
      set -euo pipefail
      n=$(git -C "{{params.repo}}" log --since=24.hours --oneline | wc -l | tr -d ' ')
      jq -n --arg n "$n" '{commits: ($n | tonumber)}'
    outputs:
      commits: number
```

The channel is declared once, in the data repo's `pipelines.yaml`. Its script
receives the run's name, id, status and reason through `PIPELINES_NOTIFY_*`
environment variables, plus the secrets listed under `env:`:

```yaml
channels:
  email:
    type: shell
    env: [SMTP_PASSWORD]
    run: scripts/notify-email.sh
```

### Installing

```bash
pipelines doctor <name> [--set key=value ...]
pipelines install <name> --set key=value --dry-run   # prints the plist (or units), touches nothing
pipelines install <name> --set key=value
launchctl print gui/$(id -u)/cat.start.pipelines.<name>      # on Linux: systemctl --user status cat.start.pipelines.<name>.timer
```

`install` writes the params to `.params.local.json`, generates the plist (or
the units) with no values inside, computes the `PATH` from `requires.bin` and from the
`command` of any `mcp_servers`, and checks that this `PATH` resolves
everything before writing anything. It stops if `doctor` is red or if it
detects someone else's job that seems to do the same thing; `--force`
overrides the stop, but still warns.

Only the subset of cron that `launchd` and `systemd` can both express is
translated: `*`, fixed values and lists (`0,30`). Ranges and steps (`*/15`)
are rejected with an explicit error, on Linux too: the subset is the same on
both. On Linux, `install` also stops if linger is off (see
[Install on Linux](#install-on-linux)).

### Taking over from an old cron job

When a pipeline replaces a script that was already running on its own, **the
handover is manual, and `launchctl disable` is not optional**. A `bootout`
only unloads the job from the current session: without `disable`, the old job
comes back at the next boot and the work gets done twice.

```bash
launchctl bootout gui/$(id -u)/<old-label>
launchctl disable gui/$(id -u)/<old-label>
launchctl print-disabled gui/$(id -u) | grep <old-label>    # must say "disabled"
```

On Linux the equivalent is `systemctl --user disable --now <old-unit>.timer`.
Don't leave out `--now`:
`disable` alone only removes the automatic start, and the timer keeps firing
until the next boot.

If you have anything that watches your list of scheduled jobs, remove the old
label from it too, or it will report a "missing" job that you retired on
purpose.

Don't count on `pipelines install` to catch this collision for you. It runs
two scans. The first compares the paths in the params against the contents of
the other plists, but since each pipeline has its own workspace it usually
shares no path with the script it replaces. The second looks for other
enabled jobs whose label ends in `.<name>`, so it only helps if the old job
happens to be named like the pipeline. The collision in a migration is
semantic, and beyond those two checks there's no safety net: it's up to the
operator to disable the old job and confirm it with `print-disabled`.

Leave the old script and plist on disk until the new pipeline has run green
for a few nights: they're your way back.

### Uninstalling

```bash
pipelines uninstall <name>     # unloads the job and deletes its plist (or .service and .timer); keeps .params.local.json and the logs
```

## Writing pipelines that survive the night

On top of the schema and the references, `pipelines validate` applies five
fixed rules to the shell text. Each one comes from a real incident, and the
list is deliberately not configurable:

| Rule | What it catches | Why |
|---|---|---|
| R1 | A `{{...}}` inside single quotes or a `<<'EOF'` heredoc | Bash doesn't expand the engine's safe variable there, and the step gets an empty value. |
| R2 | `\s` in a `grep -E` pattern | It isn't POSIX, and macOS `grep` doesn't accept it. Use `[[:space:]]`. This one cost ten silent nights. |
| R3 | A multi-line `run:` that doesn't start with `set -euo pipefail` | Without it, a command that fails halfway leaves the step marked as successful. |
| R4 | `triggers:` and `notify:` without `notify.stale_after` | A pipeline held back by a guard has no error to report, only absence. |
| R5 | An assignment `x=$(… grep …)` without `\|\|` inside the substitution | Under `set -e`, a `grep` with no matches kills the step before it reaches the fallback. |

`pipelines validate --file <path>` validates a draft before it exists under
`pipelines/<name>/`. Details in
[`validate`: the five rules and `--file`](docs/reference.md#validate-the-five-rules-and---file).

Beyond the linter, these are the conventions every pipeline should follow:

- **Every variable value goes through `params`.** Nothing hardcoded in a
  `run:` or in a prompt.
- **Secrets by name only** (`requires.env`), with the value in `.env`. A
  `{{secrets.*}}` reference may only appear in the prompt of an `agent` step;
  in a `run:` it's a validation error.
- **What the agent claims, a `shell` step verifies.** An agent saying it
  saved a screenshot doesn't prove the file exists: follow the agent step
  with a `shell` step that checks it.
- **A `when:` guard doesn't clean anything up.** It's evaluated before any
  step runs; if it depends on state that only a step clears, the pipeline
  blocks itself forever. Cleanup belongs inside a step.
- **Use `always:` for anything ephemeral**: closing browsers, emptying work
  directories, deleting temporary clones.
- **Make `stale_after` somewhat longer than the `throttle`**, so that silence
  raises an alert.
- A step whose predecessor was skipped is skipped in cascade: a missing
  reference in a step-level `when:` counts as false, not as an error.

## Pipelines Cloud (optional)

> Pipelines Cloud is not available yet: the server and the Mac app are still in development. The connector ships now so
> it is ready when they launch; until then `pipelines cloud link` has no server to talk to.

Pipelines Cloud is an **optional, paid** connector that lets you see, from the Mac app, how your pipelines are doing
across all your machines: each repo's overview, the runs, the spend, and alerts when a run fails or an always-on
machine goes quiet. You subscribe from the app. If you never link a repo, the engine makes no network request for this:
everything else works exactly as before.

**Linking a repo.** In the app, ask for a code; then, from the data repo:

```bash
pipelines cloud link 7KQ-4MD     # the code from the app; it expires and works once
pipelines cloud status           # is it linked, to which account, when was the last good send, is the job loaded?
```

`link` stores a token in `cloud.json`, sends the history of the last 90 days (it is stored but never raises alerts),
and installs a job (`cat.start.pipelines-cloud`) that sends a heartbeat every 10 minutes. From then on the runner also
reports each step while a run is in progress, and its final state when it closes. The run itself is never delayed or
failed by this; at the end the process may stay up for at most 5 seconds. Each repo is linked separately; all the repos on a machine share the same job and the same server.

**What is sent, and what is not.** A status summary travels:

- about the machine: its own id, its name, the system (`macos` or `linux`), the scheduler, the time zone and the engine
  version;
- about each pipeline: name, description (the one you wrote in the YAML), verdict, trigger and work status, the cron expressions from the YAML and the
  next run; if it cannot be read, only its name and a short engine message saying why (the first paragraph of the
  error, 200 characters at most);
- about each run: pipeline, id, status, dates, duration, cost, whether it was forced, the reason for a skip and, per
  step, its id, type, status, duration, cost, spend cap and denied actions;
- about the repo: only the last segment of its path (`my-pipelines`, not `~/my-pipelines`);
- if a run failed: the step that failed and the last lines of its error, at most 5 lines and 500 characters. That text
  (and the reason for a skip) is written by the process or the guard, so whatever a command prints when it fails can
  travel inside it: paths, host names or an undeclared token. Secrets declared in `requires` are replaced with
  `[redacted]`; do not print secrets to stderr. The message of a pipeline that cannot be read is free text too: it can
  name a field or a step of the YAML, or the path of a file that could not be opened, but not the line of the YAML
  that failed.

**Never sent:** logs, step outputs, prompts, `params`, secrets or `.env`, file contents, the pipeline YAML, or full
paths as a field (one can appear inside the error text). The exact fields, the error clipping and where everything
lives (`cloud.json`, the ledger of what was sent, and the job) are in
[`docs/reference.md`](docs/reference.md#what-the-cloud-mode-sends).

**Unlinking.**

```bash
pipelines cloud unlink           # the server revokes the token and deletes the repo's data; its entry here is removed
```

If it was the last linked repo, `unlink` also removes the job. With no network, or if the server does not confirm the
deletion, the repo is unlinked on the machine (with a warning) and its data stays on the server until you delete it
from the app. At any time you can remove a repo, a machine or the whole account from the app.

## Developing the engine

```bash
bun test              # the full suite
bun x tsc --noEmit    # typecheck
```

The plugin lives in [`claude-plugin/`](claude-plugin/) and the marketplace
that lists it in `.claude-plugin/marketplace.json`. `bun test` checks every
skill against the real CLI and schema: each `pipelines …` command and option
a skill cites must exist, and each ```` ```yaml ```` block must parse as a
pipeline. Its behaviour is checked with evals, which cost money and are run
by hand before a change to the skills, not in CI:

```bash
claude plugin eval claude-plugin --scaffold --runs 1 --no-publish \
  --allow-tools Write Edit \
  'Bash(bun run ./engine/src/cli/index.ts validate:*)' \
  'Bash(bun run ./engine/src/cli/index.ts status:*)' \
  'Bash(bun run ./engine/src/cli/index.ts show:*)' \
  'Bash(command -v pipelines)' 'Bash(test -f ~/agentic-pipelines/src/cli/index.ts)'
```

Only the commands that read are granted: a skill that tried to install, run
or uninstall on its own is denied, and the case's graders see the attempt,
instead of a real job landing in your scheduler.

Each case in `claude-plugin/evals/` starts from a copy of
`claude-plugin/evals/fixture-repo/`, a small data repo with two fabricated
failed runs, and a copy of this engine in `./engine`. `cli-discovery` has no
engine copy: what it finds depends on the machine that runs it.

`src/` is organized by responsibility: `schema/` (Zod, strict mode),
`graph/` (dependencies and cycles), `guards/` (`when`), `runner/`
(orchestration, `shell` and `agent` steps, the filesystem guard), `lint/`
(the five rules), `install/` (launchd and systemd), `notify/`, `runs/` (persistence),
`web/` (the dashboard) and `cli/`. Every lint rule and every engine
capability started life as a failing test.

The diagrams in this guide are generated with
[archify](https://github.com/tt-a1i/archify) from the JSON sources in
[`docs/diagramas/`](docs/diagramas/). The SVG embedded in this README is
exported from the interactive viewer itself (Export → SVG) and saved next to
the HTML.

## Further reading

- [`docs/reference.md`](docs/reference.md): the full contract of
  `pipeline.yaml`, the security model, `pipelines.yaml`, secrets, every
  command, exit codes, `.runs/` and known limitations.
- [pipelines-starter](https://github.com/startcat/pipelines-starter): seven
  ready-to-use pipelines to install as they are or copy as examples.

## License

MIT. See [LICENSE](LICENSE).

Built by [Start.cat](https://start.cat), a software studio in Barcelona.
