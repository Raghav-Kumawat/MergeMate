import { describe, expect, it } from 'vitest';
import { findDiffSection, splitUnifiedDiff } from '../src/mcp-server/diff.js';

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old a
+new a
diff --git a/src/old.ts b/src/new.ts
similarity index 90%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -1 +1 @@
-old
+new`;

describe('splitUnifiedDiff', () => {
  it('returns no sections for an empty diff', () => {
    expect(splitUnifiedDiff('')).toEqual([]);
    expect(splitUnifiedDiff('   \n')).toEqual([]);
  });

  it('splits a multi-file diff and preserves each section verbatim', () => {
    const sections = splitUnifiedDiff(DIFF);
    expect(sections).toHaveLength(2);
    expect(sections[0]?.file).toBe('src/a.ts');
    expect(sections[0]?.oldFile).toBe('src/a.ts');
    expect(sections[0]?.text).toContain('-old a\n+new a');
    expect(sections[1]?.file).toBe('src/new.ts');
    expect(sections[1]?.oldFile).toBe('src/old.ts');
    expect(sections[1]?.text.startsWith('diff --git a/src/old.ts b/src/new.ts')).toBe(true);
  });

  it('keeps the trailing newline of the final section intact', () => {
    const sections = splitUnifiedDiff('diff --git a/x b/x\nline\n');
    expect(sections).toHaveLength(1);
    expect(sections[0]?.text).toBe('diff --git a/x b/x\nline\n');
  });

  it('handles quoted paths in git headers', () => {
    const sections = splitUnifiedDiff(`diff --git "a/dir/a b.ts" "b/dir/a b.ts"\nline`);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.file).toBe('dir/a b.ts');
    expect(sections[0]?.oldFile).toBe('dir/a b.ts');
  });

  it('falls back to a single opaque section when no git header exists', () => {
    const sections = splitUnifiedDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b');
    expect(sections).toHaveLength(1);
    expect(sections[0]?.file).toBeNull();
    expect(sections[0]?.text).toContain('+b');
  });
});

describe('findDiffSection', () => {
  it('finds a section by its new path', () => {
    expect(findDiffSection(DIFF, 'src/a.ts')).toContain('diff --git a/src/a.ts');
  });

  it('finds a renamed file by its new path and by its old path', () => {
    expect(findDiffSection(DIFF, 'src/new.ts')).toContain('rename to src/new.ts');
    expect(findDiffSection(DIFF, 'src/old.ts')).toContain('rename to src/new.ts');
  });

  it('returns null for a file that is not in the diff', () => {
    expect(findDiffSection(DIFF, 'src/missing.ts')).toBeNull();
  });
});
