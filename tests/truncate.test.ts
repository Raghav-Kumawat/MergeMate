import { describe, expect, it } from 'vitest';
import { truncateChars, truncateText } from '../src/mcp-server/truncate.js';

describe('truncateText', () => {
  it('returns text untouched when within both limits', () => {
    const result = truncateText('a\nb\nc', { maxLines: 10, maxChars: 100 });
    expect(result.text).toBe('a\nb\nc');
    expect(result.isTruncated).toBe(false);
    expect(result.totalLines).toBe(3);
    expect(result.returnedLines).toBe(3);
    expect(result.omittedLines).toBe(0);
  });

  it('truncates by line count and appends an explicit marker', () => {
    const result = truncateText('l1\nl2\nl3\nl4\nl5', { maxLines: 2, maxChars: 1000 });
    expect(result.isTruncated).toBe(true);
    expect(result.text).toBe('l1\nl2\n[... truncated, 3 more lines ...]');
    expect(result.totalLines).toBe(5);
    expect(result.returnedLines).toBe(2);
    expect(result.omittedLines).toBe(3);
  });

  it('truncates by character count even when lines are under the line limit', () => {
    const text = ['aaaa', 'bbbb', 'cccc', 'dddd'].join('\n');
    const result = truncateText(text, { maxLines: 100, maxChars: 11 });
    // "aaaa\nbbbb\n" is 10 chars; adding "cccc\n" would exceed 11.
    expect(result.isTruncated).toBe(true);
    expect(result.returnedLines).toBe(2);
    expect(result.omittedLines).toBe(2);
    expect(result.text).toBe('aaaa\nbbbb\n[... truncated, 2 more lines ...]');
  });

  it('truncates everything when the first line exceeds maxChars', () => {
    const result = truncateText('x'.repeat(50), { maxLines: 10, maxChars: 10 });
    expect(result.isTruncated).toBe(true);
    expect(result.returnedLines).toBe(0);
    expect(result.omittedLines).toBe(1);
    expect(result.text).toBe('[... truncated, 1 more lines ...]');
  });

  it('is exact at the boundary (no truncation when both limits are met exactly)', () => {
    const text = 'aa\nbb';
    const result = truncateText(text, { maxLines: 2, maxChars: 5 });
    expect(result.isTruncated).toBe(false);
    expect(result.text).toBe(text);
  });
});

describe('truncateChars', () => {
  it('returns short text unchanged', () => {
    expect(truncateChars('hello', 10)).toEqual({
      text: 'hello',
      isTruncated: false,
      totalChars: 5,
      omittedChars: 0,
    });
  });

  it('cuts long text and appends a character marker', () => {
    const result = truncateChars('abcdefghij', 4);
    expect(result.isTruncated).toBe(true);
    expect(result.omittedChars).toBe(6);
    expect(result.totalChars).toBe(10);
    expect(result.text).toBe('abcd\n[... truncated, 6 more characters ...]');
  });
});
