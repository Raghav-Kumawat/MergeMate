export interface ParsedPrUrl {
  owner: string;
  repo: string;
  pullNumber: number;
  url: string;
}

export class PrUrlError extends Error {
  constructor(input: string) {
    super(
      `Invalid pull request URL: "${input}". Expected a GitHub PR URL like https://github.com/owner/repo/pull/123`,
    );
    this.name = 'PrUrlError';
  }
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

function isValidName(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value.length > 0 &&
    value.length <= 100 &&
    NAME_PATTERN.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

/**
 * Parses a GitHub pull request URL (or the shorter github.com/owner/repo/pull/N
 * form). Extra path segments such as /files or /commits and query strings are
 * ignored.
 */
export function parsePrUrl(raw: string): ParsedPrUrl {
  const trimmed = raw.trim();
  if (trimmed === '') throw new PrUrlError(raw);

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new PrUrlError(raw);
  }

  const host = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    (host !== 'github.com' && host !== 'www.github.com')
  ) {
    throw new PrUrlError(raw);
  }

  let segments: string[];
  try {
    segments = parsed.pathname
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    throw new PrUrlError(raw);
  }

  if (segments.length < 4 || segments[2]?.toLowerCase() !== 'pull') {
    throw new PrUrlError(raw);
  }

  const [owner, repo, , numberSegment] = segments;
  if (!isValidName(owner) || !isValidName(repo)) throw new PrUrlError(raw);

  if (numberSegment === undefined || !/^[1-9]\d*$/.test(numberSegment)) {
    throw new PrUrlError(raw);
  }
  const pullNumber = Number(numberSegment);
  if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new PrUrlError(raw);

  return {
    owner,
    repo,
    pullNumber,
    url: `https://github.com/${owner}/${repo}/pull/${pullNumber}`,
  };
}
