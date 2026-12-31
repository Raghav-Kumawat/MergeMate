import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { LanguageModel } from 'ai';
import type { AgentConfig } from '../src/config.js';
import { parsePrUrl, type ParsedPrUrl } from '../src/agent/pr-url.js';
import { AgentError, runReview, type AgentUsage } from '../src/agent/run.js';
import { CATEGORIES, type Category, type Finding, type Review } from '../src/agent/schema.js';
import { fixturePrSchema } from '../src/mcp-server/fixture-client.js';

/** Default allowed distance (in lines) between an expected line and a finding. */
export const EVAL_TOLERANCE = 2;

const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FIXTURES_DIR = path.join(EVALS_DIR, 'fixtures');
export const DEFAULT_EXPECTED_DIR = path.join(EVALS_DIR, 'expected');

export const ExpectedFindingSchema = z.object({
  file: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  categories: z.array(z.enum(CATEGORIES)).min(1),
  line: z.number().int().positive().nullable(),
  lineEnd: z.number().int().positive().nullable().optional(),
  title: z.string().min(1),
  rationale: z.string().min(1).optional(),
});

export type ExpectedFinding = z.infer<typeof ExpectedFindingSchema>;

export const ExpectedFixtureSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['issue', 'clean']),
    description: z.string().min(1),
    findings: z.array(ExpectedFindingSchema),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'issue' && value.findings.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings'],
        message: 'issue fixtures must expect at least one finding',
      });
    }
    if (value.kind === 'clean' && value.findings.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings'],
        message: 'clean fixtures must not expect any findings',
      });
    }
    value.findings.forEach((finding, index) => {
      if (finding.line !== null && finding.lineEnd != null && finding.lineEnd < finding.line) {
        ctx.addIssue({
          code: 'custom',
          path: ['findings', index, 'lineEnd'],
          message: 'lineEnd must be greater than or equal to line',
        });
      }
      if (finding.line === null && finding.lineEnd != null) {
        ctx.addIssue({
          code: 'custom',
          path: ['findings', index, 'lineEnd'],
          message: 'lineEnd requires a line number',
        });
      }
    });
  });

export type ExpectedFixture = z.infer<typeof ExpectedFixtureSchema>;

export interface EvalFixture {
  id: string;
  dir: string;
  pr: ParsedPrUrl;
  expected: ExpectedFixture;
  title: string;
}

function readJsonFile(file: string): unknown {
  if (!existsSync(file)) {
    throw new Error(`Missing eval file: ${file}`);
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Loads every fixture directory and its matching expected ground truth. */
export function loadFixtures(
  fixturesDir: string = DEFAULT_FIXTURES_DIR,
  expectedDir: string = DEFAULT_EXPECTED_DIR,
): EvalFixture[] {
  if (!existsSync(fixturesDir)) {
    throw new Error(`Fixtures directory not found: ${fixturesDir}`);
  }
  if (!existsSync(expectedDir)) {
    throw new Error(`Expected directory not found: ${expectedDir}`);
  }

  const fixtureIds = readdirSync(fixturesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const expectedFiles = readdirSync(expectedDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();

  for (const id of fixtureIds) {
    if (!expectedFiles.includes(id)) {
      throw new Error(
        `Fixture "${id}" has no expected file at ${path.join(expectedDir, id + '.json')}`,
      );
    }
  }
  for (const id of expectedFiles) {
    if (!fixtureIds.includes(id)) {
      throw new Error(`Expected file "${id}.json" has no matching fixture directory`);
    }
  }

  return fixtureIds.map((id) => {
    const dir = path.join(fixturesDir, id);
    const prFile = path.join(dir, 'pr.json');
    const diffFile = path.join(dir, 'diff.patch');
    if (!existsSync(prFile)) throw new Error(`Fixture "${id}" is missing pr.json`);
    if (!existsSync(diffFile)) throw new Error(`Fixture "${id}" is missing diff.patch`);
    if (readFileSync(diffFile, 'utf8').trim() === '') {
      throw new Error(`Fixture "${id}" has an empty diff.patch`);
    }

    const prParsed = fixturePrSchema.safeParse(readJsonFile(prFile));
    if (!prParsed.success) {
      throw new Error(
        `Fixture "${id}" pr.json is invalid: ${prParsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    const prMeta = prParsed.data;
    const prUrl = `https://github.com/${prMeta.owner}/${prMeta.repo}/pull/${prMeta.pull_number}`;
    const pr = parsePrUrl(prUrl);

    const expectedParsed = ExpectedFixtureSchema.safeParse(
      readJsonFile(path.join(expectedDir, `${id}.json`)),
    );
    if (!expectedParsed.success) {
      throw new Error(
        `Expected file for "${id}" is invalid: ${expectedParsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    if (expectedParsed.data.id !== id) {
      throw new Error(`Expected file for "${id}" has mismatched id "${expectedParsed.data.id}"`);
    }

    return { id, dir, pr, expected: expectedParsed.data, title: prMeta.title };
  });
}

export interface MatchedPair {
  expected: ExpectedFinding;
  finding: Finding;
  distance: number;
  /** Category the model chose; may differ from the primary expected category. */
  matchedCategory: Category;
}

export interface MatchOutcome {
  truePositives: MatchedPair[];
  falsePositives: Finding[];
  missed: ExpectedFinding[];
}

function lineDistance(expected: ExpectedFinding, finding: Finding): number {
  if (expected.line === null || finding.line === null) return 0;
  const start = expected.line;
  const end = expected.lineEnd ?? expected.line;
  if (finding.line < start) return start - finding.line;
  if (finding.line > end) return finding.line - end;
  return 0;
}

/** True when a reported finding matches one expected ground-truth issue. */
export function findingMatchesExpected(
  expected: ExpectedFinding,
  finding: Finding,
  tolerance: number = EVAL_TOLERANCE,
): boolean {
  const files = [expected.file, ...expected.aliases];
  if (!files.includes(finding.file)) return false;
  if (!expected.categories.includes(finding.category)) return false;
  if (expected.line === null) return true;
  if (finding.line === null) return false;
  const start = Math.max(1, expected.line - tolerance);
  const end = (expected.lineEnd ?? expected.line) + tolerance;
  return finding.line >= start && finding.line <= end;
}

const TITLE_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'be',
  'by',
  'from',
  'that',
  'this',
  'it',
  'as',
  'at',
  'when',
  'can',
  'should',
  'not',
]);

function titleTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(tokens.filter((token) => token.length > 2 && !TITLE_STOP_WORDS.has(token)));
}

/** Number of meaningful words shared by the expected and reported titles. */
function titleSimilarity(expected: ExpectedFinding, finding: Finding): number {
  const expectedTokens = titleTokens(expected.title);
  const findingTokens = titleTokens(finding.title);
  let shared = 0;
  for (const token of expectedTokens) {
    if (findingTokens.has(token)) shared += 1;
  }
  return shared;
}

/**
 * Matches findings to ground truth one-to-one. Candidate pairs are assigned
 * greedily, preferring the most similar title and then the closest line, so
 * one finding can never satisfy two issues and a same-line unrelated finding
 * does not steal the match from the intended issue.
 */
export function matchFindings(
  expected: ExpectedFinding[],
  findings: Finding[],
  tolerance: number = EVAL_TOLERANCE,
): MatchOutcome {
  interface Candidate {
    expectedIndex: number;
    findingIndex: number;
    distance: number;
    titleSimilarity: number;
  }
  const candidates: Candidate[] = [];
  expected.forEach((exp, expectedIndex) => {
    findings.forEach((finding, findingIndex) => {
      if (findingMatchesExpected(exp, finding, tolerance)) {
        candidates.push({
          expectedIndex,
          findingIndex,
          distance: lineDistance(exp, finding),
          titleSimilarity: titleSimilarity(exp, finding),
        });
      }
    });
  });
  candidates.sort(
    (a, b) =>
      b.titleSimilarity - a.titleSimilarity ||
      a.distance - b.distance ||
      a.expectedIndex - b.expectedIndex ||
      a.findingIndex - b.findingIndex,
  );

  const usedExpected = new Set<number>();
  const usedFindings = new Set<number>();
  const truePositives: MatchedPair[] = [];
  for (const candidate of candidates) {
    if (usedExpected.has(candidate.expectedIndex) || usedFindings.has(candidate.findingIndex)) {
      continue;
    }
    usedExpected.add(candidate.expectedIndex);
    usedFindings.add(candidate.findingIndex);
    const exp = expected[candidate.expectedIndex];
    const finding = findings[candidate.findingIndex];
    if (!exp || !finding) continue;
    truePositives.push({
      expected: exp,
      finding,
      distance: candidate.distance,
      matchedCategory: finding.category,
    });
  }
  truePositives.sort(
    (a, b) =>
      expected.indexOf(a.expected) - expected.indexOf(b.expected) ||
      findings.indexOf(a.finding) - findings.indexOf(b.finding),
  );

  return {
    truePositives,
    falsePositives: findings.filter((_, index) => !usedFindings.has(index)),
    missed: expected.filter((_, index) => !usedExpected.has(index)),
  };
}

export interface FixtureEvalResult {
  id: string;
  kind: 'issue' | 'clean';
  title: string;
  prUrl: string;
  status: 'ok' | 'error';
  error?: { code: string; message: string };
  review?: Review;
  usage: AgentUsage;
  durationMs: number;
  steps: number;
  toolCalls: string[];
  attempts: { exploration: number; selfCheck: number };
  matching: MatchOutcome;
}

export interface EvaluateFixtureOptions {
  model?: LanguageModel;
  onToolCall?: (call: { name: string }) => void;
}

/** Runs the full review agent against one fixture directory. Never throws. */
export async function evaluateFixture(
  fixture: EvalFixture,
  config: AgentConfig,
  options: EvaluateFixtureOptions = {},
): Promise<FixtureEvalResult> {
  const startedAt = Date.now();
  const base = {
    id: fixture.id,
    kind: fixture.expected.kind,
    title: fixture.title,
    prUrl: fixture.pr.url,
  };
  try {
    const result = await runReview({
      config,
      pr: fixture.pr,
      model: options.model,
      serverEnv: {
        MCP_GITHUB_SOURCE: 'fixture',
        MCP_FIXTURE_DIR: fixture.dir,
      },
      onToolCall: options.onToolCall,
    });
    return {
      ...base,
      status: 'ok',
      review: result.review,
      usage: result.usage,
      durationMs: result.durationMs,
      steps: result.steps,
      toolCalls: result.toolCalls.map((call) => call.name),
      attempts: {
        exploration: result.explorationAttempts,
        selfCheck: result.selfCheckAttempts,
      },
      matching: matchFindings(fixture.expected.findings, result.review.findings),
    };
  } catch (error) {
    const code = error instanceof AgentError ? error.code : 'unexpected_error';
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      status: 'error',
      error: { code, message },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: Date.now() - startedAt,
      steps: 0,
      toolCalls: [],
      attempts: { exploration: 0, selfCheck: 0 },
      matching: matchFindings(fixture.expected.findings, []),
    };
  }
}

export interface PriceConfig {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface CategoryStat {
  category: Category;
  expected: number;
  found: number;
}

export interface EvalSummary {
  model: string;
  generatedAt: string;
  fixtures: number;
  issueFixtures: number;
  cleanFixtures: number;
  errors: number;
  expectedIssues: number;
  truePositives: number;
  falsePositives: number;
  missedIssues: number;
  recall: number;
  precision: number;
  cleanPrsWithFalsePositive: number;
  cleanFalsePositiveRate: number;
  falsePositivesOnCleanPrs: number;
  falsePositivesOnIssuePrs: number;
  perCategory: CategoryStat[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    reviewsMeasured: number;
    avgInputTokens: number;
    avgOutputTokens: number;
    avgTotalTokens: number;
  };
  latency: {
    avgMs: number;
    medianMs: number;
    maxMs: number;
  };
  cost: {
    inputPerMillion: number;
    outputPerMillion: number;
    estimatedUsd: number;
  } | null;
  results: FixtureEvalResult[];
}

function safeRatio(numerator: number, denominator: number, whenEmpty: number): number {
  if (denominator === 0) return whenEmpty;
  return numerator / denominator;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function summarizeEval(params: {
  model: string;
  results: FixtureEvalResult[];
  pricing?: PriceConfig | null;
  generatedAt?: string;
}): EvalSummary {
  const { results } = params;
  const issueResults = results.filter((result) => result.kind === 'issue');
  const cleanResults = results.filter((result) => result.kind === 'clean');

  let expectedIssues = 0;
  let truePositives = 0;
  for (const result of issueResults) {
    expectedIssues += result.matching.truePositives.length + result.matching.missed.length;
    truePositives += result.matching.truePositives.length;
  }
  const missedIssues = expectedIssues - truePositives;
  const falsePositives = results.reduce(
    (sum, result) => sum + result.matching.falsePositives.length,
    0,
  );
  const falsePositivesOnCleanPrs = cleanResults.reduce(
    (sum, result) => sum + result.matching.falsePositives.length,
    0,
  );
  const cleanPrsWithFalsePositive = cleanResults.filter(
    (result) => result.matching.falsePositives.length > 0,
  ).length;

  const perCategory: CategoryStat[] = CATEGORIES.map((category) => {
    let expected = 0;
    let found = 0;
    for (const result of issueResults) {
      for (const pair of result.matching.truePositives) {
        if (pair.expected.categories[0] === category) {
          expected += 1;
          found += 1;
        }
      }
      for (const missed of result.matching.missed) {
        if (missed.categories[0] === category) {
          expected += 1;
        }
      }
    }
    return { category, expected, found };
  });

  const okResults = results.filter((result) => result.status === 'ok');
  const inputTokens = okResults.reduce((sum, result) => sum + result.usage.inputTokens, 0);
  const outputTokens = okResults.reduce((sum, result) => sum + result.usage.outputTokens, 0);
  const totalTokens = okResults.reduce((sum, result) => sum + result.usage.totalTokens, 0);
  const measured = okResults.length;
  const durations = results.map((result) => result.durationMs);

  const pricing = params.pricing ?? null;
  const cost = pricing
    ? {
        inputPerMillion: pricing.inputPerMillion,
        outputPerMillion: pricing.outputPerMillion,
        estimatedUsd:
          (inputTokens / 1_000_000) * pricing.inputPerMillion +
          (outputTokens / 1_000_000) * pricing.outputPerMillion,
      }
    : null;

  return {
    model: params.model,
    generatedAt: params.generatedAt ?? new Date().toISOString(),
    fixtures: results.length,
    issueFixtures: issueResults.length,
    cleanFixtures: cleanResults.length,
    errors: results.filter((result) => result.status === 'error').length,
    expectedIssues,
    truePositives,
    falsePositives,
    missedIssues,
    // With no expected issues, recall is vacuously 1; precision with no findings is 1.
    recall: safeRatio(truePositives, expectedIssues, expectedIssues === 0 ? 1 : 0),
    precision: safeRatio(truePositives, truePositives + falsePositives, 1),
    cleanPrsWithFalsePositive,
    cleanFalsePositiveRate: safeRatio(cleanPrsWithFalsePositive, cleanResults.length, 0),
    falsePositivesOnCleanPrs,
    falsePositivesOnIssuePrs: falsePositives - falsePositivesOnCleanPrs,
    perCategory,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens,
      reviewsMeasured: measured,
      avgInputTokens: measured === 0 ? 0 : Math.round(inputTokens / measured),
      avgOutputTokens: measured === 0 ? 0 : Math.round(outputTokens / measured),
      avgTotalTokens: measured === 0 ? 0 : Math.round(totalTokens / measured),
    },
    latency: {
      avgMs:
        durations.length === 0
          ? 0
          : Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
      medianMs: Math.round(median(durations)),
      maxMs: durations.length === 0 ? 0 : Math.max(...durations),
    },
    cost,
    results,
  };
}

function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatSummaryReport(summary: EvalSummary): string {
  const lines: string[] = [];
  const header = [
    'fixture'.padEnd(24),
    'kind'.padEnd(6),
    'status'.padEnd(7),
    'tp/exp'.padEnd(7),
    'fp'.padEnd(3),
    'time'.padStart(6),
    'tokens in/out'.padStart(16),
    'notes',
  ].join('  ');
  lines.push(header);
  lines.push('-'.repeat(header.length));
  for (const result of summary.results) {
    const expected = result.matching.truePositives.length + result.matching.missed.length;
    const notes =
      result.status === 'error'
        ? `error:${result.error?.code ?? 'unknown'}`
        : [
            result.matching.missed.length > 0
              ? `missed: ${result.matching.missed.map((item) => item.title).join('; ')}`
              : '',
            result.matching.falsePositives.length > 0
              ? `fp: ${result.matching.falsePositives.map((item) => `${item.file}:${item.line ?? '-'} ${item.title}`).join('; ')}`
              : '',
          ]
            .filter(Boolean)
            .join(' | ');
    lines.push(
      [
        result.id.padEnd(24),
        result.kind.padEnd(6),
        result.status.padEnd(7),
        `${result.matching.truePositives.length}/${expected}`.padEnd(7),
        String(result.matching.falsePositives.length).padEnd(3),
        `${(result.durationMs / 1000).toFixed(1)}s`.padStart(6),
        `${result.usage.inputTokens}/${result.usage.outputTokens}`.padStart(16),
        notes,
      ].join('  '),
    );
  }
  lines.push('');
  lines.push(
    `Fixtures: ${summary.fixtures} (${summary.issueFixtures} issue, ${summary.cleanFixtures} clean) · errors: ${summary.errors}`,
  );
  lines.push(
    `Recall: ${summary.truePositives}/${summary.expectedIssues} (${percent(summary.recall)}) · Precision: ${summary.truePositives}/${summary.truePositives + summary.falsePositives} (${percent(summary.precision)})`,
  );
  lines.push(
    `Clean PR false-positive rate: ${summary.cleanPrsWithFalsePositive}/${summary.cleanFixtures} PRs (${percent(summary.cleanFalsePositiveRate)}) · FP on clean: ${summary.falsePositivesOnCleanPrs} · FP on issue PRs: ${summary.falsePositivesOnIssuePrs}`,
  );
  lines.push(
    `By category: ${summary.perCategory
      .map((stat) => `${stat.category} ${stat.found}/${stat.expected}`)
      .join(', ')}`,
  );
  lines.push(
    `Tokens: ${summary.usage.totalTokens} total (${summary.usage.inputTokens} in / ${summary.usage.outputTokens} out) over ${summary.usage.reviewsMeasured} reviews · avg ${summary.usage.avgTotalTokens} (${summary.usage.avgInputTokens} in / ${summary.usage.avgOutputTokens} out)`,
  );
  lines.push(
    `Latency: avg ${(summary.latency.avgMs / 1000).toFixed(1)}s · median ${(summary.latency.medianMs / 1000).toFixed(1)}s · max ${(summary.latency.maxMs / 1000).toFixed(1)}s`,
  );
  if (summary.cost) {
    lines.push(
      `Estimated cost: $${summary.cost.estimatedUsd.toFixed(4)} (at $${summary.cost.inputPerMillion}/M in, $${summary.cost.outputPerMillion}/M out)`,
    );
  } else {
    lines.push(
      'Estimated cost: n/a (set EVAL_INPUT_PRICE_PER_MILLION and EVAL_OUTPUT_PRICE_PER_MILLION to compute)',
    );
  }
  return lines.join('\n');
}
