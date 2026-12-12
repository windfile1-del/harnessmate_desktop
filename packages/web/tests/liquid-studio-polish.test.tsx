import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BrandIcon, HarnessBadge, inferBrandKind } from '../src/components/BrandMark';
import { detectPreviewMediaKind, FilePreviewBody, isBinaryMediaPath } from '../src/components/FilePreviewBody';

describe('BrandIcon & inferBrandKind', () => {
  it('distinguishes Codex, GPT, AGY, Gemini, and Claude accurately', () => {
    expect(inferBrandKind({ harnessKind: 'codex', model: 'gpt-5-codex' })).toBe('codex');
    expect(inferBrandKind({ harnessKind: 'codex', model: 'gpt-4o' })).toBe('gpt');
    expect(inferBrandKind({ harnessKind: 'agy', model: 'gemini-2.5-pro' })).toBe('gemini');
    expect(inferBrandKind({ harnessKind: 'agy', model: 'claude-sonnet-4' })).toBe('claude');
    expect(inferBrandKind({ harnessKind: 'agy', label: 'agy-hjm' })).toBe('agy');
    expect(inferBrandKind({ harnessKind: 'agy', label: 'Gemini' })).toBe('gemini');
    expect(inferBrandKind({ harnessKind: 'claude' })).toBe('claude');
  });

  it('renders dedicated SVG brand marks for each platform', () => {
    const html = renderToStaticMarkup(
      <div>
        <BrandIcon brand="codex" />
        <BrandIcon brand="gpt" />
        <BrandIcon brand="agy" />
        <BrandIcon brand="gemini" />
        <BrandIcon brand="claude" />
        <HarnessBadge kind="codex" label="Codex CLI" />
      </div>,
    );
    expect(html).toContain('data-brand-icon="codex"');
    expect(html).toContain('data-brand-icon="gpt"');
    expect(html).toContain('data-brand-icon="agy"');
    expect(html).toContain('data-brand-icon="gemini"');
    expect(html).toContain('data-brand-icon="claude"');
  });
});

describe('FilePreviewBody rich media previewers', () => {
  it('classifies html, svg, video, image, markdown, and code paths', () => {
    expect(detectPreviewMediaKind('demo/index.html')).toBe('html');
    expect(detectPreviewMediaKind('icons/logo.svg')).toBe('svg');
    expect(detectPreviewMediaKind('captures/walkthrough.mp4')).toBe('video');
    expect(detectPreviewMediaKind('shots/ui.webp')).toBe('image');
    expect(detectPreviewMediaKind('src/app.tsx')).toBe('code');
    expect(isBinaryMediaPath('captures/walkthrough.mp4')).toBe(true);
    expect(isBinaryMediaPath('demo/index.html')).toBe(false);
    expect(isBinaryMediaPath('icons/logo.svg')).toBe(false);
  });

  it('renders live sandboxed HTML preview with viewport & source controls', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody
        relativePath="demo/index.html"
        content="<h1>Hello Liquid Studio</h1>"
        truncated={false}
        onOpenFile={vi.fn()}
        onRenderError={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="file-preview-html"');
    expect(html).toContain('allow-scripts');
    expect(html).toContain('实时预览');
    expect(html).toContain('HTML 源码');
  });

  it('renders SVG viewer with zoom and background controls', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody
        relativePath="assets/badge.svg"
        content='<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
        truncated={false}
        onOpenFile={vi.fn()}
        onRenderError={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="file-preview-svg"');
    expect(html).toContain('矢量渲染');
    expect(html).toContain('SVG 源码');
  });

  it('renders native video player for mp4/webm rawUrl', () => {
    const html = renderToStaticMarkup(
      <FilePreviewBody
        relativePath="media/demo.mp4"
        content=""
        truncated={false}
        rawUrl="http://127.0.0.1:4789/api/v1/sessions/s1/file-raw?path=media%2Fdemo.mp4"
        onOpenFile={vi.fn()}
        onRenderError={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="file-preview-video"');
    expect(html).toContain('<video');
    expect(html).toContain('/file-raw');
  });
});
