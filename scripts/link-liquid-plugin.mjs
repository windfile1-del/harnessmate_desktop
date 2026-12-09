#!/usr/bin/env node
/**
 * Links `plugins/external/hm.plugin.liquid-studio` into the running local HarnessMate Daemon
 * in Dev Mode (with live fs.watch hot-reload), enables it, and binds `application.view.v1`
 * and `chat.view.v1` to `hm.plugin.liquid-studio`.
 *
 * Usage:
 *   node scripts/link-liquid-plugin.mjs           # link + enable + bind Liquid Studio
 *   node scripts/link-liquid-plugin.mjs --revert  # restore default shell & chat bindings
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const pluginDir = path.join(repoRoot, 'plugins', 'external', 'hm.plugin.liquid-studio');
const pluginId = 'hm.plugin.liquid-studio';
const baseUrl = process.env.HM_DAEMON_URL || 'http://127.0.0.1:4789';
const isRevert = process.argv.includes('--revert');

async function api(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || data?.error || text || `HTTP ${res.status}`;
    throw new Error(`${options.method || 'GET'} ${pathname} failed (${res.status}): ${msg}`);
  }
  return data;
}

try {
  await api('/api/v1/health');
} catch (err) {
  console.error(`[link-liquid-plugin] 无法连接到运行中的 HarnessMate 后台 (${baseUrl})。`);
  console.error('请先启动 HarnessMate Desktop（便携版 .exe 或 pnpm dev:daemon），然后再运行本命令。');
  process.exit(1);
}

if (isRevert) {
  await api('/api/v1/plugins/composition/bindings', {
    method: 'PUT',
    body: JSON.stringify({ contract: 'application.view.v1', instanceId: 'hm.plugin.shell-default' }),
  });
  await api('/api/v1/plugins/composition/bindings', {
    method: 'PUT',
    body: JSON.stringify({ contract: 'chat.view.v1', instanceId: 'hm.plugin.chat-default' }),
  });
  console.log('[link-liquid-plugin] 已切回内置默认布局与聊天插件 (hm.plugin.shell-default / hm.plugin.chat-default)。');
  process.exit(0);
}

console.log(`[link-liquid-plugin] 正在以开发模式关联外部插件: ${pluginDir}`);
const linked = await api('/api/v1/plugins/dev/link', {
  method: 'POST',
  body: JSON.stringify({ dirPath: pluginDir }),
});
const linkedInfo = (linked?.plugins || []).find((p) => p.id === pluginId);

if (linkedInfo?.packageDigest) {
  console.log(`[link-liquid-plugin] 正在授予 storage:plugin 权限（覆盖后续热重载版本）...`);
  await api(`/api/v1/plugins/${encodeURIComponent(pluginId)}/permissions`, {
    method: 'PUT',
    body: JSON.stringify({
      workspaceId: '__global__',
      digest: linkedInfo.packageDigest,
      capability: 'storage:plugin',
      granted: true,
      coverFuture: true,
    }),
  });
}

console.log(`[link-liquid-plugin] 正在启用 ${pluginId}...`);
await api(`/api/v1/plugins/${encodeURIComponent(pluginId)}`, {
  method: 'PATCH',
  body: JSON.stringify({ enabled: true }),
});

console.log(`[link-liquid-plugin] 正在将 application.view.v1 与 chat.view.v1 绑定到 ${pluginId}...`);
await api('/api/v1/plugins/composition/bindings', {
  method: 'PUT',
  body: JSON.stringify({ contract: 'application.view.v1', instanceId: pluginId }),
});
await api('/api/v1/plugins/composition/bindings', {
  method: 'PUT',
  body: JSON.stringify({ contract: 'chat.view.v1', instanceId: pluginId }),
});

console.log('\n[link-liquid-plugin] 全部完成！');
console.log('  - 当前运行中的 HarnessMate 已热切换到外部插件 hm.plugin.liquid-studio');
console.log('  - 后续调整 UI 时，只需运行 `pnpm watch:liquid-plugin`，保存代码即自动热重载，无需重打 .exe！');
