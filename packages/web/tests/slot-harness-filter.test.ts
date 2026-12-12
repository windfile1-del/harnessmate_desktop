import { describe, expect, it } from 'vitest';
import { SlotRegistry } from '../src/slots/slot-registry';
import { createPublicSurfacesApi } from '../src/slots/surface-mounter';

describe('SlotRegistry harnessKind filtering', () => {
  it('filters harness-scoped composer actions while preserving universal actions', () => {
    const registry = new SlotRegistry();
    registry.register({
      slot: 'composer.actions',
      id: 'codex-actions',
      pluginId: 'hm.plugin.codex-workbench',
      pluginName: 'Codex 工作台',
      title: 'Codex 原生操作',
      harnessKinds: ['codex'],
      render: () => null,
    });
    registry.register({
      slot: 'composer.actions',
      id: 'study-notes',
      pluginId: 'hm.plugin.study-mate',
      pluginName: 'Study Mate',
      title: '学习笔记',
      render: () => null,
    });

    const surfaces = createPublicSurfacesApi(registry);
    expect(surfaces.listSlots('composer.actions', { hasSession: true, harnessKind: 'codex' }).map((i) => i.id)).toEqual([
      'codex-actions',
      'study-notes',
    ]);
    expect(surfaces.listSlots('composer.actions', { hasSession: true, harnessKind: 'claude' }).map((i) => i.id)).toEqual([
      'study-notes',
    ]);
    expect(surfaces.listSlots('composer.actions', { hasSession: true, harnessKind: 'agy' }).map((i) => i.id)).toEqual([
      'study-notes',
    ]);
    // Without harnessKind specified, existing callers keep full visibility
    expect(surfaces.listSlots('composer.actions', { hasSession: true }).map((i) => i.id)).toEqual([
      'codex-actions',
      'study-notes',
    ]);
  });
});
