const SANDBOX_PREFLIGHT_PROOF_BRAND: unique symbol = Symbol('SandboxPreflightProof');

export type SandboxAuthMode = 'subscription' | 'api-key';

export interface SandboxReadOnlyMount {
  /** Host path to mount read-only (must exist and not be a symlink). */
  readonly source: string;
  /** Mount destination inside the sandbox (defaults to `source`; for checkout mounts, `<checkoutPath>/<relPath>`). */
  readonly target?: string;
}

export interface SandboxBindMount {
  /** Host file or directory path for selective credential/config exposure. */
  readonly source: string;
  /** Destination path inside the sandbox (relative paths resolve against `sandboxHome`). */
  readonly target?: string;
  /** Defaults to `true` (read-only) unless explicitly set to `false`. */
  readonly readOnly?: boolean;
}

export interface SandboxHomeSeedFile {
  /** Host file path to copy into an ephemeral isolated `$HOME` directory before spawn. */
  readonly source: string;
  /** Relative path inside `sandboxHome` (e.g. `.claude/.credentials.json`). */
  readonly relativeTarget: string;
  /** Optional POSIX permissions mode applied to the staged file (e.g. `0o600`). */
  readonly mode?: number;
}

export interface SandboxPreflightDiagnostics {
  readonly platform: NodeJS.Platform;
  readonly bwrapPath: string | null;
  readonly probeCommand: readonly string[];
  readonly probeExitCode: number | null;
  readonly probeSignal: NodeJS.Signals | null;
  readonly probeStderr: string;
  readonly apparmorRestrictUnprivilegedUserns: string | null;
  readonly unprivilegedUsernsClone: string | null;
  readonly maxUserNamespaces: string | null;
  readonly hints: readonly string[];
}

export interface SandboxPreflightProof {
  readonly [SANDBOX_PREFLIGHT_PROOF_BRAND]: true;
  readonly adapter: string;
  readonly verifiedAt: string;
  readonly capabilities: {
    readonly userns: boolean;
    readonly pidns: boolean;
    readonly netns: boolean;
  };
}

export function createSandboxPreflightProof(input: {
  readonly adapter: string;
  readonly verifiedAt?: string;
  readonly capabilities: {
    readonly userns: boolean;
    readonly pidns: boolean;
    readonly netns: boolean;
  };
}): SandboxPreflightProof {
  return {
    [SANDBOX_PREFLIGHT_PROOF_BRAND]: true,
    adapter: input.adapter,
    verifiedAt: input.verifiedAt ?? new Date().toISOString(),
    capabilities: { ...input.capabilities },
  };
}

export function isSandboxPreflightProof(value: unknown): value is SandboxPreflightProof {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<PropertyKey, unknown>;
  if (record[SANDBOX_PREFLIGHT_PROOF_BRAND] !== true) return false;
  if (typeof record.adapter !== 'string' || record.adapter.length === 0) return false;
  if (typeof record.verifiedAt !== 'string' || record.verifiedAt.length === 0) return false;
  const caps = record.capabilities;
  if (typeof caps !== 'object' || caps === null) return false;
  const capsRecord = caps as Record<string, unknown>;
  return (
    typeof capsRecord.userns === 'boolean' &&
    typeof capsRecord.pidns === 'boolean' &&
    typeof capsRecord.netns === 'boolean'
  );
}

export type PreflightResult =
  | {
      readonly ok: true;
      readonly adapter: string;
      readonly proof: SandboxPreflightProof;
      readonly bwrapPath?: string;
      readonly bwrapVersion?: string;
    }
  | {
      readonly ok: false;
      readonly adapter: string;
      readonly code: 'SANDBOX_UNAVAILABLE';
      readonly message: string;
      readonly diagnostics: SandboxPreflightDiagnostics;
    };

export interface WorkerSandboxProfile {
  /** Isolated detached baseSha checkout (mounted `--bind` RW). Never the source target repository. */
  readonly checkoutPath: string;
  /** Manifest-declared dependency mounts inside `checkoutPath` (mounted `--ro-bind`). */
  readonly roMounts: readonly SandboxReadOnlyMount[];
  /** Auth mode for credential/env policy (`TBX-R4`); never exposes host `$HOME` wholesale. */
  readonly authMode: SandboxAuthMode;
  /** Extra host toolchain paths to bind read-only (beyond `/usr` and resolved runtime prefixes). */
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  /** Minimal credential binds established by probe (e.g. `.claude` subset). Empty by default. */
  readonly credentialBinds?: readonly SandboxBindMount[];
  /** Optional ephemeral seed files copied into an isolated temp `$HOME` before spawn. */
  readonly homeSeedFiles?: readonly SandboxHomeSeedFile[];
  /** Explicit allowlisted env vars for worker (e.g. `ANTHROPIC_API_KEY` only when `authMode === 'api-key'`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Sandbox `$HOME` path backed by empty `--tmpfs` or ephemeral seeded dir (never host `$HOME`). */
  readonly sandboxHome?: string;
  /** Default `false` for worker (needs API access); tests may set `true`. */
  readonly unshareNet?: boolean;
}

export interface VerifierSandboxProfile {
  /** Separate clean verification checkout (mounted `--bind` RW). */
  readonly checkoutPath: string;
  /** Manifest-declared dependency mounts (mounted `--ro-bind`, kernel `MS_RDONLY`). */
  readonly roMounts: readonly SandboxReadOnlyMount[];
  /** Extra host toolchain paths to bind read-only (never host `$HOME` or credential paths). */
  readonly extraRoBinds?: readonly SandboxReadOnlyMount[];
  /** Explicit non-credential env overrides; credential/secret vars are always rejected/stripped. */
  readonly safeEnv?: Readonly<Record<string, string | undefined>>;
}

export interface SandboxExecRequest {
  /** Executable to run inside the sandbox (e.g. `'claude'`, `'sh'`, `process.execPath`). */
  readonly command: string;
  readonly args: readonly string[];
  /** Must be `checkoutPath` or a descendant of `checkoutPath` (validated before spawn). */
  readonly cwd: string;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Grace period between SIGTERM and SIGKILL across the sandboxed process tree (default `5_000` ms). */
  readonly sigkillGraceMs?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
}

export type SandboxKillReason =
  | 'none'
  | 'timeout'
  | 'cancel'
  | 'spawn-error'
  | 'sandbox-error'
  | 'sandbox-unavailable';

export interface SandboxResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly killReason: SandboxKillReason;
  readonly spawnErrorMessage?: string;
  readonly sandboxErrorMessage?: string;
  readonly stdoutTruncated?: boolean;
  readonly stderrTruncated?: boolean;
  readonly processGroupSurvived?: boolean;
  /** Populated when `killReason === 'sandbox-unavailable'`. */
  readonly diagnostics?: SandboxPreflightDiagnostics;
}

export interface SandboxAdapter {
  readonly kind: string;
  preflight(): Promise<PreflightResult>;
  runWorker(profile: WorkerSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult>;
  runVerifier(profile: VerifierSandboxProfile, request: SandboxExecRequest): Promise<SandboxResult>;
}
