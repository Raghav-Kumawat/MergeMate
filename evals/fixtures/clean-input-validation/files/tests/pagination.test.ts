import { describe, expect, it } from 'vitest';
import { parsePagination } from '../src/pagination.js';

describe('parsePagination', () => {
  it('applies defaults', () => {
    expect(parsePagination({})).toEqual({ page: 1, pageSize: 20 });
  });

  it('rejects a page size above 100', () => {
    expect(() => parsePagination({ pageSize: '500' })).toThrow();
  });
});
