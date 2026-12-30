import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { UploadAttachmentRequestSchema } from '@harnessmate/protocol';
import { AttachmentService, inferMimeType } from '../../core/attachment-service.js';
import type { SessionManager } from '../../core/session-manager.js';
import { renderLegacyFilePreview } from '../../plugin-host/compat/legacy-compat.js';
import type { PluginManager } from '../../plugins/plugin-manager.js';
import { getRequestPrincipal, isLoopbackAddress } from '../auth.js';
import {
  httpStatusForPluginError,
  resolveSessionAttachmentsService,
  resolveWorkspaceFilesService,
  resolveWorkspaceRulesService,
  unwrapPeerServiceResult,
  type WorkspaceFilePreview,
} from '../../core/w1-service-helpers.js';

export interface FilesAttachmentsRulesCompatDeps {
  pluginManager: PluginManager;
  sessionManager: SessionManager;
  attachmentsRoot: string;
}

const PREVIEW_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
};

const TEXT_PREVIEW_EXTS = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.json', '.jsonl', '.yaml', '.yml', '.xml',
  '.csv', '.tsv', '.log', '.ini', '.toml', '.conf', '.cfg', '.env', '.ts', '.tsx',
  '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.go', '.java', '.kt', '.cs', '.c',
  '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less', '.sql', '.sh', '.bash',
  '.zsh', '.ps1', '.psm1', '.bat', '.cmd', '.vue', '.svelte', '.php', '.rb',
  '.swift', '.lua', '.r', '.diff', '.patch', '.gitignore', '.editorconfig',
]);
const TEXT_PREVIEW_BASENAMES = new Set(['readme', 'license', 'makefile', 'dockerfile', 'agents.md', 'gemini.md']);
const STREAM_MEDIA_EXTS = new Set([
  '.mp4', '.m4v', '.webm', '.mov', '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac',
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.ico',
]);
const MAX_LOCAL_TEXT_BYTES = 512 * 1024;
const MAX_STATIC_PREVIEW_BYTES = 12 * 1024 * 1024;
const MAX_MEDIA_PREVIEW_BYTES = 512 * 1024 * 1024;

type LocalPreviewKind = 'html' | 'video' | 'audio' | 'image' | 'pdf' | 'text' | 'binary';

function classifyPreviewKind(filePath: string): LocalPreviewKind {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm' || ext === '.svg') return 'html';
  if (ext === '.mp4' || ext === '.m4v' || ext === '.webm' || ext === '.mov') return 'video';
  if (ext === '.mp3' || ext === '.wav' || ext === '.ogg' || ext === '.m4a' || ext === '.flac' || ext === '.aac') return 'audio';
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp' || ext === '.bmp' || ext === '.ico' || ext === '.avif') return 'image';
  if (ext === '.pdf') return 'pdf';
  if (TEXT_PREVIEW_EXTS.has(ext) || TEXT_PREVIEW_BASENAMES.has(base)) return 'text';
  return 'binary';
}

function isLocalDesktopRequest(request: { socket: { remoteAddress?: string } }): boolean {
  return getRequestPrincipal(request)?.kind === 'local' && isLoopbackAddress(request.socket.remoteAddress);
}

function parseLocalPathInput(raw: string, cwd: string): {
  ok: true;
  absolutePath: string;
  relativePath: string;
  outsideWorkspace: boolean;
  line?: number;
  endLine?: number;
} | { ok: false; error: string } {
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > 4096 || cleaned.includes('\0')) {
    return { ok: false, error: '无效路径' };
  }
  let line: number | undefined;
  let endLine: number | undefined;
  if (/^file:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'file:' || (parsed.host && parsed.host.toLowerCase() !== 'localhost')) {
        return { ok: false, error: '不支持远程网络文件链接' };
      }
      const lineMatch = /^#L(\d+)(?:-L?(\d+))?$/i.exec(parsed.hash);
      if (lineMatch) {
        line = Number(lineMatch[1]);
        if (lineMatch[2]) endLine = Number(lineMatch[2]);
      }
      cleaned = decodeURIComponent(parsed.pathname);
      if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(cleaned)) {
        cleaned = cleaned.slice(1);
      }
    } catch {
      return { ok: false, error: '无法解析 file:// 路径' };
    }
  } else {
    const lineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(cleaned);
    if (lineMatch) {
      line = Number(lineMatch[1]);
      if (lineMatch[2]) endLine = Number(lineMatch[2]);
      cleaned = cleaned.slice(0, lineMatch.index);
    }
    if (process.platform === 'win32' && /^\/[a-z]:[\\/]/i.test(cleaned)) {
      cleaned = cleaned.slice(1);
    }
  }
  if (/^[/\\]{2}/.test(cleaned) || /^\\\\[.?]\\/.test(cleaned)) {
    return { ok: false, error: '不支持网络或设备路径' };
  }
  const workspaceRoot = path.resolve(cwd);
  const absolutePath = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(workspaceRoot, cleaned);
  const rel = path.relative(workspaceRoot, absolutePath);
  const outsideWorkspace = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  const relativePath = outsideWorkspace ? absolutePath.replace(/\\/g, '/') : rel.replace(/\\/g, '/');
  return {
    ok: true,
    absolutePath,
    relativePath,
    outsideWorkspace,
    ...(line && Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    ...(endLine && Number.isSafeInteger(endLine) && endLine > 0 ? { endLine } : {}),
  };
}

function readLocalTextTruncated(realTarget: string, maxBytes: number): { content: string; truncated: boolean; sizeBytes: number } {
  const fd = fs.openSync(realTarget, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const readLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const bytesRead = readLen > 0 ? fs.readSync(fd, buf, 0, readLen, 0) : 0;
    return {
      content: buf.subarray(0, bytesRead).toString('utf-8'),
      truncated: stat.size > maxBytes,
      sizeBytes: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function sendPreviewStream(
  request: { headers: { range?: string } },
  reply: {
    code(status: number): typeof reply;
    header(name: string, value: string | number): typeof reply;
    type(mime: string): typeof reply;
    send(payload: unknown): unknown;
  },
  realTarget: string,
  stat: fs.Stats,
): unknown {
  const ext = path.extname(realTarget).toLowerCase();
  const isMedia = STREAM_MEDIA_EXTS.has(ext);
  const maxBytes = isMedia ? MAX_MEDIA_PREVIEW_BYTES : MAX_STATIC_PREVIEW_BYTES;
  if (stat.size > maxBytes) {
    return reply.code(413).send({
      error: isMedia ? 'Preview media exceeds 512MB limit' : 'Preview file exceeds 12MB limit',
    });
  }
  const mime = PREVIEW_MIME[ext] ?? inferMimeType(realTarget);
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Accept-Ranges', 'bytes');

  const rawRange = request.headers.range;
  if (typeof rawRange === 'string' && rawRange.trim()) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rawRange.trim());
    if (!m || (!m[1] && !m[2]) || stat.size === 0) {
      reply.header('Content-Range', `bytes */${stat.size}`);
      return reply.code(416).send('');
    }
    let start: number;
    let end: number;
    if (!m[1]) {
      const suffix = Number(m[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) {
        reply.header('Content-Range', `bytes */${stat.size}`);
        return reply.code(416).send('');
      }
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= stat.size) {
      reply.header('Content-Range', `bytes */${stat.size}`);
      return reply.code(416).send('');
    }
    reply.code(206);
    reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    reply.header('Content-Length', end - start + 1);
    reply.type(mime);
    return reply.send(fs.createReadStream(realTarget, { start, end }));
  }

  reply.header('Content-Length', stat.size);
  reply.type(mime);
  return reply.send(fs.createReadStream(realTarget));
}

export function registerFilesAttachmentsRulesCompatRoutes(
  app: FastifyInstance,
  deps: FilesAttachmentsRulesCompatDeps,
): void {
  const { pluginManager, sessionManager, attachmentsRoot } = deps;
  const legacyHistoricalReader = new AttachmentService(attachmentsRoot);

  app.post('/api/v1/sessions/:id/attachments', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) {
      return reply.code(404).send({ error: 'Session not found' });
    }
    const parsed = UploadAttachmentRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid attachment' });
    }
    try {
      // Zero-copy local file/directory reference: restricted to loopback desktop client.
      if (parsed.data.kind === 'file_ref' && parsed.data.sourcePath && !parsed.data.dataBase64) {
        if (getRequestPrincipal(request)?.kind !== 'local' || !isLoopbackAddress(request.socket.remoteAddress)) {
          return reply.code(403).send({ error: '仅限本机桌面端添加本地文件路径引用' });
        }
        const resolved = path.resolve(parsed.data.sourcePath);
        if (parsed.data.sourcePath.includes('\0') || !path.isAbsolute(parsed.data.sourcePath)) {
          return reply.code(400).send({ error: '本地文件引用需要有效的绝对路径' });
        }
        const { instanceId, legacy } = resolveSessionAttachmentsService(pluginManager, {
          workspaceId: session.workspaceId,
          sessionId: session.id,
        });
        if (legacy && typeof (legacy as unknown as AttachmentService).saveSessionAttachment === 'function') {
          const attachment = (legacy as unknown as AttachmentService).saveSessionAttachment(id, parsed.data);
          return reply.code(201).send({ attachment, instanceId });
        }
        if (!fs.existsSync(resolved)) {
          return reply.code(404).send({ error: `找不到本地文件：${resolved}` });
        }
        const stat = fs.statSync(resolved);
        const isDir = stat.isDirectory();
        return reply.code(201).send({
          attachment: {
            id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            kind: 'file_ref',
            name: path.basename(resolved) || resolved,
            path: resolved,
            mimeType: isDir ? 'inode/directory' : parsed.data.mimeType ?? inferMimeType(resolved),
            sizeBytes: isDir ? 0 : stat.size,
          },
          instanceId,
        });
      }
      const { instanceId, peer, legacy } = resolveSessionAttachmentsService(pluginManager, {
        workspaceId: session.workspaceId,
        sessionId: session.id,
      });
      if (legacy && typeof (legacy as unknown as AttachmentService).saveSessionAttachment === 'function') {
        const attachment = (legacy as unknown as AttachmentService).saveSessionAttachment(id, parsed.data);
        return reply.code(201).send({ attachment, instanceId });
      }
      if (peer) {
        const res = unwrapPeerServiceResult(
          await peer.save({
            sessionId: id,
            workspaceId: session.workspaceId,
            name: parsed.data.name,
            mimeType: parsed.data.mimeType ?? 'application/octet-stream',
            base64: parsed.data.dataBase64 ?? '',
          }),
        );
        return reply.code(201).send({ attachment: res.attachment, instanceId });
      }
      return reply.code(409).send({ error: '附件服务不可用', code: 'E_SERVICE_UNAVAILABLE' });
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/attachments/:sessionId/:filename', async (request, reply) => {
    const { sessionId, filename } = request.params as { sessionId: string; filename: string };
    const session = await sessionManager.getSessionAsync(sessionId);

    // 1. Try active resolved session.attachments.v1 provider first
    try {
      const { peer, legacy } = resolveSessionAttachmentsService(pluginManager, {
        workspaceId: session?.workspaceId,
        sessionId,
      });
      if (legacy && typeof (legacy as unknown as AttachmentService).resolveAttachmentFile === 'function') {
        const p = (legacy as unknown as AttachmentService).resolveAttachmentFile(sessionId, filename);
        if (p) {
          reply.header('Content-Type', inferMimeType(p));
          reply.header('Cache-Control', 'private, max-age=3600');
          return reply.send(fs.createReadStream(p));
        }
      } else if (peer && typeof peer.resolveRead === 'function') {
        const res = await peer.resolveRead({ sessionId, filename });
        if (res.ok && res.value.filePath && fs.existsSync(res.value.filePath)) {
          reply.header('Content-Type', res.value.mimeType || inferMimeType(res.value.filePath));
          reply.header('Cache-Control', 'private, max-age=3600');
          return reply.send(fs.createReadStream(res.value.filePath));
        }
      }
    } catch {
      // Fall through to legacy read-only attachment fallback so historical attachments remain readable
    }

    // 2. Legacy historical read-only storage lookup (e.g., older files or when switched/disabled)
    const fallbackPath = legacyHistoricalReader.resolveAttachmentFile(sessionId, filename);
    if (!fallbackPath) {
      return reply.code(404).send({ error: 'Attachment not found' });
    }
    reply.header('Content-Type', inferMimeType(fallbackPath));
    reply.header('Cache-Control', 'private, max-age=3600');
    return reply.send(fs.createReadStream(fallbackPath));
  });

  async function readSessionFileFromPlugin(
    sessionId: string,
    workspaceId: string,
    cwd: string,
    filePath: string,
    explicitInstanceId?: string,
    line?: number,
  ): Promise<WorkspaceFilePreview> {
    const { peer, legacy } = resolveWorkspaceFilesService(pluginManager, {
      workspaceId,
      sessionId,
      explicitInstanceId,
    });
    if (peer) {
      return unwrapPeerServiceResult(
        await peer.read({ workspaceId, cwd, path: filePath, line }),
      );
    }
    if (legacy?.read) {
      return await legacy.read(cwd, filePath);
    }
    throw Object.assign(new Error('工作区文件读取服务不可用'), { code: 'E_SERVICE_UNAVAILABLE' });
  }

  app.get('/api/v1/sessions/:id/files', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = request.query as { q?: string; instanceId?: string };
    try {
      const { instanceId, peer, legacy } = resolveWorkspaceFilesService(pluginManager, {
        workspaceId: session.workspaceId,
        sessionId: session.id,
        explicitInstanceId: q.instanceId || undefined,
      });
      if (peer) {
        const res = unwrapPeerServiceResult(
          await peer.search({ workspaceId: session.workspaceId, cwd: session.cwd, query: q.q ?? '', limit: 120 }),
        );
        return { files: res.files, instanceId };
      }
      if (legacy?.search) {
        const files = await legacy.search(session.cwd, q.q ?? '', 120);
        return { files, instanceId };
      }
      return reply.code(409).send({ error: '工作区文件搜索服务不可用', code: 'E_SERVICE_UNAVAILABLE' });
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 409);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/sessions/:id/file-content', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = request.query as { path?: string; instanceId?: string };
    if (!q.path) return reply.code(400).send({ error: 'Missing path parameter' });
    try {
      const file = await readSessionFileFromPlugin(
        session.id,
        session.workspaceId,
        session.cwd,
        q.path,
        q.instanceId || undefined,
      );
      return {
        relativePath: file.relativePath,
        content: file.content,
        truncated: file.truncated,
        sizeBytes: file.sizeBytes,
      };
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  async function serveWorkspaceRawFile(
    request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
    sessionCwd: string,
    requestedPath: string,
  ) {
    const rootReal = fs.realpathSync(sessionCwd);
    const cleaned = requestedPath.replace(/^\/+/, '');
    const candidate = path.isAbsolute(requestedPath)
      ? requestedPath
      : path.resolve(rootReal, cleaned);
    if (!fs.existsSync(candidate)) {
      return reply.code(404).send({ error: 'File not found' });
    }
    let targetReal = fs.realpathSync(candidate);
    let stat = fs.statSync(targetReal);
    if (stat.isDirectory()) {
      const idxHtml = path.join(targetReal, 'index.html');
      if (fs.existsSync(idxHtml) && fs.statSync(idxHtml).isFile()) {
        targetReal = fs.realpathSync(idxHtml);
        stat = fs.statSync(targetReal);
      } else {
        return reply.code(400).send({ error: 'Target is a directory' });
      }
    }
    const rel = path.relative(rootReal, targetReal);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return reply.code(403).send({ error: 'Path escapes workspace root' });
    }
    if (!stat.isFile()) {
      return reply.code(400).send({ error: 'Target is not a file' });
    }
    const ext = path.extname(targetReal).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.htm': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.cjs': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.map': 'application/json; charset=utf-8',
      '.wasm': 'application/wasm',
      '.svg': 'image/svg+xml; charset=utf-8',
      '.xml': 'application/xml; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.csv': 'text/csv; charset=utf-8',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.ttf': 'font/ttf',
      '.otf': 'font/otf',
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.ogv': 'video/ogg',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.ogg': 'audio/ogg',
      '.m4a': 'audio/mp4',
      '.flac': 'audio/flac',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.avif': 'image/avif',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
      '.pdf': 'application/pdf',
    };
    const contentType = mimeMap[ext] ?? inferMimeType(targetReal);
    reply.header('Content-Type', contentType);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');

    const rangeHeader = request.headers.range;
    if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const [startStr, endStr] = rangeHeader.slice(6).split('-');
      const start = startStr ? Number.parseInt(startStr, 10) : 0;
      const end = endStr ? Number.parseInt(endStr, 10) : stat.size - 1;
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end >= stat.size ||
        start > end
      ) {
        reply.header('Content-Range', `bytes */${stat.size}`);
        return reply.code(416).send();
      }
      reply.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      reply.header('Content-Length', String(end - start + 1));
      return reply.code(206).send(fs.createReadStream(targetReal, { start, end }));
    }

    reply.header('Content-Length', String(stat.size));
    return reply.send(fs.createReadStream(targetReal));
  }

  app.get('/api/v1/sessions/:id/file-raw', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = request.query as { path?: string };
    if (typeof q.path !== 'string' || !q.path.trim()) {
      return reply.code(400).send({ error: 'Missing path parameter' });
    }
    try {
      return await serveWorkspaceRawFile(request, reply, session.cwd, q.path);
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/sessions/:id/site/*', async (request, reply) => {
    const params = request.params as { id: string; '*'?: string };
    const session = await sessionManager.getSessionAsync(params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const wildPath = typeof params['*'] === 'string' ? params['*'] : '';
    if (!wildPath.trim()) {
      return reply.code(400).send({ error: 'Missing site file path' });
    }
    try {
      return await serveWorkspaceRawFile(request, reply, session.cwd, wildPath);
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/sessions/:id/file-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = request.query as { path?: string; line?: string; instanceId?: string };
    if (typeof q.path !== 'string' || !q.path) return reply.code(400).send({ error: 'Missing path parameter' });
    reply.header('Cache-Control', 'no-store');
    const line = Number(q.line);
    try {
      const file = await readSessionFileFromPlugin(
        session.id,
        session.workspaceId,
        session.cwd,
        q.path,
        q.instanceId || undefined,
        Number.isSafeInteger(line) && line > 0 ? line : undefined,
      );
      if (!pluginManager.filePreviewProviderId) return { preview: null };
      const preview = await renderLegacyFilePreview(pluginManager, session.workspaceId, {
        ...file,
        version: 1,
        ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
      });
      return { preview };
    } catch (error) {
      const mapped = httpStatusForPluginError(error, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/sessions/:id/resolve-local-path', async (request, reply) => {
    if (!isLocalDesktopRequest(request)) {
      return reply.code(403).send({ error: '仅限本机桌面端解析本地路径' });
    }
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session || session.importMode === 'mirror') {
      return reply.code(404).send({ error: 'Session unavailable' });
    }
    const q = request.query as { path?: string };
    if (typeof q.path !== 'string' || !q.path.trim()) {
      return reply.code(400).send({ error: 'Missing path parameter' });
    }
    const parsed = parseLocalPathInput(q.path, session.cwd);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    reply.header('Cache-Control', 'no-store');
    let exists = false;
    let isFile = false;
    let isDirectory = false;
    let resolvedPath = parsed.absolutePath;
    try {
      const stat = fs.statSync(parsed.absolutePath);
      exists = true;
      isFile = stat.isFile();
      isDirectory = stat.isDirectory();
      resolvedPath = parsed.absolutePath;
    } catch {
      exists = false;
    }
    return {
      exists,
      path: resolvedPath,
      relativePath: parsed.relativePath,
      isFile,
      isDirectory,
      outsideWorkspace: parsed.outsideWorkspace,
      previewKind: isDirectory ? 'binary' : classifyPreviewKind(resolvedPath),
      ...(parsed.line ? { line: parsed.line } : {}),
      ...(parsed.endLine ? { endLine: parsed.endLine } : {}),
    };
  });

  app.get('/api/v1/sessions/:id/local-preview', async (request, reply) => {
    if (!isLocalDesktopRequest(request)) {
      return reply.code(403).send({ error: '仅限本机桌面端预览本地文件' });
    }
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session || session.importMode === 'mirror') {
      return reply.code(404).send({ error: 'Session unavailable' });
    }
    const q = request.query as { path?: string };
    if (typeof q.path !== 'string' || !q.path.trim()) {
      return reply.code(400).send({ error: 'Missing path parameter' });
    }
    const parsed = parseLocalPathInput(q.path, session.cwd);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    let realTarget: string;
    let stat: fs.Stats;
    try {
      realTarget = fs.realpathSync(parsed.absolutePath);
      stat = fs.statSync(realTarget);
    } catch {
      return reply.code(404).send({ error: 'Preview file not found' });
    }
    if (!stat.isFile()) return reply.code(400).send({ error: 'Preview path must be a file' });
    return sendPreviewStream(request, reply, realTarget, stat);
  });

  app.get('/api/v1/sessions/:id/file-view', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = request.query as { path?: string; line?: string; instanceId?: string };
    if (typeof q.path !== 'string' || !q.path) return reply.code(400).send({ error: 'Missing path parameter' });
    reply.header('Cache-Control', 'no-store');
    const line = Number(q.line);
    const localParsed = parseLocalPathInput(q.path, session.cwd);
    if (localParsed.ok && localParsed.outsideWorkspace) {
      if (!isLocalDesktopRequest(request) || session.importMode === 'mirror') {
        return reply.code(403).send({ error: '仅限本机桌面端预览工作区外文件' });
      }
      let realTarget: string;
      let stat: fs.Stats;
      try {
        realTarget = fs.realpathSync(localParsed.absolutePath);
        stat = fs.statSync(realTarget);
      } catch {
        return reply.code(404).send({ error: '文件不存在' });
      }
      if (!stat.isFile()) return reply.code(400).send({ error: '路径不是普通文件' });
      const file = readLocalTextTruncated(realTarget, MAX_LOCAL_TEXT_BYTES);
      const isMd = /\.(?:md|markdown)$/i.test(realTarget);
      return {
        file: {
          relativePath: localParsed.absolutePath.replace(/\\/g, '/'),
          content: file.content,
          truncated: file.truncated,
          sizeBytes: file.sizeBytes,
        },
        dependencyStatus: isMd ? 'ready' : 'unsupported_extension',
        preview: isMd ? { format: 'markdown', content: file.content, pluginName: 'Markdown 预览' } : null,
        availableViewers: [],
      };
    }
    const effectivePath = localParsed.ok && !localParsed.outsideWorkspace ? localParsed.relativePath : q.path;
    try {
      const file = await readSessionFileFromPlugin(
        session.id,
        session.workspaceId,
        session.cwd,
        effectivePath,
        undefined,
        Number.isSafeInteger(line) && line > 0 ? line : undefined,
      );
      const rendered = await pluginManager.renderPeerFilePreview(
        session.workspaceId,
        { ...file, version: 1, ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}) },
        {
          sessionId: session.id,
          explicitInstanceId: typeof q.instanceId === 'string' && q.instanceId.trim() ? q.instanceId.trim() : undefined,
        },
      );
      return {
        file: {
          relativePath: file.relativePath,
          content: file.content,
          truncated: file.truncated,
          sizeBytes: file.sizeBytes,
        },
        ...rendered,
        availableViewers: pluginManager.listFilePreviewViewers(session.workspaceId),
      };
    } catch (error) {
      const mapped = httpStatusForPluginError(error, 400);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });

  app.get('/api/v1/sessions/:id/preview/*', async (request, reply) => {
    const { id, '*': rawWildcard } = request.params as { id: string; '*'?: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const rawRel = (rawWildcard ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rawRel || rawRel.includes('\0')) {
      return reply.code(400).send({ error: 'Missing preview file path' });
    }
    let decodedRel = rawRel;
    if (rawRel.includes('%')) {
      try {
        decodedRel = rawRel.split('/').map((seg) => decodeURIComponent(seg)).join('/');
      } catch {
        decodedRel = rawRel;
      }
    }
    const workspaceRoot = path.resolve(session.cwd);
    const resolvedTarget = path.resolve(workspaceRoot, decodedRel);
    const relCheck = path.relative(workspaceRoot, resolvedTarget);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return reply.code(403).send({ error: 'Preview path is outside session workspace' });
    }
    if (!fs.existsSync(resolvedTarget)) {
      return reply.code(404).send({ error: 'Preview file not found' });
    }
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = fs.realpathSync(workspaceRoot);
      realTarget = fs.realpathSync(resolvedTarget);
    } catch {
      return reply.code(404).send({ error: 'Preview file unavailable' });
    }
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return reply.code(403).send({ error: 'Preview symlink escapes session workspace' });
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) return reply.code(400).send({ error: 'Preview path must be a file' });
    return sendPreviewStream(request, reply, realTarget, stat);
  });

  app.get('/api/v1/sessions/:id/rules', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await sessionManager.getSessionAsync(id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    const q = (request.query ?? {}) as { instanceId?: string };
    try {
      const { instanceId, peer, legacy } = resolveWorkspaceRulesService(pluginManager, {
        workspaceId: session.workspaceId,
        sessionId: session.id,
        explicitInstanceId: q.instanceId || undefined,
      });
      if (peer) {
        const res = unwrapPeerServiceResult(
          await peer.discover({ workspaceId: session.workspaceId, cwd: session.cwd, sessionId: session.id }),
        );
        return { instructions: res.instructions, instanceId };
      }
      if (legacy?.discoverRules) {
        const instructions = await legacy.discoverRules(session.cwd);
        return { instructions, instanceId };
      }
      return reply.code(409).send({ error: '项目规则发现服务不可用', code: 'E_SERVICE_UNAVAILABLE' });
    } catch (err) {
      const mapped = httpStatusForPluginError(err, 409);
      return reply.code(mapped.status).send({ error: mapped.message, code: mapped.code });
    }
  });
}
