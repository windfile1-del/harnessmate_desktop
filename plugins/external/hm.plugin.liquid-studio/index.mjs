const DEFAULT_SCOPE = 'default';

export function apply(ctx) {
  let layoutWrites = Promise.resolve();
  let chatWrites = Promise.resolve();

  const layoutKey = (scope) => `liquid-studio:layout:${scope || DEFAULT_SCOPE}`;
  const chatKey = (sessionId) => `liquid-studio:chat:${sessionId}`;

  const info = {
    layoutId: 'hm.plugin.liquid-studio',
    name: '星尘液态空间工作台 (Liquid Studio)',
    version: '1.0.0',
    description:
      '液态玻璃空间布局：悬浮磁吸 Dock、滑出式会话抽屉、双会话分屏、并行总控、代码工作台、便携小工具与星鼯 Loomi 2.0。',
    supportsHotSwap: true,
    requiresRestartOnSwitch: false,
    regions: [
      { id: 'dock', title: '悬浮磁吸 Dock', placements: ['side'] },
      { id: 'drawer', title: '滑出式会话抽屉', placements: ['drawer'] },
      { id: 'top-deck', title: '顶部灵动岛', placements: ['tab'] },
      { id: 'stage', title: '液态主舞台', placements: ['primary'] },
      { id: 'split', title: '双会话分屏', placements: ['side'] },
      { id: 'inspector', title: '代码工作台与检视器', placements: ['side', 'drawer'] },
    ],
  };

  function mutateLayout(scope, patch, sourceId) {
    const operation = layoutWrites.then(async () => {
      const previous = (await ctx.storage.plugin.get(layoutKey(scope))) ?? {};
      const state = {
        ...previous,
        ...(patch && typeof patch === 'object' ? patch : {}),
        revision: (previous.revision ?? 0) + 1,
      };
      await ctx.storage.plugin.set(layoutKey(scope), state);
      ctx.services.publish('application.view.v1', {
        scope: scope || DEFAULT_SCOPE,
        state,
        sourceId,
      });
      return { ok: true, value: { state } };
    });
    layoutWrites = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  function mutateChat(sessionId, reducer, sourceId) {
    const operation = chatWrites.then(async () => {
      const previous = (await ctx.storage.plugin.get(chatKey(sessionId))) ?? {};
      const state = {
        ...reducer(previous),
        revision: (previous.revision ?? 0) + 1,
      };
      await ctx.storage.plugin.set(chatKey(sessionId), state);
      ctx.services.publish('chat.view.v1', { sessionId, state, sourceId });
      return { ok: true, value: { state } };
    });
    chatWrites = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  ctx.provide(
    'application.view.v1',
    {
      async getInfo() {
        return { ok: true, value: { info } };
      },
      async readLayoutState(req = {}) {
        await layoutWrites;
        const state = (await ctx.storage.plugin.get(layoutKey(req?.scope))) ?? {};
        return { ok: true, value: { state } };
      },
      writeLayoutState(req = {}) {
        return mutateLayout(req?.scope, req?.patch, req?.sourceId);
      },
    },
    { version: '1.0.0' },
  );

  ctx.provide(
    'chat.view.v1',
    {
      async readViewState({ sessionId }) {
        await chatWrites;
        const state = (await ctx.storage.plugin.get(chatKey(sessionId))) ?? {};
        return { ok: true, value: { state } };
      },
      writeViewState({ sessionId, patch, sourceId }) {
        return mutateChat(sessionId, (state) => ({ ...state, ...patch }), sourceId);
      },
      editViewState({ sessionId, operation: op, sourceId }) {
        return mutateChat(
          sessionId,
          (state) => {
            switch (op.type) {
              case 'setText':
                return { ...state, text: op.text };
              case 'clear':
                return { ...state, text: '', attachments: [], terminalContexts: [] };
              case 'addAttachment':
                return {
                  ...state,
                  attachments: [
                    ...(state.attachments ?? []).filter((a) => a.id !== op.attachment.id),
                    op.attachment,
                  ],
                };
              case 'removeAttachment':
                return {
                  ...state,
                  attachments: (state.attachments ?? []).filter((a) => a.id !== op.id),
                };
              case 'addTerminalContext':
                return {
                  ...state,
                  terminalContexts: [
                    ...(state.terminalContexts ?? []).filter((a) => a.id !== op.chip.id),
                    op.chip,
                  ],
                };
              case 'removeTerminalContext':
                return {
                  ...state,
                  terminalContexts: (state.terminalContexts ?? []).filter((a) => a.id !== op.id),
                };
              case 'clearTerminalContexts':
                return { ...state, terminalContexts: [] };
              default:
                throw new Error('未知视图状态操作');
            }
          },
          sourceId,
        );
      },
    },
    { version: '1.0.0' },
  );
}
