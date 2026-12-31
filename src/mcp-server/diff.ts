export interface DiffSection {
  /** New path (b/...) when it can be derived from the header, otherwise null. */
  file: string | null;
  /** Old path (a/...) for renames, otherwise null. */
  oldFile: string | null;
  text: string;
}

function unquotePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseGitHeader(rest: string): { oldFile: string | null; file: string | null } {
  const stripPrefix = (value: string, prefix: string) =>
    value.startsWith(prefix) ? value.slice(prefix.length) : value;

  // Quoted form: diff --git "a/dir/a b.ts" "b/dir/a b.ts"
  if (rest.startsWith('"')) {
    const tokens: string[] = [];
    let index = 0;
    while (index < rest.length && tokens.length < 2) {
      while (rest[index] === ' ') index++;
      if (rest[index] !== '"') break;
      let raw = '"';
      index++;
      while (index < rest.length) {
        const char = rest[index];
        if (char === '\\' && index + 1 < rest.length) {
          raw += char + rest[index + 1];
          index += 2;
          continue;
        }
        raw += char;
        index++;
        if (char === '"') break;
      }
      tokens.push(unquotePath(raw));
    }
    if (tokens.length === 2) {
      return {
        oldFile: stripPrefix(tokens[0] ?? '', 'a/'),
        file: stripPrefix(tokens[1] ?? '', 'b/'),
      };
    }
    return { oldFile: null, file: null };
  }

  // Unquoted form: diff --git a/path/one b/path/two (paths may contain spaces).
  const match = /^a\/(.+) b\/(.+)$/.exec(rest);
  if (!match) return { oldFile: null, file: null };
  return { oldFile: match[1] ?? null, file: match[2] ?? null };
}

/** Splits a unified git diff into per-file sections, keeping the original text intact. */
export function splitUnifiedDiff(diff: string): DiffSection[] {
  if (diff.trim() === '') return [];

  const lines = diff.split('\n');
  const sections: DiffSection[] = [];
  let current: { file: string | null; oldFile: string | null; lines: string[] } | null = null;

  const flush = () => {
    if (current) {
      sections.push({
        file: current.file,
        oldFile: current.oldFile,
        text: current.lines.join('\n'),
      });
      current = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      const rest = line.slice('diff --git '.length);
      const { oldFile, file } = parseGitHeader(rest);
      current = { file, oldFile, lines: [line] };
      continue;
    }
    if (current) {
      current.lines.push(line);
    } else if (line.trim() !== '') {
      // Non-standard diff without a `diff --git` header: keep it as one opaque section.
      current = { file: null, oldFile: null, lines: [line] };
    }
  }
  flush();
  return sections;
}

/** Returns the diff section for a given file path (matches new path or old path on renames). */
export function findDiffSection(diff: string, file: string): string | null {
  const sections = splitUnifiedDiff(diff);
  const match = sections.find((section) => section.file === file || section.oldFile === file);
  if (match) return match.text;

  // Fall back to parsing `+++ b/<path>` / `rename to <path>` markers for unusual diffs.
  for (const section of sections) {
    const header = section.text.split('\n').slice(0, 10);
    const newPath = header
      .find((line) => line.startsWith('+++ b/'))
      ?.slice('+++ b/'.length)
      .trim();
    const renamePath = header
      .find((line) => line.startsWith('rename to '))
      ?.slice('rename to '.length)
      .trim();
    if (newPath === file || renamePath === file) return section.text;
  }
  return null;
}
