import { describe, expect, it } from 'vitest';
import { formatPrice } from '../src/format.js';

describe('formatPrice', () => {
  it('formats cents as dollars', () => {
    expect(formatPrice(1234)).toBe('$12.34');
  });
});
