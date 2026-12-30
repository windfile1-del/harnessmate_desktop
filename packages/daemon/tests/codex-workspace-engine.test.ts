import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteManagedCodexHome,
  linkSharedCodexWorkspaceDirs,
} from '../src/plugins/harness-codex-default/account-routes.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Codex workspace shared-history engine provisioning & safe cleanup', () => {
  it('links shared session history directories and deletes managed workspace home without touching primary history', () => {
    const root = makeTempDir('hm-codex-ws-engine-');
    const sourceHome = path.join(root, 'primary-codex');
    const dataDir = path.join(root, 'hm-data');
    const instanceId = 'codex-11111111-2222-4333-8444-555555555555';
    const targetHome = path.join(dataDir, 'codex-profiles', instanceId);

    // Seed primary ~/.codex with sessions & skills
    fs.mkdirSync(path.join(sourceHome, 'sessions', '2026', '12', '28'), { recursive: true });
    fs.mkdirSync(path.join(sourceHome, 'skills', 'demo-skill'), { recursive: true });
    const primaryRollout = path.join(sourceHome, 'sessions', '2026', '12', '28', 'rollout-primary.jsonl');
    fs.writeFileSync(primaryRollout, '{"type":"session_meta"}\n', 'utf8');
    fs.writeFileSync(path.join(sourceHome, 'skills', 'demo-skill', 'SKILL.md'), '# Demo', 'utf8');

    // Create managed workspace profile and link shared directories
    fs.mkdirSync(targetHome, { recursive: true });
    fs.writeFileSync(path.join(targetHome, 'auth.json'), '{"auth_mode":"chatgpt"}\n', 'utf8');
    const synced = linkSharedCodexWorkspaceDirs(sourceHome, targetHome);
    expect(synced).toContain('sessions');
    expect(synced).toContain('skills');

    // Writing a rollout via the workspace engine is immediately visible in primary ~/.codex/sessions
    const wsRollout = path.join(targetHome, 'sessions', '2026', '12', '28', 'rollout-from-ws.jsonl');
    fs.writeFileSync(wsRollout, '{"type":"session_meta","from":"ws2"}\n', 'utf8');
    expect(fs.existsSync(path.join(sourceHome, 'sessions', '2026', '12', '28', 'rollout-from-ws.jsonl'))).toBe(true);

    // Deleting the managed workspace profile MUST remove the profile folder while leaving primary files intact
    const del = deleteManagedCodexHome(dataDir, instanceId);
    expect(del).toEqual({ deleted: true, existed: true });
    expect(fs.existsSync(targetHome)).toBe(false);
    expect(fs.existsSync(primaryRollout)).toBe(true);
    expect(fs.existsSync(path.join(sourceHome, 'sessions', '2026', '12', '28', 'rollout-from-ws.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(sourceHome, 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
  });
});
