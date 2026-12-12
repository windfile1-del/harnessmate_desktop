import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  Film,
  Image as ImageIcon,
  Monitor,
  RefreshCw,
  RotateCcw,
  Smartphone,
  WrapText,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Component, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RenderedFilePreview } from '../api/client';
import { copyText } from '../lib/clipboard';
import type { FileLink } from '../lib/file-links';
import { MarkdownView } from './MarkdownView';

export type PreviewMediaKind = 'html' | 'svg' | 'video' | 'audio' | 'image' | 'markdown' | 'code';

export function detectPreviewMediaKind(relativePath?: string): PreviewMediaKind {
  const lower = (relativePath ?? '').toLowerCase();
  if (/\.(html|htm)$/.test(lower)) return 'html';
  if (/\.svg$/.test(lower)) return 'svg';
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(lower)) return 'video';
  if (/\.(mp3|wav|ogg|m4a)$/.test(lower)) return 'audio';
  if (/\.(png|jpe?g|webp|gif|avif|ico|bmp)$/.test(lower)) return 'image';
  if (/\.(md|mdx)$/.test(lower)) return 'markdown';
  return 'code';
}

export function isBinaryMediaPath(relativePath?: string): boolean {
  const kind = detectPreviewMediaKind(relativePath);
  return kind === 'video' || kind === 'audio' || kind === 'image';
}

export function isRichNativePreviewPath(relativePath?: string): boolean {
  const kind = detectPreviewMediaKind(relativePath);
  return kind === 'html' || kind === 'svg' || kind === 'video' || kind === 'audio' || kind === 'image';
}

class PreviewBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; onError: () => void },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch() {
    this.props.onError();
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function CodeTextPreview({
  content,
  line,
  truncated,
  wrap,
}: {
  content: string;
  line?: number;
  truncated: boolean;
  wrap: boolean;
}) {
  const lines = useMemo(() => content.split('\n'), [content]);
  const lineIndex = line ? line - 1 : -1;

  return (
    <div className="font-mono-code text-[11.5px] leading-[1.6] text-[var(--text-secondary)]">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((row, idx) => {
            const active = idx === lineIndex;
            return (
              <tr
                key={idx}
                className={
                  active
                    ? 'bg-[var(--accent-indigo-soft)] text-[var(--text-primary)]'
                    : 'hover:bg-[var(--bg-hover)]/40'
                }
              >
                <td className="w-[1%] min-w-[38px] select-none border-r border-[var(--border-hairline)] pr-2.5 pl-2 text-right align-top text-[10.5px] text-[var(--text-muted)] opacity-75">
                  {idx + 1}
                </td>
                <td
                  className={`pr-3 pl-3 align-top ${wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`}
                >
                  {active ? (
                    <mark
                      data-file-preview-line={line}
                      className="rounded-sm bg-transparent font-medium text-[var(--text-primary)]"
                    >
                      {row || ' '}
                    </mark>
                  ) : (
                    row || ' '
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {truncated && (
        <div className="border-t border-[var(--border-hairline)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
          ... [文件过大，文本视图已截断]
        </div>
      )}
    </div>
  );
}

const CHECKER_STYLE = {
  backgroundImage:
    'linear-gradient(45deg, rgba(148,163,184,0.16) 25%, transparent 25%), linear-gradient(-45deg, rgba(148,163,184,0.16) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(148,163,184,0.16) 75%), linear-gradient(-45deg, transparent 75%, rgba(148,163,184,0.16) 75%)',
  backgroundSize: '18px 18px',
  backgroundPosition: '0 0, 0 9px, 9px -9px, -9px 0',
} as const;

export const FilePreviewBody = memo(function FilePreviewBody({
  relativePath,
  content,
  line,
  truncated,
  preview,
  rawUrl,
  siteUrl,
  expanded = false,
  onOpenFile,
  onRenderError,
}: {
  relativePath?: string;
  content: string;
  line?: number;
  truncated: boolean;
  preview?: RenderedFilePreview;
  rawUrl?: string;
  siteUrl?: string;
  expanded?: boolean;
  onOpenFile: (file: FileLink) => void;
  onRenderError: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const htmlStageRef = useRef<HTMLDivElement>(null);
  const mediaKind = useMemo(() => detectPreviewMediaKind(relativePath), [relativePath]);
  const [viewMode, setViewMode] = useState<'render' | 'source'>('render');
  const [htmlViewport, setHtmlViewport] = useState<'auto' | 'desktop' | 'mobile'>('auto');
  const [htmlReloadKey, setHtmlReloadKey] = useState(0);
  const [siteRouteReady, setSiteRouteReady] = useState<'checking' | 'ready' | 'fallback'>(
    siteUrl ? 'checking' : 'fallback',
  );
  const [stageWidth, setStageWidth] = useState(0);
  const [svgBg, setSvgBg] = useState<'checker' | 'dark' | 'light'>('checker');
  const [zoom, setZoom] = useState<number>(100);
  const [wrap, setWrap] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  useEffect(() => {
    setViewMode('render');
    setZoom(100);
    setHtmlViewport('auto');
    setHtmlReloadKey(0);
  }, [relativePath]);

  useEffect(() => {
    if (mediaKind !== 'html' || !siteUrl) {
      setSiteRouteReady('fallback');
      return;
    }
    let cancelled = false;
    setSiteRouteReady('checking');
    void fetch(siteUrl, { method: 'GET' })
      .then((res) => {
        if (cancelled) return;
        const ct = res.headers.get('content-type') ?? '';
        setSiteRouteReady(res.ok && ct.includes('html') ? 'ready' : 'fallback');
      })
      .catch(() => {
        if (!cancelled) setSiteRouteReady('fallback');
      });
    return () => {
      cancelled = true;
    };
  }, [mediaKind, siteUrl, htmlReloadKey]);

  // Track HTML preview stage width so Desktop 1280px mode can auto-fit cleanly in narrow sidebars
  useEffect(() => {
    const el = htmlStageRef.current;
    if (!el || mediaKind !== 'html' || viewMode !== 'render') return;
    const update = () => setStageWidth(el.clientWidth);
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [mediaKind, viewMode, expanded]);

  const svgBlobUrl = useMemo(() => {
    if (mediaKind !== 'svg' || !content.trim() || typeof URL === 'undefined' || typeof Blob === 'undefined') {
      return null;
    }
    try {
      return URL.createObjectURL(new Blob([content], { type: 'image/svg+xml;charset=utf-8' }));
    } catch {
      return null;
    }
  }, [mediaKind, content]);

  useEffect(() => {
    return () => {
      if (svgBlobUrl) URL.revokeObjectURL(svgBlobUrl);
    };
  }, [svgBlobUrl]);

  useEffect(() => {
    const element = container.current;
    const selected = element?.querySelector<HTMLElement>('[data-file-preview-line]');
    if (element) element.scrollTop = selected ? Math.max(0, selected.offsetTop - 52) : 0;
  }, [content, line, preview, viewMode]);

  const handleCopyContent = () => {
    void copyText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  // ── Video Player ────────────────────────────────────────────────────────
  if (mediaKind === 'video' && rawUrl) {
    return (
      <div
        data-testid="file-preview-video"
        className="flex min-h-0 flex-1 flex-col items-center justify-center bg-[#060812] p-3"
      >
        <video
          src={rawUrl}
          controls
          playsInline
          preload="metadata"
          className="max-h-full max-w-full rounded-xl shadow-2xl"
        />
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
          <Film size={12} />
          <span className="font-mono-code truncate">{relativePath}</span>
        </div>
      </div>
    );
  }

  // ── Audio Player ────────────────────────────────────────────────────────
  if (mediaKind === 'audio' && rawUrl) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6">
        <div className="font-mono-code text-[12px] text-[var(--text-primary)]">{relativePath}</div>
        <audio src={rawUrl} controls className="w-full max-w-[520px]" />
      </div>
    );
  }

  // ── Raster Image Viewer ─────────────────────────────────────────────────
  if (mediaKind === 'image' && rawUrl) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="file-preview-image">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
            <ImageIcon size={12} className="text-[var(--accent-indigo)]" />
            <span>图片预览</span>
          </span>
          <div className="flex items-center gap-1">
            {(['checker', 'dark', 'light'] as const).map((bg) => (
              <button
                key={bg}
                type="button"
                onClick={() => setSvgBg(bg)}
                className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] ${
                  svgBg === bg
                    ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {bg === 'checker' ? '棋盘' : bg === 'dark' ? '暗底' : '白底'}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(25, z - 25))}
              className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="缩小"
            >
              <ZoomOut size={12} />
            </button>
            <span className="font-mono-code w-10 text-center text-[10.5px] text-[var(--text-secondary)]">
              {zoom}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(400, z + 25))}
              className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="放大"
            >
              <ZoomIn size={12} />
            </button>
            <button
              type="button"
              onClick={() => setZoom(100)}
              className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title="重置缩放"
            >
              <RotateCcw size={11.5} />
            </button>
          </div>
        </div>
        <div
          className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4"
          style={
            svgBg === 'checker'
              ? CHECKER_STYLE
              : { backgroundColor: svgBg === 'light' ? '#f8fafc' : '#0b0e19' }
          }
        >
          <img
            src={rawUrl}
            alt={relativePath ?? '预览图片'}
            style={{ transform: `scale(${zoom / 100})`, transformOrigin: 'center center' }}
            className="max-h-full max-w-full rounded object-contain transition-transform duration-150"
          />
        </div>
      </div>
    );
  }

  // ── HTML Live Preview (path-preserving /site/* route with full CSS/JS/Media support) ──
  if (mediaKind === 'html') {
    const liveSrc =
      siteUrl && siteRouteReady === 'ready'
        ? `${siteUrl}${siteUrl.includes('?') ? '&' : '?'}__hm_r=${htmlReloadKey}`
        : undefined;
    const desktopScale =
      htmlViewport === 'desktop' && stageWidth > 40 && stageWidth < 1280
        ? Math.max(0.25, Math.min(1, (stageWidth - 16) / 1280))
        : 1;

    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="file-preview-html">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px]">
          <div className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-elevated)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('render')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium ${
                viewMode === 'render'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Eye size={11} />
              <span>实时预览</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('source')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium ${
                viewMode === 'source'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Code2 size={11} />
              <span>HTML 源码</span>
            </button>
          </div>

          <div className="flex items-center gap-1">
            {viewMode === 'render' ? (
              <>
                <button
                  type="button"
                  onClick={() => setHtmlViewport('auto')}
                  className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] ${
                    htmlViewport === 'auto'
                      ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  铺满
                </button>
                <button
                  type="button"
                  onClick={() => setHtmlViewport('desktop')}
                  title="1280px 桌面比例自适应缩放（适合动画/大屏网页）"
                  className={`inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] ${
                    htmlViewport === 'desktop'
                      ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Monitor size={11} />
                  <span>桌面缩放</span>
                </button>
                <button
                  type="button"
                  onClick={() => setHtmlViewport('mobile')}
                  title="手机视口 (390px)"
                  className={`inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] ${
                    htmlViewport === 'mobile'
                      ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Smartphone size={11} />
                  <span>手机</span>
                </button>
                <button
                  type="button"
                  title="刷新页面"
                  onClick={() => setHtmlReloadKey((k) => k + 1)}
                  className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RefreshCw size={11} />
                </button>
                {siteUrl && (
                  <button
                    type="button"
                    title="在浏览器新窗口打开"
                    onClick={() => {
                      if (window.harnessMateBridge?.openExternal) {
                        void window.harnessMateBridge.openExternal(siteUrl);
                      } else {
                        window.open(siteUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                    className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <ExternalLink size={11} />
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={handleCopyContent}
                className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                <span>{copied ? '已复制' : '复制源码'}</span>
              </button>
            )}
          </div>
        </div>

        {viewMode === 'render' ? (
          <div
            ref={htmlStageRef}
            className="relative flex min-h-0 flex-1 justify-center overflow-auto bg-[#0b0e19]"
          >
            {htmlViewport === 'desktop' && desktopScale < 1 ? (
              <div
                className="relative overflow-hidden"
                style={{
                  width: `${Math.round(1280 * desktopScale)}px`,
                  height: '100%',
                  minHeight: `${Math.round(760 * desktopScale)}px`,
                }}
              >
                <iframe
                  key={`html-d-${htmlReloadKey}-${liveSrc ?? 'doc'}`}
                  title={relativePath ?? 'HTML 实时预览'}
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                  referrerPolicy="no-referrer"
                  {...(liveSrc ? { src: liveSrc } : { srcDoc: content })}
                  className="border-0 bg-white"
                  style={{
                    width: '1280px',
                    height: `${Math.round(100 / desktopScale)}%`,
                    transform: `scale(${desktopScale})`,
                    transformOrigin: 'top left',
                  }}
                />
              </div>
            ) : (
              <iframe
                key={`html-${htmlReloadKey}-${liveSrc ?? 'doc'}`}
                title={relativePath ?? 'HTML 实时预览'}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                referrerPolicy="no-referrer"
                {...(liveSrc ? { src: liveSrc } : { srcDoc: content })}
                className="h-full border-0 bg-white"
                style={{
                  width: htmlViewport === 'mobile' ? '390px' : '100%',
                }}
              />
            )}
          </div>
        ) : (
          <div ref={container} className="relative min-h-0 flex-1 overflow-auto">
            <CodeTextPreview content={content} line={line} truncated={truncated} wrap={wrap} />
          </div>
        )}
      </div>
    );
  }

  // ── SVG Vector Renderer + Zoom + Source Toggle ──────────────────────────
  if (mediaKind === 'svg') {
    const svgSrc = svgBlobUrl ?? rawUrl;
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="file-preview-svg">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px]">
          <div className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-elevated)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('render')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium ${
                viewMode === 'render'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Eye size={11} />
              <span>矢量渲染</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('source')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium ${
                viewMode === 'source'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Code2 size={11} />
              <span>SVG 源码</span>
            </button>
          </div>
          {viewMode === 'render' ? (
            <div className="flex items-center gap-1">
              {(['checker', 'dark', 'light'] as const).map((bg) => (
                <button
                  key={bg}
                  type="button"
                  onClick={() => setSvgBg(bg)}
                  className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] ${
                    svgBg === bg
                      ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {bg === 'checker' ? '棋盘' : bg === 'dark' ? '暗底' : '白底'}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(25, z - 25))}
                className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title="缩小"
              >
                <ZoomOut size={12} />
              </button>
              <span className="font-mono-code w-10 text-center text-[10.5px] text-[var(--text-secondary)]">
                {zoom}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(400, z + 25))}
                className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title="放大"
              >
                <ZoomIn size={12} />
              </button>
              <button
                type="button"
                onClick={() => setZoom(100)}
                className="cursor-pointer rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title="重置"
              >
                <RotateCcw size={11.5} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleCopyContent}
              className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? '已复制' : '复制 SVG'}</span>
            </button>
          )}
        </div>
        {viewMode === 'render' && svgSrc ? (
          <div
            className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
            style={
              svgBg === 'checker'
                ? CHECKER_STYLE
                : { backgroundColor: svgBg === 'light' ? '#ffffff' : '#0b0e19' }
            }
          >
            <img
              src={svgSrc}
              alt={relativePath ?? 'SVG 预览'}
              style={{ transform: `scale(${zoom / 100})`, transformOrigin: 'center center' }}
              className="max-h-full max-w-full object-contain transition-transform duration-150"
            />
          </div>
        ) : (
          <div ref={container} className="relative min-h-0 flex-1 overflow-auto">
            <CodeTextPreview content={content} line={line} truncated={truncated} wrap={wrap} />
          </div>
        )}
      </div>
    );
  }

  // ── Code / Markdown Viewer ──────────────────────────────────────────────
  const isMarkdown = preview?.format === 'markdown' || mediaKind === 'markdown';
  const markdownContent = preview?.format === 'markdown' ? preview.content : content;
  const fallback = <CodeTextPreview content={content} line={line} truncated={truncated} wrap={wrap} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10.5px]">
        {isMarkdown ? (
          <div className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-elevated)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('render')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium ${
                viewMode === 'render'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)]'
              }`}
            >
              <Eye size={10.5} />
              <span>渲染</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('source')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 font-medium ${
                viewMode === 'source'
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)]'
              }`}
            >
              <Code2 size={10.5} />
              <span>源码</span>
            </button>
          </div>
        ) : (
          <span className="font-mono-code text-[var(--text-muted)]">
            {content.split('\n').length} 行
          </span>
        )}
        <div className="flex items-center gap-1">
          {(!isMarkdown || viewMode === 'source') && (
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              title="切换自动换行"
              className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 ${
                wrap
                  ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <WrapText size={11} />
              <span>换行</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopyContent}
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      <div ref={container} className="relative min-h-0 flex-1 overflow-auto">
        {isMarkdown && viewMode === 'render' ? (
          <PreviewBoundary key={preview?.pluginId ?? 'md-local'} fallback={fallback} onError={onRenderError}>
            <div className="p-4 [&_[data-file-preview-line]]:rounded-sm [&_[data-file-preview-line]]:bg-[var(--accent-indigo-soft)]">
              <MarkdownView
                content={markdownContent}
                onOpenFile={onOpenFile}
                filePreview={{ line: preview?.line ?? line }}
              />
              {truncated && (
                <p className="mt-3 text-[11px] text-[var(--text-muted)]">文件过大，预览已截断</p>
              )}
            </div>
          </PreviewBoundary>
        ) : preview && preview.format !== 'markdown' ? (
          <PreviewBoundary key={preview.pluginId} fallback={fallback} onError={onRenderError}>
            <CodeTextPreview content={preview.content} line={preview.line} truncated={truncated} wrap={wrap} />
          </PreviewBoundary>
        ) : (
          fallback
        )}
      </div>
    </div>
  );
});
