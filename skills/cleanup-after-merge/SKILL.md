---
name: cleanup-after-merge
description: Watch the current branch MR/PR, delete the branch and worktree after merge, or report failure.
disable-model-invocation: true
---

Watch the MR/PR for the current branch until the merge result is final.

- If the MR/PR merges, delete the current branch and its worktree.
- If the merge fails, report the failure to the user.
