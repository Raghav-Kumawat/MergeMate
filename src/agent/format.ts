import type { Finding, Review } from './schema.js';

function formatLocation(finding: Finding): string {
  return finding.line === null ? `${finding.file} (PR-wide)` : `${finding.file}:${finding.line}`;
}

/** Human-readable Markdown rendering of a structured review. */
export function formatReview(review: Review): string {
  const lines: string[] = [];
  lines.push('## Summary');
  lines.push(review.summary.trim());
  lines.push('');
  lines.push(`## Findings (${review.findings.length})`);
  if (review.findings.length === 0) {
    lines.push('No significant issues found.');
  } else {
    review.findings.forEach((finding, index) => {
      lines.push(
        `${index + 1}. [${finding.severity.toUpperCase()} · ${finding.category} · ${finding.confidence} confidence] ${finding.title}`,
      );
      lines.push(`   Location: ${formatLocation(finding)}`);
      lines.push(
        finding.explanation
          .trim()
          .split('\n')
          .map((line) => `   ${line}`)
          .join('\n'),
      );
      if (finding.suggestion !== null && finding.suggestion.trim() !== '') {
        lines.push(`   Suggestion: ${finding.suggestion.trim().replace(/\n+/g, ' ')}`);
      }
      lines.push('');
    });
    if (lines.at(-1) === '') lines.pop();
  }
  lines.push('');
  lines.push('## Skipped files');
  lines.push(
    review.skipped_files.length === 0
      ? 'None'
      : review.skipped_files.map((file) => `- ${file}`).join('\n'),
  );
  return `${lines.join('\n')}\n`;
}
