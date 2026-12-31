import { describe, expect, it } from 'vitest';
import { findProductBySku } from '../src/products.js';

describe('findProductBySku', () => {
  it('returns undefined for blank SKUs', async () => {
    await expect(findProductBySku('   ')).resolves.toBeUndefined();
  });
});
