import { describe, expect, it } from 'vitest';
import { parsePrUrl, PrUrlError } from '../src/agent/pr-url.js';

describe('parsePrUrl', () => {
  it('parses a standard GitHub pull request URL', () => {
    expect(parsePrUrl('https://github.com/acme/widgets/pull/42')).toEqual({
      owner: 'acme',
      repo: 'widgets',
      pullNumber: 42,
      url: 'https://github.com/acme/widgets/pull/42',
    });
  });

  it('accepts the common URL variants', () => {
    const expected = {
      owner: 'Raghav-Kumawat',
      repo: 'Desi-Kisan-Kart',
      pullNumber: 12,
      url: 'https://github.com/Raghav-Kumawat/Desi-Kisan-Kart/pull/12',
    };
    expect(parsePrUrl('http://www.github.com/Raghav-Kumawat/Desi-Kisan-Kart/pull/12')).toEqual(
      expected,
    );
    expect(parsePrUrl('https://github.com/Raghav-Kumawat/Desi-Kisan-Kart/pull/12/files')).toEqual(
      expected,
    );
    expect(
      parsePrUrl('https://github.com/Raghav-Kumawat/Desi-Kisan-Kart/pull/12?w=1#discussion_r1'),
    ).toEqual(expected);
    expect(parsePrUrl('  github.com/Raghav-Kumawat/Desi-Kisan-Kart/pull/12/  ')).toEqual(expected);
  });

  it('rejects URLs that are not GitHub pull request URLs', () => {
    const bad = [
      '',
      'not a url',
      'https://gitlab.com/acme/widgets/pull/1',
      'https://github.com/acme/widgets/pull',
      'https://github.com/acme/widgets/pull/abc',
      'https://github.com/acme/widgets/pull/0',
      'https://github.com/acme/widgets/pull/-3',
      'https://github.com/acme/widgets/issues/42',
      'https://github.com/acme/widgets',
      'https://github.com/acme/../pull/42',
      'https://github.com/acme/..%2Fother/pull/42',
      'https://github.com/acme/widgets/pull/42/../../other/pull/1',
      'ftp://github.com/acme/widgets/pull/42',
    ];
    for (const input of bad) {
      expect(() => parsePrUrl(input), input).toThrow(PrUrlError);
    }
  });
});
