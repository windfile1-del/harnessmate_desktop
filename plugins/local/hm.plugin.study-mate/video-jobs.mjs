import { randomUUID } from 'node:crypto';
import { SerialQueue, StudyError } from './study-client.mjs';

const prefix = 'video-job:';
const pending = new Set(['preparing', 'submitting', 'accepted', 'running']);
const evidenceTools = new Set(['watch_video', 'analyze_video', 'read_video_frames', 'read_video_subtitles',
  'search_video_subtitles', 'read_transcript', 'locate_video_segment']);
const post = (body) => ({ method: 'POST', body });
const requestPath = (id) => `/v1/chat/requests/${id}`;

export function videoRange(start, end) {
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) ||
      !Number.isFinite(end) || start < 0 || end <= start || end > 1e7 || end - start > 120) {
    throw new StudyError('VIDEO_RANGE', '请选择 0 到 120 秒的有效片段，结束时间须晚于开始时间。');
  }
  return { start, end };
}

function prompt(job) {
  return [
    `课程分析任务 ${job.id}`,
    `分析当前附带的课程视频第 ${job.start} 至 ${job.end} 秒。`,
    '先读取该范围内的字幕或转写，并调用 watch_video 或 analyze_video 查看原视频抽样画面。若证据不足，明确说明缺失的部分。',
    '用中文总结讲解内容，具体说明板书、公式或操作步骤，给出有证据的时间点。区分画面和字幕，不要把抽样当成完整观看。',
    job.question ? '补充问题：' + job.question : '',
  ].filter(Boolean).join('\n');
}

export class VideoJobs {
  #rows = new Map();
  #queue = new SerialQueue();
  #ticking = false;

  constructor(client, storage, logger) {
    this.client = client;
    this.storage = storage;
    this.logger = logger;
    this.ready = this.#load();
  }

  async #load() {
    for (const key of await this.storage.keys()) {
      if (!key.startsWith(prefix)) continue;
      const row = await this.storage.get(key);
      if (!row?.id) continue;
      if (row.status === 'preparing') {
        row.status = 'interrupted';
        row.message = '插件上次退出时未发送分析请求。';
        await this.storage.set(key, row);
      }
      this.#rows.set(row.id, row);
    }
  }

  async #save(row, patch = {}) {
    const next = { ...row, ...patch };
    await this.storage.set(prefix + row.id, next);
    this.#rows.set(row.id, next);
    return next;
  }

  async #visible() {
    await Promise.all([this.ready, this.client.ready]);
    return [...this.#rows.values()].filter((row) => row.link === this.client.identity)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async list() {
    const rows = await this.#visible();
    return rows.map(({ id, title, start, end, question, status, message, createdAt, result }) =>
      ({ id, title, start, end, question, status, message, createdAt, hasResult: !!result }));
  }

  async activeSourceId() {
    return (await this.#visible()).find((job) => pending.has(job.status))?.sourceId;
  }

  async #get(id) {
    const row = (await this.#visible()).find((job) => job.id === id);
    if (!row) throw new StudyError('NOT_FOUND', '没有找到此分析任务。');
    return row;
  }

  async result(id) {
    const { result, tools, status, message, title, start, end } = await this.#get(id);
    return { result, tools, status, message, title, start, end };
  }

  async start({ sourceId, start, end, question = '' }) {
    return this.#queue.run(async () => {
      videoRange(start, end);
      if (typeof sourceId !== 'string' || !/^[a-f0-9]{24}$/.test(sourceId) ||
          typeof question !== 'string' || question.length > 4000) {
        throw new StudyError('INVALID_INPUT', '请选择课程，补充问题最多 4000 字。');
      }
      const rows = await this.#visible();
      if (rows.some((row) => pending.has(row.status))) {
        throw new StudyError('BUSY', '已有分析在进行。可等待完成，或在任务列表中取消。');
      }
      const link = this.client.identity;
      if (!link) throw new StudyError('UNPAIRED', '请先配对 Study Mate。');
      const ordered = [...this.#rows.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      for (const old of ordered.slice(24)) {
        await this.storage.delete(prefix + old.id);
        this.#rows.delete(old.id);
      }
      const row = await this.#save({
        id: randomUUID(), link, sourceId, title: '课程片段',
        start, end, question: question.trim(), status: 'preparing',
        message: '', createdAt: new Date().toISOString(),
      });
      void this.#queue.run(() => this.#submit(row)).catch(() => {
        this.logger.warn('无法保存 Study Mate 分析任务的状态');
      });
      return { id: row.id };
    });
  }

  async #submit(initial) {
    let row = initial;
    const { sourceId, start, end, link } = row;
    try {
      const { videos } = await this.client.api('/v1/videos', undefined, link);
      const video = videos.find((item) => item.id === sourceId);
      if (!video?.supported) throw new StudyError('NOT_FOUND', '此课程已移除，或 Study Mate 未开放后台分析。');
      row = await this.#save(row, { title: video.title });
      const duration = video.desktop?.duration || video.checkpoint?.duration || 0;
      if (duration && end > duration + 0.01) throw new StudyError('VIDEO_RANGE', '片段结束时间超出课程时长。');
      const chat = await this.client.api('/v1/conversations', undefined, link);
      if (chat.busy) throw new StudyError('BUSY', 'Study Mate 正在回答。请等待结束后再提交。');
      const conversation = await this.client.api('/v1/conversations', post({ operation: 'create' }), link);
      if (!conversation?.conversationId || conversation.conversationId === chat.conversationId) {
        throw new StudyError('INVALID_RESPONSE', 'Study Mate 未返回新建的分析对话。');
      }
      row = await this.#save(row, { conversationId: conversation.conversationId, status: 'submitting' });
      const remote = await this.client.api('/v1/chat/requests', post({
        requestId: row.id, conversationId: row.conversationId, text: prompt(row),
        context: { resources: [{ kind: 'video', sourceId, position: start, duration, epoch: 0 }] },
      }), link);
      await this.#update(row, remote);
    } catch (error) {
      if (row.status !== 'submitting' || !['CONNECTION', 'INVALID_RESPONSE', 'TOO_LARGE'].includes(error.code)) {
        await this.#save(row, { status: 'failed', message: error.message });
      } else {
        await this.#save(row, { message: '正在确认 Study Mate 是否已收到请求。' });
      }
    }
  }

  async #update(row, remote, allowSwitch = false) {
    if (remote.id !== row.id || remote.conversationId !== row.conversationId ||
        !['accepted', 'running', 'complete', 'failed', 'interrupted', 'cancelled'].includes(remote.status)) {
      throw new StudyError('INVALID_RESPONSE', 'Study Mate 返回的任务记录无效。');
    }
    if (remote.status !== 'complete') {
      const message = String(remote.message || '').slice(0, 500);
      if (row.status !== remote.status || row.message !== message) {
        await this.#save(row, { status: remote.status, message });
      }
      return;
    }
    let chat = await this.client.api('/v1/conversations', undefined, row.link);
    if (allowSwitch && chat.conversationId !== row.conversationId && !chat.busy &&
        chat.conversations?.some((entry) => entry.id === row.conversationId)) {
      chat = await this.client.api('/v1/conversations', post({ operation: 'switch', id: row.conversationId }), row.link);
    }
    const userIndex = chat.conversationId === row.conversationId
      ? chat.messages.findIndex((item) => item.role === 'user' && item.text === prompt(row))
      : -1;
    const answer = userIndex < 0 ? undefined : chat.messages[userIndex + 1];
    if (answer?.role !== 'assistant' || answer.status !== 'complete') {
      await this.#save(row, { status: 'result-pending', message: '结果在 Study Mate 的任务对话中，可手动取回。' });
      return;
    }
    const tools = (answer.tools || []).slice(0, 24).map(({ name, status, summary }) =>
      ({ name, status, summary: String(summary || '').slice(0, 300) }));
    const evidence = tools.some((tool) => tool.status === 'complete' && evidenceTools.has(tool.name));
    const answerText = String(answer.text || '');
    const result = answerText.length > 30_000 ? answerText.slice(0, 30_000) + '\n\n[其余内容在 Study Mate 的任务对话中。]' : answerText;
    await this.#save(row, {
      status: evidence && result.trim() ? 'complete' : 'unverified',
      message: evidence && result.trim() ? '' : '模型未返回可确认的课程取证记录。',
      result, tools,
    });
  }

  async #poll(row, allowSwitch = false) {
    try {
      await this.#update(row, await this.client.api(requestPath(row.id), undefined, row.link), allowSwitch);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
      if (Date.now() - Date.parse(row.createdAt) > 20_000) {
        await this.#save(row, { status: 'unknown', message: 'Study Mate 未返回任务记录。未自动重新发送。' });
      }
    }
  }

  tick() {
    if (this.#ticking) return;
    this.#ticking = true;
    void this.#queue.run(async () => {
      const row = (await this.#visible()).find((item) => item.status !== 'preparing' && pending.has(item.status));
      if (row) await this.#poll(row);
    }).catch((error) => {
      if (!['CONNECTION', 'UNPAIRED', 'STALE_VAULT'].includes(error.code)) {
        this.logger.warn('无法更新 Study Mate 视频任务', { code: error.code || 'INTERNAL' });
      }
    }).finally(() => { this.#ticking = false; });
  }

  cancel(id) {
    return this.#queue.run(async () => {
      const row = await this.#get(id);
      if (pending.has(row.status)) {
        const remote = await this.client.api(requestPath(row.id) + '/cancel', post({}), row.link);
        await this.#update(row, remote);
      }
      return this.result(id);
    });
  }

  recover(id) {
    return this.#queue.run(async () => {
      const row = await this.#get(id);
      if (['result-pending', 'unknown', 'submitting', 'accepted', 'running'].includes(row.status)) {
        await this.#poll(row, true);
      }
      return this.result(id);
    });
  }
}
