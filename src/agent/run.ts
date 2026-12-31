import { fileURLToPath } from 'node:url';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createMCPClient, type MCPClient, type MCPTransport } from '@ai-sdk/mcp';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateText, stepCountIs, type LanguageModel, type ToolSet } from 'ai';
import type { AgentConfig } from '../config.js';
import { buildReviewPrompt, buildSystemPrompt } from './prompts.js';
import type { ParsedPrUrl } from './pr-url.js';

/** Tools the review model is allowed to see. `post_review` is never exposed to the model. */
export const READ_ONLY_TOOL_NAMES = [
  'get_pr_metadata',
  'list_changed_files',
  'get_pr_diff',
  'get_file_at_ref',
  'get_ci_status',
] as const;

export type AgentErrorCode = 'timeout' | 'mcp_unavailable' | 'model_error' | 'no_output';

export class AgentError extends Error {
  readonly code: AgentErrorCode;

  constructor(code: AgentErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgentError';
    this.code = code;
  }
}

export interface AgentToolCall {
  name: string;
  input: unknown;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface RunReviewOptions {
  config: AgentConfig;
  pr: ParsedPrUrl;
  /** Override the language model (used by tests). */
  model?: LanguageModel;
  /** Extra environment variables passed to the spawned MCP server process. */
  serverEnv?: Record<string, string | undefined>;
  /** Called after each tool call completes, for progress logging. */
  onToolCall?: (call: AgentToolCall) => void;
}

export interface RunReviewResult {
  text: string;
  steps: number;
  toolCalls: AgentToolCall[];
  usage: AgentUsage;
  durationMs: number;
  finishReason: string;
  serverInstructions: string | undefined;
}

export const MARKDOWN_OUTPUT_FORMAT = `Respond with a Markdown review only, with no preamble:
## Summary
One short paragraph describing what the PR does and the overall verdict.
## Findings
For each finding (most severe first):
### [severity/category] Short title
- Location: \`path/to/file.ts:42\` (use "PR-wide" when line is not applicable)
- Confidence: high | medium | low
Explanation grounded in the diff.
**Suggestion:** concrete fix, or "No suggestion".
If there are no findings, write "No significant issues found." under this heading.
## Skipped files
Comma-separated list of skipped paths, or "None".`;

function resolveServerEntry(): string {
  const relative = import.meta.url.endsWith('.ts')
    ? '../mcp-server/index.ts'
    : '../mcp-server/index.js';
  return fileURLToPath(new URL(relative, import.meta.url));
}

function resolveTsxCli(): string {
  return fileURLToPath(import.meta.resolve('tsx/cli'));
}

export function createAgentLanguageModel(config: AgentConfig): LanguageModel {
  const google = createGoogleGenerativeAI({ apiKey: config.llmApiKey });
  return google(config.llmModel);
}

function buildServerEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string | undefined> = { ...process.env, ...overrides };
  // Never let the review model's server process hold an approval token.
  if (!('APPROVAL_TOKEN' in overrides)) delete env.APPROVAL_TOKEN;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

/**
 * Spawns the MCP server over stdio with the same runtime (Node + tsx) that
 * runs the CLI, so it works without a build step and on Windows.
 */
export function createReviewTransport(
  overrides: Record<string, string | undefined> = {},
): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [resolveTsxCli(), resolveServerEntry()],
    env: buildServerEnv(overrides),
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stderr: 'inherit',
  });
}

/**
 * Keeps only the allowlisted read-only tools. `post_review` exists on the MCP
 * server but is deliberately never exposed to the model.
 */
export function filterReadOnlyTools(tools: ToolSet): ToolSet {
  const filtered: ToolSet = {};
  const missing: string[] = [];
  for (const name of READ_ONLY_TOOL_NAMES) {
    const tool = tools[name];
    if (tool) filtered[name] = tool;
    else missing.push(name);
  }
  if (missing.length > 0) {
    throw new AgentError(
      'mcp_unavailable',
      `The MCP server is missing required read-only tools: ${missing.join(', ')}.`,
    );
  }
  return filtered;
}

export async function runReview(options: RunReviewOptions): Promise<RunReviewResult> {
  const { config, pr } = options;
  const startedAt = Date.now();
  const model = options.model ?? createAgentLanguageModel(config);

  let mcpClient: MCPClient | undefined;
  let serverInstructions: string | undefined;
  let tools: ToolSet;
  try {
    const transport = createReviewTransport(options.serverEnv);
    mcpClient = await createMCPClient({
      transport: transport as unknown as MCPTransport,
      clientName: 'code-review-agent',
      version: '0.1.0',
      initializationOptions: { timeout: 15_000 },
    });
    serverInstructions = mcpClient.instructions;
    tools = filterReadOnlyTools(await mcpClient.tools());
  } catch (error) {
    await mcpClient?.close().catch(() => undefined);
    if (error instanceof AgentError) throw error;
    throw new AgentError(
      'mcp_unavailable',
      `Could not start the GitHub MCP server: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const toolCalls: AgentToolCall[] = [];
  const signal = AbortSignal.timeout(config.timeoutMs);

  try {
    const result = await generateText({
      model,
      system: buildSystemPrompt(MARKDOWN_OUTPUT_FORMAT, serverInstructions),
      prompt: buildReviewPrompt(pr),
      tools,
      stopWhen: stepCountIs(config.maxSteps),
      maxOutputTokens: config.maxOutputTokens,
      abortSignal: signal,
      onStepFinish: (step) => {
        for (const call of step.toolCalls) {
          const recorded: AgentToolCall = { name: call.toolName, input: call.input };
          toolCalls.push(recorded);
          options.onToolCall?.(recorded);
        }
      },
    });

    if (signal.aborted) {
      throw new AgentError('timeout', `Agent run exceeded the ${config.timeoutMs} ms timeout.`);
    }

    if (result.text.trim() === '') {
      throw new AgentError(
        'no_output',
        'The model returned an empty review. Try again, or check the model configuration.',
      );
    }

    const usage = result.totalUsage ?? result.usage;
    return {
      text: result.text,
      steps: result.steps.length,
      toolCalls,
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        totalTokens: usage.totalTokens ?? 0,
      },
      durationMs: Date.now() - startedAt,
      finishReason: result.finishReason,
      serverInstructions,
    };
  } catch (error) {
    if (error instanceof AgentError) throw error;
    if (signal.aborted) {
      throw new AgentError('timeout', `Agent run exceeded the ${config.timeoutMs} ms timeout.`, {
        cause: error,
      });
    }
    throw new AgentError(
      'model_error',
      `The language model call failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    await mcpClient?.close().catch(() => undefined);
  }
}
