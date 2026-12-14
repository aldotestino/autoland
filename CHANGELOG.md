# @aldotestino/autoland

## 0.1.3

### Patch Changes

- 2b2375a: Stop trying to update the branch of a stacked PR, which GitHub refuses ("Updating a stacked PR's branch via this endpoint is not supported"). A stacked PR that is behind its base now goes on to checks, approval and merge, and GitHub's rules decide whether it may merge. If the merge is blocked because the branch is behind, autoland rebases the stack itself, as `gh stack rebase` does: the PR and every open PR above it move onto the base in a temporary worktree and are force-pushed together, each leased to the commit that was checked. A rebase conflict leaves the PR unmerged with a hint to run `gh stack rebase`.

## 0.1.2

### Patch Changes

- 930ed77: Approve when GitHub still requires a review, even if someone else has already approved, since their approval may not satisfy a code-owner rule. Skip the approval, and leave the PR unmerged, when someone has approved and every code owner GitHub is waiting on is another person. When a review is what blocks a PR, the output now names the reviewers GitHub is waiting on.

## 0.1.1

### Patch Changes

- 5e91b20: Keep PR numbers 1 and 0 when they follow `--dry-run`, `--yes` or `--non-interactive`. These flags used to read them as their own value, so `--dry-run 1 2` dropped PR #1 and `--dry-run 0 2` turned the dry run off.

## 0.1.0

### Minor Changes

- bd5e6db: First release: land a batch of pull requests in order, one at a time. Updates branches that are behind, waits for required checks, approves if needed, and merges, confirming each merge on GitHub before starting the next. Merge conflicts can be repaired by an OpenCode session in a separate worktree.
