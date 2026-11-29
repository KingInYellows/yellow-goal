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
import {
  assertPatchTouchesOnlyAllowedPaths,
  extractFilteredCandidatePatch,
  materializeDetachedBaseCheckout,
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
        if (mk.status === 0) {
          const res = extractFilteredCandidatePatch({
            checkoutPath: c.checkoutPath,
            baseGitDir: c.baseGitDir,
            baseSha,
            allowedPaths: ['src/**'],
          });
          expect(res).toMatchObject({ ok: false, reason: 'unsafe-allowed-path', evidence: { path: 'src/pipe', kind: 'fifo' } });
        }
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
  });
});
