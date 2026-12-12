import { StudyClient, StudyError } from './study-client.mjs';
import { VideoJobs } from './video-jobs.mjs';
import { createLegacyImporter } from './legacy-import.mjs';

export function apply(ctx) {
  const storage = ctx.storage.plugin;
  const imports = createLegacyImporter(ctx);
  let runtime;
  let initializationFailed = false;

  function getRuntime(retry = false) {
    if (retry && initializationFailed) {
      runtime = undefined;
      initializationFailed = false;
    }
    runtime ??= (async () => {
      const client = new StudyClient(storage);
      const jobs = new VideoJobs(client, storage, ctx.logger);
      await Promise.all([client.ready, jobs.ready]);
      return { client, jobs };
    })().catch((error) => {
      initializationFailed = true;
      throw error;
    });
    return runtime;
  }

  async function dispatch(input, meta) {
    if (!input || typeof input !== 'object') throw new StudyError('INVALID_INPUT', '请求无效。');
    const sidebarAction = meta.slotId === 'study-launcher' && input.type === 'sidebar-action';
    if (meta.slotId !== 'study-mate' && !sidebarAction) throw new StudyError('INVALID_INPUT', '请从 Study Mate 工作区打开此功能。');
    if (sidebarAction) {
      try {
        const { client, jobs } = await getRuntime(true);
        if (client.status().paired) {
          const session = await client.api('/v1/session');
          const active = session.sources.find((source) => source.id === session.sourceId);
          const sourceId = active?.kind === 'local-video' || active?.kind === 'bilibili'
            ? active.id : await jobs.activeSourceId();
          return sourceId ? { tab: 'video', sourceId } : { tab: 'notes' };
        }
      } catch {
        // Local note reading remains available when plugin storage has not been authorized.
      }
      return { tab: 'notes' };
    }
    if (input.type === 'desk-get' || input.type === 'desk-set') {
      if (typeof input.key !== 'string' || !/^study-mate:desk:v1:[\s\S]{1,180}$/.test(input.key)) {
        throw new StudyError('INVALID_INPUT', '学习工作台存储键无效。');
      }
      if (input.type === 'desk-get') return { value: await storage.get(input.key) ?? null };
      if (typeof input.value !== 'string' || input.value.length > 240_000) {
        throw new StudyError('INVALID_INPUT', '学习工作台状态超出保存限制。');
      }
      await storage.set(input.key, input.value);
      return { ok: true };
    }
    if (input.type === 'local-import-begin') return imports.begin(input);
    if (input.type === 'local-import-write') return imports.write(input);
    if (input.type === 'local-import-end') return imports.end(input);
    const { client, jobs } = await getRuntime(true);
    switch (input.type) {
      case 'status': return client.status();
      case 'pair': return client.pair(input.code);
      case 'pair-status': return client.checkPairing();
      case 'reconnect': return client.reconnect(input.address);
      case 'disconnect': return client.disconnect();
      case 'workspace-mode': {
        const session = await client.api('/v1/session');
        const active = session.sources.find((source) => source.id === session.sourceId);
        const sourceId = active?.kind === 'local-video' || active?.kind === 'bilibili'
          ? active.id : await jobs.activeSourceId();
        return sourceId ? { tab: 'video', sourceId } : { tab: 'notes' };
      }
      case 'videos': return client.api('/v1/videos');
      case 'video-start': return jobs.start(input);
      case 'video-list': return jobs.list();
      case 'video-result': return jobs.result(input.id);
      case 'video-cancel': return jobs.cancel(input.id);
      case 'video-recover': return jobs.recover(input.id);
      default: throw new StudyError('INVALID_INPUT', '未知的 Study Mate 操作。');
    }
  }

  ctx.provide('hm.plugin.study-mate.chat.v1', {
    async list({ sessionId, afterSeq = 0 }) {
      if (typeof sessionId !== 'string' || !sessionId) throw new StudyError('INVALID_INPUT', '缺少当前会话。');
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new StudyError('INVALID_INPUT', '会话记录游标无效。');
      const session = await ctx.sessions.get(sessionId);
      if (!session) throw new StudyError('NO_SESSION', '当前会话已不存在。');
      if (session.status !== 'idle' && session.status !== 'running') return { items: [] };
      const selection = await ctx.services.resolve('session.data.v1', { sessionId, allowSingleCandidate: true });
      if (selection.status !== 'ready' || !selection.instanceId) throw new StudyError('SESSION_DATA_UNAVAILABLE', '当前会话记录服务不可用。');
      const items = [];
      let cursor = afterSeq;
      let page = await ctx.services.call('session.data.v1', 'listTurnItems', [{ sessionId, afterSeq, limit: 200 }], {
        sessionId, explicitInstanceId: selection.instanceId, allowSingleCandidate: true,
      });
      if (!page?.ok) throw new StudyError(page?.error?.code || 'SESSION_DATA_UNAVAILABLE', page?.error?.message || '无法读取会话记录。');
      items.push(...page.value.items);
      cursor = page.value.nextSeq ?? cursor;
      while (page.value.nextSeq !== null && items.length < 400) {
        const nextSeq = page.value.nextSeq;
        page = await ctx.services.call('session.data.v1', 'listTurnItems', [{
          sessionId, afterSeq: nextSeq, limit: Math.min(200, 400 - items.length),
        }], { sessionId, explicitInstanceId: selection.instanceId, allowSingleCandidate: true });
        if (!page?.ok) throw new StudyError(page?.error?.code || 'SESSION_DATA_UNAVAILABLE', page?.error?.message || '无法读取会话记录。');
        if (!page.value.items.length || page.value.nextSeq === nextSeq) break;
        items.push(...page.value.items);
        cursor = page.value.nextSeq ?? cursor;
      }
      return { items, nextSeq: cursor };
    },
    async send(input) {
      if (typeof input?.sessionId !== 'string' || !input.sessionId || typeof input.text !== 'string' ||
          !input.text.trim() || input.text.length > 100_000) throw new StudyError('INVALID_INPUT', '发送内容或当前会话无效。');
      const session = await ctx.sessions.get(input.sessionId);
      if (!session || session.harnessId !== input.harnessId) throw new StudyError('NO_SESSION', '当前会话已切换，请重新选择。');
      const selection = await ctx.services.resolve('session.runtime.v1', {
        sessionId: input.sessionId, workspaceId: session.workspaceId, allowSingleCandidate: true,
      });
      if (selection.status !== 'ready' || !selection.instanceId) throw new StudyError('SESSION_RUNTIME_UNAVAILABLE', '当前会话运行服务不可用。');
      const response = await ctx.services.call('session.runtime.v1', 'sendTurn', [{
        sessionId: input.sessionId, text: input.text, requestId: input.requestId,
        harnessId: input.harnessId, requireCurrentHarness: true,
        ...(Array.isArray(input.attachments) ? { attachments: input.attachments } : {}),
      }], { sessionId: input.sessionId, workspaceId: session.workspaceId,
        explicitInstanceId: selection.instanceId, allowSingleCandidate: true });
      if (!response?.ok) throw new StudyError(response?.error?.code || 'SEND_FAILED', response?.error?.message || '会话运行服务未能发送此问题。');
      return response.value;
    },
  }, { version: '1.0.0' });

  const slots = [
    { slot: 'sidebar.tools', id: 'study-launcher', title: '学习工作台', ui: 'ui/launcher.html', height: 48, order: 76 },
    { slot: 'workspace.pages', id: 'study-mate', title: 'Study Mate', ui: 'ui/index.html', order: 76 },
    { slot: 'composer.actions', id: 'study-notes', title: '学习笔记', ui: 'ui/composer.html', height: 48, order: 76 },
  ];
  for (const slot of slots) {
    ctx.slots.register({ ...slot, async onMessage(input, meta) {
      try {
        return { ok: true, value: await dispatch(input, meta) };
      } catch (error) {
        return { ok: false, error: { code: error.code || 'INTERNAL', message: error.message || 'Study Mate 请求失败。' } };
      }
    } });
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      void getRuntime().then(({ jobs }) => jobs.tick()).catch(() => {});
    }, 2500);
    timer.unref();
    return () => clearInterval(timer);
  });
}
