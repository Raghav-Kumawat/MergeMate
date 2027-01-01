import { describe, expect, it } from 'vitest';
import { GitHubError } from '../src/mcp-server/errors.js';
import { mapOctokitError } from '../src/mcp-server/octokit-client.js';

function httpError(
  status: number,
  message = 'Request failed',
  headers: Record<string, unknown> = {},
): unknown {
  return { status, message, response: { headers } };
}

describe('mapOctokitError', () => {
  it('passes through an existing GitHubError', () => {
    const original = new GitHubError('not_found', 'gone', 'check it');
    expect(mapOctokitError(original, 'test')).toBe(original);
  });

  it('maps 401 to unauthorized with a token hint', () => {
    const error = mapOctokitError(httpError(401, 'Bad credentials'), 'fetch PR');
    expect(error.code).toBe('unauthorized');
    expect(error.status).toBe(401);
    expect(error.hint).toMatch(/GITHUB_TOKEN/);
    expect(error.message).toContain('fetch PR');
  });

  it('maps 404 to not_found and uses a custom hint when provided', () => {
    const defaultMapped = mapOctokitError(httpError(404, 'Not Found'), 'fetch PR');
    expect(defaultMapped.code).toBe('not_found');
    expect(defaultMapped.hint).toMatch(/pull number/i);

    const custom = mapOctokitError(httpError(404, 'Not Found'), 'read file', {
      not_found: 'Use list_changed_files.',
    });
    expect(custom.code).toBe('not_found');
    expect(custom.hint).toBe('Use list_changed_files.');
  });

  it('maps 403 with exhausted rate limit to rate_limited and reports reset time', () => {
    const resetEpoch = Math.floor(Date.now() / 1000) + 120;
    const error = mapOctokitError(
      httpError(403, 'API rate limit exceeded', {
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(resetEpoch),
      }),
      'fetch PR',
    );
    expect(error.code).toBe('rate_limited');
    expect(error.hint).toContain(new Date(resetEpoch * 1000).toISOString());
    expect(error.hint).toMatch(/resets at/i);
  });

  it('maps 403/429 with Retry-After to rate_limited with seconds', () => {
    const from403 = mapOctokitError(
      httpError(403, 'secondary rate limit', { 'retry-after': '30' }),
      'list files',
    );
    expect(from403.code).toBe('rate_limited');
    expect(from403.hint).toContain('Retry after 30 seconds');

    const from429 = mapOctokitError(httpError(429, 'Too Many Requests'), 'list files');
    expect(from429.code).toBe('rate_limited');
  });

  it('maps a plain 403 to forbidden with the default or custom hint', () => {
    const plain = mapOctokitError(httpError(403, 'Resource not accessible', {}), 'list checks');
    expect(plain.code).toBe('forbidden');
    expect(plain.hint).toMatch(/Actions: read/);
    expect(plain.hint).toMatch(/Commit statuses: read/);

    const custom = mapOctokitError(httpError(403, 'Resource not accessible'), 'post review', {
      forbidden: 'Needs Pull requests: write.',
    });
    expect(custom.code).toBe('forbidden');
    expect(custom.hint).toBe('Needs Pull requests: write.');
  });

  it('maps the contents-API blob-too-large 403 to payload_too_large', () => {
    const error = mapOctokitError(
      httpError(403, 'This API returns blobs up to 1 MB in size. The requested blob is too large.'),
      'fetch file',
    );
    expect(error.code).toBe('payload_too_large');
    expect(error.hint).toMatch(/get_pr_diff/);
  });

  it('maps 406 (diff unavailable) to payload_too_large', () => {
    const error = mapOctokitError(httpError(406, 'Not Acceptable'), 'fetch the PR diff');
    expect(error.code).toBe('payload_too_large');
    expect(error.hint).toMatch(/get_pr_diff with the file parameter/);
  });

  it('maps 422 to unprocessable with a custom hint', () => {
    const error = mapOctokitError(httpError(422, 'Validation Failed'), 'post review', {
      unprocessable: 'Line not in diff.',
    });
    expect(error.code).toBe('unprocessable');
    expect(error.hint).toBe('Line not in diff.');
    expect(error.message).toContain('HTTP 422');
  });

  it('maps 5xx to github_unavailable', () => {
    const error = mapOctokitError(httpError(502, 'Bad Gateway'), 'fetch PR');
    expect(error.code).toBe('github_unavailable');
    expect(error.status).toBe(502);
  });

  it('maps non-HTTP/network errors to github_unavailable', () => {
    const error = mapOctokitError(new Error('getaddrinfo ENOTFOUND api.github.com'), 'fetch PR');
    expect(error.code).toBe('github_unavailable');
    expect(error.hint).toMatch(/network/i);
    expect(error.message).toContain('ENOTFOUND');
  });
});
