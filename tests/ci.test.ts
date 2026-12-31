import { describe, expect, it } from 'vitest';
import { summarizeCiState } from '../src/mcp-server/ci.js';
import type { CiCheck } from '../src/mcp-server/types.js';

function check(overrides: Partial<CiCheck> = {}): CiCheck {
  return {
    name: 'ci/test',
    source: 'check_run',
    status: 'completed',
    conclusion: 'success',
    url: null,
    ...overrides,
  };
}

describe('summarizeCiState', () => {
  it('returns none when there are no checks', () => {
    expect(summarizeCiState([])).toBe('none');
  });

  it('returns success when every check succeeded (including neutral/skipped)', () => {
    expect(
      summarizeCiState([
        check(),
        check({ name: 'optional', conclusion: 'neutral' }),
        check({ name: 'skipped', conclusion: 'skipped' }),
      ]),
    ).toBe('success');
  });

  it('returns failure when any check failed, was cancelled or timed out', () => {
    expect(summarizeCiState([check(), check({ name: 'tests', conclusion: 'failure' })])).toBe(
      'failure',
    );
    expect(summarizeCiState([check({ conclusion: 'timed_out' })])).toBe('failure');
    expect(summarizeCiState([check({ conclusion: 'cancelled' })])).toBe('failure');
    expect(
      summarizeCiState([
        check({ source: 'commit_status', status: 'completed', conclusion: 'error' }),
      ]),
    ).toBe('failure');
  });

  it('returns pending when nothing failed but something is still running', () => {
    expect(
      summarizeCiState([
        check(),
        check({ name: 'ci/lint', status: 'in_progress', conclusion: null }),
      ]),
    ).toBe('pending');
    expect(
      summarizeCiState([check({ source: 'commit_status', status: 'pending', conclusion: null })]),
    ).toBe('pending');
    expect(summarizeCiState([check({ status: 'completed', conclusion: null })])).toBe('pending');
  });

  it('prefers failure over pending', () => {
    expect(
      summarizeCiState([
        check({ status: 'queued', conclusion: null }),
        check({ conclusion: 'failure' }),
      ]),
    ).toBe('failure');
  });
});
