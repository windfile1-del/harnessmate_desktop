'use strict';

let connection;
let activeTab = 'notes';
let entryId;
let entryMode = 'auto';
let entryOpenNote;
let modeVersion = 0;
let currentNote;
let noteVersion = 0;
let openNoteRequest = 0;
let searchVersion = 0;
let cursor = null;
let closeImages;
let noteSessions = new Map();
let openNotePaths = [];
let navigationHistory = [];
let navigationCursor = -1;
let saveTimer;
let stateTimer;
let noteScrollTimer;
let noteOutline = [];
let pairingTimer;
let refreshingJobs = false;
let currentJob;
let resultText = '';
let videos = [];
let matchingNotes = [];
let searchScope = 'all';
let expandedFolders = new Set();
let statusRequest;
let currentChatSession;
let chatRefreshTimer;
let chatRefreshPromise;
let chatSending = false;
let chatItems = [];
let chatLastSeq = 0;
let chatUpdateTimer;
let chatEvents;
const maxOpenNotes = 10;

for (const button of document.querySelectorAll('[data-search-scope]')) {
  button.addEventListener('click', () => {
    searchScope = button.dataset.searchScope;
    for (const scopeButton of document.querySelectorAll('[data-search-scope]')) {
      scopeButton.setAttribute('aria-pressed', String(scopeButton === button));
    }
    void searchNotes().catch(fail);
  });
}

function notice(text, kind = 'info') {
  $('notice').textContent = text;
  $('notice').dataset.kind = kind;
  $('notice').hidden = !text;
}

const fail = (error) => notice(error.message, 'error');
const copy = (text) => bridge.call('clipboard.writeText', { text });
const when = (key, task) => $(key).addEventListener('click', () => void task().catch(fail));

function updateConnection(state) {
  connection = state;
  updateModeVisibility();
  $('check-pair').hidden = !state.pending;
  clearTimeout(pairingTimer);
  if (state.pending) pairingTimer = setTimeout(() => void checkPair().catch(fail), 2200);
}

function updateModeVisibility() {
  const videoMode = activeTab === 'video';
  const paired = !!connection?.paired;
  $('connection').hidden = !videoMode;
  $('connection').textContent = paired ? `已配对 · ${connection.address}` : connection?.pending ? '等待确认' : '未配对';
  $('pairing').hidden = paired;
  $('video-content').hidden = !paired;
  $('change-address').hidden = $('disconnect').hidden = !videoMode || !paired;
  if (!videoMode) {
    $('address-form').hidden = true;
    $('change-address').setAttribute('aria-expanded', 'false');
  }
}

function readConnection() {
  statusRequest ??= ask('status').then(updateConnection).finally(() => { statusRequest = undefined; });
  return statusRequest;
}

async function checkPair() {
  const state = await ask('pair-status');
  updateConnection(state);
  if (state.paired && activeTab === 'video') {
    endScan();
    await showTab('video');
    notice('已连接，可以分析课程视频。');
  }
}

async function submitPairCode(code) {
  if ($('pair').disabled || connection?.paired) return;
  if (!code.trim()) throw new Error('请扫描二维码或输入完整配对信息。');
  endScan();
  $('pair').disabled = true;
  try {
    updateConnection(await ask('pair', { code }));
    $('pair-code').value = '';
    notice('请在 Study Mate 的「等待确认」中批准 HarnessMate 插件。');
  } finally {
    $('pair').disabled = false;
  }
}

when('pair', () => submitPairCode($('pair-code').value));
when('check-pair', checkPair);
$('change-address').addEventListener('click', () => {
  const open = $('address-form').hidden;
  $('address-form').hidden = !open;
  $('change-address').setAttribute('aria-expanded', String(open));
  if (open) { $('new-address').value = connection?.address || ''; $('new-address').focus(); }
});
bindForm('address-form', 'reconnect', () => {
  void (async () => {
    updateConnection(await ask('reconnect', { address: $('new-address').value }));
    $('address-form').hidden = true;
    $('change-address').setAttribute('aria-expanded', 'false');
    await showTab(activeTab);
    notice('已更新连接地址。');
  })().catch(fail);
});
when('disconnect', async () => {
  updateConnection(await ask('disconnect'));
  modeVersion++;
  $('jobs').replaceChildren();
  $('video').replaceChildren();
  $('result').replaceChildren();
  $('tools').replaceChildren();
  $('result-panel').hidden = true;
  $('address-form').hidden = true;
  $('change-address').setAttribute('aria-expanded', 'false');
  currentJob = undefined;
  resultText = '';
  notice('已清除本插件保存的连接。可在 Study Mate 的设备列表撤销旧授权。');
});

function updateEntry(_session, props) {
  const id = props.studyMateEntryId ?? null;
  if (id === entryId) return;
  entryId = id;
  entryMode = props.studyMateMode === 'notes' ? 'notes' : 'auto';
  entryOpenNote = typeof props.studyMateOpenNote === 'string' ? props.studyMateOpenNote : undefined;
  void enterMode().catch(fail);
}

async function enterMode() {
  const version = ++modeVersion;
  if (entryMode === 'notes') {
    await showTab('notes');
    if (entryOpenNote) await openNote(entryOpenNote);
    return;
  }
  const initialNotes = !connection && activeTab === 'notes' ? loadLocalVault().catch(fail) : undefined;
  if (!connection) await readConnection().catch(() => {});
  if (version !== modeVersion) return;
  if (connection?.paired) {
    const mode = await ask('workspace-mode').catch(() => ({ tab: 'notes' }));
    if (version === modeVersion) {
      await showTab(mode.tab, mode.sourceId);
      if (entryOpenNote && mode.tab === 'notes') await openNote(entryOpenNote);
      return;
    }
  } else if (initialNotes) await initialNotes;
  else await showTab('notes');
}

async function showTab(tab, sourceId) {
  if (tab !== activeTab) notice('');
  activeTab = tab;
  if (tab !== 'video') endScan();
  updateModeVisibility();
  for (const name of ['notes', 'video']) {
    $(name + '-panel').hidden = name !== tab;
    $('show-' + name).setAttribute('aria-pressed', String(name === tab));
  }
  if (tab === 'notes') await loadLocalVault();
  else {
    if (!connection) await readConnection();
    if (connection?.paired && activeTab === 'video') await Promise.all([loadVideos(sourceId), loadJobs()]);
  }
}

for (const tab of ['notes', 'video']) {
  when('show-' + tab, () => {
    modeVersion++;
    return showTab(tab);
  });
}
$('choose-vault-empty').addEventListener('click', () => {
  void chooseLocalRoot().then((chosen) => { if (chosen) return loadLocalVault(); }).catch(fail);
});

function updateNoteTabs() {
  const tabs = $('note-tabs');
  tabs.replaceChildren();
  for (const path of openNotePaths) {
    const session = noteSessions.get(path);
    if (!session) continue;
    const button = action('', () => {
      if (currentNote) {
        currentNote.scrollTop = $('source').hidden ? $('preview').scrollTop : $('source').scrollTop;
      }
      void openNote(path, '', false).catch(fail);
    }, 'note-tab');
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(path === currentNote?.path));
    button.title = path;
    button.append(element('span', filename(path).replace(/\.md$/i, '')));
    if (session.content !== session.savedContent) button.append(element('i', '●', 'dirty-dot'));
    const close = action('×', (event) => {
      event?.stopPropagation?.();
      void closeNote(path).catch(fail);
    }, 'tab-close');
    close.setAttribute('aria-label', `关闭笔记 ${filename(path)}`);
    button.append(close);
    tabs.append(button);
  }
}

async function closeNote(path) {
  const session = noteSessions.get(path);
  if (!session) return;
  if (session.content !== session.savedContent) {
    const saved = await saveNote(session);
    if (!saved) return;
  }
  openNotePaths = openNotePaths.filter((item) => item !== path);
  noteSessions.delete(path);
  if (currentNote?.path === path) {
    const next = openNotePaths.at(-1);
    if (next) await openNote(next, '', false);
    else {
      clearReader();
      currentNote = undefined;
      updateNoteTabs();
      scheduleDeskState();
    }
  } else updateNoteTabs();
}

function updateHistoryButtons() {
  $('history-back').disabled = navigationCursor <= 0;
  $('history-forward').disabled = navigationCursor < 0 || navigationCursor >= navigationHistory.length - 1;
}

$('history-back').addEventListener('click', () => void moveHistory(-1));
$('history-forward').addEventListener('click', () => void moveHistory(1));
async function moveHistory(delta) {
  const next = navigationCursor + delta;
  const item = navigationHistory[next];
  if (!item) return;
  navigationCursor = next;
  await openNote(item.path, item.anchor, false);
  updateHistoryButtons();
}

function updateSaveState(message) {
  if (!currentNote) return;
  const dirty = currentNote.content !== currentNote.savedContent;
  $('save-state').textContent = message || (dirty ? '有未保存的修改' : '已保存到本地');
  $('save-state').dataset.dirty = String(dirty);
  $('save-note').disabled = !dirty;
}

async function saveNote(session = currentNote) {
  if (!session || session.content === session.savedContent || session.saving) return true;
  const snapshot = session.content;
  const version = session.version ?? null;
  session.saving = true;
  if (session === currentNote) updateSaveState('正在保存…');
  try {
    const saved = await saveLocalNote(session.path, snapshot, version);
    session.savedContent = snapshot;
    session.version = saved.version;
    session.modifiedAt = saved.modifiedAt;
    session.saving = false;
    if (session === currentNote) updateSaveState(session.content === snapshot ? '已保存到本地' : '有新的修改');
    updateNoteTabs();
    scheduleDeskState();
    if (session.content !== snapshot) scheduleSave();
    return true;
  } catch (error) {
    session.saving = false;
    if (session === currentNote) updateSaveState(error.message);
    notice(error.message, 'error');
    return false;
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNote().catch(fail), 900);
}

function buildOutline(text) {
  noteOutline = noteHeadings(text);
  const dock = $('outline-dock');
  dock.replaceChildren();
  dock.hidden = !noteOutline.length;
  if (!noteOutline.length) return;
  dock.append(element('span', '本篇大纲', 'outline-label'));
  for (const heading of noteOutline) {
    const button = action(heading.title, () => scrollToHeading(heading.title), 'outline-link');
    button.style.setProperty('--heading-depth', heading.level);
    dock.append(button);
  }
}

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => setNoteView(button.dataset.view));
}

$('source').addEventListener('input', () => {
  if (!currentNote) return;
  currentNote.content = $('source').value;
  currentNote.version = currentNote.version;
  noteSessions.set(currentNote.path, currentNote);
  const version = ++noteVersion;
  closeImages?.();
  closeImages = renderMarkdown($('preview'), currentNote.content, currentNote.path, openLink, () => version === noteVersion);
  buildOutline(currentNote.content);
  updateSaveState();
  updateNoteTabs();
  scheduleSave();
  scheduleDeskState();
  scheduleChatContextLabel();
});
$('save-note').addEventListener('click', () => void saveNote().catch(fail));
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && currentNote && !$('notes-panel').hidden) {
    event.preventDefault();
    clearTimeout(saveTimer);
    void saveNote().catch(fail);
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && !$('notes-panel').hidden) {
    event.preventDefault();
    $('query').focus();
    $('query').select();
  } else if ((event.ctrlKey || event.metaKey) && event.key === 'Tab' && currentNote && !$('notes-panel').hidden) {
    event.preventDefault();
    const direction = event.shiftKey ? -1 : 1;
    const currentIndex = openNotePaths.indexOf(currentNote.path);
    const nextIndex = (currentIndex + direction + openNotePaths.length) % openNotePaths.length;
    const nextPath = openNotePaths[nextIndex];
    if (nextPath) void openNote(nextPath, '', false).catch(fail);
  } else if (event.altKey && event.key === 'ArrowLeft' && currentNote && !event.isComposing) {
    event.preventDefault();
    void moveHistory(-1);
  } else if (event.altKey && event.key === 'ArrowRight' && currentNote && !event.isComposing) {
    event.preventDefault();
    void moveHistory(1);
  }
});
$('reader-scroll').addEventListener('scroll', () => {
  if (!currentNote) return;
  currentNote.scrollTop = currentNote.view === 'source' ? $('source').scrollTop : $('reader-scroll').scrollTop;
  clearTimeout(noteScrollTimer);
  noteScrollTimer = setTimeout(scheduleDeskState, 400);
});
$('source').addEventListener('scroll', () => {
  if (!currentNote || currentNote.view !== 'source') return;
  currentNote.scrollTop = $('source').scrollTop;
  clearTimeout(noteScrollTimer);
  noteScrollTimer = setTimeout(scheduleDeskState, 400);
});

function deskStateKey(root) { return `study-mate:desk:v1:${root}`; }
function scheduleDeskState() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    if (!localRoot) return;
    const sessions = openNotePaths.map((path) => {
      const session = noteSessions.get(path);
      return session ? { path, content: session.content, savedContent: session.savedContent, version: session.version ?? null,
        modifiedAt: session.modifiedAt, view: session.view, scrollTop: session.scrollTop || 0 } : null;
    }).filter(Boolean);
    const activePath = currentNote?.path;
    void ask('desk-set', { key: deskStateKey(localRoot), value: JSON.stringify({ sessions, activePath,
      history: navigationHistory.slice(-80), cursor: navigationCursor }) }).catch(() => {});
  }, 300);
}

async function restoreDeskState(root) {
  try {
    const response = await ask('desk-get', { key: deskStateKey(root) });
    const saved = typeof response.value === 'string' ? JSON.parse(response.value) : response.value;
    if (!saved || typeof saved !== 'object') return;
    for (const session of (Array.isArray(saved.sessions) ? saved.sessions : []).slice(-maxOpenNotes)) {
      if (typeof session.path !== 'string' || typeof session.content !== 'string' || !session.path.toLowerCase().endsWith('.md')) continue;
      const restored = { path: session.path, content: session.content,
        savedContent: typeof session.savedContent === 'string' ? session.savedContent : session.content,
        modifiedAt: session.modifiedAt, version: session.version, view: ['preview','live','source'].includes(session.view) ? session.view : 'preview',
        scrollTop: Number.isFinite(session.scrollTop) ? session.scrollTop : 0 };
      noteSessions.set(restored.path, restored);
      openNotePaths.push(restored.path);
    }
    navigationHistory = Array.isArray(saved.history) ? saved.history.filter((entry) => typeof entry?.path === 'string').slice(-80) : [];
    navigationCursor = Math.min(navigationHistory.length - 1, Math.max(-1, Number.isInteger(saved.cursor) ? saved.cursor : -1));
    if (typeof saved.activePath === 'string' && noteSessions.has(saved.activePath)) await openNote(saved.activePath, '', false);
  } catch { /* Keep a fresh workbench if older storage cannot be decoded. */ }
}

async function setChatSession(session) {
  if (currentChatSession?.id === session?.id) return;
  if (chatEvents) { void chatEvents(); chatEvents = undefined; }
  clearInterval(chatRefreshTimer);
  currentChatSession = session || null;
  chatItems = [];
  chatLastSeq = 0;
  $('chat-messages').replaceChildren();
  if (!session) {
    $('chat-title').textContent = '会话问答';
    $('chat-session').textContent = '打开 HarnessMate 会话后，即可边读笔记边提问。';
    $('ask-state').textContent = '';
    $('ask-submit').disabled = true;
    scheduleChatContextLabel();
    return;
  }
  $('chat-title').textContent = '会话问答';
  $('chat-session').textContent = session.title || session.id;
  $('ask-submit').disabled = false;
  await refreshChat();
  const provider = await bridge.resolveService({ contract: 'session.data.v1', sessionId: session.id,
    workspaceId: session.workspaceId }).catch(() => null);
  if (provider?.status === 'ready' && provider.instanceId) {
    chatEvents = await bridge.services.subscribe({ contract: 'session.data.v1', instanceId: provider.instanceId,
      filter: { sessionId: session.id } }, (batch) => {
      if (batch?.reset || batch?.events?.length) scheduleChatRefresh();
    }).catch(() => undefined);
  }
  chatRefreshTimer = setInterval(() => void refreshChat().catch((error) => {
    $('ask-state').textContent = error.message;
  }), 3500);
  scheduleChatContextLabel();
}

function scheduleChatRefresh() {
  clearTimeout(chatUpdateTimer);
  chatUpdateTimer = setTimeout(() => void refreshChat().catch((error) => {
    $('ask-state').textContent = error.message;
  }), 200);
}

async function refreshChat() {
  if (!currentChatSession) return;
  if (chatRefreshPromise) return chatRefreshPromise;
  const session = currentChatSession;
  chatRefreshPromise = (async () => {
    const response = await studyChat('list', { sessionId: session.id, afterSeq: Math.max(0, chatLastSeq - 5) }, session);
    if (session !== currentChatSession) return;
    const items = (response.items || []).filter((item) =>
      ['user_message', 'assistant_text'].includes(item.blockType) && item.textBody);
    if (chatLastSeq === 0) chatItems = items;
    else {
      const merged = new Map(chatItems.map((item) => [item.itemId, item]));
      for (const item of items) merged.set(item.itemId, item);
      chatItems = [...merged.values()].sort((left, right) => left.seq - right.seq || left.createdAt - right.createdAt).slice(-100);
    }
    chatLastSeq = Math.max(chatLastSeq, Number(response.nextSeq) || 0,
      ...(response.items || []).map((item) => Number(item.seq) || 0));
    renderChatItems();
  })().finally(() => { chatRefreshPromise = undefined; });
  return chatRefreshPromise;
}

function renderChatItems() {
  const list = $('chat-messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.replaceChildren();
  if (!currentChatSession) {
    list.append(element('li', '选择会话后，问题和回答会保留在 HarnessMate 对话中。', 'chat-empty'));
    return;
  }
  if (!chatItems.length) list.append(element('li', '还没有对话。可以从当前笔记开始提问。', 'chat-empty'));
  for (const item of chatItems.slice(-100)) {
    const message = element('li', undefined, `chat-message ${item.blockType === 'user_message' ? 'user' : 'assistant'}`);
    const label = element('span', item.blockType === 'user_message' ? '你' : 'AI', 'chat-role');
    const noteContext = item.blockType === 'user_message'
      ? /\n\n【Study Mate (?:当前)?笔记 · ([^】]+)】\n\n([\s\S]*)$/.exec(item.textBody)
      : null;
    const body = element('div', undefined, 'markdown chat-body');
    renderMarkdown(body, noteContext ? item.textBody.slice(0, noteContext.index).trim() : item.textBody, null, () => {}, () => true);
    message.append(label, body);
    if (noteContext) {
      const details = document.createElement('details');
      details.className = 'chat-note-context';
      details.append(element('summary', `已附加笔记 · ${noteContext[1]}`));
      const context = element('div', undefined, 'markdown chat-body chat-note-body');
      renderMarkdown(context, noteContext[2], null, () => {}, () => true);
      details.append(context);
      message.append(details);
    }
    list.append(message);
  }
  if (nearBottom) list.scrollTop = list.scrollHeight;
  scheduleChatContextLabel();
}

function scheduleChatContextLabel() {
  const include = $('include-note');
  if (!include || !currentNote) {
    if ($('ask-context-label')) $('ask-context-label').textContent = currentNote ? '当前笔记' : '';
    return;
  }
  $('ask-context-label').textContent = include.checked ? filename(currentNote.path) : '不附加笔记内容';
}

function selectedNoteText() {
  const field = $('source');
  if (!field.hidden && field.selectionEnd > field.selectionStart) {
    return field.value.slice(field.selectionStart, field.selectionEnd);
  }
  const selection = window.getSelection()?.toString().trim();
  return selection || '';
}

$('quote-selection').addEventListener('click', () => {
  const excerpt = selectedNoteText();
  if (!excerpt) {
    notice('先在笔记里选中要引用的文字。');
    return;
  }
  const question = $('ask-question');
  const quote = `> ${excerpt.replace(/\n/g, '\n> ')}\n\n`;
  question.value = question.value ? `${question.value}\n\n${quote}` : quote;
  question.focus();
});

function messageWithNote(question) {
  if (!currentNote || !$('include-note').checked) return question;
  const content = currentNote.content;
  if (content.length > 60_000) return question;
  return `${question}\n\n【Study Mate 当前笔记 · ${currentNote.path}】\n\n${content}`;
}

$('include-note').addEventListener('change', scheduleChatContextLabel);
$('refresh-chat').addEventListener('click', () => void refreshChat().catch(fail));
$('ask-submit').addEventListener('click', () => void sendChatQuestion().catch(fail));
$('ask-question').addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    void sendChatQuestion().catch(fail);
  }
});
async function sendChatQuestion() {
  const session = currentChatSession;
  const question = $('ask-question').value.trim();
  if (!session) throw new Error('请先打开一个 HarnessMate 会话。');
  if (!question || chatSending) return;
  chatSending = true;
  $('ask-submit').disabled = true;
  $('ask-state').textContent = '正在发送…';
  try {
    const text = messageWithNote(question);
    let message = text;
    let attachments;
    if ($('include-note').checked && currentNote && currentNote.content.length > 60_000) {
      const saved = await bridge.services.call('session.attachments.v1', 'save', [{
        sessionId: session.id, workspaceId: session.workspaceId, name: filename(currentNote.path),
        mimeType: 'text/markdown', base64: encodeBase64(currentNote.content),
      }], { sessionId: session.id, workspaceId: session.workspaceId });
      if (!saved?.value?.ok) throw new Error(saved?.value?.error?.message || '无法附加当前笔记。');
      attachments = [saved.value.value.attachment];
      message = question;
    }
    const receipt = await studyChat('send', { sessionId: session.id, workspaceId: session.workspaceId,
      harnessId: session.harnessId, text: message, ...(attachments ? { attachments } : {}), requestId: crypto.randomUUID() }, session);
    $('ask-question').value = '';
    $('ask-state').textContent = receipt?.status === 'running' ? '问题已发送，回答生成中…' : '问题已发送。';
    await refreshChat();
    $('ask-question').focus();
  } catch (error) {
    $('ask-state').textContent = error.message;
    throw error;
  } finally {
    chatSending = false;
    $('ask-submit').disabled = !currentChatSession;
  }
}

bridge.onContext((_session, props) => {
  void setChatSession(bridge.session).catch((error) => { $('ask-state').textContent = error.message; });
  if (props.studyMateMode !== 'notes' && typeof props.studyMateSourceId === 'string' && props.studyMateSourceId) {
    void showTab('video', props.studyMateSourceId).catch(fail);
  }
});

when('copy-note', async () => {
  if (!currentNote) return;
  const field = $('source');
  const selection = !field.hidden && field.selectionEnd > field.selectionStart
    ? field.value.slice(field.selectionStart, field.selectionEnd) : '';
  await copy(selection || currentNote.content);
  notice(selection ? '已复制选中文字。' : '已复制整篇 Markdown。');
});
when('download-note', async () => {
  if (!currentNote) return;
  await bridge.call('files.download', { filename: filename(currentNote.path), text: currentNote.content, mime: 'text/markdown' });
});
bindForm('search', 'search-notes', () => {
  void searchNotes().catch(fail);
});
when('more', () => searchNotes(true));
when('choose-vault', async () => {
  if (await chooseLocalRoot()) await loadLocalVault();
});
when('add-import-workspace', async () => {
  const button = $('add-import-workspace');
  button.disabled = true;
  try {
    const root = await getLocalRoot();
    if (!root || root !== displayedRoot) throw new Error('笔记库已切换，请重新导入。');
    const { workspace } = await bridge.call('transport.request', {
      path: '/api/v1/workspaces', method: 'POST',
      body: JSON.stringify({ rootPath: root, name: `Study Mate · ${filename(root)}` }),
    });
    button.hidden = true;
    await bridge.refreshWorkspaces().catch(() => {});
    notice(`已添加「${workspace.name}」。在插件中心的「工作区授权」中，为该工作区勾选 fs:workspace:write 后重新导入。`);
  } finally {
    button.disabled = false;
  }
});
const importFiles = $('import-files');
$('import-notes').addEventListener('click', () => importFiles.click());
importFiles.addEventListener('change', () => {
  const files = Array.from(importFiles.files);
  importFiles.value = '';
  if (files.length) void importSelectedNotes(files).catch(fail);
});

async function importSelectedNotes(files) {
  const importButton = $('import-notes');
  const chooseButton = $('choose-vault');
  importButton.disabled = chooseButton.disabled = true;
  $('add-import-workspace').hidden = true;
  try {
    const previousRoot = displayedRoot;
    if (!(await getLocalRoot()) && !(await chooseLocalRoot())) return;
    const root = localRoot;
    notice(`正在导入 ${files.length} 篇笔记…`);
    const { imported, skipped, setupError } = await importLocalNotes(files, root);
    if (root !== previousRoot) await loadLocalVault();
    else if (imported.length) await searchNotes();
    const summary = `已导入 ${imported.length} 篇 Markdown。`;
    const details = skipped.slice(0, 3).join('、') + (skipped.length > 3 ? '等' : '');
    const skippedMessage = skipped.length ? ` 跳过 ${skipped.length} 个文件 ${details}` : '';
    const setupMessage = setupError ? ` ${setupError.message}` : '';
    $('add-import-workspace').hidden = setupError?.code !== 'IMPORT_WORKSPACE_REQUIRED';
    notice(`${summary}${skippedMessage}${setupMessage}`, skipped.length || setupError ? 'error' : 'info');
    if (imported.length && activeTab === 'notes') await openNote(imported[0]);
  } finally {
    importButton.disabled = chooseButton.disabled = false;
  }
}
when('create-note', async () => {
  if (!(await getLocalRoot())) {
    await chooseLocalRoot();
    await loadLocalVault();
  }
  if (!localRoot) return;
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .format(new Date()).replace(/[- :]/g, '') + '-' + crypto.randomUUID().slice(0, 8);
  const name = `学习笔记-${stamp}.md`;
  await saveLocalNote(name, '# 学习笔记\n\n', null);
  await searchNotes();
  await openNote(name);
  setNoteView('live');
});

let displayedRoot;
async function loadLocalVault() {
  let root;
  try {
    root = await getLocalRoot();
  } catch (error) {
    $('vault-path').textContent = error.message;
    return;
  }
  $('vault-path').textContent = root || '选择电脑上的 Study Mate 或 Obsidian 笔记库文件夹。';
  $('choose-vault').textContent = root ? '切换本地笔记库' : '选择本地笔记库';
  if (root !== displayedRoot) {
    $('add-import-workspace').hidden = true;
    clearTimeout(saveTimer);
    displayedRoot = root;
    clearReader();
    $('query').value = '';
    noteSessions = new Map();
    openNotePaths = [];
    navigationHistory = [];
    navigationCursor = -1;
    expandedFolders = new Set();
    await restoreDeskState(root);
  }
  $('notes-content').hidden = false;
  $('notes-empty-vault').hidden = true;
  if (!root) {
    $('notes').replaceChildren();
    $('notes-state').textContent = '选择本地笔记库开始浏览。';
    $('reader-empty').textContent = '可先打开 HarnessMate 会话并在右侧提问，也可选择本地笔记库开始阅读。';
    return;
  }
  await searchNotes();
}

function markCurrent() {
  for (const button of $('notes').querySelectorAll('button')) {
    button.setAttribute('aria-current', String(button.dataset.path === currentNote?.path));
  }
}

async function searchNotes(append = false) {
  if (append && cursor === null) return;
  const version = ++searchVersion;
  const isCurrent = () => version === searchVersion;
  $('notes-state').textContent = '正在读取笔记…';
  const offset = append ? cursor : 0;
  if (!append) {
    cursor = null;
    $('more').hidden = true;
    $('notes').replaceChildren();
    try {
      const query = $('query').value.trim();
      let rows;
      if (searchScope === 'title' && query) {
        rows = (await bridge.call('localFolder.list', { root: localRoot, extensions: ['.md'] }))
          .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
          .map((path) => ({ path, name: filename(path).slice(0, -3) }))
          .filter((row) => row.path.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
      } else rows = await findLocalNotes(query, isCurrent, searchScope);
      if (!isCurrent()) return;
      matchingNotes = rows;
    } catch (error) {
      if (isCurrent()) $('notes-state').textContent = error.message;
      return;
    }
  }
  const notes = matchingNotes.slice(offset, offset + 150);
  const next = offset + 150 < matchingNotes.length ? offset + 150 : null;
  if (!append && !$('query').value.trim() && searchScope !== 'content') {
    const tree = await buildLocalNoteTree(isCurrent);
    if (!isCurrent()) return;
    expandedFolders = new Set();
    const expandRootFolders = (nodes) => {
      for (const node of nodes) {
        if (!node.isFile && !node.path.includes('/')) expandedFolders.add(node.path);
      }
    };
    expandRootFolders(tree);
    const appendNodes = (nodes, parent, depth) => {
      for (const node of nodes) {
        const li = element('li');
        if (node.isFile) {
          const button = action('', () => void openNote(node.path).catch(fail), 'note-choice');
          button.dataset.path = node.path;
          button.style.paddingInlineStart = `${7 + depth * 12}px`;
          button.append(element('strong', node.name));
          li.append(button);
        } else {
          const button = action(node.name, async () => {
            const open = !expandedFolders.has(node.path);
            if (open) {
              expandedFolders.add(node.path);
              if (!nested.children.length) appendNodes(node.children, nested, depth + 1);
            } else expandedFolders.delete(node.path);
            button.setAttribute('aria-expanded', String(open));
            nested.hidden = !open;
          }, 'folder-row');
          const open = expandedFolders.has(node.path);
          button.setAttribute('aria-expanded', String(open));
          button.style.paddingInlineStart = `${4 + depth * 12}px`;
          const nested = element('ul', undefined, 'folder-contents');
          nested.hidden = !open;
          if (open) appendNodes(node.children, nested, depth + 1);
          li.append(button, nested);
        }
        parent.append(li);
      }
    };
    appendNodes(tree, $('notes'), 0);
    $('more').hidden = true;
    $('notes-state').textContent = $('notes').querySelectorAll('button[data-path]').length
      ? `已列出 ${$('notes').querySelectorAll('button[data-path]').length} 篇笔记` : '没有找到匹配的笔记。';
    markCurrent();
    return;
  }
  for (const note of notes) {
    const li = element('li');
    const button = action('', () => void openNote(note.path).catch(fail), 'note-choice');
    button.dataset.path = note.path;
    const name = note.name || filename(note.path);
    const folder = note.path.split('/').slice(0, -1).join('/');
    button.append(element('strong', name));
    if (folder) button.append(element('small', folder));
    if (note.snippet) button.append(element('span', note.snippet, 'muted'));
    li.append(button);
    $('notes').append(li);
  }
  cursor = next;
  $('more').hidden = next === null;
  $('notes-state').textContent = $('notes').children.length ? `已列出 ${$('notes').children.length} 篇笔记` : '没有找到匹配的笔记。';
  markCurrent();
}

function clearReader() {
  noteVersion++;
  currentNote = undefined;
  closeImages?.();
  $('reader-empty').hidden = false;
  $('reader-empty').textContent = '选择左侧笔记开始阅读。';
  $('reader-content').hidden = true;
  $('source').value = '';
  $('preview').replaceChildren();
  $('outline-dock').replaceChildren();
  $('outline-dock').hidden = true;
  $('note-title').textContent = '选择一篇笔记开始阅读';
  $('note-meta').textContent = '';
  $('save-state').textContent = '';
  $('save-note').disabled = true;
}

async function openNote(path, anchor, record = true) {
  const request = ++openNoteRequest;
  const version = noteVersion;
  const isCurrent = () => request === openNoteRequest && version === noteVersion;
  const previous = currentNote;
  if (previous) previous.scrollTop = $('reader-scroll').scrollTop;
  clearTimeout(saveTimer);
  if (previous && previous.content !== previous.savedContent && !(await saveNote(previous))) return;
  if (!isCurrent()) return;
  const cached = noteSessions.get(path);
  if (cached) {
    activateNote(cached, anchor, record);
    return;
  }
  $('reader-empty').hidden = false;
  $('reader-content').hidden = true;
  $('reader-empty').textContent = '正在读取全文…';
  try {
    const note = await readLocalNote(path, isCurrent);
    if (!note || !isCurrent()) return;
    const session = { ...note, savedContent: note.content, view: 'preview', scrollTop: 0 };
    noteSessions.set(path, session);
    activateNote(session, anchor, record);
  } catch (error) {
    if (!isCurrent()) return;
    $('reader-empty').textContent = error.message;
    throw error;
  }
}

function activateNote(session, anchor, record) {
  noteVersion++;
  currentNote = session;
  if (!openNotePaths.includes(session.path)) openNotePaths.push(session.path);
  if (openNotePaths.length > maxOpenNotes) {
    const removable = openNotePaths.find((path) => path !== session.path &&
      noteSessions.get(path)?.content === noteSessions.get(path)?.savedContent);
    if (removable) {
      openNotePaths = openNotePaths.filter((path) => path !== removable);
      noteSessions.delete(removable);
    }
  }
  $('note-title').textContent = filename(session.path).replace(/\.md$/i, '');
  const date = new Date(session.modifiedAt);
  $('note-meta').textContent = Number.isNaN(+date) ? session.path : `${session.path} · ${date.toLocaleString()}`;
  $('source').value = session.content;
  $('reader-empty').hidden = true;
  $('reader-content').hidden = false;
  setNoteView(session.view || 'preview');
  const version = noteVersion;
  closeImages?.();
  closeImages = renderMarkdown($('preview'), session.content, session.path, openLink, () => version === noteVersion);
  buildOutline(session.content);
  $('reader-scroll').scrollTop = session.view === 'source' ? 0 : session.scrollTop || 0;
  $('source').scrollTop = session.view === 'source' ? session.scrollTop || 0 : 0;
  if (record) {
    navigationHistory = navigationHistory.slice(0, navigationCursor + 1);
    const last = navigationHistory.at(-1);
    if (!last || last.path !== session.path || last.anchor !== (anchor || '')) {
      navigationHistory.push({ path: session.path, anchor: anchor || '' });
      navigationCursor = navigationHistory.length - 1;
    }
  }
  updateNoteTabs();
  markCurrent();
  updateHistoryButtons();
  updateSaveState();
  scheduleDeskState();
  requestAnimationFrame(() => {
    if (session.view === 'source') $('source').scrollTop = session.scrollTop || 0;
    else $('reader-scroll').scrollTop = session.scrollTop || 0;
    scrollToHeading(anchor);
  });
  scheduleChatContextLabel();
}

function setNoteView(view) {
  if (!currentNote) return;
  currentNote.view = view;
  $('preview').hidden = view === 'source' || view === 'live';
  $('source').hidden = view === 'preview';
  $('source').classList.toggle('source-live', view === 'live');
  $('source').dataset.path = currentNote.path;
  for (const button of document.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.view === view));
  }
  if (view === 'live') {
    $('preview').hidden = false;
    closeImages?.();
    closeImages = renderMarkdown($('preview'), $('source').value, currentNote.path, openLink,
      () => !!currentNote && currentNote.path === $('source').dataset.path);
    buildOutline(currentNote.content);
  }
  scheduleDeskState();
}

function openLink(base, target, wiki) {
  if (target.startsWith('#')) { scrollToHeading(target.slice(1)); return; }
  const version = noteVersion;
  void resolveLocalLink(base, target, wiki).then(({ path, anchor }) => {
    if (version === noteVersion) return openNote(path, anchor);
  }).catch(fail);
}

const statuses = {
  preparing: '正在准备', submitting: '正在确认提交', accepted: '已接收', running: '分析中',
  complete: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消',
  unknown: '提交状态未知', 'result-pending': '待取回结果', unverified: '取证不足',
};
const inProgress = new Set(['preparing', 'submitting', 'accepted', 'running']);

function clock(seconds, precise = false) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const millis = Math.round(seconds * 1000);
  const whole = precise ? Math.floor(millis / 1000) : Math.floor(seconds);
  const remainder = millis % 1000;
  const fraction = precise && remainder ? '.' + String(remainder).padStart(3, '0').replace(/0+$/, '') : '';
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}${fraction}`;
}

function seconds(input) {
  const value = input.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (!/^\d+:[0-5]\d(?::[0-5]\d)?(?:\.\d+)?$/.test(value)) throw new Error('请输入有效的秒数、分:秒或时:分:秒。');
  return value.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

async function loadVideos(preferredSourceId) {
  const version = modeVersion;
  const { videos: list } = await ask('videos');
  if (!connection?.paired || version !== modeVersion || activeTab !== 'video') return;
  videos = list.filter((video) => video.supported);
  const previous = $('video').value;
  $('video').replaceChildren();
  for (const video of videos) {
    const option = element('option', video.title);
    option.value = video.id;
    $('video').append(option);
  }
  const selected = [preferredSourceId, previous].find((id) => videos.some((video) => video.id === id));
  if (selected) $('video').value = selected;
  $('submit-video').disabled = !videos.length;
  updateVideoMeta(!$('video').value || previous !== $('video').value);
}

function updateVideoMeta(resetRange) {
  const video = videos.find((item) => item.id === $('video').value);
  if (!video) {
    $('video-meta').textContent = '请先在 Study Mate 打开并登记本地视频或 B 站课程。';
    return;
  }
  const checkpoint = video.desktop || video.checkpoint;
  $('video-meta').textContent = checkpoint?.duration
    ? `时长 ${clock(checkpoint.duration)} · 上次位置 ${clock(checkpoint.position)}` : '暂无播放进度，可手动输入片段时间。';
  if (resetRange) {
    const start = Math.max(0, Math.min(Math.floor(checkpoint?.position ?? 0), (checkpoint?.duration || Infinity) - 1));
    $('start').value = String(start);
    $('end').value = String(Math.min(start + 30, checkpoint?.duration || Infinity));
  }
}

async function loadJobs() {
  if (refreshingJobs) return;
  refreshingJobs = true;
  try {
    const rows = await ask('video-list');
    if (!connection?.paired) return;
    $('jobs-empty').hidden = !!rows.length;
    $('jobs').replaceChildren(...rows.map((job) => {
      const li = element('li', undefined, 'job');
      li.append(element('strong', job.title));
      li.append(element('p', `${clock(job.start, true)}–${clock(job.end, true)} · ${statuses[job.status] || job.status}`, 'muted'));
      if (job.message) li.append(element('p', job.message, 'muted'));
      const buttons = element('div', undefined, 'actions');
      const run = (type) => () => void openJob(job.id, type).catch(fail);
      if (inProgress.has(job.status) && job.status !== 'preparing') buttons.append(action('取消分析', run('video-cancel')));
      if (['result-pending', 'unknown'].includes(job.status)) buttons.append(action('取回结果', run('video-recover')));
      if (job.hasResult) buttons.append(action('查看结果', run('video-result')));
      if (buttons.children.length) li.append(buttons);
      return li;
    }));
    const selected = rows.find((item) => item.id === currentJob);
    if (selected?.hasResult && $('result-panel').hidden) await openJob(selected.id, 'video-result', false);
  } finally {
    refreshingJobs = false;
  }
}

async function openJob(id, type, refresh = true) {
  currentJob = id;
  const value = await ask(type, { id });
  if (currentJob !== id || !connection?.paired) return;
  resultText = value.result || '';
  $('result-panel').hidden = !resultText;
  $('result-title').textContent = `${value.title} · ${clock(value.start, true)}–${clock(value.end, true)}`;
  $('result-status').textContent = value.message || statuses[value.status] || '';
  renderMarkdown($('result'), resultText);
  $('tools').replaceChildren(...(value.tools || []).map((tool) =>
    element('li', `${tool.name} · ${tool.summary}`)));
  $('tools-panel').hidden = !value.tools?.length;
  if (!resultText && value.message) notice(value.message);
  if (refresh) await loadJobs();
}

when('refresh-video', loadVideos);
when('refresh-jobs', loadJobs);
$('video').addEventListener('change', () => updateVideoMeta(true));
bindForm('analyze', 'submit-video', () => {
  $('submit-video').disabled = true;
  void (async () => {
    const info = await ask('video-start', {
      sourceId: $('video').value, start: seconds($('start').value), end: seconds($('end').value),
      question: $('question').value,
    });
    currentJob = info.id;
    $('result-panel').hidden = true;
    await loadJobs();
  })().catch(fail).finally(() => { $('submit-video').disabled = !videos.length; });
});
when('copy-result', async () => { if (resultText) { await copy(resultText); notice('已复制分析结果。'); } });

setInterval(() => { if (connection?.paired && activeTab === 'video') void loadJobs().catch(fail); }, 3500);
bridge.onContext(updateEntry);
updateEntry(bridge.session, bridge.props);
void setChatSession(bridge.session).catch((error) => { $('ask-state').textContent = error.message; });
