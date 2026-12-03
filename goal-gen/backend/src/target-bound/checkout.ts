/**
 * Read-only target repository identity, baseSha validation, SourceCanary (TBX-R9, R15),
 * and isolated detached baseSha checkout materializer in os.tmpdir() (TBX-R14).
 *
 * Never modifies targetRepository, never attaches worktrees to targetRepository, and never
 * configures remotes or object alternates pointing back to targetRepository.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObservedFixtureError, RunApprovalError } from '../cli/errors';
import { sha256FileIfPresent } from '../cli/implementation-revision';
import { resolveCanonicalTargetRepository } from './manifest';

const HEX40 = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export const REPRODUCIBLE_TARGET_BOUND_DATE = '1970-01-01T00:00:00+0000';
export const REPRODUCIBLE_TARGET_BOUND_AUTHOR = 'goal-gen';
export const REPRODUCIBLE_TARGET_BOUND_EMAIL = 'goal-gen@local';

export const INHERITED_GIT_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG',
  'GIT_EXTERNAL_DIFF',
  'GIT_QUARANTINE_PATH',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_TEMPLATE_DIR',
] as const;

export function buildTargetBoundGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INHERITED_GIT_ENV_VARS) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }
  const base: NodeJS.ProcessEnv = {
    ...env,
    LANG: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  return overrides !== undefined ? { ...base, ...overrides } : base;
}

export const TARGET_BOUND_GIT_ENV: NodeJS.ProcessEnv = buildTargetBoundGitEnv();

export interface TargetSourceIdentity {
  readonly repoPath: string;
  readonly gitDir: string;
  readonly commonGitDir: string;
}

export interface TargetSourceCanary {
  readonly targetRepository: string;
  readonly gitDir: string;
  readonly headCommit: string | null;
  readonly headSha256: string;
  readonly indexSha256: string;
}

export interface IsolatedCheckoutHandle {
  readonly root: string;
  readonly checkoutPath: string;
  readonly baseGitDir: string;
  readonly baseSha: string;
  cleanup(): Promise<void>;
}

export interface GitCommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitBufferResult {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export function runTargetBoundGit(
  args: readonly string[],
  cwd: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
    maxBuffer?: number;
  },
): GitCommandResult {
  const res = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: options?.env ?? buildTargetBoundGitEnv(),
    encoding: 'utf8',
    input: options?.input,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBuffer ?? GIT_MAX_BUFFER_BYTES,
  });
  const stderr = res.stderr ?? '';
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.error ? `${stderr} ${res.error.message}`.trim() : stderr,
  };
}

export function runTargetBoundGitBuffer(
  args: readonly string[],
  cwd: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    input?: string | Buffer;
    maxBuffer?: number;
  },
): GitBufferResult {
  const res = spawnSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: options?.env ?? buildTargetBoundGitEnv(),
    input: options?.input,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: options?.maxBuffer ?? GIT_MAX_BUFFER_BYTES,
  });
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : (res.stderr ?? '');
  return {
    status: res.status ?? -1,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ''),
    stderr: res.error ? `${stderr} ${res.error.message}`.trim() : stderr,
  };
}

function runTargetBoundGitWithFd(
  args: readonly string[],
  cwd: string,
  stdio: ['ignore' | number, 'ignore' | number, 'pipe'],
  env?: NodeJS.ProcessEnv,
): { status: number; stderr: string } {
  const res = spawnSync(
    'git',
    ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      env: env ?? buildTargetBoundGitEnv(),
      stdio,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    },
  );
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  return {
    status: res.status ?? -1,
    stderr: res.error ? `${stderr} ${res.error.message}`.trim() : stderr,
  };
}

function runGitUtf8OrThrow(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const res = runTargetBoundGit(args, cwd, { env });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout.replace(/\n$/, '');
}

export function resolveTargetRepoIdentity(targetRepository: string): TargetSourceIdentity {
  const repoPath = resolveCanonicalTargetRepository(targetRepository);
  let gitDirRaw: string;
  let commonGitDirRaw: string;
  try {
    gitDirRaw = runGitUtf8OrThrow(['-C', repoPath, 'rev-parse', '--absolute-git-dir'], repoPath);
    const commonReported = runGitUtf8OrThrow(['-C', repoPath, 'rev-parse', '--git-common-dir'], repoPath);
    commonGitDirRaw = path.isAbsolute(commonReported) ? commonReported : path.resolve(repoPath, commonReported);
  } catch (err) {
    throw new RunApprovalError(
      'BASE_SHA_UNKNOWN',
      `target.repository '${repoPath}' is not a valid git repository: ${err instanceof Error ? err.message : String(err)}`,
      { targetRepository: repoPath },
    );
  }
  const gitDir = existsSync(gitDirRaw) ? realpathSync(gitDirRaw) : path.resolve(gitDirRaw);
  const commonGitDir = existsSync(commonGitDirRaw) ? realpathSync(commonGitDirRaw) : path.resolve(commonGitDirRaw);
  return { repoPath, gitDir, commonGitDir };
}

export function validateTargetBoundBaseSha(
  targetRepository: string,
  baseSha: string | undefined,
): { identity: TargetSourceIdentity; baseSha: string } {
  if (typeof baseSha !== 'string' || !HEX40.test(baseSha)) {
    throw new RunApprovalError(
      'BASE_SHA_UNKNOWN',
      `baseSha must be a full 40-character lowercase commit SHA, got '${String(baseSha ?? '')}'`,
      { baseSha: baseSha ?? null },
    );
  }
  const identity = resolveTargetRepoIdentity(targetRepository);
  const typeRes = runTargetBoundGit([`--git-dir=${identity.gitDir}`, 'cat-file', '-t', baseSha], identity.repoPath);
  if (typeRes.status !== 0 || typeRes.stdout.trim() !== 'commit') {
    throw new RunApprovalError(
      'BASE_SHA_UNKNOWN',
      `baseSha '${baseSha}' does not resolve to a commit object in ${identity.repoPath}`,
      { baseSha, targetRepository: identity.repoPath, objectType: typeRes.stdout.trim() || null },
    );
  }
  const verifyRes = runTargetBoundGit(
    [`--git-dir=${identity.gitDir}`, 'rev-parse', '--verify', '--end-of-options', `${baseSha}^{commit}`],
    identity.repoPath,
  );
  if (verifyRes.status !== 0 || verifyRes.stdout.trim() !== baseSha) {
    throw new RunApprovalError(
      'BASE_SHA_UNKNOWN',
      `baseSha '${baseSha}' could not be verified as a commit in ${identity.repoPath}`,
      { baseSha, targetRepository: identity.repoPath },
    );
  }
  return { identity, baseSha };
}

function readCanarySnapshot(repoPath: string, gitDir: string): TargetSourceCanary {
  const headPathRaw = runGitUtf8OrThrow([`--git-dir=${gitDir}`, 'rev-parse', '--git-path', 'HEAD'], repoPath);
  const indexPathRaw = runGitUtf8OrThrow([`--git-dir=${gitDir}`, 'rev-parse', '--git-path', 'index'], repoPath);
  const headPath = path.isAbsolute(headPathRaw) ? headPathRaw : path.resolve(gitDir, headPathRaw);
  const indexPath = path.isAbsolute(indexPathRaw) ? indexPathRaw : path.resolve(gitDir, indexPathRaw);
  const headRes = runTargetBoundGit([`--git-dir=${gitDir}`, 'rev-parse', '--verify', 'HEAD'], repoPath);
  const headOut = headRes.stdout.trim();
  const headCommit = headRes.status === 0 && HEX40.test(headOut) ? headOut : null;
  return {
    targetRepository: repoPath,
    gitDir,
    headCommit,
    headSha256: sha256FileIfPresent(headPath),
    indexSha256: sha256FileIfPresent(indexPath),
  };
}

export function captureSourceCanary(targetRepository: string): TargetSourceCanary {
  const identity = resolveTargetRepoIdentity(targetRepository);
  return readCanarySnapshot(identity.repoPath, identity.gitDir);
}

export function isSourceCanaryIntact(canary: TargetSourceCanary): boolean {
  try {
    const current = readCanarySnapshot(canary.targetRepository, canary.gitDir);
    return (
      current.headCommit === canary.headCommit &&
      current.headSha256 === canary.headSha256 &&
      current.indexSha256 === canary.indexSha256
    );
  } catch {
    return false;
  }
}

export function assertSourceCanaryIntact(canary: TargetSourceCanary): void {
  let current: TargetSourceCanary;
  try {
    current = readCanarySnapshot(canary.targetRepository, canary.gitDir);
  } catch (err) {
    throw new ObservedFixtureError(
      'SOURCE_MUTATED',
      `target repository SourceCanary check failed: ${err instanceof Error ? err.message : String(err)}`,
      { targetRepository: canary.targetRepository },
    );
  }
  if (
    current.headCommit !== canary.headCommit ||
    current.headSha256 !== canary.headSha256 ||
    current.indexSha256 !== canary.indexSha256
  ) {
    throw new ObservedFixtureError(
      'SOURCE_MUTATED',
      'target repository HEAD or index was mutated out-of-band during execution or verification',
      { before: canary, after: current },
    );
  }
}

export function createDeterministicCandidateCommit(
  repoPath: string,
  treeSha: string,
  baseSha: string,
  gitDir?: string,
): string {
  const env: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
    GIT_AUTHOR_NAME: REPRODUCIBLE_TARGET_BOUND_AUTHOR,
    GIT_AUTHOR_EMAIL: REPRODUCIBLE_TARGET_BOUND_EMAIL,
    GIT_COMMITTER_NAME: REPRODUCIBLE_TARGET_BOUND_AUTHOR,
    GIT_COMMITTER_EMAIL: REPRODUCIBLE_TARGET_BOUND_EMAIL,
    GIT_AUTHOR_DATE: REPRODUCIBLE_TARGET_BOUND_DATE,
    GIT_COMMITTER_DATE: REPRODUCIBLE_TARGET_BOUND_DATE,
    ...(gitDir !== undefined ? { GIT_DIR: gitDir } : {}),
  });
  const args = [
    'commit-tree',
    treeSha,
    '-p',
    baseSha,
    '-m',
    `goal-gen candidate (${baseSha})`,
  ];
  const commit = runGitUtf8OrThrow(args, repoPath, env);
  if (!HEX40.test(commit)) {
    throw new Error(`commit-tree returned invalid commit OID: ${commit}`);
  }
  return commit;
}

export interface MaterializeCheckoutInput {
  readonly targetRepository: string;
  readonly baseSha: string;
  readonly prefix?: string;
  readonly seedPatch?: Buffer;
}

export async function materializeDetachedBaseCheckout(
  input: MaterializeCheckoutInput,
): Promise<IsolatedCheckoutHandle> {
  const { identity, baseSha } = validateTargetBoundBaseSha(input.targetRepository, input.baseSha);
  const root = await mkdtemp(path.join(tmpdir(), input.prefix ?? 'goal-gen-tbx-'));
  const checkoutPath = path.join(root, 'repo');
  const baseGitDir = path.join(root, 'base.git');
  try {
    mkdirSync(checkoutPath, { recursive: true, mode: 0o700 });
    mkdirSync(baseGitDir, { recursive: true, mode: 0o700 });

    runGitUtf8OrThrow(['init', '-q', '--template='], checkoutPath);
    runGitUtf8OrThrow(['init', '-q', '--template=', '--bare'], baseGitDir);

    const revListPath = path.join(root, 'objects.list');
    const packPath = path.join(root, 'base.pack');
    try {
      {
        const revListOutFd = openSync(revListPath, 'wx', 0o600);
        try {
          const revListRes = runTargetBoundGitWithFd(
            [`--git-dir=${identity.gitDir}`, 'rev-list', '--objects', '--no-walk', baseSha],
            identity.repoPath,
            ['ignore', revListOutFd, 'pipe'],
          );
          if (revListRes.status !== 0) {
            throw new Error(`rev-list failed for ${baseSha}: ${revListRes.stderr.trim()}`);
          }
        } finally {
          closeSync(revListOutFd);
        }
      }

      {
        let revListInFd: number | undefined;
        let packOutFd: number | undefined;
        try {
          revListInFd = openSync(revListPath, 'r');
          packOutFd = openSync(packPath, 'wx', 0o600);
          const packRes = runTargetBoundGitWithFd(
            [`--git-dir=${identity.gitDir}`, 'pack-objects', '-q', '--stdout'],
            identity.repoPath,
            [revListInFd, packOutFd, 'pipe'],
          );
          if (packRes.status !== 0) {
            throw new Error(`pack-objects failed for ${baseSha}: ${packRes.stderr.trim()}`);
          }
        } finally {
          try {
            if (revListInFd !== undefined) {
              closeSync(revListInFd);
            }
          } finally {
            if (packOutFd !== undefined) {
              closeSync(packOutFd);
            }
          }
        }
      }

      {
        const packInFd = openSync(packPath, 'r');
        try {
          const unpackCheckout = runTargetBoundGitWithFd(
            ['unpack-objects', '-q'],
            checkoutPath,
            [packInFd, 'ignore', 'pipe'],
          );
          if (unpackCheckout.status !== 0) {
            throw new Error(`unpack-objects into checkout failed: ${unpackCheckout.stderr.trim()}`);
          }
        } finally {
          closeSync(packInFd);
        }
      }

      {
        const packInFd = openSync(packPath, 'r');
        try {
          const unpackBase = runTargetBoundGitWithFd(
            [`--git-dir=${baseGitDir}`, 'unpack-objects', '-q'],
            root,
            [packInFd, 'ignore', 'pipe'],
          );
          if (unpackBase.status !== 0) {
            throw new Error(`unpack-objects into baseGitDir failed: ${unpackBase.stderr.trim()}`);
          }
        } finally {
          closeSync(packInFd);
        }
      }
    } finally {
      rmSync(revListPath, { force: true });
      rmSync(packPath, { force: true });
    }

    const checkoutGitDir = path.join(checkoutPath, '.git');
    if (!statSync(checkoutGitDir).isDirectory()) {
      throw new Error('initialized checkout is missing .git directory');
    }
    const rawAttributesContent = '* -text -crlf -eol -filter -ident -working-tree-encoding\n';
    for (const gitDir of [checkoutGitDir, baseGitDir]) {
      const infoDir = path.join(gitDir, 'info');
      mkdirSync(infoDir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(infoDir, 'attributes'), rawAttributesContent, 'utf8');
    }
    writeFileSync(path.join(checkoutGitDir, 'shallow'), `${baseSha}\n`, 'utf8');
    runGitUtf8OrThrow(['-c', 'core.autocrlf=false', 'checkout', '-q', '--detach', baseSha], checkoutPath);
    runGitUtf8OrThrow([`--git-dir=${baseGitDir}`, 'update-ref', '--no-deref', 'HEAD', baseSha], root);
    runGitUtf8OrThrow([`--git-dir=${baseGitDir}`, 'update-ref', 'refs/heads/base', baseSha], root);

    if (input.seedPatch !== undefined && input.seedPatch.length > 0) {
      const applyEnv: NodeJS.ProcessEnv = buildTargetBoundGitEnv({
        GIT_DIR: checkoutGitDir,
        GIT_WORK_TREE: checkoutPath,
      });
      const checkRes = runTargetBoundGitBuffer(
        ['-c', 'core.autocrlf=false', 'apply', '--binary', '--check'],
        checkoutPath,
        {
          env: applyEnv,
          input: input.seedPatch,
        },
      );
      if (checkRes.status !== 0) {
        throw new Error(`seedPatch apply --check failed: ${checkRes.stderr.trim()}`);
      }
      const applyRes = runTargetBoundGitBuffer(
        ['-c', 'core.autocrlf=false', 'apply', '--binary', '--index'],
        checkoutPath,
        {
          env: applyEnv,
          input: input.seedPatch,
        },
      );
      if (applyRes.status !== 0) {
        throw new Error(`seedPatch apply --index failed: ${applyRes.stderr.trim()}`);
      }
    }

    return {
      root,
      checkoutPath,
      baseGitDir,
      baseSha,
      cleanup: async () => {
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
