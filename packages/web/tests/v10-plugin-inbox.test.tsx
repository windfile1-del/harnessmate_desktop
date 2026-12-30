import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PluginInboxView } from '../src/plugins/v10-html-native/PluginCustomization';

const noop = () => {};

describe('V10 PluginInboxView', () => {
  it('renders ready, waiting_for_idle, incompatible, up_to_date packages and >2 MiB warnings', () => {
    const html = renderToStaticMarkup(
      <PluginInboxView
        scan={{
          hostBaseline: {
            hostVersion: '0.6.2',
            pluginApiVersion: '4.0.0',
            maxUiAssetBytes: 4 * 1024 * 1024,
            compatUiAssetBytes: 2 * 1024 * 1024,
            safeMode: false,
            inboxDir: 'C:/Users/demo/.harnessmate-desktop/plugin-inbox',
            defaultInboxDir: 'C:/Users/demo/.harnessmate-desktop/plugin-inbox',
            isCustomDir: false,
          },
          readyCount: 2,
          scannedAt: 1_700_000_000_000,
          packages: [
            {
              sourcePath: 'C:/inbox/2026.12.29-3',
              directory: 'C:/inbox/2026.12.29-3',
              name: '2026.12.29-3',
              kind: 'update_bundle',
              format: 'dir',
              status: 'ready',
              version: '2026.12.29-3',
              notes: 'Fix inbox detection',
              digest: 'aaa',
              expected: 'bbb',
              reviewId: '@update',
              builtin: true,
              permissions: [],
              warnings: ['hm.plugin.v10-html-native: ui/module.mjs 为 2.10 MiB（超过 2 MiB 旧宿主兼容线）'],
              plugins: [
                {
                  id: 'hm.plugin.v10-html-native',
                  kind: 'builtin_update',
                  status: 'ready',
                  fromVersion: '0.6.2',
                  toVersion: '0.6.3',
                  maxAssetBytes: 2_202_009,
                  assetWarning: '超过 2 MiB 旧宿主兼容线',
                },
              ],
              sizeBytes: 2_300_000,
              modifiedAt: 100,
            },
            {
              sourcePath: 'C:/inbox/2026.12.29-4.zip',
              directory: 'C:/inbox/.cache/abc',
              name: '2026.12.29-4.zip',
              kind: 'update_bundle',
              format: 'zip',
              status: 'ready',
              version: '2026.12.29-4',
              digest: 'ccc',
              expected: 'ddd',
              reviewId: '@update',
              builtin: true,
              permissions: [],
              warnings: [],
              plugins: [],
              sizeBytes: 500_000,
              modifiedAt: 90,
              job: {
                key: 'C:/inbox/2026.12.29-4.zip',
                id: '@update',
                digest: 'ccc',
                state: 'waiting_for_idle',
                updatedAt: 120,
              },
            },
            {
              sourcePath: 'C:/inbox/old-base',
              directory: 'C:/inbox/old-base',
              name: 'old-base',
              kind: 'update_bundle',
              format: 'dir',
              status: 'incompatible',
              version: '2026.12.01-1',
              digest: 'eee',
              expected: null,
              reviewId: '@update',
              builtin: true,
              permissions: [],
              warnings: [],
              reason: '基线摘要不匹配',
              plugins: [],
              sizeBytes: 120_000,
              modifiedAt: 80,
            },
            {
              sourcePath: 'C:/inbox/same',
              directory: 'C:/inbox/same',
              name: 'same',
              kind: 'standalone',
              format: 'dir',
              status: 'up_to_date',
              version: '1.0.0',
              digest: 'fff',
              expected: 'fff',
              reviewId: 'user.same',
              builtin: false,
              permissions: [],
              warnings: [],
              reason: '当前已安装相同内容',
              plugins: [],
              sizeBytes: 12_000,
              modifiedAt: 70,
            },
          ],
        }}
        busy={false}
        error=""
        onOpenDir={noop}
        onRefresh={noop}
        onChooseDir={noop}
        onResetDir={noop}
        onInstall={noop}
        onCancel={noop}
        onArchive={noop}
      />,
    );

    expect(html).toContain('待更新插件包（收件箱）');
    expect(html).toContain('C:/Users/demo/.harnessmate-desktop/plugin-inbox');
    expect(html).toContain('打开目录');
    expect(html).toContain('可更新');
    expect(html).toContain('更新</button>');
    expect(html).toContain('超过 2 MiB 旧宿主兼容线');
    expect(html).toContain('等待空闲切换');
    expect(html).toContain('取消排队');
    expect(html).toContain('基线不兼容');
    expect(html).toContain('基线摘要不匹配');
    expect(html).toContain('已是最新');
    expect(html).toContain('归档');
    expect(html).toContain('ZIP');
  });
});
