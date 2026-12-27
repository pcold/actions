# actions

Shared GitHub composite actions.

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
- **The wrong payer.** The action stops before the review if another Anthropic sign-in is set. See [What it refuses to run beside](#what-it-refuses-to-run-beside).

These guards do not cover two cases:

- The contract and the rule files come from the pull request's head, so a pull request can edit the rules that it is checked against.
- If you set `mcp-tools`, the action starts the servers in the head's `.mcp.json`. A pull request can edit that file to run its own commands in your job. Set `mcp-tools` only if you trust everyone who can trigger the workflow.

### Usage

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
      - uses: pcold/actions/claude-review@<40-char-sha>
        with:
          contract: docs/review-contract.md
          rule-files: |
            - docs/style.md
            - docs/testing.md
          model: claude-sonnet-5-6
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

Replace `<40-char-sha>` with the full SHA of the commit you want to pin. This command prints the latest one on `main`:

```sh
gh api repos/pcold/actions/commits/main --jq .sha
```

Keep the job's `timeout-minutes` above the action's, so that the action can report its own timeout.

### Inputs

| Input | Required | Default | Value |
| --- | --- | --- | --- |
| `contract` | yes | | Path of the review contract, which sets what to check and how severe each problem is |
| `rule-files` | yes | | Paths of the rule files, one on each line |
| `model` | yes | | Model ID |
| `instructions` | no | empty | Text added to the end of the prompt |
| `max-turns` | no | `80` | Turns before the review stops as incomplete |
| `timeout-minutes` | no | `25` | Minutes before the review stops as incomplete |
| `mcp-tools` | no | empty | Tools from the servers in `.mcp.json` that the agent may call, separated by commas without spaces |
| `review-auth` | no | empty, which means `sub` | `sub` bills a Claude subscription, and `api` bills Console API credits |
| `claude-code-oauth-token` | on `sub` | empty | OAuth token of the Claude subscription. Leave it empty on `api`. |
| `anthropic-federation-rule-id` | on `api` | empty | Federation rule ID. Leave it empty on `sub`. |
| `anthropic-organization-id` | on `api` | empty | Organization ID. Leave it empty on `sub`. |
| `anthropic-service-account-id` | no | empty | Service account ID, for `api` only |

### What it leaves

- **A summary comment.** It reads "Review running" during the review, then shows the verdict, the count for each severity, and a `Review auth:` line that names who paid. The job log has the same line. Each later run edits the same comment. If the review stops early, the comment says "Review incomplete" and gives the reason.
- **A comment for each new finding.** The comment is on the finding's line. If the diff does not contain that line, the finding becomes an ordinary pull request comment.
- **`$RUNNER_TEMP/claude-review-messages.json`.** This file is a JSON array of the messages from the agent's run. The action writes it last, after the final summary, for both finished and incomplete reviews. An incomplete review fails the step, so a later step that reads the file needs `if: always()`. The file is missing if the action stops before the review starts, if the job is cancelled, or if the final summary cannot be posted.

### Requirements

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
