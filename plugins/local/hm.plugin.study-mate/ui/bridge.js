'use strict';

const bridge = window.harnessMate;
const $ = (id) => document.getElementById(id);

async function openStudyWorkspace(mode, extraContext = {}) {
  const result = await bridge.navigate({
    target: { kind: 'page', instanceId: bridge.instanceId, pageId: 'study-mate' },
    placement: 'primary',
    context: { ...extraContext, studyMateMode: mode,
      studyMateEntryId: crypto.getRandomValues(new Uint32Array(2)).join('-') },
  });
  if (result?.status !== 'accepted') throw new Error(result?.message || '无法打开 Study Mate 工作台。');
}

async function ask(type, fields = {}) {
  const result = await bridge.sendToPlugin({ type, ...fields });
  if (!result?.ok) throw Object.assign(new Error(result?.error?.message || 'Study Mate 插件未响应。'),
    { code: result?.error?.code });
  return result.value;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, run, className) {
  const button = element('button', label, className);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

function bindForm(formId, buttonId, run) {
  const form = $(formId);
  const button = $(buttonId);
  const submit = () => {
    if (!button.disabled && form.reportValidity()) run();
  };
  button.addEventListener('click', submit);
  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.target.tagName !== 'INPUT') return;
    event.preventDefault();
    submit();
  });
}

function filename(path) {
  return path.split(/[\\/]/).at(-1);
}

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16_384)));
  }
  return btoa(chunks.join(''));
}

function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16_384)));
  }
  return btoa(chunks.join(''));
}

async function studyChat(method, input, session = bridge.session) {
  if (!session?.id) throw new Error('请先打开一个 HarnessMate 会话。');
  const response = await bridge.services.call('hm.plugin.study-mate.chat.v1', method, [input], {
    instanceId: bridge.instanceId, sessionId: session.id, workspaceId: session.workspaceId,
  });
  const result = response?.value;
  if (result?.ok === false) throw new Error(result.error?.message || '会话服务未返回结果。');
  return result?.value ?? result;
}
