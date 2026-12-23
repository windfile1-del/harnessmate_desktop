import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAdapter } from '../src/harnesses/acp-adapter.js';
import {
  AGY_SSH_COMPAT_CONNECTION,
  AGY_STRIP_ENV_KEYS,
  DEFAULT_AGY_APP_DATA_DIR_NAME,
  createAgyLaunchContext,
} from '../src/harnesses/agy/agy-launch-context.js';
import {
  prepareAgyProfile,
  resolveAgyProfileDirectories,
  resolveManagedProfilePathSync,
} from '../src/harnesses/agy/agy-profile-manager.js';
import {
  AgyAdapter,
  classifyAgyModelGroup,
  createAgyDriverFactory,
} from '../src/harnesses/agy/agy-driver.js';
import { AgyAuthRequiredError, inspectAgyCommand } from '../src/harnesses/agy-commands.js';
import { HarnessRegistry } from '../src/harnesses/registry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
});

describe('AgyLaunchContext', () => {
  it('strips leaked secrets and applies SSH_CONNECTION only for profile_isolated + oauth-personal', () => {
    const root = makeTempDir('hm-agy-ctx-');
    const dirs = resolveAgyProfileDirectories(root, 'agy-work');

    const isolatedPersonal = createAgyLaunchContext({
      instanceId: 'agy-work',
      isolationMode: 'profile_isolated',
      authMethod: 'oauth-personal',
      binaryPath: 'agy',
      geminiDir: dirs.geminiDir,
      runtimeTempDir: dirs.runtimeTempDir,
      platform: 'win32',
    });

    const baseEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      GEMINI_API_KEY: 'leaked-gemini-key',
      GOOGLE_API_KEY: 'leaked-google-key',
      GEMINI_HOME: 'C:\\stale\\gemini',
      AGY_ACP_FORCE_FILE_STORAGE: '9',
      HARNESSMATE_LOCAL_TOKEN: 'leaked-token',
      KEEP_SAFE_VAR: 'ok',
    };

    const personalBuilt = isolatedPersonal.buildEnv({
      baseEnv,
      extraEnv: { GEMINI_API_KEY: 'blocked-extra-secret', KEEP_SAFE_VAR: 'ok' },
    });
    for (const strippedKey of AGY_STRIP_ENV_KEYS) {
      expect(personalBuilt.unsetEnv).toContain(strippedKey);
      if (
        strippedKey !== 'GEMINI_HOME' &&
        strippedKey !== 'SSH_CONNECTION' &&
        strippedKey !== 'AGY_ACP_FORCE_FILE_STORAGE' &&
        strippedKey !== 'AGY_CLI_DISABLE_AUTO_UPDATE'
      ) {
        expect(personalBuilt.env[strippedKey]).toBeUndefined();
      }
    }
    expect(personalBuilt.env.GEMINI_HOME).toBe(dirs.geminiDir);
    expect(personalBuilt.env.AGY_ACP_FORCE_FILE_STORAGE).toBe('1');
    expect(personalBuilt.env.SSH_CONNECTION).toBe(AGY_SSH_COMPAT_CONNECTION);
    expect(personalBuilt.env.KEEP_SAFE_VAR).toBe('ok');
    expect(personalBuilt.env.TEMP).toBe(dirs.runtimeTempDir);
    expect(personalBuilt.env.TMP).toBe(dirs.runtimeTempDir);

    const isolatedBusiness = createAgyLaunchContext({
      instanceId: 'agy-biz',
      isolationMode: 'profile_isolated',
      authMethod: 'oauth-business',
      binaryPath: 'agy',
      geminiDir: dirs.geminiDir,
      runtimeTempDir: dirs.runtimeTempDir,
      platform: 'win32',
    });
    const businessBuilt = isolatedBusiness.buildEnv({
      baseEnv: { ...baseEnv, SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' },
    });
    expect(businessBuilt.env.SSH_CONNECTION).toBeUndefined();

    const officialDefault = createAgyLaunchContext({
      instanceId: 'agy',
      isolationMode: 'official_default',
      authMethod: 'oauth-personal',
      binaryPath: 'agy',
      geminiDir: path.join(root, 'default-gemini'),
      platform: 'win32',
    });
    const officialBuilt = officialDefault.buildEnv({
      baseEnv: { ...baseEnv, SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' },
    });
    expect(officialBuilt.env.SSH_CONNECTION).toBeUndefined();
    expect(officialBuilt.env.GEMINI_HOME).toBeUndefined();
    expect(officialBuilt.env.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined();
  });

  it('builds consistent ACP args (including login vs runtime) and omits ACP-only flags from top-level CLI args', () => {
    const root = makeTempDir('hm-agy-args-');
    const ctx = createAgyLaunchContext({
      instanceId: 'agy-a',
      isolationMode: 'profile_isolated',
      authMethod: 'oauth-personal',
      binaryPath: 'agy',
      geminiDir: path.join(root, 'agy-a', 'gemini'),
      appDataDirName: DEFAULT_AGY_APP_DATA_DIR_NAME,
    });

    const acpRuntimeArgs = ctx.buildAcpArgs({
      additionalDirectories: ['/repo/extra'],
      sandbox: true,
    });
    expect(acpRuntimeArgs).toContain('acp');
    expect(acpRuntimeArgs).toContain('--stdio');
    expect(acpRuntimeArgs).toContain('--gemini-dir');
    expect(acpRuntimeArgs).toContain(path.join(root, 'agy-a', 'gemini'));
    expect(acpRuntimeArgs).toContain('--app-data-dir');
    expect(acpRuntimeArgs).toContain(DEFAULT_AGY_APP_DATA_DIR_NAME);
    expect(acpRuntimeArgs).toContain('--sandbox');
    expect(acpRuntimeArgs).toContain('--add-dir');
    expect(acpRuntimeArgs).toContain('/repo/extra');

    const acpLoginArgs = ctx.buildAcpArgs({ login: true });
    expect(acpLoginArgs).toContain('acp');
    expect(acpLoginArgs).toContain('--login');
    expect(acpLoginArgs).not.toContain('--stdio');
    expect(acpLoginArgs).toContain('--gemini-dir');
    expect(acpLoginArgs).toContain('--app-data-dir');

    const cliArgs = ctx.buildCliArgs(['-p', '/usage', '--output-format', 'json']);
    expect(cliArgs).toEqual(['-p', '/usage', '--output-format', 'json']);
    expect(cliArgs).not.toContain('--gemini-dir');
    expect(cliArgs).not.toContain('--app-data-dir');
  });
});

describe('AgyProfileManager', () => {
  it('prepares isolated directory layout, preserves settings & local rule edits, and guards managed paths', () => {
    const tmp = makeTempDir('hm-agy-prof-');
    const profilesRoot = path.join(tmp, 'agy-profiles');
    const userHome = path.join(tmp, 'user-home');

    // Populate global AGY files
    const globalGemini = path.join(userHome, '.gemini');
    const globalSkills = path.join(globalGemini, 'skills', 'demo-skill');
    fs.mkdirSync(globalSkills, { recursive: true });
    fs.writeFileSync(path.join(globalSkills, 'SKILL.md'), '# Demo Skill', 'utf8');
    fs.writeFileSync(path.join(globalGemini, 'AGENTS.md'), '# Global Agents v1', 'utf8');
    fs.writeFileSync(path.join(globalGemini, 'GEMINI.md'), '# Global Gemini v1', 'utf8');
    fs.mkdirSync(path.join(globalGemini, 'config'), { recursive: true });
    fs.writeFileSync(path.join(globalGemini, 'config', 'skills.json'), '{"enabled":true}', 'utf8');

    const profileDirs = resolveAgyProfileDirectories(profilesRoot, 'agy-alpha');
    const initialAppDataPath = path.join(profileDirs.geminiDir, DEFAULT_AGY_APP_DATA_DIR_NAME);
    fs.mkdirSync(initialAppDataPath, { recursive: true });
    fs.writeFileSync(
      path.join(initialAppDataPath, 'settings.json'),
      JSON.stringify({ theme: 'dark', auth: { type: 'stale' } }),
      'utf8',
    );

    const profileCfg = {
      instanceId: 'agy-alpha',
      displayName: 'Alpha Account',
      isolationMode: 'profile_isolated' as const,
      authMethod: 'oauth-personal' as const,
      appDataDirName: DEFAULT_AGY_APP_DATA_DIR_NAME,
      enabled: true,
      defaults: {
        defaultPermissionMode: 'manual' as const,
        linkGlobalSkills: true,
        syncGlobalRules: true,
        additionalDirectories: [],
      },
    };

    const prepared = prepareAgyProfile(profileCfg, {
      profilesRootDir: profilesRoot,
      userHome,
      applyWindowsAcl: false,
    });

    expect(prepared.geminiDir).toBe(profileDirs.geminiDir);
    expect(fs.existsSync(prepared.runtimeTempDir)).toBe(true);

    // Non-auth settings preserved while auth.type updated without storing any secret token
    const settingsPath = path.join(prepared.appDataPath, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      theme?: string;
      auth?: { type?: string };
    };
    expect(settings.theme).toBe('dark');
    expect(settings.auth?.type).toBe('oauth-personal');

    // Global skill is linked/accessible and rule files are synced
    expect(
      fs.existsSync(path.join(prepared.geminiDir, 'skills', 'demo-skill', 'SKILL.md')),
    ).toBe(true);
    expect(fs.readFileSync(path.join(prepared.geminiDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Global Agents v1',
    );

    // Editing a profile rule must neither overwrite the global file nor be lost on the next prepare.
    const profileAgents = path.join(prepared.geminiDir, 'AGENTS.md');
    const globalAgents = path.join(globalGemini, 'AGENTS.md');
    expect(fs.lstatSync(profileAgents).isSymbolicLink()).toBe(false);
    fs.writeFileSync(profileAgents, '# Profile Custom Edit', 'utf8');
    expect(fs.readFileSync(globalAgents, 'utf8')).toBe('# Global Agents v1');
    fs.writeFileSync(globalAgents, '# Global Agents v2', 'utf8');
    fs.writeFileSync(path.join(globalGemini, 'GEMINI.md'), '# Global Gemini v2', 'utf8');
    prepareAgyProfile(profileCfg, {
      profilesRootDir: profilesRoot,
      userHome,
      applyWindowsAcl: false,
    });
    expect(fs.readFileSync(path.join(prepared.geminiDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Profile Custom Edit',
    );
    expect(fs.readFileSync(path.join(prepared.geminiDir, 'GEMINI.md'), 'utf8')).toBe('# Global Gemini v2');

    // Path traversal & symlink safety checks
    expect(
      resolveManagedProfilePathSync(prepared.geminiDir, ['..', 'escape.txt'], 'file'),
    ).toBeUndefined();
    expect(
      resolveManagedProfilePathSync(
        prepared.geminiDir,
        [prepared.appDataDirName, 'settings.json'],
        'file',
      )?.path,
    ).toBe(fs.realpathSync(settingsPath));
  });
  function ownProfile(instanceId: string, syncGlobalRules = true) {
    return {
      instanceId,
      displayName: instanceId,
      isolationMode: 'profile_isolated' as const,
      authMethod: 'oauth-personal' as const,
      enabled: true,
      defaults: { linkGlobalSkills: false, syncGlobalRules, additionalDirectories: [] },
    };
  }

  it('combines global rules and per-account overrides and removes inherited skills independently',()=>{
    const tmp=makeTempDir('hm-profile-overlay-');
    const opts={profilesRootDir:path.join(tmp,'profiles'),userHome:path.join(tmp,'home'),applyWindowsAcl:false};
    const global=path.join(opts.userHome,'.gemini');
    const profile=ownProfile('mixed');
    profile.defaults.linkGlobalSkills=true;
    const skill=(root:string,name:string,value:string)=>{
      fs.mkdirSync(path.join(root,'skills',name),{recursive:true});
      fs.writeFileSync(path.join(root,'skills',name,'SKILL.md'),value);
    };
    skill(global,'shared','shared');
    skill(global,'override','global');
    fs.writeFileSync(path.join(global,'AGENTS.md'),'Global');
    const {geminiDir}=prepareAgyProfile(profile,opts);
    const local=path.join(geminiDir,'.hm-local');
    skill(local,'override','private');
    fs.writeFileSync(path.join(local,'AGENTS.md'),'Private');
    prepareAgyProfile(profile,opts);
    expect(fs.readFileSync(path.join(geminiDir,'AGENTS.md'),'utf8')).toBe('Global\n\nPrivate');
    expect(fs.readFileSync(path.join(geminiDir,'skills','override','SKILL.md'),'utf8')).toBe('private');
    profile.defaults.linkGlobalSkills=false;
    profile.defaults.syncGlobalRules=false;
    prepareAgyProfile(profile,opts);
    expect(fs.readFileSync(path.join(geminiDir,'AGENTS.md'),'utf8')).toBe('Private');
    expect(fs.existsSync(path.join(geminiDir,'skills','shared'))).toBe(false);
    expect(fs.readFileSync(path.join(global,'skills','override','SKILL.md'),'utf8')).toBe('global');
  });

  it('supports a relocated .gemini root across isolated accounts and legacy skill junctions', () => {
    const tmp = makeTempDir('hm-agy-relocated-');
    const opts = { profilesRootDir: path.join(tmp, 'profiles'), userHome: path.join(tmp, 'home'), applyWindowsAcl: false };
    const alias = path.join(opts.userHome, '.gemini');
    const real = path.join(tmp, 'AppDataCache', '.gemini');
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    fs.mkdirSync(opts.userHome);
    fs.mkdirSync(path.join(real, 'config', 'skills', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(real, 'config', 'skills', 'shared', 'SKILL.md'), 'global');
    fs.writeFileSync(path.join(real, 'GEMINI.md'), 'global rule');
    fs.symlinkSync(real, alias, link);

    for (const [id, source] of [['legacy', alias], ['physical', real], ['fresh', '']] as const) {
      const profile = ownProfile(id);
      profile.defaults.linkGlobalSkills = true;
      const { geminiDir } = resolveAgyProfileDirectories(opts.profilesRootDir, id);
      const dest = path.join(geminiDir, 'config', 'skills');
      if (source) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.symlinkSync(path.join(source, 'config', 'skills'), dest, link);
      }
      expect(prepareAgyProfile(profile, opts).warnings).toEqual([]);
      expect(fs.lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(dest, 'shared', 'SKILL.md'), 'utf8')).toBe('global');
      expect(fs.readFileSync(path.join(geminiDir, 'GEMINI.md'), 'utf8')).toBe('global rule');
      profile.defaults.linkGlobalSkills = false;
      prepareAgyProfile(profile, opts);
      expect(fs.existsSync(path.join(dest, 'shared'))).toBe(false);
    }
    expect(fs.readFileSync(path.join(real, 'config', 'skills', 'shared', 'SKILL.md'), 'utf8')).toBe('global');
    expect(() => prepareAgyProfile({ ...ownProfile('invalid'), geminiDir: real }, opts)).toThrow(/全局/);
    expect(fs.existsSync(path.join(real, 'antigravity-cli'))).toBe(false);
  });

  it('still rejects a nested skills junction outside a relocated .gemini root', () => {
    const tmp = makeTempDir('hm-agy-nested-');
    const opts = { profilesRootDir: path.join(tmp, 'profiles'), userHome: path.join(tmp, 'home'), applyWindowsAcl: false };
    const real = path.join(tmp, 'cache');
    const outside = path.join(tmp, 'outside');
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    fs.mkdirSync(opts.userHome);
    fs.mkdirSync(path.join(real, 'config'), { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(real, path.join(opts.userHome, '.gemini'), link);
    fs.symlinkSync(outside, path.join(real, 'config', 'skills'), link);
    const profile = ownProfile('nested');
    profile.defaults.linkGlobalSkills = true;
    expect(() => prepareAgyProfile(profile, opts)).toThrow(/技能目录无法安全解析/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('upgrades a previous Windows text manifest without resynchronizing local edits', () => {
    const tmp = makeTempDir('hm-agy-rule-manifest-');
    const profilesRootDir = path.join(tmp, 'profiles');
    const userHome = path.join(tmp, 'home');
    const profile = ownProfile('legacy-copied');
    const { geminiDir } = resolveAgyProfileDirectories(profilesRootDir, profile.instanceId);
    const global = path.join(userHome, '.gemini');
    const manifest = path.join(geminiDir, '.hm-rule-copies.json');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.mkdirSync(global, { recursive: true });
    fs.writeFileSync(path.join(geminiDir, 'AGENTS.md'), 'local edit');
    fs.writeFileSync(path.join(geminiDir, 'GEMINI.md'), 'old global rule');
    fs.writeFileSync(path.join(global, 'AGENTS.md'), 'new global agents');
    fs.writeFileSync(path.join(global, 'GEMINI.md'), 'new global gemini');
    fs.writeFileSync(manifest, JSON.stringify({ 'AGENTS.md': 'old global agents', 'GEMINI.md': 'old global rule' }));

    prepareAgyProfile(profile, { profilesRootDir, userHome, applyWindowsAcl: false });

    expect(fs.readFileSync(path.join(geminiDir, 'AGENTS.md'), 'utf8')).toBe('local edit');
    expect(fs.readFileSync(path.join(geminiDir, 'GEMINI.md'), 'utf8')).toBe('new global gemini');
    const contents = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    expect(contents.version).toBe(2);
    expect(contents.hashes['GEMINI.md']).toMatch(/^[0-9a-f]{64}$/);
    expect(contents.hashes['AGENTS.md']).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('detaches legacy global-rule links without following unrelated links or mutating global files', () => {
    const tmp = makeTempDir('hm-agy-rule-links-');
    const profilesRootDir = path.join(tmp, 'profiles');
    const userHome = path.join(tmp, 'home');
    const profile = ownProfile('legacy-linked');
    const { geminiDir } = resolveAgyProfileDirectories(profilesRootDir, profile.instanceId);
    const global = path.join(userHome, '.gemini');
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.mkdirSync(global, { recursive: true });
    const source = path.join(global, 'AGENTS.md');
    const destination = path.join(geminiDir, 'AGENTS.md');
    const sideFile = path.join(tmp, 'not-a-global-rule.md');
    const unrelatedLink = path.join(geminiDir, 'GEMINI.md');
    fs.writeFileSync(source, 'global source');
    fs.writeFileSync(sideFile, 'untouched fixture');
    fs.symlinkSync(source, destination);
    fs.symlinkSync(sideFile, unrelatedLink);

    const result = prepareAgyProfile(profile, { profilesRootDir, userHome, applyWindowsAcl: false });

    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(destination, 'utf8')).toBe('global source');
    expect(fs.lstatSync(unrelatedLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(sideFile, 'utf8')).toBe('untouched fixture');
    expect(result.warnings.some((warning) => warning.includes('非全局规则'))).toBe(true);
    fs.writeFileSync(destination, 'isolated edit');
    expect(fs.readFileSync(source, 'utf8')).toBe('global source');

    // Disabling synchronization preserves an already-inherited rule as a local copy;
    // it does not add new global rules to the disabled profile.
    const disabled = ownProfile('legacy-disabled', false);
    const disabledDir = resolveAgyProfileDirectories(profilesRootDir, disabled.instanceId).geminiDir;
    fs.mkdirSync(disabledDir, { recursive: true });
    fs.symlinkSync(source, path.join(disabledDir, 'AGENTS.md'));
    fs.writeFileSync(path.join(global, 'GEMINI.md'), 'do not inherit');
    prepareAgyProfile(disabled, { profilesRootDir, userHome, applyWindowsAcl: false });
    expect(fs.lstatSync(path.join(disabledDir, 'AGENTS.md')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(disabledDir, 'GEMINI.md'))).toBe(false);
    expect(fs.existsSync(path.join(disabledDir, '.hm-rule-copies.json'))).toBe(false);
    fs.writeFileSync(source, 'global v2');
    prepareAgyProfile(disabled, { profilesRootDir, userHome, applyWindowsAcl: false });
    expect(fs.readFileSync(path.join(disabledDir, 'AGENTS.md'), 'utf8')).toBe('global source');
  });

  it('does not read or write rules through an unexpected config directory link', () => {
    const tmp = makeTempDir('hm-agy-rule-dir-');
    const profilesRootDir = path.join(tmp, 'profiles');
    const userHome = path.join(tmp, 'home');
    const profile = ownProfile('linked-config');
    const { geminiDir } = resolveAgyProfileDirectories(profilesRootDir, profile.instanceId);
    const global = path.join(userHome, '.gemini', 'config');
    const outside = path.join(tmp, 'other-config');
    for (const dir of [geminiDir, global, outside]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(global, 'skills.json'), '{"global":true}');
    fs.symlinkSync(outside, path.join(geminiDir, 'config'), process.platform === 'win32' ? 'junction' : 'dir');

    const result = prepareAgyProfile(profile, { profilesRootDir, userHome, applyWindowsAcl: false });

    expect(fs.existsSync(path.join(outside, 'skills.json'))).toBe(false);
    expect(fs.readFileSync(path.join(global, 'skills.json'), 'utf8')).toBe('{"global":true}');
    expect(result.warnings.some((warning) => warning.includes('规则目录不是受管目录'))).toBe(true);
  });

});

describe('inspectAgyCommand auth pre-check and stderr fast-abort', () => {
  it('throws AgyAuthRequiredError immediately without spawning when isolated profile has no token file', async () => {
    const tmp = makeTempDir('hm-agy-cmd-precheck-');
    const callsLog = path.join(tmp, 'calls.log');
    const scriptPath = path.join(tmp, 'mock-agy.mjs');
    fs.writeFileSync(
      scriptPath,
      `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(callsLog)}, 'called\\n');`,
      'utf8',
    );
    const mockBin =
      process.platform === 'win32'
        ? (() => {
            const p = path.join(tmp, 'mock-agy.cmd');
            fs.writeFileSync(p, `@echo off\r\nnode "${scriptPath}" %*\r\n`, 'utf8');
            return p;
          })()
        : (() => {
            const p = path.join(tmp, 'mock-agy');
            fs.writeFileSync(p, `#!/bin/sh\nnode "${scriptPath}" "$@"\n`, 'utf8');
            fs.chmodSync(p, 0o755);
            return p;
          })();

    const ctx = createAgyLaunchContext({
      instanceId: 'agy-unauth',
      isolationMode: 'profile_isolated',
      authMethod: 'oauth-personal',
      binaryPath: mockBin,
      geminiDir: path.join(tmp, 'empty-gemini'),
    });

    await expect(
      inspectAgyCommand(mockBin, tmp, '/skills', { launchContext: ctx }),
    ).rejects.toBeInstanceOf(AgyAuthRequiredError);
    expect(fs.existsSync(callsLog)).toBe(false);
  });

  it('fast-aborts with AgyAuthRequiredError when CLI prints Authentication required on stderr', async () => {
    const tmp = makeTempDir('hm-agy-cmd-stderr-');
    const geminiDir = path.join(tmp, 'gemini');
    const ctx = createAgyLaunchContext({
      instanceId: 'agy-auth-prompt',
      isolationMode: 'profile_isolated',
      authMethod: 'oauth-personal',
      binaryPath: 'agy',
      geminiDir,
    });
    fs.mkdirSync(path.dirname(ctx.tokenFilePath), { recursive: true });
    fs.writeFileSync(ctx.tokenFilePath, '{}', 'utf8');

    const spawnedFlag = path.join(tmp, 'spawned.flag');
    const scriptPath = path.join(tmp, 'mock-agy-hanging.mjs');
    fs.writeFileSync(
      scriptPath,
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(spawnedFlag)}, '1');
process.stderr.write('Authentication required: Please login first\\n');
setTimeout(() => {}, 15000);`,
      'utf8',
    );
    const mockBin =
      process.platform === 'win32'
        ? (() => {
            const p = path.join(tmp, 'mock-agy.cmd');
            fs.writeFileSync(p, `@echo off\r\nnode "${scriptPath}" %*\r\n`, 'utf8');
            return p;
          })()
        : (() => {
            const p = path.join(tmp, 'mock-agy');
            fs.writeFileSync(p, `#!/bin/sh\nnode "${scriptPath}" "$@"\n`, 'utf8');
            fs.chmodSync(p, 0o755);
            return p;
          })();

    const started = Date.now();
    await expect(
      inspectAgyCommand(mockBin, tmp, '/skills', { launchContext: ctx }),
    ).rejects.toBeInstanceOf(AgyAuthRequiredError);
    expect(fs.existsSync(spawnedFlag)).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
  });
});

describe('AgyDriver & HarnessRegistry integration', () => {
  it('classifies orchestrator/provider model groups, keeps AgyAdapter instanceof AcpAdapter, and registers multiple isolated instances', async () => {
    const tmp = makeTempDir('hm-agy-driver-');
    const profilesRoot = path.join(tmp, 'agy-profiles');
    const fakeBin = path.join(tmp, process.platform === 'win32' ? 'agy.cmd' : 'agy');
    fs.writeFileSync(fakeBin, process.platform === 'win32' ? '@echo off\r\necho agy 1.5.14\r\n' : '#!/bin/sh\necho agy 1.5.14\n', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(fakeBin, 0o755);
    }

    expect(classifyAgyModelGroup('gemini-pro-orchestrator-v1')).toBe(
      'Orchestrator (Planner + Executor)',
    );
    expect(classifyAgyModelGroup('gemini-3.1-pro-preview')).toBe('Google Gemini');
    expect(classifyAgyModelGroup('claude-sonnet-4-6')).toBe('Anthropic Claude (via AGY)');
    expect(classifyAgyModelGroup('gpt-5-codex')).toBe('OpenAI (via AGY)');
    expect(classifyAgyModelGroup('custom-model')).toBe('Other Models');

    const registry = new HarnessRegistry();
    registry.registerDriver(
      'agy',
      createAgyDriverFactory({
        profilesRootDir: profilesRoot,
        binaryOverride: fakeBin,
      }),
    );

    const instA = registry.registerInstance({
      instanceId: 'agy-a',
      driverId: 'agy',
      displayName: 'AGY Account A',
      enabled: true,
    });
    const instB = registry.registerInstance({
      instanceId: 'agy-b',
      driverId: 'agy',
      displayName: 'AGY Account B',
      enabled: true,
    });

    expect(instA).toBeInstanceOf(AgyAdapter);
    expect(instA).toBeInstanceOf(AcpAdapter);
    expect(instB).toBeInstanceOf(AgyAdapter);

    const ctxA = (instA as AgyAdapter).getLaunchContextSync();
    const ctxB = (instB as AgyAdapter).getLaunchContextSync();
    expect(ctxA.geminiDir).not.toBe(ctxB.geminiDir);

    expect(instA.continuationKey).toBeDefined();
    expect(instB.continuationKey).toBeDefined();
    expect(instA.continuationKey).not.toBe(instB.continuationKey);

    const passiveA = await (instA as AgyAdapter).probePassive();
    expect(passiveA.binaryPath).not.toBeNull();
    expect(passiveA.health).toBe('unauthenticated');
    expect(passiveA.version).toBe('1.5.14');
    expect(passiveA.capabilitiesV2?.supportsActiveSteering).toBe(true);
    expect(registry.listAdapters().map((a) => a.id)).toEqual(['agy-a', 'agy-b']);
  });
});
