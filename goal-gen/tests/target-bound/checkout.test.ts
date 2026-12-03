/**
 * TBX-R14, R15 / A4: isolated detached baseSha checkout (never git worktree add on target),
 * SourceCanary protection of HEAD/index while preserving dirty working trees, and GIT_* env scrubbing.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsFaultState = vi.hoisted(() => ({
  failBasePackOpen: false,
  openedRevListInFd: undefined as number | undefined,
  closedFds: [] as number[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const [filePath, flags] = args;
      if (
        fsFaultState.failBasePackOpen &&
        typeof filePath === 'string' &&
        filePath.replace(/\\/g, '/').endsWith('/base.pack') &&
        flags === 'wx'
      ) {
        throw Object.assign(new Error('EACCES: injected openSync failure for base.pack'), { code: 'EACCES' });
      }
      const fd = actual.openSync(...args);
      if (
        fsFaultState.failBasePackOpen &&
        typeof filePath === 'string' &&
        filePath.replace(/\\/g, '/').endsWith('/objects.list') &&
        flags === 'r'
      ) {
        fsFaultState.openedRevListInFd = fd;
        fsFaultState.closedFds = [];
      }
      return fd;
    }) as typeof actual.openSync,
    closeSync: ((fd: number) => {
      if (fsFaultState.failBasePackOpen) {
        fsFaultState.closedFds.push(fd);
      }
      return actual.closeSync(fd);
    }) as typeof actual.closeSync,
  };
});
import { ObservedFixtureError } from '../../backend/src/cli/errors';
import {
  INHERITED_GIT_ENV_VARS,
  TARGET_BOUND_GIT_ENV,
  assertSourceCanaryIntact,
  buildTargetBoundGitEnv,
  captureSourceCanary,
  isSourceCanaryIntact,
  materializeDetachedBaseCheckout,
  resolveTargetRepoIdentity,
  validateTargetBoundBaseSha,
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
let decoyRepo: string;
let baseSha: string;
let secondSha: string;
let savedEnv: NodeJS.ProcessEnv;

beforeEach(async () => {
  fsFaultState.failBasePackOpen = false;
  fsFaultState.openedRevListInFd = undefined;
  fsFaultState.closedFds = [];
  savedEnv = { ...process.env };
  tempDir = realpathSync(await mkdtemp(path.join(tmpdir(), 'goal-gen-tbx-checkout-')));
  targetRepo = path.join(tempDir, 'target');
  decoyRepo = path.join(tempDir, 'decoy');

  await mkdir(targetRepo);
  await writeFile(path.join(targetRepo, 'file.txt'), 'v1\n', 'utf8');
  runGit(targetRepo, ['init', '-q']);
  runGit(targetRepo, ['add', '-A']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'c1']);
  baseSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  runGit(targetRepo, ['checkout', '-q', '-b', 'feature']);
  await writeFile(path.join(targetRepo, 'file.txt'), 'v2\n', 'utf8');
  runGit(targetRepo, ['add', '-A']);
  runGit(targetRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'c2']);
  secondSha = runGit(targetRepo, ['rev-parse', 'HEAD']);

  // Dirty target working tree + untracked file
  await writeFile(path.join(targetRepo, 'file.txt'), 'dirty-operator-edit\n', 'utf8');
  await writeFile(path.join(targetRepo, 'scratch-notes.txt'), 'keep me untouched\n', 'utf8');

  // Decoy repo for inherited GIT_* env scrubbing checks
  await mkdir(decoyRepo);
  await writeFile(path.join(decoyRepo, 'decoy.txt'), 'decoy\n', 'utf8');
  runGit(decoyRepo, ['init', '-q']);
  runGit(decoyRepo, ['add', '-A']);
  runGit(decoyRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'decoy']);
});

afterEach(async () => {
  if (
    fsFaultState.openedRevListInFd !== undefined &&
    !fsFaultState.closedFds.includes(fsFaultState.openedRevListInFd)
  ) {
    try {
      closeSync(fsFaultState.openedRevListInFd);
    } catch {
      // Ignore if already closed
    }
  }
  fsFaultState.failBasePackOpen = false;
  fsFaultState.openedRevListInFd = undefined;
  fsFaultState.closedFds = [];
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  await rm(tempDir, { recursive: true, force: true });
});

describe('target-bound checkout & SourceCanary (TBX-R14, R15)', () => {
  it('materializes exact baseSha detached in tmpdir without git worktree add, remotes, or alternates', async () => {
    const handle = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      const sym = spawnSync('git', ['-C', handle.checkoutPath, 'symbolic-ref', '-q', 'HEAD'], { encoding: 'utf8' });
      expect(sym.status).toBe(1);
      expect(runGit(handle.checkoutPath, ['rev-parse', 'HEAD'])).toBe(baseSha);
      expect(runGit(handle.checkoutPath, ['remote'])).toBe('');
      expect(existsSync(path.join(handle.checkoutPath, '.git', 'objects', 'info', 'alternates'))).toBe(false);
      expect(existsSync(path.join(targetRepo, '.git', 'worktrees'))).toBe(false);

      const worktreeLines = runGit(targetRepo, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree '));
      expect(worktreeLines).toHaveLength(1);
      expect(runGit(targetRepo, ['rev-parse', 'HEAD'])).toBe(secondSha);
      expect(readdirSync(handle.root).sort()).toEqual(['base.git', 'repo']);
    } finally {
      await handle.cleanup();
    }
  });

  it('allows dirty target working tree at rest but detects out-of-band HEAD/index mutation via SourceCanary', async () => {
    const canary = captureSourceCanary(targetRepo);
    expect(isSourceCanaryIntact(canary)).toBe(true);
    expect(() => assertSourceCanaryIntact(canary)).not.toThrow();

    // Dirty working tree modification + new untracked file do NOT trip SourceCanary
    await writeFile(path.join(targetRepo, 'file.txt'), 'even-dirtier\n', 'utf8');
    await writeFile(path.join(targetRepo, 'another-untracked.txt'), 'ok\n', 'utf8');
    expect(isSourceCanaryIntact(canary)).toBe(true);

    // Out-of-band git add mutates index -> trips SourceCanary
    runGit(targetRepo, ['add', 'another-untracked.txt']);
    expect(isSourceCanaryIntact(canary)).toBe(false);
    expect(() => assertSourceCanaryIntact(canary)).toThrow(ObservedFixtureError);
  });

  it('scrubs inherited GIT_* env vars in TARGET_BOUND_GIT_ENV and all checkout calls', async () => {
    for (const key of INHERITED_GIT_ENV_VARS) {
      expect(key in TARGET_BOUND_GIT_ENV).toBe(false);
    }

    process.env.GIT_DIR = path.join(decoyRepo, '.git');
    process.env.GIT_WORK_TREE = decoyRepo;
    process.env.GIT_INDEX_FILE = path.join(decoyRepo, '.git', 'index');
    process.env.GIT_COMMON_DIR = path.join(decoyRepo, '.git');
    process.env.GIT_OBJECT_DIRECTORY = path.join(decoyRepo, '.git', 'objects');
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = path.join(decoyRepo, '.git', 'objects');
    process.env.GIT_CONFIG_PARAMETERS = "'diff.noprefix=true'";
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'diff.noprefix';
    process.env.GIT_CONFIG_VALUE_0 = 'true';
    process.env.GIT_CONFIG = path.join(decoyRepo, '.git', 'config');
    process.env.GIT_EXTERNAL_DIFF = '/bin/false';
    process.env.GIT_QUARANTINE_PATH = decoyRepo;
    process.env.GIT_NAMESPACE = 'evil';
    process.env.GIT_PREFIX = 'sub/';

    const evilTemplateDir = path.join(tempDir, 'evil-template');
    await mkdir(path.join(evilTemplateDir, 'hooks'), { recursive: true });
    await mkdir(path.join(evilTemplateDir, 'info'), { recursive: true });
    await writeFile(path.join(evilTemplateDir, 'hooks', 'post-checkout'), '#!/bin/sh\necho injected\n', 'utf8');
    await writeFile(path.join(evilTemplateDir, 'info', 'exclude'), '*.injected\n', 'utf8');
    process.env.GIT_TEMPLATE_DIR = evilTemplateDir;

    const scrubbed = buildTargetBoundGitEnv();
    for (const key of INHERITED_GIT_ENV_VARS) {
      expect(key in scrubbed).toBe(false);
    }
    expect('GIT_CONFIG_KEY_0' in scrubbed).toBe(false);
    expect('GIT_CONFIG_VALUE_0' in scrubbed).toBe(false);

    const identity = resolveTargetRepoIdentity(targetRepo);
    expect(identity.repoPath).toBe(targetRepo);
    expect(identity.gitDir).toBe(path.join(targetRepo, '.git'));
    expect(validateTargetBoundBaseSha(targetRepo, baseSha).baseSha).toBe(baseSha);

    const handle = await materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha });
    try {
      const headCheck = spawnSync('git', ['-C', handle.checkoutPath, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        env: buildTargetBoundGitEnv(),
      });
      expect(headCheck.status).toBe(0);
      expect(headCheck.stdout.trim()).toBe(baseSha);
      expect(existsSync(path.join(handle.checkoutPath, '.git', 'hooks', 'post-checkout'))).toBe(false);
      expect(existsSync(path.join(handle.checkoutPath, '.git', 'info', 'exclude'))).toBe(false);
    } finally {
      await handle.cleanup();
    }
  });

  it('materializes exact raw blob bytes even with .gitattributes eol=crlf, ident, and working-tree-encoding (Codex P2)', async () => {
    const attrRepo = path.join(tempDir, 'attr-repo');
    await mkdir(path.join(attrRepo, 'sub'), { recursive: true });
    await writeFile(path.join(attrRepo, '.gitattributes'), '*.txt text eol=crlf ident\n', 'utf8');
    await writeFile(path.join(attrRepo, 'sub', '.gitattributes'), '*.enc working-tree-encoding=UTF-16LE\n', 'utf8');
    await writeFile(path.join(attrRepo, 'sub', 'raw.txt'), 'a\nb\n$Id$\n', 'utf8');
    await writeFile(path.join(attrRepo, 'sub', 'raw.enc'), Buffer.from('utf8-blob\n', 'utf16le'));

    runGit(attrRepo, ['init', '-q']);
    runGit(attrRepo, ['add', '-A']);
    runGit(attrRepo, ['-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
    const attrSha = runGit(attrRepo, ['rev-parse', 'HEAD']);

    const handle = await materializeDetachedBaseCheckout({ targetRepository: attrRepo, baseSha: attrSha });
    try {
      const expectedAttrs = '* -text -crlf -eol -filter -ident -working-tree-encoding\n';
      expect(await readFile(path.join(handle.checkoutPath, '.git', 'info', 'attributes'), 'utf8')).toBe(expectedAttrs);
      expect(await readFile(path.join(handle.baseGitDir, 'info', 'attributes'), 'utf8')).toBe(expectedAttrs);
      expect(await readFile(path.join(handle.checkoutPath, 'sub', 'raw.txt'), 'utf8')).toBe('a\nb\n$Id$\n');
      expect(await readFile(path.join(handle.checkoutPath, 'sub', 'raw.enc'), 'utf8')).toBe('utf8-blob\n');
    } finally {
      await handle.cleanup();
    }
  });

  it('closes revListInFd without leaking when opening base.pack fails (cubic P2)', async () => {
    fsFaultState.failBasePackOpen = true;
    await expect(
      materializeDetachedBaseCheckout({ targetRepository: targetRepo, baseSha }),
    ).rejects.toThrow(/EACCES: injected openSync failure for base\.pack/);

    expect(fsFaultState.openedRevListInFd).toBeTypeOf('number');
    expect(fsFaultState.closedFds).toContain(fsFaultState.openedRevListInFd);

    let fstatErr: unknown;
    try {
      fstatSync(fsFaultState.openedRevListInFd!);
    } catch (err) {
      fstatErr = err;
    }
    expect((fstatErr as NodeJS.ErrnoException | undefined)?.code).toBe('EBADF');
  });
});
