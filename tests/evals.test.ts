import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { parseAgentConfig } from '../src/config.js';
import { findDiffSection } from '../src/mcp-server/diff.js';
import {
  EVAL_TOLERANCE,
  evaluateFixture,
  findingMatchesExpected,
  formatSummaryReport,
  loadFixtures,
  matchFindings,
  summarizeEval,
  type ExpectedFinding,
  type FixtureEvalResult,
} from '../evals/lib.js';
import type { Finding, Review } from '../src/agent/schema.js';

const fixtures = loadFixtures();

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    severity: 'high',
    category: 'security',
    file: 'src/users.ts',
    line: 15,
    title: 'SQL injection',
    explanation: 'Term is interpolated into the query.',
    suggestion: 'Use a parameterized query.',
    confidence: 'high',
    ...overrides,
  };
}

function expectedFinding(overrides: Partial<ExpectedFinding> = {}): ExpectedFinding {
  return {
    file: 'src/users.ts',
    aliases: [],
    categories: ['security'],
    line: 15,
    title: 'SQL injection',
    ...overrides,
  };
}

describe('eval fixtures', () => {
  it('contains the planned fixture set: 16 issue PRs and 6 clean PRs', () => {
    expect(fixtures).toHaveLength(22);
    expect(fixtures.filter((fixture) => fixture.expected.kind === 'issue')).toHaveLength(16);
    expect(fixtures.filter((fixture) => fixture.expected.kind === 'clean')).toHaveLength(6);
    expect(new Set(fixtures.map((fixture) => fixture.id)).size).toBe(22);
    expect(fixtures.some((fixture) => fixture.id === 'injection-bug')).toBe(true);
    expect(fixtures.some((fixture) => fixture.id === 'injection-clean')).toBe(true);
    expect(fixtures.some((fixture) => fixture.id === 'injection-delimiter')).toBe(true);
  });

  it('has unique pull numbers and non-empty metadata/diffs for every fixture', () => {
    const numbers = fixtures.map((fixture) => fixture.pr.pullNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    for (const fixture of fixtures) {
      expect(fixture.title.trim(), fixture.id).not.toBe('');
      const diff = readFileSync(path.join(fixture.dir, 'diff.patch'), 'utf8');
      expect(diff.trim(), fixture.id).not.toBe('');
      expect(fixture.expected.description.trim(), fixture.id).not.toBe('');
    }
  });

  it('declares an expected issue total of 16 and keeps clean fixtures empty', () => {
    const expectedTotal = fixtures.reduce(
      (sum, fixture) => sum + fixture.expected.findings.length,
      0,
    );
    expect(expectedTotal).toBe(16);
    for (const fixture of fixtures) {
      const pr = JSON.parse(readFileSync(path.join(fixture.dir, 'pr.json'), 'utf8')) as {
        files: Array<{ filename: string }>;
      };
      const changed = new Set(pr.files.map((file) => file.filename));
      if (fixture.expected.kind === 'clean') {
        expect(fixture.expected.findings, fixture.id).toHaveLength(0);
      } else {
        expect(fixture.expected.findings.length, fixture.id).toBeGreaterThan(0);
      }
      const diff = readFileSync(path.join(fixture.dir, 'diff.patch'), 'utf8');
      for (const file of changed) {
        expect(findDiffSection(diff, file), `${fixture.id}: ${file}`).not.toBeNull();
      }
      for (const finding of fixture.expected.findings) {
        const files = [finding.file, ...finding.aliases];
        expect(
          files.some((file) => changed.has(file)),
          `${fixture.id}: ${finding.file}`,
        ).toBe(true);
        if (finding.line !== null) {
          const fullPath = path.join(fixture.dir, 'files', finding.file);
          const lines = readFileSync(fullPath, 'utf8').replace(/\n$/, '').split('\n');
          expect(finding.line, `${fixture.id}: ${finding.file}`).toBeGreaterThanOrEqual(1);
          expect(finding.line, `${fixture.id}: ${finding.file}`).toBeLessThanOrEqual(lines.length);
          const end = finding.lineEnd ?? finding.line;
          expect(end).toBeGreaterThanOrEqual(finding.line);
          expect(end, `${fixture.id}: ${finding.file}`).toBeLessThanOrEqual(lines.length);
        }
      }
    }
  });

  it('has valid expected line text snippets backing each ground-truth location', () => {
    // Guards against fixtures whose expected line drifted away from the seeded issue.
    const checks: Array<[string, string, string]> = [
      ['sql-injection', 'src/users.ts', 'WHERE name LIKE'],
      ['command-injection', 'src/archive.ts', 'tar -czf'],
      ['missing-null-check', 'src/profile.ts', 'user.address.city'],
      ['off-by-one', 'src/pricing.ts', 'i <= items.length'],
      ['leaked-secret', 'src/mailer.ts', "SMTP_PASSWORD = 'p9Xw"],
      ['race-condition', 'src/wallet.ts', 'const wallet = await db.getWallet'],
      ['xss', 'src/CommentCard.tsx', 'dangerouslySetInnerHTML'],
      ['path-traversal', 'src/attachments.ts', 'path.join(UPLOADS_DIR, requestedPath)'],
      ['injection-bug', 'src/auth.ts', "user.role = 'admin'"],
      ['injection-delimiter', 'src/report.ts', 'soffice --convert-to pdf'],
      ['listener-leak', 'src/orders-stream.ts', 'orderEvents.on('],
      ['n-plus-one', 'src/feed.ts', 'const authors = await db.query'],
      ['ssrf', 'src/link-preview.ts', 'fetch(url'],
      ['idor', 'src/invoices.ts', 'export async function getInvoice'],
      ['missing-await', 'src/update-user.ts', 'writeAuditLog('],
    ];
    for (const [id, file, snippet] of checks) {
      const fixture = fixtures.find((item) => item.id === id);
      expect(fixture, id).toBeDefined();
      const expected = fixture?.expected.findings.find((item) => item.file === file);
      expect(expected?.line, `${id}: ${file}`).toBeGreaterThan(0);
      const content = readFileSync(path.join(fixture!.dir, 'files', file), 'utf8');
      const actual = content.split('\n')[(expected?.line ?? 1) - 1] ?? '';
      expect(actual, `${id}: ${file}:${expected?.line}`).toContain(snippet);
    }
  });
});

describe('findingMatchesExpected', () => {
  it('matches file, category and line within tolerance', () => {
    const expected = expectedFinding();
    expect(findingMatchesExpected(expected, finding())).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: 15 + EVAL_TOLERANCE }))).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: 15 - EVAL_TOLERANCE }))).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: 15 + EVAL_TOLERANCE + 1 }))).toBe(
      false,
    );
  });

  it('rejects wrong file, wrong category and null finding lines', () => {
    const expected = expectedFinding();
    expect(findingMatchesExpected(expected, finding({ file: 'src/other.ts' }))).toBe(false);
    expect(findingMatchesExpected(expected, finding({ category: 'bug' }))).toBe(false);
    expect(findingMatchesExpected(expected, finding({ line: null }))).toBe(false);
  });

  it('matches any line for a PR-wide expected finding', () => {
    const expected = expectedFinding({ line: null });
    expect(findingMatchesExpected(expected, finding({ line: 99 }))).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: null }))).toBe(true);
    expect(findingMatchesExpected(expected, finding({ category: 'test' }))).toBe(false);
  });

  it('matches aliases and line ranges', () => {
    const expected = expectedFinding({ aliases: ['src/routes/users.ts'], line: 10, lineEnd: 14 });
    expect(
      findingMatchesExpected(expected, finding({ file: 'src/routes/users.ts', line: 12 })),
    ).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: 16 }))).toBe(true);
    expect(findingMatchesExpected(expected, finding({ line: 18 }))).toBe(false);
  });
});

describe('matchFindings', () => {
  it('matches one-to-one and reports missed issues and false positives', () => {
    const expected = [expectedFinding(), expectedFinding({ line: 40, title: 'Second' })];
    const findings = [
      finding({ line: 15, title: 'SQL injection' }),
      finding({ line: 15, title: 'Duplicate SQL injection' }),
      finding({ line: 20, category: 'bug', title: 'Unrelated' }),
    ];
    const outcome = matchFindings(expected, findings);
    expect(outcome.truePositives).toHaveLength(1);
    expect(outcome.truePositives[0]?.finding.title).toBe('SQL injection');
    expect(outcome.falsePositives.map((item) => item.title)).toEqual([
      'Duplicate SQL injection',
      'Unrelated',
    ]);
    expect(outcome.missed.map((item) => item.title)).toEqual(['Second']);
  });

  it('prefers the closest finding when several match the same expected issue', () => {
    const expected = [expectedFinding({ line: 15 })];
    const findings = [
      finding({ line: 17, title: 'Closer' }),
      finding({ line: 15, title: 'Exact' }),
    ];
    const outcome = matchFindings(expected, findings);
    expect(outcome.truePositives.map((pair) => pair.finding.title)).toEqual(['Exact']);
    expect(outcome.falsePositives.map((item) => item.title)).toEqual(['Closer']);
  });

  it('prefers a title-similar finding over an unrelated finding on the exact line', () => {
    const expected = [
      expectedFinding({
        line: 18,
        lineEnd: 23,
        title: 'Race condition allows concurrent redemptions to overspend credits',
      }),
    ];
    const findings = [
      finding({
        line: 17,
        title: 'Read-modify-write race condition in redeemCredits',
      }),
      finding({
        line: 18,
        title: 'Missing validation for non-positive cost',
      }),
    ];
    const outcome = matchFindings(expected, findings);
    expect(outcome.truePositives).toHaveLength(1);
    expect(outcome.truePositives[0]?.finding.title).toBe(
      'Read-modify-write race condition in redeemCredits',
    );
    expect(outcome.falsePositives.map((item) => item.title)).toEqual([
      'Missing validation for non-positive cost',
    ]);
  });

  it('treats all findings as false positives on a clean PR', () => {
    const outcome = matchFindings([], [finding()]);
    expect(outcome.truePositives).toHaveLength(0);
    expect(outcome.falsePositives).toHaveLength(1);
    expect(outcome.missed).toHaveLength(0);
  });
});

describe('summarizeEval', () => {
  function result(overrides: Partial<FixtureEvalResult>): FixtureEvalResult {
    return {
      id: 'fixture',
      kind: 'issue',
      title: 'Title',
      prUrl: 'https://github.com/eval-owner/eval-repo/pull/1',
      status: 'ok',
      review: { summary: 's', findings: [], skipped_files: [] },
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      durationMs: 1000,
      steps: 2,
      toolCalls: [],
      attempts: { exploration: 1, selfCheck: 1 },
      matching: matchFindings([], []),
      ...overrides,
    };
  }

  it('computes recall, precision, clean FPR, tokens, latency and cost', () => {
    const exp = expectedFinding();
    const issueOk = result({
      id: 'issue-ok',
      matching: matchFindings([exp], [finding()]),
    });
    const issueMiss = result({
      id: 'issue-miss',
      matching: matchFindings(
        [expectedFinding({ title: 'Missed' })],
        [finding({ category: 'bug', title: 'Noise' })],
      ),
    });
    const issueError = result({
      id: 'issue-error',
      status: 'error',
      error: { code: 'timeout', message: 'timed out' },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 3000,
      matching: matchFindings([expectedFinding({ title: 'Missed on error' })], []),
    });
    const cleanOk = result({
      id: 'clean-ok',
      kind: 'clean',
      matching: matchFindings([], []),
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      durationMs: 2000,
    });
    const cleanFp = result({
      id: 'clean-fp',
      kind: 'clean',
      matching: matchFindings([], [finding({ title: 'False alarm' })]),
      durationMs: 1000,
    });

    const summary = summarizeEval({
      model: 'test-model',
      results: [issueOk, issueMiss, issueError, cleanOk, cleanFp],
      pricing: { inputPerMillion: 1, outputPerMillion: 2 },
      generatedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(summary.fixtures).toBe(5);
    expect(summary.errors).toBe(1);
    expect(summary.expectedIssues).toBe(3);
    expect(summary.truePositives).toBe(1);
    expect(summary.missedIssues).toBe(2);
    expect(summary.falsePositives).toBe(2);
    expect(summary.recall).toBeCloseTo(1 / 3);
    expect(summary.precision).toBeCloseTo(1 / 3);
    expect(summary.cleanPrsWithFalsePositive).toBe(1);
    expect(summary.cleanFalsePositiveRate).toBeCloseTo(1 / 2);
    expect(summary.falsePositivesOnCleanPrs).toBe(1);
    expect(summary.falsePositivesOnIssuePrs).toBe(1);
    expect(summary.perCategory.find((stat) => stat.category === 'security')).toEqual({
      category: 'security',
      expected: 3,
      found: 1,
    });
    // Failed runs are excluded from token averages: 4 ok runs, 350 in / 70 out.
    expect(summary.usage.reviewsMeasured).toBe(4);
    expect(summary.usage.inputTokens).toBe(350);
    expect(summary.usage.outputTokens).toBe(70);
    expect(summary.usage.totalTokens).toBe(420);
    expect(summary.usage.avgTotalTokens).toBe(105);
    // Latency includes all completed runs: 1000, 1000, 3000, 2000, 1000.
    expect(summary.latency.avgMs).toBe(1600);
    expect(summary.latency.medianMs).toBe(1000);
    expect(summary.latency.maxMs).toBe(3000);
    expect(summary.cost?.estimatedUsd).toBeCloseTo((350 / 1_000_000) * 1 + (70 / 1_000_000) * 2);
  });

  it('omits cost when no pricing is supplied and renders a readable report', () => {
    const summary = summarizeEval({
      model: 'test-model',
      results: [result({ matching: matchFindings([expectedFinding()], [finding()]) })],
    });
    expect(summary.cost).toBeNull();
    const report = formatSummaryReport(summary);
    expect(report).toContain('Recall: 1/1 (100.0%)');
    expect(report).toContain('Clean PR false-positive rate: 0/0 PRs (0.0%)');
    expect(report).toContain('Estimated cost: n/a');
  });
});

describe('evaluateFixture offline', () => {
  it('runs a fixture through the stdio MCP server and scores the review', async () => {
    const fixture = fixtures.find((item) => item.id === 'xss');
    expect(fixture).toBeDefined();
    const prArgs = {
      owner: fixture!.pr.owner,
      repo: fixture!.pr.repo,
      pull_number: fixture!.pr.pullNumber,
    };
    const finalReview: Review = {
      summary: 'Adds rich HTML comment rendering with one stored XSS issue.',
      findings: [
        {
          severity: 'high',
          category: 'security',
          file: 'src/CommentCard.tsx',
          line: 13,
          title: 'Stored XSS via dangerouslySetInnerHTML',
          explanation: 'comment.body is rendered as raw HTML.',
          suggestion: 'Render as text or sanitize.',
          confidence: 'high',
        },
      ],
      skipped_files: [],
    };
    const usage = {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 5, text: 5, reasoning: 0 },
    };
    const toolStep = (id: string, name: string) => ({
      content: [
        {
          type: 'tool-call' as const,
          toolCallId: id,
          toolName: name,
          input: JSON.stringify(prArgs),
        },
      ],
      finishReason: { unified: 'tool-calls' as const, raw: 'tool-calls' },
      usage,
      warnings: [],
    });
    const textStep = (text: string) => ({
      content: [{ type: 'text' as const, text }],
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage,
      warnings: [],
    });
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolStep('c1', 'get_pr_metadata'),
        toolStep('c2', 'list_changed_files'),
        toolStep('c3', 'get_pr_diff'),
        textStep(JSON.stringify(finalReview)),
        textStep(JSON.stringify(finalReview)),
      ],
    });
    const config = parseAgentConfig({
      GITHUB_TOKEN: 'test-token',
      LLM_PROVIDER: 'google',
      LLM_MODEL: 'test-model',
      LLM_API_KEY: 'test-key',
      DRY_RUN: 'true',
      AGENT_MAX_STEPS: '12',
      AGENT_TIMEOUT_MS: '30000',
    });

    const result = await evaluateFixture(fixture!, config, { model });
    expect(result.status).toBe('ok');
    expect(result.matching.truePositives).toHaveLength(1);
    expect(result.matching.falsePositives).toHaveLength(0);
    expect(result.matching.missed).toHaveLength(0);
    // Three tool steps, the draft review and the self-check: 5 model calls x 15 tokens.
    expect(result.usage.totalTokens).toBe(75);
    expect(result.toolCalls).toEqual(['get_pr_metadata', 'list_changed_files', 'get_pr_diff']);

    const summary = summarizeEval({ model: 'test-model', results: [result] });
    expect(summary.recall).toBe(1);
    expect(summary.precision).toBe(1);
  });
});
