# Failure story: the model that kept asking for a file that did not exist

## What happened

While running the first offline eval batch, clean fixtures such as `clean-add-test` failed
with `max_steps` even though the PR was a 12-line test file. The tool log showed why:

```
[clean-add-test] -> get_pr_metadata
[clean-add-test] -> list_changed_files
[clean-add-test] -> get_pr_diff
[clean-add-test] -> get_file_at_ref
[clean-add-test] -> list_changed_files
[clean-add-test] -> get_ci_status
[clean-add-test] -> get_file_at_ref
[clean-add-test] -> get_file_at_ref
... (repeated until AGENT_MAX_STEPS = 12)
[1/21] clean-add-test: error:max_steps
```

The model had seen `import { slugify } from '../src/slugify.js'` in the new test file and
asked `get_file_at_ref` for `src/slugify.js`. In this TypeScript + NodeNext project the
import specifier uses `.js`, but the repository file is `src/slugify.ts`, so the tool
correctly returned a structured `not_found` error. The model then retried the same path,
listed the changed files again, retried the same path at a different ref, and burned the
entire step budget without ever producing a review.

## Root causes

1. **No recovery from a `not_found` hint.** The hint said to use `get_pr_diff` or skip the
   file, but did not mention the `.js` → `.ts` import-path trap, and the prompt did not
   explicitly forbid retrying a failed call.
2. **No duplicate-call protection.** The agent happily forwarded the same
   `(tool, arguments)` pair to the MCP server over and over; each repeat consumed a model
   step and tokens.
3. **The model was not told to stop.** The prompt asked for efficiency but did not say
   "once you have metadata, changed files and the diff, stop calling tools and answer".

## Fixes

- **Duplicate-call guard** (`guardDuplicateToolCalls` in `src/agent/run.ts`): keys each
  call by tool name + canonical JSON arguments. Identical calls are not sent to the MCP
  server again;
  the model gets a structured `duplicate_tool_call` error explaining that the earlier
  result still applies. Once a duplicate is detected, `prepareStep` returns
  `{ toolChoice: 'none' }` for the next step, forcing the model to finish the review with
  the evidence it already has instead of looping until `max_steps`.
- **Better recovery hints** in both the Octokit and fixture clients: the `not_found` hint
  for `get_file_at_ref` now explains the TypeScript `.js`/`.ts` mismatch and says not to
  retry the same path.
- **Prompt update** (`src/agent/prompts.ts`): never repeat an identical call; do not retry
  the same failed call, adjust once using the hint or skip the file; stop calling tools
  once metadata, changed files and the diff are in hand.
- **Tests** (`tests/agent.test.ts`): the guard is unit-tested (including different key
  order), and an end-to-end stdio MCP test repeats a tool call, asserts the model sees the
  structured `duplicate_tool_call` error, asserts `toolChoice: none` is passed on the next
  step, and asserts the run still returns the final review.

## What I would generalise

Any bounded agent loop needs a "no progress" detector, not just a step cap. A step cap
stops runaway cost but still returns nothing useful; detecting repeated actions lets the
agent turn a dead end into a best-effort answer from evidence already collected. The same
pattern applies to repeated identical HTTP calls or stalled self-check retries.
