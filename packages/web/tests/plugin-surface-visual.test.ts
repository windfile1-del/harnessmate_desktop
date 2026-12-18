import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildIframeSrcDoc } from '../src/slots/sandbox-iframe-utils';

function bridge(slot: 'workspace.pages' | 'composer.actions' | 'composer.traits' | 'session.header.title') {
  const html = buildIframeSrcDoc({
    html: '<button>Demo</button>', csp: "default-src 'none'", theme: 'dark',
    cssVars: {}, pluginId: 'example', runId: 'run', slotId: 'test', slot, session: null,
    props: { hostPageTitle: 'Demo' },
  });
  const attrs = new Map<string, string>();
  const vars = new Map<string, string>();
  const style = { setProperty: (k: string, v: string) => vars.set(k, v), colorScheme: '' };
  const documentElement = { setAttribute: (k: string, v: string) => attrs.set(k, v), style };
  const parent = {};
  let post: (event: object) => void = () => { throw new Error('Missing bridge listener'); };
  const window = {
    parent,
    addEventListener(name: string, cb: typeof post) { if (name === 'message') post = cb; },
  };
  const code = html.match(/<script id="hm-slot-bridge">([\s\S]*?)<\/script>/)?.[1];
  if (!code) throw new Error('Missing injected bridge');
  runInNewContext(code, { window, document: { documentElement } });
  return { attrs, vars, style, html, send: (data: object) => post({ source: parent, data }) };
}

describe('Plugin frame appearance', () => {
  it.each(['composer.actions', 'composer.traits', 'session.header.title'] as const)(
    'keeps the compact guard in sync with live %s theme changes',
    (slot) => {
      const frame = bridge(slot);
      expect(frame.attrs.has('data-hm-host-title')).toBe(false);
      for (const theme of ['light', 'dark']) {
        frame.send({ type: 'hm:theme', theme, cssVars: { '--bg-canvas': theme } });
        expect(frame.attrs.get('data-theme')).toBe(theme);
        expect(frame.style.colorScheme).toBe(theme);
        expect(frame.vars.get('--bg-canvas')).toBe(theme);
        expect(frame.html).toContain('html[data-theme="' + theme + '"] { color-scheme: ' + theme + ' !important;');
      }
      expect(frame.html).not.toContain('html { color-scheme: dark !important;');
    },
  );

  it('only suppresses opted-in headings when the host provides a visible title', () => {
    const frame = bridge('workspace.pages');
    expect(frame.attrs.get('data-hm-host-title')).toBe('true');
    for (const value of [undefined, '  ', false, {}]) {
      frame.send({ type: 'hm:context', props: { hostPageTitle: value } });
      expect(frame.attrs.get('data-hm-host-title')).toBe('false');
    }
    frame.send({ type: 'hm:context', props: { hostPageTitle: 'Workspace' } });
    expect(frame.attrs.get('data-hm-host-title')).toBe('true');
  });
});

class Control {
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  children: Control[] = [];
  handlers = new Map<string, () => void>();
  addEventListener(event: string, cb: () => void) { this.handlers.set(event, cb); }
  replaceChildren() { this.children = []; }
  appendChild(child: Control) { this.children.push(child); }
}

function panel(name: 'history-import' | 'session-search-fts', request: (path: string) => unknown) {
  const dir = new URL('../../../plugins/bundled/hm.plugin.' + name + '/ui/', import.meta.url);
  const html = readFileSync(new URL('panel.html', dir), 'utf8');
  const controls = new Map([...html.matchAll(/\sid="([^"]+)"/g)].map(match => [match[1], new Control()]));
  const get = (id: string) => {
    const el = controls.get(id);
    if (!el) throw new Error('Missing panel control: ' + id);
    return el;
  };
  const document = { documentElement: { style: {} }, getElementById: get, createElement: () => new Control() };
  const harnessMate = {
    requestPluginRoute: async ({ path }: { path: string }) => request(path),
    sendToPlugin: async () => request('legacy'),
  };
  runInNewContext(readFileSync(new URL('panel.js', dir), 'utf8'), { window: { harnessMate }, document });
  return get;
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
describe('Plugin panels recover from bridge errors', () => {
  it.each(['rejected', 'non-ok'])('replaces the initial history scan after a %s request', async (failure) => {
    let failed = true;
    const get = panel('history-import', path => {
      if (path === '/discover' && failed) {
        if (failure === 'rejected') throw new Error('network');
        return { ok: false, error: { message: 'network' } };
      }
      return { ok: true, value: { sources: [], workspaces: [], sessions: [] } };
    });
    await flush();
    const list = get('session-groups');
    expect(get('status-line').textContent).toContain('network');
    expect(list.children[0]?.textContent).toContain('重试');
    expect(get('btn-discover').disabled).toBe(false);
    get('query-input').handlers.get('input')?.();
    expect(list.children[0]?.textContent).toContain('重试');
    failed = false;
    get('btn-discover').handlers.get('click')?.();
    expect(list.children[0]?.textContent).toContain('正在扫描');
    await flush();
    expect(list.children[0]?.textContent).toContain('当前未发现');
    expect(get('status-line').textContent).toContain('已扫描');
  });

  it.each(['rejected', 'non-ok'])('restores the FTS status after a %s request without rebuilding', async (failure) => {
    let failed = true;
    const calls: string[] = [];
    const get = panel('session-search-fts', path => {
      calls.push(path);
      if (failed) {
        if (failure === 'rejected') throw new Error('network');
        return { ok: false, error: { message: 'network' } };
      }
      return { ok: true, value: { state: 'ready', engineKind: 'fts5', indexedItems: 1, indexedSessions: 1, cursorSeq: 1 } };
    });
    await flush();
    expect(get('status').textContent).toContain('network');
    expect(get('retry-status').hidden).toBe(false);
    expect(get('resume-reindex').hidden).toBe(true);
    expect(get('cancel-reindex').hidden).toBe(true);
    failed = false;
    get('retry-status').handlers.get('click')?.();
    expect(get('retry-status').disabled).toBe(true);
    await flush();
    expect(get('status').textContent).toContain('ready');
    expect(get('retry-status').hidden).toBe(true);
    expect(calls.every(path => path === '/status' || path === 'legacy')).toBe(true);
  });
});
