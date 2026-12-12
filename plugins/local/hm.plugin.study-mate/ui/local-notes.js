'use strict';

const imageMimes = {
  '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};
let localRoot;
const maxNoteBytes = 2 * 1024 * 1024;
const localFolder = (method, fields) => bridge.call('localFolder.' + method, fields);
const extension = (path) => /\.[^./]+$/.exec(path)?.[0].toLowerCase();
const markdown = (path) => extension(path) === '.md';

async function getLocalRoot() {
  ({ root: localRoot } = await localFolder('info'));
  return localRoot;
}

async function chooseLocalRoot() {
  const chosen = await localFolder('pick', { suggestedPath: 'D:\\StudyMateData\\vault' });
  if (!chosen) return false;
  localRoot = chosen.root;
  return true;
}

async function readLocalNote(path, isCurrent = () => true, root = localRoot) {
  if (!markdown(path)) throw new Error('请选择 Markdown 笔记。');
  const note = await localFolder('read', { root, path, limit: maxNoteBytes });
  return isCurrent() ? { ...note, path } : null;
}

async function saveLocalNote(path, content, expectedVersion, root = localRoot) {
  if (!markdown(path)) throw new Error('只能保存 Markdown 笔记。');
  try {
    return await localFolder('write', { root, path, content, expectedVersion });
  } catch (error) {
    if (/本地目录请求无效。?$|不支持的 UI 桥接方法:\s*localFolder\.write$/.test(error.message)) {
      throw Object.assign(new Error('当前 HarnessMate 的本地笔记库接口只支持读取。'),
        { code: 'LOCAL_VAULT_READ_ONLY' });
    }
    throw error;
  }
}

async function importLocalNotes(files, root) {
  const knownNames = new Set();
  for (const path of await localFolder('list', { root, extensions: ['.md'] })) {
    if (!path.includes('/') || /^导入 \d{4}-\d{2}-\d{2} [\da-f-]{36}\/[^/]+$/i.test(path)) {
      knownNames.add(filename(path).toLowerCase());
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const imported = [];
  const skipped = [];
  let batch;
  let setupError;
  try {
    for (const file of files) {
      const key = file.name.toLowerCase();
      try {
        if (!markdown(file.name) || /[/\\]/.test(file.name)) throw new Error('请选择 .md 笔记。');
        if (file.size > maxNoteBytes) throw new Error('超过 2 MiB 导入上限。');
        if (knownNames.has(key)) throw new Error('笔记库中已有同名文件。');
        const bytes = await file.arrayBuffer();
        let content;
        try {
          content = decoder.decode(bytes);
        } catch {
          throw new Error('请先将文件另存为 UTF-8 编码。');
        }

        if (!batch) {
          try {
            await saveLocalNote(file.name, content, null, root);
          } catch (error) {
            if (error.code !== 'LOCAL_VAULT_READ_ONLY') throw error;
            batch = await ask('local-import-begin', { root });
          }
        }
        const path = batch
          ? (await ask('local-import-write', { id: batch.id, name: file.name, content })).path
          : file.name;
        knownNames.add(key);
        imported.push(path);
      } catch (error) {
        if (['IMPORT_WORKSPACE_REQUIRED', 'IMPORT_WRITE_PERMISSION'].includes(error.code)) {
          setupError = error;
          break;
        }
        skipped.push(`${file.name}（${error.message}）`);
      }
    }
  } finally {
    if (batch) await ask('local-import-end', { id: batch.id }).catch(() => {});
  }
  return { imported, skipped, setupError };
}

async function findLocalNotes(query, isCurrent, scope = 'all') {
  const root = localRoot;
  const files = await localFolder('list', { root, extensions: ['.md'] });
  files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  const rows = files.map((path) => ({ path, name: filename(path).slice(0, -3) }));
  const match = query.toLocaleLowerCase();
  if (!match) return rows;
  let next = 0;
  const hits = new Array(rows.length);
  const search = async () => {
    while (next < rows.length && isCurrent()) {
      const index = next++;
      const row = rows[index];
      if (match && scope !== 'content' && row.path.toLocaleLowerCase().includes(match)) { hits[index] = row; continue; }
      if (scope === 'title' && match) continue;
      const note = await readLocalNote(row.path, isCurrent, root).catch(() => null);
      if (!note) continue;
      const position = match ? note.content.toLocaleLowerCase().indexOf(match) : -1;
      if (position < 0) continue;
      const start = Math.max(0, position - 38);
      const end = Math.min(note.content.length, position + match.length + 74);
      hits[index] = { ...row, snippet: note.content.slice(start, end).replace(/\s+/g, ' ') };
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, rows.length) }, search));
  return hits.filter(Boolean);
}

async function buildLocalNoteTree(isCurrent = () => true) {
  const files = await localFolder('list', { root: localRoot, extensions: ['.md'] });
  const root = { name: '', path: '', children: new Map() };
  for (const path of files.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))) {
    if (!isCurrent()) return [];
    const segments = path.split('/');
    let parent = root;
    segments.forEach((segment, index) => {
      const isFile = index === segments.length - 1;
      const key = isFile ? path : parent.path + (parent.path ? '/' : '') + segment;
      let child = parent.children.get(key);
      if (!child) {
        child = { name: isFile ? segment.replace(/\.md$/i, '') : segment, path: key, isFile, children: new Map() };
        parent.children.set(key, child);
      }
      parent = child;
    });
  }
  const flatten = (directory) => [...directory.children.values()].map((item) => ({
    name: item.name, path: item.path, isFile: item.isFile,
    children: item.isFile ? [] : flatten(item),
  }));
  return flatten(root);
}

async function resolveLocalLink(base, target, wiki, image = false, root = localRoot) {
  const [raw, ...fragments] = target.split('#');
  const reference = decodeURIComponent(raw).replaceAll('\\', '/');
  const anchor = decodeURIComponent(fragments.join('#'));
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(reference)) throw new Error('链接指向笔记库之外。');
  if (!reference) return { path: base, anchor };
  const requested = extension(reference) || image ? reference : reference + '.md';
  const normalize = (value) => {
    const parts = [];
    for (const part of value.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) throw new Error('链接指向笔记库之外。');
        parts.pop();
      } else parts.push(part);
    }
    return parts.join('/');
  };
  const folder = base.split('/').slice(0, -1).join('/');
  const candidates = requested.startsWith('/')
    ? [normalize(requested)] : [normalize(folder + '/' + requested)];
  if (wiki && !requested.startsWith('../')) candidates.push(normalize(requested));
  const files = await localFolder('list', { root, extensions: image ? Object.keys(imageMimes) : ['.md'] });
  for (const candidate of candidates) {
    const resolved = files.find((path) => path.toLocaleLowerCase() === candidate.toLocaleLowerCase());
    if (resolved) return { path: resolved, anchor };
  }
  if (wiki && !requested.startsWith('..')) {
    const suffix = '/' + normalize(requested).toLocaleLowerCase();
    const matches = files.filter((path) => path.toLocaleLowerCase().endsWith(suffix));
    if (matches.length === 1) return { path: matches[0], anchor };
    if (matches.length > 1) throw new Error('找到多个同名文件，请在链接里注明目录。');
  }
  throw new Error('在本地笔记库中找不到链接目标。');
}

async function readLocalImage(base, target, wiki) {
  const root = localRoot;
  const { path } = await resolveLocalLink(base, target, wiki, true, root);
  const mime = imageMimes[extension(path)];
  if (!mime) throw new Error('此图片格式不受支持。');
  const { content } = await localFolder('read', { root, path, limit: 2_500_000, binary: true });
  return { dataUrl: `data:${mime};base64,${content}` };
}
