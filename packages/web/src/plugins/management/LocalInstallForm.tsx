import { useState } from 'react';
import { daemonApi, type PluginPreview } from '../../api/client';
import type { InstallPluginRequest } from '@harnessmate/protocol';
import { useManagementStore } from './store';
import { approveInstall, reviewLines } from './install-review';
export function LocalInstallForm({ initialManifest, onInstalled }: { initialManifest: string; onInstalled(): void }) {
  const { installPlugin } = useManagementStore();
  const [directory, setDirectory] = useState(''); const [manifest, setManifest] = useState(initialManifest);
  const [preview, setPreview] = useState<{ value: PluginPreview; request: InstallPluginRequest }>();
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(''); try { await fn(); } catch (e) { setError(String(e)); } finally { setBusy(false); } };
  return <section className="space-y-3 text-sm">
    <label>插件目录<input disabled={busy} aria-label="插件目录" value={directory} onChange={e => { setDirectory(e.target.value); setPreview(undefined); }} className="w-full rounded border bg-transparent p-2" /></label>
    <button disabled={busy} onClick={() => void run(async () => {
      const p = await window.harnessMateBridge?.pickDirectory();
      if (p) { setDirectory(p); setPreview(undefined); }
    })}>选择目录</button>
    <details><summary>或编辑声明式清单</summary><textarea disabled={busy} aria-label="插件清单" rows={10} value={manifest} onChange={e => { setManifest(e.target.value); setPreview(undefined); }} className="w-full bg-transparent" /></details>
    <button disabled={busy} onClick={() => void run(async () => { const request: InstallPluginRequest = directory.trim() ? { mode: 'local_dir', dirPath: directory.trim() } : { mode: 'manifest', manifest: JSON.parse(manifest) }; setPreview({ request, value: await daemonApi.previewPlugin(request) }); })}>预览安装</button>
    {preview && <div><pre className="whitespace-pre-wrap break-all">{reviewLines(preview.request, preview.value).join('\n')}</pre>
      <button disabled={busy} onClick={() => void run(async () => {
        const request = approveInstall(preview.request, preview.value, msg => window.confirm(msg));
        if (!request) return;
        await installPlugin(request); onInstalled();
      })}>确认安装</button></div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
