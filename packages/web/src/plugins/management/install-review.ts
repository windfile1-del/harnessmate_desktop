import type { InstallPluginRequest, PluginCatalogItem } from '@harnessmate/protocol';
import type { PluginPreview } from '../../api/client';

export function catalogRequest(item: PluginCatalogItem): InstallPluginRequest {
  if (item.compatible === false || item.signatureStatus === 'invalid') throw Error('当前插件不兼容或签名无效。');
  if (item.source !== 'remote') return { mode: 'catalog', catalogId: item.id };
  if (!item.registryUrl || !item.packageDigest) throw Error('缺少来源或包摘要，请先刷新远程索引。');
  return { mode: 'remote_index', pluginId: item.id, version: item.version,
    registryUrl: item.registryUrl, packageDigest: item.packageDigest };
}

export function catalogKey(item: PluginCatalogItem) {
  return JSON.stringify([item.source ?? 'builtin', item.id, item.version, item.registryUrl, item.packageDigest]);
}

export function displaySource(value: string) {
  try {
    const url = new URL(value);
    return url.protocol + '//' + url.host + url.pathname;
  } catch { return '来源地址待核对'; }
}

export function reviewLines(request: InstallPluginRequest, preview: PluginPreview): string[] {
  const { manifest, installedVersion, digest, missingServices } = preview;
  const { harnesses, mcpPresets, slots } = manifest.contributes;
  const source = request.mode === 'installed' ? '本机已安装的快照'
    : request.mode === 'remote_index' ? displaySource(request.registryUrl ?? '')
    : request.mode === 'catalog' ? '内置目录'
    : request.mode === 'local_dir' ? request.dirPath : '编辑的清单';
  return [
    manifest.name + ' (' + manifest.id + ')',
    '版本：' + (installedVersion ? installedVersion + ' → ' : '') + manifest.version,
    '来源：' + source,
    '包摘要：' + digest,
    '声明权限：' + (manifest.permissions?.join('、') || '无'),
    ...(manifest.entry ? ['入口：' + manifest.entry] : []),
    ...(manifest.main ? ['隔离代码入口：' + manifest.main] : []),
    ...(slots ?? []).flatMap(s => s.module ? ['页面模块：' + s.module] : []),
    ...(harnesses ?? []).map(h => '引擎：' + [h.command, ...(h.args ?? [])].join(' ')),
    ...(mcpPresets ?? []).map(p => 'MCP：' + p.name + ' · ' + (p.command
      ? [p.command, ...(p.args ?? [])].join(' ') : displaySource(p.url ?? ''))),
    ...(missingServices?.length ? ['缺少依赖：' + missingServices.join('、')] : []),
  ];
}

// Preview is not approval. Bind both snapshots and the selected registry to this
// one decision. The daemon checks them again on commit.
export function approveInstall(request: InstallPluginRequest, preview: PluginPreview,
  confirm: (message: string) => boolean, currentDigest?: string): InstallPluginRequest | undefined {
  const { manifest, digest, installedDigest, requiresTrust } = preview;
  if (!digest || !/^[a-f0-9]{64}$/.test(digest) || installedDigest === undefined)
    throw Error('安装预览未提供有效的包摘要，请重新预览。');
  if ((request.mode === 'remote_index' && (request.pluginId !== manifest.id || request.version !== manifest.version
       || !request.registryUrl || request.packageDigest !== digest))
      || (request.mode === 'catalog' && request.catalogId !== manifest.id)
      || (request.mode === 'installed' && (request.pluginId !== manifest.id || !requiresTrust
        || currentDigest !== digest || installedDigest !== digest)))
    throw Error('所选插件或版本已变化，请刷新后重新预览。');
  const action = request.mode === 'installed' ? '重新确认信任本机快照？'
    : requiresTrust ? '信任并安装以下插件？' : '确认安装以下插件？';
  if (!confirm([action, ...reviewLines(request, preview)].join('\n'))) return;
  return { ...request, expectedDigest: digest, expectedInstalledDigest: installedDigest, trustCode: !!requiresTrust };
}
