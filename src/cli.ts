import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { ensureEnvLoaded, parseAgentConfig } from './config.js';
import { formatReview } from './agent/format.js';
import {
  postReviewToGitHub,
  PostingError,
  REVIEW_EVENTS,
  type ReviewEvent,
} from './agent/posting.js';
import { parsePrUrl, PrUrlError } from './agent/pr-url.js';
import { AgentError, runReview } from './agent/run.js';
import { startTelemetry } from './telemetry.js';

const USAGE = `Usage: pnpm review <pr-url> [options]

Review a GitHub pull request and print the review.

Arguments:
  <pr-url>        GitHub pull request URL, e.g. https://github.com/owner/repo/pull/123

Options:
  --json          Print the structured review as JSON (diagnostics still go to stderr)
  --post          Post the review to GitHub after interactive human approval.
                  Requires DRY_RUN=false and a TTY; the default is read-only.
  --event <type>  GitHub review event for --post: COMMENT (default), APPROVE or REQUEST_CHANGES
  -h, --help      Show this help
`;

interface CliArgs {
  help: boolean;
  json: boolean;
  post: boolean;
  event: ReviewEvent;
  prUrl: string;
}

function parseEvent(value: string): ReviewEvent {
  if ((REVIEW_EVENTS as readonly string[]).includes(value)) {
    return value as ReviewEvent;
  }
  throw new Error(`Invalid --event "${value}". Expected one of: ${REVIEW_EVENTS.join(', ')}`);
}

function parseArgs(argv: string[]): CliArgs {
  let help = false;
  let json = false;
  let post = false;
  let event: ReviewEvent | undefined;
  let eventProvided = false;
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--post') {
      post = true;
    } else if (arg === '--event') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('--event requires a value.');
      }
      event = parseEvent(value);
      eventProvided = true;
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (eventProvided && !post) {
    throw new Error('--event can only be used together with --post.');
  }
  if (help) return { help: true, json, post, event: event ?? 'COMMENT', prUrl: '' };
  if (positionals.length !== 1) {
    throw new Error('Expected exactly one <pr-url> argument.');
  }
  return {
    help: false,
    json,
    post,
    event: event ?? 'COMMENT',
    prUrl: positionals[0] ?? '',
  };
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

async function confirmPosting(
  prUrl: string,
  event: ReviewEvent,
  findings: number,
): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error('Posting requires an interactive terminal (TTY) for human approval.');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      `Post this review to ${prUrl} with event ${event} (${findings} finding${findings === 1 ? '' : 's'})? [y/N] `,
    );
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    console.error(USAGE);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  ensureEnvLoaded();

  let pr;
  try {
    pr = parsePrUrl(args.prUrl);
  } catch (error) {
    if (error instanceof PrUrlError) {
      console.error(`Error: ${error.message}`);
      return 2;
    }
    throw error;
  }

  let config;
  try {
    config = parseAgentConfig();
  } catch (error) {
    console.error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Check your .env file against .env.example.');
    return 2;
  }

  if (args.post) {
    // Fail before spending a model run when posting cannot possibly succeed.
    if (config.dryRun) {
      console.error(
        'Posting blocked: DRY_RUN is not set to "false". Read-only mode is the default; set DRY_RUN=false to enable --post.',
      );
      return 1;
    }
    if (!process.stdin.isTTY) {
      console.error('Posting requires an interactive terminal (TTY) for human approval.');
      return 1;
    }
  }

  console.error(`Reviewing ${pr.url} ...`);
  const telemetry = startTelemetry(config);
  if (telemetry.enabled) {
    console.error(
      `Tracing enabled (Langfuse): trace "review-pr" for ${pr.owner}/${pr.repo}#${pr.pullNumber}`,
    );
  }
  let result;
  try {
    result = await telemetry.trace(
      {
        traceName: 'review-pr',
        tags: ['code-review'],
        metadata: {
          owner: pr.owner,
          repo: pr.repo,
          pull_number: pr.pullNumber,
          model: config.llmModel,
        },
      },
      () =>
        runReview({
          config,
          pr,
          onToolCall: (call) => {
            console.error(`  -> ${call.name}`);
          },
        }),
    );
  } catch (error) {
    if (error instanceof AgentError) {
      console.error(`Agent error (${error.code}): ${error.message}`);
    } else {
      console.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  } finally {
    await telemetry.shutdown();
  }

  if (args.json) {
    console.log(JSON.stringify(result.review, null, 2));
  } else {
    console.log(formatReview(result.review));
  }

  console.error('');
  const retries: string[] = [];
  if (result.explorationAttempts > 1) retries.push(`exploration x${result.explorationAttempts}`);
  if (result.selfCheckAttempts > 1) retries.push(`self-check x${result.selfCheckAttempts}`);
  const retryText = retries.length > 0 ? ` · retries: ${retries.join(', ')}` : '';
  console.error(
    `Done in ${(result.durationMs / 1000).toFixed(1)}s · ${result.steps} steps · ${result.toolCalls.length} tool calls · ${formatNumber(result.usage.inputTokens)} in / ${formatNumber(result.usage.outputTokens)} out tokens${retryText}`,
  );

  if (!args.post) {
    if (config.dryRun) {
      console.error('Dry run: nothing was posted to GitHub.');
    } else {
      console.error('Review only: pass --post to post after interactive approval.');
    }
    return 0;
  }

  const approved = await confirmPosting(pr.url, args.event, result.review.findings.length);
  if (!approved) {
    console.error('Not posted (approval declined).');
    return 1;
  }

  // The approval token is generated only after the human confirmed, and is
  // passed only to the dedicated posting MCP session, never to the model.
  const approvalToken = randomBytes(32).toString('hex');
  try {
    const { response, payload } = await postReviewToGitHub({
      config,
      pr,
      review: result.review,
      event: args.event,
      approvalToken,
    });
    const unattachedNote =
      payload.unattached.length > 0
        ? ` (${payload.unattached.length} finding${payload.unattached.length === 1 ? '' : 's'} included in the review body)`
        : '';
    console.error(
      `Posted review #${response.review_id} (${response.state}) with ${response.comments_posted} inline comment${response.comments_posted === 1 ? '' : 's'}${unattachedNote}: ${response.url}`,
    );
    return 0;
  } catch (error) {
    if (error instanceof PostingError) {
      console.error(`Posting error (${error.code}): ${error.message}`);
      if (error.hint) console.error(error.hint);
    } else {
      console.error(
        `Unexpected posting error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
