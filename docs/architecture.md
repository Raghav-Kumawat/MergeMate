# Architecture

The Code Review Agent reviews GitHub pull requests through an MCP server, produces a
Zod-validated structured review, and only posts to GitHub after an explicit, interactive
human approval. Everything is read-only by default.

## High-level flow

```mermaid
flowchart LR
  URL["PR URL"] --> CLI["CLI<br/>src/cli.ts"]
  CLI --> AGENT["Review agent (MCP client)<br/>src/agent/run.ts"]
  AGENT -- "MCP over stdio<br/>(read-only tools only)" --> MCP["GitHub MCP server<br/>src/mcp-server"]
  MCP -- "Octokit / fixture client" --> GH["GitHub REST API"]
  CLI -- "human y/N approval,<br/>DRY_RUN=false" --> POST["Posting session (MCP client)<br/>src/agent/posting.ts"]
  POST -- "post_review + approval token" --> MCP
  AGENT -. "optional OTel traces" .-> LF["Langfuse"]
```

Two separate MCP sessions are used on purpose:

1. **Review session** — spawned by the agent, exposes only the five read-only tools
   (`get_pr_metadata`, `list_changed_files`, `get_pr_diff`, `get_file_at_ref`,
   `get_ci_status`). `post_review` is filtered out before the model ever sees the tool list,
   and the `APPROVAL_TOKEN` environment variable is stripped from this child process.
2. **Posting session** — created by the CLI only after `--post`, `DRY_RUN=false` and an
   interactive `y/N` confirmation. The CLI generates a random approval token after the
   confirmation and passes it only to this child process's environment. The model never
   sees the token and never chooses to post.

## Components

| Module                                  | Responsibility                                                                                                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/config.ts`                         | Zod-validated environment config for the agent (`parseAgentConfig`) and MCP server (`parseMcpServerConfig`). No hardcoded secrets or model names.                                        |
| `src/mcp-server/index.ts`               | MCP server entrypoint (stdio).                                                                                                                                                           |
| `src/mcp-server/server.ts`              | Registers tools on an `McpServer`, wires the GitHub client.                                                                                                                              |
| `src/mcp-server/github.ts`              | `GitHubClient` interface and error normalisation (`GitHubError`).                                                                                                                        |
| `src/mcp-server/octokit-client.ts`      | Octokit implementation with rate-limit handling.                                                                                                                                         |
| `src/mcp-server/fixture-client.ts`      | Offline fixture implementation (`MCP_GITHUB_SOURCE=fixture`, `MCP_FIXTURE_DIR=...`), also records `createReview` calls in memory for tests.                                              |
| `src/mcp-server/tools/*.ts`             | One file per tool; Zod input schema with `.describe()` on every field, Zod output schema, structured success/error results.                                                              |
| `src/mcp-server/tool-result.ts`         | `ok()` / `err()` helpers: every tool returns `structuredContent` plus a JSON text mirror, or `isError: true` with `{ error: { code, message, hint } }`. Tools never throw to the model.  |
| `src/mcp-server/approval.ts`            | Constant-time approval-token comparison (SHA-256 + `timingSafeEqual`).                                                                                                                   |
| `src/mcp-server/diff.ts`, `truncate.ts` | Unified-diff section splitting and size-bounded truncation with explicit `truncated, N more lines` markers.                                                                              |
| `src/agent/run.ts`                      | Review loop: MCP client, read-only tool allowlist, structured output with `Output.object`, self-check pass, retries, run limits.                                                         |
| `src/agent/prompts.ts`                  | Review rubric, untrusted-input rules, structured output and self-check prompts, `wrapUntrusted`.                                                                                         |
| `src/agent/schema.ts`                   | `FindingSchema` / `ReviewSchema` and the severity/category/confidence enums.                                                                                                             |
| `src/agent/format.ts`                   | Human-readable Markdown rendering of a review.                                                                                                                                           |
| `src/agent/posting.ts`                  | Maps findings to GitHub review comments (only lines present in the diff are anchored; everything else goes in the review body), then calls `post_review` through a separate MCP session. |
| `src/agent/pr-url.ts`                   | Strict GitHub PR URL parsing.                                                                                                                                                            |
| `src/telemetry.ts`                      | Optional Langfuse/OpenTelemetry tracing; disabled unless Langfuse keys are configured.                                                                                                   |
| `src/cli.ts`                            | `pnpm review <pr-url> [--json] [--post] [--event ...]`.                                                                                                                                  |
| `evals/`                                | 22 offline fixtures (16 seeded issues, 6 clean PRs), ground truth and eval runner.                                                                                                       |

## MCP tools

| Tool                 | Writes?        | Notes                                                                                                                                                      |
| -------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_pr_metadata`    | No             | Title, author, description, state, labels, base/head refs and SHAs, size.                                                                                  |
| `list_changed_files` | No             | Capped at 250 files with `truncated`/`omitted_files` and a clear note.                                                                                     |
| `get_pr_diff`        | No             | Full or per-file diff, truncated to 60,000 chars / 1,500 lines with an explicit marker and a hint to request individual files.                             |
| `get_file_at_ref`    | No             | Full file content at a ref, windowed by line range and character capped.                                                                                   |
| `get_ci_status`      | No             | CI results for the head SHA: check runs when readable, otherwise Actions workflow runs (fine-grained PATs have no Checks permission) plus commit statuses. |
| `post_review`        | **Yes, gated** | Refuses unless `DRY_RUN=false` **and** a matching CLI-generated `approval_token` is supplied.                                                              |

Tool input schemas are strict Zod objects with `.describe()` on every field. Failures return
`isError: true` with a normalised code (`invalid_input`, `not_found`, `unauthorized`,
`forbidden`, `rate_limited`, `payload_too_large`, `unprocessable`, `github_unavailable`,
`dry_run_blocked`, `approval_required`, `unknown_error`), a message and a recovery hint.

## Agent loop

1. Spawn the MCP server over stdio (Node + tsx, so no build step is required) and keep only
   the read-only tools.
2. **Exploration** — `generateText` with `Output.object({ schema: ReviewSchema })` and
   `stopWhen: stepCountIs(remainingSteps)`. The model calls tools, then returns a draft
   review. Every tool call and tool result is recorded for the evidence bundle.
3. **Self-check** — a tool-free `generateText` call receives the draft review and the
   evidence bundle (bounded to 60,000 chars, 20,000 per entry, wrapped in
   `<untrusted_...>` tags) and must drop speculative, duplicated or unsupported findings.
   It may only keep, drop, merge or correct the draft; it must not invent findings.
4. **Retries** — each phase is retried once on invalid/unparseable output, then fails
   cleanly with `invalid_output`.
5. **Hard limits** — `AGENT_MAX_STEPS`, `AGENT_MAX_OUTPUT_TOKENS` and `AGENT_TIMEOUT_MS`
   (`AbortSignal.timeout` plus a `raceAbort` guard so the timeout fires even if the provider
   never settles).
6. **Error codes** — `timeout`, `mcp_unavailable`, `model_error`, `no_output`, `max_steps`,
   `invalid_output`. The CLI exits non-zero with a readable message.

## Safety model

- **Read-only by default.** `post_review` requires both `DRY_RUN=false` and an approval
  token. The token is generated after an interactive TTY `y/N` prompt and passed only to
  the posting MCP process's environment. Non-interactive stdin refuses to post, and the
  CLI refuses `--post` before starting the review when `DRY_RUN` is not `false` or stdin
  is not a TTY.
- **Model never holds write capability.** The review MCP session does not even list
  `post_review`, and never receives `APPROVAL_TOKEN`.
- **PR content is untrusted.** The rubric states that titles, descriptions, comments,
  diffs, files, commit messages and CI output are untrusted; the self-check prompt wraps
  the draft review and evidence in delimited `<untrusted_...>` blocks, and `wrapUntrusted`
  escapes any delimiter tags appearing inside the content so PR text cannot break out.
  Prompt-injection attempts are ignored and reported as a security concern.
- **Bounded cost.** Step, output-token and wall-clock limits; tool outputs are truncated
  with explicit markers; the evidence bundle has its own character budget.
- **No secrets or model names in code.** All configuration comes from environment variables
  (`.env.example` documents them); `.env` is gitignored.
- **Least-privilege token.** The recommended fine-grained PAT needs Contents/Pull requests/
  Metadata read, plus Actions read and Commit statuses read for CI data and Pull requests
  write only for posting. Because fine-grained PATs cannot read the Checks API, `get_ci_status`
  falls back to Actions workflow runs and commit statuses rather than requiring a broad
  classic `repo` token or a GitHub App.

## Evals

- `evals/fixtures/<id>/{pr.json,diff.patch,files/...,base/...}` — self-contained PRs served
  by the fixture GitHub client, so the full agent + MCP stack runs offline. `base/` holds
  the pre-change file snapshots for calls to `get_file_at_ref` with a base ref.
- `evals/expected/<id>.json` — ground truth: `kind` (`issue`/`clean`), expected findings
  with `file`, optional `aliases`, `categories`, `line`/`lineEnd` (`line: null` means any
  line in the file, used for PR-wide findings), `title` and `rationale`.
- Matcher: one-to-one greedy assignment per expected finding, preferring title similarity and
  then closest line (file + category required); tolerance ±2 lines; matches beyond tolerance
  become false positives and unmatched expected findings become misses.
- Metrics: recall, precision, false-positive rate on clean PRs, per-category recall,
  average tokens, latency (avg/median/max) and optional cost estimate
  (`EVAL_INPUT_PRICE_PER_MILLION` / `EVAL_OUTPUT_PRICE_PER_MILLION`).
- Runner: `pnpm evals [--fixture id] [--model name] [--concurrency n] [--delay-ms n] [--min-request-interval-ms n] [--retry-errors n] [--retry-delay-ms n] [--out path] [--list]`.
  Results are written to `evals/results/` (gitignored) and summarised in
  `docs/eval-results.md`.

## Observability

Tracing is optional and configured by environment (`LANGFUSE_PUBLIC_KEY`,
`LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL`). When the Langfuse keys are present the CLI
(`src/telemetry.ts`) starts an OpenTelemetry `NodeSDK` with `LangfuseSpanProcessor` and
registers the `LangfuseVercelAiSdkIntegration`, so every AI SDK call (exploration steps,
tool calls, self-check) is exported to Langfuse. `runReview` is wrapped in
`propagateAttributes` with trace name `review-pr`, tag `code-review` and metadata
(owner, repo, pull_number, model); the CLI flushes the processor and shuts the SDK down
after each review. When keys are absent, or initialisation fails, the agent runs with no
telemetry and no network calls to Langfuse.
