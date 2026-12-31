import type { CiCheck } from './types.js';

export type CiOverallState = 'success' | 'failure' | 'pending' | 'none';

const FAILING_CHECK_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
  'error',
]);

/** Collapses individual checks/statuses into a single overall CI state. */
export function summarizeCiState(checks: CiCheck[]): CiOverallState {
  if (checks.length === 0) return 'none';
  if (
    checks.some(
      (check) => check.conclusion !== null && FAILING_CHECK_CONCLUSIONS.has(check.conclusion),
    )
  ) {
    return 'failure';
  }
  if (checks.some((check) => check.status !== 'completed' || check.conclusion === null)) {
    return 'pending';
  }
  return 'success';
}
