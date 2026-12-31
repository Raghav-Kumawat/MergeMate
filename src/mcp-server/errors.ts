export type ToolErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'payload_too_large'
  | 'unprocessable'
  | 'github_unavailable'
  | 'dry_run_blocked'
  | 'approval_required'
  | 'unknown_error';

export interface ToolErrorPayload {
  error: {
    code: ToolErrorCode;
    message: string;
    hint: string;
  };
}

/**
 * Domain error thrown by GitHub client implementations. Tool handlers convert it
 * into a structured `isError: true` MCP result with a recovery hint.
 */
export class GitHubError extends Error {
  readonly code: ToolErrorCode;
  readonly hint: string;
  readonly status: number | undefined;

  constructor(code: ToolErrorCode, message: string, hint: string, status?: number) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.hint = hint;
    this.status = status;
  }
}

export function errorPayload(code: ToolErrorCode, message: string, hint: string): ToolErrorPayload {
  return { error: { code, message, hint } };
}

interface HttpLikeError {
  status: number;
  message: string;
  response?: {
    headers?: Record<string, unknown>;
    data?: unknown;
  };
}

export function isHttpLikeError(error: unknown): error is HttpLikeError {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { status?: unknown }).status === 'number' &&
    typeof (error as { message?: unknown }).message === 'string'
  );
}
