import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../../../plugins/bundled/hm.plugin.browser-headless/ui/panel.js', import.meta.url), 'utf8');

class Element {
  value = '';
  textContent = '';
  hidden = false;
  children: Element[] = [];
  private events = new Map<string, () => void>();
  addEventListener(event: string, listener: () => void) { this.events.set(event, listener); }
  dispatch(event: string) { this.events.get(event)?.(); }
  replaceChildren() { this.children = []; }
  appendChild(child: Element) { this.children.push(child); }
}

type Payload = { type: string; url?: string };
function mount() {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const requests: Array<{ payload: Payload; resolve: (result: unknown) => void; reject: (error: Error) => void }> = [];
  runInNewContext(source, {
    document: { getElementById: get, createElement: () => new Element() },
    window: {
      harnessMate: {
        instanceId: 'test',
        sendToPlugin: (payload: Payload) => new Promise((resolve, reject) => requests.push({ payload, resolve, reject })),
      },
    },
  });
  return { requests, get };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const url = 'http://127.0.0.1:3000/qa-a';
const ready = (currentUrl = '', title = '', textContent = '') => ({ state: { currentUrl, title, textContent, links: [] } });
function visit(get: ReturnType<typeof mount>['get'], target = url) {
  get('url').value = target;
  get('url').dispatch('input');
  get('open-url').dispatch('click');
}

describe('headless browser panel', () => {
  it('loads from the first Visit when Clear is still awaiting its response', async () => {
    const { requests, get } = mount();
    await tick();
    requests[0]!.resolve(ready('http://old.local/', 'Old page'));
    await tick();

    get('close').dispatch('click');
    await tick();
    visit(get);
    await tick();
    // The worker must observe Clear before it can observe Visit.
    expect(requests.map(({ payload }) => payload.type)).toEqual(['getState', 'close']);
    expect(get('status').textContent).toBe('正在访问…');

    requests[1]!.resolve(ready('', '无头浏览器就绪', '已关闭当前无头会话页面。'));
    await tick();
    expect(requests.map(({ payload }) => payload.type)).toEqual(['getState', 'close', 'navigate']);
    expect(requests[2]!.payload.url).toBe(url);
    expect(get('status').textContent).toBe('正在访问…');

    requests[2]!.resolve(ready(url, 'QA-A', 'Page A'));
    await tick();
    expect(get('page-title').textContent).toBe('QA-A');
    expect(get('page-body').textContent).toBe('Page A');
    expect(get('status').textContent).toMatch(/^已加载/);
    expect(requests.filter(({ payload }) => payload.type === 'navigate')).toHaveLength(1);
  });

  it('does not overwrite a URL typed while the initial state is loading', async () => {
    const { requests, get } = mount();
    await tick();
    get('url').value = url;
    get('url').dispatch('input');
    requests[0]!.resolve(ready('http://old.local/', 'Old page'));
    await tick();
    expect(get('url').value).toBe(url);
    expect(get('page-title').textContent).toBe('Old page');
    get('open-url').dispatch('click');
    await tick();
    expect(requests[1]!.payload.url).toBe(url);
    requests[1]!.resolve(ready(url, 'QA-A', 'Page A'));
    await tick();
    expect(get('page-title').textContent).toBe('QA-A');
  });

  it('continues the queue after a rejected Clear without displaying its stale error', async () => {
    const { requests, get } = mount();
    await tick();
    requests[0]!.resolve(ready());
    await tick();
    get('close').dispatch('click');
    visit(get);
    await tick();
    requests[1]!.reject(new Error('old session already closed'));
    await tick();
    expect(get('status').textContent).toBe('正在访问…');
    expect(requests[2]!.payload.url).toBe(url);
    requests[2]!.resolve(ready(url, 'QA-A'));
    await tick();
    expect(get('page-title').textContent).toBe('QA-A');
  });
});
