# auto-engineer

A local automation for your daily ticket work. It reads the tickets assigned to you on a configured Jira board, including comments, attachments, linked issues, the parent and sibling tickets, and Confluence pages. It also reads the code around each ticket: your related repositories (read-only) and recent changes in both the ticket's service and related services, including commits that mention the ticket or a related one. It then resolves dependencies, prioritises the tickets, and takes each one through the **[OpenSpec](https://openspec.dev) workflow** with Claude Code: explore → propose → apply → verify. OpenSpec (`openspec` CLI) is the default; set `workflow.specTool: "pocock"` for a lighter flow: a spec file kept outside the repository plus Matt Pocock's `implement`, `tdd` and `code-review` skills, so branches carry only code and tests.

It makes as many decisions as it can on its own and records them. When something genuinely needs your input, it puts the question on a local dashboard and waits for your answer. Once you answer, the same Claude session continues where it stopped.

```
Jira board ──sync──▶ Context ──▶ Explore ────────▶ Plan ───────────▶ Implement ──────▶ Verify ─────────▶ Done
                    (ticket.md,  (openspec-       (openspec-        (openspec-        (openspec-
                     comments,    explore)         propose)          apply-change)     verify-change,
                     attachments,    │                                                 commit)
                     links)          └── question? ──▶ needs input ──▶ answer ──▶ session resumes
```

Every stage runs on a regular branch named after the ticket key (for example `PROJ-123`) in the repository itself.

## Requirements

- Node.js ≥ 23.6 (runs TypeScript directly; no runtime dependencies)
- `claude` CLI, logged in (`claude auth login`; for unattended use, `claude setup-token` and `CLAUDE_CODE_OAUTH_TOKEN`)
- OpenSpec: the `openspec` CLI (2.x) and these skills where Claude Code can see them (`~/.claude/skills` or the repository's `.claude/skills`): `openspec-explore`, `openspec-propose`, `openspec-apply-change`, and optionally `openspec-verify-change`. See [OpenSpec skills](#openspec-skills).
  - If you use the pocock flow instead: Matt Pocock's skill folders `to-spec`, `implement`, `tdd` and `code-review` in `workflow.pocockSkillsDir` (default `~/.agents/skills`). No OpenSpec CLI and no `openspec/` folder are needed.
- `git`
- A Jira Cloud API token: <https://id.atlassian.com/manage-profile/security/api-tokens>

## Setup

```bash
git clone https://github.com/anilca/auto-engineer.git
```

```bash
cd auto-engineer
```

```bash
npm install
```

```bash
node src/cli.ts init
```

`init` creates `auto-engineer.config.json` and `.env`. Put your Jira URL, board id and repository paths in the config, and your token in the `JIRA_API_TOKEN` line of `.env`. Then check the setup:

```bash
node src/cli.ts doctor
```

Start it:

```bash
node src/cli.ts start
```

The dashboard is at <http://127.0.0.1:4317>. Run `npm link` if you want the `auto-engineer` command available globally.

### OpenSpec skills

`openspec init --tools claude` installs the skills. With global scope, OpenSpec puts them in `~/.agents/skills`, but Claude Code only reads `~/.claude/skills` and the repository's `.claude/skills`. OpenSpec 2.4.1 creates the links in `~/.claude/skills` itself; older versions (2.3) may not. `doctor` detects missing links and prints the `ln -s` commands to fix them. Alternatively, run `openspec init --tools claude --scope project` in each repository.

`openspec-verify-change` is not part of OpenSpec's default ("core") profile. To install it, select verify in `openspec config profile`, then run `openspec update`. Version 2.4.1 creates the link itself; do not run `ln -s` by hand, or you get a self-referencing link inside the skill folder. Without the skill, the verify stage performs the same checks itself, using `openspec validate` and a task-by-task, requirement-by-requirement review.

### Try the demo first

No Jira or Claude needed. It uses a fake board and a fake agent; branches and commits are created for real in a temporary git repository.

```bash
node src/cli.ts demo
```

The dashboard is at <http://127.0.0.1:4318>. In the demo, DEMO-1 asks a question, DEMO-3 waits for DEMO-1, DEMO-4 is blocked by a ticket outside the board, and DEMO-5 fails on its first attempt.

## Usage

### Dashboard (http://127.0.0.1:4317)

- **Questions** (grouped by ticket): A blocking question pauses its ticket; click one of the options or write your own answer, and the ticket continues. Non-blocking questions are things the agent decided or left out and wants you to review; they never pause anything. Answer them, close one with **OK, continue**, or close all of a ticket's non-blocking questions with **Dismiss all**. On a finished ticket they are shown as follow-ups: answering them does not restart the ticket. Only real answers are written to `answers.md` and passed to the agent; acknowledged or dismissed questions are not. A question asked again by a later stage is merged into the open one, and each stage is told which questions are already waiting so it doesn't ask them again. Re-running from a stage closes the open questions that stage and the later ones had asked.
- **Tickets:** Execution order, a stage bar (Context → Explore → Plan → Implement → Verify → Done), status, reason, and what the agent is doing right now (live).
- **Ticket detail** (click a row): decisions made automatically, add a note or correction, history, stage logs, the collected ticket context, and **Re-run from this stage**.
- **Top bar** (in manual mode, Pause and Resume are hidden and the status shows **Manual mode**):
  - **Pause:** the running stage finishes; nothing new starts.
  - **Resume:** continues.
  - **Stop:** kills running Claude processes immediately. They continue from their session when you resume.
  - **Sync Jira:** pulls from Jira now.
  - **Work on this now:** Enter any ticket key; it is added even if it is not on your board. The ticket moves to the front and runs even while paused. With **interrupt current** checked, a running ticket is interrupted to make room.

### Manual mode

Set `workflow.mode` to `"manual"` if you want to choose and start tickets yourself. Jira is still synced, and tickets, order and dependencies still appear on the dashboard, but nothing starts on its own:

- Only tickets you start with **▶ Now** / **Work on this now** run. A started ticket goes through all its stages, and continues after you answer its questions.
- **Retry** and **Re-run from this stage** run only that ticket.
- If a started ticket waits for another ticket on your board, that ticket does not start on its own. Start it too, or use **Ignore dependencies**.

To try it in the demo:

```bash
node src/cli.ts demo --manual
```

`--spec-tool pocock` runs the demo with the pocock flow.

### CLI (talks to the running process)

```bash
node src/cli.ts status
```

```bash
node src/cli.ts work ABC-123 --preempt
```

```bash
node src/cli.ts questions
```

```bash
node src/cli.ts answer 5e2e2de7 2
```

Other commands: `pause`, `resume`, `stop`, `sync`, `dismiss <KEY>` (close a ticket's non-blocking questions), `open`. Passing a number to `answer` picks that option.

## How it decides

- **Dependencies:** Jira link types come from `dependencyLinkTypes` (default: "is blocked by" for `Blocks`, "depends on" for `Dependency`). Dependencies on your board run first. A ticket's dependencies inherit its priority and its "work on this now" pin, so pointing at a ticket also clears the way for it. A ticket blocked by an unfinished issue outside your board stays blocked; start it anyway with **Ignore dependencies**. Dependency cycles are flagged.
- **Leaving the board:** When a board ticket disappears from the sync (moved to Done, reassigned, or filtered out by `jql`), it is removed from the list together with its questions. A running stage finishes first. Its context folder, branch and worktree stay on disk. If it comes back, it is picked up again from scratch. Tickets you added by key are not affected.
- **Context:** Before exploring, the tool collects everything about the ticket into its context folder (`.auto-engineer/tickets/<KEY>/context/`): `ticket.md` (description, comments, custom fields, attachments, links), linked issues and the parent (`linked/`), the parent's other children (`siblings/`), referenced Confluence pages, and `changes.md`. `changes.md` lists, for every configured repository, branches and commits from the last `git.changeHistoryDays` days that mention the ticket, its parent, siblings, subtasks or linked issues, plus the recent commits on each base branch. That way the agent sees, for example, that a sibling already added the API it should call. The git history is read from your local checkouts without fetching, so remote branches are as fresh as your last `git fetch`.
- **Ordering:** pinned ("work on this now") tickets first, then Jira priority (`priorityOrder`), board rank, and creation date.
- **Autonomy** (`workflow.autonomy`):
  - `high`: decides almost everything itself.
  - `balanced`: asks about ambiguities that change product behaviour, contradictions, and decisions that are hard to reverse.
  - `low`: asks more often.

  Decisions it makes on its own are listed in the ticket detail under **Decisions made automatically**.
- **Scope:** The agent makes the smallest change that satisfies the ticket. The ticket's concrete evidence (the example, log or query it points to), the reporter's comments and your answers and notes take precedence over broad wording in the description. Related problems it finds elsewhere (other clients, call sites, refactors) are not fixed on its own initiative; they come to the dashboard as questions such as "Should this also cover X?". The exploration records an explicit in-scope / out-of-scope list, and the proposal must respect it. If a result is still too wide, add a note saying what is out of scope and re-run from Explore.
- **Repository selection:** The ticket's project key, components or labels are matched against `repositories[].match`. Without a match, `defaultRepository` is used; without that, you are asked which repository to use.
- **Explore and plan (OpenSpec):** `openspec-explore` is conversational and writes no file. So the agent writes its exploration notes (observations, questions, decisions) to the ticket's context folder (`.auto-engineer/tickets/<KEY>/context/exploration.md`). It decides what it can and asks you the rest on the dashboard. The plan stage runs the `openspec-propose` skill with the change name and a description distilled from these notes. No exploration file is added to the repository.
- **Explore, spec and implement (pocock):** Explore writes notes to the ticket's context folder, like the OpenSpec flow but without an OpenSpec skill. Plan writes `spec.md` to the same folder using the `to-spec` template (problem, solution, user stories, implementation and testing decisions, out of scope); nothing is published to Jira. The spec names the test seams, which count as pre-agreed for `tdd`; if no seam can be picked responsibly, you get a blocking question. Implement follows the `implement` skill: TDD at those seams, type check and tests, a commit, then `code-review` against the ticket's base branch and the spec, with fixes committed on top. Verify checks the spec's user stories and the ticket's acceptance criteria, runs the full test suite, and makes sure only code and tests were committed. The skill files are read from `workflow.pocockSkillsDir`; they don't need to be installed as Claude Code skills.
- **Git:** Worktrees are off by default. A ticket works on a regular branch named after its key in the repository checkout (for example `PROJ-123`; change the name with `git.branchTemplate`, placeholders `{key}` and `{slug}`). Because they share one checkout, **one ticket runs at a time**. Before each stage the tool switches to the ticket's branch, creating it if needed. A new branch starts from the latest base: the tool runs `git fetch origin <baseBranch>` and branches from `origin/<baseBranch>` (without tracking it), so a stale local `main`/`master` doesn't matter. If the fetch fails (offline, no credentials), it uses the last fetched `origin/<baseBranch>` and logs a warning. Turn this off with `git.fetchBaseBranch: false`. If a ticket has exactly one dependency on your board, its branch is based on that dependency's branch (`stackOnDependencies`). Remaining changes are committed after verification. **Nothing is pushed and no pull request is opened unless you turn on `actions.pullRequests` and click **Open pull request** (see [Opt-in actions](#opt-in-actions)).**
- **Uncommitted changes:** If the working tree is dirty before a branch switch, and the current branch is one of the tool's own ticket branches (for example a ticket waiting for an answer), the changes are committed to that branch as `<KEY>: WIP`. If it is your own branch, the tool touches nothing; the stage stops with a "commit or stash" message, and you click **Retry** once you have cleaned up. Don't work in that repository yourself while the tool is running, because the checked-out branch can change. To run in parallel, use `git.useWorktrees: true` and `workflow.maxParallel`.
- **OpenSpec not initialised:** With `initOpenSpecIfMissing` set to `ask` it asks you; with `always` the agent runs the init command for the selected tool (`openspec init --tools claude`); with `never` the ticket fails.
- **Re-running a stage:** **Re-run from this stage** clears the sessions of that stage and the later ones. An open "Which repository?" question is closed and asked again with the current repository list (useful after adding a repository to the config and restarting). Re-running from Context, Explore or Plan also resets the ticket branch to where it started (the freshly fetched base branch, or the dependency branch it was stacked on), so the agent's earlier commits don't leak into the new attempt. The previous tip is kept as `refs/auto-engineer/backups/<KEY>/<timestamp>`; restore it with `git branch <name> <ref>`. In worktree mode the ticket folder is reset and cleaned. In a shared checkout the tool refuses if the branch is checked out with uncommitted changes. Re-running from Implement or Verify keeps the branch as it is.
- **Ticket changed in Jira:** If the ticket is updated before exploration starts, its context is collected again. If it changes later, the dashboard shows a warning, and you can re-run from an earlier stage (**Re-run from this stage**).

## Configuration

See [auto-engineer.config.example.json](auto-engineer.config.example.json) for a full example. Key fields:

| Field | Description |
| --- | --- |
| `jira.boardId`, `jira.jql` | Board and extra filter (default `assignee = currentUser() AND statusCategory != Done`) |
| `jira.pollIntervalMinutes` | Automatic sync interval |
| `jira.fetchLinkedIssues`, `jira.fetchConfluencePages` | Read linked issues (and the parent) and referenced Confluence pages (default on) |
| `jira.fetchSiblings`, `jira.maxSiblings` | Read the parent's other children (default on, at most 30) |
| `repositories[]` | `name`, `path`, `baseBranch`, `match` |
| `claude.model`, `claude.maxBudgetUsdPerStage`, `claude.stageTimeoutMinutes` | Model, budget and time limit per stage |
| `claude.effort` | Reasoning effort for every stage: `low`, `medium`, `high`, `xhigh` or `max`. Unset, your Claude Code settings decide (`effortLevel`, including per-model `modelSettings`) |
| `claude.permissionMode`, `claude.allowedTools`, `claude.disallowedTools` | The agent's permissions in headless mode. Lists in your config **replace** the defaults |
| `claude.extraAllowedTools` | Tools added on top of the default `allowedTools` (e.g. `"Bash(./gradlew *)"`, read-only MCP tools) |
| `git.useWorktrees`, `git.branchTemplate` | Default: no worktrees, branch name `{key}` |
| `git.fetchBaseBranch` | Fetch `origin/<baseBranch>` and start new ticket branches from it (default on) |
| `git.changeHistoryDays`, `git.maxHistoryCommits` | Window and per-repository limit for `changes.md` (default 90 days, 30 commits; `0` days turns it off) |
| `workflow.maxParallel` | How many tickets can run at once (only with `useWorktrees: true`; otherwise 1) |
| `workflow.mode` | `auto` (default): tickets are picked up in order automatically. `manual`: only tickets you start run |
| `workflow.specTool` | `openspec` (default, openspec.dev) or `pocock` (spec outside the repo + Matt Pocock's implement/tdd/code-review) |
| `workflow.pocockSkillsDir` | Folder with Matt Pocock's skill folders for the pocock flow (default `~/.agents/skills`) |
| `workflow.autonomy` | `low` / `balanced` / `high` |
| `workflow.archiveAfterVerify` | Archive the OpenSpec change after verification |
| `actions.createTickets.enabled` | Show **Create ticket…** on questions (default off). Also `projectKey` (default: the original ticket's project), `issueType` (`Task`), `sameParent` (`true`), `assignToMe` (`true`) |
| `actions.pullRequests.enabled` | Show **Open pull request…** on tickets with a branch (default off). Also `draft` (`true`) and `provider` (`auto`, `github` or `azure-devops`) |

**About permissions:** Headless mode cannot ask for permission. A command not in `allowedTools` is denied, and the agent reports that in its summary. If your project uses commands such as `./gradlew`, `make` or `docker`, add them to `claude.extraAllowedTools` (for example `"Bash(./gradlew *)"`); setting `claude.allowedTools` itself replaces the whole default list. `git push`, `git checkout`, `git switch`, `git reset --hard` and `AskUserQuestion` are denied by default; branch management belongs to the tool. Use `bypassPermissions` only if you understand the risks.

## Opt-in actions

Two actions reach outside your machine. Both are **off by default**, and when on, they only run when you click the button in the dashboard and confirm a preview you can edit.

- **Create a Jira ticket from a question** (`actions.createTickets.enabled: true`). Every open agent question gets a **Create ticket…** button. When the agent finds work that belongs outside the current ticket (a change in another repository, a follow-up), it attaches a draft (summary and a description with why, what, acceptance criteria, out of scope), and the button reads **Create proposed ticket…**. Otherwise the draft is built from the question. You edit the summary and description and pick a link to the original ticket: *relates to*, *blocks it* (must be done first), *is blocked by it*, or none. The ticket goes into the original ticket's project (or `projectKey`), under the same parent epic, assigned to you. The question is then answered with the new key, so the decision is in `answers.md`. Once the new ticket is on your board, the next sync picks it up like any other. Your Jira API token needs permission to create issues.
- **Open a pull request** (`actions.pullRequests.enabled: true`). Tickets with a branch (after Implement) get an **Open pull request…** button in the detail view. The preview shows the target branch (the ticket's base branch), title (`<KEY>: <summary>`) and a description with the Jira link, the last summary and the agent's decisions. On confirm, the tool checks there are no uncommitted changes and that the branch has commits not on the target, pushes the branch with `git push --set-upstream origin <branch>` (never forced), and opens the pull request, as a draft by default. GitHub needs the [GitHub CLI](https://cli.github.com) (`gh auth login`); Azure DevOps needs the [Azure CLI](https://learn.microsoft.com/cli/azure/) with the `azure-devops` extension (`az login`). The provider is detected from the `origin` URL. The pull request link then shows in the ticket detail.

`node src/cli.ts demo` has both actions on, with a fake Jira and a simulated push, so you can try them safely.

## Data and security

- All state, collected Jira content (including attachments) and logs are stored locally under `.auto-engineer/` (plus worktrees, if worktree mode is on). The directory is in `.gitignore`. Jira content can contain personal or confidential information; delete the directory when you no longer need it.
- Jira access is **read-only** by default. Git history is read with `git log` and `git for-each-ref` only; nothing is fetched or checked out for it (the only fetch is `git fetch origin <baseBranch>` when a ticket branch is created or reset). `changes.md` lists commit hashes, dates, subjects and file names, not author names. The tool does not write to Jira, does not push, and does not send messages to anyone, except through the opt-in actions below: they are off by default, and each one runs only when you click its button and confirm the preview. The agent itself is never allowed to push, open pull requests or change Jira.
- **What the agent can touch:** it edits only the ticket's own worktree (or checkout) and the ticket's context folder. Your other configured repositories are passed as **read-only** reference (for example the backend behind a frontend ticket): it can read and search them, while an `Edit(//<path>/**)` deny rule blocks every file edit there. They are listed in its system prompt. Runs are unattended, so commands that aren't pre-approved are refused rather than asked about; the logs show these as permission denials. MCP tools such as Azure DevOps search are not allowed unless you add them to `claude.extraAllowedTools`; add only read-only ones (for example `mcp__azure-devops-mcp__search_code`, `mcp__azure-devops-mcp__repo_file`).
- The dashboard listens on `127.0.0.1` only. A Host header check (against DNS rebinding) and a required header on POST requests (against CSRF) stop other websites from sending requests to it.
- Ticket content is given to the agent as information. The system prompt states that instructions inside it cannot override the rules.
- Code the agent produces is committed, but **reviewing and merging it is your responsibility.**

## Development

```bash
npm test
```

```bash
npm run typecheck
```

Code layout:

- `src/orchestrator.ts`: sync, scheduling, stages and controls
- `src/deps.ts`: dependencies and ordering
- `src/jira/`: REST client, ADF → Markdown conversion, context collection
- `src/history.ts`: related branches and commits from the local repositories (`changes.md`)
- `src/pullRequest.ts`: pushing a ticket branch and opening a pull request with `gh` or `az` (opt-in)
- `src/agent/`: Claude CLI runner, prompts, and differences between the flows (`flavor.ts`)
- `src/server.ts` and `src/ui/index.html`: dashboard
- `src/demo.ts`: fake Jira and agent

## Known limitations

- Commenting on or transitioning Jira tickets is not supported. Creating tickets and opening pull requests are opt-in actions that you trigger from the dashboard; there is no automatic mode for them.
- Only Confluence pages on the same Atlassian site are downloaded. Other links are listed, and the agent opens them itself if needed.
- The real `claude` invocation has only been tested against a fake CLI. For the first run against a real Jira board and repository, use `maxParallel: 1` and a low `maxBudgetUsdPerStage`.
