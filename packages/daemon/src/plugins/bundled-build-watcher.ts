import fs from 'node:fs';
import path from 'node:path';
import type { PluginManager } from './plugin-manager.js';

export interface ActiveTurnScope {
  sessionId: string;
  harnessId: string;
  providerInstanceId?: string;
  dataInstanceId: string;
}

export interface ReloadPluginDescriptor {
  id: string;
  instanceId?: string;
  enabled?: boolean;
  category?: string;
  hasRuntimeHook?: boolean;
  provides?: readonly string[];
  inject?: readonly string[];
  dependencies?: Record<string, { contract?: string } | string> | readonly ({ contract?: string } | string)[];
}

const SAFE_NON_UI_RELOAD_PLUGINS = new Set([
  'core.account-usage',
  'core.harness-commands',
  'hm.plugin.history-import',
  'hm.plugin.session-search-fts',
  'hm.plugin.session-snooze',
  'hm.plugin.task-summary',
]);

function isSafeNonUiPluginId(id: string): boolean {
  return SAFE_NON_UI_RELOAD_PLUGINS.has(id) || id.startsWith('hm.plugin.history-source-');
}

function dependencyContracts(meta: ReloadPluginDescriptor): string[] {
  const out = new Set<string>();
  for (const contract of meta.inject ?? []) {
    if (contract) out.add(contract);
  }
  const deps = meta.dependencies;
  if (deps) {
    const entries = Array.isArray(deps) ? deps : Object.values(deps);
    for (const dep of entries) {
      if (typeof dep === 'string' && dep) out.add(dep);
      else if (dep && typeof dep === 'object' && typeof dep.contract === 'string' && dep.contract) {
        out.add(dep.contract);
      }
    }
  }
  return [...out];
}

/** Fail-safe scoped check for `--watch-plugins` bundled hot reloads.
 * Only allows immediate reload during active turns when every affected plugin
 * (including transitive dependents via `provides`/`inject`) is isolated from
 * active runtime, data, hooks, mid-turn tools, and active harness drivers. */
export function shouldDeferBundledReload(input: {
  changedIds?: readonly string[];
  activeTurns: readonly ActiveTurnScope[];
  plugins: readonly ReloadPluginDescriptor[];
  resolveDriverInstanceId?: (harnessId: string) => string | undefined;
}): boolean {
  const { changedIds, activeTurns, plugins, resolveDriverInstanceId } = input;
  if (activeTurns.length === 0) return false;
  if (!changedIds || changedIds.length === 0) return true;

  const byPluginId = new Map<string, ReloadPluginDescriptor>();
  const instanceToPluginId = new Map<string, string>();
  for (const plugin of plugins) {
    if (!byPluginId.has(plugin.id) || plugin.enabled !== false) {
      byPluginId.set(plugin.id, plugin);
    }
    instanceToPluginId.set(plugin.id, plugin.id);
    if (plugin.instanceId) instanceToPluginId.set(plugin.instanceId, plugin.id);
  }

  const activeDriverPluginIds = new Set<string>();
  const activeDataPluginIds = new Set<string>();
  for (const turn of activeTurns) {
    if (turn.dataInstanceId) {
      activeDataPluginIds.add(instanceToPluginId.get(turn.dataInstanceId) ?? turn.dataInstanceId);
    }
    if (turn.providerInstanceId) {
      activeDriverPluginIds.add(instanceToPluginId.get(turn.providerInstanceId) ?? turn.providerInstanceId);
    }
    const resolvedDriver = resolveDriverInstanceId?.(turn.harnessId);
    if (resolvedDriver) {
      activeDriverPluginIds.add(instanceToPluginId.get(resolvedDriver) ?? resolvedDriver);
    }
  }

  // Expand changed plugins to include active transitive consumers so a reload
  // cascade matching `PluginHost.stopDependents` is also checked.
  const affected = new Set<string>(changedIds);
  const queue = [...changedIds];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const current = byPluginId.get(currentId);
    const provided = new Set(current?.provides ?? []);
    if (provided.size === 0) continue;
    for (const candidate of plugins) {
      if (candidate.enabled === false || affected.has(candidate.id)) continue;
      if (dependencyContracts(candidate).some((contract) => provided.has(contract))) {
        affected.add(candidate.id);
        queue.push(candidate.id);
      }
    }
  }

  for (const id of affected) {
    const meta = byPluginId.get(id);
    if (!meta) return true;
    if (meta.hasRuntimeHook) return true;
    if (id === 'hm.plugin.session-runtime-default' || meta.provides?.includes('session.runtime.v1')) return true;
    if (activeDataPluginIds.has(id) || meta.provides?.includes('session.data.v1')) return true;
    if (meta.provides?.includes('session.interaction.internal')) return true;
    if (meta.category === 'ui') continue;
    if (meta.category === 'harness') {
      if (activeDriverPluginIds.has(id)) return true;
      continue;
    }
    if (isSafeNonUiPluginId(id)) continue;
    return true;
  }

  return false;
}

/** One private directory per source launch. The builder publishes a request only
 * after all files are complete and waits for a receipt before building again. */
export function watchBundledBuilds(
  directory: string,
  manager: Pick<PluginManager, 'applyBundledBuild'>,
  busy: (changedIds?: readonly string[]) => boolean,
  notify: () => void,
): () => void {
  const root = fs.realpathSync(directory);
  const request = path.join(root, 'request.json');
  let pending = false;
  let stopped = false;
  const poll = async () => {
    if (stopped || pending || !fs.existsSync(request)) return;
    pending = true;
    let revision = '';
    let result: string;
    try {
      const data = JSON.parse(fs.readFileSync(request, 'utf8'));
      if (typeof data.revision !== 'string' || !/^[a-f0-9-]{36}$/.test(data.revision)
        || !Array.isArray(data.ids) || !data.ids.length || !data.ids.every((id: unknown) => typeof id === 'string')) {
        throw new Error('开发构建信息无效');
      }
      revision = data.revision;
      result = await manager.applyBundledBuild(path.join(root, revision, 'plugins', 'bundled'), data.ids, busy);
      if (result === 'busy') return;
      if (result === 'applied') notify();
    } catch (error) {
      result = error instanceof Error ? error.message : String(error);
      if (!stopped) notify();
    } finally {
      pending = false;
    }
    if (stopped) return;
    fs.writeFileSync(path.join(root, 'result.tmp'), JSON.stringify({ revision, result }));
    fs.unlinkSync(request);
    fs.renameSync(path.join(root, 'result.tmp'), path.join(root, 'result.json'));
  };
  const timer = setInterval(() => void poll().catch(error => console.error('[plugin-watch]', error)), 350);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
