import { z } from 'zod';
import type { McpServerConfig } from '../../config.js';
import type { PullRequestRef, GitHubClient } from '../types.js';

export const ownerSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, 'Owner may only contain letters, digits, ".", "_" and "-".')
  .describe(
    'Repository owner: the GitHub username or organization (first path segment of the PR URL).',
  );

export const repoSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, 'Repository may only contain letters, digits, ".", "_" and "-".')
  .describe('Repository name without the owner prefix (second path segment of the PR URL).');

export const pullNumberSchema = z
  .number()
  .int()
  .positive()
  .describe('Pull request number (the number after /pull/ in the PR URL).');

export const prInputSchema = z.object({
  owner: ownerSchema,
  repo: repoSchema,
  pull_number: pullNumberSchema,
});

export type PrInput = z.infer<typeof prInputSchema>;

export function toPullRequestRef(input: PrInput): PullRequestRef {
  return { owner: input.owner, repo: input.repo, pullNumber: input.pull_number };
}

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export interface ToolDeps {
  client: GitHubClient;
  config: McpServerConfig;
}
