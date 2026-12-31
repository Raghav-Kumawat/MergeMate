import { createMCPClient, type MCPClient, type MCPTransport } from '@ai-sdk/mcp';
import type { AgentConfig } from '../config.js';
import { splitUnifiedDiff } from '../mcp-server/diff.js';
import type { ParsedPrUrl } from './pr-url.js';
import { createReviewTransport } from './run.js';
import type { Finding, Review } from './schema.js';

export const REVIEW_EVENTS = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const;
export type ReviewEvent = (typeof REVIEW_EVENTS)[number];

export const MAX_INLINE_COMMENTS = 50;
export const MAX_COMMENT_BODY_CHARS = 4_000;
export const MAX_REVIEW_BODY_CHARS = 30_000;

export type PostingErrorCode =
  | 'dry_run_blocked'
  | 'approval_required'
  | 'mcp_unavailable'
  | 'mcp_tool_error'
  | 'unexpected_response';

export class PostingError extends Error {
  readonly code: PostingErrorCode | string;
  readonly hint: string | undefined;

  constructor(code: PostingErrorCode | string, message: string, hint?: string) {
    super(message);
    this.name = 'PostingError';
    this.code = code;
    this.hint = hint;
  }
}

export interface ReviewCommentPayload {
  path: string;
  line: number;
  body: string;
}

export interface ReviewPostPayload {
  body: string;
  comments: ReviewCommentPayload[];
  /** Findings that could not be anchored to a diff line and were moved into the body. */
  unattached: Finding[];
}

export interface PostReviewResponse {
  review_id: number;
  url: string;
  state: string;
  event: ReviewEvent;
  commit_id: string;
  comments_posted: number;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n\n… (truncated)';
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

/**
 * Maps each file in a unified diff to the right-side (new file) line numbers
 * that appear in its hunks: added lines and context lines. Lines not in the
 * map cannot be used as GitHub review comment anchors.
 */
export function parseRightSideLines(diff: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  for (const section of splitUnifiedDiff(diff)) {
    let file = section.file;
    if (!file) {
      const plusLine = section.text.split('\n').find((line) => line.startsWith('+++ b/'));
      if (plusLine) file = plusLine.slice('+++ b/'.length).trim();
    }
    if (!file) continue;

    let inHunk = false;
    let newLine = 0;
    for (const line of section.text.split('\n')) {
      if (line.startsWith('@@')) {
        const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (match) {
          newLine = Number(match[1]);
          inHunk = true;
        }
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith('+') || line.startsWith(' ')) {
        let lines = result.get(file);
        if (!lines) {
          lines = new Set<number>();
          result.set(file, lines);
        }
        lines.add(newLine);
        newLine += 1;
      } else if (line.startsWith('-')) {
        // Deleted line: does not exist on the right side.
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" marker.
      }
      // An empty line is usually the trailing split artifact; ignore it.
    }
  }
  return result;
}

function formatCommentBody(finding: Finding): string {
  const parts = [
    `**${finding.severity.toUpperCase()} · ${finding.category}** — ${finding.title}`,
    finding.explanation.trim(),
  ];
  if (finding.suggestion !== null && finding.suggestion.trim() !== '') {
    parts.push(`**Suggestion:** ${finding.suggestion.trim()}`);
  }
  parts.push(`_Confidence: ${finding.confidence}_`);
  return truncateText(parts.join('\n\n'), MAX_COMMENT_BODY_CHARS);
}

function formatUnattachedFinding(finding: Finding): string {
  const location =
    finding.line === null ? `${finding.file} (PR-wide)` : `${finding.file}:${finding.line}`;
  let item = `- **${location}** [${finding.severity}/${finding.category}] **${finding.title}** — ${finding.explanation.trim()}`;
  if (finding.suggestion !== null && finding.suggestion.trim() !== '') {
    item += ` Suggestion: ${finding.suggestion.trim()}`;
  }
  return item;
}

/**
 * Builds the GitHub review payload. Findings whose line is anchored on a
 * right-side line present in the diff become inline comments; everything else
 * is kept in the review body so no finding is silently dropped.
 */
export function buildReviewPostPayload(
  review: Review,
  rightSideLines: Map<string, Set<number>>,
): ReviewPostPayload {
  const comments: ReviewCommentPayload[] = [];
  const unattached: Finding[] = [];
  for (const finding of review.findings) {
    const lines = finding.line === null ? undefined : rightSideLines.get(finding.file);
    if (
      finding.line !== null &&
      lines?.has(finding.line) &&
      comments.length < MAX_INLINE_COMMENTS
    ) {
      comments.push({
        path: finding.file,
        line: finding.line,
        body: formatCommentBody(finding),
      });
    } else {
      unattached.push(finding);
    }
  }

  const parts: string[] = [review.summary.trim()];
  if (unattached.length > 0) {
    parts.push(
      ['### Findings not attached to a diff line', ...unattached.map(formatUnattachedFinding)].join(
        '\n',
      ),
    );
  }
  if (review.skipped_files.length > 0) {
    parts.push(`Skipped files: ${review.skipped_files.join(', ')}`);
  }
  return {
    body: truncateText(parts.join('\n\n'), MAX_REVIEW_BODY_CHARS),
    comments,
    unattached,
  };
}

interface ToolEnvelope {
  isError: boolean;
  payload: unknown;
}

function parseToolResult(result: unknown): ToolEnvelope {
  const raw = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  const isError = raw.isError === true;
  if (raw.structuredContent !== undefined && raw.structuredContent !== null) {
    return { isError, payload: raw.structuredContent };
  }
  const text = (raw.content ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('\n');
  try {
    return { isError, payload: JSON.parse(text) as unknown };
  } catch {
    return { isError, payload: text };
  }
}

async function callToolJson(
  client: MCPClient,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = parseToolResult(await client.callTool({ name, arguments: args }));
  const payload = result.payload;
  const record =
    typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : { value: payload };
  const error = record.error as { code?: string; message?: string; hint?: string } | undefined;
  if (result.isError || error !== undefined) {
    throw new PostingError(
      error?.code ?? 'mcp_tool_error',
      error?.message ?? `MCP tool ${name} failed.`,
      error?.hint,
    );
  }
  return record;
}

export interface PostReviewOptions {
  config: AgentConfig;
  pr: ParsedPrUrl;
  review: Review;
  event: ReviewEvent;
  /** Token generated by the CLI after interactive human approval. Never logged. */
  approvalToken: string;
  /** Extra environment for the spawned MCP server (used by tests/fixtures). */
  serverEnv?: Record<string, string | undefined>;
}

/**
 * Second MCP session with write credentials. The CLI calls this only after a
 * human confirms interactively; the review model's MCP session never receives
 * the approval token and never sees post_review.
 */
export async function postReviewToGitHub(
  options: PostReviewOptions,
): Promise<{ response: PostReviewResponse; payload: ReviewPostPayload }> {
  const { config, pr, review, event, approvalToken, serverEnv } = options;
  if (config.dryRun) {
    throw new PostingError(
      'dry_run_blocked',
      'Refusing to post: DRY_RUN is not set to "false".',
      'Read-only mode is the default. Set DRY_RUN=false in the environment and run with --post again.',
    );
  }
  if (approvalToken.trim() === '') {
    throw new PostingError(
      'approval_required',
      'Refusing to post without a CLI-generated approval token.',
      'Run the CLI with --post and confirm the prompt interactively.',
    );
  }

  let mcpClient: MCPClient | undefined;
  try {
    try {
      const transport = createReviewTransport({
        ...serverEnv,
        // Posting targets GitHub by default even if the review session used a
        // fixture; tests can still inject a fixture through serverEnv.
        MCP_GITHUB_SOURCE: serverEnv?.MCP_GITHUB_SOURCE ?? 'octokit',
        APPROVAL_TOKEN: approvalToken,
      });
      mcpClient = await createMCPClient({
        transport: transport as unknown as MCPTransport,
        clientName: 'code-review-agent-poster',
        version: '0.1.0',
        initializationOptions: { timeout: 15_000 },
      });
    } catch (error) {
      throw new PostingError(
        'mcp_unavailable',
        `Could not start the GitHub MCP server for posting: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const baseArgs = { owner: pr.owner, repo: pr.repo, pull_number: pr.pullNumber };

    // Validate anchors against per-file diffs so large combined diffs that were
    // truncated for the model do not turn valid lines into body-only text.
    const rightSideLines = new Map<string, Set<number>>();
    const filesWithAnchoredFindings = [
      ...new Set(
        review.findings.filter((finding) => finding.line !== null).map((finding) => finding.file),
      ),
    ];
    if (filesWithAnchoredFindings.length > 0) {
      let changedFiles: Set<string> | null = null;
      try {
        const listed = await callToolJson(mcpClient, 'list_changed_files', baseArgs);
        const files = Array.isArray(listed.files) ? listed.files : [];
        changedFiles = new Set(
          files
            .map((file) =>
              typeof file === 'object' && file !== null
                ? (file as { filename?: unknown }).filename
                : undefined,
            )
            .filter((name): name is string => typeof name === 'string'),
        );
      } catch {
        // Without the changed-file list we cannot validate anchors; keep every
        // finding in the review body instead of failing the post.
        changedFiles = new Set();
      }
      for (const file of filesWithAnchoredFindings) {
        if (!changedFiles.has(file)) continue;
        try {
          const diffPayload = await callToolJson(mcpClient, 'get_pr_diff', { ...baseArgs, file });
          const parsed = parseRightSideLines(
            typeof diffPayload.diff === 'string' ? diffPayload.diff : '',
          );
          for (const [path, lines] of parsed) {
            let merged = rightSideLines.get(path);
            if (!merged) {
              merged = new Set<number>();
              rightSideLines.set(path, merged);
            }
            for (const line of lines) merged.add(line);
          }
        } catch {
          // File diff unavailable (binary or too large): fall back to body text.
        }
      }
    }

    const payload = buildReviewPostPayload(review, rightSideLines);
    const posted = await callToolJson(mcpClient, 'post_review', {
      ...baseArgs,
      event,
      body: payload.body,
      comments: payload.comments,
      approval_token: approvalToken,
    });

    if (typeof posted.review_id !== 'number' || typeof posted.url !== 'string') {
      throw new PostingError('unexpected_response', 'post_review returned an unexpected response.');
    }
    return {
      response: posted as unknown as PostReviewResponse,
      payload,
    };
  } finally {
    await mcpClient?.close().catch(() => undefined);
  }
}
