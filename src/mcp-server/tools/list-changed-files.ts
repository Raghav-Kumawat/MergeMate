import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ok, runTool } from '../tool-result.js';
import { prInputSchema, READ_ONLY_ANNOTATIONS, toPullRequestRef, type ToolDeps } from './common.js';

export const MAX_LISTED_FILES = 250;

const changedFileSchema = z.object({
  filename: z.string(),
  previous_filename: z.string().nullable(),
  status: z.string(),
  additions: z.number().int(),
  deletions: z.number().int(),
  changes: z.number().int(),
});

const outputSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  pull_number: z.number().int(),
  total_files: z.number().int(),
  files: z.array(changedFileSchema),
  truncated: z.boolean(),
  omitted_files: z.number().int(),
  note: z.string().nullable(),
});

export function registerListChangedFiles(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    'list_changed_files',
    {
      title: 'List changed files',
      description:
        'List files changed in a pull request with change status (added, modified, removed, renamed...) and line counts. Use it to decide which files matter and which to skip (lockfiles, generated or vendored code). Does not include patches; use get_pr_diff for content.',
      inputSchema: prInputSchema,
      outputSchema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(async () => {
        const files = await deps.client.listPullRequestFiles(toPullRequestRef(args));
        const shown = files.slice(0, MAX_LISTED_FILES);
        const omitted = files.length - shown.length;
        return ok({
          owner: args.owner,
          repo: args.repo,
          pull_number: args.pull_number,
          total_files: files.length,
          files: shown.map((file) => ({
            filename: file.filename,
            previous_filename: file.previousFilename,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            changes: file.changes,
          })),
          truncated: omitted > 0,
          omitted_files: omitted,
          note:
            omitted > 0
              ? `File listing truncated: ${omitted} more files not shown (${files.length} total).`
              : null,
        });
      }),
  );
}
