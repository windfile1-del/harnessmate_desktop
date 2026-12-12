'use strict';

let selected;
let queryVersion = 0;
let noteVersion = 0;
let next = null;
let working = false;
let matchingNotes = [];

function pickerStatus(message) { $('picker-status').textContent = message; }
const fail = (error) => pickerStatus(error.message);
const size = () => bridge.resize(Math.max(48, Math.ceil(document.body.getBoundingClientRect().height + 2)));

function updateActions() {
  const enabled = !working && !!selected?.content && !!bridge.session;
  $('append').disabled = !enabled;
  $('attach').disabled = !enabled;
}

async function loadMatches(append = false) {
  if (append && next === null) return;
  const version = ++queryVersion;
  const isCurrent = () => version === queryVersion;
  const root = await getLocalRoot();
  if (!isCurrent()) return;
  $('search').hidden = !root;
  $('matches').hidden = !root;
  $('choose-vault').hidden = !!root;
  $('picker').querySelector('label').hidden = !root;
  const offset = append ? next : 0;
  if (!append) {
    selected = undefined;
    noteVersion++;
    $('excerpt').value = '';
    $('excerpt').hidden = true;
    const placeholder = element('option', '选择一篇笔记');
    placeholder.value = '';
    $('matches').replaceChildren(placeholder);
    updateActions();
    next = null;
    $('more').hidden = true;
    if (!root) {
      pickerStatus('请选择电脑上的笔记库文件夹。');
      return;
    }
    pickerStatus('正在检索…');
    const query = $('query').value.trim();
    const rows = searchScope === 'title' && query
      ? (await bridge.call('localFolder.list', { root, extensions: ['.md'] }))
        .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
        .filter((path) => path.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        .map((path) => ({ path, name: filename(path).slice(0, -3) }))
      : await findLocalNotes(query, isCurrent, searchScope);
    if (!isCurrent()) return;
    matchingNotes = rows;
  }
  for (const note of matchingNotes.slice(offset, offset + 150)) {
    const option = element('option', note.path);
    option.value = note.path;
    $('matches').append(option);
  }
  next = offset + 150 < matchingNotes.length ? offset + 150 : null;
  $('more').hidden = next === null;
  pickerStatus(matchingNotes.length ? '' : '没有找到笔记。');
  size();
}

let searchScope = 'all';
for (const button of document.querySelectorAll('[data-search-scope]')) {
  button.addEventListener('click', () => {
    searchScope = button.dataset.searchScope;
    for (const scopeButton of document.querySelectorAll('[data-search-scope]')) {
      scopeButton.setAttribute('aria-pressed', String(scopeButton === button));
    }
    void loadMatches().catch(fail);
  });
}

async function showNote(path) {
  selected = undefined;
  const version = ++noteVersion;
  $('excerpt').hidden = true;
  $('excerpt').value = '';
  updateActions();
  if (!path) return;
  pickerStatus('正在读取笔记…');
  const isCurrent = () => version === noteVersion && !$('picker').hidden;
  const note = await readLocalNote(path, isCurrent);
  if (!note) return;
  selected = note;
  $('excerpt').value = note.content;
  $('excerpt').hidden = false;
  pickerStatus(note.content ? '可在原文中选中文字。' : '这篇笔记为空。');
  updateActions();
  size();
}

async function add(kind) {
  const session = bridge.session;
  const note = selected;
  if (working || !session || !note) return;
  working = true;
  updateActions();
  try {
    const request = { sessionId: session.id };
    const options = { sourceId: bridge.instanceId, ...request };
    if (kind === 'attach') {
      const { attachment } = unwrapService(await bridge.services.call('session.attachments.v1', 'save', [{
        ...request, workspaceId: session.workspaceId, name: filename(note.path),
        mimeType: 'text/markdown', base64: base64(note.content),
      }], { sessionId: session.id, workspaceId: session.workspaceId }));
      const saved = unwrapService(await bridge.services.call('chat.view.v1', 'editViewState', [{
        ...options, operation: { type: 'addAttachment', attachment },
      }], { sessionId: session.id, workspaceId: session.workspaceId }));
      if (!saved?.state) throw new Error('无法把 Markdown 附件加入当前会话。');
      pickerStatus('已把整篇 Markdown 加到会话附件，等待发送。');
    } else {
      const field = $('excerpt');
      const excerpt = field.selectionEnd > field.selectionStart
        ? field.value.slice(field.selectionStart, field.selectionEnd) : note.content;
      const { state } = unwrapService(await bridge.services.call('chat.view.v1', 'readViewState', [request], {
        sessionId: session.id, workspaceId: session.workspaceId,
      }));
      const text = [state.text, `【Study Mate 笔记 · ${note.path}】\n${excerpt}`].filter(Boolean).join('\n\n');
      if (text.length > 12_000) throw new Error('内容超过草稿插入上限。请缩小选区，或点击「添加整篇附件」。');
      unwrapService(await bridge.services.call('chat.view.v1', 'editViewState', [{
        ...options, operation: { type: 'setText', text },
      }], { sessionId: session.id, workspaceId: session.workspaceId }));
      pickerStatus('已插入草稿，等待发送。');
    }
  } finally {
    working = false;
    updateActions();
    size();
  }
}

function unwrapService(response) {
  const result = response?.value;
  if (result?.ok === false) throw new Error(result.error?.message || '会话服务请求失败。');
  return result?.value ?? result;
}

$('toggle').addEventListener('click', () => {
  const opened = $('picker').hidden;
  $('picker').hidden = !opened;
  $('toggle').setAttribute('aria-expanded', String(opened));
  if (opened) void loadMatches().catch(fail);
  else { noteVersion++; queryVersion++; selected = undefined; }
  size();
});
bindForm('search', 'search-notes', () => {
  void loadMatches().catch(fail);
});
$('matches').addEventListener('change', () => void showNote($('matches').value).catch(fail));
$('more').addEventListener('click', () => void loadMatches(true).catch(fail));
$('choose-vault').addEventListener('click', () => {
  void chooseLocalRoot().then((chosen) => { if (chosen) return loadMatches(); }).catch(fail);
});
$('append').addEventListener('click', () => void add('append').catch(fail));
$('attach').addEventListener('click', () => void add('attach').catch(fail));
$('open-page').addEventListener('click', () => {
  void openStudyWorkspace('notes', selected ? { studyMateOpenNote: selected.path } : {}).catch(fail);
});
bridge.onContext(updateActions);
new ResizeObserver(size).observe(document.body);
