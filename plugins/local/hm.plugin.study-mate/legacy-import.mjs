import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { StudyError } from './study-client.mjs';

const noteBytes = 2 * 1024 * 1024;
const rpcContentLimit = 4 * 1024 * 1024 - 8192;
const batchLifetime = 15 * 60 * 1000;

export function createLegacyImporter(ctx) {
  const batches = new Map();

  return {
    async begin({ root }) {
      if (typeof root !== 'string' || root.length > 4096 || !isAbsolute(root) || root.includes('\0')) {
        throw new StudyError('INVALID_INPUT', '请选择本地笔记库。');
      }
      const lookup = await ctx.services.call('session.data.v1', 'getWorkspaceByPath', [{ rootPath: root }], {
        allowSingleCandidate: true,
      });
      if (!lookup?.ok) throw new StudyError('WORKSPACE_UNAVAILABLE', '无法查询笔记库对应的 HarnessMate 工作区。');
      const workspace = lookup.value.workspace;
      if (!workspace || workspace.rootPath !== root) {
        throw new StudyError('IMPORT_WORKSPACE_REQUIRED', '请先将所选笔记库添加为 HarnessMate 工作区。');
      }

      const now = Date.now();
      for (const [id, batch] of batches) {
        if (batch.expiresAt <= now) batches.delete(id);
      }
      if (batches.size >= 16) throw new StudyError('IMPORT_BUSY', '正在导入的批次过多，请稍后重试。');
      const id = randomUUID();
      // The legacy workspace API overwrites existing paths. Keep each batch in a fresh folder.
      const folder = `导入 ${new Date(now).toISOString().slice(0, 10)} ${randomUUID()}`;
      batches.set(id, { workspace, folder, names: new Set(), expiresAt: now + batchLifetime });
      return { id };
    },

    async write({ id, name, content }) {
      const batch = batches.get(id);
      if (!batch || batch.expiresAt <= Date.now()) {
        throw new StudyError('IMPORT_EXPIRED', '导入批次已过期，请重新选择文件。');
      }
      if (typeof name !== 'string' || !/\.md$/i.test(name) || name.startsWith('.') ||
          /[/\\<>:"|?*\u0000-\u001f]/.test(name) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\./i.test(name)) {
        throw new StudyError('INVALID_INPUT', '请选择文件名有效的 .md 笔记。');
      }
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > noteBytes) {
        throw new StudyError('INVALID_INPUT', '超过 2 MiB 导入上限。');
      }
      if (JSON.stringify(content).length > rpcContentLimit) {
        throw new StudyError('INVALID_INPUT', '文件中的控制字符过多，超出 0.6.1 的传输上限。');
      }

      const key = name.toLowerCase();
      if (batch.names.has(key)) throw new StudyError('IMPORT_DUPLICATE', '本批次已有同名文件。');
      batch.names.add(key);
      batch.expiresAt = Date.now() + batchLifetime;
      const path = `${batch.folder}/${name}`;
      try {
        await ctx.fs.write(batch.workspace.id, path, content);
      } catch (error) {
        if (error.code === 'E_PERMISSION_DENIED' && error.message.includes('fs:workspace:write')) {
          throw new StudyError('IMPORT_WRITE_PERMISSION',
            `请在插件中心的「工作区授权」中，为「${batch.workspace.name}」勾选 fs:workspace:write。授权后重新导入。`);
        }
        throw error;
      }
      return { path };
    },

    end({ id }) {
      batches.delete(id);
    },
  };
}
