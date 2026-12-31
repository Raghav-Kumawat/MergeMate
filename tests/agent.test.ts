import { afterEach, describe, expect, it } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { parseAgentConfig } from '../src/config.js';
import { parsePrUrl } from '../src/agent/pr-url.js';
import {
  AgentError,
  buildEvidenceBundle,
  extractToolOutputText,
  filterReadOnlyTools,
  guardDuplicateToolCalls,
  READ_ONLY_TOOL_NAMES,
  runReview,
} from '../src/agent/run.js';
import { ReviewSchema, type Review } from '../src/agent/schema.js';
import { SAMPLE, writeFixture } from './helpers/server-test-utils.js';

type MockModelOptions = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>;
type GenerateResult = Extract<
  NonNullable<MockModelOptions['doGenerate']>,
  readonly unknown[]
>[number];
type CallOptions = MockLanguageModelV4['doGenerateCalls'][number];

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function testConfig(env: Record<string, string> = {}) {
  return parseAgentConfig({
    GITHUB_TOKEN: 'test-token',
    LLM_PROVIDER: 'google',
    LLM_MODEL: 'test-model',
    LLM_API_KEY: 'test-key',
    AGENT_MAX_STEPS: '6',
    AGENT_TIMEOUT_MS: '30000',
    DRY_RUN: 'true',
    ...env,
  });
}

function usage(input = 100, output = 20) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  };
}

function toolCallResult(id: string, name: string, input: unknown): GenerateResult {
  return {
    content: [{ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: usage(),
    warnings: [],
  };
}

function textResult(text: string, inputTokens = 50, outputTokens = 30): GenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: usage(inputTokens, outputTokens),
    warnings: [],
  };
}

function fixturePr() {
  const fixture = writeFixture();
  cleanups.push(fixture.cleanup);
  return {
    dir: fixture.dir,
    env: { MCP_GITHUB_SOURCE: 'fixture', MCP_FIXTURE_DIR: fixture.dir },
  };
}

const PR = parsePrUrl(
  `https://github.com/${SAMPLE.owner}/${SAMPLE.repo}/pull/${SAMPLE.pullNumber}`,
);
const PR_ARGS = { owner: SAMPLE.owner, repo: SAMPLE.repo, pull_number: SAMPLE.pullNumber };

const DRAFT_REVIEW: Review = {
  summary: 'Adds a user lookup endpoint with a test.',
  findings: [
    {
      severity: 'high',
      category: 'security',
      file: 'src/users.ts',
      line: 5,
      title: 'SQL injection in getUser',
      explanation: 'The id is interpolated directly into the SQL query.',
      suggestion: 'Use a parameterized query.',
      confidence: 'high',
    },
    {
      severity: 'nit',
      category: 'maintainability',
      file: 'src/users.ts',
      line: 4,
      title: 'Unnecessary temporary variable',
      explanation: 'The name variable is just a copy of id.',
      suggestion: null,
      confidence: 'low',
    },
  ],
  skipped_files: ['pnpm-lock.yaml'],
};

const FINAL_REVIEW: Review = {
  summary: 'Adds a user lookup endpoint with a test; one high-severity SQL injection issue.',
  findings: [DRAFT_REVIEW.findings[0]!],
  skipped_files: ['pnpm-lock.yaml'],
};

function reviewJson(review: Review, inputTokens = 50, outputTokens = 30): GenerateResult {
  return textResult(JSON.stringify(review), inputTokens, outputTokens);
}

describe('filterReadOnlyTools', () => {
  it('keeps the read-only tools and drops post_review', () => {
    const fakeTools = {
      ...Object.fromEntries(READ_ONLY_TOOL_NAMES.map((name) => [name, { description: name }])),
      post_review: { description: 'write' },
      another_write_tool: { description: 'write' },
    };
    const filtered = filterReadOnlyTools(fakeTools as never);
    expect(Object.keys(filtered).sort()).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    expect('post_review' in filtered).toBe(false);
  });

  it('throws when a required read tool is missing', () => {
    expect(() =>
      filterReadOnlyTools({ get_pr_metadata: { description: 'only one' } } as never),
    ).toThrow(AgentError);
  });
});

describe('guardDuplicateToolCalls', () => {
  it('executes an identical call once and returns a structured error for repeats', async () => {
    let executions = 0;
    const fakeTools = {
      get_pr_metadata: {
        execute: async (input: unknown) => {
          executions += 1;
          return { structuredContent: { input }, content: [] };
        },
      },
    };
    const guard = guardDuplicateToolCalls(fakeTools as never);
    const execute = guard.tools.get_pr_metadata?.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>;
    const first = await execute({ owner: 'a', repo: 'b', pull_number: 1 }, {});
    expect(guard.duplicated()).toBe(false);
    // Same arguments in a different key order count as a duplicate.
    const second = await execute({ pull_number: 1, repo: 'b', owner: 'a' }, {});
    expect(guard.duplicated()).toBe(true);
    expect(executions).toBe(1);
    expect(first).toMatchObject({ structuredContent: { input: { owner: 'a' } } });
    expect(JSON.stringify(second)).toContain('duplicate_tool_call');
    expect(JSON.stringify(second)).toContain('already called get_pr_metadata');

    // Different arguments are forwarded normally.
    await execute({ owner: 'a', repo: 'b', pull_number: 2 }, {});
    expect(executions).toBe(2);
  });
});

describe('evidence helpers', () => {
  it('extracts text from MCP tool result content blocks', () => {
    expect(
      extractToolOutputText({ type: 'content', value: [{ type: 'text', text: '{"a":1}' }] }),
    ).toBe('{"a":1}');
    expect(extractToolOutputText('plain')).toBe('plain');
    expect(extractToolOutputText({ other: true })).toBe('{"other":true}');
  });

  it('bounds the evidence bundle and marks truncation', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      toolName: `tool_${i}`,
      text: 'x'.repeat(500),
    }));
    const bundle = buildEvidenceBundle(entries, 1_200);
    expect(bundle.length).toBeLessThanOrEqual(1_400);
    expect(bundle).toContain('more tool results omitted');
    expect(buildEvidenceBundle([])).toBe('(no tool results recorded)');
  });
});

describe('ReviewSchema', () => {
  it('accepts a valid review and rejects invalid severities or extra fields', () => {
    expect(ReviewSchema.parse(FINAL_REVIEW)).toEqual(FINAL_REVIEW);
    expect(
      ReviewSchema.safeParse({
        ...FINAL_REVIEW,
        findings: [{ ...FINAL_REVIEW.findings[0], severity: 'blocker' }],
      }).success,
    ).toBe(false);
    expect(ReviewSchema.safeParse({ ...FINAL_REVIEW, extra: true }).success).toBe(false);
  });
});

describe('runReview over stdio MCP', () => {
  it('runs exploration with read-only tools then a tool-free self-check pass', async () => {
    const { env } = fixturePr();
    const steps: GenerateResult[] = [
      toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
      toolCallResult('call_2', 'get_pr_diff', PR_ARGS),
      reviewJson(DRAFT_REVIEW, 100, 40),
      reviewJson(FINAL_REVIEW, 80, 25),
    ];
    const model = new MockLanguageModelV4({ doGenerate: steps });
    const seenCalls: string[] = [];

    const result = await runReview({
      config: testConfig(),
      pr: PR,
      model,
      serverEnv: env,
      onToolCall: (call) => seenCalls.push(call.name),
    });

    expect(model.doGenerateCalls).toHaveLength(4);

    // The model only ever saw the five read tools, during exploration.
    const explorationCall = model.doGenerateCalls[0] as CallOptions;
    const offeredTools = (explorationCall.tools ?? []).map((tool) => tool.name).sort();
    expect(offeredTools).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    expect(offeredTools).not.toContain('post_review');

    // Tool results from the MCP server were fed back to the model.
    const secondPrompt = JSON.stringify(model.doGenerateCalls[1]?.prompt ?? '');
    expect(secondPrompt).toContain('Add user lookup endpoint');
    const thirdPrompt = JSON.stringify(model.doGenerateCalls[2]?.prompt ?? '');
    expect(thirdPrompt).toContain('src/users.ts');

    // Self-check pass has no tools and re-reads the draft plus evidence as untrusted data.
    const selfCheckCall = model.doGenerateCalls[3] as CallOptions;
    expect(selfCheckCall.tools ?? []).toHaveLength(0);
    const selfCheckPrompt = JSON.stringify(selfCheckCall.prompt);
    expect(selfCheckPrompt).toContain('<untrusted_draft_review>');
    expect(selfCheckPrompt).toContain('<untrusted_evidence>');
    expect(selfCheckPrompt).toContain('SQL injection in getUser');
    expect(selfCheckPrompt).toContain('SELECT * FROM users');
    expect(JSON.stringify(selfCheckCall.prompt)).toContain('self-check');

    // The self-check result is the final review.
    expect(result.review).toEqual(FINAL_REVIEW);
    expect(result.review.findings).toHaveLength(1);
    expect(result.steps).toBe(3);
    expect(result.explorationAttempts).toBe(1);
    expect(result.selfCheckAttempts).toBe(1);
    expect(result.toolCalls.map((call) => call.name)).toEqual(['get_pr_metadata', 'get_pr_diff']);
    expect(seenCalls).toEqual(['get_pr_metadata', 'get_pr_diff']);
    // 100+100+100 exploration + 80 self-check in; 20+20+40 + 25 out.
    expect(result.usage).toEqual({ inputTokens: 380, outputTokens: 105, totalTokens: 485 });
    expect(result.serverInstructions).toMatch(/untrusted data/i);
  });

  it('retries malformed exploration and self-check output once each, then succeeds', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        textResult('I refuse to answer in JSON.'),
        reviewJson(DRAFT_REVIEW),
        textResult('{"summary": 42, "findings": "nope"}'),
        reviewJson(FINAL_REVIEW),
      ],
    });

    const result = await runReview({
      config: testConfig(),
      pr: PR,
      model,
      serverEnv: env,
    });

    expect(model.doGenerateCalls).toHaveLength(4);
    expect(result.explorationAttempts).toBe(2);
    expect(result.selfCheckAttempts).toBe(2);
    expect(result.review).toEqual(FINAL_REVIEW);

    const retryExplorationPrompt = JSON.stringify(model.doGenerateCalls[1]?.prompt ?? '');
    expect(retryExplorationPrompt).toContain('previous answer could not be used');
    expect(retryExplorationPrompt).toContain('<untrusted_previous_output>');
    const retrySelfCheckPrompt = JSON.stringify(model.doGenerateCalls[3]?.prompt ?? '');
    expect(retrySelfCheckPrompt).toContain('previous answer could not be used');
  });

  it('fails cleanly with invalid_output when exploration output stays malformed after the retry', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [textResult('not json'), textResult('still not json'), reviewJson(FINAL_REVIEW)],
    });
    let caught: unknown;
    try {
      await runReview({ config: testConfig(), pr: PR, model, serverEnv: env });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('invalid_output');
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it('fails cleanly with invalid_output when the self-check stays malformed after the retry', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        reviewJson(DRAFT_REVIEW),
        textResult('{"summary": 1}'),
        textResult('{"still": "wrong"}'),
      ],
    });
    let caught: unknown;
    try {
      await runReview({ config: testConfig(), pr: PR, model, serverEnv: env });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('invalid_output');
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it('blocks a duplicate tool call and forces the model to finish instead of looping', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
        toolCallResult('call_2', 'get_pr_metadata', PR_ARGS),
        reviewJson(DRAFT_REVIEW),
        reviewJson(FINAL_REVIEW),
      ],
    });
    const result = await runReview({
      config: testConfig(),
      pr: PR,
      model,
      serverEnv: env,
    });
    expect(result.review).toEqual(FINAL_REVIEW);
    expect(model.doGenerateCalls).toHaveLength(4);
    // The duplicate result fed back to the model is a structured error.
    const thirdPrompt = JSON.stringify(model.doGenerateCalls[2]?.prompt ?? '');
    expect(thirdPrompt).toContain('duplicate_tool_call');
    expect(thirdPrompt).toContain('already called get_pr_metadata');
    // Tools are disabled for the step after the duplicate was detected.
    const thirdCall = model.doGenerateCalls[2] as CallOptions;
    expect(JSON.stringify(thirdCall.toolChoice ?? null)).toContain('none');
  });

  it('stops with max_steps when the tool loop exhausts AGENT_MAX_STEPS', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
        toolCallResult('call_2', 'list_changed_files', PR_ARGS),
        reviewJson(DRAFT_REVIEW),
        reviewJson(FINAL_REVIEW),
      ],
    });
    let caught: unknown;
    try {
      await runReview({
        config: testConfig({ AGENT_MAX_STEPS: '2' }),
        pr: PR,
        model,
        serverEnv: env,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('max_steps');
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it('shares the tool step budget with exploration retries', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
        textResult('oops not json'),
        toolCallResult('call_3', 'get_pr_diff', PR_ARGS),
        reviewJson(DRAFT_REVIEW),
        reviewJson(FINAL_REVIEW),
      ],
    });
    let caught: unknown;
    try {
      await runReview({
        config: testConfig({ AGENT_MAX_STEPS: '3' }),
        pr: PR,
        model,
        serverEnv: env,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('max_steps');
    // 3 total exploration calls: tool, bad final, tool (retry budget exhausted).
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it('passes maxOutputTokens to every model call', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [reviewJson(DRAFT_REVIEW), reviewJson(FINAL_REVIEW)],
    });
    await runReview({
      config: testConfig({ AGENT_MAX_OUTPUT_TOKENS: '1234' }),
      pr: PR,
      model,
      serverEnv: env,
    });
    for (const call of model.doGenerateCalls as CallOptions[]) {
      expect(call.maxOutputTokens).toBe(1234);
    }
  });

  it('aborts with a timeout error when AGENT_TIMEOUT_MS elapses', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: ({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(new Error('aborted by test')));
        }),
    });
    let caught: unknown;
    try {
      await runReview({
        config: testConfig({ AGENT_TIMEOUT_MS: '120' }),
        pr: PR,
        model,
        serverEnv: env,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('timeout');
  });

  it('returns an mcp_unavailable error when the server cannot start', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [reviewJson(FINAL_REVIEW)] });
    let caught: unknown;
    try {
      await runReview({
        config: testConfig(),
        pr: PR,
        model,
        serverEnv: { MCP_GITHUB_SOURCE: 'fixture', MCP_FIXTURE_DIR: '' },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('mcp_unavailable');
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});
