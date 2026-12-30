import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HmAdapter } from '../../harnesses/hm-adapter.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { createStandardDriverPlugin } from '../harness-driver-factory.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

const IS_WIN = process.platform === 'win32';
const DEFAULT_PROVIDER_INSTANCE_ID = 'harness-hm';

/**
 * Derives an isolated, traversal-safe HM CLI session state directory strictly
 * beneath the trusted kernel dataDir. Never reads stateDir from frontend/workspace config.
 */
export function resolveHmInstanceStateDir(
  dataDir: unknown,
  providerInstanceId: string,
  harnessId: string,
): string | undefined {
  if (typeof dataDir !== 'string' || !dataDir.trim() || dataDir.includes('\0')) return undefined;
  const trimmed = dataDir.trim();
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//') || !path.isAbsolute(trimmed)) return undefined;
  if (IS_WIN) {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx !== -1) {
      const validDrive = colonIdx === 1 && /^[a-zA-Z]$/.test(trimmed.charAt(0));
      if (!validDrive || trimmed.indexOf(':', colonIdx + 1) !== -1) return undefined;
    }
  }
  const root = path.resolve(trimmed, 'hm-cli', 'sessions');
  const hash = createHash('sha256')
    .update(`${providerInstanceId}\0${harnessId}`)
    .digest('hex')
    .slice(0, 32);
  const target = path.join(root, `inst-${hash}`);
  const rel = path.relative(root, target);
  if (!rel || rel === '.' || rel === '..' || rel.includes(path.sep) || path.isAbsolute(rel)) {
    return undefined;
  }
  return target;
}

export function apply(ctx: HostPluginContext, config: Readonly<Record<string, unknown>>) {
  const pluginId = 'core.harness.hm';
  const kernel = requireKernelRuntime(ctx, pluginId);
  const rawKernel = ctx.kernel as { paths?: { dataDir?: unknown } } | undefined;
  const trustedDataDir = rawKernel?.paths ? kernel.paths.dataDir : undefined;
  const providerInstanceId = ctx.instanceId ?? DEFAULT_PROVIDER_INSTANCE_ID;
  const worker = fileURLToPath(new URL('./hm-worker.mjs', import.meta.url));
  const create = (id: string, displayName?: string, endpoint?: string, authToken?: string) => {
    const trusted = process.env.HM_BASE_URL?.trim();
    const baseUrl = endpoint?.trim() || trusted || '';
    const model = (typeof config.model === 'string' && config.model.trim()) || process.env.HM_MODEL?.trim() || '';
    const stateDir = resolveHmInstanceStateDir(trustedDataDir, providerInstanceId, id);
    const resolvedApiKey =
      (typeof authToken === 'string' && authToken.trim()) ||
      (trusted && baseUrl === trusted ? process.env.HM_API_KEY : undefined);
    return new HmAdapter(id, {
      worker,
      model,
      displayName,
      baseUrl,
      apiKey: resolvedApiKey,
      stateDir,
    });
  };
  createStandardDriverPlugin({
    pluginId,
    driverId: 'hm',
    defaultInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
    categoryContract: 'harness.driver.hm.v1',
    legacyServiceName: 'harness.hm',
    supportedCommands: [
      { command: 'model', description: '查看当前模型', supported: true, source: 'builtin' },
      { command: 'plan', description: '进入只读计划模式', supported: true, source: 'builtin' },
    ],
    createPrimaryAdapter: ({ defaultHarnessId, settings }) =>
      create(defaultHarnessId, settings.displayName, settings.apiBaseUrl, settings.authToken),
    createSecondaryAdapter: ({ instance }) =>
      create(instance.instanceId, instance.displayName, instance.apiBaseUrl, instance.authToken),
  }, { registry: kernel.registry, config: kernel.config, overrides: kernel.customAdapters }).apply(ctx, config);
}
