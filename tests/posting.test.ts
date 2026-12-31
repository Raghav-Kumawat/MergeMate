import { afterEach, describe, expect, it } from 'vitest';
import { parseAgentConfig } from '../src/config.js';
import {
  buildReviewPostPayload,
  MAX_COMMENT_BODY_CHARS,
  MAX_REVIEW_BODY_CHARS,
  parseRightSideLines,
  postReviewToGitHub,
  PostingError,
  REVIEW_EVENTS,
} from '../src/agent/posting.js';
import { parsePrUrl } from '../src/agent/pr-url.js';
import { ReviewSchema, type Finding, type Review } from '../src/agent/schema.js';
import { SAMPLE, writeFixture } from './helpers/server-test-utils.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const DIFF = `diff --git a/src/users.ts b/src/users.ts
index 1111111..2222222 100644
--- a/src/users.ts
+++ b/src/users.ts
@@ -1,3 +1,4 @@
 import { db } from './db.js';
-old line
+new line a
+new line b
 context line
@@ -10,2 +11,3 @@
 old context
+added later
 context end
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const a = 1;
+export const b = 2;
`;

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    severity: 'high',
    category: 'security',
    file: 'src/users.ts',
    line: 2,
    title: 'SQL injection',
    explanation: 'The id is interpolated into the query.',
    suggestion: 'Use a parameterized query.',
    confidence: 'high',
    ...overrides,
  };
}

function review(overrides: Partial<Review> = {}): Review {
  return ReviewSchema.parse({
    summary: 'Adds a lookup endpoint.',
    findings: [],
    skipped_files: [],
    ...overrides,
  });
}

function testConfig(env: Record<string, string> = {}) {
  return parseAgentConfig({
    GITHUB_TOKEN: 'test-token',
    LLM_PROVIDER: 'google',
    LLM_MODEL: 'test-model',
    LLM_API_KEY: 'test-key',
    DRY_RUN: 'true',
    ...env,
  });
}

describe('parseRightSideLines', () => {
  it('tracks added and context right-side lines across hunks and files', () => {
    const lines = parseRightSideLines(DIFF);
    expect([...(lines.get('src/users.ts') ?? [])].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 11, 12, 13,
    ]);
    expect([...(lines.get('src/new.ts') ?? [])]).toEqual([1, 2]);
  });

  it('returns an empty map for a non-diff string', () => {
    expect(parseRightSideLines('not a diff').size).toBe(0);
  });
});

describe('buildReviewPostPayload', () => {
  const lines = parseRightSideLines(DIFF);

  it('anchors findings on diff lines as inline comments and keeps others in the body', () => {
    const anchored = finding({ line: 2 });
    const outside = finding({
      line: 99,
      title: 'Context drifted',
      explanation: 'Line 99 is outside the diff.',
      suggestion: null,
    });
    const prWide = finding({
      file: 'src/new.ts',
      line: null,
      category: 'test',
      title: 'Missing tests',
      explanation: 'No test covers the new constant.',
      confidence: 'medium',
    });
    const payload = buildReviewPostPayload(
      review({
        findings: [anchored, outside, prWide],
        skipped_files: ['pnpm-lock.yaml'],
      }),
      lines,
    );
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0]).toEqual({
      path: 'src/users.ts',
      line: 2,
      body: expect.stringContaining('**HIGH · security** — SQL injection'),
    });
    expect(payload.comments[0]?.body).toContain('The id is interpolated into the query.');
    expect(payload.comments[0]?.body).toContain('**Suggestion:** Use a parameterized query.');
    expect(payload.comments[0]?.body).toContain('_Confidence: high_');
    expect(payload.comments[0]?.body).not.toContain('Context drifted');

    expect(payload.unattached.map((item) => item.title)).toEqual([
      'Context drifted',
      'Missing tests',
    ]);
    expect(payload.body).toContain('Adds a lookup endpoint.');
    expect(payload.body).toContain('### Findings not attached to a diff line');
    expect(payload.body).toContain('**src/users.ts:99**');
    expect(payload.body).toContain('Context drifted');
    expect(payload.body).not.toContain('Suggestion: null');
    expect(payload.body).toContain('**src/new.ts (PR-wide)**');
    expect(payload.body).toContain('Skipped files: pnpm-lock.yaml');
  });

  it('caps inline comment bodies and the overall review body', () => {
    const huge = finding({
      line: 2,
      explanation: 'x'.repeat(10_000),
      suggestion: 'y'.repeat(10_000),
      title: 'Huge finding',
    });
    const payload = buildReviewPostPayload(
      review({ summary: 's'.repeat(40_000), findings: [huge] }),
      lines,
    );
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0]!.body.length).toBeLessThanOrEqual(MAX_COMMENT_BODY_CHARS);
    expect(payload.comments[0]!.body).toContain('(truncated)');
    expect(payload.body.length).toBeLessThanOrEqual(MAX_REVIEW_BODY_CHARS);
    expect(payload.body).toContain('(truncated)');
  });

  it('caps inline comments at 50 and moves the rest into the body', () => {
    const findings = Array.from({ length: 53 }, (_, index) =>
      finding({ line: 2, title: `Finding ${index + 1}` }),
    );
    const payload = buildReviewPostPayload(review({ findings }), lines);
    expect(payload.comments).toHaveLength(50);
    expect(payload.unattached).toHaveLength(3);
    expect(payload.body).toContain('Finding 51');
    expect(payload.body).toContain('Finding 53');
  });
});

describe('postReviewToGitHub', () => {
  const pr = parsePrUrl(
    `https://github.com/${SAMPLE.owner}/${SAMPLE.repo}/pull/${SAMPLE.pullNumber}`,
  );

  it('stays blocked by default when DRY_RUN is true', async () => {
    await expect(
      postReviewToGitHub({
        config: testConfig({ DRY_RUN: 'true' }),
        pr,
        review: review(),
        event: 'COMMENT',
        approvalToken: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ name: 'PostingError', code: 'dry_run_blocked' });
  });

  it('requires an approval token', async () => {
    await expect(
      postReviewToGitHub({
        config: testConfig({ DRY_RUN: 'false' }),
        pr,
        review: review(),
        event: 'COMMENT',
        approvalToken: '   ',
      }),
    ).rejects.toMatchObject({ name: 'PostingError', code: 'approval_required' });
  });

  it('posts through a separate MCP session after approval and validates diff lines', async () => {
    const fixture = writeFixture();
    cleanups.push(fixture.cleanup);
    const anchored = finding({ file: 'src/users.ts', line: 5, title: 'Anchored finding' });
    const outsideDiff = finding({
      file: 'src/users.ts',
      line: 400,
      title: 'Outside diff finding',
    });
    const notChanged = finding({
      file: 'src/not-changed.ts',
      line: 1,
      title: 'Other file finding',
    });
    const reviewWithFindings = review({ findings: [anchored, outsideDiff, notChanged] });

    const { response, payload } = await postReviewToGitHub({
      config: testConfig({ DRY_RUN: 'false' }),
      pr,
      review: reviewWithFindings,
      event: 'COMMENT',
      approvalToken: 'f'.repeat(64),
      serverEnv: {
        MCP_GITHUB_SOURCE: 'fixture',
        MCP_FIXTURE_DIR: fixture.dir,
        DRY_RUN: 'false',
      },
    });

    expect(response).toMatchObject({
      review_id: 1,
      state: 'COMMENTED',
      event: 'COMMENT',
      commit_id: SAMPLE.headSha,
      comments_posted: 1,
    });
    expect(response.url).toBe(
      `https://github.com/${SAMPLE.owner}/${SAMPLE.repo}/pull/${SAMPLE.pullNumber}#pullrequestreview-1`,
    );
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0]?.path).toBe('src/users.ts');
    expect(payload.comments[0]?.line).toBe(5);
    expect(payload.unattached.map((item) => item.title)).toEqual([
      'Outside diff finding',
      'Other file finding',
    ]);
    expect(payload.body).toContain('Outside diff finding');
    expect(payload.body).toContain('Other file finding');
  });

  it('surfaces MCP tool errors as PostingError', async () => {
    const fixture = writeFixture();
    cleanups.push(fixture.cleanup);
    // The fixture only has PR #7; asking for another PR makes list_changed_files
    // fail, which is tolerated, but post_review also fails with not_found.
    await expect(
      postReviewToGitHub({
        config: testConfig({ DRY_RUN: 'false' }),
        pr: parsePrUrl('https://github.com/acme/widgets/pull/999'),
        review: review({ findings: [finding()] }),
        event: 'APPROVE',
        approvalToken: 'b'.repeat(64),
        serverEnv: {
          MCP_GITHUB_SOURCE: 'fixture',
          MCP_FIXTURE_DIR: fixture.dir,
          DRY_RUN: 'false',
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      return error instanceof PostingError && error.code === 'not_found';
    });
  });

  it('exposes the supported GitHub review events', () => {
    expect(REVIEW_EVENTS).toEqual(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']);
  });
});
