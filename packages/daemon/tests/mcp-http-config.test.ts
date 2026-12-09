import { AddMcpServerRequestSchema } from '@harnessmate/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseMcpPairInvitation } from '../src/core/mcp-pair-invitation.js';
import { buildAddMcpArgs, McpService } from '../src/core/mcp-service.js';
import { execCliQuick, resolveBinary } from '../src/harnesses/process.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';

vi.mock('../src/harnesses/process.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/harnesses/process.js')>(),
  execCliQuick: vi.fn(),
  resolveBinary: vi.fn(),
}));

const endpoint = 'https://mcp.example.invalid/mcp';
const payload = { name: 'fixture', targetHarnesses: ['agy'], transport: 'http', url: endpoint };
const rawSecret = 'fixture_bearer_value';
const invitationSecret = 's'.repeat(43);
const invitationId = 'i'.repeat(22);
const fingerprint = 'Af'.repeat(32);

describe('external MCP configuration', () => {
  beforeEach(() => vi.resetAllMocks());

  it('builds CLI arguments for Codex environment auth and per-CLI HTTP/SSE headers', () => {
    const bearer = AddMcpServerRequestSchema.parse({ ...payload, bearerTokenEnvVar: 'MCP_FIXTURE_TOKEN' });
    expect(buildAddMcpArgs('codex', bearer)).toEqual([
      'mcp', 'add', 'fixture', '--url', endpoint, '--bearer-token-env-var', 'MCP_FIXTURE_TOKEN',
    ]);

    const headers = { aUtHoRiZaTiOn: 'Bearer fixture', 'X-Tag': 'fixture: another value' };
    const http = AddMcpServerRequestSchema.parse({ ...payload, headers });
    expect(buildAddMcpArgs('agy', http)).toEqual([
      'mcp', 'add', '--type', 'http', '--header', 'aUtHoRiZaTiOn: Bearer fixture',
      '--header', 'X-Tag: fixture: another value', 'fixture', endpoint,
    ]);
    expect(buildAddMcpArgs('claude', { ...http, transport: 'sse' })).toEqual([
      'mcp', 'add', '--transport', 'sse', 'fixture', endpoint, '--header', 'aUtHoRiZaTiOn: Bearer fixture',
      '--header', 'X-Tag: fixture: another value',
    ]);
  });

  it('rejects unsupported CLI features and invalid authentication input explicitly', () => {
    const bearer = AddMcpServerRequestSchema.parse({ ...payload, bearerTokenEnvVar: 'MCP_FIXTURE_TOKEN' });
    const header = AddMcpServerRequestSchema.parse({ ...payload, headers: { 'X-Tag': 'value' } });
    expect(() => buildAddMcpArgs('codex', header)).toThrow('--header');
    expect(() => buildAddMcpArgs('agy', bearer)).toThrow('--bearer-token-env-var');
    expect(() => buildAddMcpArgs('claude', bearer)).toThrow('--bearer-token-env-var');
    for (const cli of ['codex', 'agy'] as const) {
      expect(() => buildAddMcpArgs(cli, { ...header, transport: 'sse' })).toThrow(/only supports/);
    }
    expect(AddMcpServerRequestSchema.safeParse({ ...payload, headers: { 'X-Tag': 'one', 'x-tag': 'two' } }).success).toBe(false);
    expect(AddMcpServerRequestSchema.safeParse({ ...bearer, headers: { aUtHoRiZaTiOn: 'Bearer fixture' } }).success).toBe(false);
    expect(AddMcpServerRequestSchema.safeParse({ ...payload, headers: { 'X-Tag': 'one\r\ntwo' } }).success).toBe(false);
    expect(AddMcpServerRequestSchema.safeParse({ ...bearer, bearerTokenEnvVar: 'INVALID NAME' }).success).toBe(false);
    expect(AddMcpServerRequestSchema.safeParse({ ...header, transport: 'stdio' }).success).toBe(false);
  });

  it('keeps credentialed CLI output and mixed-case Authorization out of returned data', async () => {
    vi.mocked(resolveBinary).mockResolvedValue('fixture-agy.exe');
    vi.mocked(execCliQuick)
      .mockResolvedValueOnce({ stdout: '', stderr: rawSecret, exitCode: 1 })
      .mockResolvedValueOnce({ stdout: 'fixture  http  enabled  ' + endpoint + '?token=' + rawSecret +
        '  aUtHoRiZaTiOn: Bearer ' + rawSecret, stderr: '', exitCode: 0 });
    const service = new McpService(new HarnessRegistry());
    const req = AddMcpServerRequestSchema.parse({ ...payload, headers: { AUTHORIZATION: 'Bearer ' + rawSecret } });
    const result = await service.addServer(req);
    const entries = await service.listAllServers(['agy']);
    expect(result.results[0]?.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(rawSecret);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.commandOrUrl).toBe(endpoint);
    expect(JSON.stringify(entries)).not.toContain(rawSecret);
    expect(vi.mocked(execCliQuick).mock.calls[0]?.[1]).toContain('AUTHORIZATION: Bearer ' + rawSecret);
  });

  it('parses the mobile invitation credentials separately from the candidate endpoint', () => {
    const uri = 'harnessmate-mcp://pair?v=1&hosts=192.168.0.5%2Cfd00%3A%3A2&port=8843&tls=1&fp=' +
      fingerprint + '&invite=' + invitationId + '&secret=' + invitationSecret;
    const invitation = parseMcpPairInvitation(uri);
    expect(invitation).toEqual({
      endpoints: ['https://192.168.0.5:8843/mcp', 'https://[fd00::2]:8843/mcp'],
      inviteId: invitationId,
      secret: invitationSecret,
      certFingerprintSha256: fingerprint.toLowerCase(),
    });
    expect(parseMcpPairInvitation(uri.replace('tls=1&fp=' + fingerprint, 'tls=0&fp=')).certFingerprintSha256).toBeUndefined();
    expect(() => parseMcpPairInvitation(uri.replace(fingerprint, ''))).toThrow('Invalid HarnessMate MCP pairing invitation');
    expect(() => parseMcpPairInvitation(uri.replace('192.168.0.5', '127.0.0.1'))).toThrow();
    expect(() => parseMcpPairInvitation(uri + '&secret=' + invitationSecret)).toThrow();
  });
});
