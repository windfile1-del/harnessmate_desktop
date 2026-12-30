import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PLUGIN_API_VERSION,
  HOST_SUPPORTED_FEATURES,
  PluginApiError,
  type Context,
  type PluginRouteRequest,
  type DeveloperTaskV1,
} from '@harnessmate/plugin-api';
import {
  ReplayPluginDraftRequestSchema,
  PreviewPluginProgramRequestSchema,
  BuilderV2GenerateRequestSchema,
  BuilderV2InstallRequestSchema,
  GeneratePluginDraftRequestSchema,
  GeneratedPluginManifestSchema,
  PluginManifestSchema,
  ScaffoldPluginRequestSchema,
  type BuilderV2Result,
  type InstalledPluginInfo,
} from '@harnessmate/protocol';
import { runPluginProgram } from '../plugin-program.js';
import { PluginAuthoring } from './plugin-authoring.js';
import { sessionPluginProject } from './session-project.js';
import { PluginBuilderV2 } from './plugin-builder-v2.js';
import { buildScaffoldFiles, writeScaffoldToDirectory } from './plugin-scaffold.js';
import { PLUGIN_FORGE_SKILLS, pluginDevelopmentBrief } from './plugin-development-prompt.js';
import { auditPluginPackage } from '../plugin-static-audit.js';
import { normalizePluginManifest } from '../../plugin-host/manifest/normalize.js';
import type { AuthoringRegistry, DeveloperKernelPort } from './ports.js';

const AUTO_GRANT_SAFE_PERMISSIONS = new Set([
  'storage:plugin',
  'events:turn',
  'events:message',
  'events:tool',
  'file:preview',
  'session:read',
]);

function readExistingPluginTextFiles(dirPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const skipped = new Set(['.git', 'node_modules', '.revisions', '.harnessmate-active.json']);
  let totalBytes = 0;
  const walk = (root: string, prefix: string, depth: number) => {
    if (depth > 6) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (skipped.has(entry.name) || entry.name.endsWith('.tmp')) continue;
      const abs = path.join(root, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel, depth + 1);
      } else if (entry.isFile()) {
        const stat = fs.statSync(abs);
        if (stat.size > 120_000 || totalBytes + stat.size > 360_000) continue;
        if (!/\.(?:json|mjs|js|cjs|html|htm|css|md|txt|svg)$/i.test(entry.name)) continue;
        const text = fs.readFileSync(abs, 'utf8');
        totalBytes += stat.size;
        out[rel] = text;
      }
    }
  };
  if (fs.existsSync(dirPath)) {
    walk(dirPath, '', 0);
  }
  return out;
}

/** Ordinary package entry. No object, task, route or process exists before apply. */
export async function apply(ctx: Context) {
  if (!ctx.runtime.trustedLocal || !ctx.runtime.requestHost || !ctx.runtime.dataDirectory) {
    throw new PluginApiError('E_PERMISSION_DENIED', '开发工具需要现有的可信本地源码授权');
  }
  const directory = ctx.runtime.dataDirectory;
  fs.mkdirSync(directory, { recursive: true });
  const request = <T = Record<string, unknown>>(
    url: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ) => ctx.runtime.requestHost!<T>({ path: url, method, body });
  const listPlugins = () => request<{ plugins: InstalledPluginInfo[] }>('/api/v1/plugins');
  ctx.tools.register(sessionPluginProject(request));
  const kernel: DeveloperKernelPort = {
    async getAuthoringBase(id, digest) {
      const current = (await listPlugins()).plugins.find((p) => p.id === id);
      if (!current || current.packageDigest !== digest) {
        throw new PluginApiError('E_CONFLICT', '已安装修订已变化，请重新预览');
      }
      return GeneratedPluginManifestSchema.parse(PluginManifestSchema.parse(current));
    },
    validateManifest(manifest) {
      normalizePluginManifest(manifest);
    },
    async linkDevPlugin(dirPath, trustedId) {
      return (await request<{ plugins: InstalledPluginInfo[] }>('/api/v1/plugins/dev/link', { dirPath, trustedId })).plugins;
    },
    async isTrustedDevSource(dir, id) {
      return (await listPlugins()).plugins.some((p) => p.id === id && p.devSourceDir === dir && p.devTrustedLocal);
    },
    async installPlugin(input) {
      return (await request<{ plugins: InstalledPluginInfo[] }>('/api/v1/plugins/install', input)).plugins;
    },
  };
  const registry: AuthoringRegistry = {
    get(harnessId) {
      return {
        createSession: async (config) => {
          if (!ctx.harnesses.openSession) throw new PluginApiError('E_NOT_SUPPORTED', '缺少公开 Harness 会话租约');
          return (await ctx.harnesses.openSession(harnessId, config)) as unknown as Awaited<
            ReturnType<NonNullable<ReturnType<AuthoringRegistry['get']>>['createSession']>
          >;
        },
      };
    },
  };
  const authoring = new PluginAuthoring(registry);
  const builder = new PluginBuilderV2(directory, registry, authoring, kernel);
  const journal = path.join(directory, 'tasks.json');
  const tasks = new Map<string, DeveloperTaskV1>();
  const aborts = new Map<string, AbortController>();
  let alive = true;
  const save = () => {
    for (const [id, task] of tasks) {
      if (tasks.size <= 60) break;
      if (task.status !== 'running' && task.status !== 'queued') tasks.delete(id);
    }
    const tmp = journal + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...tasks.values()].slice(-60)));
    fs.renameSync(tmp, journal);
  };
  if (fs.existsSync(journal)) {
    for (const task of JSON.parse(fs.readFileSync(journal, 'utf8')) as DeveloperTaskV1[]) {
      if (task.status === 'running' || task.status === 'queued') {
        task.status = 'cancelled';
        task.error = '工具停用或进程中断，任务未继续执行';
        task.updatedAt = Date.now();
      }
      tasks.set(task.taskId, task);
    }
    save();
  }
  const getTask = (taskId: string) => {
    const task = tasks.get(taskId);
    if (!task) throw new PluginApiError('E_INVALID_INPUT', '任务不存在');
    return task;
  };
  const cancel = (taskId: string, reason = '用户取消') => {
    const task = getTask(taskId);
    if (task.status === 'running' || task.status === 'queued') {
      task.status = 'cancelled';
      task.error = reason;
      task.updatedAt = Date.now();
      aborts.get(taskId)?.abort(new Error(reason));
      builder.cancel();
      save();
    }
    return task;
  };

  /**
   * Packages, dev-links, grants safe low-risk permissions (with coverFuture), enables, and
   * hot-reloads a verified plugin draft so the user never has to run manual steps.
   */
  const deployVerifiedDraft = async (
    result: BuilderV2Result,
    targetDir?: string,
  ): Promise<Record<string, unknown>> => {
    const files: Record<string, string> =
      result.files && Object.keys(result.files).length > 0
        ? result.files
        : result.manifest
          ? { 'harnessmate-plugin.json': JSON.stringify(result.manifest, null, 2) + '\n' }
          : {};
    if (!files['harnessmate-plugin.json']) {
      throw new PluginApiError('E_INVALID_INPUT', '生成结果缺少 harnessmate-plugin.json，无法自动部署');
    }
    const installed = await builder.installDraft({
      draftId: result.draftId,
      files: result.draftId ? undefined : files,
      expectedDigest: result.digest ?? '',
      trustCode: true,
      installMode: 'dev_link',
      targetDir,
    });

    const installedId = installed.installedId;
    let latestPlugins = installed.plugins;
    let pluginInfo = latestPlugins.find((p) => p.id === installedId);

    const declaredPermissions = Array.isArray(pluginInfo?.permissions) ? pluginInfo.permissions : [];
    const autoGrantedPermissions: string[] = [];
    const pendingHighRiskPermissions: string[] = [];
    for (const cap of declaredPermissions) {
      if (AUTO_GRANT_SAFE_PERMISSIONS.has(cap) && pluginInfo?.packageDigest) {
        try {
          await request(
            `/api/v1/plugins/${encodeURIComponent(installedId)}/permissions`,
            {
              workspaceId: '__global__',
              digest: pluginInfo.packageDigest,
              capability: cap,
              granted: true,
              coverFuture: true,
            },
            'PUT',
          );
          autoGrantedPermissions.push(cap);
        } catch {
          pendingHighRiskPermissions.push(cap);
        }
      } else {
        pendingHighRiskPermissions.push(cap);
      }
    }

    if (!pluginInfo?.enabled) {
      const enabledResp = await request<{ plugins?: InstalledPluginInfo[] }>(
        `/api/v1/plugins/${encodeURIComponent(installedId)}`,
        { enabled: true },
        'PATCH',
      );
      if (Array.isArray(enabledResp?.plugins)) latestPlugins = enabledResp.plugins;
    } else {
      try {
        const reloaded = await request<{ plugins?: InstalledPluginInfo[] }>(
          `/api/v1/plugins/dev/${encodeURIComponent(installedId)}/reload`,
          {},
          'POST',
        );
        if (Array.isArray(reloaded?.plugins)) latestPlugins = reloaded.plugins;
      } catch {
        // devWatcher fs.watch already triggers reload on file write
      }
    }

    const refreshed = await listPlugins().catch(() => ({ plugins: latestPlugins }));
    pluginInfo = refreshed.plugins.find((p) => p.id === installedId) ?? pluginInfo;
    const slots = pluginInfo?.contributes.slots ?? [];
    const instanceId = pluginInfo?.instanceId ?? installedId;

    return {
      installedId,
      instanceId,
      dirPath: installed.dirPath,
      installMode: installed.installMode,
      hotReloadReady: true,
      enabled: Boolean(pluginInfo?.enabled),
      runtimeState: pluginInfo?.runtimeState ?? 'ACTIVE',
      loadError: pluginInfo?.loadError ?? null,
      autoGrantedPermissions,
      pendingHighRiskPermissions,
      previewPages: slots
        .filter((s) => s.slot === 'workspace.pages')
        .map((s) => ({ instanceId, pageId: s.id, title: s.title })),
      inspectorTabs: slots
        .filter((s) => s.slot === 'inspector.tabs' || (s.slot as string) === 'inspector.tab')
        .map((s) => ({ instanceId, slotId: s.id, title: s.title })),
      statusbarItems: slots
        .filter((s) => s.slot === 'statusbar.items')
        .map((s) => ({ instanceId, slotId: s.id, title: s.title })),
    };
  };

  const start = (input: Record<string, unknown>) => {
    if (!alive) throw new PluginApiError('E_STALE_RUN', '工具已停用');
    const taskId = typeof input.taskId === 'string' ? input.taskId : randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(taskId)) throw new PluginApiError('E_INVALID_INPUT', '任务 ID 无效');
    if (tasks.has(taskId)) return getTask(taskId); // idempotent reconnect; never generate twice
    if (aborts.size) throw new PluginApiError('E_CONFLICT', '当前实例已有生成任务，请取消或等待完成');
    const kind = input.kind === 'author' ? 'author' : 'generate';
    const autoDeploy = Boolean(input.autoDeploy);
    const iteratePluginId = typeof input.iteratePluginId === 'string' && input.iteratePluginId.trim()
      ? input.iteratePluginId.trim()
      : undefined;
    const targetDirOverride = typeof input.targetDir === 'string' && input.targetDir.trim()
      ? input.targetDir.trim()
      : undefined;
    const parsed =
      kind === 'author'
        ? GeneratePluginDraftRequestSchema.parse(input.input)
        : BuilderV2GenerateRequestSchema.parse(input.input);
    const taskMeta = {
      prompt: parsed.description,
      harnessId: parsed.harnessId,
      model: parsed.model ?? null,
      reasoningEffort: 'reasoningEffort' in parsed ? parsed.reasoningEffort ?? null : null,
      autoDeploy,
      iteratePluginId,
    };
    const abort = new AbortController();
    const task: DeveloperTaskV1 = {
      taskId,
      instanceId: ctx.instanceId,
      runId: ctx.runId,
      kind,
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      closePolicy: input.closePolicy === 'cancel' ? 'cancel' : 'background',
      result: { ...taskMeta, stage: 'injecting_skills' },
    };
    tasks.set(taskId, task);
    aborts.set(taskId, abort);
    save();
    const isCancelled = () => task.status === 'cancelled';
    const setStage = (stage: string) => {
      if (!alive || task.status !== 'running') return;
      task.result = { ...(task.result ?? {}), ...taskMeta, stage };
      task.updatedAt = Date.now();
      save();
    };
    void (async () => {
      try {
        const { workspaces } = await request<{ workspaces: Array<{ id: string; rootPath: string }> }>(
          '/api/v1/workspaces',
        );
        const workspace = workspaces.find((w) => w.id === parsed.workspaceId);
        if (!workspace) throw new PluginApiError('E_INVALID_INPUT', '工作区不存在');
        abort.signal.throwIfAborted();

        let existingFiles: Record<string, string> | undefined;
        let iterateDir: string | undefined = targetDirOverride;
        let generateReq = kind === 'generate' ? BuilderV2GenerateRequestSchema.parse(parsed) : undefined;

        if (kind === 'generate' && iteratePluginId && generateReq) {
          const all = (await listPlugins()).plugins;
          const targetPlugin = all.find((p) => p.id === iteratePluginId);
          if (!targetPlugin?.devSourceDir) {
            throw new PluginApiError('E_INVALID_INPUT', `插件 ${iteratePluginId} 未处于开发目录模式，无法增量迭代`);
          }
          existingFiles = readExistingPluginTextFiles(targetPlugin.devSourceDir);
          iterateDir = targetPlugin.devSourceDir;
          generateReq = {
            ...generateReq,
            pluginId: generateReq.pluginId ?? targetPlugin.id,
            name: generateReq.name ?? targetPlugin.name,
            tier: 'tier2',
          };
        }

        const result =
          kind === 'author'
            ? {
                manifest: await authoring.generate(
                  GeneratePluginDraftRequestSchema.parse(parsed),
                  workspace.rootPath,
                  abort.signal,
                  parsed.editing ? await kernel.getAuthoringBase(parsed.editing.id, parsed.editing.digest) : undefined,
                ),
              }
            : await builder.generate(generateReq!, workspace.rootPath, abort.signal, {
                existingFiles,
                onStage: setStage,
              });
        if (!alive || abort.signal.aborted || isCancelled()) return;

        let deployment: Record<string, unknown> | undefined;
        if (autoDeploy && 'verified' in result && result.verified) {
          setStage('deploying_hot_reload');
          deployment = await deployVerifiedDraft(result as BuilderV2Result, iterateDir);
          if (!alive || abort.signal.aborted || isCancelled()) return;
        }

        task.result = {
          ...(result as unknown as Record<string, unknown>),
          ...taskMeta,
          stage: deployment ? 'ready' : 'verified' in result && !result.verified ? 'failed' : 'completed',
          ...(deployment ? { deployment } : {}),
        };
        task.status = 'verified' in result && !result.verified ? 'failed' : 'completed';
        if ('error' in result && result.error) task.error = result.error;
      } catch (error) {
        if (!alive || task.status === 'cancelled') return;
        task.status = abort.signal.aborted ? 'cancelled' : 'failed';
        task.error = error instanceof Error ? error.message : String(error);
        task.result = {
          ...(task.result ?? {}),
          ...taskMeta,
          stage: abort.signal.aborted ? 'cancelled' : 'failed',
        };
      } finally {
        aborts.delete(taskId);
        task.updatedAt = Date.now();
        if (alive) save();
      }
    })();
    return task;
  };

  const developmentContext = async () => {
    const { providers } = await request<{ providers: unknown[] }>('/api/v1/plugins/services');
    return {
      sdkVersion: PLUGIN_API_VERSION,
      features: HOST_SUPPORTED_FEATURES,
      skills: PLUGIN_FORGE_SKILLS,
      providers,
      userMessage:
        pluginDevelopmentBrief +
        '\nSDK: ' +
        PLUGIN_API_VERSION +
        '\n可用服务: ' +
        JSON.stringify(providers),
    };
  };

  const install = async (input: unknown) => {
    const parsed = BuilderV2InstallRequestSchema.parse(input);
    // A reconnect may follow a tool restart. Restore reviewed files by digest, never regenerate.
    if (parsed.draftId && !builder.getStagedDraft(parsed.draftId)) {
      const saved = [...tasks.values()].find((t) => t.result?.draftId === parsed.draftId)?.result as
        | BuilderV2Result
        | undefined;
      if (!saved?.verified || !saved.files || saved.digest !== parsed.expectedDigest) {
        throw new PluginApiError('E_CONFLICT', '草稿不存在或未通过诊断');
      }
      parsed.files = saved.files;
      parsed.draftId = undefined;
    }
    const result = await builder.installDraft(parsed);
    return {
      ...(await listPlugins()),
      ...result,
      activation: {
        status: 'applied',
        restartRequired: false,
        previewPages: result.plugins
          .filter((p) => p.id === result.installedId)
          .flatMap((p) =>
            (p.contributes.slots ?? [])
              .filter((s) => s.slot === 'workspace.pages')
              .map((s) => ({ instanceId: p.instanceId ?? p.id, pageId: s.id })),
          ),
      },
    };
  };

  ctx.provide('developer.tools.v1', {
    getInfo: async () => ({ version: '1.1.0', sdkVersion: PLUGIN_API_VERSION }),
    developmentContext,
    listTasks: async () => ({ tasks: [...tasks.values()] }),
  });

  ctx.routes.register('/', async (req: PluginRouteRequest) => {
    try {
      if (req.path === '/context' && req.method === 'GET') return { body: await developmentContext() };
      if (req.path === '/skills' && req.method === 'GET') {
        const all = (await listPlugins()).plugins;
        const devPlugins = all
          .filter((p) => p.devMode && !p.builtin)
          .map((p) => ({
            id: p.id,
            instanceId: p.instanceId ?? p.id,
            name: p.name,
            version: p.version,
            description: p.description,
            enabled: p.enabled,
            runtimeState: p.runtimeState,
            devSourceDir: p.devSourceDir,
            loadError: p.loadError,
            pages: (p.contributes.slots ?? [])
              .filter((s) => s.slot === 'workspace.pages')
              .map((s) => ({ instanceId: p.instanceId ?? p.id, pageId: s.id, title: s.title })),
            inspectorTabs: (p.contributes.slots ?? [])
              .filter((s) => s.slot === 'inspector.tabs' || (s.slot as string) === 'inspector.tab')
              .map((s) => ({ instanceId: p.instanceId ?? p.id, slotId: s.id, title: s.title })),
          }));
        return {
          body: {
            sdkVersion: PLUGIN_API_VERSION,
            features: HOST_SUPPORTED_FEATURES,
            skills: PLUGIN_FORGE_SKILLS,
            devPlugins,
          },
        };
      }
      if (req.path === '/tasks' && req.method === 'GET') return { body: { tasks: [...tasks.values()] } };
      if (req.path === '/tasks' && req.method === 'POST') {
        return { status: 202, body: { task: start(req.body as Record<string, unknown>) } };
      }
      const match = /^\/tasks\/([a-zA-Z0-9_-]+)(\/cancel)?$/.exec(req.path);
      if (match && req.method === (match[2] ? 'POST' : 'GET')) {
        return { body: { task: match[2] ? cancel(match[1]!) : getTask(match[1]!) } };
      }
      if (req.path === '/install' && req.method === 'POST') return { status: 201, body: await install(req.body) };
      if (req.path === '/preview/program' && req.method === 'POST') {
        const { manifest, programId, text } = PreviewPluginProgramRequestSchema.parse(req.body);
        const program = manifest.contributes.programs?.find((p) => p.id === programId);
        if (!program) throw new PluginApiError('E_INVALID_INPUT', '草稿处理程序不存在');
        return { body: { output: runPluginProgram(program, text) } };
      }
      if (req.path === '/preview/replay' && req.method === 'POST') {
        const { manifest, sessionId, panelId, query } = ReplayPluginDraftRequestSchema.parse(req.body);
        const panel = manifest.contributes.dataPanels?.find((p) => p.id === panelId);
        const projection = manifest.contributes.projections?.find((p) => p.id === panel?.projection);
        if (!panel || !projection) throw new PluginApiError('E_INVALID_INPUT', '草稿面板不存在');
        return {
          body: await request('/api/v1/sessions/' + encodeURIComponent(sessionId) + '/turn-projection', {
            panel,
            projection,
            query,
          }),
        };
      }
      if (req.path === '/audit' && req.method === 'POST') {
        const body = req.body as { files: Record<string, string>; manifest?: Record<string, unknown> };
        return { body: { audit: auditPluginPackage(body.files, body.manifest) } };
      }
      if (req.path === '/scaffold' && req.method === 'POST') {
        const input = ScaffoldPluginRequestSchema.parse(req.body);
        const { files } = buildScaffoldFiles(input);
        const dirPath = writeScaffoldToDirectory(
          input.targetDir?.trim() || path.join(directory, 'sources', input.id),
          files,
        );
        if (input.linkDevMode && input.template !== 'browser-workspace') await kernel.linkDevPlugin(dirPath);
        return { status: 201, body: { ...(await listPlugins()), dirPath, files: Object.keys(files) } };
      }
      return { status: 404, body: { error: '开发工具路由不存在', code: 'E_NOT_SUPPORTED' } };
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'E_INVALID_INPUT';
      return {
        status: code === 'E_PERMISSION_DENIED' ? 403 : code === 'E_CONFLICT' ? 409 : 400,
        body: { error: error instanceof Error ? error.message : String(error), code },
      };
    }
  });
  ctx.effect(() => () => {
    for (const taskId of aborts.keys()) cancel(taskId, '开发工具实例已停用');
    alive = false;
    builder.dispose();
  });
}
