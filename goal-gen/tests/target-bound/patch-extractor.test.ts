/**
 * TBX-R16, R17, R21 / A4: filtered candidate.patch extraction (tracked, untracked, ignored dirs,
 * spaces, binary, executable bit, deletion), pure Layer-4a outOfScopeChanges, descriptor/symlink/FIFO
 * safety, and isolated baseGitDir resilience.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ObservedFixtureError } from '../../backend/src/cli/errors';
import { createSandboxPreflightProof, type SandboxAdapter } from '../../backend/src/sandbox/types';
import {
  assertPatchTouchesOnlyAllowedPaths,
  extractFilteredCandidatePatch,
  materializeDetachedBaseCheckout,
  verifyTargetBoundPatch,
} from '../../backend/src/target-bound';

function runGit(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

let tempDir: string;
let targetRepo: string;
let baseSha: string;

beforeEach(async () => {
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-extract-')));
  targetRepo = path.join(tempDir, 'target');
  await mkdir(path.join(targetRepo, 'src', 'sub'), { recursive: true });
  await mkdir(path.join(targetRepo, 'docs'), { recursive: true });
  await writeFile(path.join(targetRepo, '.gitignore'), 'src/generated/\nignored-out/\n', 'utf8');
  await writeFile(path.join(targetRepo, 'src', 'keep.ts'), 'export const keep = 1;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'src', 'delete-me.ts'), 'export const del = true;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'src', 'sub', 'foo.ts'), 'export const foo = 1;\n', 'utf8');
  await writeFile(path.join(targetRepo, 'docs', 'readme.md'), 'hello\n', 'utf8');

  runGit(targetRepo, ['init', '-q']);
  runGit(targetRepo, ['add', '-A']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  baseSha = runGit(targetRepo, ['rev-parse', 'HEAD']);
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('filtered candidate.patch extractor (TBX-R16, R17)', () => {
  it('extracts tracked, untracked, ignored-dir, binary, executable, deleted, and space-named allowed files while stripping out-of-scope residue', async () => {
    const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      // Allowed changes
      await writeFile(path.join(checkout.checkoutPath, 'src', 'keep.ts'), 'export const keep = 2;\n', 'utf8');
      await writeFile(path.join(checkout.checkoutPath, 'src', 'new-file.ts'), 'export const added = 1;\n', 'utf8');
      await writeFile(path.join(checkout.checkoutPath, 'src', 'hello world.ts'), 'export const space = true;\n', 'utf8');
      await writeFile(path.join(checkout.checkoutPath, 'src', 'script.sh'), '#!/bin/sh\necho ok\n', 'utf8');
      await chmod(path.join(checkout.checkoutPath, 'src', 'script.sh'), 0o755);
      await writeFile(path.join(checkout.checkoutPath, 'src', 'bin.dat'), Buffer.from([0, 1, 2, 3, 255]));
      await rm(path.join(checkout.checkoutPath, 'src', 'delete-me.ts'));
      // Ignored directory inside allowedPaths (`!! src/generated/`)
      await mkdir(path.join(checkout.checkoutPath, 'src', 'generated', 'empty'), { recursive: true });
      await writeFile(path.join(checkout.checkoutPath, 'src', 'generated', 'gen.ts'), 'export const gen = 1;\n', 'utf8');

      // Out-of-scope changes (must NOT fail extraction and must NOT appear in patch)
      await writeFile(path.join(checkout.checkoutPath, 'docs', 'readme.md'), 'modified out of scope\n', 'utf8');
      await writeFile(path.join(checkout.checkoutPath, 'stray.log'), 'cache\n', 'utf8');
      await mkdir(path.join(checkout.checkoutPath, 'ignored-out'), { recursive: true });
      await writeFile(path.join(checkout.checkoutPath, 'ignored-out', 'x.tmp'), 'ignored\n', 'utf8');
      // Tamper with worker checkout/.git to prove baseGitDir is trusted instead
      await writeFile(path.join(checkout.checkoutPath, '.git', 'HEAD'), 'ref: refs/heads/tampered\n', 'utf8');

      const res = extractFilteredCandidatePatch({
        checkoutPath: checkout.checkoutPath,
        baseGitDir: checkout.baseGitDir,
        baseSha,
        allowedPaths: ['src/**'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected ok extraction');

      expect(res.changedAllowedPaths).toEqual([
        'src/bin.dat',
        'src/delete-me.ts',
        'src/generated/gen.ts',
        'src/hello world.ts',
        'src/keep.ts',
        'src/new-file.ts',
        'src/script.sh',
      ]);
      expect(res.outOfScopeChanges).toEqual(['docs/readme.md', 'ignored-out/x.tmp', 'stray.log']);

      const patchText = res.patch.toString('utf8');
      expect(patchText).not.toContain('docs/readme.md');
      expect(patchText).not.toContain('stray.log');
      expect(patchText).toContain('GIT binary patch');
      expect(patchText).toContain('new file mode 100755');

      const verifiedTouched = assertPatchTouchesOnlyAllowedPaths(res.patch, ['src/**']);
      expect(verifiedTouched).toEqual(res.changedAllowedPaths);
    } finally {
      await checkout.cleanup();
    }
  });

  it('fails closed on symlinks, symlinked parents under ** globs, FIFOs, directory replacements, and oversize files', async () => {
    // (a) Symlink inside allowedPaths
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      try {
        await symlink('/etc/passwd', path.join(c.checkoutPath, 'src', 'leak'));
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**'],
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/leak', kind: 'symlink' } });
      } finally {
        await c.cleanup();
      }
    }

    // (b) Symlinked parent directory under `src/**/foo.ts`
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      const outsideDir = path.join(tempDir, 'outside-sub');
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(outsideDir, 'foo.ts'), 'secret\n', 'utf8');
      try {
        await rm(path.join(c.checkoutPath, 'src', 'sub'), { recursive: true, force: true });
        await symlink(outsideDir, path.join(c.checkoutPath, 'src', 'sub'));
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**/foo.ts'],
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/sub', kind: 'symlink' } });
      } finally {
        await c.cleanup();
      }
    }

    // (c) Symlink inside ignored directory inside allowedPaths
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      try {
        await mkdir(path.join(c.checkoutPath, 'src', 'generated'), { recursive: true });
        await symlink('/etc/passwd', path.join(c.checkoutPath, 'src', 'generated', 'evil'));
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**'],
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/generated/evil', kind: 'symlink' } });
      } finally {
        await c.cleanup();
      }
    }

    // (d) FIFO inside allowedPaths
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      try {
        const mk = spawnSync('mkfifo', [path.join(c.checkoutPath, 'src', 'pipe')], { encoding: 'utf8' });
        expect(mk.status, mk.stderr).toBe(0);
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**'],
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/pipe', kind: 'fifo' } });
      } finally {
        await c.cleanup();
      }
    }

    // (e) Directory replacing tracked file
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      try {
        await rm(path.join(c.checkoutPath, 'src', 'keep.ts'));
        await mkdir(path.join(c.checkoutPath, 'src', 'keep.ts'));
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**'],
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/keep.ts', kind: 'directory' } });
      } finally {
        await c.cleanup();
      }
    }

    // (f) Oversize file
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      try {
        await writeFile(path.join(c.checkoutPath, 'src', 'keep.ts'), 'x'.repeat(2048), 'utf8');
        const res = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**'],
          maxFileBytes: 1024,
        });
        expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/keep.ts', kind: 'oversize' } });
      } finally {
        await c.cleanup();
      }
    }
  });

  it('assertPatchTouchesOnlyAllowedPaths accepts unquoted spaces and rejects .git, out-of-scope, and 120000/160000 modes', () => {
    const spacePatch = Buffer.from(
      [
        'diff --git a/src/my file.ts b/src/my file.ts',
        'new file mode 100644',
        'index 0000000..e69de29',
        '--- /dev/null',
        '+++ b/src/my file.ts',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(spacePatch, ['src/**'])).toEqual(['src/my file.ts']);

    const gitPatch = Buffer.from(
      [
        'diff --git a/.git/config b/.git/config',
        'new file mode 100644',
        'index 0000000..e69de29',
        '--- /dev/null',
        '+++ b/.git/config',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(gitPatch, ['src/**'])).toThrow(ObservedFixtureError);

    const symlinkPatch = Buffer.from(
      [
        'diff --git a/src/sym b/src/sym',
        'new file mode 120000',
        'index 0000000..e69de29',
        '--- /dev/null',
        '+++ b/src/sym',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(symlinkPatch, ['src/**'])).toThrow(ObservedFixtureError);

    const gitlinkPatch = Buffer.from(
      [
        'diff --git a/src/submod b/src/submod',
        'new file mode 160000',
        'index 0000000..1111111111111111111111111111111111111111',
        '--- /dev/null',
        '+++ b/src/submod',
        '@@ -0,0 +1 @@',
        '+Subproject commit 1111111111111111111111111111111111111111',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(gitlinkPatch, ['src/**'])).toThrow(ObservedFixtureError);
  });

  it('allows hunk lines emitting --- / +++ while rejecting forged headers outside hunk boundaries', () => {
    const hunkWithMarkers = Buffer.from(
      [
        'diff --git a/src/query.sql b/src/query.sql',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/src/query.sql',
        '@@ -0,0 +1,2 @@',
        '+select 1;',
        '+++ x;',
        'diff --git a/src/inc.ts b/src/inc.ts',
        'index 1111111..2222222 100644',
        '--- a/src/inc.ts',
        '+++ b/src/inc.ts',
        '@@ -1,2 +1,2 @@',
        '--- old comment',
        ' export const n = 1;',
        '+++ x;',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(hunkWithMarkers, ['src/**'])).toEqual([
      'src/inc.ts',
      'src/query.sql',
    ]);

    const forgedAfterHunk = Buffer.from(
      [
        'diff --git a/src/inc.ts b/src/inc.ts',
        'index 1111111..2222222 100644',
        '--- a/src/inc.ts',
        '+++ b/src/inc.ts',
        '@@ -1,1 +1,1 @@',
        '-export const n = 1;',
        '+export const n = 2;',
        '--- a/outside.txt',
        '+++ b/outside.txt',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(forgedAfterHunk, ['src/**'])).toThrow(ObservedFixtureError);

    const truncatedHunk = Buffer.from(
      [
        'diff --git a/src/inc.ts b/src/inc.ts',
        'index 1111111..2222222 100644',
        '--- a/src/inc.ts',
        '+++ b/src/inc.ts',
        '@@ -1,5 +1,5 @@',
        '-export const n = 1;',
        '+export const n = 2;',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(truncatedHunk, ['src/**'])).toThrow(ObservedFixtureError);
  });

  it('decodes UTF-8 and octal-escaped paths and parses headers containing literal " b/"', async () => {
    const quotedUtf8Patch = Buffer.from(
      [
        'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ "b/src/caf\\303\\251.ts"',
        '@@ -0,0 +1 @@',
        '+export const cafe = 1;',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(quotedUtf8Patch, ['src/**'])).toEqual(['src/café.ts']);

    const quotedOutOfScope = Buffer.from(
      [
        'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
        'new file mode 100644',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ "b/docs/caf\\303\\251.md"',
        '@@ -0,0 +1 @@',
        '+nope',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(() => assertPatchTouchesOnlyAllowedPaths(quotedOutOfScope, ['src/**'])).toThrow(ObservedFixtureError);

    const literalSpaceB = Buffer.from(
      [
        'diff --git a/src/a b/c.ts b/src/a b/c.ts',
        'new file mode 100644',
        'index 0000000..e69de29',
        '--- /dev/null',
        '+++ b/src/a b/c.ts',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(literalSpaceB, ['src/**'])).toEqual(['src/a b/c.ts']);

    const renameWithSpaceB = Buffer.from(
      [
        'diff --git a/src/a b/1.ts b/src/a b/2.ts',
        'similarity index 100%',
        'rename from src/a b/1.ts',
        'rename to src/a b/2.ts',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(renameWithSpaceB, ['src/**'])).toEqual([
      'src/a b/1.ts',
      'src/a b/2.ts',
    ]);

    const checkout = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    const prevParams = process.env.GIT_CONFIG_PARAMETERS;
    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey0 = process.env.GIT_CONFIG_KEY_0;
    const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
    try {
      process.env.GIT_CONFIG_PARAMETERS = "'diff.noprefix=true'";
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'diff.noprefix';
      process.env.GIT_CONFIG_VALUE_0 = 'true';

      await writeFile(path.join(checkout.checkoutPath, 'src', 'café.ts'), 'export const cafe = true;\n', 'utf8');
      await mkdir(path.join(checkout.checkoutPath, 'src', 'a b'), { recursive: true });
      await writeFile(path.join(checkout.checkoutPath, 'src', 'a b', 'c.ts'), 'export const c = 1;\n', 'utf8');
      const res = extractFilteredCandidatePatch({
        checkoutPath: checkout.checkoutPath,
        baseGitDir: checkout.baseGitDir,
        baseSha,
        allowedPaths: ['src/**'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected ok extraction');
      expect(res.changedAllowedPaths).toContain('src/café.ts');
      expect(res.changedAllowedPaths).toContain('src/a b/c.ts');
      const touched = assertPatchTouchesOnlyAllowedPaths(res.patch, ['src/**']);
      expect(touched).toContain('src/café.ts');
      expect(touched).toContain('src/a b/c.ts');
    } finally {
      if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevParams;
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey0 === undefined) delete process.env.GIT_CONFIG_KEY_0;
      else process.env.GIT_CONFIG_KEY_0 = prevKey0;
      if (prevVal0 === undefined) delete process.env.GIT_CONFIG_VALUE_0;
      else process.env.GIT_CONFIG_VALUE_0 = prevVal0;
      await checkout.cleanup();
    }

    // Embedded ** inside segment (`src/**a/foo.ts`): symlinked `src/xa` is caught while `src/sub` is out-of-scope
    {
      const c = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
      const outsideDir = path.join(tempDir, 'outside-xa');
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(outsideDir, 'foo.ts'), 'secret\n', 'utf8');
      try {
        await symlink(outsideDir, path.join(c.checkoutPath, 'src', 'xa'));
        const caught = extractFilteredCandidatePatch({
          checkoutPath: c.checkoutPath,
          baseGitDir: c.baseGitDir,
          baseSha,
          allowedPaths: ['src/**a/foo.ts'],
        });
        expect(caught).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/xa', kind: 'symlink' } });
      } finally {
        await c.cleanup();
      }
    }
  });

  it('matches Git S_IXUSR (0o100) for executable bits: produces empty patch for unmodified 0o610 file while emitting 100755 for 0o700', async () => {
    const modeRepo = path.join(tempDir, 'mode-repo');
    await mkdir(path.join(modeRepo, 'src'), { recursive: true });
    await writeFile(path.join(modeRepo, 'src', 'gexec.txt'), 'group-exec\n', 'utf8');
    await chmod(path.join(modeRepo, 'src', 'gexec.txt'), 0o610);
    runGit(modeRepo, ['init', '-q']);
    runGit(modeRepo, ['add', '-A']);
    runGit(modeRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'mode-init']);
    const modeSha = runGit(modeRepo, ['rev-parse', 'HEAD']);

    const noopCheckout = await materializeDetachedBaseCheckout({ targetRepository: modeRepo, baseSha: modeSha });
    try {
      await chmod(path.join(noopCheckout.checkoutPath, 'src', 'gexec.txt'), 0o610);
      const noopRes = extractFilteredCandidatePatch({
        checkoutPath: noopCheckout.checkoutPath,
        baseGitDir: noopCheckout.baseGitDir,
        baseSha: modeSha,
        allowedPaths: ['src/**'],
      });
      expect(noopRes.ok).toBe(true);
      if (!noopRes.ok) throw new Error('expected ok extraction');
      expect(noopRes.patch.length).toBe(0);
      expect(noopRes.changedAllowedPaths).toEqual([]);
    } finally {
      await noopCheckout.cleanup();
    }

    const editCheckout = await materializeDetachedBaseCheckout({ targetRepository: modeRepo, baseSha: modeSha });
    try {
      await writeFile(path.join(editCheckout.checkoutPath, 'src', 'new-gexec.txt'), 'new-610\n', 'utf8');
      await chmod(path.join(editCheckout.checkoutPath, 'src', 'new-gexec.txt'), 0o610);
      await writeFile(path.join(editCheckout.checkoutPath, 'src', 'uexec.sh'), '#!/bin/sh\nexit 0\n', 'utf8');
      await chmod(path.join(editCheckout.checkoutPath, 'src', 'uexec.sh'), 0o700);
      await chmod(path.join(editCheckout.checkoutPath, 'src', 'gexec.txt'), 0o700);

      const res = extractFilteredCandidatePatch({
        checkoutPath: editCheckout.checkoutPath,
        baseGitDir: editCheckout.baseGitDir,
        baseSha: modeSha,
        allowedPaths: ['src/**'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected ok extraction');
      expect(res.changedAllowedPaths).toEqual(['src/gexec.txt', 'src/new-gexec.txt', 'src/uexec.sh']);

      const patchText = res.patch.toString('utf8');
      expect(patchText).toContain('diff --git a/src/new-gexec.txt b/src/new-gexec.txt\nnew file mode 100644');
      expect(patchText).toContain('diff --git a/src/uexec.sh b/src/uexec.sh\nnew file mode 100755');
      expect(patchText).toContain('diff --git a/src/gexec.txt b/src/gexec.txt\nold mode 100644\nnew mode 100755');
    } finally {
      await editCheckout.cleanup();
    }
  });

  it('preserves leading and trailing whitespace in tracked filenames during modification, deletion, and header parsing (Codex P2)', async () => {
    const wsRepo = path.join(tempDir, 'ws-repo');
    await mkdir(path.join(wsRepo, 'src'), { recursive: true });
    await writeFile(path.join(wsRepo, 'src', 'trailing space.txt '), 'trailing-v1\n', 'utf8');
    await writeFile(path.join(wsRepo, 'src', 'another trailing '), 'del-v1\n', 'utf8');
    await writeFile(path.join(wsRepo, 'src', ' leading.txt'), 'leading-v1\n', 'utf8');
    runGit(wsRepo, ['init', '-q']);
    runGit(wsRepo, ['add', '-A']);
    runGit(wsRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'ws-init']);
    const wsSha = runGit(wsRepo, ['rev-parse', 'HEAD']);

    // Delete 'src/another trailing ', modify 'src/trailing space.txt ' and 'src/ leading.txt'
    const c1 = await materializeDetachedBaseCheckout({ targetRepository: wsRepo, baseSha: wsSha });
    try {
      await rm(path.join(c1.checkoutPath, 'src', 'another trailing '));
      await writeFile(path.join(c1.checkoutPath, 'src', 'trailing space.txt '), 'trailing-v2\n', 'utf8');
      await writeFile(path.join(c1.checkoutPath, 'src', ' leading.txt'), 'leading-v2\n', 'utf8');

      const res = extractFilteredCandidatePatch({
        checkoutPath: c1.checkoutPath,
        baseGitDir: c1.baseGitDir,
        baseSha: wsSha,
        allowedPaths: ['src/**'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected ok extraction');

      expect(res.patch.length).toBeGreaterThan(0);
      expect(res.changedAllowedPaths).toEqual([
        'src/ leading.txt',
        'src/another trailing ',
        'src/trailing space.txt ',
      ]);
      const touched = assertPatchTouchesOnlyAllowedPaths(res.patch, ['src/**']);
      expect(touched).toEqual([
        'src/ leading.txt',
        'src/another trailing ',
        'src/trailing space.txt ',
      ]);
    } finally {
      await c1.cleanup();
    }

    // Isolated deletion of ONLY 'src/another trailing '
    const c2 = await materializeDetachedBaseCheckout({ targetRepository: wsRepo, baseSha: wsSha });
    try {
      await rm(path.join(c2.checkoutPath, 'src', 'another trailing '));
      const delOnly = extractFilteredCandidatePatch({
        checkoutPath: c2.checkoutPath,
        baseGitDir: c2.baseGitDir,
        baseSha: wsSha,
        allowedPaths: ['src/**'],
      });
      expect(delOnly.ok).toBe(true);
      if (!delOnly.ok) throw new Error('expected ok extraction');
      expect(delOnly.changedAllowedPaths).toEqual(['src/another trailing ']);
      expect(assertPatchTouchesOnlyAllowedPaths(delOnly.patch, ['src/**'])).toEqual(['src/another trailing ']);
    } finally {
      await c2.cleanup();
    }

    // Rename header with trailing/leading whitespace must preserve spaces verbatim
    const renameWsPatch = Buffer.from(
      [
        'diff --git a/src/file  b/src/ file ',
        'similarity index 100%',
        'rename from src/file ',
        'rename to src/ file ',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(assertPatchTouchesOnlyAllowedPaths(renameWsPatch, ['src/**'])).toEqual([
      'src/ file ',
      'src/file ',
    ]);
  });

  it('does not falsely report untouched .gitattributes-filtered out-of-scope files in outOfScopeChanges and verifies clean patch', async () => {
    const attrRepo = path.join(tempDir, 'attr-oos-repo');
    await mkdir(path.join(attrRepo, 'allowed'), { recursive: true });
    await writeFile(
      path.join(attrRepo, '.gitattributes'),
      '*.txt text eol=crlf\n*.u16 working-tree-encoding=UTF-16LE\n*.id ident\n',
      'utf8',
    );
    await writeFile(path.join(attrRepo, 'allowed', 'ok.txt'), 'ok-v1\n', 'utf8');
    await writeFile(path.join(attrRepo, 'doc.u16'), Buffer.from('encoded-doc\n', 'utf16le'));

    runGit(attrRepo, ['init', '-q']);
    runGit(attrRepo, ['add', '.gitattributes', 'allowed/ok.txt', 'doc.u16']);

    const hashRawBlob = (bytes: Buffer, targetRel: string): void => {
      const hashed = spawnSync('git', ['-C', attrRepo, 'hash-object', '-w', '--stdin'], {
        input: bytes,
        encoding: 'utf8',
      });
      if (hashed.status !== 0) {
        throw new Error(`hash-object failed: ${hashed.stderr}`);
      }
      const oid = hashed.stdout.trim();
      runGit(attrRepo, ['update-index', '--add', '--cacheinfo', `100644,${oid},${targetRel}`]);
    };

    const rawCrlf = Buffer.from('raw-crlf-1\r\nraw-crlf-2\r\n', 'utf8');
    await writeFile(path.join(attrRepo, 'crlf.txt'), rawCrlf);
    hashRawBlob(rawCrlf, 'crlf.txt');

    const rawIdent = Buffer.from('$Id: 0123456789abcdef0123456789abcdef01234567 $\n', 'utf8');
    await writeFile(path.join(attrRepo, 'test.id'), rawIdent);
    hashRawBlob(rawIdent, 'test.id');

    runGit(attrRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'attr-oos-init']);
    const attrSha = runGit(attrRepo, ['rev-parse', 'HEAD']);

    const checkout = await materializeDetachedBaseCheckout({ targetRepository: attrRepo, baseSha: attrSha });
    try {
      await writeFile(path.join(checkout.checkoutPath, 'allowed', 'ok.txt'), 'ok-v2\n', 'utf8');

      const extracted = extractFilteredCandidatePatch({
        checkoutPath: checkout.checkoutPath,
        baseGitDir: checkout.baseGitDir,
        baseSha: attrSha,
        allowedPaths: ['allowed/**'],
      });
      expect(extracted.ok).toBe(true);
      if (!extracted.ok) throw new Error('expected ok extraction');

      expect(extracted.outOfScopeChanges).toEqual([]);
      expect(extracted.changedAllowedPaths).toEqual(['allowed/ok.txt']);

      const mockSandbox: SandboxAdapter = {
        kind: 'mock-verifier',
        async preflight() {
          return {
            ok: true,
            adapter: 'mock-verifier',
            proof: createSandboxPreflightProof({
              adapter: 'mock-verifier',
              capabilities: { userns: true, pidns: true, netns: true },
            }),
          };
        },
        async runWorker() {
          throw new Error('not expected');
        },
        async runVerifier(_profile, request) {
          const res = spawnSync(request.command, [...request.args], {
            cwd: request.cwd,
            encoding: 'utf8',
            timeout: request.timeoutMs,
          });
          return {
            exitCode: res.status ?? 1,
            signal: res.signal ?? null,
            stdout: res.stdout ?? '',
            stderr: res.stderr ?? '',
            killReason: 'none',
          };
        },
      };

      const verified = await verifyTargetBoundPatch({
        targetRepository: attrRepo,
        baseSha: attrSha,
        allowedPaths: ['allowed/**'],
        requiredChecks: [
          {
            id: 'verify-allowed-and-raw-oos',
            command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); if(fs.readFileSync('allowed/ok.txt','utf8')!=='ok-v2\\n') process.exit(2); if(fs.readFileSync('crlf.txt','utf8')!=='raw-crlf-1\\r\\nraw-crlf-2\\r\\n') process.exit(3);"`,
            cwd: '.',
          },
        ],
        roMounts: [],
        candidatePatch: extracted.patch,
        sandbox: mockSandbox,
        timeoutMs: 10_000,
      });
      expect(verified.accepted).toBe(true);
      expect(verified.outcomes[0]?.status).toBe('passed');
      expect(verified.outcomes[0]?.preCheckTree).toBe(verified.candidateTree);
      expect(verified.outcomes[0]?.postCheckTree).toBe(verified.candidateTree);
    } finally {
      await checkout.cleanup();
    }
  });
});
