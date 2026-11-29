import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageService } from '../src/core/usage-service.js';
import { HarnessCommandTools } from '../src/core/harness-commands.js';
import { inspectAgyCommand, runAgyCommand } from '../src/harnesses/agy-commands.js';
import { AgyAdapter } from '../src/harnesses/agy/agy-driver.js';
import { createAgyLaunchContext } from '../src/harnesses/agy/agy-launch-context.js';
import { AGY_QUOTA_UNAVAILABLE_MESSAGE, probeAgyUsageViaCli } from '../src/harnesses/agy/agy-usage.js';
import { AgyNativeEcosystemService } from '../src/harnesses/agy/native/ecosystem/service.js';
import { AgyNativeCommandCatalogService, AgyNativeCommandRouter,
  makeSyntheticBinding, makeSyntheticVerifiedSignals } from '../src/harnesses/agy/native/commands/index.js';
import { mintAgyDispatchProvenance } from '../src/harnesses/agy/native/wiring/provenance.js';
import * as processes from '../src/harnesses/process.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';
import type { Session } from '@harnessmate/protocol';

const profile = {
  instanceId: 'agy-audit', displayName: 'AGY audit', authMethod: 'oauth-personal' as const,
  isolationMode: 'official_default' as const, enabled: true,
  defaults: { linkGlobalSkills: false, syncGlobalRules: false, additionalDirectories: [] },
};
const launchContext = () => createAgyLaunchContext({ ...profile, binaryPath: 'must-not-start-agy',
  geminiDir: 'D:/HarnessMate/nonexistent-compliance-profile' });
afterEach(() => vi.restoreAllMocks());

describe('AGY active quota queries stay disabled', () => {
  it('does not resolve or execute CLI even for forced dashboard refreshes and multiple profiles', async () => {
    const resolve = vi.spyOn(processes, 'resolveBinary');
    const execute = vi.spyOn(processes, 'execCliQuick');
    const registry = new HarnessRegistry();
    for (const instanceId of ['agy-audit-a', 'agy-audit-b']) {
      registry.register(new AgyAdapter({ profile: { ...profile, instanceId },
        profilesRootDir: 'D:/HarnessMate/nonexistent-compliance-profiles', applyWindowsAcl: false }));
    }
    const usage = new UsageService(null, registry);
    try {
      for (const forceRefresh of [false, true, true]) {
        const accounts = await usage.collectAccountUsage({ forceRefresh });
        expect(accounts).toHaveLength(2);
        for (const account of accounts) {
          expect(account.rateLimits).toEqual([]);
          expect(account.error).toBe(AGY_QUOTA_UNAVAILABLE_MESSAGE);
        }
      }
      const ctx = launchContext();
      ctx.hasLocalTokenFile = vi.fn(() => { throw new Error('must not read credentials'); });
      expect((await probeAgyUsageViaCli(ctx)).rateLimits).toEqual([]);
      expect(ctx.hasLocalTokenFile).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally { usage.dispose(); }
  });

  it('blocks low-level query aliases and returns a local explanation for chat /usage', async () => {
    const execute = vi.spyOn(processes, 'execCliQuick');
    await expect(inspectAgyCommand('must-not-start', 'D:/', '/usage')).rejects.toThrow(AGY_QUOTA_UNAVAILABLE_MESSAGE);
    for (const command of ['/usage', '/quota', ' /USAGE details']) {
      await expect(runAgyCommand('must-not-start', { cwd: 'D:/', permissionMode: 'manual' },
        command, null, new AbortController().signal)).rejects.toThrow(AGY_QUOTA_UNAVAILABLE_MESSAGE);
    }
    const tools = new HarnessCommandTools(() => undefined, {});
    expect(await tools.getUsage({ harnessKind: 'agy', harnessId: 'agy-audit' } as Session))
      .toBe(AGY_QUOTA_UNAVAILABLE_MESSAGE);
    expect(execute).not.toHaveBeenCalled();
  });

  it('never calls an ecosystem usage executor even with valid opt-in and source', async () => {
    const runUsageQuery = vi.fn(async () => ({ output: 'unexpected quota' }));
    const service = new AgyNativeEcosystemService({ gates: { officialOptInQueryEnabled: true },
      officialQueryExecutor: { runUsageQuery } });
    const result = await service.runOptInOfficialQuery({ queryKind: 'usage', profile,
      launchContext: launchContext(), workspaceRoot: 'D:/', source: 'agy_cli', profileVerified: true,
      userOptInConfirmed: true, provenance: mintAgyDispatchProvenance('human_direct', 'desktop') });
    expect(result.executed).toBe(false);
    expect(result.reasonCode).toBe('ACTIVE_QUOTA_QUERY_DISABLED');
    expect(runUsageQuery).not.toHaveBeenCalled();
  });
});

describe('AGY native router requires a real source proof', () => {
  it('rejects missing, forged, serialized and automated sources while preserving genuine user commands', async () => {
    const catalog = new AgyNativeCommandCatalogService();
    const binding = makeSyntheticBinding();
    const { snapshot } = catalog.updateBindingSignals(binding, makeSyntheticVerifiedSignals());
    const querySkills = vi.fn(async () => ({ skills: [] }));
    const router = new AgyNativeCommandRouter({ catalog, querySkills });
    const input = { binding, receiptId: 'source-proof-test', request: {
      bindingGeneration: binding.generation, catalogRevision: snapshot.capabilitiesRevision,
      capabilityId: 'AGY-E01', actionKey: 'query_skills', args: {}, idempotencyKey: 'source-proof-test',
    } };
    const genuine = mintAgyDispatchProvenance('human_direct', 'desktop');
    for (const provenance of [undefined, { ...genuine, verifiedByHost: true },
      JSON.parse(JSON.stringify(genuine)), mintAgyDispatchProvenance('plugin_automated', 'plugin')]) {
      await expect(router.executeCommand({ ...input, provenance }))
        .rejects.toMatchObject({ code: 'CONSUMER_PROVENANCE_BLOCKED' });
    }
    expect(querySkills).not.toHaveBeenCalled();
    expect((await router.executeCommand({ ...input, provenance: genuine })).kind).toBe('inspect');
    expect(querySkills).toHaveBeenCalledTimes(1);
  });
});
