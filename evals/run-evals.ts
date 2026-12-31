import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import { ensureEnvLoaded, parseAgentConfig, type AgentConfig } from '../src/config.js';
import { createAgentLanguageModel } from '../src/agent/run.js';
import {
  evaluateFixture,
  formatSummaryReport,
  loadFixtures,
  summarizeEval,
  type EvalFixture,
  type FixtureEvalResult,
  type PriceConfig,
} from './lib.js';

const USAGE = `Usage: pnpm evals [options]

Run the review agent against every offline fixture and report recall,
precision, false-positive rate on clean PRs, tokens and latency.

Options:
  --fixture <name>     Run only this fixture (repeatable, or comma-separated)
  --model <model>      Override LLM_MODEL for this run
  --concurrency <n>    Fixtures reviewed in parallel (default: 1)
  --delay-ms <n>       Pause between fixture starts to avoid provider rate limits (default: 0)
  --min-request-interval-ms <n>
                       Minimum spacing between model API calls to stay under rate limits (default: 0)
  --retry-errors <n>   Retry fixtures that errored after the first pass (default: 0)
  --retry-delay-ms <n> Wait before each retry pass (default: 60000)
  --out <path>         Write the full JSON results and summary to a file
  --list               List fixture ids and exit
  -h, --help           Show this help

Optional metrics config (environment):
  EVAL_INPUT_PRICE_PER_MILLION   Price per 1M input tokens, for cost estimate
  EVAL_OUTPUT_PRICE_PER_MILLION  Price per 1M output tokens, for cost estimate`;

interface EvalArgs {
  help: boolean;
  list: boolean;
  fixtures: string[];
  model?: string;
  concurrency: number;
  delayMs: number;
  minRequestIntervalMs: number;
  retryErrors: number;
  retryDelayMs: number;
  out?: string;
}

function parseArgs(argv: string[]): EvalArgs {
  const args: EvalArgs = {
    help: false,
    list: false,
    fixtures: [],
    concurrency: 1,
    delayMs: 0,
    minRequestIntervalMs: 0,
    retryErrors: 0,
    retryDelayMs: 60_000,
  };
  const takeValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} requires a value.`);
    }
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      args.help = true;
    } else if (arg === '--list') {
      args.list = true;
    } else if (arg === '--fixture') {
      const value = takeValue(arg, index);
      index += 1;
      args.fixtures.push(
        ...value
          .split(',')
          .map((name) => name.trim())
          .filter((name) => name.length > 0),
      );
    } else if (arg === '--model') {
      args.model = takeValue(arg, index);
      index += 1;
    } else if (arg === '--out') {
      args.out = takeValue(arg, index);
      index += 1;
    } else if (arg === '--concurrency') {
      const value = Number(takeValue(arg, index));
      index += 1;
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('--concurrency must be a positive integer.');
      }
      args.concurrency = value;
    } else if (arg === '--delay-ms') {
      const value = Number(takeValue(arg, index));
      index += 1;
      if (!Number.isInteger(value) || value < 0) {
        throw new Error('--delay-ms must be a non-negative integer.');
      }
      args.delayMs = value;
    } else if (arg === '--min-request-interval-ms') {
      const value = Number(takeValue(arg, index));
      index += 1;
      if (!Number.isInteger(value) || value < 0) {
        throw new Error('--min-request-interval-ms must be a non-negative integer.');
      }
      args.minRequestIntervalMs = value;
    } else if (arg === '--retry-errors') {
      const value = Number(takeValue(arg, index));
      index += 1;
      if (!Number.isInteger(value) || value < 0) {
        throw new Error('--retry-errors must be a non-negative integer.');
      }
      args.retryErrors = value;
    } else if (arg === '--retry-delay-ms') {
      const value = Number(takeValue(arg, index));
      index += 1;
      if (!Number.isInteger(value) || value < 0) {
        throw new Error('--retry-delay-ms must be a non-negative integer.');
      }
      args.retryDelayMs = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return args;
}

function parsePricing(env: NodeJS.ProcessEnv): PriceConfig | null {
  const rawInput = env.EVAL_INPUT_PRICE_PER_MILLION?.trim();
  const rawOutput = env.EVAL_OUTPUT_PRICE_PER_MILLION?.trim();
  if (!rawInput && !rawOutput) return null;
  const inputPerMillion = Number(rawInput);
  const outputPerMillion = Number(rawOutput);
  if (
    !rawInput ||
    !rawOutput ||
    !Number.isFinite(inputPerMillion) ||
    !Number.isFinite(outputPerMillion) ||
    inputPerMillion < 0 ||
    outputPerMillion < 0
  ) {
    throw new Error(
      'Set both EVAL_INPUT_PRICE_PER_MILLION and EVAL_OUTPUT_PRICE_PER_MILLION to non-negative numbers to compute an estimated cost.',
    );
  }
  return { inputPerMillion, outputPerMillion };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Spaces out model API calls so free-tier rate limits (for example 15 requests
 * per minute) are not hit by a burst of fixture/tool-call steps.
 */
function createPacedModel(config: AgentConfig, minIntervalMs: number): LanguageModel {
  const base = createAgentLanguageModel(config);
  if (minIntervalMs <= 0) return base;
  let nextSlot = 0;
  const waitForSlot = async (): Promise<void> => {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + minIntervalMs;
    if (slot > now) await sleep(slot - now);
  };
  return wrapLanguageModel({
    model: base as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: {
      specificationVersion: 'v4',
      wrapGenerate: async ({ doGenerate }) => {
        await waitForSlot();
        return doGenerate();
      },
    },
  }) as LanguageModel;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item, index);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

async function main(): Promise<number> {
  let args: EvalArgs;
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

  let fixtures: EvalFixture[];
  try {
    fixtures = loadFixtures();
  } catch (error) {
    console.error(`Eval fixture error: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (args.list) {
    for (const fixture of fixtures) {
      console.log(
        `${fixture.id.padEnd(24)} ${fixture.expected.kind.padEnd(6)} ${fixture.expected.findings.length} expected`,
      );
    }
    return 0;
  }

  if (args.fixtures.length > 0) {
    const known = new Set(fixtures.map((fixture) => fixture.id));
    const unknown = args.fixtures.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      console.error(`Unknown fixture(s): ${unknown.join(', ')}`);
      console.error('Run with --list to see available fixture ids.');
      return 2;
    }
    const wanted = new Set(args.fixtures);
    fixtures = fixtures.filter((fixture) => wanted.has(fixture.id));
  }

  let config;
  let pricing: PriceConfig | null;
  try {
    config = parseAgentConfig();
    if (args.model) config = { ...config, llmModel: args.model };
    pricing = parsePricing(process.env);
  } catch (error) {
    console.error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Check your .env file against .env.example.');
    return 2;
  }

  console.error(
    `Running ${fixtures.length} eval fixture(s) with model ${config.llmModel} (concurrency ${args.concurrency}, delay ${args.delayMs}ms, min request interval ${args.minRequestIntervalMs}ms)`,
  );
  const model = createPacedModel(config, args.minRequestIntervalMs);
  let completed = 0;
  const runOne = async (fixture: EvalFixture): Promise<FixtureEvalResult> => {
    const result = await evaluateFixture(fixture, config, {
      model,
      onToolCall: (call) => console.error(`  [${fixture.id}] -> ${call.name}`),
    });
    completed += 1;
    const expected = result.matching.truePositives.length + result.matching.missed.length;
    const status =
      result.status === 'error'
        ? `error:${result.error?.code ?? 'unknown'}`
        : `tp ${result.matching.truePositives.length}/${expected}, fp ${result.matching.falsePositives.length}`;
    console.error(
      `[${completed}/${fixtures.length}] ${fixture.id}: ${status} (${(result.durationMs / 1000).toFixed(1)}s)`,
    );
    return result;
  };

  const results: FixtureEvalResult[] = await mapWithConcurrency(
    fixtures,
    args.concurrency,
    async (fixture, index) => {
      if (args.delayMs > 0 && index > 0) await sleep(args.delayMs);
      return runOne(fixture);
    },
  );

  for (let attempt = 1; attempt <= args.retryErrors; attempt++) {
    const failedIndexes = results
      .map((result, index) => (result.status === 'error' ? index : -1))
      .filter((index) => index >= 0);
    if (failedIndexes.length === 0) break;
    console.error(
      `Retrying ${failedIndexes.length} failed fixture(s) in ${args.retryDelayMs}ms (retry ${attempt}/${args.retryErrors})`,
    );
    await sleep(args.retryDelayMs);
    for (const index of failedIndexes) {
      const fixture = fixtures[index];
      if (fixture) results[index] = await runOne(fixture);
    }
  }

  const summary = summarizeEval({
    model: config.llmModel,
    results,
    pricing,
  });
  console.log('');
  console.log(formatSummaryReport(summary));

  if (args.out) {
    const outPath = path.resolve(args.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.error(`\nWrote JSON report to ${outPath}`);
  }

  return summary.errors > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  });
