import { describe, expect, it } from 'vitest';
import { formatCurrency } from '../src/format.js';

describe('formatCurrency', () => {
  it('formats cents as dollars', () => {
    expect(formatCurrency(1234)).toBe('$12.34');
  });
});
