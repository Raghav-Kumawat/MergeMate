import { describe, expect, it } from 'vitest';
import { parseAgentConfig, parseMcpServerConfig } from '../src/config.js';

describe('parseAgentConfig', () => {
  const validEnv: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: 'ghp_test_token',
    LLM_PROVIDER: 'google',
    LLM_MODEL: 'gemini-2.5-flash',
    LLM_API_KEY: 'AIzaTestKey',
  };

  it('parses valid environment with safe defaults', () => {
    const config = parseAgentConfig(validEnv);
    expect(config.githubToken).toBe('ghp_test_token');
    expect(config.llmProvider).toBe('google');
    expect(config.llmModel).toBe('gemini-2.5-flash');
    expect(config.llmApiKey).toBe('AIzaTestKey');
    expect(config.dryRun).toBe(true);
    expect(config.maxSteps).toBe(12);
    expect(config.maxOutputTokens).toBe(4000);
    expect(config.timeoutMs).toBe(120_000);
  });

  it('supports mixed-case LLM_Model fallback', () => {
    const config = parseAgentConfig({
      GITHUB_TOKEN: 'ghp_test_token',
      LLM_PROVIDER: 'google',
      LLM_Model: 'gemini-2.5-flash',
      LLM_API_KEY: 'AIzaTestKey',
    });
    expect(config.llmModel).toBe('gemini-2.5-flash');
  });

  it('sets dryRun to false only when DRY_RUN is literally "false"', () => {
    expect(parseAgentConfig({ ...validEnv, DRY_RUN: 'false' }).dryRun).toBe(false);
    expect(parseAgentConfig({ ...validEnv, DRY_RUN: 'true' }).dryRun).toBe(true);
    expect(() => parseAgentConfig({ ...validEnv, DRY_RUN: 'FALSE' })).toThrow();
  });

  it('rejects missing required fields without leaking secret values', () => {
    expect(() =>
      parseAgentConfig({
        GITHUB_TOKEN: '',
        LLM_PROVIDER: 'google',
        LLM_MODEL: 'gemini-2.5-flash',
        LLM_API_KEY: 'super-secret-value-should-not-appear',
      }),
    ).toThrow(/githubToken/);

    try {
      parseAgentConfig({
        GITHUB_TOKEN: '',
        LLM_PROVIDER: 'google',
        LLM_MODEL: 'gemini-2.5-flash',
        LLM_API_KEY: 'super-secret-value-should-not-appear',
      });
    } catch (err) {
      expect(String(err)).not.toContain('super-secret-value-should-not-appear');
    }
  });

  it('rejects invalid numeric limits', () => {
    expect(() => parseAgentConfig({ ...validEnv, AGENT_MAX_STEPS: '0' })).toThrow();
    expect(() => parseAgentConfig({ ...validEnv, AGENT_TIMEOUT_MS: '-10' })).toThrow();
  });
});

describe('parseMcpServerConfig', () => {
  it('defaults to octokit source and dryRun=true', () => {
    const config = parseMcpServerConfig({ GITHUB_TOKEN: 'ghp_test' });
    expect(config.githubSource).toBe('octokit');
    expect(config.dryRun).toBe(true);
  });

  it('requires GITHUB_TOKEN for octokit source', () => {
    expect(() => parseMcpServerConfig({})).toThrow(/GITHUB_TOKEN/);
  });

  it('allows fixture source without GITHUB_TOKEN when MCP_FIXTURE_DIR is set', () => {
    const config = parseMcpServerConfig({
      MCP_GITHUB_SOURCE: 'fixture',
      MCP_FIXTURE_DIR: './evals/fixtures/sample',
    });
    expect(config.githubSource).toBe('fixture');
    expect(config.fixtureDir).toBe('./evals/fixtures/sample');
  });
});
