import { Octokit } from '@octokit/rest';
import { GitHubError, isHttpLikeError, type ToolErrorCode } from './errors.js';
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

export interface ErrorHints {
  not_found?: string;
  forbidden?: string;
  unprocessable?: string;
}

function readHeader(
  headers: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
  }
  return undefined;
}

/**
 * Maps Octokit/HTTP/network failures to GitHubError with a stable code and an
 * actionable recovery hint. Exported for unit testing.
 */
export function mapOctokitError(
  error: unknown,
  action: string,
  hints: ErrorHints = {},
): GitHubError {
  if (error instanceof GitHubError) return error;

  if (!isHttpLikeError(error)) {
    const detail = error instanceof Error ? error.message : String(error);
    return new GitHubError(
      'github_unavailable',
      `Failed to ${action}: ${detail}`,
      'Check network connectivity and retry. If the problem persists, GitHub may be temporarily unavailable.',
    );
  }

  const status = error.status;
  const headers = error.response?.headers;
  const remaining = readHeader(headers, 'x-ratelimit-remaining');
  const resetEpoch = Number(readHeader(headers, 'x-ratelimit-reset'));
  const retryAfter = readHeader(headers, 'retry-after');
  const message = error.message;

  if (status === 401) {
    return new GitHubError(
      'unauthorized',
      `Failed to ${action}: GitHub rejected the credentials (HTTP 401).`,
      'GITHUB_TOKEN is invalid, expired, or revoked. Create a new fine-grained token and update .env.',
      status,
    );
  }

  if (status === 404) {
    return new GitHubError(
      'not_found',
      `Failed to ${action}: the requested resource was not found (HTTP 404).`,
      hints.not_found ??
        'Check the owner, repository, pull number and path. Make sure GITHUB_TOKEN has access to this repository (fine-grained tokens need Contents: read, Pull requests: read, Metadata: read).',
      status,
    );
  }

  if (status === 403 || status === 429) {
    if (status === 403 && /too large|larger than 1 mb|blob/i.test(message)) {
      return new GitHubError(
        'payload_too_large',
        `Failed to ${action}: the file is too large to fetch through the GitHub contents API.`,
        'Review this file from its PR diff (get_pr_diff with file set), or list it in skipped_files if the diff is also unavailable.',
        status,
      );
    }
    if (remaining === '0' || retryAfter !== undefined || status === 429) {
      let resetHint = '';
      if (retryAfter !== undefined && Number.isFinite(Number(retryAfter))) {
        resetHint = `Retry after ${retryAfter} seconds.`;
      } else if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
        const resetDate = new Date(resetEpoch * 1000);
        const seconds = Math.max(0, Math.round((resetEpoch * 1000 - Date.now()) / 1000));
        resetHint = `The limit resets at ${resetDate.toISOString()} (in about ${seconds} seconds).`;
      }
      return new GitHubError(
        'rate_limited',
        `Failed to ${action}: GitHub API rate limit exceeded.`,
        `Wait for the rate limit to reset before retrying. ${resetHint} Avoid repeated polling in the meantime.`.trim(),
        status,
      );
    }
    return new GitHubError(
      'forbidden',
      `Failed to ${action}: the token is not allowed to perform this request (HTTP 403).`,
      hints.forbidden ??
        'The token lacks a required permission. Fine-grained tokens need Contents: read, Pull requests: read and Metadata: read on the repository (add Actions: read and Commit statuses: read for CI data).',
      status,
    );
  }

  if (status === 406) {
    return new GitHubError(
      'payload_too_large',
      `Failed to ${action}: GitHub could not generate a diff for this pull request (HTTP 406).`,
      'The diff may be too large. Try get_pr_diff with the file parameter set, or inspect individual files with get_file_at_ref.',
      status,
    );
  }

  if (status === 422) {
    return new GitHubError(
      'unprocessable',
      `Failed to ${action}: GitHub rejected the request as unprocessable (HTTP 422). ${message}`,
      hints.unprocessable ??
        'Check the arguments. For reviews, every inline comment line must belong to the PR diff and the PR must still be open.',
      status,
    );
  }

  if (status >= 500) {
    return new GitHubError(
      'github_unavailable',
      `Failed to ${action}: GitHub returned a server error (HTTP ${status}).`,
      'GitHub is having trouble. Wait a moment and retry once; do not loop.',
      status,
    );
  }

  return new GitHubError(
    'unknown_error',
    `Failed to ${action}: GitHub returned HTTP ${status}.`,
    'Unexpected GitHub API response. Check the request arguments, or report the issue if it persists.',
    status,
  );
}

export class OctokitGitHubClient implements GitHubClient {
  private readonly octokit: Octokit;

  constructor(token: string) {
    this.octokit = new Octokit({
      auth: token,
      userAgent: 'code-review-agent/0.1.0',
      // Errors are normalised into structured tool results; avoid noisy
      // "GET ... 403 with id ..." lines on stderr for expected 403s.
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
  }

  private async wrap<T>(action: string, fn: () => Promise<T>, hints: ErrorHints = {}): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw mapOctokitError(error, action, hints);
    }
  }

  async getPullRequest(ref: PullRequestRef): Promise<PullRequestMetadata> {
    const { owner, repo, pullNumber } = ref;
    const response = await this.wrap('fetch pull request metadata', () =>
      this.octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber }),
    );
    const pr = response.data;
    return {
      owner,
      repo,
      number: pr.number,
      title: pr.title,
      body: pr.body ?? '',
      author: pr.user?.login ?? 'unknown',
      state: pr.state,
      draft: pr.draft ?? false,
      url: pr.html_url,
      labels: pr.labels.map((label) => (typeof label === 'string' ? label : (label.name ?? ''))),
      base: { ref: pr.base.ref, sha: pr.base.sha },
      head: { ref: pr.head.ref, sha: pr.head.sha },
      additions: pr.additions ?? 0,
      deletions: pr.deletions ?? 0,
      changedFiles: pr.changed_files ?? 0,
      commits: pr.commits ?? 0,
      createdAt: pr.created_at,
      updatedAt: pr.updated_at,
    };
  }

  async listPullRequestFiles(ref: PullRequestRef): Promise<ChangedFile[]> {
    const { owner, repo, pullNumber } = ref;
    const files: ChangedFile[] = [];
    const perPage = 100;
    // GitHub returns at most 3000 files per PR (30 pages of 100).
    for (let page = 1; page <= 30; page++) {
      const response = await this.wrap('list changed files', () =>
        this.octokit.rest.pulls.listFiles({
          owner,
          repo,
          pull_number: pullNumber,
          per_page: perPage,
          page,
        }),
      );
      for (const file of response.data) {
        files.push({
          filename: file.filename,
          previousFilename: file.previous_filename ?? null,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          changes: file.changes,
        });
      }
      if (response.data.length < perPage) break;
    }
    return files;
  }

  async getPullRequestDiff(ref: PullRequestRef): Promise<string> {
    const { owner, repo, pullNumber } = ref;
    const response = await this.wrap('fetch the PR diff', () =>
      this.octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
        mediaType: { format: 'diff' },
      }),
    );
    const data: unknown = response.data;
    return typeof data === 'string' ? data : JSON.stringify(data);
  }

  async getFileAtRef(owner: string, repo: string, path: string, ref: string): Promise<FileAtRef> {
    const response = await this.wrap(
      'fetch file contents',
      () => this.octokit.rest.repos.getContent({ owner, repo, path, ref }),
      {
        not_found:
          'The file does not exist at that path/ref. Check the exact path from list_changed_files (TypeScript ESM imports use ".js" while the repository file is ".ts"), use get_pr_diff for changed files, or list unavailable files in skipped_files. Do not retry the same path.',
      },
    );
    const data = response.data;
    if (Array.isArray(data)) {
      throw new GitHubError(
        'invalid_input',
        `"${path}" is a directory, not a file.`,
        'Provide the full path to a file, as listed by list_changed_files.',
      );
    }
    if (data.type !== 'file') {
      throw new GitHubError(
        'unprocessable',
        `"${path}" is a ${data.type}, not a regular file.`,
        'Only regular text files are supported. Skip this entry and note it in skipped_files.',
      );
    }
    if (typeof data.content !== 'string' || data.encoding !== 'base64') {
      throw new GitHubError(
        'payload_too_large',
        `GitHub did not return inline content for "${path}" (${data.size} bytes).`,
        'The file may be too large for the contents API. Use get_pr_diff for this file instead, or note it in skipped_files.',
      );
    }
    const buffer = Buffer.from(data.content, 'base64');
    if (buffer.includes(0)) {
      throw new GitHubError(
        'payload_too_large',
        `"${path}" appears to be a binary file.`,
        'Binary files cannot be reviewed as text. Skip it and list it in skipped_files.',
      );
    }
    return { content: buffer.toString('utf8'), sizeBytes: data.size };
  }

  async listChecks(owner: string, repo: string, headSha: string): Promise<CiCheck[]> {
    const response = await this.wrap(
      'fetch check runs',
      () => this.octokit.rest.checks.listForRef({ owner, repo, ref: headSha, per_page: 100 }),
      {
        forbidden:
          'Fine-grained personal access tokens cannot read the Checks API (GitHub has no Checks permission for them). Use Actions: read and Commit statuses: read for CI data, or a GitHub App installation token / classic token with the repo scope.',
      },
    );
    return response.data.check_runs.map((run) => ({
      name: run.name,
      source: 'check_run' as const,
      status: run.status,
      conclusion: run.conclusion ?? null,
      url: run.html_url ?? run.details_url ?? null,
    }));
  }

  async listWorkflowRuns(owner: string, repo: string, headSha: string): Promise<CiCheck[]> {
    const response = await this.wrap(
      'fetch Actions workflow runs',
      () =>
        this.octokit.rest.actions.listWorkflowRunsForRepo({
          owner,
          repo,
          head_sha: headSha,
          per_page: 100,
        }),
      {
        forbidden:
          'Fine-grained tokens need Actions: read on this repository to list GitHub Actions workflow runs. Add Actions: read to GITHUB_TOKEN.',
      },
    );
    return response.data.workflow_runs.map((run) => ({
      name: run.name ?? `workflow ${run.workflow_id}`,
      source: 'workflow_run' as const,
      status: run.status ?? 'unknown',
      conclusion: run.conclusion ?? null,
      url: run.html_url ?? null,
    }));
  }

  async getCommitStatuses(owner: string, repo: string, headSha: string): Promise<CiCheck[]> {
    const response = await this.wrap('fetch commit statuses', () =>
      this.octokit.rest.repos.getCombinedStatusForRef({
        owner,
        repo,
        ref: headSha,
        per_page: 100,
      }),
    );
    return response.data.statuses.map((status) => ({
      name: status.context,
      source: 'commit_status' as const,
      status: status.state === 'pending' ? 'pending' : 'completed',
      conclusion: status.state === 'pending' ? null : status.state,
      url: status.target_url ?? null,
    }));
  }

  async createReview(input: CreateReviewInput): Promise<CreatedReview> {
    const response = await this.wrap(
      'post the review',
      () =>
        this.octokit.rest.pulls.createReview({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.pullNumber,
          commit_id: input.commitId,
          event: input.event,
          body: input.body,
          comments: input.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: 'RIGHT' as const,
            body: comment.body,
          })),
        }),
      {
        forbidden:
          'Posting reviews requires a fine-grained token with Pull requests: write on this repository. Update the token permissions and try again.',
        unprocessable:
          'GitHub rejected the review (HTTP 422). A comment line may not be part of the PR diff, the PR may be closed or locked, or the review body and comments may be empty.',
      },
    );
    return {
      id: response.data.id,
      url: response.data.html_url,
      state: response.data.state,
    };
  }
}

export type { ToolErrorCode };
