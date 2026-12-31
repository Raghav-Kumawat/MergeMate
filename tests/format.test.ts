import { describe, expect, it } from 'vitest';
import { formatReview } from '../src/agent/format.js';
import { ReviewSchema, type Review } from '../src/agent/schema.js';

const review: Review = ReviewSchema.parse({
  summary: 'Adds a lookup endpoint.',
  findings: [
    {
      severity: 'high',
      category: 'security',
      file: 'src/users.ts',
      line: 5,
      title: 'SQL injection',
      explanation: 'User input is concatenated into the query.\nSecond line of explanation.',
      suggestion: 'Use a parameterized query.',
      confidence: 'high',
    },
    {
      severity: 'medium',
      category: 'test',
      file: 'src/users.ts',
      line: null,
      title: 'Missing tests for listUsers',
      explanation: 'The new function has no test coverage.',
      suggestion: null,
      confidence: 'medium',
    },
  ],
  skipped_files: ['pnpm-lock.yaml'],
});

describe('formatReview', () => {
  it('renders summary, findings with locations and skipped files', () => {
    const output = formatReview(review);
    expect(output).toContain('## Summary\nAdds a lookup endpoint.');
    expect(output).toContain('## Findings (2)');
    expect(output).toContain('1. [HIGH · security · high confidence] SQL injection');
    expect(output).toContain('Location: src/users.ts:5');
    expect(output).toContain('   Second line of explanation.');
    expect(output).toContain('Suggestion: Use a parameterized query.');
    expect(output).toContain('2. [MEDIUM · test · medium confidence] Missing tests for listUsers');
    expect(output).toContain('Location: src/users.ts (PR-wide)');
    expect(output).not.toContain('Suggestion: null');
    expect(output).toContain('## Skipped files\n- pnpm-lock.yaml');
  });

  it('handles reviews with no findings or skipped files', () => {
    const output = formatReview({
      summary: 'No significant issues found.',
      findings: [],
      skipped_files: [],
    });
    expect(output).toContain('## Findings (0)\nNo significant issues found.');
    expect(output).toContain('## Skipped files\nNone');
  });
});
