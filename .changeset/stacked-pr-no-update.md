---
"@aldotestino/autoland": patch
---

Stop trying to update the branch of a stacked PR, which GitHub refuses ("Updating a stacked PR's branch via this endpoint is not supported"). A stacked PR that is behind its base now goes on to checks, approval and merge, and GitHub's rules decide whether it may merge. If the merge is blocked because the branch is behind, autoland rebases the stack itself, as `gh stack rebase` does: the PR and every open PR above it move onto the base in a temporary worktree and are force-pushed together, each leased to the commit that was checked. A rebase conflict leaves the PR unmerged with a hint to run `gh stack rebase`.
