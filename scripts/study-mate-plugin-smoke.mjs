import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const study = path.resolve(process.argv[2] || 'D:/study-mate');
const fromStudy = createRequire(path.join(study, 'package.json'));
const { _electron } = fromStudy('playwright-core');
await fs.mkdir(path.join(root, '.tmp'), { recursive: true });
const output = await fs.mkdtemp(path.join(root, '.tmp', 'study-plugin-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = output;
process.env.HARNESSMATE_BUNDLES_DIR = path.join(root, 'packages/daemon/src/plugin-host/composition');
const pid = 'hm.plugin.study-mate';
const checks = [];
const pageErrors = [];
const report = (name) => { checks.push(name); console.log(name); };
const timeout = { timeout: 25_000 };
const until = async (condition, label, ms = 25_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error('超时：' + label);
};
async function screenshot(app, name) {
  const image = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const capture = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    return capture.isEmpty() ? '' : capture.toPNG().toString('base64');
  });
  assert.ok(image, '桌面截图为空');
  await fs.writeFile(path.join(output, name + '.png'), Buffer.from(image, 'base64'));
}
const noteBody = '# 稳定性课堂\n\n只出现在正文的极点检索词。\n\n$$\nG(s)=\\frac{1}{1+s}\n$$\n\n[[附录#第二节|查看附录]]\n\n![框图](../assets/diagram.png)\n\n| 阶数 | 信息 |\n|---|---|\n| 1 | 一阶系统 |\n';
const longText = '# 长篇复习笔记\n\n' + '原始 Markdown 内容与标点。\n'.repeat(9_000) + '\n最后一段很重要。\n';
const answer = '在 0:01 的真实抽样帧中完成受控视频验收。';
const chatReplies = [];
const clickInFrame = (locator) => locator.evaluate((button) => button.click());
let frames = 0;
let hold;
let firstRequest = false;
let releaseFirst;
const watchGate = new Promise((resolve) => { releaseFirst = resolve; });
const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST') { res.writeHead(404).end(); return; }
  try {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const data = JSON.parse(Buffer.concat(buffers).toString());
    const tool = data.messages.find((row) => row.role === 'tool');
    const isCancellation = data.messages.some((row) => typeof row.content === 'string' && row.content.includes('验收取消'));
    if (isCancellation && !tool) {
      hold = true;
      return;
    }
    if (!tool && !firstRequest) {
      firstRequest = true;
      await watchGate;
    }
    if (tool) {
      frames = data.messages.flatMap((row) => Array.isArray(row.content) ? row.content : [])
        .filter((part) => part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/')).length;
    }
    const delta = tool ? { content: answer } : { tool_calls: [{
      index: 0, id: 'video-proof', type: 'function',
      function: { name: 'watch_video', arguments: '{"start":0.5,"end":2.5,"detail":"overview"}' },
    }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
});

let studyApp, harnessApp, daemon, harnessPage;
console.log(output);
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const studyData = path.join(output, 'study-data');
  const vault = path.join(studyData, 'vault');
  await fs.mkdir(path.join(vault, '课程'), { recursive: true });
  await fs.mkdir(path.join(vault, 'assets'), { recursive: true });
  await fs.writeFile(path.join(vault, '课程', '稳定性.md'), noteBody);
  await fs.writeFile(path.join(vault, '课程', '附录.md'), '# 背景\n\n## 第二节\n\n这里是交叉引用。\n');
  await fs.writeFile(path.join(vault, '长篇.md'), longText);
  await fs.writeFile(path.join(vault, 'assets/diagram.png'), await fromStudy('qrcode').toBuffer('Study Mate fixture'));
  const video = path.join(output, '离屏验收.mp4');
  await fs.copyFile(path.join(study, '.cache/fixtures/flower.mp4'), video);
  const env = { ...process.env, STUDYMATE_DATA_DIR: studyData, STUDYMATE_SMOKE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  studyApp = await _electron.launch({ executablePath: fromStudy('electron'), args: [study], cwd: output, env, timeout: 120_000 });
  const studyPage = await studyApp.firstWindow();
  await studyPage.getByRole('button', { name: '平板连接', exact: true }).waitFor(timeout);
  await studyPage.evaluate(async (baseUrl) => {
    const { config } = await window.studyMate.ai({ action: 'state' });
    await window.studyMate.ai({ action: 'configure', config: {
      ...config, preset: 'custom', protocol: 'chat', baseUrl, model: 'study-fixture', contextSize: 32768, maxOutput: 2048,
    } });
  }, 'http://127.0.0.1:' + server.address().port);
  await studyApp.evaluate(({ dialog }, movie) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [movie] });
  }, video);
  const openStudyVideo = async () => {
    await studyPage.evaluate(() => window.studyMate.openLocal());
    await until(() => studyPage.evaluate(async () => (await window.studyMate.state()).playback?.duration > 2.5), '本地视频就绪');
  };
  const { createDaemon } = await import('../packages/daemon/dist/server/app.js');
  const chatAdapter = {
    id: 'codex', kind: 'codex', displayName: 'Study Mate 问答验收',
    description: '确定性本地模型替身', protocolLabel: 'test fixture',
    capabilities: { streaming: true, interactiveApproval: false, reasoningEfforts: [], permissionModes: ['manual'],
      sessionResume: false, sessionFork: false, imageInput: true, subagents: false },
    capabilitiesV2: { harnessId: 'codex', kind: 'codex', displayName: 'Study Mate 问答验收',
      supportsAttachments: true, supportsNativeCommands: false, supportsModelTools: false,
      supportsNativeRollback: false, traitDescriptors: [], transport: 'custom', historyInjectionMode: 'inline',
      supportsActiveSteering: false, supportsUsageLimits: false, supportsDynamicOptions: false, nativeCommands: [], optionDescriptors: [] },
    async probe() { return { binaryPath: process.execPath, version: 'test', health: 'ready', models: [] }; },
    async probePassive() {
      return { id: 'codex', instanceId: 'codex', kind: 'codex', driverId: 'codex',
        displayName: 'Study Mate 问答验收', description: '确定性本地模型替身', protocolLabel: 'test fixture',
        binaryPath: process.execPath, version: 'test', health: 'ready', models: [],
        defaultModelId: null, capabilities: this.capabilities, capabilitiesV2: this.capabilitiesV2,
        description: '确定性本地模型替身', protocolLabel: 'test fixture' };
    },
    async createSession() {
      const listeners = new Set();
      return {
        nativeSessionId: null,
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async sendTurn(input) {
          chatReplies.push(input.text);
          for (const listener of listeners) listener({ type: 'turn.started', turnId: input.turnId });
          for (const listener of listeners) listener({ type: 'message.assistant.completed', turnId: input.turnId,
            text: `已结合学习内容回答：${input.text.slice(0, 70)}` });
          for (const listener of listeners) listener({ type: 'turn.completed', turnId: input.turnId });
        },
        async interrupt() {}, async resolveApproval() {}, async dispose() {},
      };
    },
  };
  daemon = createDaemon({
    bundledPluginsDir: path.join(root, 'plugins/bundled'), dataDir: path.join(output, 'harness-data'),
    port: 0, webDistDir: path.join(root, 'packages/web/dist'), customAdapters: [chatAdapter],
  });
  const { port } = await daemon.start();
  const origin = 'http://127.0.0.1:' + port;
  const api = async (route, method = 'GET', body) => {
    const response = await fetch(origin + '/api/v1/' + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(data));
    return data;
  };
  await fs.mkdir(path.join(output, 'workspace'));
  const ws = await daemon.sessionManager.addWorkspace(path.join(output, 'workspace'));
  const session = await daemon.sessionManager.createSession({
    workspaceId: ws.id, harnessId: 'codex', title: '学习插件验收会话', permissionMode: 'manual',
  });
  const source = { mode: 'local_dir', dirPath: path.join(root, 'release/study-mate', pid) };
  const preview = await daemon.pluginManager.previewInstallAsync(source);
  await daemon.pluginManager.installPlugin({ ...source, expectedDigest: preview.digest, trustCode: true });
  await daemon.pluginManager.togglePlugin(pid, true);
  const activePlugin = () => daemon.pluginManager.listInstalled().find((item) => item.id === pid);
  const plugin = activePlugin();
  assert.equal(plugin.runtimeState, 'ACTIVE', JSON.stringify(daemon.pluginManager.getLogs(pid).slice(-8)));
  for (const capability of ['session:read', 'session:send']) {
    await api(`plugins/${pid}/permissions`, 'PUT', {
      workspaceId: ws.id, digest: preview.digest, capability, granted: true, coverFuture: true,
    });
  }
  const isolatedStatus = await api(`plugins/${pid}/ui-message`, 'POST', {
    slot: 'workspace.pages', slotId: 'study-mate', runId: plugin.runId, payload: { type: 'status' },
  });
  assert.equal(isolatedStatus.result.error.code, 'E_PERMISSION_DENIED', JSON.stringify(isolatedStatus));
  report('从构建产物安装并激活独立插件');

  const entry = path.join(output, 'harness-browser.cjs');
  await fs.writeFile(entry, [
    "const { app, BrowserWindow, dialog } = require('electron');",
    `const { registerPluginLocalFolder } = require(${JSON.stringify(path.join(root, 'packages/electron/dist/plugin-local-folder.js'))});`,
    "registerPluginLocalFolder((event) => event.sender === global.window.webContents && event.senderFrame === event.sender.mainFrame);",
    `dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(vault)}] });`,
    "app.commandLine.appendSwitch('use-fake-device-for-media-stream');",
    "app.commandLine.appendSwitch('use-fake-ui-for-media-stream');",
    "const path = require('node:path');",
    "app.setPath('userData', path.join(__dirname, 'browser-profile'));",
    "app.setPath('sessionData', path.join(__dirname, 'browser-profile'));",
    "app.setPath('temp', __dirname);",
    'app.disableHardwareAcceleration();',
    'app.whenReady().then(() => {',
    `global.window = new BrowserWindow({ show: false, width: 1420, height: 970, webPreferences: {
      backgroundThrottling: false, sandbox: false, preload: ${JSON.stringify(path.join(root, 'packages/electron/dist/preload.js'))}
    } });`,
    'return global.window.loadURL(process.env.STUDY_SMOKE_URL);',
    '});',
  ].join('\n'));
  const fromHarness = createRequire(path.join(root, 'packages/electron/package.json'));
  harnessApp = await _electron.launch({
    executablePath: fromHarness('electron'), args: [entry], cwd: output,
    env: { ...env, HARNESSMATE_PORT: String(port), STUDY_SMOKE_URL: origin },
  });
  const page = await harnessApp.firstWindow();
  harnessPage = page;
  page.setDefaultTimeout(timeout.timeout);
  page.on('pageerror', (error) => pageErrors.push(error.stack || error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') fs.appendFile(path.join(output, 'harness-console.log'), message.text() + '\n').catch(() => {});
  });
  page.on('console', (message) => {
    if (message.type() === 'error') fs.appendFile(path.join(output, 'browser-errors.log'), message.text() + '\n').catch(() => {});
  });
  const openPage = async () => {
    const launcher = page.frameLocator('aside.hm-sidebar iframe[title="Study Mate · 学习工作台"]');
    await launcher.getByRole('button', { name: 'Study Mate', exact: true }).waitFor(timeout);
    await clickInFrame(launcher.getByRole('button', { name: 'Study Mate', exact: true }));
    const workspace = page.frameLocator('iframe[title="Study Mate · Study Mate"]');
    const launchError = launcher.locator('#launch-error:visible');
    await until(async () => {
      if (await launchError.isVisible()) throw new Error(await launchError.innerText());
      return workspace.getByRole('heading', { name: '学习工作台', exact: true }).isVisible();
    }, '打开 Study Mate 工作台');
    return workspace;
  };
  await clickInFrame(page.getByText('学习插件验收会话', { exact: true }).first());
  let pluginFrame = await openPage();
  await pluginFrame.getByRole('button', { name: '选择本地笔记库' }).waitFor(timeout);
  await clickInFrame(pluginFrame.getByRole('button', { name: '选择本地笔记库' }));
  await pluginFrame.getByRole('button', { name: '切换本地笔记库' }).waitFor(timeout);
  const externalNote = path.join(output, '导入验收.md');
  const importedText = '\ufeff# 导入验收\r\n\r\n从本地文件加入笔记库。\r\n';
  await fs.writeFile(externalNote, importedText);
  const importFiles = async (files) => {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      pluginFrame.getByRole('button', { name: '导入', exact: true }).click(),
    ]);
    assert.equal(chooser.isMultiple(), true);
    await chooser.setFiles(files);
  };
  await importFiles([externalNote]);
  await pluginFrame.getByText('已导入 1 篇 Markdown。', { exact: true }).waitFor(timeout);
  await pluginFrame.getByRole('heading', { name: '导入验收', level: 1, exact: true }).waitFor(timeout);
  const importedNote = path.join(vault, '导入验收.md');
  assert.equal(await fs.readFile(importedNote, 'utf8'), importedText);

  await fs.writeFile(externalNote, '# 不应覆盖原笔记');
  await importFiles([
    { name: '导入验收.md', mimeType: 'text/markdown', buffer: await fs.readFile(externalNote) },
    { name: '批量导入.MD', mimeType: 'text/markdown', buffer: Buffer.from('# 批量导入\n') },
    { name: '错误编码.md', mimeType: 'text/markdown', buffer: Buffer.from([0xff]) },
    { name: '超过大小.md', mimeType: 'text/markdown', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) },
  ]);
  await pluginFrame.getByText(/已导入 1 篇 Markdown。 跳过 3 个文件/).waitFor(timeout);
  assert.match(await pluginFrame.locator('#notice').innerText(), /已有同名文件.*UTF-8.*2 MiB/);
  await pluginFrame.getByRole('heading', { name: '批量导入', level: 1, exact: true }).waitFor(timeout);
  assert.equal(await fs.readFile(importedNote, 'utf8'), importedText);
  assert.equal(await fs.readFile(path.join(vault, '批量导入.MD'), 'utf8'), '# 批量导入\n');
  assert.ok(!(await fs.readdir(vault)).some((name) => ['错误编码.md', '超过大小.md'].includes(name)));
  report('浏览器文件选择器批量导入原样保存 UTF-8，保留同名笔记并报告无效文件');
  await clickInFrame(pluginFrame.getByRole('button', { name: '新建', exact: true }));
  await pluginFrame.getByRole('heading', { name: '学习笔记', exact: true }).waitFor(timeout);
  assert.match(await fs.readdir(vault).then((files) => files.filter((name) => name.startsWith('学习笔记-') && name.endsWith('.md')).join('\n')),
    /学习笔记-/);
  await pluginFrame.locator('button[data-path="课程/稳定性.md"]').waitFor(timeout);
  await page.evaluate(async ({ owner, root }) => {
    const request = window.harnessMateBridge.pluginLocalFolder;
    const another = await request('other.plugin', 'info');
    if (another.root !== null) throw new Error('另一个插件可以访问已选择的目录');
    const escaped = await request(owner, 'read', { root, path: '../outside.md', limit: 4096 })
      .then(() => true, () => false);
    if (escaped) throw new Error('目录限制允许读取上级文件');
  }, { owner: pid, root: await fs.realpath(vault) });
  await pluginFrame.getByRole('button', { name: '笔记工作台', pressed: true }).waitFor(timeout);
  await clickInFrame(pluginFrame.locator('button[data-path="课程/稳定性.md"]'));
  await pluginFrame.locator('.katex-display').waitFor(timeout);
  const noteImage = pluginFrame.locator('img[alt="框图"][src^="data:image/png"]');
  await noteImage.waitFor(timeout);
  await noteImage.evaluate((img) => img.decode());
  assert.match(await pluginFrame.locator('table').innerText(), /一阶系统/);
  await pluginFrame.getByRole('tab', { name: /稳定性/ }).waitFor(timeout);
  await pluginFrame.getByRole('heading', { name: '会话问答' }).waitFor(timeout);
  const layout = await pluginFrame.locator('#ask-form').evaluate((form) => Object.fromEntries(
    ['.workspace', '.study-layout', '.catalog', '.reading-area', '.chat-panel', '#ask-form', '#reader-scroll']
      .map((selector) => { const item = form.ownerDocument.querySelector(selector); const rect = item.getBoundingClientRect(); return [selector,
        { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height), client: item.clientHeight, scroll: item.scrollHeight }]; }),
  ));
  await fs.writeFile(path.join(output, 'layout.json'), JSON.stringify(layout, null, 2));
  await pluginFrame.getByLabel('向当前会话提问').fill('为什么它是稳定的？');
  await pluginFrame.locator('#ask-form').evaluate((form) => {
    window.__studyMateAskDebug = [];
    form.addEventListener('submit', (event) => {
      window.__studyMateAskDebug.push({ type: 'submit-capture', defaultPrevented: event.defaultPrevented });
      setTimeout(() => window.__studyMateAskDebug.push({ type: 'submit-after', defaultPrevented: event.defaultPrevented }), 0);
    }, true);
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (String(input).includes('/services/call')) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (String(body.contract || '').startsWith('chat.view.v1')) {
          window.__studyMateAskDebug.push({ type: 'service-response', contract: body.contract,
            method: body.method, status: response.status, body: await response.clone().text() });
        }
      }
      return response;
    };
  });
  await clickInFrame(pluginFrame.getByRole('button', { name: '发送', exact: true }));
  await until(() => chatReplies.some((text) => text.includes('当前笔记 · 课程/稳定性.md')), '学习问题进入 HarnessMate 会话');
  await pluginFrame.getByText(/已结合学习内容回答/).waitFor(timeout);
  assert.match(chatReplies.at(-1), /Study Mate 当前笔记 · 课程\/稳定性\.md/);
  assert.match(chatReplies.at(-1), /G\(s\)=/);
  await clickInFrame(pluginFrame.locator('[data-view="source"]'));
  await pluginFrame.getByLabel('笔记 Markdown 原文').fill(noteBody + '\n\n本机保存验收段落。\n');
  await until(async () => (await fs.readFile(path.join(vault, '课程/稳定性.md'), 'utf8')).includes('本机保存验收段落'),
    '自动保存笔记到本机磁盘', 12_000);
  assert.match(await fs.readFile(path.join(vault, '课程/稳定性.md'), 'utf8'), /本机保存验收段落/);
  await clickInFrame(pluginFrame.locator('[data-view="preview"]'));
  await screenshot(harnessApp, '01-note-reader');
  await clickInFrame(pluginFrame.getByRole('link', { name: '查看附录' }));
  await pluginFrame.getByText('这里是交叉引用。').waitFor(timeout);
  await clickInFrame(pluginFrame.locator('[data-view="source"]'));
  assert.match(await pluginFrame.getByLabel('笔记 Markdown 原文').inputValue(), /## 第二节/);
  await clickInFrame(pluginFrame.getByRole('button', { name: '长篇', exact: false }));
  await pluginFrame.getByText('最后一段很重要。', { exact: true }).waitFor(timeout);
  await clickInFrame(pluginFrame.locator('[data-view="source"]'));
  assert.equal(await pluginFrame.getByLabel('笔记 Markdown 原文').inputValue(), longText);
  await pluginFrame.getByRole('searchbox', { name: '搜索笔记' }).fill('极点检索词');
  await clickInFrame(pluginFrame.getByRole('button', { name: '搜索', exact: true }));
  await pluginFrame.locator('button[data-path="课程/稳定性.md"]').getByText('极点检索词', { exact: false }).waitFor(timeout);
  report('无视频配对时，本地笔记工作台、公式、表格、图片、双链、实时问答和本地自动保存可用');

  await clickInFrame(page.getByText('学习插件验收会话', { exact: true }).first());
  const composer = page.frameLocator('iframe[title="Study Mate · 学习笔记"]');
  pluginFrame = page.frameLocator('iframe[title="Study Mate · Study Mate"]');
  await clickInFrame(composer.getByRole('button', { name: '学习笔记', exact: true }));
  await composer.locator('#matches').selectOption('课程/稳定性.md', timeout);
  const excerpt = composer.getByLabel('笔记原文与选区');
  await excerpt.waitFor(timeout);
  const ctx = { sessionId: session.id, workspaceId: ws.id };
  const chat = async (method, params) => (await daemon.pluginManager.invokeServiceSelection('chat.view.v1', method, [params], ctx)).value.value.state;
  await chat('editViewState', { sessionId: session.id, operation: { type: 'setText', text: '已有模型问题' } });
  await excerpt.evaluate((field) => {
    const start = field.value.indexOf('只出现在正文的极点检索词。');
    field.setSelectionRange(start, start + '只出现在正文的极点检索词。'.length);
  });
  await clickInFrame(composer.getByRole('button', { name: '插入到草稿' }));
  await composer.getByText('已插入草稿，等待发送。').waitFor(timeout);
  assert.equal((await chat('readViewState', { sessionId: session.id })).text,
    '已有模型问题\n\n【Study Mate 笔记 · 课程/稳定性.md】\n只出现在正文的极点检索词。');
  await composer.locator('#matches').selectOption('长篇.md', timeout);
  await until(async () => (await excerpt.inputValue()).length === longText.length, '输入栏完成长笔记读取');
  await clickInFrame(composer.getByRole('button', { name: '添加整篇附件' }));
  await composer.getByText('已把整篇 Markdown 加到会话附件，等待发送。').waitFor(timeout);
  const draft = await chat('readViewState', { sessionId: session.id });
  assert.equal(draft.attachments.length, 1);
  assert.equal(await fs.readFile(draft.attachments[0].path, 'utf8'), longText);
  await screenshot(harnessApp, '02-composer');
  await clickInFrame(composer.getByRole('button', { name: '打开 Study Mate' }));
  await pluginFrame.getByRole('button', { name: '笔记工作台', pressed: true }).waitFor(timeout);
  await pluginFrame.locator('button[data-path="课程/稳定性.md"]').waitFor(timeout);
  assert.deepEqual(await chat('readViewState', { sessionId: session.id }), draft);
  assert.equal(firstRequest, false, '从输入区打开笔记不应启动视频模型');
  report('聊天输入区插入精确选区并保留原草稿，整篇 Markdown 附件逐字匹配');

  await api(`plugins/${pid}/permissions`, 'PUT', {
    workspaceId: '__global__', digest: preview.digest, capability: 'storage:plugin', granted: true, coverFuture: true,
  });
  await openPage();
  const state = await studyPage.evaluate(() => window.studyMate.remote({ action: 'state' }));
  assert.ok(state.interfaces.length, '没有可用的 Study Mate 私有网卡');
  await studyPage.evaluate((address) => window.studyMate.remote({ action: 'enable', address }), state.interfaces[0].address);
  const code = await studyPage.evaluate(async () => (await window.studyMate.remote({ action: 'pair-code' })).pairCode);

  await clickInFrame(pluginFrame.getByRole('button', { name: '视频分析', exact: true }));
  await clickInFrame(pluginFrame.getByRole('button', { name: '用摄像头扫码' }));
  await page.getByRole('button', { name: '允许使用摄像头' }).evaluate((button) => button.click());
  await pluginFrame.locator('#qr-preview[src^="data:image/jpeg"]').waitFor(timeout);
  await clickInFrame(pluginFrame.getByRole('button', { name: '停止扫码' }));
  await pluginFrame.locator('#qr-preview').waitFor({ state: 'hidden', ...timeout });
  report('桌面摄像头流程显示预览并可停止（使用 Electron 测试摄像头）');
  await clickInFrame(pluginFrame.getByText('手动输入连接信息', { exact: true }));
  const codeField = pluginFrame.getByLabel('完整配对连接信息');
  await codeField.fill(JSON.stringify({ ...code, pin: 'invalid-pin' }), timeout);
  await clickInFrame(pluginFrame.getByRole('button', { name: '申请配对' }));
  await pluginFrame.getByText('配对信息无效或已过期', { exact: false }).waitFor(timeout);
  const qrFile = path.join(output, 'video-pairing.png');
  await fs.writeFile(qrFile, await fromStudy('qrcode').toBuffer(JSON.stringify(code), { width: 640 }));
  await pluginFrame.locator('#qr-file').setInputFiles(qrFile);
  await pluginFrame.getByText('等待确认', { exact: true }).waitFor(timeout);
  const pending = await studyPage.evaluate(async () => (await window.studyMate.remote({ action: 'state' })).pending);
  assert.equal(pending.length, 1);
  await studyPage.evaluate((id) => window.studyMate.remote({ action: 'approve', id }), pending[0].id);
  await pluginFrame.getByText('已配对', { exact: false }).waitFor(timeout);
  report('二维码图片完成真实 TLS 视频配对，错误指纹仍被拒绝');

  await openStudyVideo();
  await openPage();
  await pluginFrame.getByRole('button', { name: '视频分析', pressed: true }).waitFor(timeout);
  await pluginFrame.getByRole('option', { name: '离屏验收', exact: false }).waitFor({ state: 'attached', ...timeout });
  assert.match(await pluginFrame.locator('#video').evaluate((select) => select.selectedOptions[0]?.textContent), /离屏验收/);
  assert.equal(firstRequest, false, '打开独立入口不应启动模型请求');
  report('独立侧栏入口自动切换笔记和当前视频，已打开的工作页也能切换');

  await clickInFrame(page.getByText('学习插件验收会话', { exact: true }).first());
  await clickInFrame(composer.getByRole('button', { name: '学习笔记', exact: true }));
  await clickInFrame(composer.getByRole('button', { name: '打开 Study Mate' }));
  await pluginFrame.getByRole('button', { name: '笔记工作台', pressed: true }).waitFor(timeout);
  assert.deepEqual(await chat('readViewState', { sessionId: session.id }), draft);
  report('课程已打开时，输入区入口仍直接进入本地笔记并保留草稿');

  const videoFrame = await openPage();
  await videoFrame.getByRole('button', { name: '视频分析', pressed: true }).waitFor(timeout);
  await videoFrame.getByRole('option', { name: '离屏验收' , exact: false }).waitFor({ state: 'attached', ...timeout });
  await videoFrame.locator('#start').fill('0.5');
  await videoFrame.locator('#end').fill('2.5');
  const foreground = (seek) => studyApp.evaluate(({ webContents }, seek) => {
    const view = webContents.getAllWebContents().find((item) => /\/player\.html(?:\?|$)/.test(item.getURL()));
    if (!view) throw new Error('没有找到 Study Mate 前台播放器页面');
    return view.executeJavaScript(`(() => {
      const video = document.querySelector('video');
      if (${seek}) { video.pause(); video.currentTime = 3.5; }
      return { paused: video.paused, time: video.currentTime };
    })()`);
  }, seek);
  await foreground(true);
  await until(async () => {
    const player = await foreground(false);
    return player.paused && Math.abs(player.time - 3.5) < 0.05;
  }, '前台播放为固定暂停位置');
  const before = await foreground(false);
  await clickInFrame(videoFrame.getByRole('button', { name: '开始后台分析' }));
  await until(() => firstRequest, '视频分析模型请求已开始');
  await clickInFrame(page.getByText('学习插件验收会话', { exact: true }).first());
  await videoFrame.locator('#video-panel').waitFor({ state: 'detached', ...timeout });
  releaseFirst();
  const jobsApi = () => api(`plugins/${pid}/ui-message`, 'POST', {
    slot: 'workspace.pages', slotId: 'study-mate', runId: activePlugin().runId, payload: { type: 'video-list' },
  });
  await until(async () => (await jobsApi()).result?.value?.some((job) => job.status === 'complete'), '离开页面后后台完成', 75_000);
  const reopenedVideoFrame = await openPage();
  await reopenedVideoFrame.getByRole('button', { name: '视频分析', pressed: true }).waitFor(timeout);
  await clickInFrame(reopenedVideoFrame.getByRole('button', { name: '查看结果' }));
  await reopenedVideoFrame.getByText(answer).waitFor(timeout);
  assert.ok(frames > 0, '模型夹具没有收到实际视频图像');
  const after = await foreground(false);
  assert.equal(after.paused, before.paused);
  assert.ok(Math.abs(after.time - before.time) < 0.05, `前台位置变更：${before.time} → ${after.time}`);
  await screenshot(harnessApp, '03-video-analysis');
  report('真实本地视频离屏抽帧，模型收到图像数据，前台播放状态和位置保持一致');

  await reopenedVideoFrame.locator('#start').fill('0.5');
  await reopenedVideoFrame.locator('#end').fill('2.5');
  await reopenedVideoFrame.locator('#question').fill('验收取消');
  await clickInFrame(reopenedVideoFrame.getByRole('button', { name: '开始后台分析' }));
  await until(() => hold, '视频任务进入生成');
  await studyPage.evaluate(() => window.studyMate.closeWeb());
  await clickInFrame(reopenedVideoFrame.getByRole('button', { name: '笔记工作台', exact: true }));
  await reopenedVideoFrame.getByRole('button', { name: '笔记工作台', pressed: true }).waitFor(timeout);
  await openPage();
  await reopenedVideoFrame.getByRole('button', { name: '视频分析', pressed: true }).waitFor(timeout);
  await clickInFrame(reopenedVideoFrame.getByRole('button', { name: '取消分析' }));
  await reopenedVideoFrame.getByText('已取消', { exact: false }).first().waitFor(timeout);
  await openPage();
  await reopenedVideoFrame.getByRole('button', { name: '笔记工作台', pressed: true }).waitFor(timeout);
  report('当前视频关闭后，入口按后台任务是否仍在运行自动回到视频或笔记');
  await openStudyVideo();
  report('生成中的后台任务可以取消');

  await daemon.pluginManager.togglePlugin(pid, false);
  await daemon.pluginManager.togglePlugin(pid, true);
  const restoredFrame = await openPage();
  await clickInFrame(restoredFrame.getByRole('button', { name: '视频分析', exact: true }));
  await clickInFrame(restoredFrame.getByRole('button', { name: '查看结果' }).first());
  await restoredFrame.getByText(answer).waitFor(timeout);
  await studyPage.evaluate(() => window.studyMate.remote({ action: 'disable' }));
  const restartedHost = await studyPage.evaluate((address) => window.studyMate.remote({ action: 'enable', address }), state.interfaces[0].address);
  await clickInFrame(restoredFrame.getByRole('button', { name: '更新连接地址' }));
  await restoredFrame.getByLabel('Study Mate「平板连接」显示的地址和端口').fill(`${restartedHost.address}:${restartedHost.port}`);
  await clickInFrame(restoredFrame.getByRole('button', { name: '重新连接', exact: true }));
  await restoredFrame.getByText('已更新连接地址。', { exact: true }).waitFor(timeout);
  await clickInFrame(restoredFrame.getByRole('button', { name: '查看结果' }).first());
  await restoredFrame.getByText(answer).waitFor(timeout);
  const devices = await studyPage.evaluate(async () => (await window.studyMate.remote({ action: 'state' })).devices);
  await studyPage.evaluate((id) => window.studyMate.remote({ action: 'revoke', id }), devices[0].id);
  await clickInFrame(restoredFrame.getByRole('button', { name: '笔记工作台' }));
  await restoredFrame.locator('button[data-path="课程/稳定性.md"]').waitFor(timeout);
  await fs.appendFile(path.join(vault, '课程/稳定性.md'), '\n实时写入的新段落。\n');
  await clickInFrame(restoredFrame.locator('button[data-path="课程/稳定性.md"]'));
  await restoredFrame.getByText('实时写入的新段落。', { exact: true }).waitFor(timeout);
  await clickInFrame(restoredFrame.getByRole('button', { name: '视频分析', exact: true }));
  await restoredFrame.getByText('授权已失效', { exact: false }).waitFor(timeout);
  report('重载保留本地目录和分析结果，视频授权撤销后本地笔记仍读取磁盘最新内容');
  assert.deepEqual(pageErrors, []);
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: true, checks, frames, pageErrors }, null, 2));
} catch (error) {
  const screens = harnessPage ? await Promise.all(harnessPage.frames().map((frame) => frame.evaluate(() => ({
    title: document.title,
    heading: document.querySelector('h1')?.textContent,
    launchError: document.querySelector('#launch-error')?.textContent,
    notice: document.querySelector('#notice')?.textContent,
    connection: document.querySelector('#connection')?.textContent,
    qrStatus: document.querySelector('#qr-status')?.textContent,
    preview: document.querySelector('#preview')?.innerText.slice(0, 1500),
    composerStatus: document.querySelector('#picker-status')?.textContent,
    chatSession: document.querySelector('#chat-session')?.textContent,
    chatState: document.querySelector('#ask-state')?.textContent,
    chatSubmitDisabled: document.querySelector('#ask-submit')?.disabled,
    askQuestion: document.querySelector('#ask-question')?.value,
    studyMateAskDebug: window.__studyMateAskDebug,
    fetchDebug: window.__studyMateAskDebug,
    selectedSessionId: window.harnessMate?.session?.id,
    registeredSubmitHandler: (() => { const form = document.querySelector('#ask-form'); return typeof form?.onsubmit; })(),
    pickerExpanded: document.querySelector('#toggle')?.getAttribute('aria-expanded'),
    pickerOptions: document.querySelector('#matches')?.options.length,
    videoStatus: document.querySelector('#video-meta')?.textContent,
    videoJobs: document.querySelector('#jobs')?.innerText.slice(0, 1500),
    imageTargets: [...document.querySelectorAll('#preview img')].map((item) => ({
      target: item.dataset.target, hasSource: !!item.getAttribute('src'), width: item.clientWidth, height: item.clientHeight,
    })),
    bridge: typeof window.harnessMate,
    scriptSources: [...document.querySelectorAll('script[data-inlined-from]')].map((item) => item.dataset.inlinedFrom),
  })).catch(() => null))) : [];
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify({ passed: false, checks, frames, pageErrors, screens, error: error.stack }, null, 2));
  throw error;
} finally {
  releaseFirst();
  server.closeAllConnections();
  server.close();
  await Promise.allSettled([harnessApp?.close(), studyApp?.close(), daemon?.stop()]);
}
