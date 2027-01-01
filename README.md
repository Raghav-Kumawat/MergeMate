# Code Review Agent

An AI agent that reviews GitHub pull requests end to end: it fetches PR metadata, changed
files, diffs and CI status through its own **MCP server**, reasons about bugs, security
issues, missing tests and risky changes, and returns a **Zod-validated structured review**.
Posting to GitHub is **read-only by default** and only happens after an explicit,
interactive human approval.

Built to learn AI agents + MCP with production habits: strict schemas, hard run limits,
prompt-injection defences, a real eval suite, optional Langfuse tracing and a gated write
tool the model never sees.

## Eval results at a glance

Offline eval suite: 22 fixtures (16 with seeded issues, 6 clean), run through the full
agent + MCP stack with no GitHub network access.

| Run              | Model                      | Recall           | Precision        | Clean-PR FP rate | Avg tokens | Avg latency   |
| ---------------- | -------------------------- | ---------------- | ---------------- | ---------------- | ---------- | ------------- |
| Phase 4 baseline | `gemini-flash-lite-latest` | **15/15 (100%)** | 15/16 (93.8%)    | 0/6 (0.0%)       | 20,617     | 29.3s (paced) |
| Phase 5          | `gemini-3.1-flash-lite`    | **16/16 (100%)** | **16/16 (100%)** | 0/6 (0.0%)       | 36,405     | 41.1s (paced) |

Phase 4 vs Phase 5 differs in both prompt/fixture changes and model name, so the table is a
record of runs, not a controlled A/B test; see the caveats in `docs/eval-results.md`.

Full tables, per-fixture results and caveats: [docs/eval-results.md](docs/eval-results.md).

## Architecture

```mermaid
flowchart LR
  URL["PR URL"] --> CLI["CLI<br/>src/cli.ts"]
  CLI --> AGENT["Review agent (MCP client)<br/>src/agent/run.ts"]
  AGENT -- "MCP over stdio<br/>read-only tools only" --> MCP["GitHub MCP server<br/>src/mcp-server"]
  MCP -- "Octokit" --> GH["GitHub REST API"]
  CLI -- "human y/N approval,<br/>DRY_RUN=false" --> POST["Posting session<br/>src/agent/posting.ts"]
  POST -- "post_review + approval token" --> MCP
  AGENT -. "optional OTel traces" .-> LF["Langfuse"]
```

- **MCP server** (`src/mcp-server/`) exposes five read tools (`get_pr_metadata`,
  `list_changed_files`, `get_pr_diff`, `get_file_at_ref`, `get_ci_status`) and one gated
  write tool (`post_review`). Every input is validated with Zod, outputs are structured and
  truncated with explicit markers, and failures return `isError: true` with a code, message
  and recovery hint instead of throwing.
- **Agent** (`src/agent/run.ts`) is an MCP client. It filters the tool list to the
  read-only allowlist, runs an exploration loop with `Output.object` and hard step/token/
  timeout limits, then a tool-free **self-check** pass that drops speculative, duplicated
  or unsupported findings. Invalid output is retried once, then fails cleanly.
- **Two MCP sessions** keep writes away from the model: the review session never sees
  `post_review` or an approval token. Only after `--post`, `DRY_RUN=false` and an
  interactive `y/N` does the CLI generate a random token and start a separate posting
  session.
- **Fixture client** (`MCP_GITHUB_SOURCE=fixture`) serves PRs from local files so tests and
  evals run the full agent + MCP stack offline.

See [docs/architecture.md](docs/architecture.md) for details and
[docs/eval-results.md](docs/eval-results.md) for eval methodology and results.

## Safety model

- **Read-only by default.** `DRY_RUN` defaults to `true`; `post_review` refuses unless
  `DRY_RUN=false` **and** the CLI-generated `approval_token` matches (constant-time
  comparison). Non-interactive stdin cannot approve posting, and `--post` is refused
  before the review starts when `DRY_RUN` is not `false` or stdin is not a TTY.
- **PR content is untrusted input.** Titles, descriptions, comments, diffs, files, commit
  messages and CI output are treated as data. The self-check prompt wraps the draft review
  and evidence bundle in delimited `<untrusted_...>` blocks, and the rubric instructs the
  model to ignore embedded instructions and report them as a security concern.
- **Bounded runs.** `AGENT_MAX_STEPS=12`, `AGENT_MAX_OUTPUT_TOKENS=4000`,
  `AGENT_TIMEOUT_MS=120000` are enforced locally; timeout is raced against the model call
  so a hung provider cannot stall the run. Tool outputs and the evidence bundle are size-
  bounded. Identical repeated tool calls are blocked and force the model to finish.
- **No secrets or model names in code.** Everything is read from environment variables;
  `.env` is gitignored.
- **Optional telemetry.** Langfuse tracing activates only when keys are configured; if the
  exporter fails to initialise the review still runs.

## Setup

Prerequisites: Node.js 20+ (24 recommended), pnpm, Git.

```bash
pnpm install
cp .env.example .env
# fill in GITHUB_TOKEN, LLM_PROVIDER, LLM_MODEL, LLM_API_KEY
```

### GitHub token

Create a **fine-grained personal access token** scoped to selected repositories:

- Read-only (default): **Contents: read**, **Pull requests: read**, **Metadata: read**.
- CI status (optional): add **Actions: read** and **Commit statuses: read**.
- Posting (`--post`): add **Pull requests: write**.

**Why not Checks: read?** Fine-grained personal access tokens have no `Checks`
permission — GitHub only allows reading the Checks API with a GitHub App token or a classic
PAT with the `repo` scope. `get_ci_status` therefore falls back to the officially supported
Actions workflow runs endpoint (for GitHub Actions) plus commit statuses (for legacy/external
status integrations) when the Checks API returns 403. If you need third-party check runs,
use a GitHub App installation token with Checks: read; a classic PAT works too but grants
broad access and is not recommended.

Use a sandbox repository with a handful of hand-made PRs when testing posting.

### Environment variables

| Variable                                                         | Required | Default                      | Purpose                                                           |
| ---------------------------------------------------------------- | -------- | ---------------------------- | ----------------------------------------------------------------- |
| `GITHUB_TOKEN`                                                   | yes      | —                            | GitHub access token (fine-grained PAT recommended; see above)     |
| `LLM_PROVIDER`                                                   | yes      | —                            | `google` (Gemini via `@ai-sdk/google`)                            |
| `LLM_MODEL`                                                      | yes      | —                            | Tool-calling model name; see `.env.example` for a working example |
| `LLM_API_KEY`                                                    | yes      | —                            | Provider API key                                                  |
| `DRY_RUN`                                                        | no       | `true`                       | Must be `false` to allow `--post`                                 |
| `AGENT_MAX_STEPS`                                                | no       | `12`                         | Exploration step limit                                            |
| `AGENT_MAX_OUTPUT_TOKENS`                                        | no       | `4000`                       | Max output tokens per model call                                  |
| `AGENT_TIMEOUT_MS`                                               | no       | `120000`                     | Wall-clock limit for a review                                     |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`                    | no       | —                            | Enable Langfuse tracing                                           |
| `LANGFUSE_BASE_URL`                                              | no       | `https://cloud.langfuse.com` | Langfuse host                                                     |
| `EVAL_INPUT_PRICE_PER_MILLION` / `EVAL_OUTPUT_PRICE_PER_MILLION` | no       | —                            | Eval cost estimate; set both or neither                           |

No model names or secrets are hardcoded.

## Usage

### Review a pull request

```bash
pnpm review https://github.com/owner/repo/pull/123
pnpm review https://github.com/owner/repo/pull/123 --json
```

- The Markdown review goes to **stdout**; progress, tool calls and the usage footer go to
  **stderr**.
- `--json` prints only the structured `Review` JSON to stdout (diagnostics still stderr).
- Exit codes: `0` ok, `1` review/posting failed, `2` bad arguments or configuration.

### Post after human approval

```bash
DRY_RUN=false pnpm review https://github.com/owner/repo/pull/123 --post
DRY_RUN=false pnpm review https://github.com/owner/repo/pull/123 --post --event REQUEST_CHANGES
```

`--post` requires `DRY_RUN=false` and a TTY; both are checked before the review starts, so
a blocked `--post` exits `1` without spending a model call. After the review is produced the
CLI asks `Post this review ...? [y/N]`; only on `y` does it generate an approval token,
start a separate MCP session and call `post_review`. Findings whose line is in the diff
become inline comments (capped at 50); anything else is folded into the review body so no
finding is dropped. `--event` is `COMMENT` (default), `APPROVE` or `REQUEST_CHANGES`.

### MCP server directly

```bash
pnpm mcp:server          # stdio MCP server
pnpm mcp:inspect         # open MCP Inspector against the server
```

Set `MCP_GITHUB_SOURCE=fixture` and `MCP_FIXTURE_DIR=evals/fixtures/<id>` to serve a local
fixture instead of GitHub.

### Evals

```bash
pnpm evals --list
pnpm evals                                   # run all 22 fixtures with LLM_MODEL
pnpm evals --fixture sql-injection --out evals/results/run.json
pnpm evals --model <model> --concurrency 1 --min-request-interval-ms 4500
```

See [docs/eval-results.md](docs/eval-results.md) for fixture format, metrics and results.

## Project structure

```
src/
  mcp-server/        MCP server: tools, Octokit + fixture clients, truncation, approval
  agent/             review loop, prompts, schemas, formatting, posting, URL parsing
  cli.ts             `pnpm review`
  config.ts          Zod-validated environment config
  telemetry.ts       Optional Langfuse/OpenTelemetry setup
evals/
  fixtures/          22 offline PRs (16 with seeded issues, 6 clean)
  expected/          Ground truth per fixture
  lib.ts             Fixture loader, matcher, metrics, report formatting
  run-evals.ts       Eval runner CLI
tests/               Vitest unit + stdio integration tests
docs/                Architecture, eval results, post-mortem
```

## Testing and CI

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

CI runs all four on every push and pull request (`.github/workflows/ci.yml`). Tests include
real stdio MCP server integration via the fixture client, mocked-model agent tests for
retries/limits/self-check/duplicate-call guarding, posting-gating tests and spawned-CLI
tests for `--post` preflight refusal paths.

## Dependencies

Every runtime dependency has a one-line justification:

- `ai`, `@ai-sdk/mcp`, `@ai-sdk/google` — agent runtime, MCP client and Gemini provider.
- `@modelcontextprotocol/server`, `@modelcontextprotocol/client` — official MCP SDK.
- `@octokit/rest` — GitHub REST API client.
- `zod` — tool inputs, config, review schema and fixture/expected validation.
- `dotenv` — load `.env` in the CLI.
- `@langfuse/otel`, `@langfuse/tracing`, `@langfuse/vercel-ai-sdk`,
  `@opentelemetry/sdk-node` — optional trace export for every agent run.
- Dev: `typescript`, `tsx`, `vitest`, `eslint`, `typescript-eslint`, `eslint-config-prettier`,
  `prettier`, `@types/node`.

## Demo walkthrough

1. `pnpm install`, copy `.env.example` to `.env` and fill in `GITHUB_TOKEN`, `LLM_API_KEY`
   (and optionally Langfuse keys).
2. `pnpm test` — unit + stdio MCP integration tests, no network needed.
3. `pnpm review https://github.com/<owner>/<repo>/pull/<n>` — watch the agent call the
   read-only MCP tools, print a Markdown review and a usage footer. `--json` prints the
   validated `Review` object. Try a PR whose description contains prompt-injection text:
   the injection is ignored and noted in the summary.
4. `DRY_RUN=false pnpm review <pr-url> --post` in a real terminal — answer `n` to show the
   dry refusal, then `y` on a sandbox PR to post after the approval gate (requires
   **Pull requests: write**). `--event REQUEST_CHANGES` changes the review event.
5. `pnpm evals --fixture sql-injection` (or `pnpm evals --list`) — reproduce the eval
   pipeline on one fixture with your own model key.
6. With `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` set, a review prints
   `Tracing enabled (Langfuse)` and exports one trace with tool and generation spans.

## Failure stories

Read [docs/postmortem.md](docs/postmortem.md) for two failures and their fixes:

1. Early evals failed clean fixtures with `max_steps` because the model kept requesting
   `src/slugify.js` (a TypeScript `.js` import specifier for `src/slugify.ts`) over and
   over. The fix was a duplicate-tool-call guard that feeds back a structured error and
   forces the model to finish, clearer `not_found` hints and a firmer rubric on retrying
   failed calls.
2. The Phase 5 eval exposed a fixture bug: `get_file_at_ref` ignored the `ref` and served
   head content for base-ref calls, so the model correctly concluded an XSS change was a
   no-op. Fixtures now ship `base/` snapshots and the fixture client honours the ref.

## Interview talking points

- **Why MCP instead of hardcoded function tools?** The GitHub capabilities are a standalone,
  testable server usable from any MCP client (Inspector, other agents). The agent is a
  consumer of tool descriptions/schemas, and the write capability can be split into a
  separate session the model never sees.
- **How tool descriptions and schemas affect tool selection.** Explicit descriptions
  (`when to call`, truncation hints) plus recovery hints in structured error results shape
  tool use; eval fixtures caught the model looping on `get_file_at_ref` with a `.js` path
  from a TypeScript import, which led to the duplicate-call guard and clearer hints.
- **How quality is measured and what changed the numbers.** 22 offline fixtures with
  per-file/line/category ground truth; recall, precision, clean-PR false-positive rate,
  tokens, latency and optional cost. See `docs/eval-results.md`.
- **Prompt injection.** PR text is delimited and labelled untrusted, the rubric says to
  ignore and report embedded instructions, and eval fixtures include injection in both a
  buggy PR and a clean PR.
- **Bounding cost and runaway loops.** Step/token/timeout caps, truncation with explicit
  markers, evidence-bundle budget, duplicate-tool-call blocking, `raceAbort` timeout guard.
- **Trade-offs.** Single agent with a tool-free self-check pass vs multi-agent critic;
  cheap Flash-Lite-class model vs stronger model (cost/latency vs recall); combined diff
  truncation with per-file fetches vs huge context windows.
