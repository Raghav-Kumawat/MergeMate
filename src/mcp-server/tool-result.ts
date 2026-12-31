import { ZodError } from 'zod';
import { errorPayload, GitHubError, type ToolErrorCode } from './errors.js';

export type ToolSuccess<T extends Record<string, unknown>> = {
  structuredContent: T;
  content: { type: 'text'; text: string }[];
  isError?: false;
};

export type ToolFailure = {
  isError: true;
  content: { type: 'text'; text: string }[];
};

export type ToolResult<T extends Record<string, unknown>> = ToolSuccess<T> | ToolFailure;

/** Builds a successful MCP tool result carrying both structured content and a JSON text mirror. */
export function ok<T extends Record<string, unknown>>(data: T): ToolSuccess<T> {
  return {
    structuredContent: data,
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

/** Builds a structured MCP tool error result (never throws to the model). */
export function err(code: ToolErrorCode, message: string, hint: string): ToolFailure {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(errorPayload(code, message, hint)) }],
  };
}

export function errFromError(error: unknown): ToolFailure {
  if (error instanceof GitHubError) {
    return err(error.code, error.message, error.hint);
  }
  if (error instanceof ZodError) {
    const details = error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return err(
      'invalid_input',
      `Invalid tool input: ${details}`,
      'Fix the arguments to match the tool input schema and call the tool again.',
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return err(
    'unknown_error',
    `Unexpected tool failure: ${message}`,
    'This is likely a bug in the MCP server. Do not retry in a loop; surface the problem to the user.',
  );
}

/** Runs a tool handler body and converts any thrown error into an `isError: true` result. */
export async function runTool<T extends Record<string, unknown>>(
  fn: () => Promise<ToolResult<T>>,
): Promise<ToolResult<T>> {
  try {
    return await fn();
  } catch (error) {
    return errFromError(error);
  }
}
