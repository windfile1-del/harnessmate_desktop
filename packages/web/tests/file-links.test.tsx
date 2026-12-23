import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Answer } from '../src/plugins/v10-html-native/Answer';
import { FileLinkContext, parseFileLinkTarget } from '../src/plugins/v10-html-native/file-links';

describe('parseFileLinkTarget', () => {
  it('parses file:// URLs, Windows paths, line anchors and relative paths', () => {
    expect(parseFileLinkTarget('file:///D:/HarnessMate/hm-test-workspace/my%20doc.md#L10-L20')).toEqual({
      path: 'D:/HarnessMate/hm-test-workspace/my doc.md',
      line: 10,
      endLine: 20,
      isFileUrl: true,
      isDirectory: false,
      previewKind: 'text',
    });
    expect(parseFileLinkTarget('D:\\Videos\\demo.mp4')).toMatchObject({
      path: 'D:\\Videos\\demo.mp4',
      previewKind: 'video',
      isDirectory: false,
    });
    expect(parseFileLinkTarget('hm-test-workspace/index.html')).toMatchObject({
      path: 'hm-test-workspace/index.html',
      previewKind: 'html',
    });
    expect(parseFileLinkTarget('notes.txt', { allowBareFilename: true })).toMatchObject({
      path: 'notes.txt',
      previewKind: 'text',
    });
    expect(parseFileLinkTarget('C:\\Windows\\System32\\notepad.exe')).toMatchObject({
      path: 'C:\\Windows\\System32\\notepad.exe',
      previewKind: 'binary',
    });
    expect(parseFileLinkTarget('D:\\HarnessMate\\hm-test-workspace\\')).toMatchObject({
      isDirectory: true,
      previewKind: 'binary',
    });
  });

  it('rejects external URLs, dangerous schemes, UNC paths and code idioms', () => {
    for (const bad of [
      'https://example.com/a.md',
      'javascript:alert(1)',
      'data:text/html,<script>',
      '\\\\server\\share\\file.txt',
      'file://server/share/file.txt',
      'console.log',
      'example.com/index.html',
      'a/b',
      '/compact',
      '1.2.3',
    ]) {
      expect(parseFileLinkTarget(bad, { allowBareFilename: true }), bad).toBeNull();
    }
  });
});

describe('Answer file link rendering', () => {
  it('renders preview and reveal buttons for local file links, inline code, and plain paths while leaving code blocks inert', () => {
    const openPreview = vi.fn();
    const revealInFolder = vi.fn();
    const text = [
      '查看 [plan.md](file:///D:/HarnessMate/plan.md#L12-L18) 和 `demo.mp4` 以及 `app.exe`。',
      '',
      '纯文本路径：D:\\HarnessMate\\hm-test-workspace\\progress-16m.log',
      '',
      '```ts',
      'const p = "D:\\\\inside\\\\code.ts";',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(
      <FileLinkContext.Provider value={{ openPreview, revealInFolder }}>
        <Answer text={text} />
      </FileLinkContext.Provider>,
    );

    expect(html).toContain('title="侧栏预览：D:/HarnessMate/plan.md#L12-L18"');
    expect(html).toContain('aria-label="在文件管理器中定位 D:/HarnessMate/plan.md"');
    expect(html).toContain('title="侧栏预览：demo.mp4"');
    expect(html).toContain('aria-label="在文件管理器中定位 demo.mp4"');
    expect(html).toContain('title="在文件管理器中定位：app.exe"');
    expect(html).toContain('title="侧栏预览：D:\\HarnessMate\\hm-test-workspace\\progress-16m.log"');
    // Code block contents must stay inert text.
    expect(html).not.toContain('title="侧栏预览：D:\\inside\\code.ts"');
    expect(html).not.toContain('title="在文件管理器中定位：D:\\inside\\code.ts"');
  });

  it('falls back to inert markup when FileLinkContext is absent', () => {
    const html = renderToStaticMarkup(
      <Answer text="见 [plan.md](file:///D:/HarnessMate/plan.md) 和 `demo.mp4`" />,
    );
    expect(html).not.toContain('hm-file-link');
    expect(html).toContain('plan.md');
    expect(html).toContain('demo.mp4');
  });
});
