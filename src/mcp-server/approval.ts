import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison of an approval token supplied to post_review with the
 * token the CLI placed in the server environment. Hashing first makes the
 * comparison independent of the provided token's length.
 */
export function approvalTokensMatch(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}
