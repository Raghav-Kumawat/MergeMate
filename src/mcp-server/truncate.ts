export interface TruncateOptions {
  maxLines?: number;
  maxChars?: number;
}

export interface TruncateResult {
  text: string;
  isTruncated: boolean;
  totalLines: number;
  returnedLines: number;
  totalChars: number;
  omittedLines: number;
}

export const DEFAULT_MAX_DIFF_LINES = 600;
export const DEFAULT_MAX_DIFF_CHARS = 40_000;
export const DEFAULT_MAX_FILE_LINES = 1_000;
export const DEFAULT_MAX_FILE_CHARS = 50_000;
export const DEFAULT_MAX_PR_BODY_CHARS = 4_000;

/**
 * Truncates multi-line text to at most `maxLines` lines and `maxChars` characters.
 * When truncated, the last line is an explicit marker: "[... truncated, N more lines ...]".
 */
export function truncateText(text: string, options: TruncateOptions = {}): TruncateResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_DIFF_LINES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_DIFF_CHARS;

  const totalChars = text.length;
  const lines = text.split('\n');
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalChars <= maxChars) {
    return {
      text,
      isTruncated: false,
      totalLines,
      returnedLines: totalLines,
      totalChars,
      omittedLines: 0,
    };
  }

  const collected: string[] = [];
  let currentChars = 0;

  for (const line of lines) {
    const lineLengthWithNewline = line.length + 1;
    if (collected.length >= maxLines || currentChars + lineLengthWithNewline > maxChars) {
      break;
    }
    collected.push(line);
    currentChars += lineLengthWithNewline;
  }

  const omittedLines = totalLines - collected.length;
  collected.push(`[... truncated, ${omittedLines} more lines ...]`);

  return {
    text: collected.join('\n'),
    isTruncated: true,
    totalLines,
    returnedLines: totalLines - omittedLines,
    totalChars,
    omittedLines,
  };
}

export interface CharTruncateResult {
  text: string;
  isTruncated: boolean;
  totalChars: number;
  omittedChars: number;
}

/** Truncates single-block text (e.g. a PR description) with an explicit character-count marker. */
export function truncateChars(text: string, maxChars: number): CharTruncateResult {
  if (text.length <= maxChars) {
    return { text, isTruncated: false, totalChars: text.length, omittedChars: 0 };
  }
  const omittedChars = text.length - maxChars;
  return {
    text: `${text.slice(0, maxChars)}\n[... truncated, ${omittedChars} more characters ...]`,
    isTruncated: true,
    totalChars: text.length,
    omittedChars,
  };
}
