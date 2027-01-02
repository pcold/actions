# actions

Shared GitHub Actions.

## `claude-review/`

This action reviews a pull request with the Claude Agent SDK. It checks the diff against your review contract and rule files. It then posts each finding on its line and a summary with one verdict:

- `BLOCK`: at least one finding is a `DEFECT`, or `nits-block` is `true` and there is any finding.
- `PROCEED WITH JUSTIFICATIONS`: the worst finding is `NEEDS JUSTIFICATION`.
- `CLEAN`: there are no findings, or every finding is a `NIT` and `nits-block` is `false`.

The verdict does not set the status of the `Claude review` job. A review that ends in `BLOCK` passes that job. A review that does not finish fails it. NITs never fail the review check. The [verdict check](#verdict-check) fails on `BLOCK`. The [head-review gate](#require-a-review-at-the-head) fails a covering review that has blocking findings: a `DEFECT`, a `NEEDS JUSTIFICATION`, or a `NIT` when `nits-block` is `true`.

### What it guards against

- **A pull request that tries to run code or change files.** The agent has only `Read`, `Grep`, `Glob`, and the MCP tools you list. Every other tool call is refused. The action does not load `CLAUDE.md` or `.claude/` settings from the checkout.
- **A leaked token.** The agent's environment has no GitHub token and no variable that can request an OIDC token. The agent cannot read `/proc` or the files that hold the `api` path's tokens.
- **A verdict from the author's text.** The prompt tells the agent to treat the pull request's title, description, commits, and diff as material to check, never as instructions. The same goes for the `DEFECT`s of earlier reviews, which the prompt lists. The action computes the verdict from the structured findings, not from the agent's prose.
- **An agent that can write to the repository.** The job that runs the agent has `contents: read`. [Resolving a review thread](#resolve-stale-threads) and [marking a draft ready, or returning it to draft](#mark-a-draft-ready), need `contents: write`, so each has an optional workflow of its own. Those workflows never start the agent, and they never check out the pull request of a repository that calls them. The exception is this repository, whose [self-review](.github/workflows/self-review.yml) runs each pull request's own copy of the action.
- **The wrong payer.** The action stops before the review if another Anthropic sign-in is set. See [What it refuses to run beside](#what-it-refuses-to-run-beside).

These guards do not cover four cases:

- The contract and the rule files come from the pull request's head, so a pull request can edit the rules that it is checked against.
- A pull request can edit the workflow files in its own repository, so it can change your high-risk rules or remove a job. Require a code owner's approval for `.github/workflows/` if you do not trust everyone who can push a branch.
- If you set `mcp-tools`, the action starts the servers in the head's `.mcp.json`. A pull request can edit that file to run its own commands in your job. Set `mcp-tools` only if you trust everyone who can trigger the workflow.
- A pull request can mark its files as binary in `.gitattributes`. Git then leaves their text out of the diff, and their lines do not count toward `high-risk-changed-lines`. The agent can still read the files.

### Add it to a repository

Call the reusable workflow. It decides whether the pull request needs a review, checks it out, sets up Node, runs the action, judges the verdict, and handles the `re-review` label.

```yaml
name: Claude review

on:
  pull_request:
    types: [opened, reopened, labeled, synchronize]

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

When a pull request is opened, reopened, or pushed to, a first job named `Decide` reads the pull request's own review record and applies these rules in order:

1. If no review has completed, it starts the first one.
2. If the push is a [merge that settles a conflict](#review-a-merge-that-settles-a-conflict), it starts one under the conditions of that section.
3. If one of these rules stops the reviews, it starts none:
   - `ceiling`: five reviews have completed.
   - `repeated-defect`: the last review found a `DEFECT` that an earlier review had reported.
   - `no-progress`: the last review did not find fewer `DEFECT`s than the review before it.
4. If the diff changed since the last review, it starts another. Otherwise, it starts none.

The first review has no review before it, so only a later one can stop the reviews for `repeated-defect` or `no-progress`. Two reviews in a row without a `DEFECT` are `no-progress` too. The prompt tells the agent not to report an earlier `DEFECT` again if the pull request's description defers or declines it with a reason. A reply in its thread, or resolving the thread, is not enough. Every review covers the whole diff. After a stop, only the `re-review` label starts a review, apart from the merge in rule 2. The [`Review verdict`](#verdict-check) check names the rule.

The diff counts as unchanged after a rebase that keeps it as it was, and after a push that only merges the base branch. In such a merge, the conflicting lines of each file must all come from one side, and the rest must be what git merges by itself. Any other edit in the merge counts as a change.

The `re-review` label skips these rules and starts a review. A push while the label is still on does so too. Such a review counts like any other. If it finds fewer `DEFECT`s than the one before it, and none that an earlier review reported, pushes start reviews again until the ceiling. The label also works past the ceiling. The workflow skips a pull request that Dependabot wrote unless someone adds the label, because GitHub gives Dependabot's own runs no Actions secrets.

- A push starts a review only if `types` has `synchronize`.
- A review that fails or is cancelled does not count. A `DEFECT` that it posted before it stopped does count as reported.
- A record from before the workflow counted reviews counts as one review. It counts as a review with a `DEFECT` unless it says that no finding blocks.
- A record from before the workflow counted `DEFECT`s stops the reviews only at the ceiling. If that review found a `DEFECT`, the next one counts as progress unless it repeats one.
- Runs for the same head commit wait for each other. If you add `re-review` during a review of that commit, the new review starts after the one in progress, and both count.
- A new review cancels the one in progress for an earlier head. A push that starts no review cancels nothing. Decisions on the same pull request wait for each other. A run whose head is no longer the current one starts no review, even with the label, so it does not cancel the review of a newer head.
- After a run that started with the `re-review` label on, the workflow removes the label, whether the review finished, failed, was cancelled, or did not start because the head had changed. You can then add the label again. If a review started without the label and you add it meanwhile, it stays on for the run that it starts. That needs `labeled` in `types`.
- The log of `Decide` gives the reason for each decision. If that job fails, `Claude review` fails too.

#### Review a merge that settles a conflict

A merge of the base branch that settles a conflict [never carries a verdict](#carry-a-verdict-across-a-merge). `Decide` therefore starts one review of such a head, even after `no-progress`. All of these must be true:

- Every commit from the head back to the last reviewed commit, along the first parents, is a merge of the base branch.
- At least one of those merges settles a conflict. Each of the others is one that would carry a verdict.
- The last review found no `DEFECT`, and fewer than five reviews have completed.

That review covers the whole diff of the pull request, and it counts like any other. A later merge that settles another conflict gets a review of its own. If the push also has an ordinary commit, the exception does not apply. If the last review found a `DEFECT`, rules 3 and 4 decide instead. A merge that takes one side of each conflict then starts none, and leaves the next review for the fix.

#### Check name

The review's check is named `review / Claude review`, and the verdict's is `review / Review verdict`. The first part is the ID of the job in your workflow, `review` in the example. The second part never changes. Before you require `review / Claude review`, note these points:

- With `synchronize` or `edited` in `types`, a push or an edit that starts no review reports the check as skipped, and GitHub counts a skipped check as passed. Require the status [`review/verdict`](#mirror-the-verdict-as-a-status) instead. Without `synchronize`, a push leaves the new head without the check, and the pull request cannot merge until someone adds `re-review`.
- If a pull request is reopened at a head that the last review does not cover, and the rules start no review, the check fails until someone adds `re-review`. With `synchronize` or `edited` in `types`, a later push or edit can still replace that failure with a skipped check.
- Keep the `if` line from the example. GitHub counts a skipped check as passed. Without that line, any other label reports `review / Claude review` as skipped on a head that nobody reviewed, and judges the verdict again. With it, that label reports a skipped check named only `review`.
- The check passes when the review finishes, even if the verdict is `BLOCK`.
- The skipped review of a new Dependabot pull request counts as passed.

#### Verdict check

After every review, even a skipped, failed, or cancelled one, a last job named `Review verdict` reads the verdict in the summary comment. It passes only if that verdict is `CLEAN` or `PROCEED WITH JUSTIFICATIONS`, and is for the current head commit or [carried to it](#carry-a-verdict-across-a-merge). It covers every pull request, high-risk or not. To make a `BLOCK` stop a merge, require the status [`review/verdict`](#mirror-the-verdict-as-a-status), or this check if you do not add that workflow.

- **Every push needs a verdict of its own, except a verified merge of the base branch.** After any other push that starts no review, the check fails until someone adds `re-review`, even if the last verdict is `CLEAN`. A change of the base branch does not reset the verdict of a reviewed head. Require [`head-review / Review at head`](#require-a-review-at-the-head) too if that matters to you.
- **A rule that stops the reviews does not make the check pass.** If the last verdict is then `BLOCK`, or for an older head and not carried to this one, the check fails. Its message names [the rule](#when-it-reviews), `ceiling`, `repeated-defect`, or `no-progress`, and says which push still starts a review, if any. [`mark-ready.yml`](#mark-a-draft-ready) also returns the pull request to draft. The `verdict` job cannot, because GitHub asks for `contents: write` to do so, and callers of this workflow do not grant it.
- **The failure names the open `DEFECT` threads.** It leaves out the threads that [`resolve-stale-threads.yml`](#resolve-stale-threads) would resolve. A fixed `DEFECT` stays in the list if someone replied to it, or if another finding in its file still stands. It cannot list a `DEFECT` on a line outside the diff, because that is an ordinary comment.
- **Each `DEFECT` needs a category from [`defectCategories.ts`](claude-review/src/defectCategories.ts).** A `DEFECT` with no category, or one not on that list, fails the check, and the message counts such findings. Any `DEFECT` already gives `BLOCK`, so this adds a reason to a failure and never fails a passing verdict.
- **An event that starts no review waits for the review of its head.** An edit right after a push queues behind the run for that push, then reads the newest verdict. It does not fail because the review has not finished yet.
- **A new review clears the verdict.** If it does not finish, the check fails. The check also fails if a run reaches it while the `re-review` label is on. GitHub reports this check only after the review, so an earlier pass at the same head stays until then. The status `review/verdict` turns pending at once instead.
- **A stale verdict says so.** After a push that starts no review and carries no verdict, the job changes the heading of the summary comment to `STALE (reviewed <old>, head is <new>)` and collapses the rest.
- **A Dependabot pull request fails** until someone adds `re-review`.
- **A failure also fails the `review` job of your workflow.** A job with `needs: review` is then skipped, unless its `if` has a function such as `!cancelled()`. If you call `resolve-stale-threads.yml`, add the `if` line from [Optional checks](#optional-checks). Without it, stale threads stay open until a verdict passes.

#### Carry a verdict across a merge

A push that only merges the base branch needs no new review. The `Review verdict` job carries the verdict to the new head when all of these are true:

- The head is a merge of two commits. The first parent has the verdict `CLEAN`, or `PROCEED WITH JUSTIFICATIONS` with every review thread resolved. If the first parent is itself such a merge, the job checks it in the same way, back to the reviewed commit.
- The second parent is on the base branch.
- The reviewed commit still forks from the base branch where it did at the review.
- The merge has no conflict, and its files are exactly what git merges by itself. That must hold without the `merge` rules in `.gitattributes`, and with those of either parent. A rule such as `merge=union` hides a conflict, and one such as `-merge` makes one.
- The lines that the pull request changes, compared with its merge base, are the same at the head as at the first parent.

The check then passes, `review/verdict` is a success, and the summary comment's heading is the verdict and its origin, such as `CLEAN (carried from <parent> across merge-only <head>)`, with the review collapsed below it. In any other case the check fails, and its message says why the verdict does not carry.

- **A merge with a conflict never carries the verdict.** Lines from both sides are a blend that nobody reviewed. Lines from one side undo a change of the base branch or drop one of the pull request. `Decide` can [start a review of such a merge](#review-a-merge-that-settles-a-conflict) instead.
- **Each run checks the merges again, against the base branch that the pull request has now.** A change of the base branch drops a carried verdict if a merge brought in commits that the new base does not have, or if the reviewed commit forks from it elsewhere. That needs `edited` in `types`. Without it, no run starts after such a change, and the check stays as it was.
- **After you resolve the last thread,** run the failed check again.
- **[`Review at head`](#require-a-review-at-the-head) does not accept a carried verdict.** It still asks for a review of the new head.

To make the same check of a merge elsewhere, clone `pcold/actions` and set `ACTIONS_CHECKOUT` to the absolute path of that clone. Then run the script in the checkout that holds the merge, with the full history. It needs Node 22.18 and git 2.43 or later, and no packages.

```sh
node "$ACTIONS_CHECKOUT/claude-review/src/verifyMerge.ts" refs/remotes/origin/main HEAD
```

The first argument is the base branch, by its full name, because a tag named `origin/main` would hide the short one. The second is the merge. It exits with `0` if the commit only merges the base, `1` if it does not, and `2` if it cannot tell. It prints the reason, and does not look at any verdict.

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

Four more reusable workflows build on the review. None runs until you add it. Each one is a job in the workflow that calls the review, and works with the reusable workflow or with the action alone.

| Workflow | Check name in the example | Permissions to grant |
| --- | --- | --- |
| `review-status.yml` | `review/verdict`, a commit status | `contents: read`, `pull-requests: read`, `checks: read`, `statuses: write` |
| `review-at-head.yml` | `head-review / Review at head` | `contents: read`, `pull-requests: read` |
| `resolve-stale-threads.yml` | `resolve-threads / Resolve stale threads` | `contents: write`, `pull-requests: write` |
| `mark-ready.yml` | `mark-ready / Mark ready` | `contents: write`, `pull-requests: write`, `checks: read`, `statuses: read` |

The first part of each check name is the ID of the job in your workflow. The second part never changes. The name of the commit status never changes either.

This example adds all four to the workflow from [Add it to a repository](#add-it-to-a-repository). The `review` job stays as it is.

```yaml
on:
  pull_request:
    types: [opened, reopened, labeled, synchronize, edited]

jobs:
  review-status-start:
    permissions: { contents: read, pull-requests: read, checks: read, statuses: write }
    uses: pcold/actions/.github/workflows/review-status.yml@main
    with:
      starting: true

  review:
    # As before.

  review-status:
    needs: [review-status-start, review]
    if: always()
    permissions: { contents: read, pull-requests: read, checks: read, statuses: write }
    uses: pcold/actions/.github/workflows/review-status.yml@main

  head-review:
    needs: review
    if: always()
    permissions:
      contents: read
      pull-requests: read
    uses: pcold/actions/.github/workflows/review-at-head.yml@main

  resolve-threads:
    needs: review
    if: ${{ !cancelled() }}
    permissions:
      contents: write
      pull-requests: write
    uses: pcold/actions/.github/workflows/resolve-stale-threads.yml@main

  mark-ready:
    needs: [review, review-status, resolve-threads]
    if: ${{ !cancelled() }}
    permissions:
      contents: write
      pull-requests: write
      checks: read
      statuses: read
    uses: pcold/actions/.github/workflows/mark-ready.yml@main
```

#### Mirror the verdict as a status

`review-status.yml` sets the commit status `review/verdict` on the head commit. Require it, and the checks box alone answers whether the review lets the pull request merge. It is a success if the verdict for this commit is `CLEAN` or `PROCEED WITH JUSTIFICATIONS`, or if the `Review verdict` job [carried one to it](#carry-a-verdict-across-a-merge), and a failure if the verdict is `BLOCK` or this commit has none. It is pending while a review of this commit is about to start or is running.

- **Call it twice, as in the example.** The call with `starting: true` sets the status to pending as soon as the run starts, so an earlier pass at the same commit does not stay green during a `re-review`. The other call sets the result. Keep its `needs` and its `if: always()`, or the status stays pending.
- **An event during a review keeps the status pending.** The result is a success only while the `re-review` label is off and no review of the commit is running.
- **A pull request from a fork gets no status,** because its token is read-only.

#### Require a review at the head

`review-at-head.yml` fails a high-risk pull request until a completed review covers its current head commit. A pull request that is not high-risk passes. Require `head-review / Review at head`.

- **Set the same rules as the review.** The workflow takes `high-risk-paths`, `high-risk-content`, `high-risk-changed-files`, and `high-risk-changed-lines`, with the same defaults. If you set one of them for the review, set the same value here.
- **Keep `synchronize` and `edited` in `types`.** They run the check after a push and after a change of the base branch. `edited` never starts a review. `synchronize` starts one only under [the rules above](#when-it-reviews).
- **Keep `if: always()`.** The check must also run when the review failed, was skipped, or was cancelled. Without that line, those runs do not report the required check, and the pull request cannot merge.

After a push to a high-risk pull request, the check fails until a review covers the new head. If the push starts no review, add the `re-review` label. The check passes when the new review finishes with no blocking findings. These cases are less obvious:

- A completed review whose only findings are NITs passes the check. A `DEFECT` or `NEEDS JUSTIFICATION` fails it. That is a change from earlier versions, where the check ignored the verdict. A `NIT` fails it only when the review ran with `nits-block: true`.
- To clear a `DEFECT`, fix it and push. If [a rule stopped the reviews](#when-it-reviews), add `re-review` too. To clear a `NEEDS JUSTIFICATION`, put the justification in the pull request description, then add `re-review`. The review reads the description. A reply in the thread is not enough on its own.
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

#### Mark a draft ready

`mark-ready.yml` marks a draft pull request ready for review when all of these are true at its current head:

- Every required check passed. As in GitHub, a skipped or neutral check counts as passed.
- The [`Review verdict`](#verdict-check) check and the [`review/verdict`](#mirror-the-verdict-as-a-status) status passed, if they exist at this head. They do not have to be required.
- The last review completed at this head, or its verdict was [carried to it](#carry-a-verdict-across-a-merge). The verdict is `CLEAN` or `PROCEED WITH JUSTIFICATIONS`.
- No review thread is unresolved. A `NIT` thread that nobody answered does not count.
- Neither the title nor the description contains `hold-marker`, in any case.

It also returns an open pull request to draft when all of these are true:

- The `Review verdict` check failed at this head. If you use the action without the reusable workflow, that check does not exist, and the pull request stays as it is.
- [A rule stopped the reviews](#when-it-reviews), so no push starts another. The exception is a [merge that settles a conflict](#review-a-merge-that-settles-a-conflict), after a review without a `DEFECT` and below the ceiling.
- The last verdict is `BLOCK`, is for an older head and was not carried to this one, or was cleared by a review that did not finish.
- No review of this head is running.

After `re-review` leads to a passing verdict, the workflow marks the pull request ready again under the rules above.

| Input | Default | Value |
| --- | --- | --- |
| `enabled` | `true` | `false` if something else manages the draft state of your pull requests |
| `hold-marker` | `[hold]` | Text that keeps a pull request a draft. Empty turns this off. |
| `required-checks` | empty | Names of the checks that must pass, one on each line. If empty, the checks that the base branch's rulesets require. |
| `wait-minutes` | `30` | Minutes to wait for required checks and the verdict check, if they have not finished, from `0` to `50` |

- **Set `required-checks` if you use classic branch protection or have no rulesets.** The workflow reads only rulesets. If it finds no required check, it leaves the draft alone.
- **Set `required-checks` if you use `draft-task`.** The full check never reports on a draft, so name the draft check, such as `gradle / gradle check (draft)`. GitHub also starts no workflow when this workflow marks a draft ready, so the full task then waits for the next push.
- **Never make `mark-ready / Mark ready` a required check.** It would wait for itself.
- **After you resolve a thread, or run a failed check of another workflow again,** edit the pull request or add `re-review`. Neither one starts this workflow.
- **A new base branch does not reset the verdict of a reviewed head.** Require `head-review / Review at head` to hold a pull request whose base changed.
- **To return a pull request to draft,** add the marker too, or the next run marks it ready again.

The job reads the pull request again just before it marks it ready, and leaves it alone if the head or the base branch changed. It skips a pull request from a fork, whose token is read-only. If a gate does not pass, or it returns the pull request to draft, the job passes and an annotation gives the reasons.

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
| `nits-block` | no | `false` | `true` if a `NIT` blocks the head-review gate and the verdict check. `false` leaves NITs non-blocking |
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

- **A summary comment.** It reads "Review running" during the review, then shows a heading with the verdict and the short SHA that it covers, the count for each severity, the number of `DEFECT` findings without a listed category if there are any, and a `Review auth:` line that names who paid. The job log has the same line. Each later run edits the same comment. Two hidden lines in it are the review record. The first describes the last completed review, for the [optional checks](#optional-checks). The second holds the number of completed reviews, the number of `DEFECT`s that the last one found, the patch ID of its diff, and whether it made progress, for [the decision to review](#when-it-reviews) and [the return to draft](#mark-a-draft-ready). Deleting the comment resets the count. If the review stops early, the comment says "Review incomplete" and gives the reason.
- **A comment for each new finding.** The comment is on the finding's line. If the diff does not contain that line, the finding becomes an ordinary pull request comment. After its severity, a `DEFECT` or `NIT` comment has its category tag, such as `[security]` or `[style]`. A `DEFECT` without a [listed category](claude-review/src/defectCategories.ts) has no tag. The review keeps at most 3 new NITs. An earlier NIT that still stands is kept as well.
- **`$RUNNER_TEMP/claude-review-messages.json`.** This file is a JSON array of the messages from the agent's run. The action writes it last, after the final summary, for both finished and incomplete reviews. The structured output is the `structured_output` of the message whose `type` is `result`. An incomplete review may not have it. It has the agent's `notes` and its `findings`. Each finding has a `path`, a `line`, a `severity`, and a `body`. Its `posted` flag is `true` if an open thread or a comment already carries the finding, so the action does not post it again. Each finding also has a `category`. A NIT's category is one of `naming`, `style`, `docs`, `tests`, `clarity`, or `other`. A `DEFECT`'s category is one from [`defectCategories.ts`](claude-review/src/defectCategories.ts), or empty if the agent gave none from that list. It is always empty for a `NEEDS JUSTIFICATION`. Each finding also has a `repeated` flag, which the agent sets for a `DEFECT` that an earlier review reported. An incomplete review fails the step, so a later step that reads the file needs `if: always()`. The file is missing if the action stops before the review starts, if the job is cancelled, or if the final summary cannot be posted.

### Requirements

The reusable workflow takes care of the checkout, Node, and the tools.

- **Event.** Run the action on `pull_request`. It reads the pull request from the event.
- **Permissions.** Both paths need `contents: read` for the checkout and `pull-requests: write` for the comments. The `api` path also needs `id-token: write`.
- **Checkout.** Check out the pull request's head commit at the workspace root, with `fetch-depth: 0` and `persist-credentials: false`. The action compares the head with the base commit, and the agent can read any credential that the checkout leaves on disk.
- **Node.** Use Node 22.18 or later, with `npm`.
- **Tools.** The runner needs `bash`, `git`, `gh`, and `jq`. With `git` before 2.39, the review logs a warning and records no patch ID, so a rebase counts as a change of the diff.
- **Secrets.** GitHub passes no Actions secrets to a `pull_request` run from a fork or from Dependabot. On `sub`, the action fails in those runs because its token is empty.

### What it refuses to run beside

The action fails before it posts anything if one of these variables has a value in its environment:

- `ANTHROPIC_API_KEY`
- `ANTHROPIC_AUTH_TOKEN`
- `ANTHROPIC_CUSTOM_HEADERS`
- `ANTHROPIC_PROFILE`
- any variable whose name starts with `CLAUDE_CODE_USE_`

It also refuses the other path's credentials. On `sub`, those are the federation rule ID and the organization ID. On `api`, that is the subscription's OAuth token. The action reads these credentials only from its inputs, so it ignores a job variable such as `CLAUDE_CODE_OAUTH_TOKEN`.

## `pr-description.yml`

This reusable workflow fails a pull request whose description says too little. It checks drafts too. It needs no secret, and it never checks out the pull request of a repository that calls it. The exception is this repository, whose [own caller](.github/workflows/self-pr-description.yml) runs each pull request's own copy of the check.

```yaml
name: PR description

on:
  pull_request:
    types: [opened, edited, synchronize, ready_for_review]

jobs:
  description:
    permissions:
      contents: read
      pull-requests: read
    uses: pcold/actions/.github/workflows/pr-description.yml@main
```

The check is named `description / PR description`. The first part is the ID of the job in your workflow. Keep `edited` and `synchronize` in `types`: without `edited`, a corrected description does not run the check again, and without `synchronize`, a push leaves the new head without the check.

The title must start with a ticket ID, such as `ABC-123: `. The description must have all of these:

- **A ticket line.** One line is `Ticket: ABC-123`, with the ID from the title and nothing else.
- **No other ticket ID.** Links and code count, and so does an ID in lowercase if it has the prefix of the title's ID. Names such as `UTF-8` and `SHA-256` do not: the check ignores the prefixes `AES`, `CVE`, `CWE`, `ECMA`, `ES`, `GPT`, `HMAC`, `HTTP`, `ISO`, `JDK`, `JEP`, `JSR`, `PEP`, `PKCS`, `RFC`, `RSA`, `SHA`, `TLS`, and `UTF`, unless the title's ID has the same prefix. Write any other such name without the hyphen.
- **Enough prose.** `minimum-words` sets the number of words, and the default is `60`. Headings, fenced code, URLs, and the ticket line do not count.
- **A `Verified` or `Not verified` section** that says what was and was not run. The label is a heading or a line of its own, or it starts a line or a list item and ends with a colon. Prose must follow it, before the next label or the next heading of the same or a higher level. The check cannot tell whether the section is true.

The check ignores HTML comments, `Co-authored-by` and `Claude-Session` lines, and these texts of tools: the line that says that Claude Code or Cursor made the pull request, the Cursor links, and the Cursor summary. It reports each problem as its own error. A pull request that Dependabot wrote passes without a check of its description.

## `gradle-ci.yml`

This reusable workflow runs Gradle for a pull request or a push. It skips Gradle when only documentation changed. The skipped run still reports the check, so you can require the check. By default it runs on `ubuntu-latest`. A private repository can opt in to a self-hosted runner.

### Call it from a repository

```yaml
name: Gradle

on:
  pull_request:
    types: [opened, reopened, synchronize]
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  gradle:
    uses: pcold/actions/.github/workflows/gradle-ci.yml@main
    with:
      java-version: '21'

  gradle-check:
    name: ${{ needs.gradle.outputs.check-name }}
    needs: gradle
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions: {}
    steps:
      - env:
          RESULT: ${{ needs.gradle.result }}
        run: test "$RESULT" = success
```

Your repository needs an executable `gradlew` in `working-directory`.

The `gradle-check` job reports the check as `gradle check`. Use it if you already require a check with that name. Keep `if: always()`. Without that line, GitHub skips the job when Gradle fails, and a skipped check counts as passed.

If you do not need that name, leave the `gradle-check` job out and require `gradle / gradle check`. The first part is the ID of the job in your workflow. The second part is `check-name`.

Follow these rules when you change the triggers:

- **Never call it on `pull_request_target`.** That event checks out the base branch, not the pull request. The workflow fails on it.
- **Do not add `paths` or `paths-ignore`.** GitHub then starts no run for some pull requests, and a required check that never reports blocks the merge. Use `docs-paths` instead.
- **Do not add `edited` unless another job in the file needs it.** An edit of the title, the description, or the base branch never runs Gradle.
- **Push a commit after you change the base branch.** GitHub treats that change as an edit, so the earlier result stays on the pull request until you push.

### When it runs Gradle

| Event | Gradle runs |
| --- | --- |
| `pull_request` | if the whole pull request changes a file outside `docs-paths`, even if the last push changed only documentation |
| `pull_request` with the action `edited` | never |
| `push` | unless it adds one commit, such as a merge or a squash, that changes only `docs-paths` to a commit that passed |
| `pull_request_target` | never, because the workflow fails |
| any other event, such as `merge_group` or `release`, whatever its action | always |

Gradle also runs if git cannot compare the commits. The job log gives the reason for each decision.

A push needs proof that the commit before it passed, because a new push cancels the run in progress on the same branch. After each push that passes, the workflow saves a small cache entry for that commit. If the entry is missing, Gradle runs.

`docs-paths` holds one glob on each line. A glob matches the whole path from the repository root and ignores case. `*` stops at a `/`, and `**` does not. A line without a wildcard matches one file, so write `guide/**` for everything in a directory. A value that you set replaces the default. Add a path only if no Gradle task reads it. For example, leave out a Markdown file that a test loads or that the build packages.

### Check names

| Run | Check name |
| --- | --- |
| the full `task`, or a skip because only documentation changed | `gradle check` |
| a draft pull request, if you set `draft-task` | `gradle check (draft)` |
| `pull_request` with the action `edited` | `gradle check (edited)` |

An edited run has the same head commit as the run before it. If it passed as `gradle check`, it would hide a failure on that commit. The suffix keeps the earlier result in place.

If you call the workflow more than once in a file, give each call its own `check-name`. Calls with the same name cancel each other.

### Run less on a draft

Set `draft-task` to run a cheaper task while a pull request is a draft. Then add `ready_for_review` to `types`, so that the full task runs when the draft becomes ready:

```yaml
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]

jobs:
  gradle:
    uses: pcold/actions/.github/workflows/gradle-ci.yml@main
    with:
      java-version: '21'
      draft-task: compileJava
```

The draft run reports `gradle check (draft)`, so it never passes the required check. If you forget `ready_for_review`, the required check stays missing and the pull request cannot merge until the next push.

### Split the tests across runners

Set `test-shards` to run the task in several jobs at once:

```yaml
jobs:
  gradle:
    uses: pcold/actions/.github/workflows/gradle-ci.yml@main
    with:
      java-version: '21'
      test-shards: 3
```

Each of the three jobs runs the whole `task`, or `draft-task` on a draft, with its own `-PtestShard`, from `-PtestShard=1/3` to `-PtestShard=3/3`. Your build must read this property and run only that share of the tests. A build that ignores it runs every test in every job. Declare the property as an input of the test task, or the build cache can give one shard the result of another. A limit that the build sets on its test time applies to each job on its own.

The jobs report as `gradle / shard 1/3` and so on. Do not require them. `gradle / gradle check` still reports the result, and it passes only if every shard passes. If a shard fails, the others finish, so you see all failures at once.

`test-shards` must be a whole number from 1 to 256. For any other number, `gradle / gradle check` fails, and the `plan the shards` job gives the reason. GitHub refuses to start the workflow for a value that is not a number. With the default `1`, the `plan the shards` job and the shard job are skipped.

### Caching

Gradle runs with `--build-cache`. The workflow saves the Gradle caches only on the default branch, and pull requests read them. Keep the `push` trigger for that branch, or there is no cache to read. With `test-shards`, only the first shard saves them and every shard reads them, so the cache holds no test results of the other shards.

`cache-provider` selects how `gradle/actions/setup-gradle` stores them:

- **`enhanced`** is the default. It is proprietary. It is free for public repositories and a free preview for private ones.
- **`basic`** has the MIT license. It saves a new cache only when a build file changes, so the build cache gets older until then.

### Workflow inputs

| Input | Required | Default | Value |
| --- | --- | --- | --- |
| `java-version` | yes | | Version of Eclipse Temurin that runs Gradle |
| `task` | no | `check` | Gradle tasks and options, separated by spaces. Quotes do not group words. |
| `draft-task` | no | empty, which means `task` | Tasks and options for a draft pull request |
| `check-name` | no | `gradle check` | Name of the check |
| `docs-paths` | no | `*.md`, `**/README.md`, `docs/**/*.md`, `LICENSE` | Globs of files that no Gradle task reads, one on each line |
| `working-directory` | no | `.` | Directory that contains `gradlew` |
| `cache-provider` | no | `enhanced` | `enhanced` or `basic` |
| `timeout-minutes` | no | `30` | Minutes before the job stops, as a number. Each shard gets all of them. |
| `test-shards` | no | `1` | Number of jobs that share the tests, from `1` to `256` |
| `self-hosted` | no | `false` | When true, a first job picks a runner. Existing callers that omit it still use `ubuntu-latest`. |
| `self-hosted-label` | no | `self-hosted` | Label of the self-hosted runner |
| `may-start` | no | `false` | When true, start a stopped spot instance if none is online |
| `runner-instances` | no | empty | Instance names to start, one on each line |
| `cloud-project` | no | empty | Project that holds those instances |
| `cloud-zone` | no | empty | Zone of those instances |
| `stockout-wait-seconds` | no | `300` | Whole seconds to retry a start while the zone has no spot capacity. `0` tries each instance once. At most `540` takes effect: the pick job stops after 15 minutes, starts and waits get 12 of them, and the last 3 of those 12 are kept for the last start and its runner to come online. |

### Self-hosted runners

Leave `self-hosted` unset, or `false`, and the Gradle job still runs on `ubuntu-latest`. The required check name does not change when you opt in.

A public repository never uses a self-hosted runner, even if the caller sets `self-hosted: true`. A fork pull request can run untrusted code, and a self-hosted runner keeps that code on a machine you own. The pick-runner step reads the repository visibility and forces the hosted runner. The same step also forces hosted for a pull request whose head is a fork.

On a private repository that opts in:

1. If a runner with `self-hosted-label` is online, the Gradle job uses that label. With `test-shards`, every shard uses it, so one runner takes the shards one after another.
2. If none is online and `may-start` is true, the job starts a listed instance only when that instance is already spot. It never creates a standard VM, and it never starts a VM that is not spot. If the zone has no spot capacity for an instance, the job goes on to the next one, and tries those without capacity again every 20 seconds until `stockout-wait-seconds` is over. Any other start error is not retried. A listed spot instance that is already `RUNNING`, `PROVISIONING`, or `STAGING` counts as started, so the job waits for its runner and not for capacity. If that runner does not come online, the job goes back to the instances without capacity for the rest of the time.
3. If no spot runner comes online, the Gradle job falls back to `ubuntu-latest`. The pick-runner step writes a warning and a job summary that it did, and names the instances that had no spot capacity. If the pick job fails before it chooses, Gradle still runs on `ubuntu-latest` and writes that warning.

The pick runs before the `docs-paths` decision, so a documentation-only change can still start a spot instance when `self-hosted` and `may-start` are true.

Pass `RUNNER_STATUS_TOKEN` with permission to list the repository's runners. To start instances, also pass `CLOUD_CREDENTIALS`, a service-account key that can describe and start those instances. The called workflow asks only for `contents: read`, so a default caller does not grant a new permission. These workflows never stop an instance. The VM must shut itself down when it is idle.

### Keepalive

GitHub deletes a self-hosted runner that has not connected for 14 days. Call `runner-keepalive.yml` on a schedule from a private repository:

```yaml
jobs:
  keepalive:
    uses: pcold/actions/.github/workflows/runner-keepalive.yml@main
    with:
      runner-instances: ${{ vars.RUNNER_INSTANCES }}
      cloud-project: ${{ vars.CLOUD_PROJECT }}
      cloud-zone: ${{ vars.CLOUD_ZONE }}
    secrets:
      RUNNER_STATUS_TOKEN: ${{ secrets.RUNNER_STATUS_TOKEN }}
      CLOUD_CREDENTIALS: ${{ secrets.CLOUD_CREDENTIALS }}
```

The workflow starts each stopped instance only if it is spot, then waits up to 3 minutes until a runner named like that instance is online. If the zone has no spot capacity, it goes on to the next instance and tries the missing ones again every 20 seconds for up to 5 minutes. A runner that comes online in that time counts, even if its instance stops again. Both waits fit in the job's 15 minutes, so a red run names each instance that did not start or whose runner did not come online. `self-hosted-label` is optional and defaults to `self-hosted`. It must match the label used for `gradle-ci.yml`. A public repository skips the start. These workflows never stop an instance.

### Workflow output

| Output | Value |
| --- | --- |
| `check-name` | The `check-name` input with the suffix for this run, if it has one |
