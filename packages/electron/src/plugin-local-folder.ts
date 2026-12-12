import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';

const maxBytes = 16 * 1024 * 1024;
const maxEntries = 50_000;
const writeQueues = new Map<string, Promise<unknown>>();

function parts(relative: string): string[] {
  const segments = relative.split('/');
  if (relative.length > 4096 || segments.some((part) =>
    !part || part.startsWith('.') || /[\\<>:"|?*\u0000-\u001f]|[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('需要授权目录内的相对文件路径。');
  }
  return segments;
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function checkedPath(root: string, segments: string[]) {
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw new Error('无法通过符号链接读取文件。');
  }
  const actual = await fs.realpath(current);
  if (!inside(root, actual)) throw new Error('文件超出了授权目录。');
  return actual;
}

async function listFiles(root: string, extensions: Set<string>) {
  const files: string[] = [];
  const directories = [''];
  let visited = 0;
  while (directories.length) {
    const parent = directories.pop()!;
    const directory = await checkedPath(root, parent ? parts(parent) : []);
    const entries = await fs.opendir(directory);
    for await (const entry of entries) {
      if (++visited > maxEntries) throw new Error('目录项目过多，请选择更具体的笔记库目录。');
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const relative = parent ? parent + '/' + entry.name : entry.name;
      if (entry.isDirectory()) directories.push(relative);
      else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) files.push(relative);
    }
  }
  return files;
}

async function readFile(root: string, relative: string, limit: number, binary: boolean) {
  const target = await checkedPath(root, parts(relative));
  // Examine the type before opening so devices and pipes cannot block a plugin request.
  if (!(await fs.lstat(target)).isFile()) throw new Error('只能读取普通文件。');
  const file = await fs.open(target, 'r');
  try {
    const stat = await file.stat();
    const current = await fs.lstat(await checkedPath(root, parts(relative)));
    if (!stat.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error('文件已被移动，请刷新后重试。');
    }
    if (stat.size > limit) throw new Error('文件超出读取大小上限。');
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > stat.size) throw new Error('文件正在修改，请稍后重试。');
    const bytes = buffer.subarray(0, length);
    return {
      content: binary ? bytes.toString('base64') : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      modifiedAt: stat.mtime.toISOString(),
      version: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await file.close();
  }
}

async function writeMarkdown(root: string, relative: string, content: string, expectedVersion: unknown) {
  if (path.extname(relative).toLowerCase() !== '.md') throw new Error('只能保存 Markdown 笔记。');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > 2 * 1024 * 1024) throw new Error('笔记超过 2 MiB 保存上限。');
  if (expectedVersion !== null && (typeof expectedVersion !== 'string' || !/^[a-f\d]{64}$/i.test(expectedVersion))) {
    throw new Error('笔记版本无效，请重新读取后重试。');
  }

  const segments = parts(relative);
  const name = segments.pop();
  if (!name) throw new Error('需要指定笔记文件名。');
  const parentRelative = segments.join('/');
  const parent = parentRelative ? await checkedPath(root, segments) : root;
  const target = path.join(parent, name);
  const queueKey = path.resolve(target).toLocaleLowerCase();
  const previous = writeQueues.get(queueKey) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    const currentVersion = async () => {
      try {
        const safeTarget = await checkedPath(root, parts(relative));
        if (!(await fs.lstat(safeTarget)).isFile()) throw new Error('只能保存普通 Markdown 文件。');
        return createHash('sha256').update(await fs.readFile(safeTarget)).digest('hex');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    };

    const actualVersion = await currentVersion();
    if (actualVersion !== expectedVersion) {
      throw new Error('这篇笔记在读取后已被修改。草稿已保留，请重新读取并对照后再保存。');
    }

    const temporary = path.join(parent, `.study-mate-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, bytes, { flag: 'wx' });
      const latestVersion = await currentVersion();
      if (latestVersion !== expectedVersion) {
        throw new Error('这篇笔记在保存过程中又被修改。草稿已保留，请重新读取并对照后再保存。');
      }
      if (expectedVersion === null) {
        await fs.link(temporary, target);
        await fs.unlink(temporary);
      } else {
        for (let attempt = 0; ; attempt++) {
          try {
            await fs.rename(temporary, target);
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (!['EPERM', 'EBUSY'].includes(code ?? '') || attempt === 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
          }
        }
      }
      return { modifiedAt: (await fs.stat(target)).mtime.toISOString(), version: createHash('sha256').update(bytes).digest('hex') };
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  });
  writeQueues.set(queueKey, operation);
  try {
    return await operation;
  } finally {
    if (writeQueues.get(queueKey) === operation) writeQueues.delete(queueKey);
  }
}

async function importMarkdown(root: string, relative: string, content: string) {
  const segments = parts(relative);
  const name = segments.at(-1) || '';
  if (path.extname(name).toLowerCase() !== '.md') throw new Error('只能导入 Markdown 笔记。');
  const body = Buffer.from(content, 'utf8');
  if (body.length > 2 * 1024 * 1024) throw new Error('Markdown 超过 2 MiB 导入上限。');
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  const parent = segments.length > 1 ? await checkedPath(root, segments.slice(0, -1)) : root;
  const temporary = path.join(parent, `.study-mate-${randomUUID()}.tmp`);
  const target = path.join(parent, name);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.writeFile(temporary, body, { flag: 'wx' });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!['EPERM', 'EBUSY'].includes(code ?? '') || attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    try {
      await fs.link(temporary, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('笔记库中已存在同名文件。');
      throw error;
    }
    return { path: relative, bytes: body.length };
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

export function registerPluginLocalFolder(trustedOwner: (event: IpcMainInvokeEvent) => boolean): void {
  const picking = new Set<string>();
  const validateOwner = (event: IpcMainInvokeEvent, owner: unknown) => {
    if (!trustedOwner(event) || typeof owner !== 'string' || !/^[\w.:-]{1,200}$/.test(owner)) {
      throw new Error('未授权的本地目录请求。');
    }
  };
  const getSavedRoot = async (owner: string) => {
    const config = path.join(app.getPath('userData'), 'plugin-local-folders');
    const file = path.join(config, createHash('sha256').update(owner).digest('hex') + '.json');
    const saved = await fs.readFile(file, 'utf8').then((text) => JSON.parse(text) as string).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return { config, file, saved };
  };
  ipcMain.handle('plugin-local-folder:call', async (event, owner: unknown, method: unknown, data?: Record<string, unknown>) => {
    validateOwner(event, owner);
    const ownerId = owner as string;
    const { config, file, saved } = await getSavedRoot(ownerId);
    if (method === 'info') return { root: saved };
    if (method === 'pick') {
      if (picking.has(ownerId)) return null;
      picking.add(ownerId);
      try {
        const title = `允许 ${ownerId} 读取所选目录`;
        const hint = typeof data?.suggestedPath === 'string' && path.isAbsolute(data.suggestedPath)
          ? data.suggestedPath : undefined;
        const options: Electron.OpenDialogOptions = { title, defaultPath: saved || hint, properties: ['openDirectory', 'dontAddToRecent'] };
        const win = BrowserWindow.fromWebContents(event.sender);
        const selection = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
        if (selection.canceled || !selection.filePaths[0]) return null;
        const root = await fs.realpath(selection.filePaths[0]);
        if (root === path.parse(root).root) throw new Error('请选择笔记库文件夹。');
        await fs.mkdir(config, { recursive: true });
        const staged = file + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(staged, JSON.stringify(root), { flag: 'wx' });
          await fs.rename(staged, file);
        } finally {
          await fs.unlink(staged).catch(() => {});
        }
        return { root };
      } finally {
        picking.delete(ownerId);
      }
    }
    if (!saved || data?.root !== saved) throw new Error('请先选择本地目录，或重新打开已切换的目录。');
    const root = await fs.realpath(saved);
    if (path.relative(saved, root)) throw new Error('目录位置已改变，请重新选择。');
    if (method === 'list' && Array.isArray(data.extensions) && data.extensions.length <= 25
      && data.extensions.every((ext) => typeof ext === 'string' && /^\.[a-z0-9]{1,12}$/.test(ext))) {
      return listFiles(root, new Set(data.extensions));
    }
    if (method === 'read' && typeof data.path === 'string' && typeof data.limit === 'number'
      && Number.isSafeInteger(data.limit) && data.limit > 0 && data.limit <= maxBytes) {
      return readFile(root, data.path, data.limit, data.binary === true);
    }
    if (method === 'import' && typeof data.path === 'string' && typeof data.content === 'string'
      && Buffer.byteLength(data.content, 'utf8') <= 2 * 1024 * 1024) {
      return importMarkdown(root, data.path, data.content);
    }
    if (method === 'import' && typeof data.name === 'string' && data.name.toLowerCase().endsWith('.md')
      && typeof data.base64 === 'string' && data.base64.length <= Math.ceil(2 * 1024 * 1024 * 4 / 3) + 8) {
      return importMarkdown(root, data.name, data.base64);
    }
    if (method === 'write' && typeof data.path === 'string' && typeof data.content === 'string'
      && Buffer.byteLength(data.content, 'utf8') <= 2 * 1024 * 1024
      && (data.expectedVersion === null || (typeof data.expectedVersion === 'string' && /^[a-f\d]{64}$/i.test(data.expectedVersion)))) {
      return writeMarkdown(root, data.path, data.content, data.expectedVersion);
    }
    throw new Error('本地目录请求无效。');
  });

}
