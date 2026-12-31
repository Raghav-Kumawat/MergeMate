import { afterEach, describe, expect, it } from 'vitest';
import { MockLanguageModelV4 } from 'ai/test';
import { parseAgentConfig } from '../src/config.js';
import { parsePrUrl } from '../src/agent/pr-url.js';
import {
  AgentError,
  filterReadOnlyTools,
  READ_ONLY_TOOL_NAMES,
  runReview,
} from '../src/agent/run.js';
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

function textResult(text: string): GenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: usage(50, 30),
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

describe('runReview over stdio MCP', () => {
  it('exposes only read tools, executes MCP tool calls, and returns the final text', async () => {
    const { env } = fixturePr();
    const steps = [
      toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
      toolCallResult('call_2', 'get_pr_diff', PR_ARGS),
      textResult('## Summary\nLooks fine.\n\n## Findings\nNo significant issues found.'),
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

    // The model only ever saw the five read tools.
    const firstCallOptions = model.doGenerateCalls[0] as CallOptions;
    const offeredTools = (firstCallOptions.tools ?? []).map((tool) => tool.name).sort();
    expect(offeredTools).toEqual([...READ_ONLY_TOOL_NAMES].sort());
    expect(offeredTools).not.toContain('post_review');

    // The MCP server actually served the tool results back to the model.
    const secondPrompt = JSON.stringify(model.doGenerateCalls[1]?.prompt ?? '');
    expect(secondPrompt).toContain('Add user lookup endpoint');
    const thirdPrompt = JSON.stringify(model.doGenerateCalls[2]?.prompt ?? '');
    expect(thirdPrompt).toContain('src/users.ts');

    expect(result.text).toContain('No significant issues found.');
    expect(result.steps).toBe(3);
    expect(result.toolCalls.map((call) => call.name)).toEqual(['get_pr_metadata', 'get_pr_diff']);
    expect(seenCalls).toEqual(['get_pr_metadata', 'get_pr_diff']);
    expect(result.usage).toEqual({ inputTokens: 250, outputTokens: 70, totalTokens: 320 });
    expect(result.finishReason).toBe('stop');
    expect(result.serverInstructions).toMatch(/untrusted data/i);
  });

  it('surfaces MCP tool errors to the model as structured error payloads', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallResult('call_1', 'get_pr_metadata', { ...PR_ARGS, pull_number: 999 }),
        textResult('The pull request could not be found.'),
      ],
    });
    const result = await runReview({
      config: testConfig(),
      pr: PR,
      model,
      serverEnv: env,
    });
    expect(result.text).toContain('could not be found');
    const secondPrompt = JSON.stringify(model.doGenerateCalls[1]?.prompt ?? '');
    expect(secondPrompt).toContain('not_found');
  });

  it('caps the number of steps with AGENT_MAX_STEPS', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallResult('call_1', 'get_pr_metadata', PR_ARGS),
        toolCallResult('call_2', 'list_changed_files', PR_ARGS),
        toolCallResult('call_3', 'get_pr_diff', PR_ARGS),
        textResult('This step should never be reached.'),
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
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(caught).toBeInstanceOf(AgentError);
    expect((caught as AgentError).code).toBe('no_output');
  });

  it('passes maxOutputTokens to the model', async () => {
    const { env } = fixturePr();
    const model = new MockLanguageModelV4({ doGenerate: [textResult('ok')] });
    await runReview({
      config: testConfig({ AGENT_MAX_OUTPUT_TOKENS: '1234' }),
      pr: PR,
      model,
      serverEnv: env,
    });
    const call = model.doGenerateCalls[0] as CallOptions;
    expect(call.maxOutputTokens).toBe(1234);
  });

  it('returns an mcp_unavailable error when the server cannot start', async () => {
    const model = new MockLanguageModelV4({ doGenerate: [textResult('never reached')] });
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
