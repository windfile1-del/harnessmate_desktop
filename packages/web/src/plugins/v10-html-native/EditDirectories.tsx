import { useEffect, useState } from 'react';
import type { DeskApp } from './desk-types';

type PickDirectoryFn = () => Promise<string | null>;

function getPickDirectory(): PickDirectoryFn | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { harnessMateBridge?: { pickDirectory?: PickDirectoryFn } }).harnessMateBridge
    ?.pickDirectory;
}

export function EditDirectoriesPanel({
  app,
  id,
  cwd,
  autoLoad = true,
}: {
  app: DeskApp;
  id: string;
  cwd?: string;
  autoLoad?: boolean;
}) {
  const [directories, setDirectories] = useState<string[]>([]);
  const [directory, setDirectory] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const picker = getPickDirectory();

  async function change(action: 'list' | 'grant' | 'revoke', rawPath?: string) {
    if (busy) return;
    const cleanPath = rawPath?.trim();
    if (action !== 'list' && !cleanPath) return;
    setBusy(true);
    try {
      if (
        action === 'grant' &&
        !(await app.confirm(
          '添加可执行工作目录',
          `将此目录加入本会话的可信工作空间，与主工作区享有同等信任地位（可添加多个并存，重启后保留）。在「自动审批」或「接受编辑」模式下，该目录下的操作无需额外越界审批；敏感文件与高危命令规则仍保持保护。\n${cleanPath}`,
        ))
      ) {
        return;
      }
      const result = await app.api.request<{ directories: string[] }>(
        '/api/v1/sessions/' + encodeURIComponent(id) + '/edit-directories',
        { method: 'POST', body: { action, directory: cleanPath } },
      );
      setDirectories(result.directories);
      if (action === 'grant') {
        setDirectory('');
        app.notify('已添加可执行工作目录', 'ok');
      } else if (action === 'revoke') {
        app.notify('已移除附加工作目录', 'info');
      }
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (autoLoad) void change('list');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, autoLoad]);

  const handlePick = async () => {
    if (!picker || busy) return;
    const chosen = await picker();
    if (chosen) setDirectory(chosen);
  };

  return (
    <div className="hm-trusted-dirs">
      <p className="hm-trusted-dirs-note">
        可为当前会话添加多个独立目录，与主工作区并存且享有同等信任地位（最多 32 个，重启后保留）。在「自动审批」或「接受编辑」模式下不再触发越界审批，敏感文件与高危规则仍保持保护。已有待审批请求需手动审阅。
      </p>
      {cwd && (
        <div className="hm-trusted-dir-row is-primary">
          <span className="hm-trusted-dir-badge">主工作区</span>
          <code>{cwd}</code>
        </div>
      )}
      {directories.length > 0 ? (
        <div className="hm-trusted-dir-list">
          {directories.map((dir) => (
            <div className="hm-trusted-dir-row" key={dir}>
              <span className="hm-trusted-dir-badge">已授权</span>
              <code>{dir}</code>
              <button
                type="button"
                className="btn subtle"
                disabled={busy}
                onClick={() => void change('revoke', dir)}
              >
                撤销
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="hm-trusted-dirs-empty">尚未添加附加工作目录。</p>
      )}
      <form
        className="inline-form hm-trusted-dir-form"
        onSubmit={(e) => {
          e.preventDefault();
          void change('grant', directory);
        }}
      >
        <input
          aria-label="可执行目录绝对路径"
          placeholder="输入目录绝对路径，例如 D:\OtherProject"
          value={directory}
          onChange={(e) => setDirectory(e.target.value)}
        />
        {picker && (
          <button type="button" className="btn" disabled={busy} onClick={() => void handlePick()}>
            选择文件夹
          </button>
        )}
        <button type="submit" className="btn primary" disabled={busy || !directory.trim()}>
          添加目录
        </button>
      </form>
      {error && <p role="alert" className="hm-trusted-dirs-error">{error}</p>}
    </div>
  );
}

export function EditDirectories({ app, id, cwd }: { app: DeskApp; id: string; cwd?: string }) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="card"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true);
      }}
    >
      <summary>附加可执行工作目录</summary>
      {opened && <EditDirectoriesPanel app={app} id={id} cwd={cwd} autoLoad />}
    </details>
  );
}
