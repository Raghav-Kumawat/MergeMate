import { z } from 'zod';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'] as const;
export const CATEGORIES = ['bug', 'security', 'performance', 'test', 'maintainability'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;

export const FindingSchema = z
  .object({
    severity: z
      .enum(SEVERITIES)
      .describe(
        'critical = data loss / auth bypass / exploitable RCE; high = likely production bug or security issue; medium = real issue with limited impact; low = minor bug or risk; nit = small improvement.',
      ),
    category: z.enum(CATEGORIES).describe('bug, security, performance, test or maintainability.'),
    file: z
      .string()
      .min(1)
      .describe('Repository-relative path of the changed file, as listed by list_changed_files.'),
    line: z
      .number()
      .int()
      .positive()
      .nullable()
      .describe(
        '1-based line number on the added/right side of the diff, or null if no single line applies (e.g. PR-wide missing tests).',
      ),
    title: z.string().min(1).describe('Short, specific title for the finding.'),
    explanation: z
      .string()
      .min(1)
      .describe('Why this is a problem, grounded in the diff, with a concrete failure scenario.'),
    suggestion: z
      .string()
      .nullable()
      .describe('Concrete suggested fix, or null when none is available.'),
    confidence: z
      .enum(CONFIDENCES)
      .describe('high only when the diff clearly shows the problem; low when context is missing.'),
  })
  .strict();

export const ReviewSchema = z
  .object({
    summary: z
      .string()
      .min(1)
      .describe(
        'Short overview of what the PR does and the overall verdict. Say "No significant issues found." when findings is empty.',
      ),
    findings: z
      .array(FindingSchema)
      .describe(
        'Concrete issues found in this PR. Prefer fewer, high-confidence findings; may be empty.',
      ),
    skipped_files: z
      .array(z.string())
      .describe('Changed files that were skipped (lockfiles, generated/vendored code, binaries).'),
  })
  .strict();

export type Severity = (typeof SEVERITIES)[number];
export type Category = (typeof CATEGORIES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type Finding = z.infer<typeof FindingSchema>;
export type Review = z.infer<typeof ReviewSchema>;
