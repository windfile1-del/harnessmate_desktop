import type { InstalledPluginInfo } from '@harnessmate/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BoundSessionSurface } from '../src/slots/BoundSessionSurface';
import { isBoundTaskLedgerPanel } from '../src/slots/TaskLedgerSurface';

type FrameProps = { compact?: boolean; slot: string; slotId: string };
vi.mock('../src/slots/SandboxedPluginFrame', () => ({
  SandboxedPluginFrame: ({ compact, slot, slotId }: FrameProps) =>
    <i data-compact={String(compact)} data-slot={slot} data-surface={slotId} />,
}));
vi.mock('../src/slots/TrustedPluginModuleHost', () => ({
  TrustedPluginModuleHost: ({ compact, slot, slotId }: FrameProps) =>
    <i data-module data-compact={String(compact)} data-slot={slot} data-surface={slotId} />,
}));

const plugin = {
  id: 'sample.ledger', instanceId: 'ledger:work', version: '1', name: 'Test ledger', enabled: true,
  contributes: { slots: [{ id: 'task-ledger', slot: 'inspector.tabs', ui: 'panel.html' }] },
} as InstalledPluginInfo;
const panel = {
  slot: 'inspector.tabs', id: 'task-ledger', sourceKind: 'iframe', pluginId: 'ledger:work',
} as const;

describe('Inspector ledger surfaces', () => {
  it('mounts the full scrollable form rather than a compact toolbar chip', () => {
    const html = renderToStaticMarkup(<BoundSessionSurface surface="task-ledger" plugin={plugin} session={null} />);
    expect(html).toContain('data-slot="inspector.tabs"');
    expect(html).toContain('data-compact="false"');
  });

  it('uses panel geometry for the legacy inspector.tab spelling and for module-mounted ledgers', () => {
    const withModule = {
      ...plugin, contributes: { slots: [{ id: 'task-ledger', ui: 'panel.html', module: 'panel.mjs', slot: 'inspector.tab' as const }] },
    };
    const html = renderToStaticMarkup(<BoundSessionSurface surface="task-ledger" plugin={withModule} session={null} />);
    expect(html).toContain('data-module');
    expect(html).toContain('data-slot="inspector.tabs"');
    expect(html).toContain('data-compact="false"');
  });

  it('still renders actual toolbar actions compactly', () => {
    const toolbar = { ...plugin, contributes: { slots: [{ id: 'quick', ui: 'quick.html', slot: 'composer.actions' as const }] } };
    const html = renderToStaticMarkup(<BoundSessionSurface surface="quick" plugin={toolbar} session={null} />);
    expect(html).toContain('data-compact="true"');
  });

  it('routes only the current bound instance’s matching panel to the same action adapter as the Task tab', () => {
    expect(isBoundTaskLedgerPanel(panel, plugin)).toBe(true);
    expect(isBoundTaskLedgerPanel(panel, undefined)).toBe(false);
    expect(isBoundTaskLedgerPanel({ ...panel, pluginId: 'ledger:other' }, plugin)).toBe(false);
    expect(isBoundTaskLedgerPanel({ ...panel, id: 'other' }, plugin)).toBe(false);
    expect(isBoundTaskLedgerPanel({ ...panel, sourceKind: 'v1-panel' }, plugin)).toBe(false);
    expect(isBoundTaskLedgerPanel({ ...panel, slot: 'workspace.pages' }, plugin)).toBe(false);
  });
});
