import dotenv from 'dotenv';
import { z } from 'zod';

let envLoaded = false;

export function ensureEnvLoaded(): void {
  if (!envLoaded) {
    dotenv.config({ quiet: true });
    envLoaded = true;
  }
}

const positiveIntFromEnv = (defaultValue: number) =>
  z.preprocess(
    (val) => (val === undefined || val === '' ? defaultValue : val),
    z.coerce.number().int().positive(),
  );

const dryRunFromEnv = z.preprocess(
  (val) => (val === undefined || val === '' ? 'true' : String(val)),
  z.enum(['true', 'false']).transform((v) => v === 'true'),
);

export const McpServerConfigSchema = z.object({
  githubToken: z.string().min(1, 'GITHUB_TOKEN is required when using octokit source').optional(),
  dryRun: dryRunFromEnv,
  approvalToken: z.string().min(1).optional(),
  githubSource: z.enum(['octokit', 'fixture']).default('octokit'),
  fixtureDir: z.string().min(1).optional(),
});

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const AgentConfigSchema = z.object({
  githubToken: z.string().min(1, 'GITHUB_TOKEN is required'),
  llmProvider: z.enum(['google'], {
    error: 'LLM_PROVIDER must be one of: google',
  }),
  llmModel: z.string().min(1, 'LLM_MODEL is required'),
  llmApiKey: z.string().min(1, 'LLM_API_KEY is required'),
  langfusePublicKey: z.string().min(1).optional(),
  langfuseSecretKey: z.string().min(1).optional(),
  langfuseBaseUrl: z.url().optional(),
  dryRun: dryRunFromEnv,
  maxSteps: positiveIntFromEnv(12),
  maxOutputTokens: positiveIntFromEnv(4000),
  timeoutMs: positiveIntFromEnv(120_000),
});

export type AgentConfig = z.infer<typeof AgentConfigSchema>;

function formatZodIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : 'config';
      return `- ${path}: ${issue.message}`;
    })
    .join('\n');
}

export function parseMcpServerConfig(env: NodeJS.ProcessEnv = process.env): McpServerConfig {
  const source = env.MCP_GITHUB_SOURCE === 'fixture' ? 'fixture' : 'octokit';
  const raw = {
    githubToken: env.GITHUB_TOKEN?.trim() || undefined,
    dryRun: env.DRY_RUN,
    approvalToken: env.APPROVAL_TOKEN?.trim() || undefined,
    githubSource: source,
    fixtureDir: env.MCP_FIXTURE_DIR?.trim() || undefined,
  };

  const parsed = McpServerConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid MCP server configuration:\n${formatZodIssues(parsed.error.issues)}`);
  }

  if (parsed.data.githubSource === 'octokit' && !parsed.data.githubToken) {
    throw new Error(
      'Invalid MCP server configuration:\n- githubToken: GITHUB_TOKEN is required when MCP_GITHUB_SOURCE=octokit',
    );
  }

  if (parsed.data.githubSource === 'fixture' && !parsed.data.fixtureDir) {
    throw new Error(
      'Invalid MCP server configuration:\n- fixtureDir: MCP_FIXTURE_DIR is required when MCP_GITHUB_SOURCE=fixture',
    );
  }

  return parsed.data;
}

export function parseAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const raw = {
    githubToken: env.GITHUB_TOKEN?.trim() ?? '',
    llmProvider: env.LLM_PROVIDER?.trim().toLowerCase() ?? '',
    llmModel: (env.LLM_MODEL ?? env.LLM_Model)?.trim() ?? '',
    llmApiKey: env.LLM_API_KEY?.trim() ?? '',
    langfusePublicKey: env.LANGFUSE_PUBLIC_KEY?.trim() || undefined,
    langfuseSecretKey: env.LANGFUSE_SECRET_KEY?.trim() || undefined,
    langfuseBaseUrl: env.LANGFUSE_BASE_URL?.trim() || undefined,
    dryRun: env.DRY_RUN,
    maxSteps: env.AGENT_MAX_STEPS,
    maxOutputTokens: env.AGENT_MAX_OUTPUT_TOKENS,
    timeoutMs: env.AGENT_TIMEOUT_MS,
  };

  const parsed = AgentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid agent configuration:\n${formatZodIssues(parsed.error.issues)}`);
  }

  return parsed.data;
}
