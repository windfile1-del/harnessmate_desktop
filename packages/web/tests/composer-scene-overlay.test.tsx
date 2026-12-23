import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { ComposerSceneOverlay } from '../src/plugins/v10-html-native/ComposerSceneOverlay';
import {
  COMPOSER_SCENE_OPTIONS,
  defaultV10Preferences,
  isComposerScene,
  readV10Preferences,
  saveV10Preferences,
} from '../src/plugins/v10-html-native/tools-preferences';

describe('ComposerSceneOverlay and scene preference', () => {
  const store = new Map<string, string>();
  const origLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const origWindow = (globalThis as { window?: Window }).window;

  afterEach(() => {
    store.clear();
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', { value: origLocalStorage, configurable: true });
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
    if (origWindow) {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
    } else {
      delete (globalThis as { window?: Window }).window;
    }
  });

  it('exposes all 6 switchable scenes and validates stored values', () => {
    expect(COMPOSER_SCENE_OPTIONS.map((o) => o.id)).toEqual([
      'off',
      'workshop',
      'koi',
      'camp',
      'circuit',
      'hockey',
    ]);
    expect(defaultV10Preferences.composerScene).toBe('workshop');
    expect(isComposerScene('koi')).toBe(true);
    expect(isComposerScene('invalid')).toBe(false);

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { dispatchEvent: () => true },
    });
    expect(saveV10Preferences({ ...defaultV10Preferences, composerScene: 'camp' })).toBe(true);
    expect(readV10Preferences().composerScene).toBe('camp');

    store.set('hm.v10.html-native.settings', JSON.stringify({ composerScene: 'bogus' }));
    expect(readV10Preferences().composerScene).toBe('workshop');
  });

  it('renders nothing when disabled or reducedMotion is active', () => {
    expect(
      renderToStaticMarkup(
        <ComposerSceneOverlay
          scene="off"
          theme="light"
          agentState="idle"
          hasDraft={false}
          blocked={false}
          reducedMotion={false}
          sendBurstKey={0}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComposerSceneOverlay
          scene="workshop"
          theme="light"
          agentState="idle"
          hasDraft={false}
          blocked={false}
          reducedMotion={true}
          sendBurstKey={0}
        />,
      ),
    ).toBe('');
  });

  it('renders pointer-safe aria-hidden overlay container for active scenes', () => {
    const html = renderToStaticMarkup(
      <ComposerSceneOverlay
        scene="koi"
        theme="dark"
        agentState="running"
        hasDraft={false}
        blocked={false}
        reducedMotion={false}
        sendBurstKey={0}
      />,
    );
    expect(html).toContain('class="hm-scene-overlay"');
    expect(html).toContain('data-scene="koi"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('hm-scene-glass');
    expect(html).toContain('hm-scene-burst');
  });
});
