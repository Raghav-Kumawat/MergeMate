export interface PullRequestRef {
  owner: string;
  repo: string;
  pullNumber: number;
}

export interface PullRequestMetadata {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  state: string;
  draft: boolean;
  url: string;
  labels: string[];
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChangedFile {
  filename: string;
  previousFilename: string | null;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
}

export interface FileAtRef {
  content: string;
  sizeBytes: number;
}

export type CiCheckSource = 'check_run' | 'workflow_run' | 'commit_status';

export interface CiCheck {
  name: string;
  source: CiCheckSource;
  /** Normalised status: queued | in_progress | completed | pending. */
  status: string;
  /** Normalised conclusion: success | failure | neutral | cancelled | skipped | timed_out | action_required | stale | error | null. */
  conclusion: string | null;
  url: string | null;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface ReviewCommentInput {
  path: string;
  line: number;
  body: string;
}

export interface CreateReviewInput {
  owner: string;
  repo: string;
  pullNumber: number;
  commitId: string;
  event: ReviewEvent;
  body: string;
  comments: ReviewCommentInput[];
}

export interface CreatedReview {
  id: number;
  url: string;
  state: string;
}

/**
 * Data-access boundary for the MCP tools. Two implementations exist:
 * Octokit (real GitHub) and Fixture (offline evals / tests).
 */
export interface GitHubClient {
  getPullRequest(ref: PullRequestRef): Promise<PullRequestMetadata>;
  listPullRequestFiles(ref: PullRequestRef): Promise<ChangedFile[]>;
  getPullRequestDiff(ref: PullRequestRef): Promise<string>;
  getFileAtRef(owner: string, repo: string, path: string, ref: string): Promise<FileAtRef>;
  listChecks(owner: string, repo: string, headSha: string): Promise<CiCheck[]>;
  /** GitHub Actions workflow runs for the head commit (fallback when Checks API is unavailable). */
  listWorkflowRuns(owner: string, repo: string, headSha: string): Promise<CiCheck[]>;
  getCommitStatuses(owner: string, repo: string, headSha: string): Promise<CiCheck[]>;
  createReview(input: CreateReviewInput): Promise<CreatedReview>;
}
