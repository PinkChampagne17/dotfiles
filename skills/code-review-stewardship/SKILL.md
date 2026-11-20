---
name: code-review-stewardship
description: Triage an MR, PR, or git diff for code stewardship before line-by-line review. Use when asked whether a change is unowned AI slop ("管生不管养"), lacks human engineering judgment, or is ready for human review.
argument-hint: "[mr-or-ref] (optional, defaults to current branch MR/PR or local diff)"
---

# Triage Code Stewardship

Evaluate whether a change reflects human engineering stewardship before spending reviewer effort on line-by-line review. Focus on cross-developer impact and maintenance responsibility. Ignore AI authorship probability, local style, design taste, and general test-coverage gaps.

## 1. Resolve Target and Context

1. Resolve the target in order:
   - Use the explicit `MR`, `PR`, commit, or branch range from the user.
   - Otherwise, check for an open `MR` or `PR` on the current branch with `glab` or `gh`.
   - Otherwise, inspect the local `git diff` (uncommitted changes, or the current branch against its base branch).
   - If no diff exists or the target is ambiguous, clarify with the user via `question`.
2. When an `MR` or `PR` exists, read its title, description, commit history, and linked issue alongside the diff.
3. Inspect touched contracts, callers, callees, and adjacent tests until you account for the change's full impact on other developers.

## 2. Judge Stewardship

Judge whether the author took responsibility for how this change integrates with the codebase and affects teammates. Use the failure modes below only as non-exhaustive reference examples. Apply your own subjective engineering judgment freely to spot other forms of unowned work:

- **Unfinished blast radius**: Changes shared interfaces, schemas, routes, or config contracts without updating callers, migrations, or dead code.
- **Symptom masking**: Hides root causes with swallowed exceptions, baseless fallback values, type escapes, or hardcoded patches.
- **Drive-by noise**: Mixes unrelated formatting churn, unrequested refactors, debug leftovers, or stray dependencies into the change.
- **Hollow verification**: Mocks the core logic under test, asserts tautologies, or alters assertions and snapshots only to pass CI.

Anchor every finding—including subjective judgments—to specific `path/to/file:line` diff locations. State the concrete maintenance, debugging, or integration cost that each issue imposes on other developers. Omit vague impressions that carry no concrete cost to teammates.

## 3. Report and Draft Comment

1. Write the report in the conversation language. Write the draft comment in the `MR` or `PR` language, or default to Chinese when no `MR` or `PR` exists.
2. Structure the output with these sections:
   - `## Verdict`: Select one:
     - `Pass to Review` — The change shows clear stewardship and is ready for detailed review.
     - `Clarify First` — The change is plausible, but the author must explain unstated trade-offs or unverified blast radius first.
     - `Push Back` — The change transfers unfinished work or debugging risk to teammates and must return to the author.
   - `## Findings`: List each issue with its `path/to/file:line` location and its concrete cost to other developers. For `Pass to Review`, state briefly why the change passes without padding.
   - `## Draft Comment` (include only for `Clarify First` or `Push Back`): Write a copy-ready comment for the author. Match the tone and directness to the severity of the findings. Return accountability to the author instead of writing the fix for them.
3. Keep the draft comment in the local response only. Never post comments to `GitLab` or `GitHub` unless the user explicitly asks.
4. Stop after you output the report. Do not edit any files.
