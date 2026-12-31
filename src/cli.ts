import { ensureEnvLoaded, parseAgentConfig } from './config.js';
import { formatReview } from './agent/format.js';
import { parsePrUrl, PrUrlError } from './agent/pr-url.js';
import { AgentError, runReview } from './agent/run.js';

const USAGE = `Usage: pnpm review <pr-url> [options]

Review a GitHub pull request and print the review.

Arguments:
  <pr-url>        GitHub pull request URL, e.g. https://github.com/owner/repo/pull/123

Options:
  --json          Print the structured review as JSON (diagnostics still go to stderr)
  -h, --help      Show this help
`;

interface CliArgs {
  help: boolean;
  json: boolean;
  prUrl: string;
}

function parseArgs(argv: string[]): CliArgs {
  let help = false;
  let json = false;
  const positionals: string[] = [];
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (help) return { help: true, json, prUrl: '' };
  if (positionals.length !== 1) {
    throw new Error('Expected exactly one <pr-url> argument.');
  }
  return { help: false, json, prUrl: positionals[0] ?? '' };
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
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

  console.error(`Reviewing ${pr.url} ...`);
  try {
    const result = await runReview({
      config,
      pr,
      onToolCall: (call) => {
        console.error(`  -> ${call.name}`);
      },
    });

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
    if (config.dryRun) {
      console.error('Dry run: nothing was posted to GitHub.');
    }
    return 0;
  } catch (error) {
    if (error instanceof AgentError) {
      console.error(`Agent error (${error.code}): ${error.message}`);
    } else {
      console.error(`Unexpected error: ${error instanceof Error ? error.message : String(error)}`);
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
