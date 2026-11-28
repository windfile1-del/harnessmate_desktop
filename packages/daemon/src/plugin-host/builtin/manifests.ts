import fs from 'node:fs';
import path from 'node:path';
import type { PluginManifest } from '@harnessmate/plugin-api';

export const BUNDLED_TRUSTED_LOCAL_IDS = new Set<string>([
  'hm.plugin.developer-tools',
  'hm.plugin.browser-headless',
  'hm.plugin.history-source-codex',
  'hm.plugin.history-source-claude',
  'hm.plugin.history-source-agy-cli',
  'hm.plugin.history-source-agy-desktop',
]);

/**
 * Discovers bundled plugin IDs dynamically from `plugins/bundled/<dir>/harnessmate-plugin.json`.
 * Reads ONLY JSON manifests — never imports or executes any plugin JavaScript module.
 */
export function discoverBundledPluginIds(bundledPluginsDir?: string): string[] {
  if (!bundledPluginsDir || !fs.existsSync(bundledPluginsDir)) return [];
  const ids: string[] = [];
  for (const entry of fs.readdirSync(bundledPluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const manifestPath = path.join(bundledPluginsDir, entry.name, 'harnessmate-plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')) as { id?: unknown };
      if (typeof raw.id === 'string' && raw.id.trim()) {
        ids.push(raw.id.trim());
      }
    } catch {
      // Invalid bundled manifest is surfaced during PluginManager.loadRegistry()
    }
  }
  return ids;
}

/**
 * @deprecated Removed static built-in plugin list in B5-W3. Kept empty only for type compatibility.
 */
export const BUILTIN_PLUGINS: PluginManifest[] = [];
