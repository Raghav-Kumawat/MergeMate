import { existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { GitHubError } from './errors.js';
import type {
  ChangedFile,
  CiCheck,
  CreateReviewInput,
  CreatedReview,
  FileAtRef,
  GitHubClient,
  PullRequestMetadata,
  PullRequestRef,
} from './types.js';

const fixtureFileSchema = z.object({
  filename: z.string().min(1),
  previousFilename: z.string().nullable().optional(),
  status: z.string().default('modified'),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  changes: z.number().int().nonnegative().optional(),
});

const fixtureCheckSchema = z.object({
  name: z.string().min(1),
  source: z.enum(['check_run', 'workflow_run', 'commit_status']).default('check_run'),
  status: z.string().default('completed'),
  conclusion: z.string().nullable().default(null),
  url: z.string().nullable().optional(),
});

export const fixturePrSchema = z.object({
  owner: z.string().default('fixture-owner'),
  repo: z.string().default('fixture-repo'),
  pull_number: z.number().int().positive().default(1),
  title: z.string().default('Untitled fixture PR'),
  body: z.string().nullable().default(''),
  author: z.string().default('fixture-author'),
  state: z.string().default('open'),
  draft: z.boolean().default(false),
  url: z.string().optional(),
  labels: z.array(z.string()).default([]),
  base_ref: z.string().default('main'),
  base_sha: z.string().default('0000000000000000000000000000000000000000'),
  head_ref: z.string().default('feature'),
  head_sha: z.string().default('1111111111111111111111111111111111111111'),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  changed_files: z.number().int().nonnegative().optional(),
  commits: z.number().int().nonnegative().default(1),
  created_at: z.string().default('2026-01-01T00:00:00Z'),
  updated_at: z.string().default('2026-01-01T00:00:00Z'),
  files: z.array(fixtureFileSchema).default([]),
  checks: z.array(fixtureCheckSchema).default([]),
});

export type FixturePr = z.infer<typeof fixturePrSchema>;

/**
 * Offline GitHubClient backed by a fixture directory:
 *   pr.json       - PR metadata, changed files, CI checks
 *   diff.patch    - unified diff for the PR
 *   files/<path>  - optional full file contents at the head commit
 *   base/<path>   - optional file contents at the base ref (file added in the
 *                   PR are absent here; handled as not_found at base)
 *
 * createReview never touches the network; it records calls for assertions.
 */
export class FixtureGitHubClient implements GitHubClient {
  private readonly dir: string;
  private fixture: FixturePr | null = null;
  private diffCache: string | null = null;
  private readonly reviews: CreateReviewInput[] = [];

  constructor(fixtureDir: string) {
    this.dir = path.resolve(fixtureDir);
  }

  private load(): FixturePr {
    if (this.fixture) return this.fixture;
    const file = path.join(this.dir, 'pr.json');
    if (!existsSync(file)) {
      throw new GitHubError(
        'not_found',
        `Fixture metadata file not found: ${file}`,
        'Check MCP_FIXTURE_DIR points at a directory containing pr.json.',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new GitHubError(
        'invalid_input',
        `Fixture pr.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        'Fix the fixture file.',
      );
    }
    const result = fixturePrSchema.safeParse(parsed);
    if (!result.success) {
      const details = result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new GitHubError(
        'invalid_input',
        `Fixture pr.json failed validation: ${details}`,
        'Fix the fixture file to match the fixture schema.',
      );
    }
    this.fixture = result.data;
    return this.fixture;
  }

  private assertPullRequest(ref: PullRequestRef): FixturePr {
    const fixture = this.load();
    if (
      ref.owner !== fixture.owner ||
      ref.repo !== fixture.repo ||
      ref.pullNumber !== fixture.pull_number
    ) {
      throw new GitHubError(
        'not_found',
        `Fixture has no pull request ${ref.owner}/${ref.repo}#${ref.pullNumber}.`,
        `This fixture only contains ${fixture.owner}/${fixture.repo}#${fixture.pull_number}.`,
      );
    }
    return fixture;
  }

  getRecordedReviews(): CreateReviewInput[] {
    return [...this.reviews];
  }

  async getPullRequest(ref: PullRequestRef): Promise<PullRequestMetadata> {
    const fixture = this.assertPullRequest(ref);
    return {
      owner: fixture.owner,
      repo: fixture.repo,
      number: fixture.pull_number,
      title: fixture.title,
      body: fixture.body ?? '',
      author: fixture.author,
      state: fixture.state,
      draft: fixture.draft,
      url:
        fixture.url ??
        `https://github.com/${fixture.owner}/${fixture.repo}/pull/${fixture.pull_number}`,
      labels: fixture.labels,
      base: { ref: fixture.base_ref, sha: fixture.base_sha },
      head: { ref: fixture.head_ref, sha: fixture.head_sha },
      additions: fixture.additions,
      deletions: fixture.deletions,
      changedFiles: fixture.changed_files ?? fixture.files.length,
      commits: fixture.commits,
      createdAt: fixture.created_at,
      updatedAt: fixture.updated_at,
    };
  }

  async listPullRequestFiles(ref: PullRequestRef): Promise<ChangedFile[]> {
    const fixture = this.assertPullRequest(ref);
    return fixture.files.map((file) => ({
      filename: file.filename,
      previousFilename: file.previousFilename ?? null,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes ?? file.additions + file.deletions,
    }));
  }

  async getPullRequestDiff(ref: PullRequestRef): Promise<string> {
    this.assertPullRequest(ref);
    if (this.diffCache !== null) return this.diffCache;
    const file = path.join(this.dir, 'diff.patch');
    this.diffCache = existsSync(file) ? readFileSync(file, 'utf8') : '';
    return this.diffCache;
  }

  async getFileAtRef(
    owner: string,
    repo: string,
    filePath: string,
    ref: string,
  ): Promise<FileAtRef> {
    const fixture = this.load();
    if (owner !== fixture.owner || repo !== fixture.repo) {
      throw new GitHubError(
        'not_found',
        `Fixture has no repository ${owner}/${repo}.`,
        `This fixture only contains ${fixture.owner}/${fixture.repo}.`,
      );
    }
    const normalizedRef = ref.trim();
    const isBaseRef = normalizedRef === fixture.base_ref || normalizedRef === fixture.base_sha;
    const filesRoot = path.resolve(this.dir, isBaseRef ? 'base' : 'files');
    const target = path.resolve(filesRoot, filePath);
    if (target !== filesRoot && !target.startsWith(filesRoot + path.sep)) {
      throw new GitHubError(
        'invalid_input',
        `Path "${filePath}" escapes the fixture files directory.`,
        'Provide a repository-relative file path without ".." segments.',
      );
    }
    if (!existsSync(target) || !statSync(target).isFile()) {
      if (isBaseRef) {
        throw new GitHubError(
          'not_found',
          `File "${filePath}" was not found at the base ref "${ref}" in the fixture (it may have been added or renamed in this PR).`,
          'Use get_pr_diff, or call get_file_at_ref with the PR head SHA to read the file added by this PR. Do not retry the same base path.',
        );
      }
      throw new GitHubError(
        'not_found',
        `File "${filePath}" was not found at ref "${ref}" in the fixture.`,
        'Check the exact path from list_changed_files (TypeScript ESM imports use ".js" while the repository file is ".ts"), call get_pr_diff for changed files, or list unavailable files in skipped_files. Do not retry the same path.',
      );
    }
    const content = readFileSync(target, 'utf8');
    return { content, sizeBytes: Buffer.byteLength(content, 'utf8') };
  }

  async listChecks(owner: string, repo: string, _headSha: string): Promise<CiCheck[]> {
    const fixture = this.load();
    if (owner !== fixture.owner || repo !== fixture.repo) {
      throw new GitHubError(
        'not_found',
        `Fixture has no repository ${owner}/${repo}.`,
        'Check the fixture owner/repo.',
      );
    }
    return fixture.checks
      .filter((check) => check.source === 'check_run')
      .map((check) => ({
        name: check.name,
        source: 'check_run' as const,
        status: check.status,
        conclusion: check.conclusion,
        url: check.url ?? null,
      }));
  }

  async listWorkflowRuns(owner: string, repo: string, _headSha: string): Promise<CiCheck[]> {
    const fixture = this.load();
    if (owner !== fixture.owner || repo !== fixture.repo) {
      throw new GitHubError(
        'not_found',
        `Fixture has no repository ${owner}/${repo}.`,
        'Check the fixture owner/repo.',
      );
    }
    return fixture.checks
      .filter((check) => check.source === 'workflow_run')
      .map((check) => ({
        name: check.name,
        source: 'workflow_run' as const,
        status: check.status,
        conclusion: check.conclusion,
        url: check.url ?? null,
      }));
  }

  async getCommitStatuses(owner: string, repo: string, _headSha: string): Promise<CiCheck[]> {
    const fixture = this.load();
    if (owner !== fixture.owner || repo !== fixture.repo) {
      throw new GitHubError(
        'not_found',
        `Fixture has no repository ${owner}/${repo}.`,
        'Check the fixture owner/repo.',
      );
    }
    return fixture.checks
      .filter((check) => check.source === 'commit_status')
      .map((check) => ({
        name: check.name,
        source: 'commit_status' as const,
        status: check.status,
        conclusion: check.conclusion,
        url: check.url ?? null,
      }));
  }

  async createReview(input: CreateReviewInput): Promise<CreatedReview> {
    const fixture = this.assertPullRequest({
      owner: input.owner,
      repo: input.repo,
      pullNumber: input.pullNumber,
    });
    this.reviews.push(input);
    const id = this.reviews.length;
    const url =
      fixture.url ??
      `https://github.com/${fixture.owner}/${fixture.repo}/pull/${fixture.pull_number}`;
    const state =
      input.event === 'APPROVE'
        ? 'APPROVED'
        : input.event === 'REQUEST_CHANGES'
          ? 'CHANGES_REQUESTED'
          : 'COMMENTED';
    return { id, url: `${url}#pullrequestreview-${id}`, state };
  }
}
