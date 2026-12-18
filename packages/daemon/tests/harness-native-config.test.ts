import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessInfo } from '@harnessmate/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyHarnessNativeConfigUpdate,
  inspectHarnessNativeConfig,
  rollbackHarnessNativeConfig,
} from '../src/core/harness-native-config.js';
import { enrichHarnessModelsWithContext, resolveModelContextSpec } from '../src/core/model-catalog-specs.js';
import { createDaemon } from '../src/server/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'plugins', 'bundled');
const TMP_ROOT = 'D:\\HarnessMate\\b5-tmp\\native-config-tests';

const tempDirs: string[] = [];
function makeTempDir(tag: string): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${tag}-`));
  tempDirs.push(dir);
  return dir;
}

function makeHarness(id: string, kind: string, models: HarnessInfo['models'] = []): HarnessInfo {
  return {
    id,
    kind,
    driverId: kind,
    displayName: id,
    description: id,
    protocolLabel: 'ACP',
    binaryPath: '/mock/bin',
    version: '1.0.0',
    health: 'ready',
    models,
    defaultModelId: models[0]?.id ?? null,
    capabilities: {
      streaming: true,
      interactiveApproval: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      permissionModes: ['plan', 'manual', 'accept_edits', 'auto'],
      sessionResume: true,
      sessionFork: false,
      imageInput: true,
      subagents: true,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Model context window catalog & native harness config sync with rollback', () => {
  it('resolves accurate default context windows and respects user override precedence', () => {
    expect(resolveModelContextSpec({ modelId: 'gemini-2.5-pro', driverId: 'gemini' }).contextWindow).toBe(1_048_576);
    expect(resolveModelContextSpec({ modelId: 'claude-sonnet-4-5', driverId: 'claude' }).contextWindow).toBe(200_000);
    expect(resolveModelContextSpec({ modelId: 'claude-sonnet-4[1m]', driverId: 'claude' }).contextWindow).toBe(1_000_000);
    expect(resolveModelContextSpec({ modelId: '["deepseek-official","deepseek-v4-pro"]', driverId: 'deepseekharness' }).contextWindow).toBe(1_048_576);
    expect(resolveModelContextSpec({ modelId: 'qwen3-coder-plus', driverId: 'qwen' }).contextWindow).toBe(262_144);

    const overridden = resolveModelContextSpec({
      modelId: 'claude-sonnet-4-5',
      driverId: 'claude',
      userOverrideContextWindow: 512_000,
    });
    expect(overridden.contextWindow).toBe(512_000);
    expect(overridden.defaultContextWindow).toBe(200_000);
    expect(overridden.contextWindowSource).toBe('user_override');

    const enriched = enrichHarnessModelsWithContext(
      [{ id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true }],
      { driverId: 'codex' },
    );
    expect(enriched[0]?.contextWindow).toBe(400_000);
    expect(enriched[0]?.contextWindowSource).toBe('catalog_default');
  });

  it('surgically patches Codex config.toml preserving comments/unrelated sections and rolls back byte-for-byte', () => {
    const dir = makeTempDir('codex-toml');
    const dataDir = path.join(dir, 'data');
    const codexHome = path.join(dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, 'config.toml');
    const original = `# User Codex config\nmodel = "gpt-5.2-codex"\napproval_policy = "on-request"\n\n[mcp_servers.docs]\ncommand = "npx"\n`;
    fs.writeFileSync(configPath, original, 'utf8');

    const harness = makeHarness('codex', 'codex', [{ id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: true }]);
    const settings = { codexHome };

    const first = applyHarnessNativeConfigUpdate({
      harness,
      dataDir,
      pluginSettings: settings,
      values: {
        model: 'gpt-5.3-codex',
        reasoningEffort: 'high',
        contextWindow: 1_000_000,
        autoCompactTokenLimit: 850_000,
      },
    });
    expect(first.appliedKeys).toEqual(['model', 'reasoningEffort', 'contextWindow', 'autoCompactTokenLimit']);
    expect(first.backupId).toBeTruthy();
    expect(first.inspection.effectiveContextWindow).toBe(1_000_000);
    expect(first.inspection.effectiveCompactTokenLimit).toBe(850_000);
    expect(first.inspection.effectiveCompactThresholdPct).toBe(85);
    expect(first.inspection.backups[0]?.isInitialBaseline).toBe(true);

    const written = fs.readFileSync(configPath, 'utf8');
    expect(written).toContain('# User Codex config');
    expect(written).toContain('approval_policy = "on-request"');
    expect(written).toContain('[mcp_servers.docs]');
    expect(written).toContain('model = "gpt-5.3-codex"');
    expect(written).toContain('model_reasoning_effort = "high"');
    expect(written).toContain('model_context_window = 1000000');
    expect(written).toContain('model_auto_compact_token_limit = 850000');

    // Second update + rollback to initial baseline
    const second = applyHarnessNativeConfigUpdate({
      harness,
      dataDir,
      pluginSettings: settings,
      values: { autoCompactTokenLimit: 700_000 },
    });
    expect(second.inspection.backups).toHaveLength(2);
    const baseline = second.inspection.backups.find((b) => b.isInitialBaseline)!;
    const restored = rollbackHarnessNativeConfig({
      harness,
      dataDir,
      pluginSettings: settings,
      backupId: baseline.id,
    });
    expect(restored.restoredBackupId).toBe(baseline.id);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('patches Claude JSON, OpenCode JSONC (reading provider limit.context), Kiro flat dot-keys, Kimi TOML sections, and Goose YAML', () => {
    const dir = makeTempDir('multi-format');
    const dataDir = path.join(dir, 'data');

    // 1. Claude settings.json (preserves unrelated env vars, writes stringified env numbers)
    const claudeDir = path.join(dir, 'claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { CUSTOM_FLAG: 'keep-me' }, permissions: { allow: ['Read'] } }, null, 2),
      'utf8',
    );
    const claudeRes = applyHarnessNativeConfigUpdate({
      harness: makeHarness('claude', 'claude', [{ id: 'sonnet', displayName: 'Sonnet', isDefault: true }]),
      dataDir,
      pluginSettings: { configDir: claudeDir },
      values: { model: 'opus', effortLevel: 'high', contextWindow: 500_000, autoCompactPct: 75 },
    });
    expect(claudeRes.inspection.effectiveContextWindow).toBe(500_000);
    expect(claudeRes.inspection.effectiveCompactThresholdPct).toBe(75);
    const claudeJson = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect((claudeJson.env as Record<string, unknown>).CUSTOM_FLAG).toBe('keep-me');
    expect((claudeJson.env as Record<string, unknown>).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('500000');
    expect((claudeJson.env as Record<string, unknown>).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('75');

    // 2. OpenCode JSONC with provider model limit.context
    const ocDir = path.join(dir, 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(
      path.join(ocDir, 'opencode.jsonc'),
      `{\n  // local provider\n  "model": "local/qwen3-coder",\n  "provider": { "local": { "models": { "qwen3-coder": { "limit": { "context": 300000, "output": 32768 } } } } },\n}\n`,
      'utf8',
    );
    const ocInspect = inspectHarnessNativeConfig({
      harness: makeHarness('opencode', 'opencode', [{ id: 'local/qwen3-coder', displayName: 'Qwen3 Coder', isDefault: true }]),
      dataDir,
      pluginSettings: { configDir: ocDir },
    });
    expect(ocInspect.defaultContextWindow).toBe(300_000);
    expect(ocInspect.defaultContextWindowSource).toBe('native_config');
    expect(ocInspect.detectedModels[0]?.contextWindow).toBe(300_000);

    // 3. Kiro flat dot-keys (new file creation + rollback deletes file!)
    const kiroDir = path.join(dir, 'kiro');
    const kiroHarness = makeHarness('kiro', 'kiro');
    const kiroApplied = applyHarnessNativeConfigUpdate({
      harness: kiroHarness,
      dataDir,
      pluginSettings: { homeDir: kiroDir },
      values: { model: 'claude-sonnet-4', autoCompactPct: 70, enableThinking: true },
    });
    const kiroFile = path.join(kiroDir, 'settings', 'cli.json');
    expect(fs.existsSync(kiroFile)).toBe(true);
    const kiroObj = JSON.parse(fs.readFileSync(kiroFile, 'utf8')) as Record<string, unknown>;
    expect(kiroObj['chat.defaultModel']).toBe('claude-sonnet-4');
    expect(kiroObj['compaction.autoCompactionThreshold']).toBe(70);
    expect(kiroApplied.inspection.backups[0]?.existedBefore).toBe(false);
    rollbackHarnessNativeConfig({ harness: kiroHarness, dataDir, pluginSettings: { homeDir: kiroDir } });
    expect(fs.existsSync(kiroFile)).toBe(false);

    // 4. Kimi TOML section patching ([models."kimi-code/k3"] & [loop_control])
    const kimiDir = path.join(dir, 'kimi');
    fs.mkdirSync(kimiDir, { recursive: true });
    fs.writeFileSync(path.join(kimiDir, 'config.toml'), 'default_model = "kimi-code/k3"\n\n[models."kimi-code/k3"]\nprovider = "managed:kimi-code"\n', 'utf8');
    applyHarnessNativeConfigUpdate({
      harness: makeHarness('kimicode', 'kimicode'),
      dataDir,
      pluginSettings: { homeDir: kimiDir },
      values: { contextWindow: 1_048_576, reservedContextSize: 64_000 },
    });
    const kimiToml = fs.readFileSync(path.join(kimiDir, 'config.toml'), 'utf8');
    expect(kimiToml).toContain('provider = "managed:kimi-code"');
    expect(kimiToml).toContain('max_context_size = 1048576');
    expect(kimiToml).toContain('[loop_control]');
    expect(kimiToml).toContain('reserved_context_size = 64000');

    // 5. Goose YAML patching (ratio conversion + 0 disables)
    const gooseDir = path.join(dir, 'goose');
    fs.mkdirSync(gooseDir, { recursive: true });
    fs.writeFileSync(path.join(gooseDir, 'config.yaml'), '# Goose config\nGOOSE_PROVIDER: ollama\n', 'utf8');
    const gooseRes = applyHarnessNativeConfigUpdate({
      harness: makeHarness('goose', 'goose'),
      dataDir,
      pluginSettings: { configDir: gooseDir },
      values: { contextWindow: 262_144, autoCompactPct: 65, temperature: 0.3 },
    });
    expect(gooseRes.inspection.effectiveCompactThresholdPct).toBe(65);
    const gooseYaml = fs.readFileSync(path.join(gooseDir, 'config.yaml'), 'utf8');
    expect(gooseYaml).toContain('# Goose config');
    expect(gooseYaml).toContain('GOOSE_CONTEXT_LIMIT: 262144');
    expect(gooseYaml).toContain('GOOSE_AUTO_COMPACT_THRESHOLD: 0.65');
    expect(gooseYaml).toContain('GOOSE_TEMPERATURE: 0.3');

    // 6. AGY readonly guard
    const agyInspect = inspectHarnessNativeConfig({ harness: makeHarness('agy', 'agy'), dataDir });
    expect(agyInspect.writable).toBe(false);
    expect(() =>
      applyHarnessNativeConfigUpdate({
        harness: makeHarness('agy', 'agy'),
        dataDir,
        values: { model: 'gemini' },
      }),
    ).toThrow();
  });

  it('serves GET/PUT/rollback native-config HTTP endpoints through daemon and updates isolated config directory', async () => {
    const dir = makeTempDir('daemon-http');
    const dataDir = path.join(dir, 'data');
    const qwenHome = path.join(dir, 'qwen-home');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.writeFileSync(path.join(qwenHome, 'settings.json'), JSON.stringify({ model: { name: 'qwen3-coder-plus' } }, null, 2), 'utf8');

    const daemon = createDaemon({
      dataDir,
      port: 0,
      webDistDir: null,
      bundledPluginsDir: BUNDLED_DIR,
    });
    const addr = await daemon.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      // Point harness-qwen to isolated qwenHome via plugin settings
      const getSettingsRes = await fetch(`${baseUrl}/api/v1/plugins/harness-qwen/settings`);
      const settingsData = (await getSettingsRes.json()) as { schemaVersion: number; version: number; config: Record<string, unknown> };
      await fetch(`${baseUrl}/api/v1/plugins/harness-qwen/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          config: { ...settingsData.config, homeDir: qwenHome },
          schemaVersion: settingsData.schemaVersion,
          expectedVersion: settingsData.version,
        }),
      });

      const inspectRes = await fetch(`${baseUrl}/api/v1/harnesses/qwen/native-config`);
      expect(inspectRes.status).toBe(200);
      const { inspection } = (await inspectRes.json()) as { inspection: { configPath: string; values: Record<string, unknown>; defaultContextWindow: number } };
      expect(path.resolve(inspection.configPath)).toBe(path.resolve(path.join(qwenHome, 'settings.json')));
      expect(inspection.values.model).toBe('qwen3-coder-plus');
      expect(inspection.defaultContextWindow).toBe(262_144);

      const putRes = await fetch(`${baseUrl}/api/v1/harnesses/qwen/native-config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values: { autoCompactPct: 72, compactionModel: 'qwen3-coder-flash' } }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { appliedKeys: string[]; backupId: string };
      expect(putJson.appliedKeys).toEqual(['autoCompactPct', 'compactionModel']);
      expect(putJson.backupId).toBeTruthy();

      const updatedFile = JSON.parse(fs.readFileSync(path.join(qwenHome, 'settings.json'), 'utf8')) as {
        context?: { autoCompactThreshold?: number };
        compactionModel?: string;
      };
      expect(updatedFile.context?.autoCompactThreshold).toBe(0.72);
      expect(updatedFile.compactionModel).toBe('qwen3-coder-flash');

      // Rollback via HTTP
      const rbRes = await fetch(`${baseUrl}/api/v1/harnesses/qwen/native-config/rollback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(rbRes.status).toBe(200);
      const revertedFile = JSON.parse(fs.readFileSync(path.join(qwenHome, 'settings.json'), 'utf8')) as Record<string, unknown>;
      expect(revertedFile).toEqual({ model: { name: 'qwen3-coder-plus' } });
    } finally {
      await daemon.stop();
    }
  });
});
