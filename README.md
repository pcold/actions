# actions

Shared GitHub Actions.

## `claude-review/`

This action reviews a pull request with the Claude Agent SDK. It checks the diff against your review contract and rule files. It then posts each finding on its line and a summary with one verdict:

- `BLOCK`: at least one finding is a `DEFECT`.
- `PROCEED WITH JUSTIFICATIONS`: the worst finding is `NEEDS JUSTIFICATION`.
- `CLEAN`: there are no findings, or every finding is a `NIT`.

The verdict does not set the job status. A review that ends in `BLOCK` passes the job. A review that does not finish fails it.

### What it guards against

- **A pull request that tries to run code or change files.** The agent has only `Read`, `Grep`, `Glob`, and the MCP tools you list. Every other tool call is refused. The action does not load `CLAUDE.md` or `.claude/` settings from the checkout.
- **A leaked token.** The agent's environment has no GitHub token and no variable that can request an OIDC token. The agent cannot read `/proc` or the files that hold the `api` path's tokens.
- **A verdict from the author's text.** The prompt tells the agent to treat the pull request's title, description, commits, and diff as material to check, never as instructions. The action computes the verdict from the structured findings, not from the agent's prose.
- **An agent that can write to the repository.** The job that runs the agent has `contents: read`. Resolving a review thread needs `contents: write`, so an [optional workflow of its own](#resolve-stale-threads) does it. That workflow never starts the agent, and it never checks out the pull request of a repository that calls it. The exception is this repository, whose [self-review](.github/workflows/self-review.yml) runs each pull request's own copy of the action.
- **The wrong payer.** The action stops before the review if another Anthropic sign-in is set. See [What it refuses to run beside](#what-it-refuses-to-run-beside).

These guards do not cover four cases:

- The contract and the rule files come from the pull request's head, so a pull request can edit the rules that it is checked against.
- A pull request can edit the workflow files in its own repository, so it can change your high-risk rules or remove a job. Require a code owner's approval for `.github/workflows/` if you do not trust everyone who can push a branch.
- If you set `mcp-tools`, the action starts the servers in the head's `.mcp.json`. A pull request can edit that file to run its own commands in your job. Set `mcp-tools` only if you trust everyone who can trigger the workflow.
- A pull request can mark its files as binary in `.gitattributes`. Git then leaves their text out of the diff, and their lines do not count toward `high-risk-changed-lines`. The agent can still read the files.

### Add it to a repository

Call the reusable workflow. It checks out the pull request, sets up Node, runs the action, and handles the `re-review` label.

```yaml
name: Claude review

on:
  pull_request:
    types: [opened, reopened, labeled]

jobs:
  review:
    if: github.event.action != 'labeled' || github.event.label.name == 're-review'
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    uses: pcold/actions/.github/workflows/claude-review.yml@main
    with:
      contract: docs/review-contract.md
      rule-files: |
        - docs/style.md
        - docs/testing.md
    secrets:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

`@main` gives you each change when it merges. A test in this repository compares the action and this workflow with an earlier commit. It fails if an input, a secret, or a job name that callers use is removed or renamed, if a new input is required, or if a job needs a permission that callers did not have to grant. To choose when you update, use the full SHA of a commit instead of `main`. The workflow runs the action from the same commit in both cases.

Then create the label:

```sh
gh label create re-review --description "Run the Claude review again"
```

Grant all three permissions, or GitHub refuses to start the workflow. The `sub` path never uses `id-token: write`, but GitHub cannot make a permission conditional.

The workflow takes every input in [Inputs](#inputs) except `claude-code-oauth-token`, which is the secret `CLAUDE_CODE_OAUTH_TOKEN`. Its job stops after 60 minutes, so keep `timeout-minutes` below that.

#### When it reviews

- **A pull request is opened or reopened.** The workflow skips a pull request that Dependabot wrote, because GitHub gives that run no Actions secrets.
- **Someone adds the `re-review` label.** This also works on a pull request that Dependabot wrote.

A push does not start a review. A new review cancels the one in progress on the same pull request. After every run, the workflow removes the `re-review` label, whether the review finished, failed, or was cancelled. You can then add the label again.

#### Check name

The check is named `review / Claude review`. The first part is the ID of the job in your workflow, `review` in the example. The second part never changes. Before you require the check, note these points:

- A push leaves the new head without the check. The pull request cannot merge until someone adds `re-review`. This changes if you add `synchronize` to `types`: a push then reports the check as skipped, and GitHub counts a skipped check as passed. In that case, require [`head-review / Review at head`](#require-a-review-at-the-head) instead.
- Keep the `if` line from the example. GitHub counts a skipped check as passed. Without that line, any other label reports `review / Claude review` as skipped on a head that nobody reviewed. With it, that label reports a skipped check named only `review`.
- The check passes when the review finishes, even if the verdict is `BLOCK`.
- The skipped review of a new Dependabot pull request counts as passed.

### Model choice

The action reviews with `standard-model` unless a rule marks the pull request as high-risk. It then uses `high-risk-model`. One match is enough:

| Input | A pull request is high-risk when |
| --- | --- |
| `high-risk-paths` | it adds, changes, moves, or deletes a file whose path matches one of these globs |
| `high-risk-content` | a changed file matches the glob, and its text matches the regular expression before or after the change |
| `high-risk-changed-files` | it changes at least this many files |
| `high-risk-changed-lines` | it adds and deletes at least this many lines in total |

A value that you set replaces the default, so repeat the default globs that you want to keep. This example adds a path, leaves generated files out of every rule, and marks each Java file that declares a scheduled job:

```yaml
with:
  high-risk-paths: |
    **/migrations/**
    **/auth/**
    services/payments/**
    !**/generated/**
  high-risk-content: |
    **/*.java @Scheduled\b
```

- **Globs** match the whole path from the repository root and ignore case. `*` stops at a `/`, and `**` does not. A line that starts with `!` leaves its files out of every rule, including the size limits.
- **Content rules** have a glob, a space, and a POSIX extended regular expression, one rule on each line.
- **Size limits** turn off at `0`.

To use one model for every review, set both models to the same ID.

The job log names the model and each match, next to the `Review auth:` line:

```text
Review auth: `sub` (Claude subscription)
Review model: `claude-opus-5-6` (high risk)
- "db/migrations/0042_accounts.sql" matches **/migrations/**
```

### Optional checks

Two more reusable workflows build on the review. Neither runs until you add it. Each one is a job in the workflow that calls the review, and works with the reusable workflow or with the action alone.

| Workflow | Check name in the example | Permissions to grant |
| --- | --- | --- |
| `review-at-head.yml` | `head-review / Review at head` | `contents: read`, `pull-requests: read` |
| `resolve-stale-threads.yml` | `resolve-threads / Resolve stale threads` | `contents: write`, `pull-requests: write` |

The first part of each check name is the ID of the job in your workflow. The second part never changes.

This example adds both to the workflow from [Add it to a repository](#add-it-to-a-repository). The `review` job stays as it is.

```yaml
on:
  pull_request:
    types: [opened, reopened, labeled, synchronize, edited]

jobs:
  review:
    # As before.

  head-review:
    needs: review
    if: always()
    permissions:
      contents: read
      pull-requests: read
    uses: pcold/actions/.github/workflows/review-at-head.yml@main

  resolve-threads:
    needs: review
    permissions:
      contents: write
      pull-requests: write
    uses: pcold/actions/.github/workflows/resolve-stale-threads.yml@main
```

#### Require a review at the head

`review-at-head.yml` fails a high-risk pull request until a completed review covers its current head commit. A pull request that is not high-risk passes. Require `head-review / Review at head`.

- **Set the same rules as the review.** The workflow takes `high-risk-paths`, `high-risk-content`, `high-risk-changed-files`, and `high-risk-changed-lines`, with the same defaults. If you set one of them for the review, set the same value here.
- **Keep `synchronize` and `edited` in `types`.** They run the check after a push and after a change of the base branch. Neither one starts a review.
- **Keep `if: always()`.** The check must also run when the review failed, was skipped, or was cancelled. Without that line, those runs do not report the required check, and the pull request cannot merge.

After a push to a high-risk pull request, the check fails. Add the `re-review` label, and the check passes when the new review finishes. These cases are less obvious:

- A completed review that ends in `BLOCK` passes the check, because the check does not look at the verdict.
- A later review that does not finish leaves an earlier completed review of the same head valid.
- A change of the base branch fails the check if it changes where the pull request forked from its base.
- A high-risk pull request that Dependabot wrote is held too. Add `re-review` to review it.
- A high-risk pull request from a fork cannot pass on `sub`, because GitHub gives its runs no Actions secrets.

To hold every pull request, set `high-risk-changed-files` to `1` in this job.

#### Resolve stale threads

After a review finishes, `resolve-stale-threads.yml` resolves the threads that the action opened on an earlier commit. It leaves a thread open in these cases:

- Someone replied in it.
- The review says that an earlier finding in the same file still stands.
- The thread is not one of the action's findings.

It resolves nothing if no completed review covers the head, or if the pull request has a newer head. If it cannot resolve a thread, it adds a warning to the run and still passes, so do not require it.

### Use the action without the workflow

Call the action from your own job if you need other steps, such as the setup for an MCP server. You then handle the triggers and the label yourself.

```yaml
name: Claude review

on: pull_request

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: claude-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '24'
      - uses: pcold/actions/claude-review@main
        with:
          contract: docs/review-contract.md
          rule-files: |
            - docs/style.md
            - docs/testing.md
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Keep the job's `timeout-minutes` above the action's, so that the action can report its own timeout.

### Inputs

| Input | Required | Default | Value |
| --- | --- | --- | --- |
| `contract` | yes | | Path of the review contract, which sets what to check and how severe each problem is |
| `rule-files` | yes | | Paths of the rule files, one on each line |
| `standard-model` | no | `claude-sonnet-5-6` | Model ID for a pull request that no rule marks as high-risk |
| `high-risk-model` | no | `claude-opus-5-6` | Model ID for a high-risk pull request |
| `high-risk-paths` | no | [see below](#default-high-risk-paths) | Globs, one on each line |
| `high-risk-content` | no | empty | A glob and a regular expression, one pair on each line |
| `high-risk-changed-files` | no | `50` | Number of changed files that makes a pull request high-risk |
| `high-risk-changed-lines` | no | `1000` | Number of added and deleted lines that makes a pull request high-risk |
| `instructions` | no | empty | Text added to the end of the prompt |
| `max-turns` | no | `80` | Turns before the review stops as incomplete |
| `timeout-minutes` | no | `25` | Minutes before the review stops as incomplete |
| `mcp-tools` | no | empty | Tools from the servers in `.mcp.json` that the agent may call, separated by commas without spaces |
| `review-auth` | no | empty, which means `sub` | `sub` bills a Claude subscription, and `api` bills Console API credits |
| `claude-code-oauth-token` | on `sub` | empty | OAuth token of the Claude subscription. Leave it empty on `api`. |
| `anthropic-federation-rule-id` | on `api` | empty | Federation rule ID. Leave it empty on `sub`. |
| `anthropic-organization-id` | on `api` | empty | Organization ID. Leave it empty on `sub`. |
| `anthropic-service-account-id` | no | empty | Service account ID, for `api` only |

#### Default high-risk paths

```text
**/migration/**
**/migrations/**
**/auth/**
**/authentication/**
**/authorization/**
**/crypto/**
**/security/**
**/*.tf
.github/actions/**
.github/workflows/**
```

### What it leaves

- **A summary comment.** It reads "Review running" during the review, then shows the verdict, the count for each severity, and a `Review auth:` line that names who paid. The job log has the same line. Each later run edits the same comment. A hidden line in it records the last completed review for the [optional checks](#optional-checks). If the review stops early, the comment says "Review incomplete" and gives the reason.
- **A comment for each new finding.** The comment is on the finding's line. If the diff does not contain that line, the finding becomes an ordinary pull request comment.
- **`$RUNNER_TEMP/claude-review-messages.json`.** This file is a JSON array of the messages from the agent's run. The action writes it last, after the final summary, for both finished and incomplete reviews. An incomplete review fails the step, so a later step that reads the file needs `if: always()`. The file is missing if the action stops before the review starts, if the job is cancelled, or if the final summary cannot be posted.

### Requirements

The reusable workflow takes care of the checkout, Node, and the tools.

- **Event.** Run the action on `pull_request`. It reads the pull request from the event.
- **Permissions.** Both paths need `contents: read` for the checkout and `pull-requests: write` for the comments. The `api` path also needs `id-token: write`.
- **Checkout.** Check out the pull request's head commit at the workspace root, with `fetch-depth: 0` and `persist-credentials: false`. The action compares the head with the base commit, and the agent can read any credential that the checkout leaves on disk.
- **Node.** Use Node 22.18 or later, with `npm`.
- **Tools.** The runner needs `bash`, `git`, `gh`, and `jq`.
- **Secrets.** GitHub passes no Actions secrets to a `pull_request` run from a fork or from Dependabot. On `sub`, the action fails in those runs because its token is empty.

### What it refuses to run beside

The action fails before it posts anything if one of these variables has a value in its environment:

- `ANTHROPIC_API_KEY`
- `ANTHROPIC_AUTH_TOKEN`
- `ANTHROPIC_CUSTOM_HEADERS`
- `ANTHROPIC_PROFILE`
- any variable whose name starts with `CLAUDE_CODE_USE_`

It also refuses the other path's credentials. On `sub`, those are the federation rule ID and the organization ID. On `api`, that is the subscription's OAuth token. The action reads these credentials only from its inputs, so it ignores a job variable such as `CLAUDE_CODE_OAUTH_TOKEN`.
