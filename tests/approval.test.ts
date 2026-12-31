import { describe, expect, it } from 'vitest';
import { approvalTokensMatch } from '../src/mcp-server/approval.js';

describe('approvalTokensMatch', () => {
  it('accepts identical non-empty tokens', () => {
    expect(approvalTokensMatch('0123456789abcdef', '0123456789abcdef')).toBe(true);
  });

  it('rejects different tokens, prefixes and different lengths', () => {
    expect(approvalTokensMatch('0123456789abcdef', '0123456789abcdeX')).toBe(false);
    expect(approvalTokensMatch('0123456789abcdef', '0123456789abcde')).toBe(false);
    expect(approvalTokensMatch('x', 'y')).toBe(false);
  });

  it('rejects empty or missing tokens', () => {
    expect(approvalTokensMatch('', '')).toBe(false);
    expect(approvalTokensMatch(undefined, 'expected-token')).toBe(false);
    expect(approvalTokensMatch('provided-token', undefined)).toBe(false);
    expect(approvalTokensMatch('same', '')).toBe(false);
  });
});
