import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgyProfileConfig } from '@harnessmate/protocol';

const RULE_COPIES_MANIFEST = '.hm-rule-copies.json';
const ACL_MARKER_FILE = '.hm-acl-applied';
const USER_CONFIG_FILES = [['AGENTS.md'], ['GEMINI.md'], ['config', 'skills.json']] as const;

export interface AgyProfileDirectories {
  readonly geminiDir: string;
  readonly runtimeTempDir: string;
}

export interface PreparedAgyProfile {
  readonly geminiDir: string;
  readonly appDataDirName: string;
  readonly appDataPath: string;
  readonly runtimeTempDir: string;
  readonly aclApplied: boolean;
  readonly warnings: string[];
}

export function resolveAgyProfileDirectories(
  profilesRootDir: string,
  instanceId: string,
): AgyProfileDirectories {
  const key = crypto.createHash('sha256').update(instanceId, 'utf8').digest('hex');
  return {
    geminiDir: path.join(path.resolve(profilesRootDir), key),
    // Keep runtime temp short for Windows 260-character path safety.
    runtimeTempDir: path.join(path.resolve(profilesRootDir), '_tmp', key.slice(0, 12)),
  };
}

function sameCanonicalPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Resolves a path strictly beneath `profileRoot` without crossing any symlink or
 * Windows reparse point. Fails closed (`undefined`) if any segment is missing,
 * has the wrong type, or links outside `profileRoot`.
 */
export function resolveManagedProfilePathSync(
  profileRoot: string,
  segments: readonly string[],
  kind: 'file' | 'directory',
): { readonly path: string; readonly info: fs.Stats } | undefined {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(profileRoot);
  } catch {
    return undefined;
  }

  let current = rootReal;
  let info: fs.Stats | undefined;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return undefined;
    }
    current = path.join(current, seg);
    try {
      info = fs.lstatSync(current);
    } catch {
      return undefined;
    }
    const expectFile = kind === 'file' && i === segments.length - 1;
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return undefined;
    }
  }

  if (!info) return undefined;
  try {
    const resolved = fs.realpathSync(current);
    return sameCanonicalPath(resolved, current) ? { path: current, info } : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveManagedProfilePath(
  profileRoot: string,
  segments: readonly string[],
  kind: 'file' | 'directory',
): Promise<{ readonly path: string; readonly info: fs.Stats } | undefined> {
  return resolveManagedProfilePathSync(profileRoot, segments, kind);
}

/**
 * Creates a directory with owner-only permissions. On Windows, applies `icacls`
 * inheritance reset once (marked with `.hm-acl-applied`) on a best-effort basis.
 */
export function ensurePrivateProfileDirectory(
  dirPath: string,
  opts?: { platform?: NodeJS.Platform; applyWindowsAcl?: boolean },
): { aclApplied: boolean; warning?: string } {
  const platform = opts?.platform ?? process.platform;
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
    return { aclApplied: true };
  }

  if (opts?.applyWindowsAcl === false) {
    return { aclApplied: false };
  }

  const marker = path.join(dirPath, ACL_MARKER_FILE);
  if (fs.existsSync(marker)) {
    return { aclApplied: true };
  }

  try {
    const username = process.env.USERNAME || os.userInfo().username;
    if (!username) {
      return { aclApplied: false, warning: '无法确定当前 Windows 用户名以设置目录 ACL' };
    }
    const icaclsExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    execFileSync(
      fs.existsSync(icaclsExe) ? icaclsExe : 'icacls',
      [dirPath, '/inheritance:r', '/grant:r', `${username}:(OI)(CI)F`],
      { windowsHide: true, timeout: 5000, stdio: 'ignore' },
    );
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`, 'utf8');
    return { aclApplied: true };
  } catch (err) {
    return {
      aclApplied: false,
      warning: `Windows 目录 ACL 加固失败（不影响功能）：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function writeProfileSettings(appDataPath: string, profile: AgyProfileConfig): void {
  const settingsPath = path.join(appDataPath, 'settings.json');
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const next: Record<string, unknown> = {
    ...existing,
    auth: {
      ...(existing.auth && typeof existing.auth === 'object' && !Array.isArray(existing.auth)
        ? (existing.auth as Record<string, unknown>)
        : {}),
      type: profile.authMethod,
    },
  };

  if (profile.gcpProject || profile.gcpLocation) {
    next.gcp = {
      ...(profile.gcpProject ? { project: profile.gcpProject } : {}),
      ...(profile.gcpLocation ? { location: profile.gcpLocation } : {}),
    };
  }

  const tmpPath = `${settingsPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, settingsPath);
}

// Overlay individual skill directories. The profile root itself must always be
// writable without following an old whole-directory junction into global data.
function prepareSkills(
  root: string,
  userGemini: string,
  globalRoot: string,
  platform: NodeJS.Platform,
  inherit: boolean,
  warnings: string[],
) {
  const privateRoot=rulePath(root,['.hm-local','skills'],platform);
  fs.mkdirSync(privateRoot,{recursive:true,mode:0o700});
  const names=(dir:string)=>{
    const st=fs.lstatSync(dir,{throwIfNoEntry:false});
    if(!st)return [];
    if(!st.isDirectory()||st.isSymbolicLink()||!sameCanonicalPath(fs.realpathSync(dir),dir,platform))throw Error('技能目录无法安全解析：'+dir);
    return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name);
  };
  const privateNames=names(privateRoot);
  const key=(name:string)=>platform==='win32'?name.toLowerCase():name;
  const shadow=new Set(privateNames.map(key));
  const dirs=[['config','skills'],['skills']];
  for(const parts of dirs) {
    let dest:string;
    try { dest=rulePath(root,parts,platform); }
    catch(error){warnings.push(String(error));continue;}
    // The user's .gemini itself can be relocated. Validate descendants against
    // its physical root, but recognize both spellings of links from old profiles.
    const src = path.join(globalRoot, ...parts);
    const sources = [src, path.join(userGemini, ...parts)];
    const inheritedNames = inherit ? names(src) : [];
    if(fs.lstatSync(dest,{throwIfNoEntry:false})?.isSymbolicLink()){
      const target = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (!sources.some(source => sameCanonicalPath(target, source, platform))) {
        throw Error('技能目录链接指向未知位置');
      }
      fs.unlinkSync(dest);
    }
    fs.mkdirSync(dest,{recursive:true,mode:0o700});
    const desired=new Map<string,string>();
    for(const name of inheritedNames)if(!shadow.has(key(name)))desired.set(name,path.join(src,name));
    if(parts.length===1)for(const name of privateNames)desired.set(name,path.join(privateRoot,name));
    for(const entry of fs.readdirSync(dest,{withFileTypes:true})){
      const file=path.join(dest,entry.name);
      if(!entry.isSymbolicLink())continue;
      const target=path.resolve(dest,fs.readlinkSync(file));
      if (![...sources, privateRoot].some(base => sameCanonicalPath(target, path.join(base, entry.name), platform))) continue;
      const expected = desired.get(entry.name);
      if (!expected || !sameCanonicalPath(expected, target, platform)) fs.unlinkSync(file);
    }
    for(const [name,source] of desired) {
      const file=path.join(dest,name);
      if(!fs.lstatSync(file,{throwIfNoEntry:false}))fs.symlinkSync(source,file,platform==='win32'?'junction':'dir');
    }
  }
}

function rulePath(root: string, segments: readonly string[], platform: NodeJS.Platform): string {
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    parent = path.join(parent, segment);
    const info = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (info && (
      info.isSymbolicLink() || !info.isDirectory() ||
      !sameCanonicalPath(fs.realpathSync(parent), parent, platform)
    )) {
      throw new Error('规则目录不是受管目录');
    }
  }
  return path.join(root, ...segments);
}

function readRuleFile(file: string, platform: NodeJS.Platform): string | undefined {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isFile() || !sameCanonicalPath(fs.realpathSync(file), file, platform)) {
    throw new Error('规则路径不是受管普通文件');
  }
  return fs.readFileSync(file, 'utf8');
}

function ruleHash(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function writeRuleAtomically(file: string, content: string): void {
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function syncGlobalRulesIntoProfile(
  profileRoot: string,
  userGemini: string,
  globalRoot: string,
  platform: NodeJS.Platform,
  warnings: string[],
  sync: boolean,
): void {
  const manifestPath = path.join(profileRoot, RULE_COPIES_MANIFEST);
  let prior: Record<string, unknown> = {};
  let legacy = false;
  try {
    const raw = readRuleFile(manifestPath, platform);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (record.version === 2) {
            if (record.hashes && typeof record.hashes === 'object' && !Array.isArray(record.hashes)) {
              prior = record.hashes as Record<string, unknown>;
            }
          } else {
            // Older Windows builds saved the exact last copied text.
            prior = record;
            legacy = true;
          }
        }
      } catch {
        // An unreadable manifest grants no ownership over existing local files.
      }
    }
  } catch (err) {
    warnings.push('无法读取规则同步清单：' + (err instanceof Error ? err.message : String(err)));
    return;
  }
  const hashes: Record<string, string> = {};

  for (const segments of USER_CONFIG_FILES) {
    const key = segments.join('/');
    let destPath = path.join(profileRoot, ...segments);
    const recorded = prior[key];
    const previousHash = typeof recorded === 'string'
      ? legacy ? ruleHash(recorded) : recorded
      : undefined;
    try {
      destPath = rulePath(profileRoot, segments, platform);
      const stat = fs.lstatSync(destPath, { throwIfNoEntry: false });

      const srcPath = rulePath(globalRoot, segments, platform);
      let legacyLink = false;
      if (stat?.isSymbolicLink()) {
        const target = path.resolve(path.dirname(destPath), fs.readlinkSync(destPath));
        // Only migrate the link that earlier versions created for this exact rule.
        if (!sameCanonicalPath(target, srcPath, platform) &&
            !sameCanonicalPath(target, path.join(userGemini, ...segments), platform)) {
          throw new Error('跳过指向非全局规则的链接');
        }
        legacyLink = true;
      }

      const current = !legacyLink ? readRuleFile(destPath, platform) : undefined;
      if (current !== undefined && ruleHash(current) !== previousHash) {
        continue; // A profile-owned or edited rule stays independent of the global file.
      }

      const local = segments.length === 1
        ? readRuleFile(rulePath(profileRoot,['.hm-local',...segments],platform),platform) : undefined;
      const inherited = sync ? readRuleFile(srcPath, platform) : undefined;
      const source = inherited !== undefined && local !== undefined
        ? inherited + '\n\n' + local : local ?? inherited;
      if (source === undefined) {
        if (legacyLink || current !== undefined) fs.unlinkSync(destPath);
        continue;
      }

      if (legacyLink || current !== source) {
        fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
        // Replace the link itself, never write through it into the user's global rule.
        writeRuleAtomically(destPath, source);
      }
      hashes[key] = ruleHash(source);
    } catch (err) {
      if (previousHash !== undefined) hashes[key] = previousHash;
      warnings.push('无法同步规则文件 ' + destPath + '：' + (err instanceof Error ? err.message : String(err)));
    }
  }

  if (!sync && !Object.keys(hashes).length && !Object.keys(prior).length) return;
  try {
    writeRuleAtomically(manifestPath, JSON.stringify({ version: 2, hashes }, null, 2) + '\n');
  } catch (err) {
    warnings.push('无法写入规则同步清单：' + (err instanceof Error ? err.message : String(err)));
  }
}

export function prepareAgyProfile(
  profile: AgyProfileConfig,
  opts: {
    profilesRootDir: string;
    userHome?: string;
    platform?: NodeJS.Platform;
    applyWindowsAcl?: boolean;
  },
): PreparedAgyProfile {
  const platform = opts.platform ?? process.platform;
  const userHome = opts.userHome ?? os.homedir();
  const appDataDirName = profile.appDataDirName?.trim() || 'antigravity-cli';
  const warnings: string[] = [];

  if (profile.isolationMode === 'official_default') {
    const geminiDir = profile.geminiDir?.trim()
      ? path.resolve(profile.geminiDir.trim())
      : path.join(userHome, '.gemini');
    const appDataPath = path.join(geminiDir, appDataDirName);
    const dirs = resolveAgyProfileDirectories(opts.profilesRootDir, profile.instanceId);
    return {
      geminiDir,
      appDataDirName,
      appDataPath,
      runtimeTempDir: dirs.runtimeTempDir,
      aclApplied: false,
      warnings,
    };
  }

  const dirs = resolveAgyProfileDirectories(opts.profilesRootDir, profile.instanceId);
  const geminiDir = profile.geminiDir?.trim()
    ? path.resolve(profile.geminiDir.trim())
    : dirs.geminiDir;
  const appDataPath = path.join(geminiDir, appDataDirName);
  const runtimeTempDir = dirs.runtimeTempDir;

  const userGemini = path.resolve(userHome, '.gemini');
  const globalRoot = fs.existsSync(userGemini) ? fs.realpathSync(userGemini) : userGemini;
  // Check identity before changing ACLs, settings or links in an existing directory.
  const profileRoot = fs.existsSync(geminiDir) ? fs.realpathSync(geminiDir) : geminiDir;
  if (sameCanonicalPath(profileRoot, globalRoot, platform)) {
    throw new Error('独立账号不能使用全局技能目录');
  }

  const aclResults = [
    ensurePrivateProfileDirectory(geminiDir, { platform, applyWindowsAcl: opts.applyWindowsAcl }),
    ensurePrivateProfileDirectory(appDataPath, { platform, applyWindowsAcl: opts.applyWindowsAcl }),
    ensurePrivateProfileDirectory(runtimeTempDir, { platform, applyWindowsAcl: opts.applyWindowsAcl }),
  ];
  for (const res of aclResults) {
    if (res.warning) warnings.push(res.warning);
  }

  writeProfileSettings(appDataPath, profile);

  const root = fs.realpathSync(geminiDir);
  prepareSkills(root, userGemini, globalRoot, platform, profile.defaults?.linkGlobalSkills !== false, warnings);
  // Detach any old mutable aliases even when syncing future updates is disabled.
  syncGlobalRulesIntoProfile(root, userGemini, globalRoot, platform, warnings, profile.defaults?.syncGlobalRules !== false);

  return {
    geminiDir,
    appDataDirName,
    appDataPath,
    runtimeTempDir,
    aclApplied: aclResults[0]!.aclApplied,
    warnings,
  };
}

export type AgyProfileSkillsRootKind =
  | 'profile_config_skills'
  | 'profile_skills'
  | 'profile_antigravity_skills'
  | 'global_gemini_config_skills'
  | 'global_gemini_skills'
  | 'global_agents_skills';

export interface AgyProfileSkillsRootStatus {
  readonly kind: AgyProfileSkillsRootKind;
  readonly precedenceRank: number;
  readonly path: string;
  readonly present: boolean;
  readonly isSymlink: boolean;
  readonly symlinkSafe: boolean;
  readonly reasonCode?: string;
}

export interface AgyProfileScopeInspection {
  readonly instanceId: string;
  readonly isolationMode: AgyProfileConfig['isolationMode'];
  readonly authMethod: AgyProfileConfig['authMethod'];
  readonly geminiDir: string;
  readonly appDataDirName: string;
  readonly appDataPath: string;
  readonly runtimeTempDir: string;
  readonly linkGlobalSkills: boolean;
  readonly syncGlobalRules: boolean;
  readonly enterpriseIssue1610Affected: boolean;
  readonly skillsRoots: readonly AgyProfileSkillsRootStatus[];
  readonly warnings: readonly string[];
}

function isCanonicalSubpath(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  const normCandidate = platform === 'win32' ? candidate.toLowerCase() : candidate;
  const normRoot = platform === 'win32' ? root.toLowerCase() : root;
  if (normCandidate === normRoot) return true;
  const withSep = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(withSep);
}

function inspectSkillsRootCandidate(opts: {
  kind: AgyProfileSkillsRootKind;
  precedenceRank: number;
  targetPath: string;
  allowedSymlinkRoots: readonly string[];
  platform: NodeJS.Platform;
  warnings: string[];
}): AgyProfileSkillsRootStatus {
  const { kind, precedenceRank, targetPath, allowedSymlinkRoots, platform, warnings } = opts;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return {
      kind,
      precedenceRank,
      path: targetPath,
      present: false,
      isSymlink: false,
      symlinkSafe: true,
      reasonCode: 'not_present',
    };
  }

  const isSymlink = stat.isSymbolicLink();
  if (!isSymlink && !stat.isDirectory()) {
    warnings.push(`Skills 路径不是目录：${targetPath}`);
    return {
      kind,
      precedenceRank,
      path: targetPath,
      present: false,
      isSymlink: false,
      symlinkSafe: false,
      reasonCode: 'not_directory',
    };
  }

  try {
    const resolved = fs.realpathSync(targetPath);
    const resolvedStat = fs.statSync(resolved);
    if (!resolvedStat.isDirectory()) {
      warnings.push(`Skills 链接目标不是目录：${targetPath}`);
      return {
        kind,
        precedenceRank,
        path: targetPath,
        present: false,
        isSymlink,
        symlinkSafe: false,
        reasonCode: 'target_not_directory',
      };
    }
    const allowed = allowedSymlinkRoots.some((root) => {
      try {
        const rootReal = fs.realpathSync(root);
        return isCanonicalSubpath(resolved, rootReal, platform);
      } catch {
        return false;
      }
    });
    if (isSymlink && !allowed) {
      warnings.push(`拒绝越界 Skills 符号链接/Junction：${targetPath}`);
      return {
        kind,
        precedenceRank,
        path: targetPath,
        present: true,
        isSymlink: true,
        symlinkSafe: false,
        reasonCode: 'symlink_escape_rejected',
      };
    }
    return {
      kind,
      precedenceRank,
      path: targetPath,
      present: true,
      isSymlink,
      symlinkSafe: true,
    };
  } catch {
    warnings.push(`Skills 路径无法解析：${targetPath}`);
    return {
      kind,
      precedenceRank,
      path: targetPath,
      present: false,
      isSymlink,
      symlinkSafe: false,
      reasonCode: 'unresolvable_link',
    };
  }
}

/**
 * Strictly non-mutating read-only inspection of an AGY profile's directory
 * boundaries, Windows/POSIX link safety, AGY 1.5.16 skills precedence roots,
 * and upstream `#1610` enterprise isolation constraint.
 */
export function inspectAgyProfileScopeBoundary(
  profile: AgyProfileConfig,
  opts: {
    profilesRootDir: string;
    userHome?: string;
    platform?: NodeJS.Platform;
  },
): AgyProfileScopeInspection {
  const platform = opts.platform ?? process.platform;
  const userHome = opts.userHome ?? os.homedir();
  const appDataDirName = profile.appDataDirName?.trim() || 'antigravity-cli';
  const dirs = resolveAgyProfileDirectories(opts.profilesRootDir, profile.instanceId);
  const geminiDir =
    profile.isolationMode === 'official_default'
      ? profile.geminiDir?.trim()
        ? path.resolve(profile.geminiDir.trim())
        : path.join(userHome, '.gemini')
      : profile.geminiDir?.trim()
        ? path.resolve(profile.geminiDir.trim())
        : dirs.geminiDir;
  const appDataPath = path.join(geminiDir, appDataDirName);
  const userGeminiDir = path.join(userHome, '.gemini');
  const userAgentsSkillsDir = path.join(userHome, '.agents', 'skills');

  const linkGlobalSkills = profile.defaults?.linkGlobalSkills !== false;
  const syncGlobalRules = profile.defaults?.syncGlobalRules !== false;
  const enterpriseIssue1610Affected =
    profile.authMethod === 'oauth-business' && profile.isolationMode === 'profile_isolated';

  const warnings: string[] = [];
  if (enterpriseIssue1610Affected) {
    warnings.push(
      '企业账号 oauth-business 受上游 CLI #1610 限制，不保证并发文件级隔离。',
    );
  }

  const allowedProfileSymlinkRoots = linkGlobalSkills ? [geminiDir, userGeminiDir] : [geminiDir];
  const skillsRoots: AgyProfileSkillsRootStatus[] = [
    inspectSkillsRootCandidate({
      kind: 'profile_config_skills',
      precedenceRank: 100,
      targetPath: path.join(geminiDir, 'config', 'skills'),
      allowedSymlinkRoots: allowedProfileSymlinkRoots,
      platform,
      warnings,
    }),
    inspectSkillsRootCandidate({
      kind: 'profile_skills',
      precedenceRank: 110,
      targetPath: path.join(geminiDir, 'skills'),
      allowedSymlinkRoots: allowedProfileSymlinkRoots,
      platform,
      warnings,
    }),
    inspectSkillsRootCandidate({
      kind: 'profile_antigravity_skills',
      precedenceRank: 120,
      targetPath: path.join(geminiDir, 'antigravity', 'skills'),
      allowedSymlinkRoots: allowedProfileSymlinkRoots,
      platform,
      warnings,
    }),
    inspectSkillsRootCandidate({
      kind: 'global_gemini_config_skills',
      precedenceRank: 130,
      targetPath: path.join(userGeminiDir, 'config', 'skills'),
      allowedSymlinkRoots: [userGeminiDir],
      platform,
      warnings,
    }),
    inspectSkillsRootCandidate({
      kind: 'global_gemini_skills',
      precedenceRank: 140,
      targetPath: path.join(userGeminiDir, 'skills'),
      allowedSymlinkRoots: [userGeminiDir],
      platform,
      warnings,
    }),
    inspectSkillsRootCandidate({
      kind: 'global_agents_skills',
      precedenceRank: 200,
      targetPath: userAgentsSkillsDir,
      allowedSymlinkRoots: [path.join(userHome, '.agents')],
      platform,
      warnings,
    }),
  ];

  return {
    instanceId: profile.instanceId,
    isolationMode: profile.isolationMode,
    authMethod: profile.authMethod,
    geminiDir,
    appDataDirName,
    appDataPath,
    runtimeTempDir: dirs.runtimeTempDir,
    linkGlobalSkills,
    syncGlobalRules,
    enterpriseIssue1610Affected,
    skillsRoots,
    warnings,
  };
}
