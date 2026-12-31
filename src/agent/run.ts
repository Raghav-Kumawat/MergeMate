import { fileURLToPath } from 'node:url';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createMCPClient, type MCPClient, type MCPTransport } from '@ai-sdk/mcp';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  stepCountIs,
  TypeValidationError,
  type LanguageModel,
  type ToolSet,
} from 'ai';
import { ZodError } from 'zod';
import type { AgentConfig } from '../config.js';
import {
  buildReviewPrompt,
  buildSelfCheckPrompt,
  buildSystemPrompt,
  SELF_CHECK_OUTPUT_FORMAT,
  SELF_CHECK_RULES,
  STRUCTURED_OUTPUT_FORMAT,
  wrapUntrusted,
} from './prompts.js';
import type { ParsedPrUrl } from './pr-url.js';
import { ReviewSchema, type Review } from './schema.js';

/** Tools the review model is allowed to see. `post_review` is never exposed to the model. */
export const READ_ONLY_TOOL_NAMES = [
  'get_pr_metadata',
  'list_changed_files',
  'get_pr_diff',
  'get_file_at_ref',
  'get_ci_status',
] as const;

export type AgentErrorCode =
  'timeout' | 'mcp_unavailable' | 'model_error' | 'no_output' | 'max_steps' | 'invalid_output';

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

export interface EvidenceEntry {
  toolName: string;
  text: string;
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
  review: Review;
  /** Number of exploration LLM steps (bounded by AGENT_MAX_STEPS). */
  steps: number;
  toolCalls: AgentToolCall[];
  usage: AgentUsage;
  durationMs: number;
  explorationAttempts: number;
  selfCheckAttempts: number;
  serverInstructions: string | undefined;
}

/** Internal marker for "the model produced output we could not parse/validate". */
class OutputValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OutputValidationError';
  }
}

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

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

export interface DuplicateCallGuard {
  tools: ToolSet;
  /** True once the model has repeated an identical tool call (same tool and arguments). */
  duplicated: () => boolean;
}

/**
 * Wraps read-only tools so identical calls (same tool and same arguments) are
 * not forwarded to the MCP server twice. The model gets a structured
 * `duplicate_tool_call` error instead, and the caller can stop offering tools
 * for the next step so the model finishes with the evidence it already has.
 */
export function guardDuplicateToolCalls(tools: ToolSet): DuplicateCallGuard {
  let duplicate = false;
  const seen = new Set<string>();
  const guarded: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const originalExecute = tool.execute;
    if (typeof originalExecute !== 'function') {
      guarded[name] = tool;
      continue;
    }
    guarded[name] = {
      ...tool,
      execute: async (input, options) => {
        const key = `${name}:${stableStringify(input)}`;
        if (seen.has(key)) {
          duplicate = true;
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: {
                    code: 'duplicate_tool_call',
                    message: `You already called ${name} with these exact arguments.`,
                    hint: 'Reuse the earlier tool result. Do not repeat identical calls; finish the review with the information you already have.',
                  },
                }),
              },
            ],
          };
        }
        seen.add(key);
        return originalExecute(input, options);
      },
    } as ToolSet[string];
  }
  return { tools: guarded, duplicated: () => duplicate };
}

function contentBlocksToText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const text = contentBlocksToText(item);
      if (text !== null) parts.push(text);
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string' && (obj.type === 'text' || obj.type === undefined)) {
      return obj.text;
    }
    if (obj.type === 'content' && 'value' in obj) return contentBlocksToText(obj.value);
    if ('value' in obj) return contentBlocksToText(obj.value);
  }
  return null;
}

/** Pulls the text out of an MCP/AI SDK tool result output for the evidence bundle. */
export function extractToolOutputText(output: unknown): string {
  const text = contentBlocksToText(output);
  if (text !== null) return text;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

export const MAX_EVIDENCE_CHARS = 60_000;
export const MAX_EVIDENCE_ENTRY_CHARS = 20_000;

/** Joins tool results into a size-bounded evidence bundle for the self-check pass. */
export function buildEvidenceBundle(
  entries: EvidenceEntry[],
  maxChars = MAX_EVIDENCE_CHARS,
): string {
  if (entries.length === 0) return '(no tool results recorded)';
  const chunks: string[] = [];
  let used = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry) continue;
    const header = `### Tool result ${index + 1}: ${entry.toolName}\n`;
    const remaining = maxChars - used - header.length;
    if (remaining <= 120) {
      chunks.push(
        `[... evidence truncated, ${entries.length - index} more tool results omitted ...]`,
      );
      break;
    }
    const perEntryCap = Math.min(MAX_EVIDENCE_ENTRY_CHARS, remaining);
    let body = entry.text;
    let entryTruncated = false;
    if (body.length > perEntryCap) {
      body = body.slice(0, perEntryCap);
      entryTruncated = true;
    }
    const marker = entryTruncated
      ? `\n[... tool result truncated, ${entry.text.length - body.length} more characters ...]`
      : '';
    chunks.push(`${header}${body}${marker}`);
    used += header.length + body.length + marker.length;
    if (used >= maxChars) {
      const omitted = entries.length - index - 1;
      if (omitted > 0) {
        chunks.push(`[... evidence truncated, ${omitted} more tool results omitted ...]`);
      }
      break;
    }
  }
  return chunks.join('\n\n');
}

/**
 * Races a promise against an abort signal, so the overall run timeout is
 * enforced even if a provider (or test double) does not settle on abort.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function isOutputValidationError(error: unknown): boolean {
  return (
    NoObjectGeneratedError.isInstance(error) ||
    NoOutputGeneratedError.isInstance(error) ||
    error instanceof TypeValidationError ||
    error instanceof ZodError
  );
}

function describeOutputError(error: unknown): string {
  if (NoObjectGeneratedError.isInstance(error)) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
    return `The model output did not match the review schema${cause}.`;
  }
  if (NoOutputGeneratedError.isInstance(error)) {
    return 'The model finished without producing a structured review.';
  }
  return error instanceof Error ? error.message : String(error);
}

function previousOutputSnippet(error: unknown): string | null {
  if (NoObjectGeneratedError.isInstance(error) && error.text && error.text.trim() !== '') {
    return error.text;
  }
  return null;
}

export async function runReview(options: RunReviewOptions): Promise<RunReviewResult> {
  const { config, pr } = options;
  const startedAt = Date.now();
  const model = options.model ?? createAgentLanguageModel(config);
  const signal = AbortSignal.timeout(config.timeoutMs);

  const timeoutError = (cause?: unknown) =>
    new AgentError('timeout', `Agent run exceeded the ${config.timeoutMs} ms timeout.`, { cause });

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

  const usage: AgentUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const addUsage = (stepUsage: {
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    totalTokens?: number | undefined;
  }) => {
    const input = stepUsage.inputTokens ?? 0;
    const output = stepUsage.outputTokens ?? 0;
    usage.inputTokens += input;
    usage.outputTokens += output;
    usage.totalTokens += stepUsage.totalTokens ?? input + output;
  };

  const toolCalls: AgentToolCall[] = [];
  const evidence: EvidenceEntry[] = [];
  let steps = 0;

  try {
    const explorationSystem = buildSystemPrompt(STRUCTURED_OUTPUT_FORMAT, serverInstructions);
    const callGuard = guardDuplicateToolCalls(tools);

    const runExplorationAttempt = async (
      attempt: number,
      previousError?: unknown,
    ): Promise<Review> => {
      const remainingSteps = config.maxSteps - steps;
      if (remainingSteps <= 0) {
        throw new AgentError(
          'max_steps',
          `The model reached the AGENT_MAX_STEPS limit (${config.maxSteps}) before finishing its review.`,
        );
      }
      const stepsBefore = steps;
      let prompt = buildReviewPrompt(pr);
      if (attempt > 1 && previousError !== undefined) {
        const snippet = previousOutputSnippet(previousError);
        const previous = snippet
          ? `\n\nYour previous answer could not be parsed:\n${wrapUntrusted('previous_output', snippet.slice(0, 8_000))}`
          : '';
        prompt += `\n\nYour previous answer could not be used: ${describeOutputError(previousError)}${previous}\nReturn a valid structured review now, without any extra text.`;
      }

      try {
        const result = await raceAbort(
          generateText({
            model,
            system: explorationSystem,
            prompt,
            tools: callGuard.tools,
            output: Output.object({ schema: ReviewSchema }),
            stopWhen: stepCountIs(remainingSteps),
            maxOutputTokens: config.maxOutputTokens,
            abortSignal: signal,
            // If the model repeats an identical tool call, stop offering tools
            // so it finishes the review from the evidence it already gathered.
            prepareStep: () => (callGuard.duplicated() ? { toolChoice: 'none' } : {}),
            onStepFinish: (step) => {
              steps += 1;
              addUsage(step.usage);
              for (const call of step.toolCalls) {
                const recorded: AgentToolCall = { name: call.toolName, input: call.input };
                toolCalls.push(recorded);
                options.onToolCall?.(recorded);
              }
              for (const toolResult of step.toolResults) {
                evidence.push({
                  toolName: toolResult.toolName,
                  text: extractToolOutputText(toolResult.output),
                });
              }
            },
          }),
          signal,
        );

        if (result.finishReason === 'tool-calls') {
          throw new AgentError(
            'max_steps',
            `The model reached the AGENT_MAX_STEPS limit (${config.maxSteps}) while still calling tools, so no review was produced.`,
          );
        }
        if (signal.aborted) throw timeoutError();

        const parsed = ReviewSchema.safeParse(result.output);
        if (!parsed.success) {
          throw new OutputValidationError(
            `The structured review failed validation: ${parsed.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
          );
        }
        return parsed.data;
      } catch (error) {
        if (error instanceof AgentError) throw error;
        if (signal.aborted) throw timeoutError(error);
        if (isOutputValidationError(error)) {
          const stepsUsed = steps - stepsBefore;
          if (stepsUsed >= remainingSteps && steps >= config.maxSteps) {
            throw new AgentError(
              'max_steps',
              `The model reached the AGENT_MAX_STEPS limit (${config.maxSteps}) before producing a valid structured review.`,
            );
          }
          throw new OutputValidationError(describeOutputError(error), { cause: error });
        }
        throw new AgentError(
          'model_error',
          `The language model call failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    };

    let draft: Review | undefined;
    let explorationAttempts = 0;
    let lastExplorationError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      explorationAttempts = attempt;
      try {
        draft = await runExplorationAttempt(attempt, lastExplorationError);
        break;
      } catch (error) {
        if (!(error instanceof OutputValidationError)) throw error;
        lastExplorationError = error.cause ?? error;
        if (attempt === 2) {
          throw new AgentError(
            'invalid_output',
            `The model did not return a valid structured review after 2 attempts: ${error.message}`,
            { cause: error },
          );
        }
      }
    }
    if (!draft) {
      throw new AgentError('invalid_output', 'The model did not return a structured review.');
    }

    const evidenceText = buildEvidenceBundle(evidence);
    const initialSelfCheckPrompt = buildSelfCheckPrompt({
      prUrl: pr.url,
      draft,
      evidence: evidenceText,
    });
    const selfCheckSystem = `${SELF_CHECK_RULES}\n\n## Output format\n${SELF_CHECK_OUTPUT_FORMAT}`;

    const runSelfCheckAttempt = async (
      attempt: number,
      previousError?: unknown,
    ): Promise<Review> => {
      if (signal.aborted) throw timeoutError();
      let prompt = initialSelfCheckPrompt;
      if (attempt > 1 && previousError !== undefined) {
        const snippet = previousOutputSnippet(previousError);
        const previous = snippet
          ? `\n\nYour previous answer could not be parsed:\n${wrapUntrusted('previous_output', snippet.slice(0, 8_000))}`
          : '';
        prompt += `\n\nYour previous answer could not be used: ${describeOutputError(previousError)}${previous}. Return only a corrected JSON object matching the schema.`;
      }
      try {
        const result = await raceAbort(
          generateText({
            model,
            system: selfCheckSystem,
            prompt,
            output: Output.object({ schema: ReviewSchema }),
            maxOutputTokens: config.maxOutputTokens,
            abortSignal: signal,
            onStepFinish: (step) => addUsage(step.usage),
          }),
          signal,
        );
        if (signal.aborted) throw timeoutError();
        const parsed = ReviewSchema.safeParse(result.output);
        if (!parsed.success) {
          throw new OutputValidationError(
            `The self-checked review failed validation: ${parsed.error.issues
              .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
              .join('; ')}`,
          );
        }
        return parsed.data;
      } catch (error) {
        if (error instanceof AgentError) throw error;
        if (signal.aborted) throw timeoutError(error);
        if (isOutputValidationError(error)) {
          throw new OutputValidationError(describeOutputError(error), { cause: error });
        }
        throw new AgentError(
          'model_error',
          `The self-check model call failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    };

    let review: Review | undefined;
    let selfCheckAttempts = 0;
    let lastSelfCheckError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      selfCheckAttempts = attempt;
      try {
        review = await runSelfCheckAttempt(attempt, lastSelfCheckError);
        break;
      } catch (error) {
        if (!(error instanceof OutputValidationError)) throw error;
        lastSelfCheckError = error.cause ?? error;
        if (attempt === 2) {
          throw new AgentError(
            'invalid_output',
            `The self-check pass did not return a valid structured review after 2 attempts: ${error.message}`,
            { cause: error },
          );
        }
      }
    }
    if (!review) {
      throw new AgentError('invalid_output', 'The self-check pass did not return a review.');
    }

    return {
      review,
      steps,
      toolCalls,
      usage,
      durationMs: Date.now() - startedAt,
      explorationAttempts,
      selfCheckAttempts,
      serverInstructions,
    };
  } finally {
    await mcpClient?.close().catch(() => undefined);
  }
}
