import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { TurnBlockRecord } from '@harnessmate/protocol';
import type { TrustedModulePageBridge as Bridge } from '../../slots/TrustedPluginModuleHost';
import type { MountedSurfaceHandle, PublicSlotItemSummary } from '../../slots/surface-mounter';
import { CodePanel, CopyButton } from './Answer';
import { Icon } from './blue-ui';
import type { DeskApp } from './desk-types';

export const V10_HTML_RENDER_MAX_BYTES = 512 * 1024;
export const V10_HTML_RENDER_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'";

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildV10SandboxedHtmlSrcDoc(params: {
  html: string;
  theme: 'dark' | 'light';
  renderId: string;
}): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(V10_HTML_RENDER_STRICT_CSP)}">`;
  const palette = params.theme === 'dark'
    ? 'color:#e6ebf2;background:transparent;'
    : 'color:#18202c;background:transparent;';
  const styleTag = `<style id="hm-v10-html-theme">
:root { color-scheme: ${params.theme}; }
html, body { margin: 0; padding: 12px; ${palette} font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
</style>`;
  const safeId = JSON.stringify(params.renderId).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const guardScript = `<script id="hm-v10-html-guard">
(function () {
  var renderId = ${safeId};
  try {
    window.alert = function () {};
    window.confirm = function () { return false; };
    window.prompt = function () { return null; };
  } catch (_) {}
  function reportHeight() {
    var h = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0
    );
    if (h > 0) {
      try { window.parent.postMessage({ type: 'hm:v10-html-render:resize', renderId: renderId, height: h }, '*'); } catch (_) {}
    }
  }
  window.addEventListener('DOMContentLoaded', function () {
    reportHeight();
    if (typeof ResizeObserver === 'function' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
  });
})();
</script>`;
  return `<!doctype html><html><head>${cspMeta}\n${styleTag}\n${guardScript}</head>\n${params.html}`;
}

export function V10HtmlRenderCard({
  item,
  theme,
}: {
  item: TurnBlockRecord;
  theme: 'dark' | 'light';
}) {
  const payload = (item.payload && typeof item.payload === 'object' ? item.payload : {}) as Record<string, unknown>;
  const html = typeof payload.html === 'string' && payload.html ? payload.html : item.textBody || '';
  const renderId = typeof payload.renderId === 'string' && payload.renderId ? payload.renderId : item.itemId;
  const title = (typeof payload.title === 'string' && payload.title) || item.title || 'HTML 交互预览';
  const preferredHeight = typeof payload.preferredHeightPx === 'number'
    ? Math.max(120, Math.min(960, Math.round(payload.preferredHeightPx)))
    : 280;
  const allowFullscreen = payload.allowFullscreen !== false;
  const byteLength = typeof payload.byteLength === 'number'
    ? payload.byteLength
    : new TextEncoder().encode(html).length;
  const oversized = byteLength > V10_HTML_RENDER_MAX_BYTES;

  const [showSource, setShowSource] = useState(oversized);
  const [fullscreen, setFullscreen] = useState(false);
  const [height, setHeight] = useState(preferredHeight);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const srcDoc = useMemo(
    () => (oversized ? '' : buildV10SandboxedHtmlSrcDoc({ html, theme, renderId })),
    [html, theme, renderId, oversized],
  );

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const data = ev.data as { type?: string; renderId?: string; height?: number } | null;
      if (data?.type !== 'hm:v10-html-render:resize' || data.renderId !== renderId) return;
      if (typeof data.height === 'number' && Number.isFinite(data.height)) {
        setHeight(Math.max(120, Math.min(760, Math.ceil(data.height) + 8)));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [renderId]);

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (fullscreen && !d.open) d.showModal();
    else if (!fullscreen && d.open) d.close();
  }, [fullscreen]);

  return (
    <article className="v10-rich-card v10-html-card" data-block-type="html_render" data-render-id={renderId}>
      <header className="v10-rich-head">
        <span className="v10-rich-title">
          <Icon name="nodes" size={14} />
          <strong>{title}</strong>
          <small>沙盒预览 · {formatBytes(byteLength)}</small>
        </span>
        <div className="v10-rich-actions">
          <CopyButton text={html} label="复制源码" />
          <button
            type="button"
            className="answer-link"
            aria-pressed={showSource}
            disabled={oversized}
            onClick={() => setShowSource((v) => !v)}
          >
            {showSource ? '切换预览' : '查看源码'}
          </button>
          {allowFullscreen && !oversized && (
            <button type="button" className="answer-link" onClick={() => setFullscreen(true)}>
              全屏
            </button>
          )}
        </div>
      </header>
      {oversized ? (
        <div className="v10-rich-warn">
          <p role="alert">HTML 体积（{formatBytes(byteLength)}）超过 512 KB 安全上限，已降级为源码查看。</p>
          <CodePanel value={html.slice(0, 64_000)} language="html" plain />
        </div>
      ) : showSource ? (
        <CodePanel value={html} language="html" />
      ) : (
        <iframe
          ref={iframeRef}
          title={title}
          className="v10-html-frame"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          style={{ height: `${height}px` }}
        />
      )}
      {allowFullscreen && !oversized && (
        <dialog
          ref={dialogRef}
          className="v10-html-fullscreen"
          aria-label={title}
          onCancel={(e) => { e.preventDefault(); setFullscreen(false); }}
        >
          <header className="modal-head">
            <div>
              <h2>{title}</h2>
              <p>沙盒全屏预览（禁止外部网络与宿主访问）</p>
            </div>
            <button type="button" className="iconbtn" aria-label="关闭全屏预览" onClick={() => setFullscreen(false)}>
              <Icon name="close" size={14} />
            </button>
          </header>
          <div className="modal-body v10-html-fullscreen-body">
            {fullscreen && (
              <iframe
                title={`${title}（全屏）`}
                className="v10-html-frame v10-html-frame-full"
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={srcDoc}
              />
            )}
          </div>
        </dialog>
      )}
    </article>
  );
}

interface CohortSubagentEntry {
  subagentId: string;
  childSessionId: string;
  targetInstanceId: string;
  roleTitle: string;
  isolation?: 'read_only' | 'worktree_write' | 'shared_write';
  branchName?: string | null;
  status: string;
  diffStat?: { filesChanged: number; insertions: number; deletions: number } | null;
  summary?: string | null;
  error?: string | null;
  mergedAt?: number | null;
}

const COHORT_STATUS: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  awaiting_approval: '等待审批',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
};

export function V10OrchestratorCohortCard({
  item,
  app,
}: {
  item: TurnBlockRecord;
  app: DeskApp;
}) {
  const payload = (item.payload && typeof item.payload === 'object' ? item.payload : {}) as Record<string, unknown>;
  const cohortId = typeof payload.cohortId === 'string' ? payload.cohortId : item.itemId;
  const parentSessionId = typeof payload.parentSessionId === 'string' ? payload.parentSessionId : item.sessionId;
  const subagents = Array.isArray(payload.subagents) ? (payload.subagents as CohortSubagentEntry[]) : [];
  const total = typeof payload.total === 'number' ? payload.total : subagents.length;
  const completedCount = typeof payload.completedCount === 'number'
    ? payload.completedCount
    : subagents.filter((s) => s.status === 'completed').length;

  return (
    <article className="v10-rich-card v10-cohort-card" data-block-type="ext:orchestrator.cohort" data-cohort-id={cohortId}>
      <header className="v10-rich-head">
        <span className="v10-rich-title">
          <Icon name="git" size={14} />
          <strong>{item.title || '并行协作批次'}</strong>
          <small><code>{cohortId}</code> · {completedCount}/{total} 完成</small>
        </span>
        <div className="v10-rich-actions">
          <button
            type="button"
            className="answer-link"
            onClick={() => app.go('batch-view', cohortId, parentSessionId)}
          >
            打开并行工作台
          </button>
        </div>
      </header>
      {subagents.length > 0 ? (
        <div className="v10-cohort-list">
          {subagents.map((sub) => {
            const diffText = sub.diffStat
              ? `+${sub.diffStat.insertions} -${sub.diffStat.deletions} · ${sub.diffStat.filesChanged} 文件`
              : sub.isolation === 'read_only'
                ? '只读调研'
                : (sub.branchName || '无差异统计');
            return (
              <div key={sub.subagentId} className="v10-cohort-row">
                <div className="v10-cohort-main">
                  <div className="v10-cohort-top">
                    <strong>{sub.roleTitle}</strong>
                    <code>{sub.targetInstanceId}</code>
                    <span className="badge">{sub.mergedAt ? '已合回' : (COHORT_STATUS[sub.status] ?? sub.status)}</span>
                    <small>{diffText}</small>
                  </div>
                  {(sub.summary || sub.error) && (
                    <p className="v10-cohort-summary">{sub.error || sub.summary}</p>
                  )}
                </div>
                <div className="v10-cohort-ops">
                  <button type="button" className="btn subtle" onClick={() => app.openSession(sub.childSessionId)}>
                    打开子会话
                  </button>
                  <button
                    type="button"
                    className="btn subtle"
                    onClick={() => app.go('batch-detail', cohortId, `${parentSessionId}|${sub.subagentId}`)}
                  >
                    {sub.isolation === 'read_only' ? '查看详情' : '审查分支'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        item.textBody && <CodePanel value={item.textBody} language="markdown" plain />
      )}
    </article>
  );
}

function V10ChatBlockSlotCard({
  item,
  slotItem,
  bridge,
  app,
}: {
  item: TurnBlockRecord;
  slotItem: PublicSlotItemSummary;
  bridge: Bridge;
  app: DeskApp;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const projection = `v10-chat-block-${uid}`;
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<MountedSurfaceHandle | null>(null);
  const [error, setError] = useState('');

  const props = useMemo(
    () => ({
      item,
      block: item,
      sessionId: item.sessionId,
      reducedMotion: app.reducedMotion,
    }),
    [item, app.reducedMotion],
  );

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    setError('');
    const root = node.getRootNode();
    const container = document.createElement('div');
    container.style.cssText = 'display:block;width:100%;min-height:0;';
    container.slot = projection;
    (root instanceof ShadowRoot ? root.host : node).append(container);
    try {
      handleRef.current = bridge.surfaces.mountSlotItem(container, {
        slot: 'chat.block',
        instanceId: slotItem.instanceId,
        slotId: slotItem.id,
        session: app.session,
        props,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    const mounted = handleRef.current;
    return () => {
      handleRef.current = null;
      container.remove();
      queueMicrotask(() => mounted?.dispose());
    };
  }, [bridge, slotItem.registrationKey, projection]);

  useEffect(() => {
    handleRef.current?.update({ session: app.session, props });
  }, [app.session, props]);

  return (
    <article className="v10-rich-card v10-slot-block-card" data-block-type={item.blockType}>
      <div ref={hostRef} className="v10-slot-block-host">
        {error ? <p role="alert">扩展块渲染失败：{error}</p> : <slot name={projection} />}
      </div>
    </article>
  );
}

export function isRichTurnBlock(
  item: TurnBlockRecord,
  chatBlockSlots?: readonly PublicSlotItemSummary[],
): boolean {
  if (item.blockType === 'html_render' || item.blockType === 'ext:orchestrator.cohort') return true;
  if (!chatBlockSlots?.length) return false;
  return chatBlockSlots.some((slot) => slot.key === item.blockType || slot.id === item.blockType);
}

export function V10RichTurnBlocks({
  items,
  app,
  bridge,
  chatBlockSlots,
}: {
  items: readonly TurnBlockRecord[];
  app: DeskApp;
  bridge?: Bridge;
  chatBlockSlots?: readonly PublicSlotItemSummary[];
}) {
  const richItems = items.filter((item) => isRichTurnBlock(item, chatBlockSlots));
  if (!richItems.length) return null;

  return (
    <section className="v10-rich-blocks" aria-label="交互预览与扩展卡片">
      {richItems.map((item) => {
        if (item.blockType === 'html_render') {
          return <V10HtmlRenderCard key={item.itemId} item={item} theme={app.tone} />;
        }
        if (item.blockType === 'ext:orchestrator.cohort') {
          return <V10OrchestratorCohortCard key={item.itemId} item={item} app={app} />;
        }
        const matchedSlot = chatBlockSlots?.find((slot) => slot.key === item.blockType || slot.id === item.blockType);
        if (matchedSlot && bridge) {
          return (
            <V10ChatBlockSlotCard
              key={item.itemId}
              item={item}
              slotItem={matchedSlot}
              bridge={bridge}
              app={app}
            />
          );
        }
        return null;
      })}
    </section>
  );
}
