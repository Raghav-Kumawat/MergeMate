import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const tsxCli = fileURLToPath(import.meta.resolve('tsx/cli'));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const PR_URL = 'https://github.com/acme/widgets/pull/1';

function runCli(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [tsxCli, cli, ...args], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_TOKEN: 'test-token',
      LLM_PROVIDER: 'google',
      LLM_MODEL: 'test-model',
      LLM_API_KEY: 'test-key',
      // stdin is a pipe in tests, so the CLI never sees a TTY.
      ...env,
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

describe('cli posting preflight', () => {
  it('refuses --post when DRY_RUN is not false before running the review', () => {
    const result = runCli([PR_URL, '--post'], { DRY_RUN: 'true' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Posting blocked: DRY_RUN is not set to "false"');
    expect(result.stderr).not.toContain('Reviewing');
    expect(result.stdout).toBe('');
  }, 30_000);

  it('refuses --post without an interactive TTY before running the review', () => {
    const result = runCli([PR_URL, '--post'], { DRY_RUN: 'false' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('interactive terminal (TTY)');
    expect(result.stderr).not.toContain('Reviewing');
    expect(result.stdout).toBe('');
  }, 30_000);

  it('refuses --post with an empty DRY_RUN value (defaults to read-only)', () => {
    const result = runCli([PR_URL, '--post'], { DRY_RUN: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Posting blocked: DRY_RUN');
  }, 30_000);

  it('rejects --event without --post and invalid URLs with exit code 2', () => {
    const eventOnly = runCli([PR_URL, '--event', 'APPROVE']);
    expect(eventOnly.status).toBe(2);
    expect(eventOnly.stderr).toContain('--event can only be used together with --post');

    const badEvent = runCli([PR_URL, '--post', '--event', 'MERGE']);
    expect(badEvent.status).toBe(2);
    expect(badEvent.stderr).toContain('Invalid --event');

    const badUrl = runCli(['https://example.com/not-a-pr']);
    expect(badUrl.status).toBe(2);
    expect(badUrl.stderr).toContain('Error:');
  }, 45_000);

  it('prints usage with --help and exits 0', () => {
    const result = runCli(['--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: pnpm review <pr-url>');
    expect(result.stdout).toContain('--post');
  }, 30_000);
});
