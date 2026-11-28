import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PEER_CONTRACTS, type SessionAttachmentsServiceV1 } from '@harnessmate/plugin-api';
import { AttachmentService, inferMimeType } from '../../core/attachment-service.js';
import type { HostPluginContext } from '../../plugin-host/runtime/lifecycle.js';
import { requireKernelRuntime } from './_kernel-runtime.js';

export function apply(ctx: HostPluginContext): void {
  const kernel = requireKernelRuntime(ctx, 'core.attachments');
  const baseRoot = kernel.paths.attachmentsDir ?? path.join(os.tmpdir(), 'harnessmate-attachments');
  const instanceRoot =
    !ctx.instanceId || ctx.instanceId === 'core.attachments'
      ? baseRoot
      : path.join(baseRoot, '__instances', ctx.instanceId.replace(/[^a-z0-9._-]/gi, '_'));
  const svc = new AttachmentService(instanceRoot);

  const peer: SessionAttachmentsServiceV1 = {
    async save(req) {
      try {
        const isBase64 = Boolean(req.base64 && req.base64.trim());
        const attachment = svc.saveSessionAttachment(req.sessionId, {
          name: req.name,
          kind: req.mimeType.startsWith('image/') ? 'image' : 'file_ref',
          mimeType: req.mimeType,
          ...(isBase64 ? { dataBase64: req.base64 } : {}),
        });
        return { ok: true, value: { attachment: attachment as unknown as Record<string, unknown> } };
      } catch (err) {
        return { ok: false, error: { code: 'conflict', message: err instanceof Error ? err.message : String(err) } };
      }
    },
    async resolveRead(req) {
      const resolved = svc.resolveAttachmentFile(req.sessionId, req.filename);
      if (!resolved) {
        return { ok: false, error: { code: 'not_found', message: 'Attachment not found' } };
      }
      const stat = fs.statSync(resolved);
      return {
        ok: true,
        value: {
          filePath: resolved,
          mimeType: inferMimeType(resolved),
          sizeBytes: stat.size,
          legacy: instanceRoot === baseRoot,
        },
      };
    },
  };

  ctx.provide('attachments', svc);
  ctx.provide(PEER_CONTRACTS.sessionAttachments, peer, {
    version: '1.0.0',
    metadata: { title: '会话附件存储与流式读取', rootDir: instanceRoot },
  });
  ctx.routes?.register('/status', () => ({
    status: 200,
    body: { ok: true, instanceId: ctx.instanceId ?? 'core.attachments', rootDir: instanceRoot },
  }));
  ctx.routes?.register('/save', async (req) => ({
    status: 200,
    body: await peer.save((req.body ?? {}) as { sessionId: string; name: string; mimeType: string; base64: string }),
  }));
}
