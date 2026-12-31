# Review contract

This contract sets what to check in a pull request to this repository, and how severe each problem is. The README describes what the actions and workflows promise to their callers.

## What to check

1. **Correctness.** The change must do what its title and description claim, on the error paths too. A sentence in the README, a comment, or a description that the code contradicts is a defect.
2. **Compatibility.** Callers track `main`, so each merge reaches them at once. A change must not remove or rename an input, a secret, a job, or a check name, change a default, require a new input, or ask for a permission that callers did not have to grant.
3. **Guards.** A change must not weaken a guard in the README's "What it guards against". The agent must not get a token, a tool that writes, or `contents: write`. Text from the pull request must not reach a shell, a workflow command, or the verdict unescaped.
4. **Workflows.** Each job must list the least `permissions` that it needs. A third-party `uses:` must be pinned to a full commit SHA. No workflow may trigger on `pull_request_target` or name `ANTHROPIC_API_KEY` as a credential to use.
5. **Tests.** A change of behavior should have a test that fails without it.
6. **Documentation.** A change that callers can see should update the README.
7. **Scope.** A pull request should make one logical change.
8. **Public text.** The repository is public. Code, comments, and documentation must not contain a secret or describe a private repository.

## Severity

- **DEFECT**: a bug, or a violation of a "must" above. Blocks the head-review gate.
- **NEEDS JUSTIFICATION**: a violation of a "should" above. Blocks the head-review gate.
- **NIT**: anything else that is worth a comment. Does not block the head-review gate, unless the caller sets `nits-block` to `true`.

A review whose only findings are NITs is passing for the head-review gate. NITs never fail that check and never count as blocking findings. `DEFECT` and `NEEDS JUSTIFICATION` block that gate. Each DEFECT and each NIT carries a category tag in the machine-readable output, so a harness can count recurring ones. The categories for a DEFECT are in `claude-review/src/defectCategories.ts`. The cap of about 3 NITs applies to new NITs. An earlier NIT that still stands is returned with `posted` true and does not count toward the cap.

The caller input `nits-block` defaults to `false`. `nits-block: true` keeps the strict behavior, where any finding blocks, for a project that still requires zero findings.

## Before you report a finding

- Read the surrounding file, not only the diff.
- Name the input or the state that makes the code fail. If you cannot, do not report a defect.
- Do not report formatting, a problem a linter or formatter already covers, or a problem that the change did not add or make worse.
- Report every DEFECT that you find in one pass.
- Report at most about 3 new NITs, and keep the most useful ones. An earlier finding that still stands is returned as well.
