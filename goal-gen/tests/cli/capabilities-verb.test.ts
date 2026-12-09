import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../backend/src/cli/index';
import { RepositoryGoalRequestSchemaVersion } from '../../backend/src/contracts/request';
import { RunEventSchemaVersion } from '../../backend/src/contracts/run-event';
import { PROTOCOL_STDOUT_FINALIZE_MS, PROTOCOL_STDOUT_MAX_EVENT_BYTES, PROTOCOL_STDOUT_MAX_QUEUED_BYTES } from '../../backend/src/events/protocol-stdout-writer';
import { ProviderCapabilitiesSchemaVersion, ProviderProtocolVersion, ProviderStubScenarios } from '../../backend/src/cli/provider-capabilities';

let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => { stdout.mockRestore(); stderr.mockRestore(); });
const out = (): string => stdout.mock.calls.map((call: unknown[]) => String(call[0])).join('');
const err = (): string => stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('');
async function artifactVersion(): Promise<string> {
  const metadata = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  if (typeof metadata.version !== 'string') throw new Error('test package metadata has no version');
  return metadata.version;
}

describe('capabilities verb (PP-01)', () => {
  async function expectCapabilities(argv: string[]): Promise<void> {
    expect(await main(['capabilities', ...argv])).toBe(0);
    expect(err()).toBe('');
    const result = JSON.parse(out()) as Record<string, unknown>;
    expect(result).toMatchObject({
      schemaVersion: ProviderCapabilitiesSchemaVersion,
      protocolVersion: ProviderProtocolVersion,
      engineVersion: await artifactVersion(),
      requestSchemaVersion: RepositoryGoalRequestSchemaVersion,
      runEventSchemaVersion: RunEventSchemaVersion,
    });
    expect(result.operations).toEqual(['capabilities', 'request.create', 'request.validate', 'run', 'version']);
    expect(new Set(result.operations as string[]).size).toBe((result.operations as string[]).length);
    expect(result.capabilities).toEqual(['run.cancel.os-signal', 'run.executor.stub', 'run.gate.noninteractive', 'run.stdout.jsonl', 'run.timeout']);
    expect(new Set(result.capabilities as string[]).size).toBe((result.capabilities as string[]).length);
    expect(result.stubScenarios).toEqual(ProviderStubScenarios);
    expect(new Set(result.stubScenarios as string[]).size).toBe((result.stubScenarios as string[]).length);
    expect(result.limits).toEqual({ maxEventBytes: PROTOCOL_STDOUT_MAX_EVENT_BYTES, maxQueuedBytes: PROTOCOL_STDOUT_MAX_QUEUED_BYTES, writerFinalizationTimeoutMs: PROTOCOL_STDOUT_FINALIZE_MS });
    expect(out().endsWith('\n')).toBe(true);
  }
  it('emits the static protocol object by default', async () => { await expectCapabilities([]); });
  it('emits the static protocol object with --json', async () => { await expectCapabilities(['--json']); });

  it('agrees with the installed-artifact version verb', async () => {
    expect(await main(['capabilities', '--json'])).toBe(0);
    const capabilities = JSON.parse(out()) as { engineVersion: string };
    stdout.mockClear(); stderr.mockClear();
    expect(await main(['version', '--json'])).toBe(0);
    expect(err()).toBe('');
    expect(JSON.parse(out())).toEqual({ engineVersion: capabilities.engineVersion });
    expect(capabilities.engineVersion).toBe(await artifactVersion());
  });

  it('--protocol v1 is the unchanged v1 object', async () => {
    expect(await main(['capabilities', '--json'])).toBe(0);
    const plain = out();
    stdout.mockClear();
    expect(await main(['capabilities', '--json', '--protocol', 'v1'])).toBe(0);
    expect(out()).toBe(plain);
  });

  it('--protocol v2 advertises both protocols and the agx real-run capability, never the legacy one', async () => {
    expect(await main(['capabilities', '--json', '--protocol', 'v2'])).toBe(0);
    expect(err()).toBe('');
    const result = JSON.parse(out()) as { protocolVersion: string; supportedProtocols: string[]; capabilities: string[]; schemaVersion: string; engineVersion: string };
    expect(result.protocolVersion).toBe('yellow-goal/provider-protocol/v2');
    expect(result.supportedProtocols).toEqual(['yellow-goal/provider-protocol/v1', 'yellow-goal/provider-protocol/v2']);
    expect(result.capabilities).toContain('run.executor.agx-claude-code');
    expect(result.capabilities).toContain('run.executor.stub');
    expect(result.capabilities).not.toContain('run.executor.claude-code');
    expect(new Set(result.capabilities).size).toBe(result.capabilities.length);
    expect(result.schemaVersion).toBe(ProviderCapabilitiesSchemaVersion);
    expect(result.engineVersion).toBe(await artifactVersion());
  });

  it('--protocol v3 advertises v1, v2 and v3 plus run.target-bound, never the legacy executor (TBX-R28)', async () => {
    expect(await main(['capabilities', '--json', '--protocol', 'v3'])).toBe(0);
    expect(err()).toBe('');
    const result = JSON.parse(out()) as Record<string, unknown> & { capabilities: string[] };
    expect(result.protocolVersion).toBe('yellow-goal/provider-protocol/v3');
    expect(result.supportedProtocols).toEqual([
      'yellow-goal/provider-protocol/v1', 'yellow-goal/provider-protocol/v2', 'yellow-goal/provider-protocol/v3',
    ]);
    expect(result.capabilities).toEqual([
      'run.cancel.os-signal', 'run.executor.agx-claude-code', 'run.executor.stub',
      'run.gate.noninteractive', 'run.stdout.jsonl', 'run.target-bound', 'run.timeout',
    ]);
    expect(result.capabilities).not.toContain('run.executor.claude-code');
    expect(result.schemaVersion).toBe(ProviderCapabilitiesSchemaVersion);
    expect(result.engineVersion).toBe(await artifactVersion());
    // Apart from the protocol identity and the added capability, v3 discovery equals v2.
    stdout.mockClear();
    expect(await main(['capabilities', '--json', '--protocol', 'v2'])).toBe(0);
    const v2 = JSON.parse(out()) as Record<string, unknown> & { capabilities: string[] };
    const strip = ({ protocolVersion: _p, supportedProtocols: _s, capabilities: _c, ...rest }: Record<string, unknown>) => rest;
    expect(strip(result)).toEqual(strip(v2));
    expect(result.capabilities.filter((c) => c !== 'run.target-bound')).toEqual(v2.capabilities);
  });

  it('--protocol v2 output is byte-identical to the pinned v2 object (TBX-R28)', async () => {
    expect(await main(['capabilities', '--json', '--protocol', 'v2'])).toBe(0);
    expect(out()).toBe(`${JSON.stringify({
      schemaVersion: ProviderCapabilitiesSchemaVersion,
      engineVersion: await artifactVersion(),
      requestSchemaVersion: RepositoryGoalRequestSchemaVersion,
      runEventSchemaVersion: RunEventSchemaVersion,
      operations: ['capabilities', 'request.create', 'request.validate', 'run', 'version'],
      stubScenarios: ProviderStubScenarios,
      limits: { maxEventBytes: PROTOCOL_STDOUT_MAX_EVENT_BYTES, maxQueuedBytes: PROTOCOL_STDOUT_MAX_QUEUED_BYTES, writerFinalizationTimeoutMs: PROTOCOL_STDOUT_FINALIZE_MS },
      protocolVersion: 'yellow-goal/provider-protocol/v2',
      supportedProtocols: ['yellow-goal/provider-protocol/v1', 'yellow-goal/provider-protocol/v2'],
      capabilities: ['run.cancel.os-signal', 'run.executor.agx-claude-code', 'run.executor.stub', 'run.gate.noninteractive', 'run.stdout.jsonl', 'run.timeout'],
    })}\n`);
  });

  it.each([['v4'], ['']])('rejects unsupported --protocol %j with exit 2', async (value) => {
    expect(await main(['capabilities', '--protocol', value])).toBe(2);
    expect(out()).toBe('');
    expect(JSON.parse(err())).toMatchObject({ error: { code: 'USAGE_ERROR' } });
  });

  it('rejects unexpected positionals before producing stdout', async () => {
    expect(await main(['capabilities', 'extra'])).toBe(2);
    expect(out()).toBe('');
    expect(JSON.parse(err())).toMatchObject({ error: { code: 'USAGE_ERROR' } });
  });
});
