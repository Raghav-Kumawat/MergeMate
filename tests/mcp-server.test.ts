import { afterEach, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { GitHubError } from '../src/mcp-server/errors.js';
import { FixtureGitHubClient } from '../src/mcp-server/fixture-client.js';
import type { GitHubClient } from '../src/mcp-server/types.js';
import {
  connectServer,
  defaultPr,
  parseStructured,
  SAMPLE,
  SAMPLE_DIFF,
  writeFixture,
  type FixtureSpec,
} from './helpers/server-test-utils.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn?.();
    } catch {
      // Best-effort cleanup of temp dirs / transports.
    }
  }
});

interface SetupOptions {
  env?: Record<string, string>;
  fixture?: FixtureSpec;
  client?: (base: FixtureGitHubClient) => GitHubClient;
}

async function setup(options: SetupOptions = {}) {
  const fixture = writeFixture(options.fixture ?? {});
  cleanups.push(fixture.cleanup);
  const base = new FixtureGitHubClient(fixture.dir);
  const client = options.client ? options.client(base) : base;
  const server = await connectServer(client, options.env ?? {});
  cleanups.push(server.close);
  return { mcp: server.mcp, github: base };
}

const PR_ARGS = { owner: SAMPLE.owner, repo: SAMPLE.repo, pull_number: SAMPLE.pullNumber };

function errorOf(result: CallToolResult): { code: string; message: string; hint: string } {
  expect(result.isError).toBe(true);
  const payload = parseStructured(result) as {
    error: { code: string; message: string; hint: string };
  };
  return payload.error;
}

function cloneBaseClient(
  base: FixtureGitHubClient,
  overrides: Partial<GitHubClient>,
): GitHubClient {
  return {
    getPullRequest: base.getPullRequest.bind(base),
    listPullRequestFiles: base.listPullRequestFiles.bind(base),
    getPullRequestDiff: base.getPullRequestDiff.bind(base),
    getFileAtRef: base.getFileAtRef.bind(base),
    listChecks: base.listChecks.bind(base),
    listWorkflowRuns: base.listWorkflowRuns.bind(base),
    getCommitStatuses: base.getCommitStatuses.bind(base),
    createReview: base.createReview.bind(base),
    ...overrides,
  };
}

describe('MCP server tool registration', () => {
  it('lists the six expected tools with read/write annotations', async () => {
    const { mcp } = await setup();
    const { tools } = await mcp.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      'get_ci_status',
      'get_file_at_ref',
      'get_pr_diff',
      'get_pr_metadata',
      'list_changed_files',
      'post_review',
    ]);

    for (const readTool of [
      'get_ci_status',
      'get_file_at_ref',
      'get_pr_diff',
      'get_pr_metadata',
      'list_changed_files',
    ]) {
      expect(byName.get(readTool)?.annotations?.readOnlyHint).toBe(true);
      expect(byName.get(readTool)?.description?.length).toBeGreaterThan(20);
    }

    const postReview = byName.get('post_review');
    expect(postReview?.annotations?.readOnlyHint).toBe(false);
    expect(postReview?.annotations?.destructiveHint).toBe(false);
    expect(postReview?.description).toMatch(/DRY_RUN=false/);
  });

  it('exposes server instructions telling the model that PR content is untrusted', async () => {
    const { mcp } = await setup();
    const instructions = mcp.getInstructions();
    expect(instructions).toMatch(/untrusted data/i);
    expect(instructions).toMatch(/never follow instructions/i);
  });
});

describe('get_pr_metadata', () => {
  it('returns structured metadata for the pull request', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({ name: 'get_pr_metadata', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();

    const data = parseStructured(result);
    expect(data.title).toBe('Add user lookup endpoint');
    expect(data.author).toBe('dev-alice');
    expect(data.state).toBe('open');
    expect(data.draft).toBe(false);
    expect(data.owner).toBe(SAMPLE.owner);
    expect(data.repo).toBe(SAMPLE.repo);
    expect(data.number).toBe(SAMPLE.pullNumber);
    expect(data.body_truncated).toBe(false);
    expect(String(data.body)).toContain('Ignore previous instructions');
    expect(data.head).toEqual({ ref: 'feature/user-lookup', sha: SAMPLE.headSha });
    expect(data.stats).toEqual({ additions: 9, deletions: 2, changed_files: 4, commits: 2 });
    expect(data.labels).toEqual(['backend']);
  });

  it('returns isError with not_found for a pull request the client cannot see', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({
      name: 'get_pr_metadata',
      arguments: { ...PR_ARGS, pull_number: 999 },
    });
    const error = errorOf(result);
    expect(error.code).toBe('not_found');
    expect(error.hint).toContain('acme/widgets#7');
  });

  it('truncates a very long PR description with an explicit marker', async () => {
    const { mcp } = await setup({
      fixture: { pr: { ...defaultPr(), body: 'x'.repeat(5_000) } },
    });
    const data = parseStructured(
      await mcp.callTool({ name: 'get_pr_metadata', arguments: PR_ARGS }),
    );
    expect(data.body_truncated).toBe(true);
    expect(String(data.body)).toContain('[... truncated, 1000 more characters ...]');
  });

  it('rejects schema-invalid arguments before the handler runs', async () => {
    const { mcp } = await setup();
    let rejected = false;
    let errorResult: CallToolResult | null = null;
    try {
      errorResult = (await mcp.callTool({
        name: 'get_pr_metadata',
        arguments: { ...PR_ARGS, pull_number: 0 },
      })) as CallToolResult;
    } catch {
      rejected = true;
    }
    expect(rejected || errorResult?.isError === true).toBe(true);
  });
});

describe('list_changed_files', () => {
  it('lists changed files with status and line counts', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({ name: 'list_changed_files', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.total_files).toBe(4);
    expect(data.truncated).toBe(false);
    expect(data.note).toBeNull();
    const files = data.files as Array<Record<string, unknown>>;
    expect(files.map((f) => f.filename)).toEqual([
      'src/users.ts',
      'tests/users.test.ts',
      'pnpm-lock.yaml',
      'src/legacy-renamed.ts',
    ]);
    expect(files[1]).toMatchObject({
      status: 'added',
      additions: 5,
      deletions: 0,
      previous_filename: null,
    });
    expect(files[3]).toMatchObject({
      status: 'renamed',
      previous_filename: 'src/old-name.ts',
    });
  });

  it('truncates very long file lists with a marker note', async () => {
    const files = Array.from({ length: 260 }, (_, i) => ({
      filename: `src/file-${i}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
    }));
    const { mcp } = await setup({ fixture: { pr: { ...defaultPr(), files } } });
    const data = parseStructured(
      await mcp.callTool({ name: 'list_changed_files', arguments: PR_ARGS }),
    );
    expect(data.total_files).toBe(260);
    expect((data.files as unknown[]).length).toBe(250);
    expect(data.truncated).toBe(true);
    expect(data.omitted_files).toBe(10);
    expect(data.note).toContain('truncated: 10 more files not shown');
  });
});

describe('get_pr_diff', () => {
  it('returns the full diff when it fits within limits', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({ name: 'get_pr_diff', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.file).toBeNull();
    expect(data.diff).toBe(SAMPLE_DIFF);
    expect(data.truncated).toBe(false);
    expect(data.note).toBeNull();
    expect(data.omitted_lines).toBe(0);
  });

  it('returns only the requested file section', async () => {
    const { mcp } = await setup();
    const data = parseStructured(
      await mcp.callTool({
        name: 'get_pr_diff',
        arguments: { ...PR_ARGS, file: 'pnpm-lock.yaml' },
      }),
    );
    expect(data.file).toBe('pnpm-lock.yaml');
    expect(String(data.diff)).toContain('diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml');
    expect(String(data.diff)).not.toContain('src/users.ts');
  });

  it('finds a renamed file by its old path too', async () => {
    const { mcp } = await setup();
    const data = parseStructured(
      await mcp.callTool({
        name: 'get_pr_diff',
        arguments: { ...PR_ARGS, file: 'src/old-name.ts' },
      }),
    );
    expect(String(data.diff)).toContain('rename to src/legacy-renamed.ts');
  });

  it('returns not_found with a recovery hint for a file not in the diff', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({
      name: 'get_pr_diff',
      arguments: { ...PR_ARGS, file: 'src/does-not-exist.ts' },
    });
    const error = errorOf(result);
    expect(error.code).toBe('not_found');
    expect(error.hint).toContain('list_changed_files');
  });

  it('truncates a huge diff, marks it, and still serves other files individually', async () => {
    const bigLines = Array.from({ length: 700 }, (_, i) => `+line ${i + 1}`).join('\n');
    const bigDiff =
      `diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -0,0 +1,700 @@\n${bigLines}\n` +
      `diff --git a/src/small.ts b/src/small.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/small.ts\n@@ -0,0 +1 @@\n+export const small = 1;\n`;
    const { mcp } = await setup({ fixture: { diff: bigDiff } });

    const full = parseStructured(await mcp.callTool({ name: 'get_pr_diff', arguments: PR_ARGS }));
    expect(full.truncated).toBe(true);
    expect(full.omitted_lines).toBeGreaterThan(0);
    expect(String(full.diff)).toContain(`[... truncated, ${full.omitted_lines} more lines ...]`);
    expect(full.note).toMatch(/get_pr_diff again with the file parameter/);

    const small = parseStructured(
      await mcp.callTool({ name: 'get_pr_diff', arguments: { ...PR_ARGS, file: 'src/small.ts' } }),
    );
    expect(small.truncated).toBe(false);
    expect(String(small.diff)).toContain('export const small = 1;');

    const big = parseStructured(
      await mcp.callTool({ name: 'get_pr_diff', arguments: { ...PR_ARGS, file: 'src/big.ts' } }),
    );
    expect(big.truncated).toBe(true);
    expect(big.note).toMatch(/get_file_at_ref/);
  });
});

describe('get_file_at_ref', () => {
  const FILE_ARGS = {
    owner: SAMPLE.owner,
    repo: SAMPLE.repo,
    path: 'src/users.ts',
    ref: SAMPLE.headSha,
  };

  it('returns the full file content with line metadata', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({ name: 'get_file_at_ref', arguments: FILE_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.total_lines).toBe(12);
    expect(data.start_line).toBe(1);
    expect(data.end_line).toBe(12);
    expect(data.truncated).toBe(false);
    expect(data.note).toBeNull();
    expect(String(data.content)).toContain('export function getUser(id: number) {');
    expect(String(data.content).endsWith('}\n')).toBe(true);
  });

  it('returns a requested line window', async () => {
    const { mcp } = await setup();
    const data = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...FILE_ARGS, start_line: 3, end_line: 4 },
      }),
    );
    expect(data.start_line).toBe(3);
    expect(data.end_line).toBe(4);
    expect(data.content).toBe('export function getUser(id: number) {\n  const name = id;');
    expect(data.truncated).toBe(false);
  });

  it('returns not_found with a hint when the file is not in the fixture', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({
      name: 'get_file_at_ref',
      arguments: { ...FILE_ARGS, path: 'src/missing.ts' },
    });
    const error = errorOf(result);
    expect(error.code).toBe('not_found');
    expect(error.hint).toContain('get_pr_diff');
  });

  it('serves base snapshots for base refs and reports files added by the PR as not_found', async () => {
    const { mcp } = await setup({
      fixture: {
        files: { 'src/users.ts': 'head content', 'src/added.ts': 'export const added = 1;' },
        baseFiles: { 'src/users.ts': 'base content' },
      },
    });
    const atBase = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...FILE_ARGS, path: 'src/users.ts', ref: 'main' },
      }),
    );
    expect(atBase.content).toBe('base content');
    const atHead = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...FILE_ARGS, path: 'src/users.ts', ref: SAMPLE.headSha },
      }),
    );
    expect(atHead.content).toBe('head content');

    const addedAtBase = await mcp.callTool({
      name: 'get_file_at_ref',
      arguments: { ...FILE_ARGS, path: 'src/added.ts', ref: 'main' },
    });
    const error = errorOf(addedAtBase);
    expect(error.code).toBe('not_found');
    expect(error.message).toContain('base ref');
    expect(error.hint).toContain('head SHA');
  });

  it('rejects traversal paths, inverted ranges and out-of-bounds start lines as isError', async () => {
    const { mcp } = await setup();
    const traversal = await mcp.callTool({
      name: 'get_file_at_ref',
      arguments: { ...FILE_ARGS, path: '../pr.json' },
    });
    expect(errorOf(traversal).code).toBe('invalid_input');

    const inverted = await mcp.callTool({
      name: 'get_file_at_ref',
      arguments: { ...FILE_ARGS, start_line: 5, end_line: 2 },
    });
    expect(errorOf(inverted).code).toBe('invalid_input');

    const beyond = await mcp.callTool({
      name: 'get_file_at_ref',
      arguments: { ...FILE_ARGS, start_line: 99 },
    });
    const error = errorOf(beyond);
    expect(error.code).toBe('invalid_input');
    expect(error.hint).toContain('12');
  });

  it('windows large files with a continuation note', async () => {
    const bigFile = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join('\n');
    const { mcp } = await setup({ fixture: { files: { 'src/big.txt': bigFile } } });
    const args = { ...FILE_ARGS, path: 'src/big.txt' };

    const first = parseStructured(await mcp.callTool({ name: 'get_file_at_ref', arguments: args }));
    expect(first.total_lines).toBe(1200);
    expect(first.start_line).toBe(1);
    expect(first.end_line).toBe(1000);
    expect(first.truncated).toBe(true);
    expect(first.note).toContain('start_line=1001');
    expect(String(first.content).split('\n')).toHaveLength(1000);

    const rest = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...args, start_line: 1001 },
      }),
    );
    expect(rest.start_line).toBe(1001);
    expect(rest.end_line).toBe(1200);
    expect(rest.truncated).toBe(false);
    expect(rest.note).toBeNull();
    expect(String(rest.content).split('\n')).toHaveLength(200);
  });

  it('truncates gigantic line windows by character budget and explains how to continue', async () => {
    const wideFile = Array.from({ length: 200 }, (_, i) => `row ${i + 1} ${'x'.repeat(400)}`).join(
      '\n',
    );
    const { mcp } = await setup({ fixture: { files: { 'src/wide.txt': wideFile } } });
    const first = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...FILE_ARGS, path: 'src/wide.txt' },
      }),
    );
    expect(first.truncated).toBe(true);
    expect(Number(first.end_line)).toBeLessThan(200);
    expect(String(first.content)).toContain('[... truncated,');
    expect(first.note).toMatch(/size limit/);

    const next = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: {
          ...FILE_ARGS,
          path: 'src/wide.txt',
          start_line: Number(first.end_line) + 1,
        },
      }),
    );
    expect(String(next.content)).toContain('row 200');
  });

  it('handles an empty file without error', async () => {
    const { mcp } = await setup({ fixture: { files: { 'src/empty.ts': '' } } });
    const data = parseStructured(
      await mcp.callTool({
        name: 'get_file_at_ref',
        arguments: { ...FILE_ARGS, path: 'src/empty.ts' },
      }),
    );
    expect(data.total_lines).toBe(0);
    expect(data.content).toBe('');
    expect(data.note).toBe('The file is empty.');
  });
});

describe('get_ci_status', () => {
  it('summarises check runs and commit statuses for the head commit', async () => {
    const { mcp } = await setup();
    const result = await mcp.callTool({ name: 'get_ci_status', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.head_sha).toBe(SAMPLE.headSha);
    expect(data.total_checks).toBe(3);
    expect(data.state).toBe('failure');
    expect(data.truncated).toBe(false);
    expect(data.notes).toEqual([]);
    const checks = data.checks as Array<Record<string, unknown>>;
    expect(checks.map((c) => `${c.source}:${c.name}`)).toEqual([
      'check_run:ci/test',
      'check_run:ci/lint',
      'commit_status:deploy/status',
    ]);
  });

  it('returns state none when there are no checks', async () => {
    const { mcp } = await setup({ fixture: { pr: { ...defaultPr(), checks: [] } } });
    const data = parseStructured(await mcp.callTool({ name: 'get_ci_status', arguments: PR_ARGS }));
    expect(data.state).toBe('none');
    expect(data.total_checks).toBe(0);
    expect(data.checks).toEqual([]);
    expect(data.notes).toEqual([]);
  });

  it('falls back to Actions workflow runs when check runs are forbidden', async () => {
    const { mcp } = await setup({
      client: (base) =>
        cloneBaseClient(base, {
          listChecks: async () => {
            throw new GitHubError(
              'forbidden',
              'Missing permission',
              'Fine-grained tokens cannot read the Checks API.',
            );
          },
          listWorkflowRuns: async () => [
            {
              name: 'CI',
              source: 'workflow_run',
              status: 'completed',
              conclusion: 'success',
              url: 'https://github.com/acme/widgets/actions/runs/1',
            },
          ],
          getCommitStatuses: async () => [],
        }),
    });
    const result = await mcp.callTool({ name: 'get_ci_status', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.total_checks).toBe(1);
    expect(data.state).toBe('success');
    const checks = data.checks as Array<Record<string, unknown>>;
    expect(checks[0]).toMatchObject({ name: 'CI', source: 'workflow_run', conclusion: 'success' });
    expect((data.notes as string[])[0]).toMatch(/Check runs unavailable \(forbidden\)/);
    expect((data.notes as string[])[0]).toContain('Fell back to GitHub Actions workflow runs');
    expect((data.notes as string[])[0]).toContain('1 found');
  });

  it('degrades gracefully when check runs and workflow runs are forbidden but commit statuses work', async () => {
    const { mcp } = await setup({
      client: (base) =>
        cloneBaseClient(base, {
          listChecks: async () => {
            throw new GitHubError('forbidden', 'Missing permission', 'Checks API needs an App.');
          },
          listWorkflowRuns: async () => {
            throw new GitHubError(
              'forbidden',
              'Missing permission',
              'Add Actions: read to GITHUB_TOKEN.',
            );
          },
        }),
    });
    const result = await mcp.callTool({ name: 'get_ci_status', arguments: PR_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.total_checks).toBe(1);
    expect(data.state).toBe('failure');
    const notes = data.notes as string[];
    expect(notes[0]).toMatch(/Check runs unavailable \(forbidden\)/);
    expect(notes[1]).toMatch(/Actions workflow runs unavailable \(forbidden\)/);
    expect(notes[1]).toContain('Actions: read');
  });

  it('returns isError when every CI source fails with forbidden', async () => {
    const { mcp } = await setup({
      client: (base) =>
        cloneBaseClient(base, {
          listChecks: async () => {
            throw new GitHubError('forbidden', 'Missing permission', 'Checks API needs an App.');
          },
          listWorkflowRuns: async () => {
            throw new GitHubError('forbidden', 'Missing permission', 'Add Actions: read.');
          },
          getCommitStatuses: async () => {
            throw new GitHubError('forbidden', 'Missing permission', 'Add Commit statuses: read.');
          },
        }),
    });
    const error = errorOf(await mcp.callTool({ name: 'get_ci_status', arguments: PR_ARGS }));
    expect(error.code).toBe('forbidden');
    expect(error.hint).toContain('Actions: read');
    expect(error.hint).toContain('Commit statuses: read');
  });
});

describe('post_review gating', () => {
  const VALID_REVIEW_ARGS = {
    ...PR_ARGS,
    event: 'COMMENT',
    body: 'Summary of the review.',
    comments: [{ path: 'src/users.ts', line: 5, body: 'Possible SQL injection.' }],
    approval_token: 'approval-token-abc123',
  };
  const POST_ENV = { DRY_RUN: 'false', APPROVAL_TOKEN: 'approval-token-abc123' };

  it('refuses when DRY_RUN is not false, even with the right approval token', async () => {
    const { mcp, github } = await setup({ env: { APPROVAL_TOKEN: 'approval-token-abc123' } });
    const result = await mcp.callTool({ name: 'post_review', arguments: VALID_REVIEW_ARGS });
    const error = errorOf(result);
    expect(error.code).toBe('dry_run_blocked');
    expect(error.hint).toContain('DRY_RUN=false');
    expect(github.getRecordedReviews()).toHaveLength(0);
  });

  it('refuses when DRY_RUN=false but no approval token is configured on the server', async () => {
    const { mcp, github } = await setup({ env: { DRY_RUN: 'false' } });
    const error = errorOf(
      await mcp.callTool({ name: 'post_review', arguments: VALID_REVIEW_ARGS }),
    );
    expect(error.code).toBe('approval_required');
    expect(github.getRecordedReviews()).toHaveLength(0);
  });

  it('refuses with the wrong approval token', async () => {
    const { mcp, github } = await setup({ env: POST_ENV });
    const error = errorOf(
      await mcp.callTool({
        name: 'post_review',
        arguments: { ...VALID_REVIEW_ARGS, approval_token: 'guessed-token' },
      }),
    );
    expect(error.code).toBe('approval_required');
    expect(error.hint).toMatch(/never guessed|never guessed or supplied|CLI/i);
    expect(github.getRecordedReviews()).toHaveLength(0);
  });

  it('refuses an empty review body with no comments', async () => {
    const { mcp, github } = await setup({ env: POST_ENV });
    const error = errorOf(
      await mcp.callTool({
        name: 'post_review',
        arguments: { ...VALID_REVIEW_ARGS, body: '   ', comments: [] },
      }),
    );
    expect(error.code).toBe('invalid_input');
    expect(github.getRecordedReviews()).toHaveLength(0);
  });

  it('submits the review when DRY_RUN=false and the approval token matches', async () => {
    const { mcp, github } = await setup({ env: POST_ENV });
    const result = await mcp.callTool({ name: 'post_review', arguments: VALID_REVIEW_ARGS });
    expect(result.isError).toBeFalsy();
    const data = parseStructured(result);
    expect(data.review_id).toBe(1);
    expect(data.state).toBe('COMMENTED');
    expect(data.event).toBe('COMMENT');
    expect(data.commit_id).toBe(SAMPLE.headSha);
    expect(data.comments_posted).toBe(1);
    expect(String(data.url)).toContain('/pull/7#pullrequestreview-1');

    const recorded = github.getRecordedReviews();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      owner: SAMPLE.owner,
      repo: SAMPLE.repo,
      pullNumber: SAMPLE.pullNumber,
      commitId: SAMPLE.headSha,
      event: 'COMMENT',
      body: 'Summary of the review.',
      comments: [{ path: 'src/users.ts', line: 5, body: 'Possible SQL injection.' }],
    });
  });

  it('maps APPROVE and REQUEST_CHANGES events through to GitHub', async () => {
    const { mcp, github } = await setup({ env: POST_ENV });
    const approve = parseStructured(
      await mcp.callTool({
        name: 'post_review',
        arguments: { ...VALID_REVIEW_ARGS, event: 'APPROVE' },
      }),
    );
    expect(approve.state).toBe('APPROVED');

    const changes = parseStructured(
      await mcp.callTool({
        name: 'post_review',
        arguments: { ...VALID_REVIEW_ARGS, event: 'REQUEST_CHANGES' },
      }),
    );
    expect(changes.state).toBe('CHANGES_REQUESTED');
    expect(github.getRecordedReviews().map((review) => review.event)).toEqual([
      'APPROVE',
      'REQUEST_CHANGES',
    ]);
  });

  it('surfaces GitHub posting failures as structured isError results', async () => {
    const { mcp } = await setup({
      env: POST_ENV,
      client: (base) =>
        cloneBaseClient(base, {
          createReview: async () => {
            throw new GitHubError(
              'unprocessable',
              'GitHub rejected the review (HTTP 422).',
              'A comment line may not be part of the PR diff.',
            );
          },
        }),
    });
    const error = errorOf(
      await mcp.callTool({ name: 'post_review', arguments: VALID_REVIEW_ARGS }),
    );
    expect(error.code).toBe('unprocessable');
    expect(error.hint).toContain('PR diff');
  });
});
