import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { registerFilesAttachmentsRulesCompatRoutes } from '../src/server/routes/files-attachments-rules-compat.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-local-preview-'));
  tmpDirs.push(root);
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'demo.mp4'), Buffer.from('0123456789abcdef'));
  fs.writeFileSync(path.join(outside, 'note.md'), '# Outside Title\nLine 2');
  fs.writeFileSync(path.join(outside, 'clip.mp4'), Buffer.from('ABCDEFGHIJKLMNOP'));
  fs.writeFileSync(path.join(outside, 'page.html'), '<h1>Hello</h1>');

  const session = {
    id: 'sess_test',
    workspaceId: 'ws_test',
    cwd: workspace,
    importMode: 'normal',
  };
  const app = Fastify();
  app.addHook('onRequest', async (req) => {
    const authKind = req.headers['x-test-principal'];
    if (authKind !== 'remote') {
      (req as unknown as { principal?: { kind: string; principalId: string } }).principal = {
        kind: 'local',
        principalId: 'local',
      };
    }
  });
  registerFilesAttachmentsRulesCompatRoutes(app, {
    pluginManager: {} as never,
    sessionManager: {
      getSessionAsync: async (id: string) => (id === session.id ? session : null),
    } as never,
    attachmentsRoot: path.join(root, 'attachments'),
  });
  return { app, workspace, outside, session };
}

describe('local file preview, range streaming and resolve routes', () => {
  it('supports Range 206 streaming for workspace mp4 and rejects invalid ranges', async () => {
    const { app } = createFixture();
    try {
      const full = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/preview/demo.mp4',
      });
      expect(full.statusCode).toBe(200);
      expect(full.headers['content-type']).toContain('video/mp4');
      expect(full.headers['accept-ranges']).toBe('bytes');
      expect(full.body).toBe('0123456789abcdef');

      const partial = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/preview/demo.mp4',
        headers: { range: 'bytes=2-5' },
      });
      expect(partial.statusCode).toBe(206);
      expect(partial.headers['content-range']).toBe('bytes 2-5/16');
      expect(partial.headers['content-length']).toBe('4');
      expect(partial.body).toBe('2345');

      const invalid = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/preview/demo.mp4',
        headers: { range: 'bytes=99-120' },
      });
      expect(invalid.statusCode).toBe(416);
    } finally {
      await app.close();
    }
  });

  it('resolves and previews out-of-workspace files on local loopback only', async () => {
    const { app, outside } = createFixture();
    const notePath = path.join(outside, 'note.md');
    const clipPath = path.join(outside, 'clip.mp4');
    try {
      const resolved = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/resolve-local-path?path=' + encodeURIComponent(notePath + '#L2'),
        remoteAddress: '127.0.0.1',
      });
      expect(resolved.statusCode).toBe(200);
      expect(resolved.json()).toMatchObject({
        exists: true,
        isFile: true,
        outsideWorkspace: true,
        previewKind: 'text',
        line: 2,
      });

      const fileView = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/file-view?path=' + encodeURIComponent(notePath),
        remoteAddress: '127.0.0.1',
      });
      expect(fileView.statusCode).toBe(200);
      expect(fileView.json()).toMatchObject({
        dependencyStatus: 'ready',
        preview: { format: 'markdown', content: '# Outside Title\nLine 2' },
      });

      const clip = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/local-preview?path=' + encodeURIComponent(clipPath),
        headers: { range: 'bytes=0-3' },
        remoteAddress: '127.0.0.1',
      });
      expect(clip.statusCode).toBe(206);
      expect(clip.body).toBe('ABCD');

      const remoteDenied = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/local-preview?path=' + encodeURIComponent(clipPath),
        remoteAddress: '10.0.0.5',
      });
      expect(remoteDenied.statusCode).toBe(403);

      const uncRejected = await app.inject({
        method: 'GET',
        url: '/api/v1/sessions/sess_test/resolve-local-path?path=' + encodeURIComponent('\\\\server\\share\\a.txt'),
        remoteAddress: '127.0.0.1',
      });
      expect(uncRejected.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
